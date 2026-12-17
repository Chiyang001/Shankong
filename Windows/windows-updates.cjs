'use strict';

const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { copyFile, mkdir, mkdtemp, readdir, rename, rm, rmdir } = require('node:fs/promises');
const { join } = require('node:path');
const { pipeline } = require('node:stream/promises');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { downloadRanges, rangeReader, safeRedirect, header } = require('./windows-update-ranges.cjs');

const repository = 'Chiyang001/Shankong';
const api = 'https://api.github.com/repos/' + repository + '/releases?per_page=20';
const releasesUrl = 'https://github.com/' + repository + '/releases/';
const sources = [
  ['镜像一', 'https://gh-proxy.com/'],
  ['镜像二', 'https://gh-proxy.org/'],
  ['GitHub', ''],
];

function parseVersion(text) {
  const parts = /^v?(\d{1,8})\.(\d{1,8})\.(\d{1,8})(?:-([a-z0-9.-]{1,48}))?$/i.exec(text);
  if (!parts) return null;
  return { version: text.replace(/^v/i, ''), numbers: [...parts.slice(1, 4).map(Number), parts[4] ? 0 : 1] };
}

function newer(left, right) {
  for (let i = 0; i < left.numbers.length; i++) {
    if (left.numbers[i] !== right.numbers[i]) return left.numbers[i] > right.numbers[i];
  }
  return false;
}

// A release can be Android-only. Never select a portable archive or another Windows channel.
function findUpdate(releases, current, arch, win7) {
  const installed = parseVersion(current);
  if (!installed || !Array.isArray(releases)) throw new Error('Invalid release information');
  const suffix = (win7 ? 'Win7-' : '') + (arch === 'ia32' ? 'x86' : arch);
  let latest;
  for (const release of releases) {
    const tag = parseVersion(release.tag_name);
    if (!tag || release.draft || release.prerelease || !Array.isArray(release.assets) ||
        !newer(tag, latest?.tag || installed)) continue;
    const files = release.assets.filter(file => file.state === 'uploaded');
    if (!files.some(file => /-Windows-.*\.(exe|zip)$|^闪控-.*-安装程序\.exe$/i.test(file.name))) continue;
    const installer = files.find(file => file.name === 'Shankong-' + tag.version + '-Windows-' + suffix + '-Setup.exe' ||
      file.name === '闪控-' + tag.version + '-' + suffix + '-安装程序.exe');
    latest = { tag, asset: installer };
    if (!installer) continue;
    const hash = /^sha256:([a-f0-9]{64})$/i.exec(installer.digest)?.[1];
    if (!hash || !Number.isSafeInteger(installer.size) || installer.size <= 0 || installer.size > 512 * 1024 * 1024) continue;
    latest.installer = {
      size: installer.size, hash: hash.toLowerCase(),
      url: 'https://github.com/' + repository + '/releases/download/' + release.tag_name + '/' + encodeURIComponent(installer.name),
    };
  }
  return latest;
}

// Use the application's proxy settings, without cookies or credentials, including on Electron 22.
function request(url, signal, range) {
  const { net } = require('electron');
  let finalUrl = url;
  return new Promise((resolve, reject) => {
    const req = net.request({ url, redirect: url === api ? 'error' : 'manual', credentials: 'omit' });
    req.setHeader('User-Agent', 'Shankong-Windows');
    req.setHeader('Cache-Control', 'no-cache');
    if (range) req.setHeader('Range', range);
    let response;
    let redirects = 0;
    let failed = false;
    function fail(error) {
      if (failed) return;
      failed = true;
      clearTimeout(timer);
      reject(error);
      response?.destroy(error);
      req.abort();
    }
    const cancel = () => fail(new Error('Cancelled'));
    const timer = setTimeout(() => fail(new Error('Timeout')), url === api ? 15000 : 30000);
    req.on('redirect', (_code, _method, target) => {
      if (++redirects > 5) return fail(new Error('Too many redirects'));
      try { finalUrl = safeRedirect(url, target); } catch (error) { return fail(error); }
      req.followRedirect();
    });
    req.on('error', fail);
    req.on('close', () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    });
    req.on('response', message => {
      if (message.statusCode !== (range ? 206 : 200)) {
        return fail(Object.assign(new Error('HTTP ' + message.statusCode), { status: message.statusCode }));
      }
      response = message;
      message.finalUrl = finalUrl;
      message.on('error', fail);
      message.on('aborted', () => fail(new Error('Interrupted')));
      message.on('data', () => timer.refresh());
      message.pause();
      resolve(message);
    });
    if (signal?.aborted) return cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    req.end();
  });
}

async function readText(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new Error('Oversized response');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// The public API can be exhausted by other people on a shared IP. Only use
// GitHub's own latest-release redirect, asset hashes and byte count as a fallback.
function pageAssets(html, tag) {
  const prefix = '/' + repository + '/releases/download/' + tag + '/';
  const assets = [];
  for (const [, row] of html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) {
    const href = /<a\s+href="([^"]+)"/i.exec(row)?.[1];
    if (!href?.startsWith(prefix)) continue;
    const name = decodeURIComponent(href.slice(prefix.length));
    const digest = /\bsha256:[a-f\d]{64}\b/i.exec(row)?.[0];
    assets.push({ name, digest, state: 'uploaded' });
  }
  return assets;
}

