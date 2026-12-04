'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const globals = { performance, clearTimeout, setTimeout };
vm.runInNewContext(readFileSync(join(__dirname, '../client/session.js'), 'utf8'), globals);

function createSession(quality = { resolution: 1080, framerate: 60, bitrate: 0 }) {
  const session = new globals.FlashSession({ role: 'host' });
  session.videoQuality = quality;
  const applied = [];
  let packetsSent = 0;
  let totalPacketSendDelay = 0;
  let timestamp = 0;
  let bytesSent = 0;
  let framesEncoded = 0;
  let totalEncodeTime = 0;
  let report;
  const phase = session.phase = {
    connected: true,
    pc: { signalingState: 'stable' },
    videoSender: {
      track: { getSettings: () => ({ width: 1920, height: 1080 }) },
      getStats: async () => report,
      getParameters: () => ({ encodings: [{}] }),
      setParameters: async params => { applied.push(params.encodings[0].maxBitrate); },
    },
  };
  const sample = ({ rtt = 0.12, delay = 0.008, bandwidth = 2400000, packets = 100, bitrate = 1600000,
    frames = 0, encodeMs = 0, sampleMs = 500 } = {}) => {
    packetsSent += packets;
    totalPacketSendDelay += packets * delay;
    timestamp += sampleMs;
    bytesSent += bitrate * sampleMs / 8000;
    framesEncoded += frames;
    totalEncodeTime += frames * encodeMs / 1000;
    report = new Map([
      ['video', { id: 'video', type: 'outbound-rtp', kind: 'video', transportId: 'transport',
        packetsSent, totalPacketSendDelay, timestamp, bytesSent, framesEncoded, totalEncodeTime }],
      ['transport', { selectedCandidatePairId: 'pair' }],
      ['pair', { currentRoundTripTime: rtt, availableOutgoingBitrate: bandwidth }],
    ]);
    return session.sampleVideoBudget(phase);
  };
  return { session, phase, applied, sample };
}

test('backs off a queued high-RTT stream and gradually recovers video bitrate', async () => {
  const { applied, sample } = createSession();
  await sample();
  await sample({ rtt: 0.004, delay: 0.022 });
  assert.deepEqual(applied, []);
  await sample({ delay: 0.022 });
  assert.deepEqual(applied, [2040000]);
  await sample();
  await sample();
  assert.equal(applied.length, 1);
  await sample();
  assert.deepEqual(applied, [2040000, 2448000]);
});

test('preserves an explicitly selected bitrate while a session is congested', async () => {
  const { session, applied, sample } = createSession();
  session.videoQuality = { bitrate: 8, framerate: 60, resolution: 1080 };
  await sample({ delay: 0.08 });
  await sample({ delay: 0.10 });
  assert.deepEqual(applied, []);
});

test('backs off an accumulating scroll queue on the first fast sample while keeping the default 1080p', async () => {
  const { session, phase, applied, sample } = createSession(globals.FlashSession.defaultVideoQuality);
  session.control = session.desktopLatency = phase.desktopQuality = true;
  session.native = { platform: 'windows' };
  phase.videoBitrateCap = 5000000;
  phase.videoFrameRate = 60;
  const busy = { rtt: 0.004, bandwidth: 9500000, bitrate: 4000000, frames: 12, sampleMs: 200 };
  await sample(busy);
  await sample({ ...busy, delay: 0.016 });
  assert.equal(applied.length, 0);
  phase.scrollUntil = performance.now() + 750;
  await sample({ ...busy, delay: 0.016 });
  assert.equal(phase.videoBitrateCap, 3700000);
  assert.equal(phase.videoResolution, 1080);
  assert.ok(phase.videoFrameRate >= 30);
  await sample({ ...busy, delay: 0.016 });
  assert.equal(phase.videoBitrateCap, 3700000);
});

