'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { webcrypto } = require('node:crypto');
const vm = require('node:vm');

class TestStream {
  constructor(tracks = []) { this.tracks = tracks; }
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks.filter(track => track.kind === 'video'); }
  getAudioTracks() { return this.tracks.filter(track => track.kind === 'audio'); }
}
const globals = { window: new EventTarget(), performance, clearTimeout, setTimeout, ArrayBuffer, Blob,
  MediaStream: TestStream, crypto: webcrypto };
vm.runInNewContext(readFileSync(join(__dirname, '../client/session.js'), 'utf8'), globals);
vm.runInNewContext(readFileSync(join(__dirname, '../client/clipboard.js'), 'utf8'), globals);
const challenge = '123456789abcdef0123456789abcdef0';

function host({ ready, watch = false }) {
  const events = [];
  const messages = [];
  const session = new globals.FlashSession({ role: 'host', pairing: { type: 'accept-device' }, native: {
    platform: 'android', capabilities: { cameraCapture: false },
    async accessibilityReady() { events.push('permission'); return ready; },
    async prepareCapture(control) { events.push(['capture', control]); },
    async setShareState(active, control) { events.push(['sharing', active, control]); },
    async stopCapture() {},
  }, notify: (type, data) => { if (type === 'closed') events.push(data.message); } });
  session.hasPeer = true;
  session.challenge = challenge;
  session.peerStartedViewOnly = watch;
  session.preparePeer = () => {};
  session.offer = async () => events.push('offer');
  session.send = async message => messages.push(message);
  return { session, events, messages };
}

test('an authorized Android device starts same-account screen sharing with control', async () => {
  const { session, events, messages } = host({ ready: true });
  await session.approveDeviceRequest();
  assert.deepEqual(events, ['permission', ['capture', true], ['sharing', true, true], 'offer']);
  assert.equal(messages[0].type, 'accept');
  assert.equal(messages[0].control, true);
  session.close('已结束');
});

test('a same-account control request requires touch permission while an explicit watch request can proceed', async () => {
  const control = host({ ready: false });
  await control.session.approveDeviceRequest();
  assert.equal(control.messages[0].type, 'reject');
  assert.equal(control.messages[0].touchRequired, true);
  assert.equal(control.events.length, 2);
  assert.match(control.events[1], /闪控远程触控/);

  const watch = host({ ready: false, watch: true });
  await watch.session.approveDeviceRequest();
  assert.deepEqual(watch.events, [['capture', false], ['sharing', true, false], 'offer']);
  assert.equal(watch.messages[0].type, 'accept');
  assert.equal(watch.messages[0].control, false);
  watch.session.close('已结束');
});

test('the Windows controller reports missing permission for current and older Android phones', async () => {
  for (const response of [{ type: 'reject', touchRequired: true },
    { type: 'accept', platform: 'android', mode: 'frames', control: false }]) {
    const events = [];
    const controller = new globals.FlashSession({ role: 'controller', pairing: { type: 'connect-device' },
      native: { platform: 'windows', capabilities: {} }, notify: (type, data) => events.push([type, data]) });
    controller.challenge = challenge;
    controller.devicePlatform = 'android';
    await controller.receiveSignal({ ...response, challenge });
    assert.deepEqual(events.map(([type]) => type), ['closed']);
    assert.match(events[0][1].message, /闪控远程触控/);
  }
});

test('Android drag positions and button transitions arrive on the same ordered channel', () => {
  const events = [];
  const controller = new globals.FlashSession({ role: 'controller' });
  controller.control = true;
  controller.captureMode = 'frames';
  controller.phase = {
    connected: true, pointerBarrier: 0, pointerSeq: 0,
    controlChannel: { readyState: 'open', bufferedAmount: 0, send: data => events.push(JSON.parse(data).action) },
    pointerChannel: { readyState: 'open', send: () => assert.fail('Android drag used the unordered pointer channel') },
  };
  controller.sendInput({ action: 'move', x: 0.2, y: 0.2 });
  controller.sendInput({ action: 'down', button: 0, x: 0.2, y: 0.2 });
  controller.sendInput({ action: 'move', x: 0.3, y: 0.3 });
  controller.sendInput({ action: 'up', button: 0, x: 0.4, y: 0.4 });
  assert.deepEqual(events, ['down', 'move', 'up']);
});

