'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { version } = require('../package.json');

const root = join(__dirname, '..');
const driverHash = '629b51e9944762bae73948171c65d09a79595cf4c771a82ebc003fbba5b24f51';

async function embedSignalingConfig({ buildPath }) {
  const url = process.env.SHANKONG_SIGNAL_URL?.trim();
  if (!url) return;
  const parsed = new URL(url);
  if (parsed.protocol !== 'wss:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('SHANKONG_SIGNAL_URL 必须是完整的 WSS 地址，且不带凭据、参数或片段。');
  }
  const directHost = process.env.SHANKONG_SIGNAL_CONNECT_HOST?.trim() || '';
  writeFileSync(join(buildPath, 'signaling-endpoint.json'), JSON.stringify({ url: parsed.href, directHost }));
}

function buildInstaller(directory) {
  const compiler = process.env.MAKENSIS || [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
    .filter(Boolean)
    .map(base => join(base, 'NSIS', 'makensis.exe'))
    .find(existsSync) || 'makensis.exe';
  const output = join(dirname(directory), `闪控-${version}-x64-安装程序.exe`);
  const numericVersion = `${version.split(/[-+]/, 1)[0]}.0`;
  try {
    execFileSync(compiler, ['/INPUTCHARSET', 'UTF8', '/V2', `/DSOURCE=${directory}`, `/DOUTPUT=${output}`,
      `/DAPP_VERSION=${version}`, `/DNUMERIC_VERSION=${numericVersion}`,
      'installer.nsi'], { cwd: __dirname, stdio: 'inherit' });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('找不到 NSIS 3.11 或更新版本。请安装 NSIS，或用 MAKENSIS 指定 makensis.exe 的路径。');
    throw error;
  }
  console.log(output);
}

async function main() {
  const [architecture, ...args] = process.argv.slice(2);
  if (!['x64', 'arm64'].includes(architecture)) throw new Error('请选择 x64 或 arm64。');
  const installer = args[0] === '--installer';
  if (installer) args.shift();
  if (installer && architecture !== 'x64') throw new Error('虚拟显示驱动仅适用于 x64 安装包。');
  if (args.length > 1) throw new Error('只可指定一个构建输出目录。');

  const { packager } = await import('@electron/packager');
  const resources = ['FlashInput.exe', 'FlashClipboard.exe', 'FlashTerminal.exe', 'FlashTerminalViewer.exe', 'FlashDirectSocket.exe',
    'FlashDisplay.exe', 'FlashScreen.exe', 'FlashAudio.exe', 'FlashIdentity.exe'].map(name => join(root, 'native', 'bin', name));
  const { buildHevc, buildGpuCapture } = require('./build-hevc.cjs');
  resources.push(join(root, '..', 'LICENSE'), buildHevc(architecture), buildGpuCapture(architecture));
  if (installer) resources.push(join(root, 'native', 'bin', 'FlashLogin.exe'));
  let driverDirectory;
  try {
    if (architecture === 'x64') {
      const archive = join(root, 'drivers', 'usbmmidd_v2.zip');
      if (createHash('sha256').update(readFileSync(archive)).digest('hex') !== driverHash) {
        throw new Error('Amyuni 虚拟显示驱动原包的 SHA-256 校验失败。');
      }
      driverDirectory = mkdtempSync(join(resolve(tmpdir()), 'flashremote-driver-'));
      execFileSync('tar.exe', ['-xf', archive, '-C', driverDirectory], { stdio: 'inherit' });
      resources.push(join(driverDirectory, 'usbmmidd_v2'));
    }

    const output = await packager({
      dir: root,
      name: 'FlashRemote',
      productName: '闪控',
      executableName: 'FlashRemote',
      platform: 'win32',
      arch: architecture,
      out: args[0] ? resolve(args[0]) : join(root, 'dist'),
      asar: true,
      afterCopy: [embedSignalingConfig],
      overwrite: true,
      icon: join(root, 'Logo', 'FlashRemote.ico'),
      ignore: [/^\/(?:dist|drivers|native|scripts|Logo)(?:\/|$)/, /^\/README\.md$/, /^\/package-lock\.json$/],
      extraResource: resources,
      win32metadata: {
        FileDescription: '闪控远程控制', ProductName: '闪控', OriginalFilename: 'FlashRemote.exe',
        'requested-execution-level': 'asInvoker',
      },
    });
    for (const directory of output) {
      console.log(join(directory, 'FlashRemote.exe'));
      if (installer) buildInstaller(resolve(directory));
    }
  } finally {
    if (driverDirectory) rmSync(driverDirectory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
