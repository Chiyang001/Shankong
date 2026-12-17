'use strict';

const { app, BrowserWindow, clipboard, globalShortcut, dialog, ipcMain, Menu,
  nativeImage, nativeTheme, powerMonitor, powerSaveBlocker, protocol, safeStorage, screen, session, sharedTexture, shell, Tray } = require('electron');
const crashLog = require('./windows-crash-log.cjs').createCrashLog(app);
process.on('uncaughtExceptionMonitor', error => crashLog.record('Electron main process', error));
const { execFile, spawn } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const { createSocket } = require('node:dgram');
const { existsSync, readFileSync } = require('node:fs');
const { readFile, writeFile, rename, stat, unlink } = require('node:fs/promises');
const { hostname } = require('node:os');
const { basename, join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createHostDetails } = require('./windows-host-details.cjs');
const { win7, registerClient } = require('./windows-win7.cjs');
const { registerUpdates } = require('./windows-updates.cjs');
const { createRemoteTools } = require('./windows-remote-tools.cjs');
const { createScreenAnnotation } = require('./windows-screen-annotation.cjs');
const { configureSignalingRoute, stunFallbackUrls } = require('./windows-signaling-route.cjs');

const appUrl = 'flash://app/index.html';
const previewAppId = 'Shankong.FlashRemote.Preview';
if (!app.isPackaged) app.setAppUserModelId(previewAppId);
const { lanPaths } = require('./windows-lan-route.cjs');
const { remoteDesktopOffer, resolveRemoteDesktop, openRemoteDesktop } = require('./windows-remote-desktop.cjs');
// ICE addresses are exchanged inside the authenticated, encrypted session.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
// Keep the receiver hint and advertise the tighter video deadline to remote receivers.
app.commandLine.appendSwitch('force-fieldtrials',
  'WebRTC-ForcePlayoutDelay/min_ms:0,max_ms:120/WebRTC-ForceSendPlayoutDelay/min_ms:0,max_ms:60/');
// Screen sharing and device presence run in this renderer even with the host minimized.
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
const clientRoot = join(__dirname, 'client');
const logo = join(clientRoot, 'logo.png');
const hostDetails = createHostDetails();
const windowBackground = () => nativeTheme.shouldUseDarkColors ? '#161616' : '#f7f7f7';
// Keep the native caption buttons aligned with the renderer's header surface.
function titleBarOverlay() {
  const dark = nativeTheme.shouldUseDarkColors;
  return { height: 52, color: dark ? '#1e2736' : '#ffffff', symbolColor: dark ? '#eef5ff' : '#253959' };
}

function syncWindowAppearance() {
  if (!window || window.isDestroyed()) return;
  window.setBackgroundColor(windowBackground());
  window.setTitleBarOverlay(titleBarOverlay());
}

const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; " +
  "media-src 'self' blob:; connect-src wss: ws:; object-src 'none'; base-uri 'none'; form-action 'none'; " +
  "frame-src 'none'; frame-ancestors 'none'";
const appPermissions = new Set(['fullscreen', 'local-network', 'local-network-access', 'loopback-network']);

