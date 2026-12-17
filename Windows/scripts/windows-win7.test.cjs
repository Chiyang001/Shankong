'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const { legacyCss } = require('./win7-package.cjs');
const { nativeHelpers } = require('./native-helpers.cjs');
const { registerClient } = require('../windows-win7.cjs');

const root = join(__dirname, '..', 'client');
test('Electron 22 serves only local UI assets with explicit content types and security headers', async () => {
  const headers = { 'Content-Security-Policy': "default-src 'none'", 'X-Content-Type-Options': 'nosniff' };
  let handler;
  registerClient({ registerBufferProtocol(scheme, callback) {
    assert.equal(scheme, 'flash');
    handler = callback;
    return true;
  } }, root, headers);
  const request = (url, method = 'GET') => new Promise(resolve => handler({ url, method }, resolve));
  for (const [file, type] of [['index.html', 'text/html'], ['remote-notice.html#mode=view', 'text/html'],
    ['app.js', 'text/javascript'], ['desktop.css', 'text/css'], ['logo.png', 'image/png'], ['account-workspace.webp', 'image/webp']]) {
    const response = await request('flash://app/' + file);
    assert.ok(response.data.length > 0);
    assert.equal(response.mimeType, type);
    assert.deepEqual(response.headers, headers);
  }
  for (const url of ['flash://other/index.html', 'flash://app/../main.cjs', 'flash://app/%2E%2E%2Fapp.js',
    'flash://app/signaling-endpoint.json', 'flash://app/preload.cjs']) {
    assert.equal((await request(url)).error, -10);
  }
  assert.equal((await request('flash://app/index.html', 'POST')).error, -10);
  assert.equal((await request('flash://app/missing.png')).error, -6);
});

test('Windows 7 converts both themes across all client stylesheets without variable conflicts', () => {
  const properties = new Set();
  for (const file of readdirSync(root).filter(name => name.endsWith('.css'))) {
    const css = readFileSync(join(root, file), 'utf8');
    const result = legacyCss(css, file.slice(0, -4));
    assert.doesNotMatch(result, /light-dark\(|color-mix\(/);
    if (!css.includes('light-dark(')) continue;
    assert.match(result, /prefers-color-scheme:dark/);
    assert.match(result, /body\[data-theme="light"\]/);
    for (const [, name] of result.matchAll(/var\((--win7-[\w-]+)\)/g)) {
      assert.ok(!properties.has(name));
      properties.add(name);
    }
    if (file === 'desktop.css') {
      assert.match(result, /--win7-desktop-0:#f7f7f7/);
      assert.match(result, /--win7-desktop-0:#161616/);
    }
  }
});

test('Win7 disables unsupported host features while retaining screen and keyboard support', () => {
  const preload = readFileSync(join(__dirname, '..', 'preload.cjs'), 'utf8');
  for (const [electron, legacy] of [['22.3.27', true], ['45.4.1', false]]) {
    let bridge;
    vm.runInNewContext(preload, {
      process: { versions: { electron } },
      require: () => ({ contextBridge: { exposeInMainWorld(_name, api) { bridge = api; } } }),
    });
    assert.equal(bridge.capabilities.host, true);
    assert.equal(bridge.capabilities.keyboard, true);
    assert.equal(bridge.capabilities.touch, !legacy);
    assert.equal(typeof bridge.compatibilityFrame, 'function');
    for (const method of ['startHevc', 'screenMode', 'virtualDesktop', 'openTerminal', 'launchRemoteApp']) {
      assert.equal(typeof bridge[method], legacy ? 'undefined' : 'function');
    }
    const helpers = nativeHelpers(legacy, true);
    for (const helper of ['FlashDisplay', 'FlashTerminal', 'FlashTerminalViewer']) assert.equal(helpers.includes(helper), !legacy);
    assert.equal(helpers.includes('FlashWin7'), legacy);
    assert.ok(helpers.includes('FlashLogin'));
  }
});
