'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, readFile, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { findUpdate, download, pageAssets } = require('../windows-updates.cjs');
const { downloadRanges, safeRedirect } = require('../windows-update-ranges.cjs');

const bytes = Buffer.from('mock package');
const hash = createHash('sha256').update(bytes).digest('hex');
const asset = name => ({ name, state: 'uploaded', size: bytes.length, digest: 'sha256:' + hash });
const release = version => ({
  tag_name: 'v' + version,
  assets: [
    asset('Shankong-' + version + '-Android-Universal.apk'),
    asset('Shankong-' + version + '-Windows-arm64-Portable.zip'),
    ...['Win7-x86', 'Win7-x64', 'x64'].map(suffix => asset('Shankong-' + version + '-Windows-' + suffix + '-Setup.exe')),
  ],
});

test('only newer published Windows releases qualify, using numeric version ordering', () => {
  const releases = [release('1.0.0-PreUltra'), release('1.0.1'),
    { ...release('2.0.0'), prerelease: true }, { ...release('2.0.1'), draft: true },
    { tag_name: 'v3.0.0', assets: [asset('Shankong-3.0.0-Android-Universal.apk')] }];
  assert.equal(findUpdate(releases, '1.0.1', 'x64', false), undefined);
  assert.equal(findUpdate([release('1.0.0')], '1.0.0-PreUltra', 'x64', false).tag.version, '1.0.0');
  releases.push(release('1.0.11'), release('1.0.3'));
  assert.equal(findUpdate(releases, '1.0.2', 'x64', false).tag.version, '1.0.11');
  assert.throws(() => findUpdate({}, '1.0.1', 'x64', false));
});

test('match architecture and Win7 channel, never use a renderer or asset supplied URL', () => {
  const next = release('1.1.0');
  for (const item of next.assets) item.browser_download_url = 'https://invalid.example/other.exe';
  for (const [arch, win7, suffix] of [['x64', false, 'x64'], ['x64', true, 'Win7-x64'], ['ia32', true, 'Win7-x86']]) {
    const { installer } = findUpdate([next], '1.0.1', arch, win7);
    assert.equal(installer.url, 'https://github.com/Chiyang001/Shankong/releases/download/v1.1.0/Shankong-1.1.0-Windows-' + suffix + '-Setup.exe');
    assert.equal(installer.hash, hash);
  }
  assert.equal(findUpdate([next], '1.0.1', 'arm64', false).installer, undefined);
  next.assets = [asset('闪控-1.1.0-x64-安装程序.exe')];
  assert.ok(findUpdate([next], '1.0.1', 'x64', false).installer);
  for (const override of [{ digest: null }, { size: 0 }, { size: 2 ** 31 }, { digest: 'sha256:abc' },
    { name: 'Shankong-2.0.0-Windows-x64-Setup.exe' }]) {
    const altered = { ...next, assets: [{ ...next.assets[0], ...override }] };
    assert.equal(findUpdate([altered], '1.0.1', 'x64', false).installer, undefined);
  }
});

