
'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createInterface } = require('node:readline');
const { mkdir, mkdtemp, open, readdir, realpath, rm, stat, statfs } = require('node:fs/promises');
const { basename, join } = require('node:path');
const { buildTree, decodeTree, samePath, MAX_ROOTS, MAX_MANIFEST } = require('./windows-clipboard-tree.cjs');

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 24000000;
const MAX_TEXT = 8192;
const ID = /^[\da-f-]{36}$/i;
const stampPattern = /^(\d{1,10}) (-?\d{1,20})(?: (files|image|text|empty))?$/;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function fileName(name) {
  let safe = basename(name).replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_').slice(0, 200).replace(/[. ]+$/, '') || '闪控文件';
  if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(safe)) safe = '_' + safe;
  return safe;
}

function helper(executable, args, values = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks = [];
    let size = 0;
    const binary = Buffer.isBuffer(values);
    const imageOutput = args[0] === 'image';
    const timeout = setTimeout(() => child.kill(), binary || imageOutput ? 10000 : 3000);
    child.on('error', reject);
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size <= (imageOutput ? MAX_IMAGE_BYTES : 3 * 1024 * 1024)) chunks.push(chunk);
      else child.kill();
    });
    child.on('close', code => {
      clearTimeout(timeout);
      if (code === 0) {
        const output = Buffer.concat(chunks);
        resolve(imageOutput ? output : output.toString('ascii').trimEnd());
      }
      else if (code === 3) resolve(null);
      else reject(new Error(code === 4 ? (imageOutput || binary ? '剪贴板图片尺寸过大或超过 16 MB。' :
        '单次最多复制 16 个文件或文件夹，文本最多 8192 个字符。') : '无法访问 Windows 剪贴板。'));
    });
    child.stdin.end(binary ? values : values.map(value => Buffer.from(value, 'utf8').toString('base64') + '\n').join(''));
  });
}

function readResult(result) {
  if (!result) return null;
  const [line, ...encoded] = result.split(/\r?\n/);
  const match = stampPattern.exec(line);
  if (!match) throw new Error('无法读取 Windows 剪贴板。');
  return { sequence: match[1], foreground: match[2], kind: match[3],
    values: encoded.map(value => Buffer.from(value, 'base64').toString('utf8')) };
}

function validStamp(stamp) {
  return stamp && typeof stamp.sequence === 'string' && typeof stamp.foreground === 'string' &&
    stampPattern.test(stamp.sequence + ' ' + stamp.foreground);
}

function validImage(data) {
  if (data.length < 33 || data.length > MAX_IMAGE_BYTES || !data.subarray(0, 8).equals(pngSignature) ||
      data.readUInt32BE(8) !== 13 || data.toString('ascii', 12, 16) !== 'IHDR') return false;
  const width = data.readUInt32BE(16), height = data.readUInt32BE(20);
  return width > 0 && height > 0 && width <= 16384 && height <= 16384 && width * height <= MAX_IMAGE_PIXELS;
}

