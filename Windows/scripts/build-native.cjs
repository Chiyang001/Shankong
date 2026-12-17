'use strict';

const { existsSync, mkdirSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const { nativeHelpers } = require('./native-helpers.cjs');

const nativeDir = join(__dirname, '..', 'native');
const win7 = process.argv.includes('--win7');
const outputDir = join(nativeDir, 'bin', win7 ? 'win7' : '');
const windowsDir = process.env.SystemRoot || 'C:\\Windows';
const compiler = ['Framework64', 'Framework']
  .map((directory) => join(windowsDir, 'Microsoft.NET', directory, 'v4.0.30319', 'csc.exe'))
  .find((path) => existsSync(path));

if (!compiler) {
  throw new Error('找不到 .NET Framework 4.x C# 编译器，请在 Windows 上启用 .NET Framework。');
}

mkdirSync(outputDir, { recursive: true });
for (const name of nativeHelpers(win7, true)) {
  const result = spawnSync(compiler, [
    '/nologo', '/reference:System.Security.dll', ['FlashLogin', 'FlashClipboard', 'FlashUpdate'].includes(name) ? '/target:winexe' : '/target:exe',
    '/platform:anycpu', '/optimize+', '/utf8output', '/warnaserror+',
    ...(win7 ? ['/define:WIN7'] : []),
    ...(name === 'FlashWin7' ? ['/reference:System.Management.dll', '/reference:System.Web.Extensions.dll'] : []),
    ...(name === 'FlashScreen' ? ['/unsafe'] : []),
    `/out:${join(outputDir, name + '.exe')}`, join(nativeDir, name + '.cs'),
    ...(name === 'FlashInput' ? ['/reference:System.Drawing.dll', join(nativeDir, 'FlashCursor.cs')] : []),
    ...(name === 'FlashScreen' ? [join(nativeDir, 'FlashDxgi.cs')] : []),
    ...(name === 'FlashClipboard' ? ['/reference:Microsoft.CSharp.dll', ...[
      'FlashVirtualClipboard.cs', 'FlashCopyProgress.cs', 'FlashShellPaste.cs',
    ].map(file => join(nativeDir, file))] : []),
    ...(name === 'FlashDisplay' ? [join(nativeDir, 'FlashDisplayDriver.cs')] : []),
  ], { stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
