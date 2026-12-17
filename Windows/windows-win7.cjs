'use strict';

const { execFile } = require('node:child_process');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const { promisify } = require('node:util');

const win7 = process.versions.electron?.startsWith('22.') === true;
const run = promisify(execFile);
async function systemInfo(mode) {
  const { stdout } = await run(join(process.resourcesPath, 'FlashWin7.exe'), [mode],
    { windowsHide: true, timeout: 5000, encoding: 'utf8' });
  return JSON.parse(stdout);
}

// Electron 22 predates protocol.registerSource. Only expose the flat client asset directory.
function registerClient(protocol, root, headers) {
  const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png', webp: 'image/webp' };
  const registered = protocol.registerBufferProtocol('flash', (request, respond) => {
    const match = /^flash:\/\/app\/([a-zA-Z0-9_-]+\.(html|js|css|png|webp))(?:[?#].*)?$/.exec(request.url);
    if (request.method !== 'GET' || !match) return respond({ error: -10 });
    readFile(join(root, match[1])).then(
      data => respond({ data, headers, mimeType: types[match[2]] }),
      () => respond({ error: -6 }),
    );
  });
  if (!registered) throw new Error('无法注册闪控本地页面。');
}

module.exports = { win7, systemInfo, registerClient };
