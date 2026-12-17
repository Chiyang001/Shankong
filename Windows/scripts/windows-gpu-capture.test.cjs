'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { test } = require('node:test');
const childProcess = require('node:child_process');

test('Windows selects desktop duplication by default even when shared textures are available', () => {
  const preload = require('node:fs').readFileSync(require.resolve('../preload.cjs'), 'utf8');
  for (const optIn of [false, true]) {
    let bridge, registered = false;
    require('node:vm').runInNewContext(preload, {
      process: { versions: { electron: '45.4.1' }, argv: optIn ? ['--use-wgc-capture'] : [] },
      require: () => ({
        contextBridge: { exposeInMainWorld(_name, api) { bridge = api; } },
        sharedTexture: { setSharedTextureReceiver() { registered = true; } },
      }),
    });
    assert.equal(typeof bridge.compatibilityFrame, 'function');
    assert.equal(Boolean(bridge.gpuFrame), optIn);
    assert.equal(registered, optIn);
  }
});

test('GPU capture leases survive closing and a stale track cannot replace the active reader', async t => {
  const workers = [];
  t.mock.method(childProcess, 'spawn', () => {
    const worker = new EventEmitter();
    worker.stdout = new PassThrough();
    worker.commands = [];
    worker.stdin = new Writable({ write(chunk, _encoding, callback) {
      worker.commands.push(chunk.toString());
      callback();
    } });
    worker.kill = () => worker.emit('exit');
    workers.push(worker);
    return worker;
  });
  const { createGpuCapture } = require('../windows-gpu-capture.cjs');
  const leases = [];
  const capture = createGpuCapture({
    importSharedTexture({ textureInfo, allReferencesReleased }) {
      assert.equal(textureInfo.handle.ntHandle.readBigUInt64LE(), 12345n);
      const lease = { releaseCalls: 0, release() { this.releaseCalls += 1; }, allReferencesReleased };
      leases.push(lease);
      return lease;
    },
    async sendSharedTexture() {},
  }, 'FlashScreenGpu.exe');
  const args = { source: 'display:10', bounds: [0, 0, 1920, 1080, 1920, 1080], rate: 60,
    allowUnchanged: false, owner: 1, token: 1, timestamp: 100, authorized: () => true };
  try {
    const first = capture.read(args);
    workers[0].stdout.write('frame 0 12345\n');
    assert.equal(await first, 'frame');
    assert.equal(leases[0].releaseCalls, 1);

    const replacement = capture.read({ ...args, owner: 2, token: 2 });
    assert.deepEqual(workers[0].commands, ['r 60 0\n']);
    workers[1].stdout.write('frame 0 12345\n');
    assert.equal(await replacement, 'frame');
    assert.equal(await capture.read(args), null);
    capture.close(args.source, 1);
    assert.deepEqual(workers[1].commands, ['r 60 0\n']);
    leases[0].allReferencesReleased();
    assert.deepEqual(workers[0].commands, ['r 60 0\n', 'q\n']);

    capture.closeAll();
    assert.deepEqual(workers[1].commands, ['r 60 0\n']);
    leases[1].allReferencesReleased();
    assert.deepEqual(workers[1].commands, ['r 60 0\n', 'q\n']);
  } finally {
    capture.closeAll();
    for (const worker of workers) worker.emit('exit');
  }
});

test('GPU capture rechecks the approved display before importing a frame', async t => {
  const worker = new EventEmitter();
  worker.stdout = new PassThrough();
  const commands = [];
  worker.stdin = new Writable({ write(chunk, _encoding, callback) {
    commands.push(chunk.toString());
    callback();
  } });
  worker.kill = () => worker.emit('exit');
  t.mock.method(childProcess, 'spawn', () => worker);
  const module = require.resolve('../windows-gpu-capture.cjs');
  delete require.cache[module];
  const { createGpuCapture } = require(module);
  const importing = t.mock.fn();
  const capture = createGpuCapture({ importSharedTexture: importing }, 'FlashScreenGpu.exe');
  let authorized = true;
  try {
    const result = capture.read({ source: 'display:10', bounds: [0, 0, 1920, 1080, 1920, 1080], rate: 60,
      allowUnchanged: true, owner: 1, token: 1, timestamp: 100, authorized: () => authorized });
    authorized = false;
    worker.stdout.write('frame 0 12345\n');
    assert.equal(await result, null);
    assert.equal(importing.mock.callCount(), 0);
    assert.deepEqual(commands, ['r 60 1\n', 'f 0\n']);
  } finally {
    capture.closeAll();
    worker.emit('exit');
  }
});
