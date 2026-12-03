'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');
const { createHevcEncoder } = require('../windows-hevc.cjs');

function loadHevc(reader) {
  const globals = { setTimeout, clearTimeout, setInterval, clearInterval, performance, console,
    MediaStreamTrackProcessor: class { readable = { getReader: () => reader }; } };
  vm.runInNewContext(readFileSync(join(__dirname, '../client/hevc.js'), 'utf8'), globals);
  return globals.FlashHevc;
}

test('rejects invalid native frame dimensions before starting a process', () => {
  assert.throws(() => createHevcEncoder('', 641, 360, 30, 2e6, 'I420'));
  assert.throws(() => createHevcEncoder('', 3840, 3840, 60, 8e6, 'NV12'));
});

test('native sender keeps YUV plane layout and reconfigures on a live resolution change', async () => {
  const formats = [], stops = [], copies = [];
  const frames = [640, 320].map(width => ({
    format: 'I420', visibleRect: { x: 0, y: 0, width, height: 240 },
    allocationSize: () => width * 240 * 1.5,
    copyTo: async (_pixels, options) => { copies.push(options); },
    close() {},
  }));
  const reader = {
    read: async () => frames.length ? { value: frames.shift() } : { done: true },
    cancel: async () => {},
  };
  const native = {
    startHevc: async (width, height, fps, bitrate, format) => { formats.push([width, height, fps, bitrate, format]); return width; },
    encodeHevc: async () => [], stopHevc: id => stops.push(id),
  };
  const channel = Object.assign(new EventTarget(), { readyState: 'open', close() {} });
  const track = { clone: () => ({ stop() {} }) };
  await new Promise(resolve => loadHevc(reader).send(channel, native, track, { framerate: 30 }, 2e6, () => {}, resolve));
  assert.deepEqual(formats, [[640, 240, 30, 2e6, 'I420'], [320, 240, 30, 2e6, 'I420']]);
  assert.deepEqual(stops, [640, 320]);
  assert.deepEqual(copies.map(options => [options.rect.width, 'format' in options]), [[640, false], [320, false]]);
});

test('native sender waits for a full data channel queue to drain before sending the frame', { timeout: 2000 }, async () => {
  const frame = {
    format: 'NV12', visibleRect: { x: 0, y: 0, width: 4, height: 4 },
    allocationSize: () => 24,
    copyTo: async () => {},
    close() {},
  };
  let read = false;
  const reader = {
    read: async () => {
      if (read) return { done: true };
      read = true;
      return { value: frame };
    },
    cancel: async () => {},
  };
  const native = { startHevc: async () => 1, encodeHevc: async () => [new Uint8Array([1, 2, 3])], stopHevc() {} };
  const track = { clone: () => ({ stop() {} }) };
  const sent = [];
  let queueFull;
  const queued = new Promise(resolve => { queueFull = resolve; });
  const channel = new class extends EventTarget {
    readyState = 'open';
    bufferedAmount = 4 * 1024 * 1024;
    addEventListener(type, listener, options) {
      super.addEventListener(type, listener, options);
      if (type === 'bufferedamountlow') queueFull();
    }
    send(data) { sent.push(...data.subarray(5)); }
    close() { this.readyState = 'closed'; }
  }();
  const closed = new Promise(resolve => loadHevc(reader).send(channel, native, track, { framerate: 30 }, 2e6, () => {}, resolve));
  await Promise.race([queued, closed.then(() => assert.fail('Stopped before the queue drained'))]);
  assert.equal(channel.readyState, 'open');
  assert.deepEqual(sent, []);
  channel.bufferedAmount = 0;
  channel.dispatchEvent(new Event('bufferedamountlow'));
  await closed;
  assert.deepEqual(sent, [1, 2, 3]);
});

test('live HEVC sends a completed unit even when no further capture arrives', { timeout: 1000 }, async () => {
  const frame = {
    format: 'NV12', visibleRect: { x: 0, y: 0, width: 4, height: 4 },
    allocationSize: () => 24,
    copyTo: async () => {},
    close() {},
  };
  let first = true, nextCapture, notify, finish, sent, unsubscribed = false;
  const captureWaiting = new Promise(resolve => { nextCapture = resolve; });
  const reader = {
    read: async () => {
      if (first) { first = false; return { value: frame }; }
      nextCapture();
      return new Promise(resolve => { finish = resolve; });
    },
    cancel: async () => finish?.({ done: true }),
  };
  const native = {
    startHevc: async (...args) => { assert.equal(args.at(-1), true); return 42; },
    encodeHevc: async () => [],
    onHevcEncoded: callback => { notify = callback; return () => { unsubscribed = true; }; },
    stopHevc() {},
  };
  const delivered = new Promise(resolve => { sent = resolve; });
  const channel = new class extends EventTarget {
    readyState = 'open';
    bufferedAmount = 0;
    send(data) { sent([...data.subarray(5)]); }
    close() { this.readyState = 'closed'; }
  }();
  const sender = loadHevc(reader).send(channel, native, { clone: () => ({ stop() {} }) },
    { framerate: 30 }, 2e6, () => {}, () => {}, true);
  try {
    await captureWaiting;
    notify(42, new Uint8Array([1, 2, 3]));
    assert.deepEqual(await delivered, [1, 2, 3]);
  } finally {
    sender.close();
  }
  assert.ok(unsubscribed);
});

test('native sender falls back without encoding stale frames when its queue stays full', { timeout: 2000 }, async () => {
  const reader = {
    read: async () => assert.fail('Must wait for the send queue before reading a frame'),
    cancel: async () => {},
  };
  const channel = Object.assign(new EventTarget(), {
    readyState: 'open',
    bufferedAmount: 256 * 1024,
    close() { this.readyState = 'closed'; },
  });
  const track = { clone: () => ({ stop() {} }) };
  await new Promise(resolve => loadHevc(reader).send(channel, {}, track, { framerate: 30 }, 2e6, () => {}, resolve));
  assert.equal(channel.readyState, 'closed');
});
