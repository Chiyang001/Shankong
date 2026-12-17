'use strict';

const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { version } = require('../package.json');
const { nativeHelpers } = require('./native-helpers.cjs');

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

function buildInstaller(directory, win7, arch) {
  const compiler = process.env.MAKENSIS || [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
    .filter(Boolean)
    .map(base => join(base, 'NSIS', 'makensis.exe'))
    .find(existsSync) || 'makensis.exe';
  const suffix = win7 ? 'Win7-' + (arch === 'ia32' ? 'x86' : 'x64') : 'x64';
  const output = join(dirname(directory), `闪控-${version}-${suffix}-安装程序.exe`);
  const numericVersion = `${version.split(/[-+]/, 1)[0]}.0`;
  try {
    execFileSync(compiler, ['/INPUTCHARSET', 'UTF8', '/V2', `/DSOURCE=${directory}`, `/DOUTPUT=${output}`,
      `/DAPP_VERSION=${version}`, `/DNUMERIC_VERSION=${numericVersion}`,
      ...(win7 ? ['/DWIN7', '/DARCH=' + arch] : []),
      'installer.nsi'], { cwd: __dirname, stdio: 'inherit' });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('找不到 NSIS 3.11 或更新版本。请安装 NSIS，或用 MAKENSIS 指定 makensis.exe 的路径。');
    throw error;
  }
  console.log(output);
}

async function main() {
  const [architecture, ...args] = process.argv.slice(2);
  const win7 = args[0] === '--win7';
  if (win7) args.shift();
  if (!(win7 ? ['x64', 'ia32'] : ['x64', 'arm64']).includes(architecture)) throw new Error('不支持该目标架构。');
  const installer = args[0] === '--installer';
  if (installer) args.shift();
  if (!win7 && installer && architecture !== 'x64') throw new Error('虚拟显示驱动仅适用于 x64 安装包。');
  if (args.length > 1) throw new Error('只可指定一个构建输出目录。');

  const { packager } = await import('@electron/packager');
  const legacy = win7 ? require('./win7-package.cjs') : null;
  const helpers = nativeHelpers(win7, installer);
  const resources = helpers.map(name => join(root, 'native', 'bin', win7 ? 'win7' : '', name + '.exe'));
  resources.push(join(root, '..', 'LICENSE'));
  if (!win7) {
    const { buildHevc, buildGpuCapture } = require('./build-hevc.cjs');
    resources.push(buildHevc(architecture), buildGpuCapture(architecture));
  }
  let driverDirectory;
  try {
    if (!win7 && architecture === 'x64') {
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
      ...(win7 ? legacy.runtime(architecture) : {}),
      out: args[0] ? resolve(args[0]) : join(root, 'dist', win7 ? 'win7' : ''),
      asar: true,
      afterCopy: win7 ? [embedSignalingConfig, legacy.prepareWin7] : [embedSignalingConfig],
      overwrite: true,
      icon: join(root, 'Logo', 'FlashRemote.ico'),
      ignore: [/^\/(?:dist|drivers|native|scripts|Logo)(?:\/|$)/, /^\/README\.md$/, /^\/package-lock\.json$/],
      extraResource: resources,
      win32metadata: {
        FileDescription: win7 ? '闪控远程控制 Windows 7 兼容版' : '闪控远程控制',
        ProductName: win7 ? '闪控 Win7' : '闪控', OriginalFilename: 'FlashRemote.exe',
        'requested-execution-level': 'asInvoker',
      },
    });
    for (const directory of output) {
      console.log(join(directory, 'FlashRemote.exe'));
      if (installer) buildInstaller(resolve(directory), win7, architecture);
    }
  } finally {
    if (driverDirectory) rmSync(driverDirectory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
