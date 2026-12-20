import assert from 'node:assert/strict';
import { createECDH } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { readConfig } from '../config.mjs';
import { createSignaling } from '../signaling.mjs';

const id = '6A48F120BB01';
const proof = Buffer.alloc(32, 18).toString('base64url');

async function start(t, config = {}, sendCode) {
  const { http, shutdown } = createSignaling({ ...readConfig({ ACCOUNT_DB: ':memory:' }), ...config }, sendCode);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(async () => {
    const closed = once(http, 'close');
    shutdown();
    await closed;
  });
  return `ws://127.0.0.1:${http.address().port}/ws`;
}

async function connect(url, options) {
  const socket = new WebSocket(url, options);
  await once(socket, 'open');
  return socket;
}

async function receive(socket) {
  const [data] = await once(socket, 'message');
  return JSON.parse(data.toString());
}

function send(socket, message) {
  socket.send(JSON.stringify(message));
}

function ask(socket, message) {
  const response = receive(socket);
  send(socket, message);
  return response;
}

test('creates invitations, authorizes two peers, then forwards only opaque signals', { timeout: 5000 }, async t => {
  const url = await start(t);
  const health = await fetch(url.replace('ws://', 'http://').replace('/ws', '/healthz'));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });

  const host = await connect(url);
  assert.deepEqual(await ask(host, { type: 'create', id, proof }), { type: 'created', iceServers: [] });
  const outsider = await connect(url);
  const rejected = await ask(outsider, { type: 'join', id, proof: Buffer.alloc(32, 19).toString('base64url') });
  assert.equal(rejected.code, 'JOIN_DENIED');

  const controller = await connect(url);
  const peer = receive(host);
  assert.deepEqual(await ask(controller, { type: 'join', id, proof }), { type: 'joined', iceServers: [] });
  assert.deepEqual(await peer, { type: 'peer' });
  const duplicate = await connect(url);
  assert.equal((await ask(duplicate, { type: 'join', id, proof })).code, 'JOIN_DENIED');

  const packet = { type: 'signal', seq: 1, iv: 'AQEBAQEBAQEBAQEB', data: 'abcde'.repeat(15_000) };
  const forwarded = receive(host);
  send(controller, packet);
  assert.deepEqual(await forwarded, packet);
  const reply = receive(controller);
  send(host, packet);
  assert.deepEqual(await reply, packet);

  const left = receive(host);
  assert.equal((await ask(controller, packet)).code, 'INVALID_SIGNAL');
  assert.deepEqual(await left, { type: 'left' });
  const reused = await connect(url);
  assert.equal((await ask(reused, { type: 'join', id, proof })).code, 'JOIN_DENIED');
});

test('resumes an interrupted socket in the original room and delivers missed signals', { timeout: 5000 }, async t => {
  const url = await start(t);
  const host = await connect(url, 'flash-resume-v1');
  const viewer = await connect(url, 'flash-resume-v1');
  const created = await ask(host, { type: 'create', id, proof });
  const peer = receive(host);
  const joined = await ask(viewer, { type: 'join', id, proof });
  await peer;
  const disconnected = once(viewer, 'close');
  viewer.terminate();
  await disconnected;
  const packet = { type: 'signal', seq: 1, iv: 'AQEBAQEBAQEBAQEB', data: 'a'.repeat(24) };
  send(host, packet);
  const wrong = await connect(url, 'flash-resume-v1');
  const request = { type: 'resume-session', id, role: 'controller', received: 0 };
  assert.equal((await ask(wrong, { ...request, ticket: created.ticket })).code, 'RESUME_DENIED');
  const resumed = await connect(url, 'flash-resume-v1');
  const replies = [];
  const done = new Promise(resolve => resumed.on('message', data => {
    replies.push(JSON.parse(data));
    if (replies.length === 2) resolve();
  }));
  send(resumed, { ...request, ticket: joined.ticket });
  await done;
  assert.deepEqual(replies, [{ type: 'resumed', received: 0 }, packet]);
  const left = receive(host);
  resumed.close(1000);
  assert.deepEqual(await left, { type: 'left' });
});

