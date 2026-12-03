'use strict';

const { execFile, spawn } = require('node:child_process');
const { isIPv4 } = require('node:net');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { lanPaths } = require('./windows-lan-route.cjs');

const run = promisify(execFile);
const service = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server';
const policy = 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services';
const listener = service + '\\WinStations\\RDP-Tcp';

async function readDwords(key) {
  try {
    const { stdout } = await run(join(process.env.SystemRoot, 'System32', 'reg.exe'), ['query', key], {
      windowsHide: true, timeout: 2000,
    });
    return Object.fromEntries(Array.from(stdout.matchAll(/^\s+(\w+)\s+REG_DWORD\s+0x([\da-f]+)\s*$/gim),
      ([, name, value]) => [name.toLowerCase(), Number.parseInt(value, 16)]));
  } catch { return {}; }
}

function validPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

async function remoteDesktopOffer() {
  const [server, settings, managed, network] = await Promise.all([
    readDwords(service), readDwords(listener), readDwords(policy), lanPaths([]),
  ]);
  if ((managed.fdenytsconnections ?? server.fdenytsconnections) !== 0) return { state: 'disabled' };
  if ((managed.userauthentication ?? settings.userauthentication) !== 1) return { state: 'authentication' };
  const addresses = network.local.filter(isIPv4).slice(0, 8);
  if (settings.fenablewinstation === 0 || !validPort(settings.portnumber) || !addresses.length) return { state: 'unavailable' };
  return { state: 'ready', addresses, port: settings.portnumber };
}

async function resolveRemoteDesktop(offer) {
  if (offer?.state !== 'ready' || !validPort(offer.port) || !Array.isArray(offer.addresses)) return null;
  const addresses = offer.addresses.slice(0, 8).filter(address => typeof address === 'string' && isIPv4(address));
  const { matches } = await lanPaths(addresses);
  const address = addresses.find(peer => Object.hasOwn(matches, peer));
  return address ? { address, port: offer.port } : null;
}

function openRemoteDesktop(target) {
  const program = join(process.env.SystemRoot, 'System32', 'mstsc.exe');
  return new Promise((resolve, reject) => {
    const child = spawn(program, ['/v:' + target.address + ':' + target.port, '/prompt'], {
      detached: true, stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}

module.exports = { remoteDesktopOffer, resolveRemoteDesktop, openRemoteDesktop };