let window;
let generation = 0;
const curtains = new Map();
const privacyBackgroundMaxBytes = 32 * 1024 * 1024;
const privacyBackgroundPath = () => join(app.getPath('userData'), 'privacy-background.jpg');
let privacyBackground;
let changingPrivacyBackground = false;
let virtualId;
let changingScreens = false;
let settleDisplaysUntil = 0;
let displayOperation;
let displayCleanup;
let topologyGuard;
async function restoreTopology() {
  const guard = topologyGuard;
  if (!guard) return;
  guard.restoring ??= (async () => {
    const isolated = virtualId;
    if (guard.child.stdin.writable) guard.child.stdin.end();
    await guard.finished;
    for (let i = 0; i < 30 && !orderedDisplays().some(display => display.id !== isolated); i++)
      await new Promise(resolve => setTimeout(resolve, 100));
    if (topologyGuard === guard) topologyGuard = undefined;
  })();
  await guard.restoring;
}
function displayGuard(args) {
  const helper = app.isPackaged ? join(process.resourcesPath, 'FlashDisplay.exe') : join(__dirname, 'native', 'bin', 'FlashDisplay.exe');
  const startsVirtualMonitor = args[0] === '--monitor';
  const child = spawn(helper, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  const finished = new Promise(resolve => child.once('close', resolve));
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      const error = new Error(startsVirtualMonitor ? '虚拟屏启动超时，请在被控电脑上确认管理员权限请求' : '显示模式切换超时');
      if (startsVirtualMonitor) error.code = 'DISPLAY_ELEVATION';
      reject(error);
    }, startsVirtualMonitor ? 45000 : 8000);
    child.once('error', reject);
    let output = '';
    child.stdout.on('data', chunk => {
      output = (output + String(chunk)).slice(-256);
      if (output.includes('READY')) { clearTimeout(timeout); resolve(); }
    });
    finished.then(code => {
      clearTimeout(timeout);
      const error = new Error(code === 1223 ? '已取消被控电脑上的管理员权限请求' : '显示驱动未响应');
      if (code === 4) error.code = 'ENOENT';
      if (code === 1223) error.code = 'DISPLAY_ELEVATION';
      reject(error);
    });
  });
  return { child, finished, ready };
}
async function enterSuper(valid, kind) {
  if (topologyGuard) return;
  const guard = topologyGuard = displayGuard(kind === 'monitors-off' ? ['--isolate'] : []);
  guard.kind = kind;
  try {
    await guard.ready;
    for (let i = 0; i < 30 && orderedDisplays().length !== 1 && valid(); i++) await new Promise(resolve => setTimeout(resolve, 100));
    if (!valid() || orderedDisplays().length !== 1 || orderedDisplays()[0].id !== virtualId) throw new Error('未切换到虚拟屏');
    setCapturedDisplay(virtualId);
  } catch (error) { if (topologyGuard === guard) await restoreTopology(); throw error; }
}
let monitorGuard;
async function virtualMonitor(enable) {
  if (!enable) {
    const guard = monitorGuard;
    if (!guard) return;
    if (guard.child.stdin.writable) guard.child.stdin.end();
    await guard.finished;
    if (monitorGuard === guard) monitorGuard = undefined;
    return;
  }
  if (monitorGuard) throw new Error('虚拟屏正在切换');
  monitorGuard = displayGuard(['--monitor']);
  try { await monitorGuard.ready; }
  catch (error) { await virtualMonitor(false); throw error; }
}
function clearCurtains(keepExitShortcut = false) {
  for (const curtain of curtains.values()) if (!curtain.isDestroyed()) curtain.destroy();
  curtains.clear();
  if (app.isReady() && !keepExitShortcut) globalShortcut.unregister('Control+Alt+Shift+F12');
}
async function coverDisplays() {
  screenAnnotation.clear();
  clearCurtains();
  if (!globalShortcut.register('Control+Alt+Shift+F12', stopLocally)) throw new Error('本机退出快捷键已被占用');
  const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #101010; color: #ddd;
        font: 17px system-ui; text-align: center; }
      p { margin: 0 0 12px; }
      small { color: #bbb; }
      img { position: fixed; inset: 0; width: 100%; height: 100%; object-fit: cover; }
      main { position: relative; }
      .custom main { position: fixed; inset: auto 16px 28px; justify-self: center; padding: 10px 18px;
        border-radius: 8px; background: #101010e0; }
      .custom p { margin-bottom: 4px; }
    </style>
    <body><img hidden alt="" id="background"><main><p>闪控 · 隐私屏保</p>
    <small>本机按 Ctrl + Alt + Shift + F12 结束共享</small></main></body></html>`;
  // Keep the generated image out of the navigation URL so it can exceed Chromium's URL length limit.
  const imageScript = privacyBackground && `(async () => {
    const image = document.getElementById('background');
    image.src = ${JSON.stringify('data:image/jpeg;base64,' + privacyBackground.toString('base64'))};
    await image.decode();
    image.hidden = false;
    document.body.classList.add('custom');
  })()`;
  try {
    for (const display of orderedDisplays().filter(d => d.id !== virtualId)) {
      const curtain = new BrowserWindow({ ...display.bounds, show: false, frame: false, focusable: false,
        skipTaskbar: true, backgroundColor: '#101010', webPreferences: { sandbox: true, contextIsolation: true } });
      curtains.set(display.id, curtain);
      curtain.setIgnoreMouseEvents(true);
      curtain.setContentProtection(true);
      curtain.setAlwaysOnTop(true, 'screen-saver');
      curtain.setBounds(display.bounds);
      await curtain.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
      if (curtain.isDestroyed()) throw new Error('共享已结束');
      curtain.showInactive();
      if (imageScript) void curtain.webContents.executeJavaScript(imageScript).catch(() => {});
    }
  } catch (error) { clearCurtains(); throw error; }
}
async function createVirtualDisplay(valid) {
  if (process.arch === 'arm64') throw Object.assign(new Error('被控电脑为 ARM64，暂不支持虚拟屏和超级屏'), { code: 'DISPLAY_ARCH' });
  if (orderedDisplays().some(d => d.id === virtualId)) return virtualId;
  const before = new Set(orderedDisplays().map(d => d.id));
  changingScreens = true;
  let added = false;
  try {
    await virtualMonitor(true);
    added = true;
    for (let i = 0; i < 40 && valid(); i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      const addedDisplays = orderedDisplays().filter(d => !before.has(d.id));
      if (addedDisplays.length === 1 && valid()) { virtualId = addedDisplays[0].id; return virtualId; }
    }
    throw new Error('Windows 未启用扩展显示，请检查显示设置');
  } finally {
    if (added && virtualId === undefined) await virtualMonitor(false).catch(() => {});
  }
}
const { createScreenReader } = require('./windows-screen-reader.cjs');
const { createHevcEncoder } = require('./windows-hevc.cjs');
const { createGpuCapture } = require('./windows-gpu-capture.cjs');
// Prefer Desktop Duplication (FlashScreen, with GDI fallback). WGC adds a
// system capture border, so only enable that backend on explicit opt-in.
const gpuCapture = app.commandLine.hasSwitch('use-wgc-capture') &&
  typeof sharedTexture?.importSharedTexture === 'function' &&
  typeof sharedTexture?.sendSharedTexture === 'function' ? createGpuCapture(sharedTexture, join(
    app.isPackaged ? process.resourcesPath : join(__dirname, 'native', 'bin', process.arch), 'FlashScreenGpu.exe')) : undefined;
let hevcEncoder;
function stopHevcEncoder() {
  hevcEncoder?.worker.close();
  hevcEncoder = undefined;
}
const screenReaders = new Map();
const screenAnnotation = createScreenAnnotation();
let capturedSource;
let captureGrant;
let audioProcess;
let approved = false;
let accountCapture = false;
let lockEligible = false;
let connectingCapture = false;
let hostViewOnly = true;
let hostWindowPreviousState;
let keepHostWindowHidden = false;
let displayId;
let displayChange;
let pointerBounds;
let inputProcess;
let inputActive = false;
let desktopRequestId = 0;
let desktopActionPending = false;
const desktopRequests = new Map();
let tray;
let remoteNotice;
let quitting = false;
let viewerScope;
let terminalWindows;
let viewerClipboard = false;
let closePromptPending = false;
let confirmedWindowClose = false;
let clipboardTransfers;
let sleepBlocker;
let closeSignalingRoute;
const preferences = { launchAtLogin: false, keepAwake: true, closeAction: 'exit', allowPower: false,
  lockAfterRemote: false, privacyOnConnect: false, showSessionPopup: true, networkProxy: '', downloadDirectory: '' };
const loginArgument = '--shankong-start-at-login';
const startedAtLogin = process.argv.includes(loginArgument);
let startInTray = startedAtLogin;
const loginLauncher = join(process.resourcesPath, 'FlashLogin.exe');
const loginLauncherOptions = app.isPackaged && existsSync(loginLauncher) ? { path: loginLauncher } : {};
const loginItemOptions = { ...loginLauncherOptions, args: [loginArgument], ...(win7 ? { name: 'FlashRemoteWin7' } : {}) };
const signalingConfigPath = join(__dirname, 'signaling-endpoint.json');
const signalingConfig = app.isPackaged && existsSync(signalingConfigPath)
  ? JSON.parse(readFileSync(signalingConfigPath, 'utf8'))
  : { url: process.env.SHANKONG_SIGNAL_URL || '', directHost: process.env.SHANKONG_SIGNAL_CONNECT_HOST || '' };
const closeActions = ['exit', 'tray', 'minimize-to-taskbar'];
let preferenceWrites = Promise.resolve();
let regularBounds;
let savingFile = false;
let lastWakeRequest = 0;
let eventPeriod = 0;
let inputEvents = 0;
let inputOverloaded = false;
const remoteTools = createRemoteTools({
  app, dialog, ipcMain, ownsEvent, getWindow: () => window,
  currentCapture: () => ({
    active: approved && lockEligible && powerMonitor.getSystemIdleState(1) !== 'locked',
    accountCapture,
    canOpenTerminal: !win7 && accountCapture && inputActive,
    generation,
  }),
  resetInput: () => { if (inputProcess?.stdin.writable) inputProcess.stdin.write('reset\n'); },
});

protocol.registerSchemesAsPrivileged([
  { scheme: 'flash', privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

function isAppOrigin(source) {
  try {
    const url = new URL(source);
    return url.protocol === 'flash:' && url.host === 'app' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function ownsFrame(frame) {
  return window && !window.isDestroyed() && frame && frame === window.webContents.mainFrame &&
    isAppOrigin(frame.url);
}

function ownsEvent(event) {
  return ownsFrame(event.senderFrame) && event.sender === window.webContents;
}

function stopAudio() {
  const helper = audioProcess;
  audioProcess = undefined;
  helper?.kill();
}

function closeScreenReader(sourceId) {
  screenReaders.get(sourceId)?.reader.close();
  screenReaders.delete(sourceId);
  gpuCapture?.close(sourceId);
}

function openScreenReader(bounds) {
  const dir = app.isPackaged ? process.resourcesPath : join(__dirname, 'native', 'bin');
  return createScreenReader(join(dir, 'FlashScreen.exe'), bounds);
}

const captureWidths = new Map([[480, 854], [720, 1280], [1080, 1920], [1440, 2560], [2160, 3840]]);

function screenCaptureBounds(display, maxWidth, maxHeight) {
  const rect = screen.dipToScreenRect(null, display.bounds);
  const scale = Math.min(1, maxWidth / Math.max(rect.width, rect.height),
    maxHeight / Math.min(rect.width, rect.height));
  return [rect.x, rect.y, rect.width, rect.height,
    Math.max(2, 2 * Math.floor(rect.width * scale / 2)), Math.max(2, 2 * Math.floor(rect.height * scale / 2))];
}

function stopCapture(reason) {
  screenAnnotation.clear();
  stopHevcEncoder();
  stopAudio();
  gpuCapture?.closeAll();
  for (const sourceId of screenReaders.keys()) closeScreenReader(sourceId);
  capturedSource = undefined;
  const hadCapture = approved;
  const shouldLock = approved && lockEligible && preferences.lockAfterRemote;
  clipboardTransfers?.closeScope('host:' + generation);
  const notice = remoteNotice;
  const previousWindowState = hostWindowPreviousState;
  const wasControlled = keepHostWindowHidden;
  remoteNotice = undefined;
  hostWindowPreviousState = undefined;
  keepHostWindowHidden = false;
  if (notice && !notice.isDestroyed()) notice.destroy();
  generation += 1;
  clearCurtains();
  if (!displayCleanup && (virtualId !== undefined || topologyGuard || monitorGuard)) {
    displayCleanup = restoreTopology().catch(() => {}).then(() => virtualMonitor(false)).catch(() => {}).finally(() => {
      virtualId = undefined;
      displayCleanup = undefined;
    });
  }
  remoteTools.closeAll();
  captureGrant = undefined;
  approved = false;
  applyKeepAwake();
  accountCapture = lockEligible = false;
  connectingCapture = false;
  displayId = undefined;
  displayChange = undefined;
  pointerBounds = undefined;
  inputActive = false;
  for (const finish of desktopRequests.values()) finish(null);
  const helper = inputProcess;
  inputProcess = undefined;
  if (helper?.stdin.writable) helper.stdin.end('reset\n');
  if (shouldLock && powerMonitor.getSystemIdleState(1) !== 'locked') {
    const lock = spawn(inputHelperPath(), ['--lock'], { windowsHide: true, stdio: 'ignore' });
    lock.on('error', () => {});
  }
  updateTray();
  if (window && !window.isDestroyed()) {
    window.setTitle('闪控');
    if (!quitting) {
      if (previousWindowState === 'visible' || (!wasControlled && notice)) showWindow();
      else if (previousWindowState === 'minimized') {
        window.showInactive();
        window.minimize();
      }
    }
    const contents = window.webContents;
    if (reason && !contents.isDestroyed()) {
      contents.send('capture:stopped', reason);
      if (hadCapture) {
        const stoppedGeneration = generation;
        setTimeout(() => {
          // Destroy the capture context if the renderer does not acknowledge the local stop.
          if (generation === stoppedGeneration && !contents.isDestroyed()) contents.reload();
        }, 1500).unref();
      }
    }
  }
}

function stopLocally() {
  stopCapture('本机已结束屏幕共享。');
}

function showWindow() {
  if (!keepHostWindowHidden && window && !window.isDestroyed()) {
    if (window.isMinimized()) window.restore();
    window.show();
  }
}

function hideHostWindow(forControl = false) {
  if (!window || window.isDestroyed()) return;
  hostWindowPreviousState ??= window.isMinimized() ? 'minimized' : window.isVisible() ? 'visible' : 'hidden';
  if (forControl && !keepHostWindowHidden) {
    keepHostWindowHidden = true;
    updateTray();
  }
  window.hide();
}

function positionRemoteNotice(notice) {
  const area = screen.getPrimaryDisplay().workArea;
  const { width, height } = notice.getBounds();
  notice.setPosition(area.x + Math.max(0, area.width - width - 16), area.y + Math.max(0, area.height - height - 12));
}

function showRemoteNotice(name, mode) {
  if (!preferences.showSessionPopup) return;
  const peer = typeof name === 'string' ? name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 80) : '';
  const details = new URLSearchParams({ peer: peer || '远程设备', mode, started: String(Date.now()) });
  const notice = new BrowserWindow({
    title: '闪控 · 远程连接', icon: logo, width: 348, height: 120, frame: false, show: false,
    skipTaskbar: true, resizable: false, minimizable: false, maximizable: false,
    backgroundColor: windowBackground(),
    webPreferences: { preload: join(__dirname, 'remote-notice-preload.cjs'), sandbox: true, contextIsolation: true, devTools: false },
  });
  remoteNotice = notice;
  notice.setAlwaysOnTop(true, 'screen-saver');
  notice.setContentProtection(true);
  notice.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  notice.webContents.on('will-navigate', event => event.preventDefault());
  notice.once('ready-to-show', () => {
    if (remoteNotice === notice) {
      positionRemoteNotice(notice);
      notice.showInactive();
    }
  });
  void notice.loadURL('flash://app/remote-notice.html#' + details).catch(() => {
    if (!notice.isDestroyed()) notice.destroy();
  });
}

function updateTray() {
  if (!startedAtLogin && !approved && preferences.closeAction === 'exit') {
    tray?.destroy();
    tray = undefined;
    return;
  }
  if (!tray) {
    tray = new Tray(logo);
    tray.on('click', showWindow);
  }
  tray.setToolTip(approved ? '闪控正在共享屏幕' : '闪控');
  const entries = [{ label: '打开闪控', enabled: !keepHostWindowHidden, click: showWindow }];
  if (approved) entries.push({ label: '立即结束共享', click: stopLocally });
  entries.push({ label: '退出闪控', click: () => app.quit() });
  tray.setContextMenu(Menu.buildFromTemplate(entries));
}

function applyKeepAwake() {
  const needed = approved || preferences.keepAwake;
  if (needed && sleepBlocker === undefined) {
    sleepBlocker = powerSaveBlocker.start('prevent-app-suspension');
  } else if (!needed && sleepBlocker !== undefined) {
    powerSaveBlocker.stop(sleepBlocker);
    sleepBlocker = undefined;
  }
}

function preferencesPath() { return join(app.getPath('userData'), 'windows-settings.json'); }

function validNetworkProxy(value) {
  if (value === '' || value === 'direct') return true;
  if (typeof value !== 'string' || !/^(?:http|socks5):\/\/(?:[\w.-]+|\[[\da-f:]+\]):[0-9]{1,5}$/i.test(value)) return false;
  const port = Number(value.slice(value.lastIndexOf(':') + 1));
  return port >= 1 && port <= 65535;
}

async function applyNetworkProxy(value) {
  const network = session.defaultSession;
  const previous = closeSignalingRoute;
  if (!value) {
    await network.setProxy({ mode: 'system' });
    const nativeDir = app.isPackaged ? process.resourcesPath : join(__dirname, 'native', 'bin');
    closeSignalingRoute = await configureSignalingRoute(network, join(nativeDir, 'FlashDirectSocket.exe'), signalingConfig);
  } else {
    await network.setProxy(value === 'direct' ? { mode: 'direct' } : { mode: 'fixed_servers', proxyRules: value });
    closeSignalingRoute = undefined;
  }
  previous?.();
  await network.closeAllConnections();
}

function getPreferences() {
  return { ...preferences, launchAtLoginSupported: app.isPackaged,
    launchAtLogin: app.isPackaged && app.getLoginItemSettings(loginItemOptions).openAtLogin,
    downloadDirectory: preferences.downloadDirectory || app.getPath('downloads'),
    customPrivacyBackground: Boolean(privacyBackground) };
}

function updatePreference(name, value) {
  const write = preferenceWrites.then(async () => {
    const next = { ...preferences, [name]: value };
    await writeFile(preferencesPath() + '.tmp', JSON.stringify(next), 'utf8');
    await rename(preferencesPath() + '.tmp', preferencesPath());
    preferences[name] = value;
    if (name === 'showSessionPopup' && !value && remoteNotice && !remoteNotice.isDestroyed()) remoteNotice.destroy();
    applyKeepAwake();
    updateTray();
    return getPreferences();
  });
  preferenceWrites = write.catch(() => {});
  return write;
}

function sendWakePacket(mac) {
  const packet = Buffer.alloc(102, 0xff);
  const address = Buffer.from(mac, 'hex');
  for (let index = 6; index < packet.length; index += 6) address.copy(packet, index);
  return new Promise((resolve, reject) => {
    const socket = createSocket('udp4');
    let completed = false;
    const done = error => {
      if (completed) return;
      completed = true;
      try { socket.close(); } catch { /* Binding can fail before the socket is running. */ }
      if (error) reject(error);
      else resolve();
    };
    socket.once('error', done);
    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
        socket.send(packet, 9, '255.255.255.255', done);
      } catch (error) { done(error); }
    });
  });
}

function prepareCapture(event, control, sameAccount) {
  if (!ownsEvent(event) || approved || captureGrant || displayOperation || displayCleanup || changingPrivacyBackground) {
    throw new Error('当前无法共享本机屏幕。');
  }
  if (powerMonitor.getSystemIdleState(1) === 'locked') {
    if (sameAccount === true) return null;
    throw new Error('请先在被控电脑上解锁 Windows。');
  }

  generation += 1;
  const { id } = screen.getPrimaryDisplay();
  const source = `display:${id}`;
  captureGrant = { displayId: id, source, control: control === true, sameAccount: sameAccount === true, expires: Date.now() + 8000 };
  return source;
}

function captureDisplayId(sourceId) {
  const grant = captureGrant || displayChange;
  if (grant?.expires > Date.now() && grant.source === sourceId) return grant.displayId;
  if (approved && capturedSource === sourceId) return displayId;
}

function orderedDisplays() {
  const primary = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().sort((a, b) => Number(b.id === primary) - Number(a.id === primary) || a.id - b.id);
}

function displayModeResult(ok, target = displayId, error) {
  const displays = orderedDisplays().slice(0, 16);
  const virtualActive = displays.some(display => display.id === virtualId);
  return { ok, count: displays.length, current: displays.findIndex(display => display.id === displayId),
    index: displays.findIndex(display => display.id === target), virtualActive,
    monitorsOff: topologyGuard?.kind === 'monitors-off',
    superActive: topologyGuard?.kind === 'super', error };
}

function setCapturedDisplay(id) {
  const rectangles = screen.getAllDisplays().map(display => ({
    id: display.id, rect: screen.dipToScreenRect(null, display.bounds),
  }));
  const target = rectangles.find(item => item.id === id)?.rect;
  if (!target) throw new Error('显示器已断开。');
  const left = Math.min(...rectangles.map(({rect}) => rect.x));
  const top = Math.min(...rectangles.map(({rect}) => rect.y));
  const right = Math.max(...rectangles.map(({rect}) => rect.x + rect.width));
  const bottom = Math.max(...rectangles.map(({rect}) => rect.y + rect.height));
  if (id !== displayId) screenAnnotation.clear();
  displayId = id;
  pointerBounds = { x: target.x - left, y: target.y - top, width: target.width, height: target.height, fullWidth: right - left, fullHeight: bottom - top };
}

function inputHelperPath() {
  return app.isPackaged ? join(process.resourcesPath, 'FlashInput.exe') :
    join(__dirname, 'native', 'bin', 'FlashInput.exe');
}

function windowHandle() {
  const bytes = window.getNativeWindowHandle();
  // IntPtr(long) on a 32-bit CLR requires a signed 32-bit value.
  return (bytes.length === 8 ? bytes.readBigUInt64LE() : bytes.readInt32LE()).toString();
}
let viewerKeys;
function stopViewerKeys() {
  viewerKeys?.kill();
  viewerKeys = undefined;
  if (window && !window.isDestroyed()) window.webContents.setIgnoreMenuShortcuts(false);
}

let clipboardRevision = 0;
function startNativeInput(cursorShapes) {
  const args = [windowHandle()];
  if (cursorShapes) args.push('--cursor-shapes');
  const helper = spawn(inputHelperPath(), args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  inputProcess = helper;

  return new Promise((resolve, reject) => {
    const fail = () => {
      if (inputProcess === helper) stopCapture('本机输入组件已退出。');
      reject(new Error('本机输入组件无法启动，请重新构建 Windows 客户端。'));
    };
    const timeout = setTimeout(fail, 3000);
    helper.on('error', fail);
    helper.stdin.on('error', fail);
    helper.once('exit', (code) => {
      clearTimeout(timeout);
      fail();
    });
    const lines = require('node:readline').createInterface({ input: helper.stdout });
    lines.on('line', line => {
      if (inputProcess !== helper || !approved) return;
      if (line === 'clipboard') { clipboardRevision++; return; }
      if (cursorShapes && inputActive && line.startsWith('cursor ') && line.length <= 44000) {
        if (window && !window.isDestroyed()) window.webContents.send('capture:cursor-shape', line.slice(7));
        return;
      }
      const desktop = /^desktops (\d+) ([01]) (\d+) (-?\d+) ([A-F0-9]{64}|-)$/.exec(line);
      if (desktop) {
        const [, id, success, count, index, revision] = desktop;
        desktopRequests.get(Number(id))?.({ ok: success === '1', count: Number(count), index: Number(index),
          revision: revision === '-' ? undefined : revision });
        return;
      }
      if (line !== 'ready' || inputActive) return;
      clearTimeout(timeout);
      inputActive = true;
      inputEvents = 0;
      eventPeriod = Date.now();
      resolve();
    });
  });
}

function point(event) {
  if (![event.x, event.y].every((value) => Number.isFinite(value) && value >= 0 && value <= 1)) return null;
  const bounds = pointerBounds;
  if (!bounds) return null;
  const x = (bounds.x + Math.round(event.x * (bounds.width - 1))) / Math.max(1, bounds.fullWidth - 1);
  const y = (bounds.y + Math.round(event.y * (bounds.height - 1))) / Math.max(1, bounds.fullHeight - 1);
  return `${Math.round(x * 1_000_000)} ${Math.round(y * 1_000_000)}`;
}

function inputCommand(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.action === 'reset') return 'reset';
  if (event.action === 'keyDown' || event.action === 'keyUp') {
    return typeof event.code === 'string' && /^[A-Za-z][A-Za-z0-9]{0,23}$/.test(event.code) ?
      `${event.action} ${event.code}` : null;
  }
  if (event.action === 'text') {
    if (typeof event.text !== 'string' || !event.text || event.text.length > 512 || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(event.text)) return null;
    return `text ${Buffer.from(event.text, 'utf16le').toString('base64')}`;
  }

  const location = point(event);
  if (!location) return null;
  if (['touchDown', 'touchMove', 'touchUp', 'touchCancel'].includes(event.action)) {
    if (win7) return null;
    return Number.isInteger(event.contact) && event.contact >= 1 && event.contact <= 10 ?
      `${event.action} ${location} ${event.contact}` : null;
  }
  if (event.action === 'move') return `move ${location}`;
  if (event.action === 'tap') {
    return Number.isInteger(event.interval) && event.interval >= 0 && event.interval <= 300 ?
      `tap ${location} ${event.interval}` : null;
  }
  if (event.action === 'down' || event.action === 'up') {
    return [0, 1, 2].includes(event.button) ? `${event.action} ${location} ${event.button}` : null;
  }
  if (event.action === 'scroll' && Number.isFinite(event.deltaX) && Number.isFinite(event.deltaY)) {
    const scale = (value) => Math.round(Math.max(-960, Math.min(960, value * 3)));
    return `scroll ${location} ${scale(event.deltaX)} ${scale(-event.deltaY)}`;
  }
  return null;
}

function storedDevice(hash, candidate, replaceId) {
  const dir = app.isPackaged ? process.resourcesPath : join(__dirname, 'native', 'bin');
  return new Promise((resolve, reject) => {
    const helper = spawn(join(dir, 'FlashIdentity.exe'), [hash, candidate?.id || '-', replaceId || '-'],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let result = '';
    const failed = () => reject(new Error('无法读取或保存本机设备身份。'));
    helper.once('error', failed);
    helper.stdin.on('error', failed);
    helper.stdout.setEncoding('utf8').on('data', chunk => { result += chunk; });
    helper.once('close', code => {
      if (code !== 0) { failed(); return; }
      try { resolve(result ? JSON.parse(result) : null); } catch { failed(); }
    });
    helper.stdin.end(candidate ? JSON.stringify(candidate) : '');
  });
}

function registerBridge() {
  function clipboardShortcut(action, foreground) {
    if (!approved || !lockEligible || !inputActive || desktopActionPending ||
        remoteTools.promptOpen() || powerMonitor.getSystemIdleState(1) === 'locked' || !inputProcess?.stdin.writable) return false;
    inputProcess.stdin.write(action + (foreground ? ' ' + foreground : '') + '\n');
    return true;
  }
  clipboardTransfers = require('./windows-clipboard.cjs').register({
    ipcMain, ownsEvent,
    executable: () => join(app.isPackaged ? process.resourcesPath : join(__dirname, 'native', 'bin'), 'FlashClipboard.exe'),
    cacheRoot: join(app.getPath('userData'), 'clipboard-cache'),
    getScope: role => {
      if (powerMonitor.getSystemIdleState(1) === 'locked') return null;
      if (role === 'controller') return viewerClipboard ? viewerScope : null;
      if (role === 'host' && approved && lockEligible && inputActive && !remoteTools.promptOpen()) return 'host:' + generation;
      return null;
    },
    viewerFocused: () => window?.isFocused(),
    hostShortcut: clipboardShortcut,
  });
  terminalWindows = require('./windows-terminal-viewer.cjs').register({
    ipcMain, ownsEvent, getScope: () => viewerScope,
    executable: () => join(app.isPackaged ? process.resourcesPath : join(__dirname, 'native', 'bin'), 'FlashTerminalViewer.exe'),
  });
  ipcMain.on('viewer:session', (event, enabled) => {
    if (!ownsEvent(event)) return;
    if (enabled === true) viewerScope ??= 'viewer:' + randomUUID();
    else clearViewerSession();
  });
  ipcMain.on('viewer:clipboard', (event, enabled) => {
    if (!ownsEvent(event) || !viewerScope) return;
    viewerClipboard = enabled === true;
    if (!viewerClipboard) clipboardTransfers.closeScope(viewerScope);
  });
  ipcMain.handle('clipboard:paste-native', event => ownsEvent(event) && clipboardShortcut('paste'));
  ipcMain.on('window:close-response', (event, accepted) => {
    if (!ownsEvent(event) || !closePromptPending) return;
    closePromptPending = false;
    if (accepted !== true) return;
    confirmedWindowClose = true;
    if (approved) stopCapture();
    window.close();
  });
  const fromNotice = event => remoteNotice && !remoteNotice.isDestroyed() && event.sender === remoteNotice.webContents &&
    event.senderFrame === remoteNotice.webContents.mainFrame;
  ipcMain.on('capture:dismiss-notice', event => { if (fromNotice(event)) remoteNotice.close(); });
  ipcMain.on('capture:stop-from-notice', event => { if (approved && fromNotice(event)) stopLocally(); });
  ipcMain.handle('network:lan-paths', (event, peers) => ownsEvent(event) ? lanPaths(peers) : { local: [], matches: {} });
  ipcMain.handle('rdp:locked-offer', event => ownsEvent(event) && powerMonitor.getSystemIdleState(1) === 'locked'
    ? remoteDesktopOffer() : null);
  ipcMain.handle('rdp:local-target', (event, offer) => ownsEvent(event) ? resolveRemoteDesktop(offer) : null);
  ipcMain.handle('rdp:open', async (event, target) => {
    if (!ownsEvent(event)) return false;
    const local = await resolveRemoteDesktop({ state: 'ready', addresses: [target?.address], port: target?.port });
    return Boolean(local && ownsEvent(event)) && openRemoteDesktop(local);
  });
  ipcMain.handle('network:stun-fallback', (event, url, servers) =>
    ownsEvent(event) ? stunFallbackUrls(signalingConfig, url, servers) : []);
  ipcMain.on('viewer:keys', (event, enabled) => {
    if (!ownsEvent(event)) return;
    if (!enabled || !window.isFocused()) { stopViewerKeys(); return; }
    if (viewerKeys) return;
    window.webContents.setIgnoreMenuShortcuts(true);
    const child = viewerKeys = spawn(inputHelperPath(), ['--viewer-keys', windowHandle()], { windowsHide: true, stdio: ['pipe','pipe','ignore'] });
    const ended = () => { if (viewerKeys === child) stopViewerKeys(); };
    child.once('error', ended);
    child.once('exit', ended);
    require('node:readline').createInterface({ input: child.stdout }).on('line', line => {
      if (viewerKeys !== child || !window?.isFocused()) return;
      const [action, code] = line.split(' ');
      window.webContents.send('viewer:key', action, code);
    });
  });
  ipcMain.handle('device:identity', async (event, scope, candidate, replaceId) => {
    if (!ownsEvent(event) || typeof scope !== 'string' || !scope || scope.length > 4096) throw new Error('设备信息无效。');
    const hash = createHash('sha256').update(scope).digest('hex');
    const filename = 'identity-' + hash + '.bin';
    if (!candidate && !replaceId) {
      const shared = await storedDevice(hash);
      if (shared) return shared;
      for (const dir of [
        join(app.getPath('userData'), 'ShankongDeviceIdentity'), app.getPath('userData'),
        join(app.getPath('appData'), 'ShankongDeviceIdentity'),
      ]) {
        let bytes;
        try { bytes = await readFile(join(dir, filename)); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        try { candidate = JSON.parse(safeStorage.decryptString(bytes)); break; }
        catch { /* Older profiles can use a different Electron encryption key. */ }
      }
    }
    if (candidate && (!/^[A-Za-z0-9_-]{22}$/.test(candidate.id) || !candidate.privateKey?.d ||
        typeof candidate.publicKey !== 'string')) throw new Error('设备身份无效。');
    return storedDevice(hash, candidate, replaceId);
  });
  ipcMain.handle('device:local-preview', async event => {
    if (!ownsEvent(event) || powerMonitor.getSystemIdleState(1) === 'locked') return null;
    const reader = openScreenReader(screenCaptureBounds(screen.getPrimaryDisplay(), 640, 360));
    try {
      const frame = await reader.read();
      if (!frame || !ownsEvent(event) || powerMonitor.getSystemIdleState(1) === 'locked') return null;
      return 'data:image/jpeg;base64,' + frame.bytes.toString('base64');
    } finally { reader.close(); }
  });
  ipcMain.handle('app:version', event => ownsEvent(event) ? app.getVersion() : undefined);
  registerUpdates({
    app, ipcMain, ownsEvent, win7,
    canInstall: () => !quitting && !approved && !viewerScope && !captureGrant && !savingFile &&
      !displayOperation && !displayCleanup && !changingPrivacyBackground && !closePromptPending,
    helper: join(app.isPackaged ? process.resourcesPath : join(__dirname, 'native', 'bin'), 'FlashUpdate.exe'),
  });
  ipcMain.handle('app:signal-url', event => ownsEvent(event) ? signalingConfig.url : undefined);
  ipcMain.handle('device:local-name', event => ownsEvent(event) ? hostname() : undefined);
  ipcMain.handle('device:details', event => {
    if (ownsEvent(event)) return hostDetails.get();
    return undefined;
  });
  ipcMain.handle('capture:launch-app', async (event, id) => {
    const isAuthorized = () => ownsEvent(event) && approved && accountCapture && lockEligible && inputActive && !remoteTools.promptOpen() &&
      powerMonitor.getSystemIdleState(1) !== 'locked';
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(id) || !isAuthorized()) return false;
    const activeGeneration = generation;
    return hostDetails.launch(id, () => activeGeneration === generation && isAuthorized());
  });
  remoteTools.register();
  ipcMain.handle('window:mini', (event, enabled, opacity) => {
    if (!ownsEvent(event) || typeof enabled !== 'boolean' || !Number.isFinite(opacity) || opacity < .5 || opacity > 1) {
      throw new Error('无法切换窗口模式。');
    }
    if (enabled && !regularBounds) {
      regularBounds = { bounds: window.getNormalBounds(), maximized: window.isMaximized() };
      if (window.isMaximized()) window.unmaximize();
      const area = screen.getDisplayMatching(regularBounds.bounds).workArea;
      window.setMinimumSize(360, 250);
      window.setBounds({ x: area.x + area.width - 490, y: area.y + 20, width: 470, height: 318 });
      window.setAlwaysOnTop(true);
    }
    if (!enabled && regularBounds) {
      window.setAlwaysOnTop(false);
      window.setMinimumSize(580, 530);
      window.setBounds(regularBounds.bounds);
      if (regularBounds.maximized) window.maximize();
      regularBounds = undefined;
    }
    window.setOpacity(enabled ? opacity : 1);
    return enabled;
  });
  require('./windows-file-receiver.cjs').register({ ipcMain, ownsEvent, getDirectory: () => getPreferences().downloadDirectory });
  ipcMain.handle('file:save', async (event, name, bytes) => {
    if (!ownsEvent(event) || savingFile || typeof name !== 'string' || !(bytes instanceof ArrayBuffer) ||
        bytes.byteLength > 32 * 1024 * 1024) return false;
    const filename = basename(name).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 200) || '闪控文件';
    savingFile = true;
    try {
      const result = await dialog.showSaveDialog(window, { defaultPath: join(getPreferences().downloadDirectory, filename) });
      if (result.canceled || !ownsEvent(event)) return false;
      await writeFile(result.filePath, Buffer.from(bytes));
      return true;
    } finally { savingFile = false; }
  });
  ipcMain.handle('preferences:get', (event) => {
    if (ownsEvent(event)) return getPreferences();
  });
  ipcMain.handle('preferences:proxy-get', event => ownsEvent(event) ? preferences.networkProxy : undefined);
  ipcMain.handle('preferences:proxy-set', async (event, value) => {
    if (!ownsEvent(event) || approved || viewerScope || !validNetworkProxy(value)) throw new Error('代理设置无效。');
    const previous = preferences.networkProxy;
    if (value === previous) return;
    try {
      await applyNetworkProxy(value);
      await updatePreference('networkProxy', value);
    } catch (error) {
      await applyNetworkProxy(previous).catch(() => {});
      throw error;
    }
  });
  ipcMain.handle('app:crash-logs', async event => {
    if (!ownsEvent(event)) return;
    const error = await shell.openPath(crashLog.prune());
    if (error) throw new Error('无法打开崩溃日志目录。');
  });
  ipcMain.handle('preferences:set', (event, name, value) => {
    if (win7 && name === 'privacyOnConnect') throw new Error('Windows 7 不支持隐私屏保。');
    if (name === 'closeAction' && ownsEvent(event) && closeActions.includes(value)) return updatePreference(name, value);
    if (!ownsEvent(event) || !['launchAtLogin', 'keepAwake', 'allowPower', 'lockAfterRemote', 'privacyOnConnect', 'showSessionPopup'].includes(name) || typeof value !== 'boolean') {
      throw new Error('无法保存设置。');
    }
    if (name === 'launchAtLogin') {
      if (app.isPackaged) app.setLoginItemSettings({ ...loginItemOptions, openAtLogin: value });
      return getPreferences();
    }
    return updatePreference(name, value);
  });
  ipcMain.handle('preferences:directory', async (event, open) => {
    if (!ownsEvent(event)) return;
    if (open) {
      const error = await shell.openPath(getPreferences().downloadDirectory);
      if (error) throw new Error('无法打开保存目录。');
      return getPreferences();
    }
    const choice = await dialog.showOpenDialog(window, { defaultPath: getPreferences().downloadDirectory, properties: ['openDirectory'] });
    if (choice.canceled || !ownsEvent(event)) return getPreferences();
    return updatePreference('downloadDirectory', choice.filePaths[0]);
  });
  ipcMain.handle('preferences:privacy-background', async (event, reset) => {
    if (!ownsEvent(event)) return;
    if (changingPrivacyBackground || approved || captureGrant || viewerScope || !window.isFocused() ||
        powerMonitor.getSystemIdleState(1) === 'locked') {
      return { error: '请在本机结束远程会话后更改隐私屏保背景。' };
    }
    const target = privacyBackgroundPath();
    const temporary = target + '.tmp';
    changingPrivacyBackground = true;
    try {
      if (reset === true) {
        await unlink(target).catch(error => { if (error.code !== 'ENOENT') throw error; });
        privacyBackground = undefined;
      } else {
        const choice = await dialog.showOpenDialog(window, {
          title: '选择隐私屏保背景',
          properties: ['openFile'],
          filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png'] }],
        });
        if (choice.canceled || !ownsEvent(event)) return getPreferences();
        const [file] = choice.filePaths;
        const info = await stat(file);
        if (!info.isFile() || info.size > privacyBackgroundMaxBytes) return { error: '请选择 32 MB 以内的 JPG 或 PNG 图片。' };
        const bytes = await readFile(file);
        if (bytes.length > privacyBackgroundMaxBytes) return { error: '请选择 32 MB 以内的 JPG 或 PNG 图片。' };
        let image = nativeImage.createFromBuffer(bytes);
        if (image.isEmpty()) return { error: '无法打开这张图片，请选择有效的 JPG 或 PNG 文件。' };
        const { width, height } = image.getSize();
        const scale = 3840 / Math.max(width, height);
        if (scale < 1) image = image.resize({ width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) });
        const next = image.toJPEG(90);
        if (!next.length) return { error: '无法处理这张图片，请选择其他图片。' };
        await writeFile(temporary, next);
        await rename(temporary, target);
        privacyBackground = next;
      }
      return getPreferences();
    } catch {
      return { error: reset ? '无法恢复默认背景，请重试。' : '无法读取或保存所选图片。' };
    } finally {
      await unlink(temporary).catch(() => {});
      changingPrivacyBackground = false;
    }
  });
  ipcMain.handle('device:wake', async (event, mac) => {
    if (!ownsEvent(event) || !window.isVisible() || !window.isFocused() || !/^[0-9a-f]{12}$/i.test(mac) ||
        Date.now() - lastWakeRequest < 2000) throw new Error('无法发送局域网唤醒请求。');
    lastWakeRequest = Date.now();
    await sendWakePacket(mac);
  });
  ipcMain.handle('appearance:apply', (event, theme) => {
    if (!ownsEvent(event) || !['system', 'light', 'dark'].includes(theme)) return;
    nativeTheme.themeSource = theme;
    syncWindowAppearance();
  });
  ipcMain.handle('clipboard:write', (event, text) => {
    if (!ownsEvent(event) || typeof text !== 'string' || text.length > 512) throw new Error('无法复制邀请。');
    return clipboard.writeText(text);
  });
  ipcMain.handle('clipboard:paste-text', async event => {
    if (!ownsEvent(event) || !window.isFocused()) return null;
    const text = await clipboard.readText();
    if (text.length > 8192) throw new Error('文本过长');
    return text;
  });
  ipcMain.handle('clipboard:host-text', async (event, previous) => {
    if (!ownsEvent(event) || !approved || !inputActive) return null;
    const revision = clipboardRevision;
    if (previous == null || previous === revision) return { revision };
    const epoch = generation;
    const text = await clipboard.readText();
    if (!approved || !inputActive || generation !== epoch) return null;
    return { revision, text: text.length <= 8192 ? text : '' };
  });
  ipcMain.handle('clipboard:receive-text', async (event, text, paste) => {
    if (!ownsEvent(event) || typeof text !== 'string' || !text || text.length > 8192) return;
    const epoch = generation;
    if (paste && (!approved || !inputActive || remoteTools.promptOpen())) return;
    await clipboard.writeText(text);
    if (paste && generation === epoch && approved && inputActive && !remoteTools.promptOpen() && inputProcess?.stdin.writable)
      inputProcess.stdin.write('paste\n');
  });
  ipcMain.handle('clipboard:invitation', async (event) => {
    if (!ownsEvent(event) || !window.isFocused() || !window.isVisible()) return null;
    const text = (await clipboard.readText()).trim();
    return /^[A-Z0-9]{8}$/.test(text) ? text : null;
  });

  ipcMain.on('capture:audio-stop', event => { if (ownsEvent(event)) stopAudio(); });
  ipcMain.handle('capture:audio-output-mute', (event, muted) => {
    if (!ownsEvent(event) || !approved || !inputActive || !lockEligible || hostViewOnly ||
        powerMonitor.getSystemIdleState(1) === 'locked' || (muted !== undefined && typeof muted !== 'boolean')) return null;
    const helper = join(require('node:path').dirname(inputHelperPath()), 'FlashAudio.exe');
    const operation = muted === undefined ? 'get' : muted ? 'on' : 'off';
    return new Promise(resolve => {
      execFile(helper, ['--output-mute', operation], { windowsHide: true, timeout: 2000, maxBuffer: 1024 }, (error, stdout) => {
        const state = stdout.trim();
        resolve(!error && (state === 'muted' || state === 'unmuted') ? state === 'muted' : null);
      });
    });
  });
  ipcMain.handle('capture:audio-start', async event => {
    if (!ownsEvent(event) || !approved || audioProcess) return false;
    const helper = spawn(join(require('node:path').dirname(inputHelperPath()), 'FlashAudio.exe'), [], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    audioProcess = helper;
    let carry = Buffer.alloc(0);
    helper.stdout.on('data', chunk => {
      if (audioProcess !== helper || !approved || window?.isDestroyed()) return;
      const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const length = bytes.length - bytes.length % 4;
      if (length) window.webContents.send('capture:audio-data', bytes.subarray(0, length));
      carry = bytes.subarray(length);
    });
    return new Promise(resolve => {
      const timer = setTimeout(() => { if (audioProcess === helper) stopAudio(); resolve(false); }, 4000);
      let status = '';
      helper.stderr.on('data', bytes => {
        status = (status + bytes).slice(-128);
        if (status.trim() === 'ready') { clearTimeout(timer); resolve(true); }
      });
      const done = () => {
        clearTimeout(timer);
        if (audioProcess === helper) audioProcess = undefined;
        resolve(false);
      };
      helper.once('error', done);
      helper.once('exit', done);
    });
  });
  const canEncode = event => ownsEvent(event) && approved && lockEligible && powerMonitor.getSystemIdleState(1) !== 'locked';
  ipcMain.handle('hevc:start', (event, width, height, fps, bitrate, format, streamOutput) => {
    if (win7 || !canEncode(event)) return null;
    stopHevcEncoder();
    const helper = join(app.isPackaged ? process.resourcesPath : join(__dirname, 'native', 'bin', process.arch), 'FlashHevc.exe');
    const id = randomUUID();
    const onUnit = streamOutput === true ? unit => {
      if (hevcEncoder?.id === id && canEncode(event)) event.sender.send('hevc:encoded', id, unit);
    } : undefined;
    const worker = createHevcEncoder(helper, width, height, fps, bitrate, format, onUnit);
    hevcEncoder = { id, worker };
    return id;
  });
  ipcMain.handle('hevc:frame', async (event, id, pixels) => {
    const encoder = hevcEncoder;
    if (!encoder || encoder.id !== id || !canEncode(event)) return null;
    const units = await encoder.worker.encode(pixels);
    return hevcEncoder === encoder && canEncode(event) ? units : null;
  });
  ipcMain.on('hevc:stop', (event, id) => {
    if (ownsEvent(event) && hevcEncoder?.id === id) stopHevcEncoder();
  });
  ipcMain.handle('capture:prepare', prepareCapture);
  ipcMain.handle('capture:source-size', (event, sourceId) => {
    if (!ownsEvent(event) || powerMonitor.getSystemIdleState(1) === 'locked') return null;
    const id = captureDisplayId(sourceId);
    const display = screen.getAllDisplays().find(item => item.id === id);
    if (!display) return null;
    const { width, height } = screen.dipToScreenRect(null, display.bounds);
    return { width, height };
  });
  ipcMain.handle('capture:gpu-frame', (event, source, owner, resolution, framerate, allowUnchanged, token, timestamp, cursor) => {
    const width = captureWidths.get(resolution);
    if (!gpuCapture || !ownsEvent(event) || !width ||
        ![15, 30, 60, 90, 120, 144].includes(framerate) || !Number.isSafeInteger(owner) || owner < 1 ||
        !Number.isSafeInteger(token) || token < 1 || !Number.isSafeInteger(timestamp) || timestamp < 0) return null;
    const id = captureDisplayId(source);
    const epoch = generation;
    const display = screen.getAllDisplays().find(item => item.id === id);
    if (!display) return null;
    const authorized = () => generation === epoch && ownsEvent(event) && captureDisplayId(source) === id &&
      powerMonitor.getSystemIdleState(1) !== 'locked';
    const bounds = screenCaptureBounds(display, width, resolution);
    if (cursor === true) bounds.push(1);
    const displayRate = Math.round(display.displayFrequency);
    const rate = displayRate >= 15 && displayRate <= 360 ? Math.min(framerate, displayRate) : framerate;
    return gpuCapture.read({ source, owner, bounds, rate, allowUnchanged: allowUnchanged === true,
      token, timestamp, frame: event.senderFrame, authorized });
  });
  ipcMain.handle('capture:gpu-stop', (event, source, owner) => {
    if (ownsEvent(event) && Number.isSafeInteger(owner) && owner > 0) gpuCapture?.close(source, owner);
  });
  ipcMain.handle('capture:compat-frame', async (event, sourceId, resolution = 1080, cursor = false, raw = false, framerate = 1, allowUnchanged = false) => {
    const widthLimit = captureWidths.get(resolution);
    if (!ownsEvent(event) || !widthLimit ||
        ![1, 15, 30, 60, 90, 120, 144].includes(framerate)) return null;
    const id = captureDisplayId(sourceId);
    const display = screen.getAllDisplays().find(item => item.id === id);
    if (!display || powerMonitor.getSystemIdleState(1) === 'locked') return null;
    const bounds = screenCaptureBounds(display, widthLimit, resolution);
    if (cursor === true) bounds.push('cursor');
    if (raw === true && resolution <= 1080) bounds.push('raw');
    const key = bounds.join(',');
    let entry = screenReaders.get(sourceId);
    if (!entry || entry.reader.ended || entry.key !== key) {
      entry?.reader.close();
      entry = { key, reader: openScreenReader(bounds) };
      screenReaders.set(sourceId, entry);
    }
    const epoch = generation;
    const displayRate = Math.round(display.displayFrequency);
    const rate = displayRate >= 15 && displayRate <= 360 ? Math.min(framerate, displayRate) : framerate;
    const packet = await entry.reader.read(rate, raw === true && resolution <= 1080 && allowUnchanged === true);
    if (generation !== epoch || captureDisplayId(sourceId) !== id || powerMonitor.getSystemIdleState(1) === 'locked') return null;
    if (packet?.unchanged) return packet;
    const data = packet?.bytes;
    if (!data) return null;
    if (raw !== true || resolution > 1080) return data;
    const [, , , , width, height] = bounds;
    return data.byteLength === width * height * 3 / 2 ? { data, width, height, accelerated: packet.accelerated } : null;
  });
  ipcMain.handle('capture:privacy-state', event => ownsEvent(event) && approved && accountCapture && curtains.size > 0);
  ipcMain.handle('capture:annotation-supported', event => !win7 && ownsEvent(event) && approved && inputActive && screenAnnotation.supported);
  ipcMain.on('capture:annotation', (event, packet) => {
    if (win7 || !ownsEvent(event) || !approved || !inputActive) return;
    if (packet?.action === 'clear') { screenAnnotation.clear(); return; }
    if (!lockEligible || hostViewOnly || desktopActionPending || curtains.size || displayId === virtualId ||
        topologyGuard?.kind === 'monitors-off' || remoteTools.promptOpen() ||
        (displayChange?.expires > Date.now() && !displayChange.sameDisplay)) return;
    const display = screen.getAllDisplays().find(item => item.id === displayId);
    screenAnnotation.update(display, packet);
  });
  ipcMain.handle('capture:connected', async (event, name, viewOnly) => {
    if (!ownsEvent(event) || !approved || lockEligible || connectingCapture) return;
    const epoch = generation;
    connectingCapture = true;
    hostViewOnly = viewOnly === true;
    if (inputActive && !hostViewOnly) hideHostWindow(true);
    if (accountCapture && preferences.privacyOnConnect) {
      await coverDisplays().catch(() => { if (generation === epoch) stopLocally(); });
    }
    if (generation !== epoch || !approved) return;
    connectingCapture = false;
    lockEligible = true;
    const mode = !inputActive || hostViewOnly ? 'view' : 'control';
    showRemoteNotice(name, mode);
    if (mode === 'view' && remoteNotice) hideHostWindow();
    tray?.setToolTip(mode === 'view' ? '闪控正在共享画面' : '闪控正在远程控制');
  });
  ipcMain.on('capture:viewer-mode', (event, viewOnly) => {
    if (!ownsEvent(event) || !approved || (!lockEligible && !connectingCapture)) return;
    hostViewOnly = viewOnly === true;
    if (hostViewOnly) screenAnnotation.clear();
    const mode = !inputActive || hostViewOnly ? 'view' : 'control';
    if (mode === 'control' && !keepHostWindowHidden) hideHostWindow(true);
    if (!lockEligible) return;
    tray?.setToolTip(mode === 'view' ? '闪控正在共享画面' : '闪控正在远程控制');
    if (remoteNotice && !remoteNotice.isDestroyed()) remoteNotice.webContents.send('capture:notice-mode', mode);
  });
  ipcMain.handle('capture:power', (event, action) => {
    if (!ownsEvent(event) || !approved || !accountCapture || !lockEligible || !preferences.allowPower ||
        !['restart', 'shutdown'].includes(action) || powerMonitor.getSystemIdleState(1) === 'locked') return false;
    return new Promise(resolve => {
      const command = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'shutdown.exe');
      const child = spawn(command, [action === 'restart' ? '/r' : '/s', '/t', '0'], { windowsHide: true, stdio: 'ignore' });
      child.once('error', () => resolve(false));
      child.once('exit', code => resolve(code === 0));
    });
  });
  ipcMain.handle('capture:screen-mode', async (event, mode) => {
    if (win7) return { ok: false };
    const epoch = generation;
    const valid = () => ownsEvent(event) && generation === epoch && approved && accountCapture && lockEligible && inputActive &&
      powerMonitor.getSystemIdleState(1) !== 'locked';
    if (!valid()) return { ok: false };
    if (displayOperation || !['privacy', 'privacy-off', 'normal', 'virtual', 'super', 'super-active',
      'monitors-off', 'monitors-off-active', 'monitors-on',
      'super-off', 'virtual-off', 'virtual-off-commit'].includes(mode)) return displayModeResult(false);
    displayOperation = true;
    try {
      changingScreens = true;
      if (mode === 'super-active' || mode === 'monitors-off-active') {
        if (virtualId === undefined || displayId !== virtualId) return displayModeResult(false);
        await enterSuper(valid, mode === 'super-active' ? 'super' : 'monitors-off');
        clearCurtains(true);
        return displayModeResult(true);
      }
      if (mode === 'privacy-off') {
        clearCurtains(Boolean(topologyGuard));
        return displayModeResult(true);
      }
      if (mode === 'virtual-off-commit') {
        if (topologyGuard || displayChange?.expires > Date.now() || displayId === virtualId ||
            !orderedDisplays().some(display => display.id === displayId)) return displayModeResult(false);
        const removedId = virtualId;
        await virtualMonitor(false);
        for (let i = 0; i < 40 && valid() && orderedDisplays().some(display => display.id === removedId); i++)
          await new Promise(resolve => setTimeout(resolve, 100));
        if (!valid()) return { ok: false };
        if (orderedDisplays().some(display => display.id === removedId)) throw new Error('虚拟屏未断开');
        virtualId = undefined;
        setCapturedDisplay(displayId);
        // Removing an output invalidates DXGI duplication even on the remaining physical display.
        closeScreenReader(capturedSource);
        return displayModeResult(true);
      }
      if (topologyGuard && mode !== topologyGuard.kind) await restoreTopology();
      if (!valid()) return { ok: false };
      if (mode === 'super-off' || mode === 'virtual-off' || mode === 'monitors-on') {
        const displays = orderedDisplays();
        const target = displays.find(display => display.id !== virtualId);
        if (!target) throw new Error('实体显示器未就绪');
        if (displays.some(display => display.id === displayId)) setCapturedDisplay(displayId);
        if (!curtains.size) globalShortcut.unregister('Control+Alt+Shift+F12');
        return displayModeResult(true, target.id);
      }
      let target = displayId;
      if (mode === 'virtual' || mode === 'super' || mode === 'monitors-off') target = await createVirtualDisplay(valid);
      if (!valid()) return { ok: false };
      if (mode === 'privacy') await coverDisplays();
      else if (mode === 'super' || mode === 'monitors-off') {
        if (!globalShortcut.isRegistered('Control+Alt+Shift+F12') && !globalShortcut.register('Control+Alt+Shift+F12', stopLocally))
          throw new Error('本机退出快捷键已被占用');
      } else clearCurtains();
      if (mode === 'normal') target = screen.getPrimaryDisplay().id;
      return displayModeResult(true, target);
    } catch (error) {
      if (!valid()) return { ok: false };
      if (error.code === 'DISPLAY_ARCH' || error.code === 'DISPLAY_ELEVATION') return displayModeResult(false, displayId, error.message);
      if (error.code === 'ENOENT') return displayModeResult(false, displayId, '被控电脑的虚拟显示驱动未就绪，请在被控电脑上运行闪控 x64 安装程序');
      return displayModeResult(false, displayId, '无法应用模式，请检查被控端显示配置');
    } finally { settleDisplaysUntil = Date.now() + 2500; changingScreens = false; displayOperation = false; }
  });
  ipcMain.handle('capture:displays', (event) => {
    if (!ownsEvent(event) || !approved) return 0;
    return Math.min(16, orderedDisplays().length);
  });
  ipcMain.handle('capture:display-prepare', (event, index, sameDisplay) => {
    if (!ownsEvent(event) || !approved || powerMonitor.getSystemIdleState(1) === 'locked' ||
        !Number.isInteger(index) || index < 0 || index >= 16 || displayChange?.expires > Date.now()) {
      throw new Error('无法切换显示器。');
    }
    const target = sameDisplay === true ? orderedDisplays().find(d => d.id === displayId) : orderedDisplays()[index];
    if (!target) return null;
    if (displayChange?.source && displayChange.source !== capturedSource) closeScreenReader(displayChange.source);
    const source = `display:${target.id}`;
    displayChange = { displayId: target.id, source, sameDisplay: target.id === displayId, expires: Date.now() + 8000 };
    if (source === capturedSource) closeScreenReader(source);
    else if (inputProcess?.stdin.writable) inputProcess.stdin.write('reset\n');
    return source;
  });
  ipcMain.handle('capture:display-finish', (event, apply) => {
    if (!ownsEvent(event) || !approved || !displayChange) throw new Error('无法切换显示器。');
    const change = displayChange;
    displayChange = undefined;
    if (!apply || change.expires <= Date.now() || powerMonitor.getSystemIdleState(1) === 'locked') {
      if (change.source !== capturedSource) closeScreenReader(change.source);
      if (apply) throw new Error('显示器切换已过期。');
      return;
    }
    try { setCapturedDisplay(change.displayId); }
    catch (error) {
      if (change.source !== capturedSource) closeScreenReader(change.source);
      throw error;
    }
    if (capturedSource !== change.source) closeScreenReader(capturedSource);
    capturedSource = change.source;
  });

  ipcMain.handle('capture:state', async (event, active, cursorShapes) => {
    if (!ownsEvent(event)) throw new Error('无效的共享请求。');
    if (active !== true) {
      stopCapture();
      return;
    }
    const grant = captureGrant;
    captureGrant = undefined;
    if (!grant || grant.expires <= Date.now() || screen.getPrimaryDisplay().id !== grant.displayId ||
        powerMonitor.getSystemIdleState(1) === 'locked') throw new Error('屏幕共享授权已失效。');
    approved = true;
    applyKeepAwake();
    capturedSource = grant.source;
    accountCapture = grant.sameAccount;
    setCapturedDisplay(grant.displayId);
    updateTray();
    window.setTitle('闪控 · 正在共享屏幕');
    if (grant.control) await startNativeInput(cursorShapes === true);
  });

  ipcMain.handle('capture:stop', (event) => {
    if (ownsEvent(event)) stopCapture();
  });

  ipcMain.handle('capture:virtual-desktop', (event, action, index, revision) => {
    if (win7) return null;
    const needsIndex = action === 'switch' || action === 'close';
    if (!ownsEvent(event) || !approved || !inputActive || !inputProcess?.stdin.writable || desktopActionPending ||
        remoteTools.promptOpen() || powerMonitor.getSystemIdleState(1) === 'locked' ||
        !['state', 'new', 'switch', 'close'].includes(action) ||
        (needsIndex && (!Number.isInteger(index) || index < 0 || index > 2147483647)) ||
        (action === 'close' && (typeof revision !== 'string' || !/^[A-F0-9]{64}$/.test(revision)))) return null;
    const id = ++desktopRequestId;
    const operation = action !== 'state';
    if (operation) {
      screenAnnotation.clear();
      desktopActionPending = true;
    }
    return new Promise(resolve => {
      const finish = result => {
        clearTimeout(timeout);
        desktopRequests.delete(id);
        if (operation) desktopActionPending = false;
        resolve(result);
      };
      const timeout = setTimeout(() => finish(null), action === 'close' ? 10500 : 6500);
      desktopRequests.set(id, finish);
      const args = [action];
      if (needsIndex) args.push(index);
      if (action === 'close') args.push(revision);
      inputProcess.stdin.write(`desktops ${id} ${args.join(' ')}\n`);
    });
  });

  ipcMain.on('capture:input', (event, input) => {
    if (!ownsEvent(event) || !inputActive || !inputProcess?.stdin.writable || desktopActionPending || remoteTools.promptOpen() ||
        (displayChange?.expires > Date.now() && !displayChange.sameDisplay)) return;
    const command = inputCommand(input);
    if (!command) return;

    if (Date.now() - eventPeriod >= 1000) {
      eventPeriod = Date.now();
      inputEvents = 0;
    }
    if ((input.action === 'move' || input.action === 'touchMove') &&
        (inputEvents >= 240 || inputProcess.stdin.writableLength > 2048)) return;
    inputEvents += 1;
    if (inputEvents > 480 || inputProcess.stdin.writableLength > 8192) {
      if (!inputOverloaded) inputProcess.stdin.write('reset\n');
      inputOverloaded = true;
      return;
    }
    inputOverloaded = false;
    inputProcess.stdin.write(`${command}\n`);
  });
}

function clearViewerSession() {
  terminalWindows?.closeAll();
  if (viewerScope) clipboardTransfers?.closeScope(viewerScope);
  viewerScope = undefined;
  viewerClipboard = false;
}

function openWindow() {
  let closing = false;
  window = new BrowserWindow({
    title: '闪控',
    icon: logo,
    width: 1120,
    height: 770,
    minWidth: 580,
    minHeight: 530,
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarOverlay(),
    autoHideMenuBar: true,
    show: false,
    backgroundColor: windowBackground(),
    webPreferences: {
      backgroundThrottling: false,
      preload: join(__dirname, 'preload.cjs'),
      additionalArguments: gpuCapture ? ['--use-wgc-capture'] : [],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: !app.isPackaged,
    },
  });

  // The development host's executable metadata otherwise appears in the taskbar menu.
  if (!app.isPackaged) window.setAppDetails({
    appId: previewAppId,
    appIconPath: join(__dirname, 'Logo', 'FlashRemote.ico'),
    relaunchCommand: `"${process.execPath}" "${app.getAppPath()}"`,
    relaunchDisplayName: '闪控',
  });
  if (!startInTray) window.show();

  // Let ICE try local interfaces even when a VPN owns the system's default route.
  window.webContents.setWebRTCIPHandlingPolicy('default');
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url === 'https://space.bilibili.com/404891612' || url === 'https://github.com/Chiyang001?tab=repositories' ||
        url === 'https://github.com/Chiyang001/Shankong/releases')
      void shell.openExternal(url).catch(() => {});
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.on('will-frame-navigate', (event) => event.preventDefault());
  window.webContents.on('will-attach-webview', (event) => event.preventDefault());
  window.on('show', () => { if (keepHostWindowHidden) window.hide(); });
  window.on('blur', stopViewerKeys);
  window.on('closed', stopViewerKeys);
  window.webContents.on('render-process-gone', (_event, details) => {
    if (!quitting && details.reason !== 'clean-exit') crashLog.record('Electron renderer', details.reason + ' (' + details.exitCode + ')');
    closePromptPending = false;
    clearViewerSession();
    stopViewerKeys();
    stopCapture();
  });
  window.webContents.on('did-start-navigation', (details, _url, inPlace, mainFrame) => {
    if ((details.isMainFrame ?? mainFrame) && !(details.isSameDocument ?? inPlace)) {
      closePromptPending = false;
      clearViewerSession();
      stopCapture();
    }
  });
  window.on('close', (event) => {
    if (!quitting && !confirmedWindowClose && (viewerScope || approved)) {
      event.preventDefault();
      if (!closePromptPending) {
        closePromptPending = true;
        window.webContents.send('window:close-request');
      }
      return;
    }
    confirmedWindowClose = false;
    if (!quitting && (approved || preferences.closeAction !== 'exit')) {
      event.preventDefault();
      if (preferences.closeAction === 'tray') window.hide();
      else window.minimize();
    } else {
      closing = true;
      stopCapture();
    }
  });
  const mainWindow = window;
  mainWindow.on('closed', () => { window = undefined; });
  const isClosing = () => closing || quitting || mainWindow.isDestroyed();
  async function loadHome() {
    try {
      await mainWindow.loadURL(appUrl);
    } catch (error) {
      if (isClosing()) return;
      if (error.code !== 'ERR_FAILED') throw error;
      await delay(300);
      if (!isClosing()) await mainWindow.loadURL(appUrl);
    }
  }
  void loadHome().catch((error) => {
    if (isClosing()) return;
    crashLog.record('Loading the app window', error);
    dialog.showErrorBox('闪控无法启动', '无法读取本机的闪控首页。请重新安装闪控，或将便携版完整解压到本地文件夹后再启动。\n\n' + error.message);
    app.quit();
  });
}

const primaryInstance = app.requestSingleInstanceLock({ startedAtLogin });
if (!primaryInstance) app.quit();
app.on('second-instance', (_event, args, _directory, data) => {
  if (data?.startedAtLogin || args.includes(loginArgument) || keepHostWindowHidden) return;
  startInTray = false;
  showWindow();
  window?.focus();
});
app.on('child-process-gone', (_event, details) => {
  if (!quitting && details.reason !== 'clean-exit') {
    crashLog.record('Electron ' + details.type, details.reason + ' (' + details.exitCode + ')');
  }
});

if (primaryInstance) app.whenReady().then(async () => {
  // The same Run entry may already point to the launcher or directly to the app.
  if (!win7 && app.isPackaged && !app.getLoginItemSettings(loginItemOptions).openAtLogin) {
    const legacyOptions = loginLauncherOptions.path ? [loginLauncherOptions, {}] : [{}];
    for (const options of legacyOptions) {
      const previous = app.getLoginItemSettings(options);
      if (!previous.openAtLogin) continue;
      const entry = previous.launchItems.find(item => item.scope === 'user' && item.args.length === 0);
      app.setLoginItemSettings({ ...loginItemOptions, openAtLogin: true, enabled: entry?.enabled ?? true });
      break;
    }
  }
  void lanPaths([]);
  try {
    const saved = JSON.parse(await readFile(preferencesPath(), 'utf8'));
    // Older versions saved 'minimize' even when the user only changed unrelated settings.
    if (closeActions.includes(saved.closeAction)) preferences.closeAction = saved.closeAction;
    else if (saved.closeAction === undefined && saved.closeToTray === true) preferences.closeAction = 'tray';
    for (const option of ['keepAwake', 'allowPower', 'lockAfterRemote', 'privacyOnConnect', 'showSessionPopup']) {
      if (win7 && option === 'privacyOnConnect') continue;
      if (typeof saved[option] === 'boolean') preferences[option] = saved[option];
    }
    if (typeof saved.downloadDirectory === 'string') preferences.downloadDirectory = saved.downloadDirectory;
    if (validNetworkProxy(saved.networkProxy)) preferences.networkProxy = saved.networkProxy;
  } catch { /* Start with the default settings. */ }
  try {
    const path = privacyBackgroundPath();
    const info = await stat(path);
    if (info.isFile() && info.size <= privacyBackgroundMaxBytes) {
      const bytes = await readFile(path);
      if (bytes.length <= privacyBackgroundMaxBytes && !nativeImage.createFromBuffer(bytes).isEmpty()) privacyBackground = bytes;
    }
  } catch { /* The default background is available without a local image. */ }
  try { crashLog.prune(); } catch { /* Continue with diagnostics unavailable. */ }
  try { await applyNetworkProxy(preferences.networkProxy); }
  catch (error) {
    crashLog.record('Applying network proxy on startup', error);
    await applyNetworkProxy('').catch(() => {});
  }
  applyKeepAwake();
  nativeTheme.on('updated', syncWindowAppearance);
  const headers = { 'Content-Security-Policy': csp, 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };
  if (win7) registerClient(protocol, clientRoot, headers);
  else protocol.registerSource('flash', {
    routes: [{ match: { host: 'app' }, source: { type: 'directory', root: clientRoot, headers } }],
  });
  const permits = (contents, permission, requestingOrigin, details) =>
    contents === window?.webContents && isAppOrigin(requestingOrigin) && details.isMainFrame && appPermissions.has(permission);
  session.defaultSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) => {
    // Chromium consults audio-capture status before gathering ICE candidates
    // on non-default adapters. Actual media requests still go through permits().
    if (permission === 'media' && details.mediaType === 'audio') {
      return contents === window?.webContents && details.isMainFrame && isAppOrigin(requestingOrigin) &&
        Boolean(viewerScope || captureGrant?.expires > Date.now() || approved);
    }
    return permits(contents, permission, requestingOrigin, details);
  });
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(permits(contents, permission, details.requestingUrl, details)));
  registerBridge();

  for (const signal of ['suspend', 'lock-screen', 'shutdown']) {
    powerMonitor.on(signal, () => {
      const inUse = captureGrant || approved;
      stopCapture(inUse ? '本机已锁定或休眠，共享已结束。' : undefined);
    });
  }
  function displayConfigChanged() {
    if (!approved || changingScreens) return;
    screenAnnotation.clear();
    if ((!curtains.size || (virtualId !== undefined && Date.now() < settleDisplaysUntil)) &&
        orderedDisplays().some(d => d.id === displayId)) {
      try { setCapturedDisplay(displayId); return; } catch { /* Display disappeared during enumeration. */ }
    }
    stopCapture('显示器配置已变化，共享已结束。');
  }
  for (const eventName of ['display-added', 'display-removed']) screen.on(eventName, displayConfigChanged);
  screen.on('display-metrics-changed', (_event, _display, metrics) => {
    if (metrics.some(metric => ['bounds', 'scaleFactor', 'rotation'].includes(metric))) displayConfigChanged();
  });
  for (const eventName of ['display-added', 'display-removed', 'display-metrics-changed']) {
    screen.on(eventName, () => {
      if (remoteNotice && !remoteNotice.isDestroyed()) positionRemoteNotice(remoteNotice);
    });
  }

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: '闪控', submenu: [{ label: '结束共享', click: stopLocally }, { label: '退出', role: 'quit' }] },
  ]));
  openWindow();
  updateTray();
}).catch(error => {
  crashLog.record('Application startup', error);
  dialog.showErrorBox('闪控无法启动', '启动时发生异常。可在资源管理器查看日志：\n' + join(app.getPath('userData'), 'crash-logs'));
  app.quit();
});

app.on('before-quit', (event) => {
  quitting = true;
  clearViewerSession();
  if (approved) stopCapture();
  if (displayCleanup) {
    event.preventDefault();
    void displayCleanup.then(() => app.quit());
    return;
  }
  closeSignalingRoute?.();
});
app.on('window-all-closed', () => app.quit());
