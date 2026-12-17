'use strict';

const { createHash } = require('node:crypto');
const { readdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');

const electronVersion = '22.3.27';
const checksums = {
  'electron-v22.3.27-win32-x64.zip': 'ad723ed7dad32f9459f7a9de1fd6d718cf713c4809c2431503bea62ce8f786e6',
  'electron-v22.3.27-win32-ia32.zip': '1119ac7112590cb9c10a8c9b0bb5be65c0e11648a4f1311e6b7a5a00e497c2ce',
};

function runtime(arch) {
  if (!process.env.WIN7_ELECTRON_ZIP_DIR) return { electronVersion, download: { checksums } };
  const electronZipDir = resolve(process.env.WIN7_ELECTRON_ZIP_DIR);
  const name = 'electron-v' + electronVersion + '-win32-' + arch + '.zip';
  if (createHash('sha256').update(readFileSync(join(electronZipDir, name))).digest('hex') !== checksums[name]) {
    throw new Error('Electron 22 压缩包 SHA-256 校验失败。');
  }
  return { electronVersion, electronZipDir };
}

// Chromium 108 has :has and prefers-color-scheme, but lacks light-dark() and color-mix().
function legacyCss(css, sheet) {
  const light = [], dark = [];
  const result = css.replace(/light-dark\((#[a-f\d]+|rgb\([^)]+\)),\s*(#[a-f\d]+|rgb\([^)]+\))\)/gi, (_, a, b) => {
    const property = '--win7-' + sheet + '-' + light.length;
    light.push(property + ':' + a);
    dark.push(property + ':' + b);
    return 'var(' + property + ')';
  }).replace(/color-mix\(in srgb, var\(--status-\w+\) \d+%, var\(--(\w+)\)\)/g,
    (_, base) => base === 'line' ? 'var(--line-strong)' : 'var(--surface-hover)');
  if (/light-dark\(|color-mix\(/.test(result)) throw new Error('存在未处理的 Windows 7 主题颜色。');
  if (!light.length) return result;
  return ':root,body[data-theme="light"]{' + light.join(';') + '}\n' +
    '@media (prefers-color-scheme:dark){:root{' + dark.join(';') + '}}\n' +
    'body[data-theme="dark"]{' + dark.join(';') + '}\n' + result;
}

async function prepareWin7({ buildPath }) {
  const manifest = join(buildPath, 'package.json');
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  pkg.name = 'flash-remote-win7';
  pkg.productName = '闪控 Win7';
  writeFileSync(manifest, JSON.stringify(pkg, null, 2));
  for (const name of readdirSync(join(buildPath, 'client')).filter(name => name.endsWith('.css'))) {
    const file = join(buildPath, 'client', name);
    writeFileSync(file, legacyCss(readFileSync(file, 'utf8'), name.slice(0, -4)));
  }
}

module.exports = { prepareWin7, runtime, legacyCss };
