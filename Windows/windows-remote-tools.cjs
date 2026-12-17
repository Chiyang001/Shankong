'use strict';

const { spawn } = require('node:child_process');
const { open, realpath, readdir, lstat, statfs } = require('node:fs/promises');
const { basename, join, relative, isAbsolute, sep } = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { win7, systemInfo } = require('./windows-win7.cjs');

const { randomUUID } = require('node:crypto');
const MAX_TERMINALS = 1;
const MAX_INPUT = 8192;
const validId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);

function createRemoteTools({ app, dialog, ipcMain, getWindow, ownsEvent, currentCapture, resetInput }) {
  const terminals = new Map();
  let nativePrompt;

  function closeTerminal(id) {
    const terminal = terminals.get(id);
    if (!terminal) return;
    terminals.delete(id);
    terminal.stdin.end();
    const timeout = setTimeout(() => { if (terminal.exitCode === null) terminal.kill(); }, 1500);
    timeout.unref();
    terminal.once('exit', () => clearTimeout(timeout));
  }

  function captureStillActive(event, previous, waitForTerminal = false) {
    const current = currentCapture();
    return ownsEvent(event) && current.active && (previous === undefined || current.generation === previous) &&
      (!waitForTerminal || current.canOpenTerminal);
  }

  async function showLocalPrompt(prompt) {
    if (nativePrompt) return null;
    const cancellation = new AbortController();
    nativePrompt = cancellation;
    resetInput();
    try {
      const window = getWindow();
      if (window.isMinimized()) window.restore();
      window.show();
      return await prompt(window, cancellation.signal);
    } finally { nativePrompt = undefined; }
  }

  const shortcuts = new Map([['下载', 'downloads'], ['桌面', 'desktop'], ['文档', 'documents']]);
  function checkBrowser(event, generation) {
    if (!captureStillActive(event, generation) || !currentCapture().accountCapture) throw new Error('文件连接不可用。');
  }
  async function sharedPath(parts) {
    if (!Array.isArray(parts) || parts.length > 64 || typeof parts[0] !== 'string') throw new Error('目录不可用。');
    const drive = /^[A-Z]:$/.test(parts[0]);
    if (!drive && !shortcuts.has(parts[0])) throw new Error('目录不可用。');
    const root = await realpath(drive ? parts[0] + sep : app.getPath(shortcuts.get(parts[0])));
    let target = root;
    for (const part of parts.slice(1)) {
      if (typeof part !== 'string' || !part || part.length > 255 || /[<>:"/\\|?*\u0000-\u001f]|[. ]$/.test(part)) throw new Error('名称无效。');
      target = join(target, part);
      if ((await lstat(target)).isSymbolicLink()) throw new Error('无法打开链接。');
    }
    target = await realpath(target);
    const rel = relative(root, target);
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new Error('目录不可用。');
    return target;
  }

  let source;
  async function closeSource() {
    const previous = source;
    source = null;
    await previous?.file.close();
  }
  async function openSource(event, generation, path) {
    const file = await open(path, 'r');
    try {
      const { size } = await file.stat().then(stat => {
        if (!stat.isFile() || !Number.isSafeInteger(stat.size)) throw new Error('无法读取文件。');
        return stat;
      });
      if (source || !captureStillActive(event, generation)) throw new Error('文件连接不可用。');
      const token = randomUUID();
      source = { token, file, generation, size };
      return { token, name: basename(path), size };
    } catch (error) { await file.close(); throw error; }
  }

  function register() {
    ipcMain.handle('file:browse', async (event, parts, page) => {
      const { generation } = currentCapture();
      checkBrowser(event, generation);
      if (!Array.isArray(parts) || !Number.isSafeInteger(page) || page < 0) throw new Error('目录不可用。');
      let items;
      if (!parts.length) {
        const drives = win7 ? await systemInfo('drives').catch(() => []) : await Promise.all(Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', async letter => {
          const name = letter + ':';
          try {
            const info = await statfs(name + sep);
            return { name, dir: true, total: info.blocks * info.bsize, free: info.bavail * info.bsize };
          } catch { return null; }
        }));
        items = [...drives.filter(Boolean), ...Array.from(shortcuts.keys(), name => ({ name, dir: true }))];
      } else {
        items = (await readdir(await sharedPath(parts), { withFileTypes: true }))
          .filter(entry => entry.isDirectory() || entry.isFile())
          .map(entry => ({ name: entry.name, dir: entry.isDirectory() }))
          .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
      }
      checkBrowser(event, generation);
      return { entries: items.slice(page * 12, (page + 1) * 12), more: items.length > (page + 1) * 12 };
    });
    ipcMain.handle('file:read-shared', async (event, parts) => {
      const { generation } = currentCapture();
      checkBrowser(event, generation);
      const path = await sharedPath(parts);
      checkBrowser(event, generation);
      return openSource(event, generation, path);
    });
    ipcMain.handle('file:source-chunk', async (event, token, offset, length) => {
      const src = source;
      if (!src || src.token !== token || !captureStillActive(event, src.generation) ||
          !Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(length) || length <= 0 ||
          length > 512 * 1024 || offset + length > src.size) throw new Error('文件传输已结束。');
      const bytes = new Uint8Array(length);
      for (let pos = 0; pos < length;) {
        const { bytesRead } = await src.file.read(bytes, pos, length - pos, offset + pos);
        if (!bytesRead) throw new Error('文件已更改。');
        pos += bytesRead;
      }
      if (source !== src || !captureStillActive(event, src.generation)) throw new Error('文件传输已结束。');
      return bytes.buffer;
    });
    ipcMain.handle('file:close-source', (event, token) => {
      if (ownsEvent(event) && source?.token === token) return closeSource();
    });
    ipcMain.handle('file:select-for-peer', async event => {
      if (!captureStillActive(event)) return null;
      const { generation } = currentCapture();
      const result = await showLocalPrompt(window => dialog.showOpenDialog(window, {
        title: '选择要发送给远程设备的文件',
        buttonLabel: '选取并发送',
        properties: ['openFile'],
      }));
      if (!result || result.canceled || !captureStillActive(event, generation)) return null;
      return openSource(event, generation, result.filePaths[0]);
    });

    ipcMain.handle('terminal:open', async (event, id, name, size) => {
      if (!captureStillActive(event, undefined, true) || !validId(id) || typeof name !== 'string' ||
          name.length > 40 || terminals.has(id) || terminals.size >= MAX_TERMINALS || nativePrompt) return false;
      const { generation } = currentCapture();
      const helper = app.isPackaged ? join(process.resourcesPath, 'FlashTerminal.exe') :
        join(__dirname, 'native', 'bin', 'FlashTerminal.exe');
      const args = ['--framed'];
      if (size) {
        const { cols, rows } = size;
        if (!Number.isInteger(cols) || cols < 10 || cols > 400 || !Number.isInteger(rows) || rows < 3 || rows > 180) return false;
        args.push(String(cols), String(rows));
      }
      const terminal = spawn(helper, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      terminals.set(id, terminal);
      terminal.stdin.on('error', () => {});
      const ready = new Promise(resolve => {
        let status = '';
        const timer = setTimeout(() => resolve(false), 8000);
        const finish = value => { clearTimeout(timer); resolve(value); };
        terminal.stderr.setEncoding('utf8').on('data', chunk => {
          if (status.length > 20) return;
          status += chunk;
          const lineEnd = status.indexOf('\n');
          if (lineEnd !== -1) finish(status.slice(0, lineEnd).trim() === 'ready');
        });
        terminal.once('error', () => finish(false));
        terminal.once('exit', () => finish(false));
      });
      const decoder = new StringDecoder('utf8');
      const post = (type, detail) => {
        if (terminals.get(id) === terminal && captureStillActive(event, generation, true) && !event.sender.isDestroyed()) {
          event.sender.send('terminal:event', { type, id, ...detail });
        }
      };
      terminal.stdout.on('data', bytes => {
        const text = decoder.write(bytes);
        if (text) post('output', { text });
      });
      terminal.once('error', () => {
        post('exit', { code: 1 });
        if (terminals.get(id) === terminal) terminals.delete(id);
      });
      terminal.once('close', code => {
        const text = decoder.end();
        if (text) post('output', { text });
        post('exit', { code: code ?? 1 });
        if (terminals.get(id) === terminal) terminals.delete(id);
      });
      const started = await ready;
      if (terminals.get(id) !== terminal) return false;
      if (started && captureStillActive(event, generation, true)) return true;
      closeTerminal(id);
      return false;
    });

    ipcMain.on('terminal:write', (event, id, text) => {
      if (!captureStillActive(event, undefined, true) || nativePrompt || !validId(id) ||
          typeof text !== 'string' || !text || text.length > MAX_INPUT) return;
      const bytes = Buffer.from(text, 'utf8');
      const packet = Buffer.alloc(3 + bytes.length);
      packet[0] = 1;
      packet.writeUInt16LE(bytes.length, 1);
      bytes.copy(packet, 3);
      const terminal = terminals.get(id);
      if (terminal?.stdin.writable && terminal.stdin.writableLength < 65536) terminal.stdin.write(packet);
    });
    ipcMain.on('terminal:resize', (event, id, cols, rows) => {
      if (!captureStillActive(event, undefined, true) || nativePrompt || !validId(id) ||
          !Number.isInteger(cols) || cols < 10 || cols > 400 || !Number.isInteger(rows) || rows < 3 || rows > 180) return;
      const terminal = terminals.get(id);
      if (!terminal?.stdin.writable || terminal.stdin.writableLength >= 65536) return;
      const packet = Buffer.alloc(5);
      packet[0] = 2;
      packet.writeUInt16LE(cols, 1);
      packet.writeUInt16LE(rows, 3);
      terminal.stdin.write(packet);
    });
    ipcMain.on('terminal:close', (event, id) => {
      if (ownsEvent(event) && validId(id)) closeTerminal(id);
    });
  }

  return {
    register,
    promptOpen: () => Boolean(nativePrompt),
    closeAll: () => {
      nativePrompt?.abort();
      void closeSource().catch(() => {});
      for (const id of terminals.keys()) closeTerminal(id);
    },
  };
}

module.exports = { createRemoteTools };