test('receives interleaved phone frames while preventing an older frame from repainting', async () => {
  const frames = [];
  const controller = new globals.FlashSession({ role: 'controller', notify: (type, blob) => {
    if (type === 'frame') frames.push(blob.arrayBuffer());
  } });
  const phase = controller.phase = {};
  function part(frame, number) {
    const bytes = new Uint8Array(12 + (number === 0 ? 12000 : 1));
    const header = new DataView(bytes.buffer);
    header.setUint32(0, frame);
    header.setUint16(4, number);
    header.setUint16(6, 2);
    header.setUint32(8, 12001);
    bytes.fill(frame, 12);
    controller.receiveFrame(phase, bytes.buffer);
  }
  part(1, 0);
  part(2, 0);
  part(1, 1);
  part(2, 1);
  part(1, 0);
  part(1, 1);
  const values = await Promise.all(frames);
  assert.deepEqual(values.map(frame => new Uint8Array(frame)[12000]), [1, 2]);
  assert.equal(phase.frameAssemblies.size, 0);
});

test('copies the Android editor selection to Windows when the phone has no legacy clipboard reader', async () => {
  const copied = [];
  const hostNative = { platform: 'android', capabilities: { clipboardRich: false },
    clipboardSelection: async role => {
      assert.equal(role, 'host');
      return { text: '手机选中的文字' };
    },
  };
  const host = new globals.FlashSession({ role: 'host', native: hostNative, notify() {} });
  await host.receiveSignal({ type: 'knock', challenge, clipboard: true, clipboardBridge: true, clipboardRich: true });
  assert.equal(host.clipboardSupported, true);
  assert.equal(host.clipboardRich, false);
  host.control = true;
  const hostPhase = host.phase = { connected: true };
  const viewer = new globals.FlashSession({ role: 'controller', notify() {} });
  viewer.control = viewer.clipboardSupported = viewer.clipboardBridge = true;
  const viewerPhase = viewer.phase = { connected: true };
  function bridge(role, native, send) {
    return Object.assign(Object.create(globals.FlashClipboardBridge.prototype), {
      role, native, send, active: () => true, fileAllowed: () => false, notify: message => assert.fail(message),
      channel: { readyState: 'open' }, files: {}, enabled: true,
    });
  }
  hostPhase.clipboard = bridge('host', hostNative, message =>
    viewer.receiveControl(viewerPhase, JSON.stringify(message)));
  viewerPhase.clipboard = bridge('controller', {
    clipboardState: async () => 'stamp',
    clipboardPutText: async (role, text, stamp) => { copied.push({ role, text, stamp }); return true; },
  }, message => { host.receiveControl(hostPhase, JSON.stringify(message)); return true; });
  await viewerPhase.clipboard.copy();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(copied, [{ role: 'controller', text: '手机选中的文字', stamp: 'stamp' }]);
});

test('an Android share asks for playback audio only for a compatible Windows controller', async () => {
  for (const supported of [false, true]) {
    const { session, messages } = host({ ready: true });
    const audio = { kind: 'audio', stop() {} };
    session.challenge = undefined;
    session.native.startSystemAudio = async () => true;
    let asked, started = false;
    session.native.prepareCapture = async (_control, _sameAccount, playbackAudio) => { asked = playbackAudio; };
    session.attachSystemAudio = async () => { started = true; session.stream.tracks.push(audio); };
    await session.receiveSignal({ type: 'knock', challenge, audio: true, androidPlaybackAudio: supported });
    await session.approveDeviceRequest();
    assert.equal(asked, supported);
    assert.equal(started, supported);
    assert.equal(messages.find(message => message.type === 'accept').audio, supported);
    session.close('已结束');
  }
});

test('the Windows viewer receives Android audio separately from JPEG frames', () => {
  const listeners = new Map();
  const notifications = [];
  const viewer = new globals.FlashSession({ role: 'controller', native: { platform: 'windows' },
    notify: (type, data) => notifications.push([type, data]) });
  viewer.preparedPeer = { addEventListener: (name, callback) => listeners.set(name, callback) };
  viewer.captureMode = 'frames';
  viewer.receivesAudio = true;
  const phase = viewer.makePeer(1);
  clearTimeout(phase.timer);
  listeners.get('track')({ track: { kind: 'video' } });
  const audio = { kind: 'audio' };
  listeners.get('track')({ track: audio });
  assert.deepEqual(notifications.map(([type]) => type), ['route', 'audio']);
  assert.deepEqual(Array.from(notifications[1][1].getTracks()), [audio]);
});
