'use strict';

const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

function register({ ipcMain, ownsEvent, getScope, executable }) {
  const windows = new Map();
  const belongs = (event, entry) => Boolean(entry && ownsEvent(event) && entry.scope === getScope());

  function close(id) {
    const entry = windows.get(id);
    if (!entry) return;
    windows.delete(id);
    entry.child.stdin.end();
    const timer = setTimeout(() => { if (entry.child.exitCode === null) entry.child.kill(); }, 1400);
    timer.unref();
    entry.child.once('close', () => clearTimeout(timer));
  }

  ipcMain.handle('viewer-terminal:open', (event, id, name) => {
    const scope = getScope();
    if (!scope || !ownsEvent(event) || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) ||
        typeof name !== 'string' || windows.size) return false;
    const title = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 85);
    const child = spawn(executable(), ['PowerShell · ' + title], { detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const entry = { child, scope, ready: false };
    windows.set(id, entry);
    const post = payload => {
      if (windows.get(id) === entry && belongs(event, entry)) event.sender.send('viewer-terminal:event', { id, ...payload });
    };
    entry.fail = () => {
      if (entry.ready) post({ type: 'closed' });
      if (windows.get(id) === entry) close(id);
    };
    child.stdin.on('error', entry.fail);
    return new Promise(resolve => {
      const timeout = setTimeout(() => { close(id); resolve(false); }, 5000);
      const finish = () => {
        clearTimeout(timeout);
        if (entry.ready) post({ type: 'closed' });
        if (windows.get(id) === entry) windows.delete(id);
        resolve(false);
      };
      child.once('error', finish);
      child.once('close', finish);
      const lines = createInterface({ input: child.stdout });
      lines.on('line', line => {
        if (windows.get(id) !== entry || !belongs(event, entry)) return;
        if (line === 'ready' && !entry.ready) {
          entry.ready = true;
        } else if (entry.ready && !entry.size && /^resize \d{1,3} \d{1,3}$/.test(line)) {
          const [, cols, rows] = line.split(' ').map(Number);
          if (cols < 10 || cols > 400 || rows < 3 || rows > 180) {
            close(id);
            resolve(false);
            return;
          }
          entry.size = { cols, rows };
          clearTimeout(timeout);
          resolve(entry.size);
        } else if (entry.ready && line.startsWith('input ') && line.length <= 44000) {
          const text = Buffer.from(line.slice(6), 'base64').toString('utf8');
          if (text && text.length <= 8192) post({ type: 'input', text });
        }
      });
    });
  });
  ipcMain.on('viewer-terminal:write', (event, id, text) => {
    const entry = windows.get(id);
    if (!belongs(event, entry) || !entry?.ready || typeof text !== 'string' || text.length > 128000) return;
    if (!entry.child.stdin.writable || entry.child.stdin.writableLength > 262144) { entry.fail(); return; }
    entry.child.stdin.write(text, 'utf8');
  });
  ipcMain.on('viewer-terminal:close', (event, id) => {
    if (belongs(event, windows.get(id))) close(id);
  });
  return { closeAll() { for (const id of windows.keys()) close(id); } };
}

module.exports = { register };