test('reports Windows playback pressure between inputs and still accepts the shorter scroll sample', () => {
  const session = new globals.FlashSession({ role: 'controller' });
  session.control = session.desktopLatency = true;
  const messages = [];
  const initial = { id: 'video', timestamp: 1000, jitterBufferEmittedCount: 20, jitterBufferDelay: 1,
    framesDecoded: 20, totalDecodeTime: 0.1 };
  const later = { ...initial, timestamp: 1210, jitterBufferEmittedCount: 24, jitterBufferDelay: 1.4,
    framesDecoded: 24, totalDecodeTime: 0.12 };
  const phase = session.phase = { connected: true, controlChannel: { readyState: 'open', bufferedAmount: 0,
    send: packet => messages.push(JSON.parse(packet)) } };
  session.reportVideoPlayback(phase, initial);
  session.reportVideoPlayback(phase, later);
  assert.equal(messages.length, 0);
  session.reportVideoPlayback(phase, { ...later, timestamp: 1250 });
  assert.deepEqual(messages, [{ type: 'video-playback', bufferMs: 100, decodeMs: 5 }]);
  phase.viewerScrollUntil = performance.now() + 750;
  session.reportVideoPlayback(phase, { ...later, timestamp: 1450, jitterBufferEmittedCount: 28, jitterBufferDelay: 1.8,
    framesDecoded: 28, totalDecodeTime: 0.14 });
  assert.deepEqual(messages.at(-1), { type: 'video-playback', bufferMs: 100, decodeMs: 5 });
  assert.equal(messages.length, 2);
});

test('reserves cellular bandwidth and reduces resolution before reducing frame rate', async () => {
  const { phase, sample, applied } = createSession();
  phase.interactiveWan = true;
  phase.videoBitrateCap = 2000000;
  let encoding;
  const apply = phase.videoSender.setParameters;
  phase.videoSender.setParameters = async parameters => {
    encoding = parameters.encodings[0];
    await apply(parameters);
  };
  await sample({ rtt: 0.04 });
  await sample({ rtt: 0.04, delay: 0.016, bandwidth: 1500000 });
  assert.deepEqual(applied, [1080000]);
  assert.equal(encoding.maxFramerate, 60);
  assert.equal(encoding.scaleResolutionDownBy, 1);
  await sample({ rtt: 0.04, delay: 0.005, bandwidth: 3600000 });
  assert.equal(encoding.scaleResolutionDownBy, 1);
});

test('treats a high manual quality setting as a ceiling on a congested cellular path', async () => {
  const { session, phase, sample, applied } = createSession();
  phase.interactiveWan = true;
  session.videoQuality = { bitrate: 30, framerate: 144, resolution: 480 };
  phase.videoSender.track.getSettings = () => ({ width: 766, height: 480 });
  let encoding;
  const apply = phase.videoSender.setParameters;
  phase.videoSender.setParameters = async parameters => {
    encoding = parameters.encodings[0];
    await apply(parameters);
  };
  await sample({ rtt: 0.04 });
  await sample({ rtt: 0.04, delay: 0.018, bandwidth: 1200000 });
  assert.deepEqual(applied, [864000]);
  assert.equal(encoding.maxFramerate, 60);
  assert.deepEqual(session.videoQuality, { bitrate: 30, framerate: 144, resolution: 480 });
});

test('automatic resolution moves to 720p, preserves the selected FPS, and cannot choose a lower tier', async () => {
  const { phase, sample } = createSession({ resolution: 0, framerate: 60, bitrate: 0 });
  phase.interactiveWan = true;
  phase.videoBitrateCap = 5500000;
  await sample({ rtt: 0.04 });
  await sample({ rtt: 0.04, delay: 0.016, bandwidth: 4000000 });
  assert.equal(phase.videoBitrateCap, 2880000);
  assert.equal(phase.videoResolution, 720);
  assert.equal(phase.videoFrameRate, 60);
  await sample({ rtt: 0.04, delay: 0.016, bandwidth: 500000 });
  assert.equal(phase.videoResolution, 720);
  assert.equal(phase.videoFrameRate, 60);
});

test('default resolution stays at 1080p during congestion while automatic FPS adapts', async () => {
  const { phase, sample } = createSession(globals.FlashSession.defaultVideoQuality);
  assert.equal(globals.FlashSession.defaultVideoQuality.resolution, 1080);
  let params;
  phase.videoSender.setParameters = async value => { params = value; };
  phase.interactiveWan = true;
  phase.videoBitrateCap = 3000000;
  await sample();
  await sample({ delay: 0.03, bandwidth: 900000 });
  assert.equal(phase.videoResolution, 1080);
  assert.equal(params.encodings[0].scaleResolutionDownBy, 1);
  assert.equal(params.encodings[0].maxFramerate, 15);
  assert.equal(params.degradationPreference, 'maintain-resolution');
});

