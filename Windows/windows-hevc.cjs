'use strict';

const { spawn } = require('node:child_process');
const MAX_UNIT = 4 * 1024 * 1024;

function createHevcEncoder(executable, width, height, fps, bitrate, format, onUnit) {
  if (![width, height, fps, bitrate].every(Number.isInteger) || width < 2 || height < 2 ||
      width > 3840 || height > 3840 || width * height > 3840 * 2160 || ((width | height) & 1) ||
      fps < 1 || fps > 144 || bitrate < 100000 || bitrate > 120000000 ||
      !['NV12', 'I420', 'RGBX'].includes(format)) throw new Error('HEVC 编码参数无效。');
  const size = width * height * (format === 'RGBX' ? 4 : 1.5);
  const args = [width, height, fps, bitrate, format].map(String);
  if (onUnit) args.push('low-latency');
  const child = spawn(executable, args,
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let closed = false, writing = false, length = 0, queued = 0;
  let units = [];
  function close() {
    if (closed) return;
    closed = true;
    units = [];
    child.kill();
    child.stdin.destroy();
  }
  child.once('error', close);
  child.once('exit', close);
  child.stdin.on('error', close);
  child.stdout.on('error', close);
  child.stdout.on('readable', () => {
    while (!closed) {
      if (!length) {
        const header = child.stdout.read(4);
        if (!header) return;
        length = header.readUInt32LE();
        if (!length || length > MAX_UNIT || queued + length > MAX_UNIT || units.length >= 16) { close(); return; }
      }
      const unit = child.stdout.read(length);
      if (!unit) return;
      if (onUnit) {
        try { onUnit(unit); } catch { close(); return; }
      } else {
        units.push(unit);
        queued += length;
      }
      length = 0;
    }
  });
  async function encode(pixels) {
    if (closed || writing || !(pixels instanceof Uint8Array) || pixels.length !== size) return null;
    writing = true;
    const timeout = setTimeout(close, 2500);
    try {
      await new Promise((resolve, reject) => child.stdin.write(pixels, error => error ? reject(error) : resolve()));
      if (closed) return null;
      const result = units;
      units = [];
      queued = 0;
      return result;
    } catch { close(); return null; }
    finally { clearTimeout(timeout); writing = false; }
  }
  return { encode, close };
}

module.exports = { createHevcEncoder };
