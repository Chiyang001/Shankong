'use strict';

const https = require('node:https');
const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const { open } = require('node:fs/promises');

const probeSize = 256 * 1024;
const blockSize = 2 * 1024 * 1024;
const lanes = 8;

function header(response, key) {
  const value = response.headers[key];
  return Array.isArray(value) ? value[0] : value;
}

function safeRedirect(url, target) {
  const next = new URL(target, url);
  if (next.protocol !== 'https:' || next.username || next.password || next.port ||
      (next.origin !== new URL(url).origin && next.hostname !== 'github.com' &&
        !next.hostname.endsWith('.githubusercontent.com'))) throw new Error('Invalid redirect');
  return next.href;
}

// Chromium serializes concurrent reads of the same cached URL. Use independent
// HTTPS connections only when the application's proxy resolver permits direct access.
function rangeReader(request) {
  const agent = new https.Agent({ keepAlive: true, maxSockets: lanes });
  const locations = new Map();
  async function read(original, start, end, signal) {
    let url = locations.get(original) || original;
    const range = 'bytes=' + start + '-' + end;
    for (let redirects = 0; redirects <= 5; redirects++) {
      const proxy = await require('electron').session.defaultSession.resolveProxy(url);
      if (signal.aborted) throw new Error('Cancelled');
      if (proxy !== 'DIRECT') return request(url, signal, range);
      const response = await new Promise((resolve, reject) => {
        const req = https.get(url, { agent, signal, headers: {
          'User-Agent': 'Shankong-Windows', 'Accept-Encoding': 'identity', Range: range,
        } }, resolve);
        req.on('error', reject);
      });
      if (response.statusCode === 206) {
        if (new URL(url).hostname === 'release-assets.githubusercontent.com') locations.set(original, url);
        return response;
      }
      response.destroy();
      if (![301, 302, 303, 307, 308].includes(response.statusCode) || !response.headers.location) {
        locations.delete(original);
        throw new Error('Range unavailable');
      }
      url = safeRedirect(url, response.headers.location);
    }
    throw new Error('Too many redirects');
  }
  return { read, close: () => agent.destroy() };
}

async function getBlock(read, url, size, start, end, parent) {
  if (parent.aborted) throw new Error('Cancelled');
  const controller = new AbortController();
  const cancel = () => controller.abort();
  parent.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, start === 0 ? 16000 : 45000);
  try {
    const stream = await read(url, start, end, controller.signal);
    if (header(stream, 'content-range') !== 'bytes ' + start + '-' + end + '/' + size) {
      stream.destroy();
      throw new Error('Unexpected byte range');
    }
    const block = Buffer.allocUnsafe(end - start + 1);
    let used = 0;
    for await (const chunk of stream) {
      if (used + chunk.length > block.length) throw new Error('Oversized range');
      used += chunk.copy(block, used);
    }
    if (used !== block.length || controller.signal.aborted) throw new Error('Incomplete range');
    return block;
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', cancel);
  }
}

// Race actual installer bytes, then distribute blocks to the fastest working
// sources. Completed blocks survive individual timeouts and retries.
async function downloadRanges(installer, part, sources, progress, signal, reader) {
  const { size, url } = installer;
  const choices = sources.map(([name, prefix]) => ({ name, url: prefix + url, speed: 0, failures: 0, active: 0 }));
  const stop = new AbortController();
  const cancel = () => stop.abort();
  signal.addEventListener('abort', cancel, { once: true });
  let file;
  let completed = 0;
  let percent = 0;
  async function fetch(source, start, end) {
    const began = Date.now();
    source.active++;
    try {
      const block = await getBlock(reader.read, source.url, size, start, end, stop.signal);
      const rate = block.length / Math.max(1, Date.now() - began);
      source.speed = source.speed ? source.speed * .4 + rate * .6 : rate;
      source.failures = 0;
      return { source, block };
    } catch (error) {
      source.failures++;
      source.speed = 0;
      throw error;
    } finally {
      source.active--;
    }
  }
  async function save({ block, source }, start) {
    let offset = 0;
    while (offset < block.length) {
      const { bytesWritten } = await file.write(block, offset, block.length - offset, start + offset);
      if (!bytesWritten) throw new Error('Write failed');
      offset += bytesWritten;
    }
    completed += block.length;
    const next = Math.floor(100 * completed / size);
    if (next > percent) progress(source.name, percent = next, completed);
  }
  try {
    if (signal.aborted) throw new Error('Cancelled');
    progress('测速中', 0);
    const probes = choices.map(source => fetch(source, 0, probeSize - 1));
    const first = await Promise.any(probes);
    file = await open(part, 'wx');
    progress(first.source.name, 0);
    await save(first, 0);
    let cursor = probeSize;
    const score = source => source.speed / (1 + source.active);
    async function worker(index) {
      // Reserve one lane per origin for a full block. A low-latency mirror can
      // win the probe but transfer large blocks much slower than GitHub's CDN.
      let preferred = index < probes.length ? await probes[index].then(r => r.source, () => null) : null;
      while (cursor < size && !stop.signal.aborted) {
        const start = cursor;
        cursor = Math.min(size, start + blockSize);
        const end = cursor - 1;
        const tried = new Set();
        let result;
        while (!result && !stop.signal.aborted) {
          const source = preferred || choices.filter(item => !tried.has(item))
            .sort((a, b) => a.failures - b.failures || score(b) - score(a))[0];
          preferred = null;
          if (!source) throw new Error('No source could supply this range');
          tried.add(source);
          try { result = await fetch(source, start, end); }
          catch { /* Try a different host for this block only. */ }
        }
        if (result) await save(result, start);
      }
    }
    const workers = Array.from({ length: lanes }, (_, index) => worker(index));
    try { await Promise.all(workers); }
    catch (error) { cancel(); await Promise.allSettled(workers); throw error; }
    await file.close();
    file = undefined;
    if (completed !== size || signal.aborted) throw new Error('Incomplete installer');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(part)) {
      if (signal.aborted) throw new Error('Cancelled');
      hash.update(chunk);
    }
    if (hash.digest('hex') !== installer.hash) throw new Error('Invalid installer');
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.close();
    if (file) await file.close();
  }
}

module.exports = { downloadRanges, rangeReader, safeRedirect, header };
