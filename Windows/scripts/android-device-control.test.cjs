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
const globals = { window: new EventTarget(), performance, clearTimeout, setTimeout, clearInterval, ArrayBuffer, Blob,
  MediaStream: TestStream, crypto: webcrypto, FlashHevc: { canReceive: async () => false } };
vm.runInNewContext(readFileSync(join(__dirname, '../client/session.js'), 'utf8'), globals);
vm.runInNewContext(readFileSync(join(__dirname, '../client/clipboard.js'), 'utf8'), globals);
const challenge = '123456789abcdef0123456789abcdef0';

test('device icons prefer reported form factor and recognize older tablet models', () => {
  const context = { TextEncoder, TextDecoder };
  vm.runInNewContext(readFileSync(join(__dirname, '../client/account.js'), 'utf8'), context);
  const { deviceKind, deviceLabel } = context.FlashAccounts;
  const android = (model, formFactor) => ({ platform: 'android', name: 'My Pad', details: { model, formFactor } });
  assert.equal(deviceKind(android('Unknown', 'tablet')), 'tablet');
  assert.equal(deviceKind(android('Lenovo TB-J606F')), 'tablet');
  assert.equal(deviceLabel(android('SM-X710')), '平板');
  assert.equal(deviceKind(android('MatePad', 'phone')), 'phone');
  assert.equal(deviceKind(android('PKQ110')), 'phone');
  assert.equal(deviceKind(android()), 'phone');
  assert.equal(deviceKind({ platform: 'windows', details: { formFactor: 'tablet' } }), 'computer');
});

function host({ ready, watch = false }) {
  const events = [];
  const messages = [];
  const notices = [];
  const session = new globals.FlashSession({ role: 'host', pairing: { type: 'accept-device' }, native: {
    platform: 'android', capabilities: { cameraCapture: false },
    async accessibilityReady() { events.push('permission'); return ready; },
    async prepareCapture(control) { events.push(['capture', control]); },
    async setShareState(active, control) { events.push(['sharing', active, control]); },
    async stopCapture() {},
  }, notify: (type, data) => {
    if (type === 'closed') events.push(data.message);
    if (type === 'touch-required') notices.push(type);
  } });
  session.hasPeer = true;
  session.challenge = challenge;
  session.peerStartedViewOnly = watch;
  session.preparePeer = () => {};
  session.offer = async () => events.push('offer');
  session.send = async message => messages.push(message);
  return { session, events, messages, notices };
}

test('an authorized Android device starts same-account screen sharing with control', async () => {
  const { session, events, messages } = host({ ready: true });
  session.native.formFactor = 'tablet';
  await session.approveDeviceRequest();
  assert.deepEqual(events, ['permission', ['capture', true], ['sharing', true, true], 'offer']);
  assert.equal(messages[0].type, 'accept');
  assert.equal(messages[0].control, true);
  assert.equal(messages[0].androidNavigation, true);
  assert.equal(messages[0].formFactor, 'tablet');
  session.close('已结束');
});

test('a same-account control request requires touch permission while an explicit watch request can proceed', async () => {
  const control = host({ ready: false });
  await control.session.approveDeviceRequest();
  assert.equal(control.messages[0].type, 'reject');
  assert.equal(control.messages[0].touchRequired, true);
  assert.deepEqual(control.notices, ['touch-required']);
  assert.equal(control.events.length, 2);
  assert.match(control.events[1], /闪控远程触控/);

  const watch = host({ ready: false, watch: true });
  await watch.session.approveDeviceRequest();
  assert.deepEqual(watch.events, [['capture', false], ['sharing', true, false], 'offer']);
  assert.equal(watch.messages[0].type, 'accept');
  assert.equal(watch.messages[0].control, false);
  assert.equal(watch.messages[0].androidNavigation, false);
  assert.deepEqual(watch.notices, []);
  watch.session.close('已结束');
});