async function checkLatestPage(current, arch, win7) {
  const page = await request(releasesUrl + 'latest');
  page.resume();
  const prefix = releasesUrl + 'tag/';
  const tag = page.finalUrl.slice(prefix.length);
  if (!page.finalUrl.startsWith(prefix) || !parseVersion(tag)) throw new Error('Missing release tag');
  if (!newer(parseVersion(tag), parseVersion(current))) return;
  const response = await request(releasesUrl + 'expanded_assets/' + tag);
  if (response.finalUrl !== releasesUrl + 'expanded_assets/' + tag) throw new Error('Invalid release page');
  const assets = pageAssets(await readText(response), tag);
  const release = { tag_name: tag, assets };
  const latest = findUpdate([release], current, arch, win7);
  if (!latest) throw new Error('No Windows release on latest page');
  const asset = latest.asset;
  if (!asset?.digest) return latest;
  const part = await request(releasesUrl + 'download/' + tag + '/' + encodeURIComponent(asset.name), null, 'bytes=0-0');
  part.resume();
  asset.size = Number(/^bytes 0-0\/(\d+)$/.exec(header(part, 'content-range'))?.[1]);
  return findUpdate([release], current, arch, win7);
}

async function check(current, arch, win7) {
  try {
    const response = await request(api);
    return findUpdate(JSON.parse(await readText(response)), current, arch, win7);
  } catch (error) {
    if (error.status === 403 || error.status === 429) return checkLatestPage(current, arch, win7);
    throw error;
  }
}

async function download(installer, folder, progress, signal, fetchStream = request) {
  const part = join(folder, 'Setup.part');
  if (installer.size >= 8 * 1024 * 1024 && fetchStream === request) {
    try {
      await downloadRanges(installer, part, sources, progress, signal, rangeReader(request));
      await rename(part, join(folder, 'Setup.exe'));
      return;
    } catch (error) {
      await rm(part, { force: true });
      if (signal.aborted || ['ENOSPC', 'EPERM', 'EACCES'].includes(error.code)) throw error;
    }
  }
  for (const [source, prefix] of sources) {
    if (signal.aborted) break;
    try {
      progress(source, 0);
      const input = await fetchStream(prefix + installer.url, signal);
      const digest = createHash('sha256');
      let bytes = 0;
      let percent = 0;
      await pipeline(input, async function* (chunks) {
        for await (const chunk of chunks) {
          bytes += chunk.length;
          if (bytes > installer.size) throw new Error('Oversized installer');
          digest.update(chunk);
          const next = Math.floor(100 * bytes / installer.size);
          if (next !== percent) progress(source, percent = next, bytes);
          yield chunk;
        }
      }, createWriteStream(part, { flags: 'wx' }), { signal });
      if (bytes !== installer.size || digest.digest('hex') !== installer.hash) throw new Error('Invalid installer');
      await rename(part, join(folder, 'Setup.exe'));
      return;
    } catch (error) {
      await rm(part, { force: true });
      if (signal.aborted || ['ENOSPC', 'EPERM', 'EACCES'].includes(error.code)) throw error;
    }
  }
  throw new Error('No verified installer');
}

function registerUpdates({ app, ipcMain, ownsEvent, win7, canInstall, helper }) {
  const root = join(app.getPath('userData'), 'updates');
  let pending;
  let checking;
  let active;
  async function clean() {
    await mkdir(root, { recursive: true });
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory() && /^setup-[a-z0-9]{6}$/i.test(entry.name)) {
        const path = join(root, entry.name);
        for (const file of ['FlashUpdate.exe', 'Setup.exe', 'Setup.part']) {
          await rm(join(path, file), { force: true }).catch(() => {});
        }
        await rmdir(path).catch(() => {});
      }
    }
  }
  const cleaned = clean().catch(() => {});
  ipcMain.handle('updates:check', async event => {
    if (!ownsEvent(event) || active) return;
    checking ??= check(app.getVersion(), process.arch, win7).finally(() => { checking = undefined; });
    try {
      pending = await checking;
      return { current: app.getVersion(), version: pending?.tag.version, size: pending?.installer?.size,
        inPlace: app.isPackaged };
    } catch {
      pending = undefined;
      return { error: true };
    }
  });
  ipcMain.on('updates:cancel', event => {
    if (ownsEvent(event)) active?.abort();
  });
  ipcMain.handle('updates:install', async (event, version) => {
    if (!ownsEvent(event) || active || checking || !pending?.installer || version !== pending.tag.version ||
        !event.sender.getOwnerBrowserWindow()?.isFocused() || !canInstall()) return 'busy';
    const installer = pending.installer;
    active = new AbortController();
    const { signal } = active;
    let folder;
    let handedOff = false;
    try {
      await cleaned;
      folder = await mkdtemp(join(root, 'setup-'));
      await download(installer, folder, (source, percent, bytes = 0) => {
        if (!event.sender.isDestroyed()) event.sender.send('updates:progress', source, percent, bytes);
      }, signal);
      const launcher = join(folder, 'FlashUpdate.exe');
      await copyFile(helper, launcher);
      if (signal.aborted) return 'cancelled';
      if (!ownsEvent(event) || !canInstall()) return 'busy';
      // Run outside the application directory so the installer can replace every file.
      const args = [installer.hash];
      if (app.isPackaged) args.push(String(process.pid), process.execPath);
      const child = spawn(launcher, args, { cwd: folder, detached: true, stdio: 'ignore', windowsHide: true });
      await once(child, 'spawn');
      child.unref();
      handedOff = true;
      if (app.isPackaged) app.quit();
      return 'started';
    } catch {
      return signal.aborted ? 'cancelled' : 'error';
    } finally {
      if (folder && !handedOff) await rm(folder, { recursive: true, force: true }).catch(() => {});
      active = undefined;
    }
  });
}

module.exports = { findUpdate, check, download, registerUpdates, pageAssets };