test('advertises STUN only even when legacy TURN settings are present', { timeout: 5000 }, async t => {
  const config = readConfig({
    ACCOUNT_DB: ':memory:',
    STUN_URLS: 'stun:stun.example.com:3478',
    TURN_URLS: 'turn:turn.example.com:3478?transport=udp, turns:turn.example.com:5349?transport=tcp'
  });
  const url = await start(t, config);
  const host = await connect(url);
  const controller = await connect(url);
  const created = await ask(host, { type: 'create', id, proof });
  const joined = await ask(controller, { type: 'join', id, proof });
  for (const { iceServers } of [created, joined]) {
    assert.deepEqual(iceServers, [{ urls: config.stunUrls }]);
  }
});

test('expires unused invitations and closes sessions when a peer leaves', { timeout: 5000 }, async t => {
  const url = await start(t, { invitationMs: 200, heartbeatMs: 100 });
  const host = await connect(url);
  assert.equal((await ask(host, { type: 'create', id, proof })).type, 'created');
  assert.equal((await receive(host)).code, 'INVITATION_EXPIRED');
  const controller = await connect(url);
  assert.equal((await ask(controller, { type: 'join', id, proof })).code, 'JOIN_DENIED');
});

test('requires TLS forwarding when running behind a trusted local proxy', { timeout: 5000 }, async t => {
  const url = await start(t, { trustLoopbackProxy: true, requireProxyTls: true });
  await assert.rejects(connect(url), /403/);
  const client = await connect(url, { headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '192.0.2.14' } });
  assert.equal((await ask(client, { type: 'create', id, proof })).type, 'created');
});

test('validates the STUN, SMTP and proxy configuration', () => {
  assert.throws(() => readConfig({ STUN_URLS: 'turn:turn.example.com' }), /ICE/);
  assert.throws(() => readConfig({ SMTP_USER: 'one@example.com' }), /SMTP/);
  assert.throws(() => readConfig({ HOST: '0.0.0.0', TRUST_LOOPBACK_PROXY: '1' }), /HOST/);
});

test('resets a password by email, consumes the code and revokes existing logins', { timeout: 7000 }, async t => {
  const mail = new Map();
  const url = await start(t, {}, (email, code, purpose) => mail.set(`${purpose}:${email}`, code));
  async function call(action, fields) {
    const socket = await connect(url);
    return ask(socket, { type: 'account', action, ...fields });
  }
  const email = 'reset-user@example.com';
  const password = 'original password';
  const newPassword = 'different password';
  const { challengeId: registrationId } = await call('send-code', { purpose: 'register', email, password });
  const registrationCode = mail.get(`register:${email}`);
  assert.equal((await call('reset-password', { challengeId: registrationId, code: registrationCode, password: newPassword })).code, 'INVALID_CODE');
  const { token } = await call('verify', { challengeId: registrationId, code: registrationCode });
  assert.ok(token);
  const key = createECDH('prime256v1');
  key.generateKeys();
  const device = { id: Buffer.alloc(16, 29).toString('base64url'), name: '测试电脑',
    platform: 'windows', publicKey: key.getPublicKey().toString('base64url') };
  assert.equal((await call('register-device', { token, ...device })).type, 'account-result');
  const listening = await connect(url);
  assert.equal((await ask(listening, { type: 'listen-device', token, deviceId: device.id })).type, 'device-listening');

  const unknown = await call('request-password-reset', { email: 'unknown@example.com' });
  const challenge = await call('request-password-reset', { email: ' RESET-USER@example.com ' });
  assert.deepEqual(unknown, { ...challenge, challengeId: unknown.challengeId });
  assert.match(unknown.challengeId, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge.expiresIn, 600);
  assert.equal(mail.has('reset:unknown@example.com'), false);
  const code = mail.get(`reset:${email}`);
  assert.match(code, /^\d{6}$/);
  assert.equal((await call('request-password-reset', { email })).code, 'RATE_LIMIT');
  const fields = { challengeId: challenge.challengeId, code, password: newPassword };
  assert.equal((await call('verify', fields)).code, 'INVALID_CODE');
  assert.equal((await call('reset-password', { ...fields, code: code === '000000' ? '000001' : '000000' })).code, 'INVALID_CODE');
  assert.equal((await call('reset-password', { ...fields, password: 'short' })).code, 'INVALID_PASSWORD');
  assert.ok((await call('login', { email, password })).token);

  const disconnected = receive(listening);
  const attempts = await Promise.all([call('reset-password', fields), call('reset-password', fields)]);
  assert.deepEqual(attempts.filter(result => result.type === 'account-result'), [{ type: 'account-result' }]);
  assert.equal(attempts.filter(result => result.code === 'INVALID_CODE').length, 1);
  assert.equal((await disconnected).code, 'AUTH_REQUIRED');
  assert.equal((await call('devices', { token })).code, 'AUTH_REQUIRED');
  assert.equal((await call('login', { email, password })).code, 'INVALID_CREDENTIALS');
  const login = await call('login', { email, password: newPassword });
  assert.ok(login.token);
  assert.equal((await call('devices', { token: login.token })).devices[0].id, device.id);
});

