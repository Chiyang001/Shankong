'use strict';

const { mkdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

function buildVideoHelper(name, arch, libraries) {
  const target = { x64: 'x86_64', arm64: 'aarch64' }[arch];
  if (!target) throw new Error(`${name} 需要 x64 或 ARM64。`);
  const native = join(__dirname, '..', 'native');
  const dir = join(native, 'bin', arch);
  mkdirSync(dir, { recursive: true });
  const exe = join(dir, `${name}.exe`);
  const compiler = process.env.LLVM_MINGW_BIN ? join(process.env.LLVM_MINGW_BIN, target + '-w64-mingw32-clang++.exe') :
    arch === process.arch ? 'g++' : target + '-w64-mingw32-clang++';
  const result = spawnSync(compiler, ['-std=c++17', '-O2', '-static', '-s', `${name}.cpp`,
    '-o', join('bin', arch, `${name}.exe`), ...libraries.map(library => `-l${library}`)],
  { cwd: native, stdio: 'inherit', windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`编译 ${name} 失败。请安装 MinGW-w64 或设置 LLVM_MINGW_BIN。`);
  const pe = readFileSync(exe);
  if (pe.readUInt16LE(pe.readUInt32LE(0x3c) + 4) !== (arch === 'x64' ? 0x8664 : 0xaa64)) throw new Error(`${name} 架构不匹配。`);
  return exe;
}

function buildHevc(arch) {
  return buildVideoHelper('FlashHevc', arch, ['mfreadwrite', 'mfplat', 'mf', 'mfuuid', 'uuid', 'ole32']);
}

function buildGpuCapture(arch) {
  return buildVideoHelper('FlashScreenGpu', arch, ['d3d11', 'dxgi', 'd3dcompiler', 'uuid', 'user32', 'runtimeobject']);
}

module.exports = { buildHevc, buildGpuCapture };
if (require.main === module) {
  const arch = process.argv[2] || process.arch;
  buildHevc(arch);
  buildGpuCapture(arch);
}
