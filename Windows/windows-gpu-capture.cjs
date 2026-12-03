'use strict';

const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

function createTextureReader(executable, bounds) {
  const child = spawn(executable, [String(process.pid), ...bounds.map(String)], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  const leased = new Set();
  let pending, closing = false, exiting = false, exited = false, killTimer;

  function finish(value) {
    const request = pending;
    pending = undefined;
    if (!request) return;
    clearTimeout(request.timer);
    request.resolve(value);
  }

  function exitWhenReleased() {
    if (!closing || leased.size || exiting || exited) return;
    exiting = true;
    if (child.stdin.writable) child.stdin.end('q\n');
    killTimer = setTimeout(() => child.kill(), 1500);
    killTimer.unref();
  }

  function close() {
    closing = true;
    finish(null);
    exitWhenReleased();
  }

  function onExit() {
    exited = true;
    clearTimeout(killTimer);
    close();
    lines.close();
  }

  child.once('error', onExit);
  child.once('exit', onExit);
  child.stdin.on('error', close);
  lines.on('error', close);
  lines.on('line', line => {
    if (closing) return;
    if (!pending) { close(); return; }
    if (line === 'idle' || line === 'busy') { finish({ unchanged: true }); return; }
    const match = /^frame ([0-3]) ([1-9][0-9]{0,19})$/.exec(line);
    if (!match || leased.has(Number(match[1]))) { close(); return; }
    const value = BigInt(match[2]);
    if (value > 0xffffffffffffffffn) { close(); return; }
    const slot = Number(match[1]);
    const handle = Buffer.alloc(8);
    handle.writeBigUInt64LE(value);
    leased.add(slot);
    finish({ slot, handle });
  });

  return {
    read(rate, allowUnchanged) {
      if (pending || closing || !child.stdin.writable) return Promise.resolve(null);
      return new Promise(resolve => {
        pending = { resolve, timer: setTimeout(close, 1800) };
        child.stdin.write(`r ${rate} ${Number(allowUnchanged)}\n`);
      });
    },
    release(slot) {
      if (!leased.delete(slot)) return;
      if (!closing && child.stdin.writable) child.stdin.write(`f ${slot}\n`);
      exitWhenReleased();
    },
    close,
  };
}

function createGpuCapture(sharedTexture, executable) {
  const sources = new Map();

  function close(source, owner) {
    const entry = sources.get(source);
    if (!entry || (owner !== undefined && entry.owner !== owner)) return;
    entry.reader?.close();
    entry.reader = undefined;
    if (owner === undefined) sources.delete(source);
  }

  return {
    async read({ source, owner, bounds, rate, allowUnchanged, token, timestamp, frame, authorized }) {
      if (!authorized()) return null;
      const key = bounds.join(',');
      let entry = sources.get(source);
      if (entry?.owner > owner) return null;
      if (entry?.owner !== owner || entry.key !== key) {
        close(source);
        entry = { owner, key, reader: createTextureReader(executable, bounds) };
        sources.set(source, entry);
      }
      const reader = entry.reader;
      const packet = await reader?.read(rate, allowUnchanged);
      const current = () => sources.get(source) === entry && entry.reader === reader && authorized();
      if (!current()) {
        if (packet?.handle) reader.release(packet.slot);
        return null;
      }
      if (packet?.unchanged) return 'idle';
      if (!packet?.handle) { close(source, owner); return null; }

      let imported;
      try {
        imported = sharedTexture.importSharedTexture({
          textureInfo: { pixelFormat: 'bgra', codedSize: { width: bounds[4], height: bounds[5] },
            handle: { ntHandle: packet.handle }, timestamp },
          allReferencesReleased: () => reader.release(packet.slot),
        });
        await sharedTexture.sendSharedTexture({ frame, importedSharedTexture: imported }, token);
        return current() ? 'frame' : null;
      } catch {
        if (!imported) reader.release(packet.slot);
        close(source, owner);
        return null;
      } finally {
        imported?.release();
      }
    },
    close,
    closeAll() { for (const source of sources.keys()) close(source); },
  };
}

module.exports = { createGpuCapture };
