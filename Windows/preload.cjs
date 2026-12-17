'use strict';

const { contextBridge, ipcRenderer, sharedTexture } = require('electron');
const win7 = process.versions.electron.startsWith('22.');

const gpuCapture = process.argv?.includes('--use-wgc-capture') &&
  typeof sharedTexture?.setSharedTextureReceiver === 'function';
if (gpuCapture) sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture: texture }, token) => {
  let frame;
  try {
    frame = texture.getVideoFrame();
    window.postMessage({ type: 'flash-gpu-frame', token, frame }, window.origin, [frame]);
  } catch (error) {
    frame?.close();
    throw error;
  } finally {
    texture.release();
  }
});

contextBridge.exposeInMainWorld('flashNative', {
  platform: 'windows',
  startHevc: win7 ? undefined : (...args) => ipcRenderer.invoke('hevc:start', ...args),
  encodeHevc: (id, pixels) => ipcRenderer.invoke('hevc:frame', id, pixels),
  onHevcEncoded(callback) {
    const listener = (_event, id, unit) => callback(id, unit);
    ipcRenderer.on('hevc:encoded', listener);
    return () => ipcRenderer.removeListener('hevc:encoded', listener);
  },
  stopHevc: id => ipcRenderer.send('hevc:stop', id),
  lanPaths: peers => ipcRenderer.invoke('network:lan-paths', peers),
  lockedRemoteDesktop: () => ipcRenderer.invoke('rdp:locked-offer'),
  localRemoteDesktopTarget: offer => ipcRenderer.invoke('rdp:local-target', offer),
  openRemoteDesktop: target => ipcRenderer.invoke('rdp:open', target),
  stunFallbackUrls: (url, servers) => ipcRenderer.invoke('network:stun-fallback', url, servers),
  viewerKeys: enabled => ipcRenderer.send('viewer:keys', enabled === true),
  setViewerSession: enabled => ipcRenderer.send('viewer:session', enabled === true),
  setViewerClipboard: enabled => ipcRenderer.send('viewer:clipboard', enabled === true),
  onWindowCloseRequest: callback => ipcRenderer.on('window:close-request', () => callback()),
  respondToWindowClose: accepted => ipcRenderer.send('window:close-response', accepted === true),
  onViewerKey: callback => ipcRenderer.on('viewer:key', (_event, action, code) => callback(action, code)),
  capabilities: Object.freeze({ host: true, cameraCapture: true, keyboard: true, touch: !win7, terminal: !win7 }),
  virtualDesktop: win7 ? undefined : (action, index, revision) => ipcRenderer.invoke('capture:virtual-desktop', action, index, revision),
  getPreferences: () => ipcRenderer.invoke('preferences:get'),
  deviceIdentity: (scope, candidate, replaceId) => ipcRenderer.invoke('device:identity', scope, candidate, replaceId),
  localPreview: () => ipcRenderer.invoke('device:local-preview'),
  screenMode: win7 ? undefined : mode => ipcRenderer.invoke('capture:screen-mode', mode),
  getVersion: () => ipcRenderer.invoke('app:version'),
  checkUpdates: () => ipcRenderer.invoke('updates:check'),
  installUpdate: version => {
    if (!navigator.userActivation?.isActive) throw new Error('请在本机操作。');
    return ipcRenderer.invoke('updates:install', version);
  },
  cancelUpdate: () => ipcRenderer.send('updates:cancel'),
  onUpdateProgress(callback) {
    ipcRenderer.on('updates:progress', (_event, source, percent, bytes) => callback(source, percent, bytes));
  },
  getDefaultServer: () => ipcRenderer.invoke('app:signal-url'),
  getLocalDeviceName: () => ipcRenderer.invoke('device:local-name'),
  getDeviceDetails: () => ipcRenderer.invoke('device:details'),
  launchRemoteApp: win7 ? undefined : (id) => ipcRenderer.invoke('capture:launch-app', id),
  setPreference: (key, value) => ipcRenderer.invoke('preferences:set', key, value),
  selectPrivacyBackground: reset => {
    if (!navigator.userActivation?.isActive) throw new Error('请在本机操作。');
    return ipcRenderer.invoke('preferences:privacy-background', reset === true);
  },
  selectDownloadDirectory: (open) => ipcRenderer.invoke('preferences:directory', open === true),
  wakeDevice: (mac) => ipcRenderer.invoke('device:wake', mac),
  setMiniWindow: (enabled, opacity) => ipcRenderer.invoke('window:mini', enabled, opacity),
  saveFile: (name, bytes) => ipcRenderer.invoke('file:save', name, bytes),
  browseFiles: (parts, page) => ipcRenderer.invoke('file:browse', parts, page),
  readSharedFile: parts => ipcRenderer.invoke('file:read-shared', parts),
  sourceChunk: (token, offset, length) => ipcRenderer.invoke('file:source-chunk', token, offset, length),
  closeSource: token => ipcRenderer.invoke('file:close-source', token),
  beginReceive: (id, name, size) => ipcRenderer.invoke('file:begin', id, name, size),
  writeReceive: (id, bytes) => ipcRenderer.invoke('file:write', id, bytes),
  finishReceive: id => ipcRenderer.invoke('file:finish', id),
  abortReceive: id => ipcRenderer.invoke('file:abort', id),
  selectFileForPeer: () => ipcRenderer.invoke('file:select-for-peer'),
  openTerminal: win7 ? undefined : (id, name, size) => ipcRenderer.invoke('terminal:open', id, name, size),
  writeTerminal: (id, text) => ipcRenderer.send('terminal:write', id, text),
  resizeTerminal: (id, cols, rows) => ipcRenderer.send('terminal:resize', id, cols, rows),
  closeTerminal: id => ipcRenderer.send('terminal:close', id),
  onTerminalEvent(callback) {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('terminal:event', listener);
    return () => ipcRenderer.removeListener('terminal:event', listener);
  },
  openTerminalWindow: (id, name) => ipcRenderer.invoke('viewer-terminal:open', id, name),
  writeTerminalWindow: (id, text) => ipcRenderer.send('viewer-terminal:write', id, text),
  closeTerminalWindow: id => ipcRenderer.send('viewer-terminal:close', id),
  onTerminalWindowEvent(callback) {
    ipcRenderer.on('viewer-terminal:event', (_event, message) => callback(message));
  },
  setAppearance: (value) => ipcRenderer.invoke('appearance:apply', value),
  prepareCapture: (allowControl, sameAccount) => {
    if (sameAccount !== true && !navigator.userActivation?.isActive) {
      throw new Error('请在本机确认远程协助。');
    }
    return ipcRenderer.invoke('capture:prepare', allowControl === true, sameAccount === true);
  },
  setShareState: (active, _control, cursorShapes) => ipcRenderer.invoke('capture:state', active === true, cursorShapes === true),
  onHostCursorShape(callback) {
    const listener = (_event, shape) => callback(shape);
    ipcRenderer.on('capture:cursor-shape', listener);
    return () => ipcRenderer.removeListener('capture:cursor-shape', listener);
  },
  privacyState: () => ipcRenderer.invoke('capture:privacy-state'),
  supportsScreenAnnotation: () => ipcRenderer.invoke('capture:annotation-supported'),
  paintScreenAnnotation: (action, points) => ipcRenderer.send('capture:annotation', { action, points }),
  shareConnected: (name, viewOnly) => ipcRenderer.invoke('capture:connected', name, viewOnly === true),
  reportViewerMode: viewOnly => ipcRenderer.send('capture:viewer-mode', viewOnly === true),
  devicePower: (action) => ipcRenderer.invoke('capture:power', action),
  getDisplayCount: () => ipcRenderer.invoke('capture:displays'),
  captureSourceSize: source => ipcRenderer.invoke('capture:source-size', source),
  compatibilityPacing: true,
  gpuFrame: gpuCapture ? (source, owner, resolution, rate, allowUnchanged, token, timestamp, cursor) =>
    ipcRenderer.invoke('capture:gpu-frame', source, owner, resolution, rate, allowUnchanged === true, token, timestamp, cursor === true) : undefined,
  stopGpuCapture: (source, owner) => ipcRenderer.invoke('capture:gpu-stop', source, owner),
  compatibilityFrame: (source, resolution, cursor, raw, framerate, allowUnchanged) =>
    ipcRenderer.invoke('capture:compat-frame', source, resolution, cursor === true, raw === true, framerate, allowUnchanged === true),
  prepareDisplay: (index, sameDisplay) => ipcRenderer.invoke('capture:display-prepare', index, sameDisplay === true),
  finishDisplay: (apply) => ipcRenderer.invoke('capture:display-finish', apply === true),
  stopCapture: () => ipcRenderer.invoke('capture:stop'),
  startSystemAudio: () => ipcRenderer.invoke('capture:audio-start'),
  stopSystemAudio: () => ipcRenderer.send('capture:audio-stop'),
  hostAudioMute: muted => ipcRenderer.invoke('capture:audio-output-mute', muted),
  onSystemAudio(callback) {
    const listener = (_event, bytes) => callback(bytes);
    ipcRenderer.on('capture:audio-data', listener);
    return () => ipcRenderer.removeListener('capture:audio-data', listener);
  },
  input: (event) => ipcRenderer.send('capture:input', event),
  readPasteText: () => ipcRenderer.invoke('clipboard:paste-text'),
  readHostClipboard: previous => ipcRenderer.invoke('clipboard:host-text', previous),
  receiveClipboard: (text, paste) => ipcRenderer.invoke('clipboard:receive-text', text, paste === true),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  clipboardInvitation: () => ipcRenderer.invoke('clipboard:invitation'),
  getNetworkProxy: () => ipcRenderer.invoke('preferences:proxy-get'),
  setNetworkProxy: value => ipcRenderer.invoke('preferences:proxy-set', value),
  showCrashLogs: () => ipcRenderer.invoke('app:crash-logs'),
  clipboardState: role => ipcRenderer.invoke('clipboard:state', role),
  clipboardSelection: (role, allowFiles, rich, defer) => ipcRenderer.invoke('clipboard:selection', role, allowFiles === true, rich === true, defer === true),
  clipboardSourceActivate: (role, token) => ipcRenderer.invoke('clipboard:source-activate', role, token),
  onClipboardVirtualPaste: callback => {
    const listener = (_event, token) => callback(token);
    ipcRenderer.on('clipboard:virtual-paste', listener);
    return () => ipcRenderer.removeListener('clipboard:virtual-paste', listener);
  },
  onClipboardCancelled: callback => {
    const listener = (_event, role, id) => callback(role, id);
    ipcRenderer.on('clipboard:cancelled', listener);
    return () => ipcRenderer.removeListener('clipboard:cancelled', listener);
  },
  clipboardVirtualReject: token => ipcRenderer.send('clipboard:virtual-reject', token),
  clipboardSourceRead: (role, token, offset, length) => ipcRenderer.invoke('clipboard:source-read', role, token, offset, length),
  clipboardSourceClose: (role, token) => ipcRenderer.invoke('clipboard:source-close', role, token),
  clipboardBatchOpen: (role, id, size, metadata, stamp, name) => ipcRenderer.invoke('clipboard:batch-open', role, id, size, metadata, stamp, name),
  clipboardBatchWrite: (role, id, bytes) => ipcRenderer.invoke('clipboard:batch-write', role, id, bytes),
  clipboardBatchFinish: (role, id) => ipcRenderer.invoke('clipboard:batch-finish', role, id),
  clipboardBatchAbort: (role, id) => ipcRenderer.invoke('clipboard:batch-abort', role, id),
  clipboardPutText: (role, text, stamp) => ipcRenderer.invoke('clipboard:put-text', role, text, stamp),
  clipboardSyncText: text => ipcRenderer.invoke('clipboard:put-text', 'host', text, undefined, false),
  clipboardPasteNative: () => ipcRenderer.invoke('clipboard:paste-native'),
  onCaptureStopped(callback) {
    const listener = (_event, reason) => callback(reason);
    ipcRenderer.on('capture:stopped', listener);
    return () => ipcRenderer.removeListener('capture:stopped', listener);
  },
});
