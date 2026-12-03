'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../client/session.js'), 'utf8');
const challenge = '123456789abcdef0123456789abcdef0';

function fixture() {
  const timers = [];
  const notifications = [];
  const messages = [];
  const lifecycle = [];
  const context = {
    clearTimeout() {},
    setTimeout(callback) { timers.push(callback); },
    window: new EventTarget(),
  };
  vm.runInNewContext(source, context);
  const { FlashSession } = context;
  let locked = true;
  const native = {
    platform: 'windows',
    capabilities: { cameraCapture: true },
    async prepareCapture() {
      lifecycle.push('prepare');
      return locked ? null : 'display:1';
    },
    async setShareState() { lifecycle.push('share'); },
    async stopCapture() { lifecycle.push('stop'); },
  };
  const session = new FlashSession({ role: 'host', native, pairing: { type: 'accept-device' },
    notify: kind => notifications.push(kind) });
  session.hasPeer = true;
  session.challenge = challenge;
  session.send = async message => { messages.push(message); };
  session.preparePeer = () => {};
  session.captureVideo = async id => {
    lifecycle.push(id);
    const track = new EventTarget();
    track.stop = () => {};
    return { getVideoTracks: () => [track], getAudioTracks: () => [], getTracks: () => [track] };
  };
  session.captureState = () => ({});
  session.offer = async () => { lifecycle.push('offer'); };
  return { session, FlashSession, notifications, messages, lifecycle,
    tick: () => timers.shift()(), unlock: () => { locked = false; } };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('keeps the authorized request pending and opens the desktop after unlock', async () => {
  const { session, notifications, messages, lifecycle, tick, unlock } = fixture();
  const approval = session.approve(true);
  await flush();
  assert.deepEqual(lifecycle, ['prepare']);
  assert.deepEqual(notifications, ['preparing', 'waiting-unlock']);
  assert.deepEqual(messages.map(m => m.type), ['host-locked']);
  assert.equal(messages[0].challenge, challenge);
  assert.equal(session.waitingForUnlock, true);
  tick();
  await flush();
  assert.deepEqual(lifecycle, ['prepare', 'prepare']);
  unlock();
  tick();
  await approval;
  assert.equal(session.waitingForUnlock, false);
  assert.deepEqual(lifecycle, ['prepare', 'prepare', 'prepare', 'display:1', 'share', 'offer']);
  assert.deepEqual(messages.map(m => m.type), ['host-locked', 'accept']);
});

test('cancelling a pending request prevents capture after unlock', async () => {
  const { session, messages, lifecycle, tick, unlock } = fixture();
  const approval = session.approve(true);
  await flush();
  session.close('已取消');
  unlock();
  tick();
  await approval;
  assert.deepEqual(lifecycle, ['prepare', 'stop']);
  assert.deepEqual(messages.map(m => m.type), ['host-locked']);
});

test('reports the lock state only for the matching device request', async () => {
  const { FlashSession, notifications } = fixture();
  const controller = new FlashSession({ role: 'controller', native: { platform: 'android' },
    pairing: { type: 'connect-device' }, notify: kind => notifications.push(kind) });
  controller.challenge = challenge;
  controller.devicePlatform = 'windows';
  await controller.receiveSignal({ type: 'host-locked', challenge: 'wrong' });
  assert.deepEqual(notifications, []);
  await controller.receiveSignal({ type: 'host-locked', challenge });
  assert.deepEqual(notifications, ['waiting-unlock']);
  assert.equal(controller.waitingForUnlock, true);
  assert.equal(controller.captureMode, undefined);
});

test('a same-account controller can receive a system Remote Desktop offer while the host is locked', async () => {
  const { session, messages, tick, unlock } = fixture();
  const offer = { state: 'ready', addresses: ['192.168.77.23'], port: 3389 };
  session.peerRemoteDesktop = true;
  session.native.lockedRemoteDesktop = async () => offer;
  const approval = session.approve(true);
  await flush();
  assert.deepEqual(messages[0].remoteDesktop, offer);
  unlock();
  tick();
  await approval;
  assert.deepEqual(messages.map(message => message.type), ['host-locked', 'accept']);
});

test('an explicit watch session does not get a system Remote Desktop offer', async () => {
  const { session, messages, tick, unlock } = fixture();
  session.peerRemoteDesktop = true;
  session.peerStartedViewOnly = true;
  session.native.lockedRemoteDesktop = async () => assert.fail('watch session requested a login offer');
  const approval = session.approve(true);
  await flush();
  assert.equal(messages[0].remoteDesktop, undefined);
  unlock();
  tick();
  await approval;
});

test('a locked controller connection opens the system credential window only once', async () => {
  const { FlashSession } = fixture();
  const target = { address: '192.168.77.23', port: 3389 };
  const events = [];
  const controller = new FlashSession({ role: 'controller', pairing: { type: 'connect-device' },
    native: {
      platform: 'windows',
      localRemoteDesktopTarget: async () => target,
      openRemoteDesktop: async result => { events.push(result); return true; },
    },
    notify: type => events.push(type),
  });
  controller.challenge = challenge;
  const message = { type: 'host-locked', challenge, remoteDesktop: { state: 'ready' } };
  await Promise.all([controller.receiveSignal(message), controller.receiveSignal(message)]);
  await flush();
  assert.deepEqual(events, ['waiting-unlock', 'waiting-unlock', target, 'closed']);
  assert.equal(controller.closed, true);
});

test('does not open Remote Desktop after cancellation or for a viewing-only request', async () => {
  const { FlashSession } = fixture();
  for (const watch of [false, true]) {
    let resolveTarget;
    let lookups = 0;
    const controller = new FlashSession({ role: 'controller', pairing: { type: 'connect-device' },
      native: {
        platform: 'windows',
        localRemoteDesktopTarget: () => {
          lookups++;
          return new Promise(resolve => { resolveTarget = resolve; });
        },
        openRemoteDesktop: async () => assert.fail('the system credential window opened'),
      },
      notify() {},
    });
    controller.startViewOnly = watch;
    controller.challenge = challenge;
    await controller.receiveSignal({ type: 'host-locked', challenge, remoteDesktop: { state: 'ready' } });
    assert.equal(lookups, watch ? 0 : 1);
    controller.close('已取消');
    resolveTarget?.({ address: '192.168.77.23', port: 3389 });
    await flush();
  }
});