test('automatic resolution can promote a 4K source after sustained bandwidth and backs off under congestion', async () => {
  const { phase, sample } = createSession({ resolution: 0, framerate: 60, bitrate: 0 });
  phase.videoSender.track.getSettings = () => ({ width: 3840, height: 2160 });
  phase.videoBitrateCap = 24000000;
  await sample({ bandwidth: 38000000 });
  for (let i = 0; i < 5; i++) await sample({ bandwidth: 38000000 });
  assert.notEqual(phase.videoResolution, 2160);
  await sample({ bandwidth: 38000000 });
  assert.equal(phase.videoResolution, 2160);
  await sample({ delay: 0.04, bandwidth: 7200000 });
  assert.equal(phase.videoResolution, 1080);
});

test('a new viewer sends compatible defaults only to hosts without automatic quality options', () => {
  const session = new globals.FlashSession({ role: 'controller' });
  const messages = [];
  session.viewerOptions = true;
  session.phase = { connected: true, controlChannel: { readyState: 'open', send: data => messages.push(JSON.parse(data)) } };
  assert.equal(session.setViewerQuality(0, 0, 0).framerate, 60);
  assert.deepEqual(messages[0], { type: 'video-quality', bitrate: 0, framerate: 60, resolution: 1080 });
  session.automaticQualityOptions = true;
  assert.equal(session.setViewerQuality(0, 0, 0).resolution, 0);
  assert.deepEqual(messages[1], { type: 'video-quality', bitrate: 0, framerate: 0, resolution: 0 });
});

test('a Windows host cuts the video budget when the viewer is buffering despite a short round trip', async () => {
  const { session, phase, sample, applied } = createSession(globals.FlashSession.defaultVideoQuality);
  session.desktopLatency = session.control = true;
  phase.videoBitrateCap = 2000000;
  await sample({ rtt: 0.009, delay: 0.002, bandwidth: 12000000 });
  session.receiveControl(phase, JSON.stringify({ type: 'video-playback', bufferMs: 140, decodeMs: 4 }));
  await sample({ rtt: 0.009, delay: 0.002, bandwidth: 12000000 });
  assert.deepEqual(applied, [1300000]);
  assert.equal(phase.videoFrameRate, 15);
  assert.equal(phase.videoResolution, 1080);
  for (let i = 0; i < 4; i++) await sample({ rtt: 0.009, delay: 0.002, bandwidth: 12000000 });
  assert.deepEqual(applied, [1300000]);
});

test('Android viewing a Windows desktop reports recent playback delay and skips view-only sessions', () => {
  const messages = [];
  const viewer = new globals.FlashSession({ role: 'controller', native: { platform: 'android' } });
  viewer.viewerOptions = viewer.control = true;
  const phase = viewer.phase = {
    connected: true, controlChannel: { readyState: 'open', bufferedAmount: 0, send: data => messages.push(JSON.parse(data)) },
  };
  viewer.reportVideoPlayback(phase, { id: 'video', timestamp: 1000, jitterBufferDelay: 1, jitterBufferEmittedCount: 20,
    totalDecodeTime: 0.1, framesDecoded: 20 });
  viewer.reportVideoPlayback(phase, { id: 'video', timestamp: 1250, jitterBufferDelay: 1.6, jitterBufferEmittedCount: 26,
    totalDecodeTime: 0.136, framesDecoded: 26 });
  assert.deepEqual(messages, [{ type: 'video-playback', bufferMs: 100, decodeMs: 6 }]);
  viewer.clipboardViewOnly = true;
  viewer.reportVideoPlayback(phase, { id: 'video', timestamp: 3000, jitterBufferDelay: 5, jitterBufferEmittedCount: 60 });
  assert.equal(messages.length, 1);
});