function register({ ipcMain, executable, cacheRoot, ownsEvent, getScope, viewerFocused, hostShortcut }) {
  const sources = new Map();
  const deferredSources = new Map();
  const virtualClips = new Map();
  const incoming = new Map();
  const cache = cacheRoot;
  let cleaned = false;
  const discard = dir => dir ? rm(dir, { recursive: true, force: true }).catch(() => {}) : Promise.resolve();
  async function closeFile(transfer) {
    const handle = transfer.handle;
    transfer.handle = undefined;
    await handle?.close().catch(() => {});
  }
  const scope = (event, role) => {
    const current = ownsEvent(event) && getScope(role);
    if (!current) throw new Error('远控会话已结束。');
    return current;
  };
  const readStamp = async () => {
    const state = readResult(await helper(executable(), ['stamp']));
    return { sequence: state.sequence, foreground: state.foreground };
  };

  function sweepCache() {
    if (cleaned) return;
    cleaned = true;
    void readdir(cache, { withFileTypes: true }).then(entries => Promise.all(entries.filter(entry =>
      entry.isDirectory() && /^batch-[A-Za-z0-9]{6}$/.test(entry.name)).map(async entry => {
      const dir = join(cache, entry.name);
      if (Date.now() - (await stat(dir)).mtimeMs > 24 * 60 * 60 * 1000) await discard(dir);
    }))).catch(() => {});
  }

  function releaseSource(source) {
    if (sources.get(source.scope) === source) sources.delete(source.scope);
    return closeFile(source);
  }

  async function cancelBatch(batch) {
    if (batch.publishing) {
      batch.cancelled = true;
      return;
    }
    if (incoming.get(batch.scope) === batch) incoming.delete(batch.scope);
    batch.cancelled = true;
    batch.progress?.stdin.end();
    await closeFile(batch);
    if (batch.virtual) stopVirtual(batch.virtual);
    else await discard(batch.dir);
  }

  function stopVirtual(clip) {
    if (clip.stopping) return;
    clip.stopping = true;
    if (virtualClips.get(clip.scope) === clip) virtualClips.delete(clip.scope);
    clip.child.stdin.end('abort\n');
    const timeout = setTimeout(() => clip.child.kill(), 1500);
    timeout.unref();
    clip.child.once('close', () => clearTimeout(timeout));
  }

  function spawnClipboard(args) {
    // The helper is a GUI-subsystem executable. Its Shell progress window appears only during a paste.
    const child = spawn(executable(), args, { stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin.on('error', () => {});
    child.on('error', () => {});
    return child;
  }

  function signal(event, name, ...args) {
    if (!event.sender.isDestroyed() && ownsEvent(event)) event.sender.send(name, ...args);
  }

  function progressDialog(event, role, batch, name) {
    const child = spawnClipboard(['progress', String(batch.total), batch.stamp.foreground]);
    batch.progress = child;
    child.stdin.write(Buffer.from(name, 'utf8').toString('base64') + '\n');
    const output = createInterface({ input: child.stdout });
    output.on('line', line => {
      if (line === 'cancel' && !batch.finishing && incoming.get(batch.scope) === batch) {
        signal(event, 'clipboard:cancelled', role, batch.id);
        void cancelBatch(batch);
      }
    });
  }

  function closeScope(key) {
    if (sources.has(key)) void releaseSource(sources.get(key));
    deferredSources.delete(key);
    if (incoming.has(key)) void cancelBatch(incoming.get(key));
    if (virtualClips.has(key)) stopVirtual(virtualClips.get(key));
  }

  async function prepareSource(event, role, snapshot, allowFiles, rich, current, defer) {
    if (!snapshot || snapshot.kind === 'empty') return null;
    if (snapshot.kind === 'text') return { text: snapshot.values[0] || '' };
    if (snapshot.kind === 'image' && !rich) throw new Error('请更新两端闪控以复制图片。');
    if (snapshot.kind === 'files' && !allowFiles) throw new Error('当前会话未开启剪贴板文件传输。');
    if (sources.has(current)) throw new Error('已有剪贴板内容正在传输。');
    const source = { token: randomUUID(), scope: current, files: [], size: 0, position: 0, index: 0, filePosition: 0 };
    sources.set(current, source);
    function requireActive() {
      if (sources.get(current) !== source || scope(event, role) !== current) throw new Error('远控会话已结束。');
    }
    try {
      if (snapshot.kind === 'image') {
        const png = await helper(executable(), ['image', snapshot.sequence]);
        if (!png) throw new Error('剪贴板已变化，请重新复制图片。');
        if (!validImage(png)) throw new Error('剪贴板图片无法读取或超过 16 MB。');
        requireActive();
        source.prefix = png;
        source.size = png.length;
        return { source: { token: source.token, name: '剪贴板图片.png', size: source.size }, kind: 'image' };
      }
      const tree = await buildTree(snapshot.values, requireActive);
      requireActive();
      if (!Number.isSafeInteger(tree.size + tree.manifest.length)) throw new Error('文件总大小超出可表示范围。');
      const names = tree.entries.map(item => item.parts.join('\\').toUpperCase());
      if (defer && rich && names.every(name => name.length <= 259) && new Set(names).size === names.length) {
        const token = randomUUID();
        deferredSources.set(current, { token, tree });
        source.prefix = tree.manifest;
        source.size = tree.manifest.length;
        return { source: { token: source.token, name: fileName(tree.entries[0].parts[0]), size: source.size },
          kind: 'manifest', fileBytes: tree.size, deferredToken: token };
      }
      source.files = tree.files.filter(file => file.size > 0);
      if (rich) source.prefix = tree.manifest;
      else if (tree.entries.some(entry => entry.size === null)) throw new Error('请更新两端闪控以复制文件夹。');
      source.size = tree.size + (source.prefix?.length ?? 0);
      const descriptor = { token: source.token, name: tree.entries[0].parts[0], size: source.size };
      return rich ? { source: descriptor, kind: 'tree', manifestBytes: tree.manifest.length }
        : { source: descriptor, files: tree.entries.map(({ parts, size }) => ({ name: fileName(parts[0]), size })) };
    } catch (error) {
      await releaseSource(source);
      throw error;
    }
  }

  ipcMain.handle('clipboard:state', async (event, role) => {
    const current = scope(event, role);
    const state = await readStamp();
    return scope(event, role) === current ? state : null;
  });

  ipcMain.handle('clipboard:selection', async (event, role, allowFiles, rich, defer) => {
    const current = scope(event, role);
    const args = ['read'];
    if (role === 'controller' && !viewerFocused()) return null;
    if (role === 'host') {
      deferredSources.delete(current);
      const previous = await readStamp();
      if (current !== scope(event, role) || !hostShortcut('copy')) return null;
      args.push(previous.sequence);
    }
    const snapshot = readResult(await helper(executable(), args));
    if (scope(event, role) !== current) return null;
    return prepareSource(event, role, snapshot, allowFiles === true, rich === true, current, role === 'host' && defer === true);
  });

  ipcMain.handle('clipboard:source-activate', (event, role, token) => {
    const current = scope(event, role);
    const pending = deferredSources.get(current);
    if (role !== 'host' || !pending || pending.token !== token || sources.has(current)) return null;
    deferredSources.delete(current);
    const { tree } = pending;
    const source = { token: randomUUID(), scope: current, files: tree.files.filter(file => file.size > 0),
      size: tree.size + tree.manifest.length, prefix: tree.manifest, position: 0, index: 0, filePosition: 0 };
    sources.set(current, source);
    return { source: { token: source.token, name: fileName(tree.entries[0].parts[0]), size: source.size },
      kind: 'tree', manifestBytes: tree.manifest.length, deferredToken: token };
  });

  ipcMain.handle('clipboard:source-read', async (event, role, token, offset, length) => {
    const current = scope(event, role);
    const source = sources.get(current);
    if (!source || source.token !== token || source.reading || offset !== source.position || !Number.isInteger(length) ||
        length < 1 || length > 512 * 1024 || offset + length > source.size) throw new Error('复制来源已关闭。');
    source.reading = true;
    try {
      const bytes = new Uint8Array(length);
      let written = 0;
      if (source.prefix && offset < source.prefix.length) {
        const part = source.prefix.subarray(offset, offset + length);
        bytes.set(part);
        written = part.length;
      }
      while (written < length) {
        const file = source.files[source.index];
        if (!source.handle) {
          if (!samePath(await realpath(file.path), file.actual)) throw new Error('源文件位置已更改。');
          const handle = await open(file.actual, 'r');
          try {
            const info = await handle.stat();
            if (!info.isFile() || info.ino !== file.ino || info.dev !== file.dev || info.mtimeMs !== file.mtime ||
                info.size !== file.size || sources.get(current) !== source) throw new Error('源文件已更改。');
            source.handle = handle;
          } catch (error) { await handle.close(); throw error; }
        }
        const count = Math.min(length - written, file.size - source.filePosition);
        const result = await source.handle.read(bytes, written, count, source.filePosition);
        if (!result.bytesRead) throw new Error('源文件已更改。');
        written += result.bytesRead;
        source.filePosition += result.bytesRead;
        if (source.filePosition === file.size) {
          await closeFile(source);
          source.filePosition = 0;
          source.index++;
        }
      }
      if (scope(event, role) !== current) throw new Error('远控会话已结束。');
      source.position += length;
      return bytes.buffer;
    } finally {
      source.reading = false;
    }
  });

  ipcMain.handle('clipboard:source-close', async (event, role, token) => {
    const source = sources.get(ownsEvent(event) && getScope(role));
    if (source?.token === token) await releaseSource(source);
  });

  async function stageItems(batch, tree, isActive) {
    batch.roots = [];
    for (const item of tree.entries) {
      isActive();
      const group = join(batch.dir, String(item.root + 1));
      if (item.parts.length === 1) {
        await mkdir(group);
        batch.roots.push(join(group, item.parts[0]));
      }
      const path = join(group, ...item.parts);
      if (item.size === null) await mkdir(path);
      else if (item.size === 0) await (await open(path, 'wx')).close();
      else batch.files.push({ path, size: item.size, written: 0 });
    }
    isActive();
  }

  ipcMain.handle('clipboard:batch-open', async (event, role, id, size, metadata, expected, name) => {
    const current = scope(event, role);
    if (typeof id !== 'string' || !ID.test(id) || incoming.has(current) || !metadata ||
        !Number.isSafeInteger(size) || size < 0) throw new Error('无法接收剪贴板文件。');
    const { kind, manifestBytes, files, deferredToken, fileBytes } = metadata;
    const clip = kind === 'tree' && deferredToken !== undefined ? virtualClips.get(current) : undefined;
    if (clip ? role !== 'controller' || !clip.started || clip.token !== deferredToken || size !== clip.size :
        role === 'controller' && !validStamp(expected) || kind === 'tree' && deferredToken !== undefined)
      throw new Error('剪贴板粘贴授权已结束。');
    if (kind === 'image') {
      if (size < 33 || size > MAX_IMAGE_BYTES) throw new Error('剪贴板图片超过大小限制。');
    } else if (kind === 'tree') {
      if (!Number.isInteger(manifestBytes) || manifestBytes < 1 || manifestBytes > MAX_MANIFEST ||
          manifestBytes > size) throw new Error('目录清单大小无效。');
    } else if (kind === 'manifest') {
      if (role !== 'controller' || size < 1 || size > MAX_MANIFEST || !ID.test(deferredToken ?? '') ||
          !Number.isSafeInteger(fileBytes) || fileBytes < 0 || !Number.isSafeInteger(size + fileBytes))
        throw new Error('目录清单大小无效。');
    } else if (kind !== undefined || !Array.isArray(files) || !files.length || files.length > MAX_ROOTS ||
        files.some(file => typeof file?.name !== 'string' || !file.name || file.name.length > 200 ||
          !Number.isSafeInteger(file.size) || file.size < 0) || files.reduce((sum, file) => sum + file.size, 0) !== size) {
      throw new Error('无法接收剪贴板文件。');
    }
    const batch = { scope: current, id, files: [], position: 0, total: size, written: 0, virtual: clip };
    const isActive = () => {
      if (batch.cancelled || scope(event, role) !== current) throw new Error('远控会话已结束。');
    };
    incoming.set(current, batch);
    try {
      batch.stamp = role === 'host' ? await readStamp() : expected;
      if (!clip && (!batch.stamp || (role === 'host' && batch.stamp.foreground === '0'))) throw new Error('粘贴目标不可用。');
      isActive();
      if (kind === 'image') batch.image = Buffer.alloc(size);
      else if (kind === 'manifest') batch.manifest = { bytes: Buffer.alloc(size), fileBytes, token: deferredToken };
      else {
        await mkdir(cache, { recursive: true });
        const available = statfs
          ? await statfs(cache, { bigint: true }).then(space => space.bavail * space.bsize).catch(() => null)
          : (await require('./windows-win7.cjs').systemInfo('drives').catch(() => []))
            .find(drive => drive.name === cache.slice(0, 2).toUpperCase())?.free;
        if (available != null && available < BigInt(size)) throw new Error('缓存磁盘剩余空间不足。');
        batch.dir = clip?.dir ?? await mkdtemp(join(cache, 'batch-'));
        sweepCache();
        isActive();
        if (kind === 'tree') batch.header = Buffer.alloc(manifestBytes);
        else await stageItems(batch, { entries: files.map((file, root) => ({ root, parts: [fileName(file.name)], size: file.size })) }, isActive);
        if (role === 'host') progressDialog(event, role, batch, typeof name === 'string' ? fileName(name) : '剪贴板文件');
      }
    } catch (error) { await cancelBatch(batch); throw error; }
  });

  ipcMain.handle('clipboard:batch-write', async (event, role, id, bytes) => {
    const current = scope(event, role);
    const batch = incoming.get(current);
    if (!batch || batch.id !== id || batch.writing || batch.finishing || !(bytes instanceof ArrayBuffer) || bytes.byteLength > 65536 ||
        batch.written + bytes.byteLength > batch.total) throw new Error('剪贴板文件传输已中断。');
    batch.writing = true;
    const chunk = Buffer.from(bytes);
    try {
      const inMemory = batch.image ?? batch.manifest?.bytes;
      if (inMemory) {
        chunk.copy(inMemory, batch.written);
        batch.written += chunk.length;
        return;
      }
      const isActive = () => {
        if (batch.cancelled || scope(event, role) !== current) throw new Error('远控会话已结束。');
      };
      let offset = 0;
      if (batch.header) {
        offset = chunk.copy(batch.header, batch.written);
        batch.written += offset;
        if (batch.written === batch.header.length) {
          if (batch.virtual && !batch.virtual.manifest.equals(batch.header)) throw new Error('复制内容已变化。');
          const tree = decodeTree(batch.header, batch.total - batch.header.length);
          batch.header = undefined;
          await stageItems(batch, tree, isActive);
        }
      }
      if (batch.progress && (Date.now() - (batch.progressAt ?? 0)) >= 100) {
        batch.progressAt = Date.now();
        batch.progress.stdin.write(batch.written + '\n');
      }
      if (batch.virtual && Date.now() - (batch.progressAt ?? 0) >= 500) {
        batch.progressAt = Date.now();
        batch.virtual.child.stdin.write('progress ' + batch.written + '\n');
      }
      while (offset < chunk.length) {
        isActive();
        const file = batch.files[batch.position];
        if (!file) throw new Error('剪贴板文件长度无效。');
        if (!batch.handle) {
          const handle = await open(file.path, 'wx');
          if (batch.cancelled) { await handle.close(); throw new Error('远控会话已结束。'); }
          batch.handle = handle;
        }
        const length = Math.min(chunk.length - offset, file.size - file.written);
        const { bytesWritten } = await batch.handle.write(chunk, offset, length, file.written);
        if (!bytesWritten) throw new Error('无法写入剪贴板缓存。');
        file.written += bytesWritten;
        batch.written += bytesWritten;
        offset += bytesWritten;
        if (file.written === file.size) {
          await closeFile(batch);
          batch.position++;
        }
      }
    } finally { batch.writing = false; }
  });

  async function publish(event, role, current, kind, stamp, values, paste = true) {
    const foreground = role === 'host' && paste ? stamp.foreground : '0';
    if (scope(event, role) !== current) return false;
    const result = await helper(executable(), ['publish', kind, stamp.sequence, foreground], values);
    if (!result) return false;
    if (role === 'host' && paste && getScope(role) === current) return hostShortcut('paste', foreground);
    return true;
  }

  async function publishVirtual(event, batch) {
    const { bytes, fileBytes, token } = batch.manifest;
    const { entries } = decodeTree(bytes, fileBytes);
    const names = entries.map(item => item.parts.join('\\'));
    if (names.some(name => name.length > 259) || new Set(names.map(name => name.toUpperCase())).size !== names.length) return false;
    await mkdir(cache, { recursive: true });
    const dir = await mkdtemp(join(cache, 'batch-'));
    if (batch.cancelled || incoming.get(batch.scope) !== batch) { await discard(dir); return false; }
    const previous = virtualClips.get(batch.scope);
    if (previous) stopVirtual(previous);
    const child = spawnClipboard(['virtual', batch.stamp.sequence, dir]);
    const clip = { child, dir, scope: batch.scope, manifest: bytes, size: fileBytes + bytes.length, token };
    virtualClips.set(batch.scope, clip);
    const output = createInterface({ input: child.stdout });
    const result = new Promise(resolve => {
      const timeout = setTimeout(() => { stopVirtual(clip); resolve(false); }, 5000);
      child.once('close', () => {
        clearTimeout(timeout);
        resolve(false);
        if (virtualClips.get(clip.scope) === clip) virtualClips.delete(clip.scope);
        const receiving = incoming.get(clip.scope);
        if (receiving?.virtual === clip) {
          signal(event, 'clipboard:cancelled', 'controller', receiving.id);
          void cancelBatch(receiving).then(() => discard(dir));
        } else if (!clip.completed) void discard(dir);
      });
      output.on('line', line => {
        if (line === 'ready') { clearTimeout(timeout); resolve(true); }
        if (virtualClips.get(clip.scope) !== clip) return;
        if (line === 'paste' && !clip.started && getScope('controller') === clip.scope) {
          clip.started = true;
          signal(event, 'clipboard:virtual-paste', token);
        }
        if (line === 'cancel') stopVirtual(clip);
      });
    });
    child.stdin.write(entries.length + '\n' + entries.map((entry, i) =>
      [entry.root + 1, entry.size ?? -1, Buffer.from(names[i]).toString('base64')].join(' ')).join('\n') + '\n');
    return result;
  }

  ipcMain.on('clipboard:virtual-reject', (event, token) => {
    const clip = virtualClips.get(ownsEvent(event) && getScope('controller'));
    if (clip?.token === token) stopVirtual(clip);
  });

  ipcMain.handle('clipboard:batch-finish', async (event, role, id) => {
    const current = scope(event, role);
    const batch = incoming.get(current);
    if (!batch || batch.id !== id || batch.writing || batch.finishing || batch.written !== batch.total) return false;
    batch.finishing = true;
    try {
      await closeFile(batch);
      if (batch.progress && batch.progress.exitCode === null && batch.progress.signalCode === null) {
        const progressClosed = new Promise(resolve => batch.progress.once('close', resolve));
        batch.progress.stdin.end();
        const limit = setTimeout(() => batch.progress.kill(), 1500);
        try { await progressClosed; } finally { clearTimeout(limit); }
      }
      if (incoming.get(current) !== batch || scope(event, role) !== current) return false;
      batch.publishing = true;
      if (batch.image && !validImage(batch.image)) return false;
      if (!batch.image && !batch.manifest && (!batch.roots?.length || batch.header || batch.position !== batch.files.length)) return false;
      let done;
      if (batch.manifest) done = await publishVirtual(event, batch);
      else if (batch.virtual) {
        done = virtualClips.get(current) === batch.virtual && !batch.cancelled;
        if (done) {
          batch.virtual.completed = true;
          batch.virtual.child.stdin.write('complete\n');
        }
      } else done = await publish(event, role, current, batch.image ? 'image' : 'files', batch.stamp, batch.image ?? batch.roots);
      if (done) {
        if (incoming.get(current) === batch) incoming.delete(current);
        return true;
      }
      return false;
    } finally {
      batch.publishing = false;
      if (incoming.get(current) === batch) await cancelBatch(batch);
    }
  });

  ipcMain.handle('clipboard:batch-abort', async (event, role, id) => {
    const batch = incoming.get(ownsEvent(event) && getScope(role));
    if (batch?.id === id) await cancelBatch(batch);
  });

  ipcMain.handle('clipboard:put-text', async (event, role, text, expected, paste = true) => {
    const current = scope(event, role);
    if (typeof text !== 'string' || !text || text.length > MAX_TEXT || text.includes('\0')) return false;
    const stamp = role === 'host' ? await readStamp() : expected;
    return validStamp(stamp) && (role !== 'host' || paste === false || stamp.foreground !== '0') &&
      publish(event, role, current, 'text', stamp, [text], paste !== false);
  });

  return { closeScope };
}

module.exports = { register };
