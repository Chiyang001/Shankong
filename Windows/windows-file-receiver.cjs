'use strict';

const { open, link, unlink, copyFile } = require('node:fs/promises');
const { constants } = require('node:fs');
const { basename, extname, join } = require('node:path');
const { randomUUID } = require('node:crypto');

function register({ ipcMain, ownsEvent, getDirectory }) {
  let active;
  async function discard(file) {
    if (active === file) active = null;
    await file.handle.close().catch(() => {});
    await unlink(file.partial).catch(() => {});
  }
  ipcMain.handle('file:begin', async (event, id, name, size) => {
    if (!ownsEvent(event) || active || typeof id !== 'string' || typeof name !== 'string' ||
        !Number.isSafeInteger(size) || size < 0) throw new Error('无法接收文件。');
    let clean = basename(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 200).replace(/[. ]+$/, '') || '闪控文件';
    if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(clean)) clean = '_' + clean;
    const dir = getDirectory();
    const partial = join(dir, '.flash-' + randomUUID() + '.part');
    const handle = await open(partial, 'wx');
    const file = { id, size, clean, dir, partial, handle, written: 0 };
    if (active || !ownsEvent(event)) { await discard(file); throw new Error('连接已关闭。'); }
    active = file;
    const cleanup = () => { if (active === file) void discard(file); };
    event.sender.once('destroyed', cleanup);
    event.sender.once('render-process-gone', cleanup);
    file.detach = () => {
      event.sender.removeListener('destroyed', cleanup);
      event.sender.removeListener('render-process-gone', cleanup);
    };
  });
  ipcMain.handle('file:write', async (event, id, bytes) => {
    const file = active;
    if (!ownsEvent(event) || !file || file.id !== id || !(bytes instanceof ArrayBuffer) ||
        bytes.byteLength > 65536 || file.written + bytes.byteLength > file.size) throw new Error('文件传输已中断。');
    await file.handle.writeFile(Buffer.from(bytes));
    file.written += bytes.byteLength;
  });
  ipcMain.handle('file:abort', async (event, id) => {
    if (ownsEvent(event) && active?.id === id) { active.detach(); await discard(active); }
  });
  ipcMain.handle('file:finish', async (event, id) => {
    const file = active;
    if (!ownsEvent(event) || !file || file.id !== id || file.written !== file.size) return false;
    await file.handle.close();
    const ext = extname(file.clean);
    const stem = file.clean.slice(0, file.clean.length - ext.length);
    try {
      for (let n = 0; ; n++) {
        const target = join(file.dir, n ? stem + ' (' + n + ')' + ext : file.clean);
        try {
          try { await link(file.partial, target); }
          catch (error) {
            if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP'].includes(error.code)) throw error;
            await copyFile(file.partial, target, constants.COPYFILE_EXCL);
          }
          return true;
        } catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
    } finally { file.detach(); await discard(file); }
  });
}

module.exports = { register };