test('Android prefers an accelerated WebRTC decoder while keeping the other negotiated codecs available', async () => {
  const codecs = ['H265', 'H264', 'AV1', 'rtx'].map(name => ({ mimeType: `video/${name}` }));
  const probe = [];
  const sandbox = {
    clearTimeout, setTimeout, RTCRtpReceiver: { getCapabilities: () => ({ codecs }) },
    navigator: { mediaCapabilities: { decodingInfo: async config => {
      probe.push(config);
      return { supported: true, powerEfficient: config.video.contentType === 'video/H264', smooth: true };
    } } },
  };
  vm.runInNewContext(readFileSync(join(__dirname, '../client/session.js'), 'utf8'), sandbox);
  const android = new sandbox.FlashSession({ role: 'controller', native: { platform: 'android' } });
  android.control = true;
  android.captureMode = 'video';
  let preferred;
  const video = { receiver: { track: { kind: 'video' } }, setCodecPreferences: value => { preferred = Array.from(value); } };
  const pc = {
    getTransceivers: () => [video], createAnswer: async () => ({ sdp: '' }), setLocalDescription: async answer => { pc.localDescription = answer; },
  };
  android.makePeer = () => android.phase = { pc };
  android.setPeerDescription = android.send = android.flushLocal = async () => {};
  await android.answer({ epoch: 1 });
  assert.deepEqual(preferred, [codecs[1], codecs[0], codecs[2], codecs[3]]);
  assert.ok(probe.every(config => config.type === 'webrtc' && config.video.height === 1080 && config.video.framerate === 60));
});

test('Android caps only automatic resolution under sustained decoding pressure and recovers after stable playback', () => {
  let now = 0;
  const sandbox = { performance: { now: () => now } };
  vm.runInNewContext(readFileSync(join(__dirname, '../client/session.js'), 'utf8'), sandbox);
  const viewer = new sandbox.FlashSession({ role: 'controller', native: { platform: 'android' } });
  viewer.viewerOptions = viewer.automaticQualityOptions = true;
  const sent = [];
  const phase = viewer.phase = {
    connected: true, controlChannel: { readyState: 'open', send: data => sent.push(JSON.parse(data)) },
  };
  const frames = { frameWidth: 1920, frameHeight: 1080 };
  const sample = (decodeMs, bufferMs = 22) => {
    now += 550;
    viewer.adjustAndroidDecodeResolution(phase, frames, { fps: 48, decodeMs, bufferMs });
  };
  viewer.setViewerQuality(8, 60, 0);
  now = 4000;
  for (let i = 0; i < 8; i++) sample(3, 210);
  for (let i = 0; i < 3; i++) sample(21);
  assert.equal(sent.length, 1);
  sample(21);
  assert.deepEqual(sent.at(-1), { type: 'video-quality', bitrate: 8, framerate: 60, resolution: 720 });
  for (let i = 0; i < 29; i++) sample(5);
  assert.equal(sent.at(-1).resolution, 0);
  viewer.setViewerQuality(8, 60, 1080);
  now += 11000;
  for (let i = 0; i < 8; i++) sample(21);
  assert.equal(sent.length, 4);
  assert.equal(sent.at(-1).resolution, 1080);
});

test('the Windows host uses Android playback reports to reduce a congested video budget', async () => {
  const { session, phase, sample, applied } = createSession(globals.FlashSession.defaultVideoQuality);
  session.peerInteractiveVideo = session.control = true;
  phase.interactiveWan = true;
  phase.videoBitrateCap = 4000000;
  await sample({ bandwidth: 10000000 });
  session.receiveControl(phase, JSON.stringify({ type: 'video-playback', bufferMs: 303, decodeMs: 3 }));
  await sample({ bandwidth: 10000000 });
  assert.deepEqual(applied, [2600000]);
  assert.equal(phase.videoResolution, 1080);
});

