'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { cpus, release, totalmem } = require('node:os');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { win7, systemInfo } = require('./windows-win7.cjs');

const inventoryScript = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$board = Get-CimInstance -ClassName Win32_BaseBoard | Select-Object -First 1
$os = Get-CimInstance -ClassName Win32_OperatingSystem | Select-Object -First 1
$physical = @(Get-NetAdapter -Physical)
$preferred = $physical | Where-Object {
  [int]$_.CimInstanceProperties['NdisPhysicalMedium'].Value -eq 14 -and $_.MacAddress
} | Sort-Object @{Expression={ $_.Status -eq 'Up' };Descending=$true} | Select-Object -First 1
$network = $preferred
if (!$network) { $network = $physical | Sort-Object @{Expression={ $_.Status -eq 'Up' };Descending=$true} | Select-Object -First 1 }
$result = @{
  motherboard = (("$($board.Manufacturer) $($board.Product)").Trim())
  os = (("$($os.Caption) $($os.OSArchitecture)").Trim())
  network = [string]$network.InterfaceDescription
  networkMac = [string]$network.MacAddress
  mac = [string]$preferred.MacAddress
  gpu = @((Get-CimInstance -ClassName Win32_VideoController).Name) -join ' / '
  apps = @(Get-StartApps | Sort-Object Name | Select-Object Name, AppID)
}
$result | ConvertTo-Json -Compress -Depth 3
`;

const execute = promisify(execFile);
const clean = (value, limit = 160) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, limit) : '';
const macAddress = value => {
  const mac = clean(value).replace(/[:-]/g, '').toUpperCase();
  return /^[\dA-F]{12}$/.test(mac) && mac !== '000000000000'
    ? mac.match(/.{2}/g).join(':') : '';
};

function createHostDetails(run = execute) {
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let inventory;
  let requestedAt = 0;

  function invoke(script) {
    const payload = Buffer.from(script, 'utf16le').toString('base64');
    return run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', payload],
      { windowsHide: true, timeout: 12000, maxBuffer: 256 * 1024, encoding: 'utf8' });
  }

  async function fetchInventory() {
    let raw;
    try { raw = win7 ? await systemInfo('details') : JSON.parse((await invoke(inventoryScript)).stdout.replace(/^\uFEFF/, '')) || {}; }
    catch { raw = {}; }
    const apps = new Map();
    for (const entry of Array.isArray(raw.apps) ? raw.apps : []) {
      const name = clean(entry?.Name, 80);
      const appId = clean(entry?.AppID, 500);
      if (!name || !appId || appId !== entry.AppID || apps.size >= 192) continue;
      const id = createHash('sha256').update(appId).digest().subarray(0, 16).toString('base64url');
      apps.set(id, { appId, name });
    }
    const details = {
      motherboard: clean(raw.motherboard),
      cpu: clean(cpus()[0]?.model),
      network: clean(raw.network),
      networkMac: macAddress(raw.networkMac),
      mac: macAddress(raw.mac),
      memoryMb: Math.round(totalmem() / 1024 ** 2),
      os: clean(raw.os) || `Windows ${release()} (${process.arch})`,
      gpu: clean(raw.gpu, 320),
      apps: [...apps].map(([id, { name }]) => ({ id, name })),
    };
    return { details, apps };
  }

  function current() {
    const now = Date.now();
    if (!inventory || now - requestedAt > 90_000) {
      requestedAt = now;
      inventory = fetchInventory();
    }
    return inventory;
  }

  async function appName(id) {
    return (await current()).apps.get(id)?.name;
  }

  async function launch(id, isAuthorized) {
    const entry = (await current()).apps.get(id);
    if (!entry || !isAuthorized()) return false;
    // Resolve only installed Start-menu entries. The client never supplies a shell command, a path or arguments.
    const argument = entry.appId.replace(/'/g, "''");
    const command = `$ErrorActionPreference = 'Stop'
$folder = (New-Object -ComObject Shell.Application).NameSpace('shell:AppsFolder')
$item = $folder.ParseName('${argument}')
if (!$item) { exit 1 }
$item.InvokeVerb('open')`;
    try { await invoke(command); return true; }
    catch { return false; }
  }

  return { get: async () => (await current()).details, appName, launch };
}

module.exports = { createHostDetails };