const installer = findUpdate([release('1.0.2')], '1.0.1', 'x64', false).installer;
async function folderFor(t) {
  const folder = await mkdtemp(join(tmpdir(), 'shankong-install-test-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

test('bad mirror checksum and network failure fall back to a verified GitHub stream', async t => {
  const folder = await folderFor(t);
  const attempts = [];
  const progress = [];
  await download(installer, folder, (name, percent) => progress.push([name, percent]), new AbortController().signal, url => {
    attempts.push(url);
    if (attempts.length === 1) return Readable.from([Buffer.alloc(bytes.length)]);
    if (attempts.length === 2) throw new Error('offline');
    return Readable.from([bytes.subarray(0, 4), bytes.subarray(4)]);
  });
  assert.ok(attempts[0].endsWith(installer.url) && attempts[0] !== installer.url);
  assert.notEqual(attempts[1], attempts[0]);
  assert.equal(attempts[2], installer.url);
  assert.deepEqual(progress.at(-1), ['GitHub', 100]);
  assert.deepEqual(await readdir(folder), ['Setup.exe']);
  assert.deepEqual(await readFile(join(folder, 'Setup.exe')), bytes);
});

test('truncation, oversize and hash mismatch leave no runnable file', async t => {
  const folder = await folderFor(t);
  const responses = [bytes.subarray(0, 3), Buffer.alloc(bytes.length + 1), Buffer.alloc(bytes.length)];
  await assert.rejects(download(installer, folder, () => {}, new AbortController().signal,
    () => Readable.from([responses.shift()])), /No verified installer/);
  assert.equal(responses.length, 0);
  assert.deepEqual(await readdir(folder), []);
});

test('cancel stops the current stream without trying other sources', async t => {
  const folder = await folderFor(t);
  const abort = new AbortController();
  let count = 0;
  await assert.rejects(download(installer, folder, (_, percent) => { if (percent) abort.abort(); },
    abort.signal, () => { count++; return Readable.from([bytes.subarray(0, 1), bytes.subarray(1)]); }));
  assert.equal(count, 1);
  assert.deepEqual(await readdir(folder), []);
});

test('GitHub asset list binds each digest to the exact repository, tag and asset', () => {
  const base = '/Chiyang001/Shankong/releases/download/v1.0.2/';
  const name = 'Shankong-1.0.2-Windows-x64-Setup.exe';
  const link = (url, digest) => '<li><a href="' + url + '">Download</a><span>' + digest + '</span></li>';
  const html = link('/other/' + name, 'sha256:' + hash) +
    link(base.replace('v1.0.2', 'v1.0.3') + name, 'sha256:' + hash) +
    link(base + 'other.zip', 'sha256:' + 'a'.repeat(64)) + link(base + name, 'sha256:' + hash);
  const assets = pageAssets(html, 'v1.0.2');
  assert.equal(assets.length, 2);
  assert.equal(assets[1].name, name);
  assert.equal(assets[1].digest, 'sha256:' + hash);
  const url = 'https://github.com/Chiyang001/Shankong/releases/latest';
  assert.throws(() => safeRedirect(url, 'http://github.com/'));
  assert.throws(() => safeRedirect(url, 'https://github.com.invalid/'));
  assert.equal(safeRedirect(url, 'https://release-assets.githubusercontent.com/test'),
    'https://release-assets.githubusercontent.com/test');
});

const rangeFile = Buffer.alloc(9 * 1024 * 1024 + 43, 'test bytes for the range downloader');
const rangeInstaller = { size: rangeFile.length, hash: createHash('sha256').update(rangeFile).digest('hex'), url: 'asset' };
function rangeResponse(start, end) {
  const stream = Readable.from([rangeFile.subarray(start, end + 1)]);
  stream.headers = { 'content-range': 'bytes ' + start + '-' + end + '/' + rangeFile.length };
  return stream;
}

test('parallel blocks are placed at the correct offset, retrying only a failed block', async t => {
  const folder = await folderFor(t);
  const part = join(folder, 'update.part');
  const progress = [];
  const seen = new Map();
  let closed = false;
  const reader = {
    async read(url, start, end) {
      if (start) {
        seen.set(start, 1 + (seen.get(start) || 0));
        if (start === 262144 && seen.get(start) === 1) {
          await new Promise(resolve => setTimeout(resolve, 20));
          return rangeResponse(start + 1, end);
        }
      }
      return rangeResponse(start, end);
    },
    close() { closed = true; },
  };
  await downloadRanges(rangeInstaller, part, [['a', 'first'], ['b', 'second']],
    (_, percent) => progress.push(percent), new AbortController().signal, reader);
  assert.ok(closed);
  assert.deepEqual(await readFile(part), rangeFile);
  assert.deepEqual([...seen.values()], [2, 1, 1, 1, 1]);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
  assert.equal(progress.at(-1), 100);
});

test('range downloads reject a forged digest and never accept a truncated response', async t => {
  const folder = await folderFor(t);
  const reader = { read: (_, start, end) => rangeResponse(start, end), close() {} };
  await assert.rejects(downloadRanges({ ...rangeInstaller, hash: '0'.repeat(64) }, join(folder, 'hash.part'),
    [['a', '']], () => {}, new AbortController().signal, reader), /Invalid installer/);
  reader.read = (_, start, end) => {
    const stream = rangeResponse(start, end - 1);
    stream.headers['content-range'] = ['bytes ' + start + '-' + end + '/' + rangeFile.length];
    return stream;
  };
  await assert.rejects(downloadRanges(rangeInstaller, join(folder, 'short.part'), [['a', '']],
    () => {}, new AbortController().signal, reader));
});

test('cancelling range download stops outstanding requests', async t => {
  const folder = await folderFor(t);
  const cancel = new AbortController();
  let stopped = 0;
  const reader = {
    read(url, start, end, signal) {
      if (!start) return rangeResponse(start, end);
      setImmediate(() => cancel.abort());
      return new Promise((_, reject) => signal.addEventListener('abort', () => {
        stopped++;
        reject(new Error('cancelled'));
      }, { once: true }));
    },
    close() {},
  };
  await assert.rejects(downloadRanges(rangeInstaller, join(folder, 'cancel.part'), [['a', '']],
    () => {}, cancel.signal, reader));
  assert.equal(stopped, 5);
});
