(() => {
  'use strict';

  let bridge;
  let captureKeyboard = false;
  let formFactor;
  let captureAudio = false;
  const playbackListeners = new Set();
  let allowLoopbackWs = false;
  let nextId = 1;
  const pending = new Map();
  const channelReady = new Promise((resolve) => {
    function attach(event) {
      if (!['shankong-android-channel', 'shankong-android-channel-debug'].includes(event.data)
          || event.ports.length !== 1) return;
      window.removeEventListener('message', attach);
      allowLoopbackWs = event.data === 'shankong-android-channel-debug';
      bridge = event.ports[0];
      bridge.onmessage = receive;
      resolve();
    }
    window.addEventListener('message', attach);
  });

  function receive(event) {
    const message = JSON.parse(event.data);
    if (message.type === 'update-progress') {
      window.dispatchEvent(new CustomEvent('flash-update-progress', { detail: message }));
      return;
    }
    if (message.type === 'capture-frame') {
      try { window.dispatchEvent(new CustomEvent('flash-frame', { detail: message })); }
      finally { send({ method: 'captureFrameAccepted', session: message.session }); }
      return;
    }
    if (message.type === 'capture-audio') {
      try {
        if (playbackListeners.size) {
          const data = Uint8Array.fromBase64 ? Uint8Array.fromBase64(message.data) :
            Uint8Array.from(atob(message.data), value => value.charCodeAt(0));
          for (const listener of playbackListeners) listener(data);
        }
      } finally { send({ method: 'captureAudioAccepted', session: message.session }); }
      return;
    }
    if (message.type === 'capture-ended') {
      window.dispatchEvent(new CustomEvent('flash-capture-ended', { detail: message }));
      return;
    }
    if (message.type === 'viewer-clipboard-text') {
      window.dispatchEvent(new CustomEvent('flash-viewer-clipboard-text', { detail: message.text }));
      return;
    }
    if (message.type === 'appearance') {
      formFactor = message.formFactor;
      window.dispatchEvent(new CustomEvent('flash-appearance', { detail: { mode: message.mode, dark: message.dark } }));
      return;
    }
    if (message.type === 'picture-in-picture') {
      window.dispatchEvent(new CustomEvent('flash-picture-in-picture', { detail: message.active }));
      return;
    }
    if (message.type === 'back') {
      const handled = !window.dispatchEvent(new Event('flash-android-back', { cancelable: true }));
      if (!handled) void request('backgroundApp').catch(() => {});
      return;
    }
    if (message.type === 'reply') {
      const request = pending.get(message.id);
      if (!request) return;
      pending.delete(message.id);
      window.clearTimeout(request.timeout);
      if (message.error) request.reject(new Error(message.error));
      else request.resolve(message.value);
    }
  }

  function send(message) {
    bridge.postMessage(JSON.stringify(message));
  }

  async function request(method, args = {}, timeoutMs = 8000) {
    if (!bridge) {
      let timeout;
      try {
        await Promise.race([channelReady, new Promise((_, reject) => {
          timeout = window.setTimeout(() => reject(new Error('Android 连接组件未准备好，请更新系统 WebView。')), 8000);
        })]);
      } finally {
        window.clearTimeout(timeout);
      }
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timeout = timeoutMs ? window.setTimeout(() => {
        pending.delete(id);
        reject(new Error('Android 操作超时。'));
      }, timeoutMs) : null;
      pending.set(id, { resolve, reject, timeout });
      try {
        send({ id, method, ...args });
      } catch (error) {
        pending.delete(id);
        window.clearTimeout(timeout);
        reject(error);
      }
    });
  }

  let sinkId;
  async function beginReceive(id, name, size) {
    if (sinkId) throw new Error('另一个文件正在保存。');
    sinkId = id;
    try { await request('beginFileSave', { name, size }); }
    catch (error) { if (sinkId === id) sinkId = null; throw error; }
  }
  async function writeReceive(id, buffer) {
    if (sinkId !== id) throw new Error('传输已结束。');
    const bytes = new Uint8Array(buffer);
    const data = btoa(String.fromCharCode(...bytes));
    await request('writeFileChunk', { data });
  }
  async function finishReceive(id) {
    if (sinkId !== id) return false;
    try { return await request('finishFileSave', {}, 0); }
    finally { if (sinkId === id) sinkId = null; }
  }
  async function abortReceive(id) {
    if (sinkId !== id) return;
    try { await request('cancelFileSave'); }
    finally { if (sinkId === id) sinkId = null; }
  }
  async function saveFile(name, buffer) {
    const id = crypto.randomUUID();
    await beginReceive(id, name, buffer.byteLength);
    try {
      for (let pos = 0; pos < buffer.byteLength; pos += 16384) await writeReceive(id, buffer.slice(pos, pos + 16384));
      return await finishReceive(id);
    } catch (error) { await abortReceive(id); throw error; }
  }

  let legacyCopy;
  const clipboardState = () => request('clipboardState');
  const readPasteText = () => request('readClipboardText');
  const putClipboardText = (text, stamp) => request('putClipboardText', { text, stamp });

  function setViewerClipboard(enabled, sync = false) {
    if (!enabled) legacyCopy = undefined;
    void request('setViewerClipboard', { enabled: enabled === true, sync: sync === true }).catch(() => {});
  }

  async function prepareLegacyCopy() {
    const selection = { expires: Date.now() + 3000 };
    legacyCopy = selection;
    try {
      selection.stamp = await clipboardState();
      return legacyCopy === selection && Date.now() <= selection.expires;
    } catch (error) {
      if (legacyCopy === selection) legacyCopy = undefined;
      throw error;
    }
  }

  async function receiveClipboard(text) {
    const selection = legacyCopy;
    legacyCopy = undefined;
    if (selection?.stamp && Date.now() <= selection.expires) {
      await putClipboardText(text, selection.stamp);
    }
  }

  Object.defineProperty(window, 'flashNative', {
    value: Object.freeze({
      platform: 'android',
      get formFactor() { return formFactor; },
      capabilities: Object.freeze({
        host: true,
        cameraCapture: false,
        get keyboard() { return captureKeyboard; },
        clipboardFiles: false,
        clipboardRich: false,
        get allowLoopbackWs() { return allowLoopbackWs; },
      }),
      showRemoteKeyboard: () => request('showRemoteKeyboard'),
      accessibilityReady: () => request('accessibilityReady'),
      openAccessibility: () => request('openAccessibility'),
      async prepareCapture(control, _sameAccount, playbackAudio) {
        const source = await request('prepareCapture', { control, playbackAudio }, 0);
        captureKeyboard = source.keyboard === true;
        captureAudio = source.playbackAudio === true;
        return source.id;
      },
      startSystemAudio: () => captureAudio,
      stopSystemAudio() {
        captureAudio = false;
        if (bridge) send({ method: 'stopCaptureAudio' });
      },
      onSystemAudio(listener) {
        playbackListeners.add(listener);
        return () => playbackListeners.delete(listener);
      },
      setShareState: active => request('setShareState', { active }),
      stopCapture() {
        captureKeyboard = false;
        captureAudio = false;
        return request('stopCapture');
      },
      input(input) { if (bridge) send({ method: 'captureInput', input }); },
      supportsScreenAnnotation: () => request('screenAnnotationSupported'),
      paintScreenAnnotation(action, points) { if (bridge) send({ method: 'screenAnnotation', action, points }); },
      captureFramePacing(constrained) { if (bridge) send({ method: 'captureFramePacing', constrained }); },
      showCrashLogs: () => request('showCrashLogs'),
      getNetworkProxy: () => request('getNetworkProxy'),
      setNetworkProxy: value => request('setNetworkProxy', { value }),
      setViewerMode: (viewing, immersive, landscape) => request('setViewerMode', { viewing, immersive, landscape }),
      setTerminalMode: (open) => request('setTerminalMode', { open }),
      setViewerSession: active => { if (!active) setViewerClipboard(false); },
      setViewerClipboard,
      enterPictureInPicture: () => request('enterPictureInPicture'),
      flipViewer: () => request('flipViewer'),
      deviceIdentity: (scope, candidate, replaceId) => request('deviceIdentity', { scope, candidate, replaceId }),
      getVersion: () => request('getVersion'),
      checkUpdate: () => request('checkUpdate', {}, 0),
      downloadUpdate: version => request('downloadUpdate', { version }, 0),
      installUpdate: () => request('installUpdate', {}, 0),
      cancelUpdate: () => request('cancelUpdate'),
      getDefaultServer: () => request('getDefaultServer'),
      getDeviceDetails: () => request('getDeviceDetails'),
      lanPaths: peers => request('lanPaths', { peers: Array.isArray(peers) ? peers.slice(0, 32) : [] }, 1200).catch(() => null),
      wakeDevice: mac => request('wakeDevice', { mac }),
      saveFile, beginReceive, writeReceive, finishReceive, abortReceive,
      setAppearance: mode => request('setAppearance', { mode }),
      copyText: (text) => request('copyText', { text }),
      clipboardState,
      clipboardSelection: async role => ({ text: await (role === 'host' ? request('copyCaptureText') : readPasteText()) }),
      clipboardPutText: (role, text, stamp) => role === 'host' ? request('pasteCaptureText', { text }) : putClipboardText(text, stamp),
      clipboardPasteNative: () => request('pasteCaptureText'),
      prepareLegacyCopy,
      readPasteText,
      receiveClipboard,
    }),
  });
})();