test('reliable button transitions and move barriers stay on the selected input stream', () => {
  const inputMessages = [], controlMessages = [], received = [];
  const channel = messages => ({ readyState: 'open', bufferedAmount: 0, send: data => messages.push(JSON.parse(data)) });
  const viewer = new globals.FlashSession({ role: 'controller' });
  viewer.control = true;
  const controllerPhase = viewer.phase = { connected: true, inputChannel: channel(inputMessages),
    controlChannel: channel(controlMessages), pointerBarrier: 0, pointerSeq: 0 };
  const host = new globals.FlashSession({ role: 'host', native: { capabilities: {}, input: input => received.push(input.action) } });
  host.control = true;
  const hostPhase = host.phase = { connected: true, pointerBarrier: 0, pointerSeq: 0 };
  const point = { x: 0.5, y: 0.75 };
  viewer.sendInput({ action: 'down', ...point, button: 0 });
  viewer.sendInput({ action: 'up', ...point, button: 0 });
  assert.deepEqual(controlMessages, []);
  assert.equal(controllerPhase.inputLane, controllerPhase.inputChannel);
  host.receiveInputPacket(hostPhase, JSON.stringify(inputMessages[0]));
  host.receiveInputPacket(hostPhase, JSON.stringify({ action: 'move', ...point, seq: 1, barrier: 0 }), true);
  host.receiveInputPacket(hostPhase, JSON.stringify({ action: 'move', ...point, seq: 2, barrier: 1 }), true);
  host.receiveInputPacket(hostPhase, JSON.stringify(inputMessages[1]));
  assert.deepEqual(received, ['down', 'move', 'up']);
});

test('desktop auto quality keeps the 720p floor during sustained LAN congestion', async () => {
  const { session, phase, sample } = createSession({ resolution: 0, framerate: 0, bitrate: 0 });
  session.desktopLatency = session.control = phase.desktopQuality = true;
  phase.videoBitrateCap = 2000000;
  let params;
  phase.videoSender.setParameters = async value => { params = value; };
  await sample({ rtt: 0.09 });
  for (let i = 0; i < 4; i++) await sample({ rtt: 0.09, delay: 0.02, bandwidth: 250000 });
  assert.equal(phase.videoBitrateCap, 1350000);
  assert.equal(phase.videoResolution, 720);
  assert.equal(params.encodings[0].maxFramerate, 30);
  assert.equal(params.degradationPreference, 'maintain-resolution');
});

test('desktop auto quality recovers after a low estimate on a still screen', async () => {
  const { session, phase, sample } = createSession({ resolution: 0, framerate: 0, bitrate: 0 });
  session.desktopLatency = session.control = phase.desktopQuality = true;
  phase.videoBitrateCap = 1350000;
  phase.videoResolution = 720;
  for (let i = 0; i < 40; i++) await sample({ rtt: 0.02, bandwidth: 120000, bitrate: 20000, packets: 5, delay: 0.004 });
  assert.ok(phase.videoBitrateCap > 5000000);
  assert.equal(phase.videoResolution, 1080);
});

test('short-RTT desktop motion probes 60 fps before the full-screen bitrate estimate permits it', async () => {
  const { session, phase, sample } = createSession(globals.FlashSession.defaultVideoQuality);
  session.native = { platform: 'windows' };
  session.desktopLatency = session.control = phase.desktopQuality = phase.localNetwork = true;
  phase.videoFrameRate = 30;
  phase.videoBitrateCap = 2000000;
  phase.captureBurstUntil = performance.now() + 280;
  const motion = { rtt: 0.018, delay: 0.002, bandwidth: 2000000, bitrate: 1100000, frames: 8, encodeMs: 4, sampleMs: 250 };
  await sample(motion);
  await sample(motion);
  assert.equal(phase.videoFrameRate, 30);
  await sample(motion);
  assert.equal(phase.videoFrameRate, 60);
  await sample({ ...motion, delay: 0.04, bandwidth: 650000 });
  assert.equal(phase.videoFrameRate, 30);
  assert.equal(phase.videoResolution, 1080);
});

test('Windows auto FPS uses affordable motion frames and backs off again on encoder pressure', async () => {
  const { session, phase, sample } = createSession({ resolution: 1080, framerate: 0, bitrate: 2 });
  session.native = { platform: 'windows' };
  session.desktopLatency = session.control = phase.desktopQuality = true;
  phase.videoBitrateCap = 2000000;
  phase.videoFrameRate = 15;
  const lightMotion = { rtt: 0.02, delay: 0.004, bandwidth: 2800000, bitrate: 160000, frames: 8, encodeMs: 4 };
  await sample(lightMotion);
  await sample(lightMotion);
  assert.equal(phase.videoFrameRate, 15);
  await sample(lightMotion);
  assert.equal(phase.videoFrameRate, 30);
  for (let i = 0; i < 5; i++) await sample(lightMotion);
  assert.equal(phase.videoFrameRate, 30);
  await sample(lightMotion);
  assert.equal(phase.videoFrameRate, 60);
  assert.equal(phase.videoResolution, 1080);
  await sample({ ...lightMotion, encodeMs: 24 });
  assert.equal(phase.videoFrameRate, 30);
  const overloaded = { ...lightMotion, sampleMs: 250, frames: 5, encodeMs: 39 };
  await sample(overloaded);
  assert.equal(phase.videoFrameRate, 30);
  await sample(lightMotion);
  await sample(overloaded);
  await sample(overloaded);
  assert.equal(phase.videoFrameRate, 30);
  await sample(overloaded);
  assert.equal(phase.videoFrameRate, 15);
});

