'use strict';

const { spawn } = require('node:child_process');

function createScreenReader(executable, bounds) {
  const child = spawn(executable, bounds.map(String), { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let pending;
  let ended = false;
  function close() {
    if (ended) return;
    ended = true;
    child.kill();
    pending?.finish(null);
  }
  child.once('error', close);
  child.once('exit', close);
  child.stdin.on('error', close);
  child.stdout.on('error', close);
  child.stdout.on('readable', () => {
    if (!pending) return;
    if (!pending.length) {
      const header = child.stdout.read(4);
      if (!header) return;
      const flags = header.readUInt32LE();
      pending.length = flags & 0x7fffffff;
      pending.accelerated = (flags >>> 31) === 1;
      if (!pending.length && pending.accelerated && pending.allowUnchanged) {
        pending.finish({ unchanged: true });
        return;
      }
      if (!pending.length || pending.length > 16 * 1024 * 1024) { close(); return; }
    }
    const data = child.stdout.read(pending.length);
    if (data) pending.finish({ bytes: data, accelerated: pending.accelerated });
  });
  function read(framerate = 1, allowUnchanged = false) {
    if (ended) return Promise.resolve(null);
    if (pending) return pending.result;
    const result = new Promise(resolve => {
      const timeout = setTimeout(close, 4000);
      pending = { length: 0, allowUnchanged, finish(data) { clearTimeout(timeout); pending = null; resolve(data); } };
    });
    pending.result = result;
    child.stdin.write(Buffer.from([framerate, Number(allowUnchanged)]));
    return result;
  }
  return { read, close, get ended() { return ended; } };
}

module.exports = { createScreenReader };