test('verifies account codes and isolates device discovery and signaling by account', { timeout: 7000 }, async t => {
  const codes = new Map();
  const url = await start(t, {}, (email, code) => codes.set(email, code));
  const call = async (action, fields) => ask(await connect(url), { type: 'account', action, ...fields });
  async function register(email) {
    const { challengeId } = await call('send-code', { purpose: 'register', email, password: 'test password' });
    const code = codes.get(email);
    const wrong = code === '000000' ? '111111' : '000000';
    assert.equal((await call('verify', { challengeId, code: wrong })).code, 'INVALID_CODE');
    const result = await call('verify', { challengeId, code });
    assert.equal(result.email, email);
    assert.equal((await call('verify', { challengeId, code })).code, 'INVALID_CODE');
    return result.token;
  }
  const owner = await register('owner@example.com');
  const other = await register('other@example.com');
  const signedIn = await call('login', { email: 'owner@example.com', password: 'test password' });
  assert.ok(signedIn.token);
  assert.equal((await call('devices', { token: signedIn.token })).type, 'account-result');
  assert.equal((await call('login', { email: 'owner@example.com', password: 'wrong password' })).code, 'INVALID_CREDENTIALS');
  assert.equal((await call('send-code', { purpose: 'login', email: 'owner@example.com', password: 'wrong password' })).code, 'INVALID_CREDENTIALS');

  const deviceId = Buffer.alloc(16, 42).toString('base64url');
  const key = createECDH('prime256v1');
  const publicKey = key.generateKeys().toString('base64url');
  const device = { id: deviceId, publicKey, platform: 'windows', name: 'Remote PC' };
  const phoneId = Buffer.alloc(16, 44).toString('base64url');
  const phone = { id: phoneId, publicKey, platform: 'android', name: 'Example Phone', controllerOnly: true };
  const phoneDetails = { model: 'Example Phone', manufacturer: 'Example', androidVersion: '16', formFactor: 'phone' };
  const details = { cpu: 'Example processor', network: 'Example NIC', memoryMb: 8192, mac: '58:01:02:03:04:05',
    apps: [{ id: Buffer.alloc(16, 45).toString('base64url'), name: 'Photo Editor' }] };
  assert.equal((await call('register-device', { token: owner, ...device, platform: 'android' })).code, 'INVALID_DEVICE');
  const registeredPhone = await call('register-device', { token: owner, ...phone });
  assert.equal(registeredPhone.type, 'account-result');
  assert.equal(registeredPhone.androidHost, true);
  assert.equal((await call('register-device', { token: owner, ...phone,
    details: { ...details, ...phoneDetails, model: ' Example Phone\u0000 ', serial: 'private', ip: '192.0.2.3' }
  })).type, 'account-result');
  assert.equal((await call('register-device', { token: owner, ...phone })).type, 'account-result');
  assert.equal((await ask(await connect(url), { type: 'listen-device', token: owner, deviceId: phoneId })).code, 'DEVICE_NOT_FOUND');
  assert.equal((await call('register-device', { token: owner, ...device, details: { ...details, username: 'private', path: '/tmp' } })).type, 'account-result');
  assert.equal((await call('rename-device', { token: other, deviceId, name: '其他账号' })).code, 'DEVICE_NOT_FOUND');
  assert.equal((await call('remove-device', { token: other, deviceId })).code, 'DEVICE_NOT_FOUND');
  assert.equal((await call('rename-device', { token: owner, deviceId, name: '  ' })).code, 'INVALID_DEVICE_NAME');
  assert.equal((await call('rename-device', { token: owner, deviceId, name: ' 工作电脑 ' })).name, '工作电脑');
  assert.equal((await call('register-device', { token: owner, ...device })).type, 'account-result');
  assert.deepEqual((await call('devices', { token: other })).devices, []);
  assert.deepEqual((await call('devices', { token: other, includeControllers: true })).devices, []);
  const allDevices = (await call('devices', { token: owner, includeControllers: true })).devices;
  assert.deepEqual(allDevices.map(item => item.platform).sort(), ['android', 'windows']);
  assert.deepEqual(allDevices.find(item => item.id === phoneId).details, phoneDetails);
  for (const formFactor of ['tablet', 'invalid']) {
    await call('register-device', { token: owner, ...phone, details: { ...phoneDetails, formFactor } });
    const listed = (await call('devices', { token: owner, includeControllers: true })).devices;
    assert.equal(listed.find(item => item.id === phoneId).details.formFactor, formFactor === 'tablet' ? 'tablet' : undefined);
  }
  assert.deepEqual((await call('devices', { token: owner })).devices.map(item => item.platform), ['windows']);
  const registered = (await call('devices', { token: owner })).devices[0];
  assert.equal(registered.online, false);
  assert.equal(registered.name, '工作电脑');
  assert.deepEqual(registered.details, details);
  const phoneTag = Buffer.alloc(32, 9).toString('base64url');
  await call('register-device', { token: owner, ...phone, phoneTag });
  await call('rename-device', { token: owner, deviceId: phoneId, name: '我的手机' });
  const reinstalled = { ...phone, id: Buffer.alloc(16, 100).toString('base64url'),
    publicKey: createECDH('prime256v1').generateKeys().toString('base64url'), phoneTag };
  assert.equal((await call('register-device', { token: owner, ...reinstalled })).type, 'account-result');
  const phones = (await call('devices', { token: owner, includeControllers: true })).devices.filter(d => d.platform === 'android');
  assert.deepEqual(phones.map(d => [d.id, d.name]), [[reinstalled.id, '我的手机']]);
  const listener = await connect(url);
  assert.equal((await ask(listener, { type: 'listen-device', token: owner, deviceId })).type, 'device-listening');
  assert.equal((await call('devices', { token: owner })).devices[0].online, true);

  const payload = { type: 'connect-device', deviceId, id, proof, publicKey, iv: 'A'.repeat(16), data: 'B'.repeat(68) };
  assert.equal((await ask(await connect(url), { ...payload, deviceId: reinstalled.id, token: owner })).code, 'DEVICE_OFFLINE');
  const listenPhone = { type: 'listen-device', deviceId: reinstalled.id, androidHost: true };
  assert.equal((await ask(await connect(url), { ...listenPhone, token: other })).code, 'DEVICE_NOT_FOUND');
  const phoneListener = await connect(url);
  assert.equal((await ask(phoneListener, { ...listenPhone, token: owner })).type, 'device-listening');
  const onlinePhone = (await call('devices', { token: owner, includeControllers: true })).devices.find(item => item.id === reinstalled.id);
  assert.equal(onlinePhone.online, true);
  assert.equal((await ask(await connect(url), { ...payload, deviceId: reinstalled.id, token: other })).code, 'DEVICE_OFFLINE');
  const phoneController = await connect(url);
  const phoneJoined = receive(phoneController);
  const phoneRequest = await askAndReceive(phoneController, phoneListener, { ...payload, id: 'B'.repeat(12), deviceId: reinstalled.id, token: owner });
  assert.equal(phoneRequest.type, 'device-request');
  const phoneHost = await connect(url);
  assert.equal((await ask(phoneHost, { type: 'accept-device', requestId: phoneRequest.requestId, proof, token: owner })).type, 'created');
  assert.equal((await phoneJoined).type, 'joined');
  assert.equal((await call('devices', { token: owner, includeControllers: true })).devices.find(item => item.id === reinstalled.id).busy, true);
  const removedPhone = [receive(phoneListener), receive(phoneHost), receive(phoneController)];
  assert.equal((await call('remove-device', { token: owner, deviceId: reinstalled.id })).type, 'account-result');
  assert.deepEqual((await Promise.all(removedPhone)).map(reply => reply.code), ['DEVICE_REMOVED', 'DEVICE_REMOVED', 'DEVICE_REMOVED']);
  assert.equal((await ask(await connect(url), { ...listenPhone, token: owner })).code, 'DEVICE_REMOVED');

  assert.equal((await ask(await connect(url), { ...payload, token: other })).code, 'DEVICE_OFFLINE');
  const controller = await connect(url);
  const joined = receive(controller);
  const request = await askAndReceive(controller, listener, { ...payload, token: owner });
  assert.equal(request.type, 'device-request');
  const accept = { type: 'accept-device', requestId: request.requestId, proof };
  assert.equal((await ask(await connect(url), { ...accept, token: other })).code, 'JOIN_DENIED');
  const host = await connect(url);
  assert.equal((await ask(host, { ...accept, token: owner })).type, 'created');
  assert.equal((await joined).type, 'joined');

  const packet = { type: 'signal', seq: 1, iv: 'A'.repeat(16), data: 'B'.repeat(22) };
  assert.deepEqual(await askAndReceive(host, controller, packet), packet);
  assert.equal((await call('devices', { token: owner })).devices[0].busy, true);
  const disconnected = [receive(listener), receive(host), receive(controller)];
  assert.equal((await call('remove-device', { token: owner, deviceId })).type, 'account-result');
  assert.deepEqual((await Promise.all(disconnected)).map(reply => reply.code), ['DEVICE_REMOVED', 'DEVICE_REMOVED', 'DEVICE_REMOVED']);
  assert.deepEqual((await call('devices', { token: owner })).devices, []);
  assert.equal((await call('register-device', { token: owner, ...device })).code, 'DEVICE_REMOVED');
  assert.equal((await ask(await connect(url), { ...payload, token: owner })).code, 'DEVICE_OFFLINE');
  const newDeviceId = Buffer.alloc(16, 43).toString('base64url');
  assert.equal((await call('register-device', { token: owner, ...device, id: newDeviceId })).type, 'account-result');
  assert.equal((await call('devices', { token: owner })).devices[0].name, device.name);
  const restored = await connect(url);
  assert.equal((await ask(restored, { type: 'listen-device', token: owner, deviceId: newDeviceId })).type, 'device-listening');
  const revoked = receive(restored);
  await call('logout', { token: owner });
  assert.equal((await revoked).code, 'AUTH_REQUIRED');
  assert.equal((await call('devices', { token: owner })).code, 'AUTH_REQUIRED');
});

function askAndReceive(sender, recipient, message) {
  const result = receive(recipient);
  send(sender, message);
  return result;
}
