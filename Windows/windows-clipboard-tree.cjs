
'use strict';

const { lstat, opendir, realpath } = require('node:fs/promises');
const { basename, join, normalize } = require('node:path');

const MAX_ROOTS = 16;
const MAX_ENTRIES = 10000;
const MAX_DEPTH = 64;
const MAX_MANIFEST = 4 * 1024 * 1024;
const MAX_FILE_BYTES = 1024 ** 3;

const validPart = part => typeof part === 'string' && part.length > 0 && part.length <= 255 &&
  !/[<>:"/\\|?*\u0000-\u001f\u007f]|[. ]$/.test(part) &&
  !/^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?: *\.|$)/i.test(part);

function samePath(a, b) { return a.toUpperCase() === b.toUpperCase(); }

async function buildTree(paths, requireActive) {
  if (!paths.length || paths.length > MAX_ROOTS) throw new Error('单次最多复制 16 个文件或文件夹。');
  const entries = [];
  const files = [];
  let size = 0;
  let manifest = [];
  async function visit(path, root, parts, parent) {
    requireActive();
    if (entries.length >= MAX_ENTRIES || parts.length > MAX_DEPTH || parts.join('\\').length > 1024) {
      throw new Error('目录过大或层级过深，单次最多传输 10000 个项目。');
    }
    if (!validPart(parts.at(-1))) throw new Error('复制内容包含 Windows 不支持的名称。');
    const info = await lstat(path);
    if (!info.isFile() && !info.isDirectory()) throw new Error('无法复制链接、快捷挂载点或特殊文件。');
    const actual = await realpath(path);
    if (parent && !samePath(join(parent, parts.at(-1)), actual)) throw new Error('无法复制经过链接的文件。');
    const item = { root, parts, size: info.isDirectory() ? null : info.size };
    const wire = [root, parts, item.size];
    entries.push(item);
    manifest.push(wire);
    if (info.isFile()) {
      size += info.size;
      if (size > MAX_FILE_BYTES) throw new Error('单次剪贴板文件传输最多 1 GB。');
      files.push({ ...item, path, actual, ino: info.ino, dev: info.dev, mtime: info.mtimeMs });
      return;
    }
    const directory = await opendir(actual);
    for await (const child of directory) {
      await visit(join(actual, child.name), root, [...parts, child.name], actual);
    }
  }
  for (const [index, original] of paths.entries()) {
    if (typeof original !== 'string' || !/^[a-z]:\\[^:]+$/i.test(original)) throw new Error('仅支持本机 Windows 文件和文件夹。');
    const path = normalize(original).replace(/\\+$/, '');
    await visit(path, index, [basename(path)], undefined);
  }
  manifest = Buffer.from(JSON.stringify(manifest), 'utf8');
  if (manifest.length > MAX_MANIFEST) throw new Error('目录清单过大，请分批复制。');
  return { entries, files, size, manifest };
}

function decodeTree(bytes, fileBytes) {
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!Array.isArray(data) || !data.length || data.length > MAX_ENTRIES ||
      !Number.isInteger(fileBytes) || fileBytes < 0 || fileBytes > MAX_FILE_BYTES) throw new Error('目录清单无效。');
  const seen = new Map();
  const roots = [];
  let total = 0;
  const entries = [];
  for (const item of data) {
    if (!Array.isArray(item) || item.length !== 3) throw new Error('目录清单无效。');
    const [root, parts, size] = item;
    if (!Number.isInteger(root) || root < 0 || root >= MAX_ROOTS || !Array.isArray(parts) || !parts.length ||
        parts.length > MAX_DEPTH || !parts.every(validPart) || parts.join('\\').length > 1024 ||
        (size !== null && (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES))) throw new Error('目录清单无效。');
    const path = root + '\\' + parts.join('\\');
    const folded = path.toUpperCase();
    if (seen.has(folded)) throw new Error('目录清单包含重复的文件名。');
    if (parts.length === 1) {
      if (root !== roots.length) throw new Error('目录清单根项目无效。');
      roots.push({ root, parts });
    } else {
      const parentKey = root + '\\' + parts.slice(0, -1).join('\\');
      const parent = seen.get(parentKey.toUpperCase());
      if (!parent || parent.path !== parentKey || parent.size !== null) throw new Error('目录清单路径无效。');
    }
    seen.set(folded, { path, size });
    entries.push({ root, parts, size });
    total += size ?? 0;
    if (total > fileBytes) throw new Error('目录清单大小无效。');
  }
  if (total !== fileBytes) throw new Error('目录清单大小无效。');
  return { roots, entries };
}

module.exports = { buildTree, decodeTree, samePath, MAX_ROOTS, MAX_MANIFEST, MAX_FILE_BYTES };