test('controllers report missing permission for current and older Android phones', async () => {
  for (const platform of ['windows', 'android']) {
    for (const response of [{ type: 'reject', touchRequired: true },
      { type: 'accept', platform: 'android', mode: 'frames', control: false }]) {
      const events = [];
      const controller = new globals.FlashSession({ role: 'controller', pairing: { type: 'connect-device' },
        native: { platform, capabilities: {} }, notify: (type, data) => events.push([type, data]) });
      controller.challenge = challenge;
      controller.devicePlatform = 'android';
      await controller.receiveSignal({ ...response, challenge });
      assert.deepEqual(events.map(([type]) => type), ['touch-required', 'closed']);
      assert.match(events[1][1].message, /闪控远程触控/);
    }
  }
});

test('Android accepts phone shares from the device list and from an invite', async () => {
  for (const pairing of [{ type: 'connect-device' }, undefined]) {
    for (const control of [false, true]) {
      const events = [];
      const controller = new globals.FlashSession({ role: 'controller', pairing,
        native: { platform: 'android', capabilities: {} }, notify: type => events.push(type) });
      controller.challenge = challenge;
      if (pairing) controller.devicePlatform = 'android';
      controller.startViewOnly = !control;
      await controller.receiveSignal({ type: 'accept', challenge, platform: 'android', mode: 'frames', control, androidNavigation: true, formFactor: 'tablet' });
      assert.equal(controller.formFactor, 'tablet');
      assert.deepEqual(events, ['accepted']);
      assert.equal(controller.captureMode, 'frames');
      assert.equal(controller.control, control);
      assert.equal(controller.androidNavigation, control);
      controller.close('已结束');
    }
  }
});

test('Android navigation is negotiated and only reaches a phone granting control', () => {
  const messages = [];
  const received = [];
  const controller = new globals.FlashSession({ role: 'controller' });
  controller.control = true;
  controller.phase = { connected: true, pointerBarrier: 0,
    controlChannel: { readyState: 'open', bufferedAmount: 0, send: data => messages.push(data) } };
  controller.sendInput({ action: 'androidNavigation', target: 'home' });
  assert.deepEqual(messages, []);
  controller.androidNavigation = true;
  controller.sendInput({ action: 'androidNavigation', target: 'home' });

  const native = { platform: 'android', capabilities: {}, input: data => received.push([data.action, data.target]) };
  const phone = new globals.FlashSession({ role: 'host', native });
  const phase = phone.phase = { connected: true, pointerBarrier: 0 };
  phone.receiveInputPacket(phase, messages[0]);
  assert.deepEqual(received, []);
  phone.control = true;
  phone.receiveInputPacket(phase, messages[0]);
  phone.receiveInputPacket(phase, JSON.stringify({ action: 'androidNavigation', target: 'notifications', barrier: 2 }));
  native.platform = 'windows';
  phone.receiveInputPacket(phase, JSON.stringify({ action: 'androidNavigation', target: 'recents', barrier: 3 }));
  assert.deepEqual(received, [['androidNavigation', 'home']]);
});

test('phone annotation packets reach a controlling session and are cleared on disconnect', async () => {
  const { session: phone, messages } = host({ ready: true });
  const marks = [];
  phone.native.supportsScreenAnnotation = async () => true;
  phone.native.paintScreenAnnotation = (action, points) => marks.push([action, points?.[0]?.x]);
  phone.native.input = () => {};
  await phone.approveDeviceRequest();
  assert.equal(messages[0].screenAnnotations, true);

  const controller = new globals.FlashSession({ role: 'controller', native: { platform: 'android', capabilities: {} }, notify() {} });
  controller.challenge = challenge;
  await controller.receiveSignal({ ...messages[0], challenge, platform: 'android', mode: 'frames' });
  const phonePhase = phone.phase = { connected: true, pc: { close() {} } };
  controller.phase = { connected: true, pc: { close() {} }, controlChannel: {
    readyState: 'open', bufferedAmount: 0, send: data => phone.receiveControl(phonePhase, data),
  } };
  assert.equal(controller.sendScreenAnnotation('start', [{ x: .2, y: .3 }]), true);
  assert.equal(controller.sendScreenAnnotation('append', [{ x: .4, y: .5 }]), true);
  assert.equal(controller.sendScreenAnnotation('clear'), true);
  controller.clipboardViewOnly = true;
  assert.equal(controller.sendScreenAnnotation('start', [{ x: .2, y: .3 }]), false);
  phone.close('已结束');
  controller.close('已结束');
  assert.deepEqual(marks, [['start', .2], ['append', .4], ['clear', undefined], ['clear', undefined]]);
});

