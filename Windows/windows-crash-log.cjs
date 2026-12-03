'use strict';

const { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');

function createCrashLog(app) {
  const directory = () => join(app.getPath('userData'), 'crash-logs');
  function prune() {
    const root = directory();
    mkdirSync(root, { recursive: true });
    const logs = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^crash-\d+-[a-f0-9-]+\.log$/.test(entry.name))
      .map(entry => {
        const path = join(root, entry.name);
        return { path, modified: statSync(path).mtimeMs };
      }).sort((a, b) => b.modified - a.modified);
    const cutoff = Date.now() - 7 * 86400000;
    for (const [index, log] of logs.entries()) {
      if (index >= 20 || log.modified < cutoff) unlinkSync(log.path);
    }
    return root;
  }

  function record(source, error) {
    try {
      const root = directory();
      mkdirSync(root, { recursive: true });
      // Stack frames aid diagnosis without retaining error messages that may contain user data.
      const detail = error instanceof Error
        ? [error.name, ...String(error.stack || '').split('\n').filter(line => /^\s+at /.test(line))].join('\n')
        : String(error);
      const header = `${new Date().toISOString()}  闪控 ${app.getVersion()}  Electron ${process.versions.electron}  ${process.arch}\n`;
      writeFileSync(join(root, `crash-${Date.now()}-${randomUUID()}.log`),
        Buffer.from(header + source + '\n' + detail).subarray(0, 64 * 1024), { flag: 'wx' });
      prune();
    } catch { /* Diagnostics must not mask the original failure. */ }
  }
  return { prune, record };
}

module.exports = { createCrashLog };