test('a cold Windows WAN encoder does not lock an idle desktop to 15 fps', async () => {
  const { session, phase, sample, applied } = createSession(globals.FlashSession.defaultVideoQuality);
  session.native = { platform: 'windows' };
  session.control = phase.desktopQuality = phase.interactiveWan = true;
  phase.videoBitrateCap = 1450000;
  const still = { rtt: 0.021, delay: 0, bandwidth: 619492, packets: 4, bitrate: 14000, frames: 4 };
  await sample(still);
  await sample({ ...still, bandwidth: 612194, bitrate: 577000, packets: 61, frames: 10, encodeMs: 89 });
  for (let i = 0; i < 10; i++) await sample(still);
  await sample({ ...still, bandwidth: 1445048, bitrate: 151000, packets: 17, frames: 5, encodeMs: 8 });
  assert.deepEqual(applied, []);
  assert.equal(phase.videoBitrateCap, 1450000);
  assert.equal(phase.videoFrameRate ?? 60, 60);

  const queued = { ...still, delay: 0.026, bandwidth: 700000, packets: 100, bitrate: 1250000, frames: 6, sampleMs: 250 };
  await sample(queued);
  assert.equal(phase.videoBitrateCap, 720000);
  assert.equal(phase.videoFrameRate, 30);
  assert.equal(phase.videoResolution, 1080);

  await sample(queued);
  await sample(queued);
  assert.equal(phase.videoFrameRate, 30);
  await sample(queued);
  assert.equal(phase.videoFrameRate, 15);
  await sample(still);
  assert.equal(phase.videoFrameRate, 15);
  await sample(still);
  assert.equal(phase.videoBitrateCap, 720000);
  assert.equal(phase.videoFrameRate, 30);
});

test('Windows WAN probes bitrate within measured headroom during active motion', async () => {
  const { session, phase, sample, applied } = createSession();
  session.native = { platform: 'windows' };
  session.control = phase.desktopQuality = phase.interactiveWan = true;
  phase.videoBitrateCap = 2000000;
  const motion = { rtt: 0.036, delay: 0.002, bandwidth: 2080000, packets: 100, bitrate: 1600000, frames: 12 };
  for (let i = 0; i < 9; i++) await sample(motion);
  assert.deepEqual(applied, []);
  for (let i = 0; i < 4; i++) await sample({ ...motion, bandwidth: 3200000 });
  assert.deepEqual(applied, [2360000]);
});

test('sustained slow encoding on Windows WAN reduces auto FPS without cutting bitrate by itself', async () => {
  const { session, phase, sample, applied } = createSession(globals.FlashSession.defaultVideoQuality);
  session.native = { platform: 'windows' };
  session.control = phase.desktopQuality = phase.interactiveWan = true;
  phase.videoBitrateCap = 3400000;
  const motion = { rtt: 0.036, delay: 0.002, bandwidth: 5000000, packets: 100, bitrate: 1600000, frames: 12 };
  await sample(motion);
  await sample({ ...motion, encodeMs: 45 });
  assert.deepEqual(applied, []);
  await sample({ ...motion, encodeMs: 45 });
  assert.deepEqual(applied, [3400000]);
  assert.equal(phase.videoFrameRate, 30);
  assert.equal(phase.videoResolution, 1080);
});