test('Android annotations follow the controlled Windows display and honor viewing restrictions', async () => {
  const marks = [];
  const pc = { close() {} };
  const desktop = new globals.FlashSession({ role: 'host', notify() {}, native: {
    platform: 'windows', input() {}, paintScreenAnnotation(action, points) { marks.push([action, points?.[0]?.y]); },
  } });
  Object.assign(desktop, { control: true, screenAnnotations: true, displayIndex: 1, phase: { connected: true, pc } });
  const mobile = new globals.FlashSession({ role: 'controller', notify() {}, native: { platform: 'android', capabilities: {} } });
  mobile.challenge = challenge;
  await mobile.receiveSignal({ type: 'accept', platform: 'windows', mode: 'video', challenge,
    control: true, screenAnnotations: true, displays: 2 });
  const channel = { readyState: 'open', bufferedAmount: 0, send: data => desktop.receiveControl(desktop.phase, data) };
  mobile.phase = { connected: true, pc, controlChannel: channel };
  const point = [{ x: .25, y: .75 }];
  assert.equal(mobile.canSyncAnnotations(), true);
  mobile.sendScreenAnnotation('start', point);
  assert.equal(marks.length, 0);
  mobile.displayIndex = 1;
  mobile.sendScreenAnnotation('start', point);
  mobile.sendScreenAnnotation('append', [{ x: .5, y: .6 }]);
  for (const key of ['clipboardViewOnly', 'privacyEnabled', 'monitorsOff', 'displayPending']) {
    mobile[key] = true;
    assert.equal(mobile.sendScreenAnnotation('start', point), false);
    mobile[key] = false;
  }
  channel.bufferedAmount = 16384;
  assert.equal(mobile.sendScreenAnnotation('append', point), false);
  assert.equal(mobile.sendScreenAnnotation('clear'), true);
  desktop.peerStartedViewOnly = true;
  channel.bufferedAmount = 0;
  mobile.sendScreenAnnotation('start', point);
  desktop.close('已结束');
  mobile.close('已结束');
  assert.deepEqual(marks, [['start', .75], ['append', .6], ['clear', undefined], ['clear', undefined]]);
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

test('Android and Windows controllers request Android playback audio in control and watch sessions', async () => {
  for (const platform of ['android', 'windows']) {
    for (const watch of [false, true]) {
      const controller = new globals.FlashSession({ role: 'controller', native: { platform, capabilities: {} }, notify() {} });
      controller.startViewOnly = watch;
      controller.preparePeer = () => {};
      let knock;
      controller.send = async message => { knock = message; };
      try {
        await controller.receive(JSON.stringify({ type: 'joined' }));
        assert.equal(knock.audio, true);
        assert.equal(knock.androidPlaybackAudio, true);
        assert.equal(knock.startViewOnly, watch);
      } finally { controller.close('已结束'); }
    }
  }
});

test('an Android share asks for playback audio only when the controller supports it', async () => {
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

test('Android and Windows viewers receive phone audio separately from JPEG frames', () => {
  for (const platform of ['android', 'windows']) {
    const listeners = new Map();
    const notifications = [];
    const viewer = new globals.FlashSession({ role: 'controller', native: { platform },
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
  }
});
