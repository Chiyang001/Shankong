'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const globals = { clearTimeout, setTimeout };
vm.runInNewContext(readFileSync(join(__dirname, '../client/session.js'), 'utf8'), globals);

test('muting updates the controller only after the host acknowledges the Windows output state', () => {
  const requests = [];
  const viewer = new globals.FlashSession({ role: 'controller', notify() {} });
  const phase = viewer.phase = {
    connected: true, controlChannel: { readyState: 'open', send: data => requests.push(JSON.parse(data)) },
  };
  viewer.hostAudioMuteAllowed = true;
  phase.hostAudioMuted = false;
  assert.equal(viewer.requestHostAudioMute(true), true);
  assert.equal(viewer.requestHostAudioMute(false), false);
  assert.equal(phase.hostAudioMuted, false);
  const confirm = id => viewer.receiveControl(phase, JSON.stringify({ type: 'audio-output-mute-result', id, muted: true }));
  confirm(999);
  assert.equal(phase.hostAudioMuted, false);
  confirm(requests[0].id);
  assert.equal(phase.hostAudioMuted, true);
  assert.equal(phase.audioMuteRequest, null);
});

test('only a control session may query or change host playback mute', async () => {
  const applied = [];
  const messages = [];
  const host = new globals.FlashSession({ role: 'host', native: {
    platform: 'windows', hostAudioMute: async muted => { applied.push(muted); return muted ?? false; },
  } });
  const phase = host.phase = {
    connected: true, controlChannel: { readyState: 'open', send: data => messages.push(JSON.parse(data)) },
  };
  await host.handleHostAudioMute(phase, { id: 1, muted: false });
  host.control = host.peerStartedViewOnly = true;
  await host.handleHostAudioMute(phase, { id: 2, muted: true });
  assert.deepEqual(applied, []);
  host.peerStartedViewOnly = false;
  await host.handleHostAudioMute(phase, { id: 3, muted: true });
  assert.deepEqual(applied, [true]);
  assert.deepEqual(messages, [{ type: 'audio-output-mute-result', id: 3, muted: true }]);
});