for (const mobile of [false, true]) test(`a ${mobile ? 'mobile' : 'desktop'} drag packet can overtake button down`, () => {
  const received = [];
  const host = new globals.FlashSession({ role: 'host', native: { capabilities: {}, input: input => received.push(input.action) } });
  host.control = true;
  host.mobileInput = mobile;
  const phase = host.phase = { connected: true, desktopQuality: !mobile, mobileVideo: mobile, pointerBarrier: 0, pointerSeq: 0 };
  const point = { x: 0.5, y: 0.75 };
  host.receiveInputPacket(phase, JSON.stringify({ action: 'move', ...point, seq: 1, barrier: 1 }), true);
  assert.deepEqual(received, []);
  host.receiveInputPacket(phase, JSON.stringify({ action: 'down', ...point, button: 0, barrier: 1 }));
  assert.deepEqual(received, ['down', 'move']);
  assert.ok(phase.captureBurstUntil > performance.now());
});

test('Windows LAN default 1080p prefers RTP and tries native HEVC after a first-frame failure', async () => {
  const { session, phase } = createSession(globals.FlashSession.defaultVideoQuality);
  session.peerHevc = session.peerDesktopDirectPaint = true;
  phase.desktopQuality = phase.localNetwork = phase.rtpHevc = true;
  const calls = [];
  phase.pc.createDataChannel = label => ({ label });
  const oldHevc = globals.FlashHevc;
  globals.FlashHevc = {
    send: (channel, native, track, quality, bitrate, onDecoded, onClose) => {
      calls.push({ label: channel.label, quality, bitrate, onClose });
      return { close: onClose };
    },
  };
  try {
    await session.startHevc(phase);
    assert.equal(calls.length, 0);
    phase.hevcRtpFailed = true;
    await session.startHevc(phase);
    assert.equal(phase.desktopNativeHevc, true);
    assert.equal(calls[0].label, 'flash-hevc-live');
    assert.equal(calls[0].quality.framerate, 60);
    assert.equal(calls[0].bitrate, 5000000);
    calls[0].onClose();
    assert.equal(phase.desktopNativeHevc, false);
    assert.equal(phase.desktopHevcFailed, true);
    await session.startHevc(phase);
    assert.equal(calls.length, 1);
    phase.desktopHevcFailed = false;
    session.videoQuality = { resolution: 0, framerate: 0, bitrate: 0 };
    await session.startHevc(phase);
    assert.equal(calls.length, 1);
  } finally {
    globals.FlashHevc = oldHevc;
  }
});

test('Windows strips VP8, VP9, and their RTX from incoming video SDP and rejects VP-only peers', async () => {
  const session = new globals.FlashSession({ role: 'controller', native: { platform: 'windows' } });
  const received = [];
  const phase = session.phase = { pc: { setRemoteDescription: description => received.push(description.sdp) } };
  const vp8 = ['a=rtpmap:120 VP8/90000', 'a=rtcp-fb:120 nack', 'a=rtpmap:121 rtx/90000', 'a=fmtp:121 apt=120'];
  const vp9 = ['a=rtpmap:98 VP9/90000', 'a=rtpmap:99 rtx/90000', 'a=fmtp:99 apt=98'];
  const h264 = ['a=rtpmap:122 H264/90000', 'a=rtpmap:123 rtx/90000', 'a=fmtp:123 apt=122'];
  const audio = ['m=audio 9 UDP/TLS/RTP/SAVPF 120', 'a=rtpmap:120 opus/48000/2'];
  const sdp = payloads => [payloads, ...audio, ''].flat().join('\r\n');
  await session.setPeerDescription(phase, 'offer', {
    sdp: sdp(['m=video 9 UDP/TLS/RTP/SAVPF 120 121 98 99 122 123', ...vp8, ...vp9, ...h264]),
  });
  assert.equal(received[0], sdp(['m=video 9 UDP/TLS/RTP/SAVPF 122 123', ...h264]));
  await assert.rejects(session.setPeerDescription(phase, 'offer', {
    sdp: sdp(['m=video 9 UDP/TLS/RTP/SAVPF 120 121 98 99', ...vp8, ...vp9]),
  }), /非 VP 系列/);
});

test('Windows HEVC recovery picks H.264 even when VP8 appears first', async () => {
  const { session, phase } = createSession();
  session.native = { platform: 'windows' };
  const codecs = [{ mimeType: 'video/VP8' }, { mimeType: 'video/VP9' }, { mimeType: 'video/H264' }];
  phase.videoSender.getParameters = () => ({ codecs, encodings: [{}] });
  let applied;
  phase.videoSender.setParameters = async params => { applied = params.encodings[0].codec; };
  await session.recoverHevcRtp(phase);
  assert.equal(applied, codecs[2]);
  const av1 = { mimeType: 'video/AV1' };
  codecs.splice(2, 1, av1);
  await session.recoverHevcRtp(phase);
  assert.equal(applied, av1);
});

