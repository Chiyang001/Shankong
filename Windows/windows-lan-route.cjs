'use strict';

const { BlockList, isIP } = require('node:net');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { join } = require('node:path');
const { win7, systemInfo } = require('./windows-win7.cjs');
const run = promisify(execFile);
let cached, expires = 0;

async function physicalNetworks() {
  if (cached && Date.now() < expires) return cached;
  expires = Date.now() + 15000;
  const script = "$ErrorActionPreference='Stop';$indices=@((Get-NetAdapter -Physical | Where-Object Status -eq Up).ifIndex);@((Get-NetIPAddress)|Where-Object {$indices -contains $_.InterfaceIndex -and $_.AddressState -eq 'Preferred' -and $_.PrefixLength -gt 0}|Select-Object IPAddress,PrefixLength,InterfaceIndex)|ConvertTo-Json -Compress";
  const rows = win7 ? systemInfo('networks') : run(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile','-NonInteractive','-Command',script], { windowsHide: true, timeout: 4000 }).then(({ stdout }) => JSON.parse(stdout || '[]'));
  cached = rows.then(result => {
    return [].concat(result).flatMap(({ IPAddress, PrefixLength, InterfaceIndex }) => {
      const address = IPAddress.split('%')[0];
      const family = isIP(address) === 4 ? 'ipv4' : 'ipv6';
      if (!isIP(address) || !PrefixLength) return [];
      const subnet = new BlockList();
      subnet.addSubnet(address, PrefixLength, family);
      return [{ address, family, subnet, index: InterfaceIndex }];
    }).slice(0,32);
  }).catch(() => []);
  return cached;
}

async function lanPaths(peers) {
  const networks = await physicalNetworks();
  const local = networks.map(n => n.address);
  const matches = {};
  for (const peer of Array.isArray(peers) ? peers.slice(0,32) : []) {
    if (typeof peer !== 'string' || peer.length > 48 || !isIP(peer) || local.includes(peer)) continue;
    const family = isIP(peer) === 4 ? 'ipv4' : 'ipv6';
    const onLink = networks.filter(n => n.family === family && n.subnet.check(peer, family));
    // Temporary IPv6 addresses can have a /128 even when the same NIC has an on-link /64.
    if (onLink.length) matches[peer] = networks.filter(n => n.family === family &&
      onLink.some(route => route.index === n.index)).map(n => n.address);
  }
  return { local, matches };
}

module.exports = { lanPaths };
