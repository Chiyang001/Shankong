'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const globals = {};
vm.runInNewContext(readFileSync(join(__dirname, '../client/clipboard.js'), 'utf8'), globals);

function hostBridge(native, send = () => true) {
  return Object.assign(Object.create(globals.FlashClipboardBridge.prototype), {
    role: 'host', native, send, active: () => true, channel: { readyState: 'open' }, enabled: true,
  });
}

test('phone clipboard synchronization writes the latest text without pasting it into the active Windows app', async () => {
  const writes = [];
  const host = hostBridge({
    clipboardSyncText: async text => { writes.push(['sync', text]); return true; },
    clipboardPutText: async (role, text) => { writes.push(['paste', role, text]); return true; },
  });
  host.control({ type: 'clipboard-sync-text', text: '第一段' });
  host.control({ type: 'clipboard-sync-text', text: '最新文字' });
  host.control({ type: 'clipboard-paste-request', text: '最新文字' });
  await host.hostTextWrite;
  assert.deepEqual(writes, [['sync', '最新文字'], ['paste', 'host', '最新文字']]);
});

test('an Android host pastes supplied text into its editor and supports native paste', async () => {
  const calls = [];
  const host = hostBridge({
    platform: 'android',
    clipboardPutText: async (role, text) => { calls.push([role, text]); return true; },
    clipboardPasteNative: async () => { calls.push('native paste'); return true; },
  }, message => assert.fail(JSON.stringify(message)));
  host.control({ type: 'clipboard-paste-request', text: '粘贴到手机' });
  host.control({ type: 'clipboard-paste-native' });
  await host.hostTextWrite;
  assert.deepEqual(calls, [['host', '粘贴到手机'], 'native paste']);
});