test('desktop capture replaces a waiting image with the newest frame while the writer is busy', async () => {
  const scope = { performance, clearTimeout, setTimeout };
  const captured = [];
  const submitted = [];
  let unblock;
  let released = false;
  scope.MediaStream = class { constructor(tracks) { this.track = tracks[0]; } };
  scope.MediaStreamTrackGenerator = class {
    readyState = 'live';
    writable = { getWriter: () => ({
      write: frame => {
        submitted.push(frame.marker);
        if (frame.marker === 2) return new Promise(resolve => { unblock = resolve; });
      },
      releaseLock: () => { released = true; },
    }) };
    stop() { this.readyState = 'ended'; }
  };
  scope.ImageDecoder = class {};
  scope.VideoFrame = class { constructor(data) { this.marker = data[0]; } close() {} };
  vm.runInNewContext(readFileSync(join(__dirname, '../client/session.js'), 'utf8'), scope);
  const frame = marker => ({ data: Uint8Array.of(marker), width: 2, height: 2 });
  const session = new scope.FlashSession({ role: 'host', native: {
    compatibilityPacing: true,
    compatibilityFrame: (() => {
      let initial = true;
      return () => {
        if (!initial) return new Promise(resolve => captured.push(resolve));
        initial = false;
        return Promise.resolve(frame(1));
      };
    })(),
  } });
  const stream = await session.captureVideo('screen:test');
  const tick = () => new Promise(resolve => setImmediate(resolve));
  for (const marker of [2, 3, 4]) {
    captured.shift()(frame(marker));
    await tick();
  }
  assert.deepEqual(submitted, [1, 2]);
  unblock();
  await tick();
  assert.deepEqual(submitted, [1, 2, 4]);
  stream.track.stop();
  captured.shift()(null);
  await tick();
  assert.equal(released, true);
});

test('desktop capture closes a rejected GPU frame before falling back to DXGI', async () => {
  let onMessage, stray, releasePending;
  const submitted = [];
  const stopped = [];
  const scope = { performance, clearTimeout, setTimeout };
  const window = scope.window = { origin: 'flash://app', flashNative: { gpuFrame: true },
    addEventListener: (_event, listener) => { onMessage = listener; } };
  scope.MediaStream = class { constructor(tracks) { this.track = tracks[0]; } };
  scope.ImageDecoder = class {};
  scope.VideoFrame = class {
    constructor(data) { this.marker = data[0]; }
    close() { this.closed = true; }
  };
  scope.MediaStreamTrackGenerator = class {
    readyState = 'live';
    writable = { getWriter: () => ({ write: frame => submitted.push(frame.marker), releaseLock() {} }) };
    stop() { this.readyState = 'ended'; }
  };
  vm.runInNewContext(readFileSync(join(__dirname, '../client/session.js'), 'utf8'), scope);
  const native = {
    compatibilityPacing: true,
    async gpuFrame(_source, _owner, resolution, _rate, _unchanged, token) {
      assert.equal(resolution, 2160);
      stray = new scope.VideoFrame([99]);
      onMessage({ source: window, origin: window.origin, data: { type: 'flash-gpu-frame', token, frame: stray } });
      return null;
    },
    async stopGpuCapture(source, owner) { stopped.push([source, owner]); },
    compatibilityFrame() {
      if (!submitted.length) return Promise.resolve({ data: Uint8Array.of(7), width: 2, height: 2, accelerated: true });
      return new Promise(resolve => { releasePending = resolve; });
    },
  };
  const session = new scope.FlashSession({ role: 'host', native });
  session.control = session.desktopLatency = session.separateCursor = true;
  session.videoQuality = { resolution: 2160, framerate: 144, bitrate: 30 };
  const stream = await session.captureVideo('display:1');
  assert.deepEqual(submitted, [7]);
  assert.deepEqual(stopped, [['display:1', 1]]);
  assert.equal(stray.closed, true);
  assert.equal(session.captureState(stream.track).capturePath, 'dxgi');
  stream.track.stop();
  releasePending(null);
});
