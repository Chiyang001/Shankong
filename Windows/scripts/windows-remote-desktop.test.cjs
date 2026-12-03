'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

function fixture({ deny = 0, nla = 1, policy = '' } = {}) {
  const calls = [];
  const context = {
    process: { env: { SystemRoot: 'C:\\Windows' } },
    module: { exports: {} },
    require(name) {
      if (name === 'node:child_process') return {
        execFile: (_program, args, _options, callback) => {
          const key = args[1];
          const stdout = key.includes('SOFTWARE') ? policy : key.endsWith('RDP-Tcp')
            ? '    PortNumber  REG_DWORD  0xd3d\n    UserAuthentication  REG_DWORD  0x' + nla + '\n'
            : '    fDenyTSConnections  REG_DWORD  0x' + deny + '\n';
          callback(null, { stdout });
        },
        spawn: (...args) => {
          calls.push(args);
          const child = new EventEmitter();
          child.unref = () => {};
          queueMicrotask(() => child.emit('spawn'));
          return child;
        },
      };
      if (name === './windows-lan-route.cjs') return {
        lanPaths: async peers => ({
          local: ['192.168.77.23', 'fe80::1'],
          matches: Object.fromEntries(peers.filter(ip => ip === '192.168.77.23').map(ip => [ip, ['192.168.77.225']])),
        }),
      };
      return require(name);
    },
  };
  vm.runInNewContext(readFileSync(join(__dirname, '../windows-remote-desktop.cjs'), 'utf8'), context);
  return { ...context.module.exports, calls };
}

test('offers only system-enabled Remote Desktop with network-level authentication', async () => {
  const ready = await fixture().remoteDesktopOffer();
  assert.equal(ready.state, 'ready');
  assert.equal(ready.port, 3389);
  assert.deepEqual(Array.from(ready.addresses), ['192.168.77.23']);
  assert.equal((await fixture({ deny: 1 }).remoteDesktopOffer()).state, 'disabled');
  assert.equal((await fixture({ nla: 0 }).remoteDesktopOffer()).state, 'authentication');
  assert.equal((await fixture({ policy: '    fDenyTSConnections  REG_DWORD  0x1\n' }).remoteDesktopOffer()).state, 'disabled');
});

test('validates the on-link address before launching the system credential prompt', async () => {
  const { resolveRemoteDesktop, openRemoteDesktop, calls } = fixture();
  const resolve = addresses => resolveRemoteDesktop({ state: 'ready', addresses, port: 3389 });
  assert.equal(await resolve(['192.168.78.99', '127.0.0.1', '192.168.77.23 /admin']), null);
  const target = await resolve(['192.168.78.99', '192.168.77.23']);
  assert.equal(await openRemoteDesktop(target), true);
  const [exe, args] = calls[0];
  assert.match(exe, /System32[\\/]mstsc\.exe$/i);
  assert.deepEqual(Array.from(args), ['/v:192.168.77.23:3389', '/prompt']);
});
