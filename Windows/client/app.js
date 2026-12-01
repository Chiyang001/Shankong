(async () => {
  const $ = id => document.getElementById(id);
  const native = window.flashNative || { capabilities: { host: false } };
  const settings = $('settings-dialog');
  const approval = $('approval-dialog');
  const remote = $('remote');
  const stage = $('stage');
  const stageMessage = $('stage-message');
  const waitingForPicture = stageMessage.textContent;
  const recovery = document.createElement('div');
  recovery.className = 'stage-recovery';
  recovery.setAttribute('role', 'status');
  stage.append(recovery);
  const video = $('remote-video');
  const canvas = $('remote-canvas');
  const canvasContext = canvas.getContext('2d', { alpha: false });
  const controls = new Map();
  const clipboardKeys = new Set();
  const canHost = native.platform === 'windows' && native.capabilities.host;
  let serverUrl = '';
  let accounts;
  let desktop;
  let android;
  let active = null;
  let statusPage = 'assist';
  let preparingInvite = false;
  let toastTimer;
  let gestureMode = false;
  let secondary = false;
  let lastTouchTap;
  let viewOnly = false;
  const terminalUi = canHost ? globalThis.FlashTerminalUi?.setup({
    canOperate: () => Boolean(active?.control && active.phase?.connected && !viewOnly),
    toast,
    onIdle: () => {
      if (active?.deviceTool === 'terminal') active.close('你已退出终端。');
    },
  }) : null;
  let lastMove = 0;
  let rendering = false;
  let frameVersion = 0;
  let pendingFrame = null;
  const landscapeViewer = native.platform === 'android' ? matchMedia('(orientation: landscape)') : null;

  try {
    const saved = localStorage.getItem('flash.serverUrl');
    // Android learns whether this is a debug build when its native bridge attaches.
    if (native.platform === 'android' && saved?.startsWith('ws:')) await native.getVersion();
    if (saved) serverUrl = FlashServer.parseServer(saved, native);
  } catch { /* Use the default address if saved settings cannot be read. */ }
  if (!serverUrl) {
    try {
      const defaultServer = await native.getDefaultServer?.();
      if (defaultServer) serverUrl = FlashServer.parseServer(defaultServer, native);
    } catch { /* The user can configure the server in Settings. */ }
  }

  function setStatus(title, detail, state = '') {
    $('status-title').textContent = title;
    $('status-detail').textContent = detail;
    $('status-title').closest('.session-strip').dataset.state = state;
    desktop?.showSessionStatus(statusPage, active?.role);
  }

  function updateServerLabel(online = false) {
    $('server-dot').dataset.state = online ? 'online' : '';
    $('server-label').textContent = online ? '信令已连接' : (serverUrl ? '信令设置' : '服务器设置');
  }

  function toast(message) {
    clearTimeout(toastTimer);
    $('toast').textContent = message;
    $('toast').hidden = false;
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2300);
  }

  function showSettings() {
    if (desktop) { desktop.showView('settings'); return; }
    $('server-error').hidden = true;
    $('server-url').value = serverUrl;
    if (!settings.open) settings.showModal();
  }

  function requireServer() {
    if (serverUrl) return true;
    showSettings();
    $('server-url').focus();
    toast('请先设置信令服务器地址');
    return false;
  }

  function setLocked(locked) {
    $('create-button').disabled = locked || !canHost || desktop?.allowsIncoming('assist') === false;
    $('join-button').disabled = locked;
    $('join-code').disabled = locked;
    $('settings-button').disabled = locked;
    $('server-url').disabled = locked;
    $('settings-form').querySelector('[type="submit"]').disabled = locked;
    $('stop-home').hidden = !locked;
    accounts?.update();
  }

  let frameCheck, firstFrameCheck;
  function watchFirstFrame(session) {
    clearTimeout(firstFrameCheck);
    const phase = session.phase, stream = video.srcObject;
    if (!phase?.connected || !stream || video.readyState >= 2) return;
    firstFrameCheck = setTimeout(() => {
      const channel = phase.controlChannel;
      if (active !== session || session.phase !== phase || video.srcObject !== stream || video.readyState >= 2 ||
          (session.capturePath !== 'native' && !phase.rtpHevc) || channel?.readyState !== 'open') return;
      try { channel.send(JSON.stringify({ type: 'refresh-video', reason: 'no-first-frame' })); }
      catch { /* The session has ended. */ }
    }, phase.rtpHevc ? 4000 : 2500);
  }

  function checkFrameAfterClick() {
    if (video.hidden || frameCheck || !active?.phase?.connected || active.capturePath === 'native') return;
    const session = active, phase = active.phase, stream = video.srcObject;
    const frames = video.getVideoPlaybackQuality().totalVideoFrames;
    frameCheck = setTimeout(() => {
      frameCheck = null;
      if (active !== session || session.phase !== phase || !phase.connected || remote.hidden ||
          document.hidden || video.srcObject !== stream) return;
      if (video.paused) void video.play().catch(() => {});
      if (video.getVideoPlaybackQuality().totalVideoFrames !== frames) return;
      if (phase.controlChannel?.readyState === 'open') {
        try { phase.controlChannel.send(JSON.stringify({ type: 'refresh-video' })); } catch { /* Session ended. */ }
      }
    }, 2500);
  }

  function clearPicture() {
    clearTimeout(frameCheck);
    clearTimeout(firstFrameCheck);
    frameCheck = null;
    firstFrameCheck = null;
    frameVersion++;
    pendingFrame = null;
    video.srcObject = null;
    video.hidden = canvas.hidden = true;
    recovery.textContent = '';
    stageMessage.textContent = waitingForPicture;
    stageMessage.hidden = false;
  }

  function revealVideo() {
    if (remote.hidden || !video.srcObject || !video.videoWidth || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    if (desktop && active?.control && !viewOnly && !active.phase?.connected) {
      stageMessage.textContent = '正在连接远程操作通道…';
      stageMessage.hidden = false;
      return;
    }
    video.hidden = false;
    stageMessage.hidden = true;
  }

  function showRemote(show) {
    $('home').hidden = show;
    remote.hidden = !show;
    if (!show) native.viewerKeys?.(false);
    document.body.classList.toggle('viewing', show);
    if (show) {
      if (active?.control && !viewOnly) stage.focus({ preventScroll: true });
      revealVideo();
      void drawFrame();
      return;
    }
    desktop?.closeRemote();
    viewOnly = false;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    $('key-bar').hidden = true;
    $('keys-button').setAttribute('aria-expanded', 'false');
    setSecondary(false);
    android?.resetZoom();
    clearPicture();
  }

  function handle(session, type, data) {
    if (active !== session) return;
    switch (type) {
      case 'created':
        updateServerLabel(true);
        if (session.pairing) {
          setStatus('收到同账号连接请求', '正在建立连接。', 'working');
        } else {
          $('invite-code').textContent = session.invite.code;
          $('code-area').hidden = false;
          setStatus('正在等待对方', '将邀请码发给需要连接的人。', 'working');
        }
        break;
      case 'joined':
        updateServerLabel(true);
        if (session.pairing) setStatus('正在连接电脑', '正在建立连接。', 'working');
        else setStatus('已发出请求', '正在等待对方确认共享。', 'working');
        break;
      case 'request':
        if (settings.open) settings.close();
        if (session.pairing?.type === 'accept-device') {
          if (desktop && !desktop.allowsIncoming('account')) { void session.reject(); break; }
          desktop?.showHostDevice();
          void session.approve(true);
          break;
        }
        if (desktop && !desktop.allowsIncoming('assist')) { void session.reject(); break; }
        $('code-area').hidden = true;
        setStatus('收到协助请求', '请确认共享方式。', 'working');
        approval.showModal();
        break;
      case 'preparing':
        setStatus('正在启动共享', '正在读取本机主显示器。', 'working');
        break;
      case 'accepted':
        stage.classList.toggle('captured-cursor', !!session.cursorInVideo);
        $('permission-label').textContent = data.control ? '可控制' : '仅查看';
        $('right-click').hidden = !data.keyboard;
        $('keys-button').hidden = !data.keyboard;
        if (session.startViewOnly && data.control) setViewOnly(true);
        if (session.deviceTool !== 'terminal' && !globalThis.FlashAndroidTools?.prefersToolView(session)) showRemote(true);
        desktop?.openRemote(session);
        break;
      case 'capture-state':
        stage.classList.toggle('captured-cursor', !!session.cursorInVideo);
        break;
      case 'route':
      case 'interrupted': {
        clearTimeout(session.toolTimer);
        releaseInputs();
        desktop?.virtualDesktopChanged({});
        desktop?.syncScreenModes();
        const text = type === 'interrupted' ? '网络波动，正在恢复 P2P 连接…' : '正在尝试 P2P 直连…';
        $('route-label').dataset.connected = 'false';
        if (type === 'route' || !desktop) $('route-label').textContent = text;
        if (type === 'route') {
          clearPicture();
          stageMessage.textContent = text;
        } else {
          stageMessage.hidden = true;
          recovery.textContent = text;
        }
        setStatus(text, '正在与对端设备建立直连。', 'working');
        break;
      }
      case 'connected': {
        if (session.role === 'controller') native.setViewerClipboard?.(session.control && !viewOnly);
        syncViewerKeys();
        const route = 'P2P 直连';
        $('route-label').dataset.connected = 'true';
        $('route-label').textContent = route;
        recovery.textContent = '';
        stageMessage.hidden = !video.hidden || !canvas.hidden;
        stageMessage.textContent = '连接已建立，正在接收画面…';
        const controlling = session.control && !viewOnly;
        const detail = session.role === 'controller'
          ? (controlling ? '你可以查看并操作远程屏幕。' : '当前仅观看远程屏幕。')
          : (session.control ? '对方可以查看并操作屏幕。' : '对方仅可查看屏幕。');
        setStatus(`${session.role === 'controller' ? '已连接' : '共享中'} · ${route}`, detail, 'connected');
        revealVideo();
        if (session.role === 'controller') watchFirstFrame(session);
        desktop?.connected();
        if (session.deviceTool && !session.toolOpened) {
          clearTimeout(session.toolTimer);
          session.toolTimer = setTimeout(() => {
            if (active === session && !session.toolOpened) session.fail(session.deviceTool === 'terminal'
              ? '被控电脑的 PowerShell 终端不可用。' : '被控电脑的文件传输不可用。');
          }, 10000);
          openDeviceTool(session);
        }
        break;
      }
      case 'video':
        video.srcObject = data;
        video.play().catch(() => {});
        watchFirstFrame(session);
        break;
      case 'privacy-state':
        desktop?.syncPrivacy();
        break;
      case 'screen-mode':
        desktop?.screenModeChanged(data);
        break;
      case 'display':
        desktop?.displayChanged(data);
        break;
      case 'virtual-desktop':
        desktop?.virtualDesktopChanged(data);
        break;
      case 'power':
        desktop?.powerResult(data);
        break;
      case 'quality':
        desktop?.qualityChanged(data);
        break;
      case 'files':
        desktop?.fileEvent(session, data);
        if (data.type === 'ready' && session.deviceTool === 'files') {
          session.readyDeviceTool = session.phase?.files;
          openDeviceTool(session);
        }
        break;
      case 'clipboard-notice':
        toast(data);
        break;
      case 'terminal':
        terminalUi?.receive(session, data);
        if (data.type === 'ready' && session.deviceTool === 'terminal') {
          session.readyDeviceTool = session.phase?.terminal;
          openDeviceTool(session);
        }
        break;
      case 'frame':
        pendingFrame = data;
        drawFrame();
        break;
      case 'closed':
        clearTimeout(session.toolTimer);
        active = null;
        if (session.role === 'controller') native.setViewerSession?.(false);
        if (remoteClose?.open) remoteClose.close('cancel');
        terminalUi?.reset();
        if (approval.open) approval.close();
        $('route-label').dataset.connected = 'false';
        $('route-label').textContent = '正在连接';
        $('permission-label').textContent = '仅查看';
        releaseInputs();
        showRemote(false);
        $('code-area').hidden = true;
        $('invite-code').textContent = '';
        $('join-code').value = '';
        $('join-code').dispatchEvent(new Event('input'));
        setLocked(false);
        updateServerLabel();
        setStatus(data.error ? '连接未完成' : '会话结束', data.message, data.error ? 'error' : '');
        break;
    }
    if (native.platform === 'android') globalThis.FlashAndroidTools?.sessionEvent(session, type, data);
  }

  function openDeviceTool(session) {
    if (!desktop || !session.deviceTool || session.toolOpened || !session.phase?.connected) return;
    const terminal = session.deviceTool === 'terminal';
    const tool = terminal ? session.phase.terminal : session.phase.files;
    if (tool !== session.readyDeviceTool || !tool?.available) return;
    session.toolOpened = true;
    clearTimeout(session.toolTimer);
    if (terminal) void terminalUi?.open();
    else desktop.openFiles();
  }

  function begin(role, invite, pairing, deviceName, startViewOnly = false, quickLaunch, tool) {
    if (active || (role === 'host' && !canHost)) return false;
    statusPage = pairing ? 'devices' : 'assist';
    if (!window.isSecureContext || !crypto.subtle || !window.RTCPeerConnection || !window.PointerEvent) {
      setStatus('当前运行环境不支持远程连接', '请更新客户端或 Android 系统 WebView。', 'error');
      return false;
    }
    const session = new FlashSession({ url: serverUrl, invite, role, pairing, native, notify: (type, data) => handle(session, type, data) });
    session.deviceName = deviceName;
    session.startViewOnly = startViewOnly;
    session.quickLaunch = quickLaunch;
    session.deviceTool = tool;
    session.fileSharingAllowed = () => role === 'controller' ? !!globalThis.FlashFileTransfer
      : Boolean(desktop && (pairing || desktop.allowsIncoming('files')));
    session.audioSharingAllowed = () => desktop?.allowsIncoming('audio') === true;
    active = session;
    if (role === 'controller') native.setViewerSession?.(true);
    setLocked(true);
    setStatus('正在连接信令服务器', '正在建立加密会话。', 'working');
    session.connect();
    return true;
  }

  async function startAssistance(role) {
    if (active || preparingInvite || (role === 'host' && desktop && !desktop.allowsIncoming('assist')) || !requireServer()) return;
    preparingInvite = true;
    try {
      const invite = await (role === 'host'
        ? FlashCrypto.newAssistInvite()
        : FlashCrypto.parseAssistInvite($('join-code').value));
      begin(role, invite);
    } catch (error) {
      if (active) return;
      statusPage = 'assist';
      const invalidCode = role === 'controller' && error instanceof Error && error.message.startsWith('请输入');
      setStatus(invalidCode ? '邀请码有误' : '连接未完成',
        invalidCode ? error.message : '无法准备邀请码，请更新客户端后重试。', 'error');
    } finally {
      preparingInvite = false;
    }
  }

  async function drawFrame() {
    if (rendering || !pendingFrame || remote.hidden) return;
    rendering = true;
    const blob = pendingFrame;
    const version = frameVersion;
    pendingFrame = null;
    try {
      const bitmap = await createImageBitmap(blob);
      try {
        if (frameVersion === version && active && !remote.hidden && bitmap.width * bitmap.height <= 4000000) {
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
          }
          canvasContext.drawImage(bitmap, 0, 0);
          canvas.hidden = false;
          globalThis.FlashAndroidTools?.rememberPreview(canvas);
          stageMessage.hidden = true;
        }
      } finally { bitmap.close(); }
    } catch { /* A lost or invalid frame is replaced by the next frame. */ }
    finally {
      rendering = false;
      if (pendingFrame) drawFrame();
    }
  }

  function pictureBounds() {
    const source = !video.hidden ? [video.videoWidth, video.videoHeight] : (!canvas.hidden ? [canvas.width, canvas.height] : null);
    if (!source?.[0] || !source[1]) return null;
    const viewport = stage.getBoundingClientRect();
    if (!viewport.width || !viewport.height) return null;
    const fit = stage.classList.contains('android-fill') ? Math.max : Math.min;
    const scale = stage.classList.contains('actual-size') ? 1 : fit(viewport.width / source[0], viewport.height / source[1]);
    const width = source[0] * scale;
    const height = source[1] * scale;
    return { viewport, width, height, left: viewport.left + (viewport.width - width) / 2,
      top: viewport.top + (viewport.height - height) / 2 };
  }

  function position(event, insideOnly = false) {
    const picture = android ? android.imageBounds() : pictureBounds();
    if (!picture) return null;
    const x = (event.clientX - picture.left) / picture.width;
    const y = (event.clientY - picture.top) / picture.height;
    if (insideOnly && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
    return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
  }

  function canControlViewer() {
    return active?.role === 'controller' && active.control && active.phase?.connected && !viewOnly && !remote.hidden &&
      landscapeViewer?.matches !== false && !remote.classList.contains('android-picture-in-picture');
  }

  function sendInput(action, fields) {
    if (action !== 'reset' && !canControlViewer()) return;
    active?.sendInput({ action, ...fields });
    if (action === 'tap' || (action === 'up' && fields?.button === 0) || action === 'touchUp') checkFrameAfterClick();
  }

  function setViewOnly(enabled) {
    releaseInputs();
    setSecondary(false);
    viewOnly = enabled;
    if (active?.role === 'controller') native.setViewerClipboard?.(!enabled && active.control && active.phase?.connected);
    syncViewerKeys();
    active?.setClipboardViewing(enabled);
    const keyboard = !enabled && active?.keyboard;
    $('right-click').hidden = $('keys-button').hidden = !keyboard;
    if (!keyboard) {
      $('key-bar').hidden = true;
      $('keys-button').setAttribute('aria-expanded', 'false');
    }
    $('permission-label').textContent = enabled || !active?.control ? '仅查看' : '可控制';
  }

  function releaseInputs() {
    if (active?.role === 'controller' && active.control) sendInput('reset');
    for (const pointer of controls.values()) clearTimeout(pointer.hold);
    const pointers = [...controls.keys()];
    controls.clear();
    for (const id of pointers) if (stage.hasPointerCapture(id)) stage.releasePointerCapture(id);
    clipboardKeys.clear();
    gestureMode = false;
    lastTouchTap = undefined;
    setSecondary(false);
    android?.resetInput();
  }

  function setSecondary(enabled) {
    secondary = enabled;
    $('right-click').setAttribute('aria-pressed', String(enabled));
  }

  landscapeViewer?.addEventListener('change', releaseInputs);
  const delta = value => Math.max(-1800, Math.min(1800, value));
  const touchDragDistance = 6;

  function beginTouchDrag(pointer) {
    clearTimeout(pointer.hold);
    if (!pointer.tapPoint) return;
    const point = pointer.tapPoint;
    pointer.tapPoint = null;
    lastTouchTap = undefined;
    sendInput('down', { ...point, button: pointer.button });
  }

  function sendTouchTap(pointer, event) {
    const time = event.timeStamp;
    const previous = lastTouchTap;
    const interval = time - previous?.time;
    if (interval > 0 && interval <= 300 && Math.hypot(pointer.startX - previous.x, pointer.startY - previous.y) <= 12) {
      lastTouchTap = undefined;
      sendInput('tap', { ...previous.point, interval: Math.max(1, Math.round(interval)) });
    } else {
      lastTouchTap = { x: pointer.startX, y: pointer.startY, time, point: pointer.tapPoint };
      sendInput('tap', { ...pointer.tapPoint, interval: 0 });
    }
  }

  stage.addEventListener('pointerdown', event => {
    if (desktop && active?.phase?.connected && !active.control && !active.pairing) {
      toast('对方仅共享了画面。请重新连接，并在被控端选择「允许远程操控」。');
      return;
    }
    const point = position(event, true);
    if (!canControlViewer() || !point || ![0, 1, 2].includes(event.button)) return;
    event.preventDefault();
    stage.focus({ preventScroll: true });
    syncViewerKeys();
    stage.setPointerCapture(event.pointerId);
    const button = secondary ? 2 : event.button;
    const pointer = { button, startX: event.clientX, startY: event.clientY };
    controls.set(event.pointerId, pointer);
    if (controls.size > 1) {
      for (const item of controls.values()) clearTimeout(item.hold);
      lastTouchTap = undefined;
      if (!gestureMode) sendInput('reset');
      gestureMode = true;
      return;
    }
    if (native.platform === 'android' && event.pointerType === 'touch' && button === 0) {
      pointer.tapPoint = point;
      pointer.hold = setTimeout(() => beginTouchDrag(pointer), 300);
    } else {
      lastTouchTap = undefined;
      sendInput('down', { ...point, button });
    }
  });
  stage.addEventListener('pointermove', event => {
    if (!canControlViewer()) return;
    const pointer = controls.get(event.pointerId);
    const point = position(event, !pointer);
    const now = performance.now();
    if (!point) return;
    if (gestureMode && pointer) {
      if (now - lastMove < 12) return;
      lastMove = now;
      if (controls.size > 1 && event.pointerId === controls.keys().next().value) {
        sendInput('scroll', { ...point, deltaX: delta(pointer.startX - event.clientX), deltaY: delta(pointer.startY - event.clientY) });
        pointer.startX = event.clientX;
        pointer.startY = event.clientY;
      }
      return;
    }
    if (pointer?.tapPoint) {
      if (Math.hypot(event.clientX - pointer.startX, event.clientY - pointer.startY) < touchDragDistance) return;
      beginTouchDrag(pointer);
    }
    if (pointer || event.pointerType === 'mouse') sendInput('move', point);
  });
  stage.addEventListener('pointerup', event => {
    const pointer = controls.get(event.pointerId);
    if (!pointer) return;
    clearTimeout(pointer.hold);
    controls.delete(event.pointerId);
    const point = position(event);
    if (!gestureMode) {
      if (point && pointer.tapPoint &&
          Math.hypot(event.clientX - pointer.startX, event.clientY - pointer.startY) < touchDragDistance) {
        sendTouchTap(pointer, event);
      } else if (point) {
        beginTouchDrag(pointer);
        sendInput('up', { ...point, button: pointer.button });
      } else {
        lastTouchTap = undefined;
        sendInput('reset');
      }
    }
    if (!controls.size) gestureMode = false;
    setSecondary(false);
  });
  stage.addEventListener('pointercancel', releaseInputs);
  stage.addEventListener('lostpointercapture', event => { if (controls.has(event.pointerId)) releaseInputs(); });
  stage.addEventListener('contextmenu', event => event.preventDefault());
  stage.addEventListener('wheel', event => {
    const point = position(event, true);
    if (!canControlViewer() || !point) return;
    event.preventDefault();
    const scale = event.deltaMode === 0 ? 1 : (event.deltaMode === 1 ? 16 : 360);
    sendInput('scroll', { ...point, deltaX: delta(event.deltaX * scale), deltaY: delta(event.deltaY * scale) });
  }, { passive: false });
  function syncViewerKeys() {
    native.viewerKeys?.(!!(document.hasFocus() && document.activeElement === stage && !remote.hidden &&
      active?.role === 'controller' && active.keyboard && active.phase?.connected && !viewOnly));
  }
  stage.addEventListener('focus', syncViewerKeys);
  stage.addEventListener('blur', () => { native.viewerKeys?.(false); releaseInputs(); });
  window.addEventListener('focus', syncViewerKeys);
  native.onViewerKey?.((action, code) => {
    if (document.activeElement === stage && active?.keyboard && !viewOnly && !remote.hidden) sendInput(action, { code });
  });
  for (const [eventType, action] of [['keydown', 'keyDown'], ['keyup', 'keyUp']]) {
    stage.addEventListener(eventType, event => {
      if (!canControlViewer() || !active.keyboard || !event.code || event.code === 'Unidentified') return;
      event.stopPropagation();
      if (action === 'keyUp' && clipboardKeys.delete(event.code)) {
        event.preventDefault();
        return;
      }
      const bridge = active.phase?.clipboard;
      const clipboardShortcut = event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey &&
        ['KeyC', 'KeyV'].includes(event.code);
      const operation = event.code === 'KeyC' ? 'copy' : 'paste';
      if (action === 'keyDown' && clipboardShortcut && bridge?.ready) {
        event.preventDefault();
        if (!event.repeat) {
          clipboardKeys.add(event.code);
          void bridge[operation]();
        }
        return;
      }
      if (action === 'keyDown' && clipboardShortcut && native.platform === 'android') {
        const session = active;
        if (!event.repeat && globalThis.FlashAndroidClipboard?.[operation](session, codes => {
          if (active !== session || !canControlViewer()) return;
          for (const code of codes) sendInput('keyDown', { code });
          for (const code of [...codes].reverse()) sendInput('keyUp', { code });
        }, toast)) clipboardKeys.add(event.code);
        if (clipboardKeys.has(event.code)) {
          event.preventDefault();
          return;
        }
      }
      if (action === 'keyDown' && clipboardShortcut && native.platform !== 'android' && active.clipboardSupported &&
          native.readPasteText && event.code === 'KeyV') {
        event.preventDefault();
        if (!event.repeat) {
          clipboardKeys.add(event.code);
          const session = active, channel = session.phase?.controlChannel;
          native.readPasteText().then(text => {
            if (text && active === session && canControlViewer() && session.phase?.controlChannel === channel && channel?.readyState === 'open')
              channel.send(JSON.stringify({ type: 'clipboard-paste', text }));
          }).catch(() => toast('无法读取剪贴板，请复制不超过 8192 个字符的文本后重试。'));
        }
        return;
      }
      event.preventDefault();
      if (!event.repeat || !event.ctrlKey && !event.altKey && !event.metaKey) sendInput(action, { code: event.code });
    });
  }

  stage.addEventListener('paste', event => {
    if (!event.isTrusted || !canControlViewer() || !active.clipboardSupported ||
        active.phase?.controlChannel?.readyState !== 'open') return;
    event.preventDefault();
    if (active.phase.clipboard?.ready) { void active.phase.clipboard.paste(); return; }
    const text = event.clipboardData?.getData('text/plain');
    if (!text) return;
    if (text.length > 8192) { toast('单次跨设备粘贴最多支持 8192 个字符。'); return; }
    active.phase.controlChannel.send(JSON.stringify({ type: 'clipboard-paste', text }));
  });

  function sendTyping(input) {
    const text = Array.from(input.value).slice(0, 128).join('');
    if (text) sendInput('text', { text });
    input.value = '';
  }

  const typing = $('touch-typing');
  if (native.platform !== 'android') {
    typing.addEventListener('compositionend', () => sendTyping(typing));
    typing.addEventListener('input', event => { if (!event.isComposing) sendTyping(typing); });
  }
  $('key-bar').addEventListener('click', event => {
    const code = event.target.dataset.key;
    if (!code) return;
    sendInput('keyDown', { code });
    sendInput('keyUp', { code });
  });
  $('keys-button').addEventListener('click', () => {
    const bar = $('key-bar');
    bar.hidden = !bar.hidden;
    $('keys-button').setAttribute('aria-expanded', String(!bar.hidden));
  });
  $('right-click').addEventListener('click', () => setSecondary(!secondary));
  if (canHost) {
    for (const button of document.querySelectorAll('[data-remote-combo]')) {
      button.addEventListener('click', () => {
        if (!active?.keyboard || viewOnly || (button.hasAttribute('data-virtual-desktop-new') && active.desktopTabs)) return;
        const codes = button.dataset.remoteCombo.split(' ');
        for (const code of codes) sendInput('keyDown', { code });
        for (const code of codes.reverse()) sendInput('keyUp', { code });
        if (button.id === 'remote-new-desktop') stage.focus({ preventScroll: true });
      });
    }
  }
  $('fullscreen-button').hidden = !document.fullscreenEnabled;
  $('fullscreen-button').addEventListener('click', () => {
    const operation = document.fullscreenElement ? document.exitFullscreen() : remote.requestFullscreen();
    operation.catch(() => toast('此设备暂时无法进入全屏。'));
  });
  document.addEventListener('fullscreenchange', () => {
    const fullscreenButton = $('fullscreen-button');
    const label = fullscreenButton.querySelector('.button-label') ?? fullscreenButton;
    label.textContent = document.fullscreenElement ? '退出全屏' : '全屏';
  });
  window.addEventListener('blur', releaseInputs);
  document.addEventListener('visibilitychange', () => { if (document.hidden) releaseInputs(); });
  video.addEventListener('loadeddata', revealVideo);

  $('settings-button').addEventListener('click', showSettings);
  $('close-settings').addEventListener('click', () => settings.close());
  $('settings-form').addEventListener('submit', event => {
    event.preventDefault();
    const previous = serverUrl;
    try { serverUrl = FlashServer.parseServer($('server-url').value, native); }
    catch (error) {
      $('server-error').textContent = error.message;
      $('server-error').hidden = false;
      return;
    }
    $('server-error').hidden = true;
    try { localStorage.setItem('flash.serverUrl', serverUrl); } catch { /* The server address still applies to this run. */ }
    if (serverUrl !== previous) void accounts.updateServer();
    updateServerLabel();
    if (settings.open) settings.close();
    toast('信令地址已设置');
  });

  $('create-button').addEventListener('click', () => startAssistance('host'));
  $('join-form').addEventListener('submit', event => {
    event.preventDefault();
    void startAssistance('controller');
  });
  $('copy-button').addEventListener('click', async () => {
    const code = active?.invite.code;
    if (!code) return;
    try {
      if (native.copyText) await native.copyText(code);
      else await navigator.clipboard.writeText(code);
      toast('邀请码已复制');
    } catch { toast('可长按或选中邀请码手动复制'); }
  });
  function approveRequest(event, control) {
    if (desktop && !event.isTrusted) return;
    approval.close();
    active?.approve(control);
  }
  $('approve-button').addEventListener('click', event => approveRequest(event, false));
  $('approve-control-button').addEventListener('click', event => approveRequest(event, true));
  $('deny-button').addEventListener('click', () => { approval.close(); active?.reject(); });
  approval.addEventListener('cancel', () => active?.reject());
  const stop = () => active?.close('你已结束会话。');
  const remoteClose = $('remote-close-dialog');
  let closeMainWindow = false;
  function askToStop(closeWindow = false) {
    if (!active || !remoteClose) {
      if (closeWindow) native.respondToWindowClose?.(true);
      else stop();
      return;
    }
    closeMainWindow ||= closeWindow;
    if (remoteClose.open) return;
    const peer = active.role === 'host' ? active.controllerName : active.deviceName;
    $('remote-close-detail').textContent = peer ? `确定要结束与「${peer}」的远程连接吗？` : '确定要结束当前远程连接吗？';
    releaseInputs();
    remoteClose.returnValue = 'cancel';
    remoteClose.showModal();
  }
  remoteClose?.addEventListener('close', () => {
    const closeWindow = closeMainWindow;
    closeMainWindow = false;
    const confirmed = remoteClose.returnValue === 'confirm';
    if (confirmed) stop();
    if (closeWindow) native.respondToWindowClose?.(confirmed);
  });
  native.onWindowCloseRequest?.(() => askToStop(true));
  $('stop-home').addEventListener('click', stop);
  $('stop-remote').addEventListener('click', () => desktop ? desktop.requestStop() : askToStop());
  if (native.platform === 'android') {
    window.addEventListener('flash-android-back', event => {
      const dialog = document.activeElement?.closest('dialog[open]') ?? [...document.querySelectorAll('dialog[open]')].at(-1);
      if (!dialog && remote.hidden) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (dialog) {
        if (typeof dialog.requestClose === 'function') dialog.requestClose();
        else if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
      } else if (!android?.back?.()) askToStop();
    });
  }
  window.addEventListener('pagehide', stop);
  const isBusy = () => Boolean(active);
  const getServer = () => serverUrl;
  if (native.platform === 'windows') {
    desktop = FlashDesktop.setupDesktop({ serverAddress: getServer, isBusy, setViewOnly, releaseInputs, toast, stop: askToStop, openAccount: mode => accounts.open(mode),
      accessChanged(kind, enabled) {
        if (kind === 'account') accounts?.updateIncoming();
        else if (kind === 'assist') {
          $('create-button').disabled = !enabled || isBusy();
          if (!enabled && active?.role === 'host' && !active.pairing && !active.captureStarted) stop();
        } else if (kind === 'files' && !enabled && active?.role === 'host' && !active.pairing && active.phase?.files) {
          active.phase.files.channel.close();
        } else if (kind === 'audio' && !enabled && active?.role === 'host') {
          active.stopSystemAudio?.();
          for (const track of active.stream?.getAudioTracks() ?? []) track.stop();
        }
      },
      hideViewer() {
        if (active?.role !== 'controller') return;
        releaseInputs();
        if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
        $('home').hidden = false;
        remote.hidden = true;
        document.body.classList.remove('viewing');
      },
      resumeViewer() { if (active?.role === 'controller') showRemote(true); },
    });
  }
  else if (!canHost) document.querySelector('.host-panel').hidden = true;
  accounts = FlashAccounts.createAccountPanel({ native, getServer, requireServer, begin, isBusy, showDevices: desktop?.showDevices,
    allowsIncoming: () => desktop?.allowsIncoming('account') !== false });
  updateServerLabel();
  setLocked(false);
  if (native.platform === 'android') android = globalThis.FlashAndroid?.setup({
    accounts, toast, setViewOnly, sendInput, releaseInputs,
    getSession: () => active,
    setViewerVisible(visible) {
      if (active?.role !== 'controller' || !active.captureMode) return;
      if (visible) showRemote(true);
      else {
        releaseInputs();
        $('home').hidden = false;
        remote.hidden = true;
        document.body.classList.remove('viewing');
      }
    },
    inputPoint: position, pictureBounds,
    viewerState: () => ({ control: !!active?.control, keyboard: !!active?.keyboard, touch: !!active?.touch, viewOnly, landscape: landscapeViewer.matches }),
  });
})();
