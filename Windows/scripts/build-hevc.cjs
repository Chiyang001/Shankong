'use strict';

const { mkdirSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');

function buildHevc(arch) {
  const target = { x64: 'x86_64', arm64: 'aarch64' }[arch];
  if (!target) throw new Error('HEVC 编码器需要 x64 或 ARM64。');
  const native = join(__dirname, '..', 'native');
  const dir = join(native, 'bin', arch);
  mkdirSync(dir, { recursive: true });
  const exe = join(dir, 'FlashHevc.exe');
  const compiler = process.env.LLVM_MINGW_BIN ? join(process.env.LLVM_MINGW_BIN, target + '-w64-mingw32-clang++.exe') :
    arch === process.arch ? 'g++' : target + '-w64-mingw32-clang++';
  const result = spawnSync(compiler, ['-std=c++17', '-O2', '-static', '-s', 'FlashHevc.cpp',
    '-o', join('bin', arch, 'FlashHevc.exe'), '-lmfreadwrite', '-lmfplat', '-lmf', '-lmfuuid', '-luuid', '-lole32'], { cwd: native, stdio: 'inherit', windowsHide: true });
  if (result.error || result.status !== 0) throw new Error('编译 HEVC 编码器失败。请安装 MinGW-w64 或设置 LLVM_MINGW_BIN。');
  const pe = readFileSync(exe);
  if (pe.readUInt16LE(pe.readUInt32LE(0x3c) + 4) !== (arch === 'x64' ? 0x8664 : 0xaa64)) throw new Error('HEVC 编码器架构不匹配。');
  return exe;
}

module.exports = { buildHevc };
if (require.main === module) buildHevc(process.argv[2] || process.arch);
