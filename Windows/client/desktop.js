(() => {
  const $ = id => document.getElementById(id);

  function setupDesktop({ serverAddress, isBusy, setViewOnly, releaseInputs, pictureBounds, toast, stop, openAccount, accessChanged, hideViewer, resumeViewer }) {
    document.body.classList.add('windows');
    const sidebar = $('desktop-sidebar');
    const profile = $('desktop-profile');
    const profileTrigger = $('desktop-profile-trigger');
    const profileMenu = $('desktop-profile-menu');
    const profileName = $('desktop-profile-name');
    const profileState = $('desktop-profile-state');
    const profileInitial = $('desktop-profile-initial');
    const guestIcon = $('desktop-profile-guest-icon');
    const guestActions = [...profileMenu.querySelectorAll('[data-open-account]')];
    const logout = $('account-logout');
    sidebar.prepend(document.querySelector('.topbar .brand'));
    profileMenu.append(logout);
    $('desktop-device-actions').prepend($('account-open'));
    $('desktop-account-notice').append($('account-status'));
    $('desktop-recent').before(document.querySelector('.device-grid'));
    $('settings-network').prepend($('settings-form'), $('proxy-form'));
    $('remote-actions').append($('remote-tools'));
    sidebar.hidden = $('desktop-workspace').hidden = false;

    const views = ['devices', 'assist', 'favorites', 'settings'];
    const themeOptions = [...document.querySelectorAll('[data-theme-choice]')];
    const themeStorageKey = 'flash.windows.theme';
    const lastSeenFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
    const server = $('server-url');
    const deviceList = $('desktop-device-list');
    const monitorIcon = document.querySelector('.desktop-device-symbol .desktop-icon');
    const refreshDevicesButton = $('desktop-device-refresh');
    const sessionStatus = $('session-status');
    const connect = $('desktop-device-connect');
    const connectLabel = $('desktop-device-connect-label');
    const remote = $('remote');
    const tools = $('remote-tools');
    const options = $('remote-options');
    const menuList = $('remote-menu-list');
    const menuCategories = [...menuList.querySelectorAll('[data-remote-submenu]')];
    const qualityFields = Object.keys(FlashSession.defaultVideoQuality).map(name => [name, $('remote-' + name)]);
    let submenu, submenuTrigger, submenuHover;
    const stats = $('remote-stats');
    const deviceDialog = $('desktop-device-dialog');
    const toolDialog = $('desktop-device-tools-dialog');
    const quickDialog = $('desktop-quick-dialog');
    const quickSearch = $('desktop-quick-search');
    const quickCatalog = $('desktop-quick-catalog');
    const menu = $('desktop-device-menu');
    const menuTrigger = $('desktop-device-menu-trigger');
    const watch = $('desktop-device-watch');
    const deviceOverview = $('desktop-device-overview');
    const favoriteList = $('desktop-favorite-list');
    const toolList = $('desktop-tool-list');
    const defaults = {
      fullscreen: { label: '全屏', keys: 'Ctrl+Alt+F' },
      viewOnly: { label: '切换观看 / 操控模式', keys: 'Alt+Shift+V' },
      tools: { label: '显示 / 隐藏控制中心', keys: 'Ctrl+\\' },
      stats: { label: '显示 / 隐藏网络状态', keys: 'Ctrl+Alt+G' },
      screenshot: { label: '保存远程画面截图', keys: 'Ctrl+Alt+S' },
      mini: { label: '进入 / 退出小窗模式', keys: 'Ctrl+Alt+U' },
      previousScreen: { label: '切换上一个显示器', keys: 'Ctrl+Alt+←' },
      nextScreen: { label: '切换下一个显示器', keys: 'Ctrl+Alt+→' },
      annotate: { label: '显示 / 隐藏画面批注', keys: 'Alt+Shift+D' },
    };
    function readSetting(key, fallback) {
      try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
      catch { return fallback; }
    }

    function writeSetting(key, value) {
      try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Use in-memory settings for this run. */ }
    }

    const accessKey = 'flash.windows.incoming';
    const access = { account: true, assist: true, files: true, audio: true, clipboard: false, drop: true, ...readSetting(accessKey, {}) };
    for (const name of ['account', 'assist', 'files', 'audio', 'clipboard', 'drop']) {
      const checkbox = $('pref-allow-' + name);
      checkbox.checked = access[name];
      checkbox.addEventListener('change', () => {
        access[name] = checkbox.checked;
        writeSetting(accessKey, access);
        accessChanged(name, checkbox.checked);
      });
    }

    const tabs = [...document.querySelectorAll('[data-settings-tab]')];
    function selectTab(tab) {
      if (tab.id === 'tab-about') window.flashNative.getVersion().then(version => { $('about-version').textContent = version; });
      for (const button of tabs) {
        const active = tab === button;
        button.setAttribute('aria-selected', String(active));
        button.tabIndex = active ? 0 : -1;
        $(button.getAttribute('aria-controls')).hidden = !active;
      }
    }
    for (const [index, tab] of tabs.entries()) {
      tab.addEventListener('click', () => selectTab(tab));
      tab.addEventListener('keydown', (event) => {
        const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
        if (!step) return;
        event.preventDefault();
        const next = tabs[(index + step + tabs.length) % tabs.length];
        selectTab(next);
        next.focus();
      });
    }
    const choosePrivacyBackground = $('privacy-background-choose');
    const resetPrivacyBackground = $('privacy-background-default');
    let customPrivacyBackground = false;
    let savingPrivacyBackground = false;
    function updatePrivacyBackgroundButtons() {
      choosePrivacyBackground.disabled = savingPrivacyBackground;
      resetPrivacyBackground.disabled = savingPrivacyBackground || !customPrivacyBackground;
    }
    function syncNativeSettings(values) {
      for (const control of document.querySelectorAll('[data-native-pref]')) {
        const key = control.dataset.nativePref;
        if (control.type === 'checkbox') control.checked = values[key];
        else control.value = String(values[key]);
        control.disabled = key === 'launchAtLogin' && !values.launchAtLoginSupported;
        control.title = control.disabled ? '请在打包后的闪控中设置开机启动。' : '';
      }
      $('desktop-download-path').textContent = values.downloadDirectory || '';
      customPrivacyBackground = values.customPrivacyBackground === true;
      $('privacy-background-status').textContent = customPrivacyBackground ? '自定义图片' : '默认背景';
      updatePrivacyBackgroundButtons();
    }
    window.flashNative.getPreferences?.().then(syncNativeSettings).catch(() => {});
    for (const control of document.querySelectorAll('[data-native-pref]')) {
      control.addEventListener('change', async () => {
        const value = control.type === 'checkbox' ? control.checked : control.value;
        try { syncNativeSettings(await window.flashNative.setPreference(control.dataset.nativePref, value)); }
        catch { syncNativeSettings(await window.flashNative.getPreferences()); }
      });
    }
    for (const [id, open] of [['desktop-download-change', false], ['desktop-download-open', true]]) {
      $(id).addEventListener('click', async () => {
        const error = $('desktop-download-error');
        error.hidden = true;
        try { syncNativeSettings(await window.flashNative.selectDownloadDirectory(open)); }
        catch { error.textContent = '无法访问所选文件夹。'; error.hidden = false; }
      });
    }
    for (const [button, reset] of [[choosePrivacyBackground, false], [resetPrivacyBackground, true]]) {
      button.addEventListener('click', async () => {
        const error = $('privacy-background-error');
        error.hidden = true;
        savingPrivacyBackground = true;
        updatePrivacyBackgroundButtons();
        try {
          const result = await window.flashNative.selectPrivacyBackground(reset);
          if (!result || result.error) throw new Error(result?.error || '无法更改隐私屏保背景。');
          syncNativeSettings(result);
        } catch (failure) {
          error.textContent = failure.message;
          error.hidden = false;
        } finally {
          savingPrivacyBackground = false;
          updatePrivacyBackgroundButtons();
        }
      });
    }
    let currentView = 'devices';
    let selected;
    let deviceState;
    let session;
    let connectedAt;
    let timer;
    let pendingDeviceEdit;
    let editingDevice = false;
    let quickDeviceId;
    let quickCatalogSignature;
    let shortcuts = readSetting('flash.windows.shortcuts', {});
    let library = { favorites: [], quick: [], recent: [], wake: {} };
    const assistHistoryKey = 'flash.windows.assist-history';
    let assistHistory = readSetting(assistHistoryKey, []);
    let libraryKey;
    let overviewSignature;
    let lastStats;
    let fileTransfer;
    let recording;
    const video = $('remote-video');
    const displaySelect = $('remote-display-select');
    const displaysLabel = $('remote-display');
    const desktopTabsBar = $('remote-desktop-tabs');
    const newDesktopButtons = document.querySelectorAll('[data-virtual-desktop-new]');
    const displayNote = $('remote-display-note');
    const screenModeButtons = tools.querySelectorAll('[data-screen-mode]');
    let pendingScreenMode;
    const volume = $('remote-volume');
    const mute = $('remote-mute');
    const powerFeedback = $('remote-power-feedback');
    function syncHostAudioMute() {
      const phase = session?.phase;
      mute.disabled = !session?.hostAudioMuteAllowed || session.clipboardViewOnly || !phase?.connected ||
        !!phase.audioMuteRequest || typeof phase.hostAudioMuted !== 'boolean';
      mute.setAttribute('aria-pressed', String(phase?.hostAudioMuted === true));
    }
    function syncDesktopTabs() {
      const { count, index, revision } = session?.virtualDesktops ?? { count: 1, index: 0 };
      const pending = session?.phase?.desktopPending === true;
      const interactive = session?.phase?.connected && session.keyboard &&
        $('remote-view-only').getAttribute('aria-pressed') !== 'true';
      displaysLabel.setAttribute('aria-busy', String(pending));
      if (desktopTabsBar.childElementCount !== count) {
        const tabs = Array.from({ length: count }, (_, i) => {
          const item = document.createElement('div');
          item.className = 'remote-desktop-item';
          const tab = document.createElement('button');
          tab.type = 'button';
          tab.className = 'remote-desktop-tab';
          tab.append(deviceIcon(), '桌面' + (i + 1));
          tab.addEventListener('click', () => requestDesktop('switch', i));
          const close = document.createElement('button');
          close.type = 'button';
          close.className = 'remote-desktop-close';
          close.setAttribute('aria-label', '关闭桌面' + (i + 1));
          close.addEventListener('click', () => requestDesktop('close', i));
          item.append(tab, close);
          return item;
        });
        desktopTabsBar.replaceChildren(...tabs);
      }
      Array.from(desktopTabsBar.children).forEach((item, i) => {
        const [tab, close] = item.children;
        const selected = i === index;
        const changed = selected && tab.getAttribute('aria-pressed') !== 'true';
        item.classList.toggle('selected', selected);
        tab.setAttribute('aria-pressed', String(selected));
        tab.disabled = !interactive || pending || !session?.desktopTabs || selected || index < 0;
        close.hidden = !session?.desktopTabs || count === 1;
        close.disabled = close.hidden || !interactive || pending || !revision || index < 0;
        close.title = revision ? close.getAttribute('aria-label') : '被控端暂未提供桌面关闭功能';
        if (changed) item.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      });
      for (const button of newDesktopButtons) button.disabled = !interactive || pending;
    }

    function requestDesktop(action, index) {
      if (!session?.desktopTabs || $('remote-view-only').getAttribute('aria-pressed') === 'true') return;
      releaseInputs();
      if (session.requestVirtualDesktop(action, index)) syncDesktopTabs();
      $('stage').focus({ preventScroll: true });
    }

    for (const button of newDesktopButtons) button.addEventListener('click', () => requestDesktop('new'));
    for (const button of document.querySelectorAll('[data-remote-power]')) {
      button.addEventListener('click', () => {
        powerFeedback.hidden = false;
        powerFeedback.textContent = session?.requestPower(button.dataset.remotePower) ? '已发送电源请求。' : '当前无法执行电源操作。';
      });
    }
    const fileDialog = $('file-transfer-dialog');
    const fileInput = $('file-transfer-input');
    const fileHost = $('file-host');
    const fileViewer = $('file-viewer');
    const fileOutgoing = $('file-transfer-outgoing');
    const fileIncoming = $('file-transfer-incoming');
    const clipboardInvite = $('desktop-clipboard-invite');
    const annotateButton = $('remote-annotate');
    const annotation = $('remote-annotation');
    const annotationContext = annotation.getContext('2d');
    const strokes = [];
    let stroke;
    let annotationPointer;
    let annotationTimer;
    let annotationDisplay;
    let annotationDesktop;
    let pendingInk = [];
    let inkStarted = false;

    function showFileDialog() {
      showTools(false);
      if (!fileDialog.open) fileDialog.showModal();
    }
    fileHost.addEventListener('click', showFileDialog);
    fileViewer.addEventListener('click', showFileDialog);
    $('file-transfer-close').addEventListener('click', () => fileDialog.close());
    async function sendFile(file) {
      if (!file) return;
      try { await fileTransfer?.offer(file); }
      catch (error) { fileOutgoing.textContent = error.message; }
    }
    fileInput.addEventListener('change', () => {
      const file = fileInput.files[0];
      fileInput.value = '';
      void sendFile(file);
    });
    const dropZone = $('file-drop-zone');
    dropZone.addEventListener('dragover', event => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      dropZone.classList.toggle('drag-over', !fileInput.disabled);
    });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
    dropZone.addEventListener('drop', event => {
      event.preventDefault();
      event.stopPropagation();
      dropZone.classList.remove('drag-over');
      if (!fileInput.disabled) void sendFile(event.dataTransfer.files[0]);
    });
    $('home').addEventListener('dragover', (event) => {
      if (!fileHost.hidden && access.drop && event.dataTransfer.types.includes('Files')) event.preventDefault();
    });
    $('home').addEventListener('drop', (event) => {
      if (fileHost.hidden || !access.drop || !event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      showFileDialog();
      void sendFile(event.dataTransfer.files[0]);
    });
    function clearFiles() {
      fileTransfer = undefined;
      if (fileDialog.open) fileDialog.close();
      fileHost.hidden = fileViewer.hidden = true;
      $('file-send-progress').hidden = $('file-receive-progress').hidden = true;
      fileInput.value = fileIncoming.textContent = fileOutgoing.textContent = '';
      fileInput.disabled = false;
    }

    function fileEvent(current, { type, detail }) {
      if (type === 'ready') {
        clearFiles();
        fileTransfer = current.phase.files;
        fileHost.hidden = current.role !== 'host';
        fileViewer.hidden = current.role !== 'controller';
      } else if (type === 'closed') clearFiles();
      else if (type === 'incoming' || type === 'progress') {
        $('file-receive-progress').hidden = false;
        $('file-receive-progress').value = detail.progress || 0;
        fileIncoming.textContent = detail.name + ' · 接收中 ' + (detail.progress || 0) + '%';
      } else if (type === 'complete' || type === 'received' || type === 'save-failed') {
        $('file-receive-progress').hidden = true;
        fileIncoming.textContent = detail.name + ' · ' + ({complete: '正在保存', received: '已保存', 'save-failed': '保存失败，请检查接收目录和可用空间'}[type]);
      } else if (type === 'incoming-cancelled') {
        $('file-receive-progress').hidden = true;
        fileIncoming.textContent = '传输已取消。';
      } else if (type === 'outgoing') {
        $('file-send-progress').hidden = false;
        $('file-send-progress').value = detail.progress || 0;
        fileInput.disabled = true;
        fileOutgoing.textContent = detail.progress ? `${detail.name} · 已发送 ${detail.progress}%` : `${detail.name} · 正在发送`;
      } else if (type === 'sent' || type === 'rejected') {
        $('file-send-progress').hidden = true;
        fileInput.disabled = false;
        fileOutgoing.textContent = type === 'sent' ? `${detail.name} · 对方已保存` : `${detail.name} · 传输未完成`;
      }
    }

    function setAppearance(theme) {
      document.body.dataset.theme = theme;
      for (const button of themeOptions) button.setAttribute('aria-pressed', String(button.dataset.themeChoice === theme));
      window.flashNative.setAppearance?.(theme).catch(() => {});
    }

    let savedTheme;
    try { savedTheme = localStorage.getItem(themeStorageKey); } catch { /* Use the system theme. */ }
    setAppearance(themeOptions.some(button => button.dataset.themeChoice === savedTheme) ? savedTheme : 'system');
    for (const button of themeOptions) {
      button.addEventListener('click', () => {
        const theme = button.dataset.themeChoice;
        setAppearance(theme);
        try { localStorage.setItem(themeStorageKey, theme); } catch { /* Apply to this window. */ }
      });
    }

    function showProfileMenu(show, restoreFocus = false) {
      profileMenu.hidden = !show;
      profileTrigger.setAttribute('aria-expanded', String(show));
      if (show) profileMenu.querySelector('button:not([hidden]):not([disabled])')?.focus();
      else if (restoreFocus) profileTrigger.focus();
    }

    profileTrigger.addEventListener('click', () => showProfileMenu(profileMenu.hidden));
    document.addEventListener('pointerdown', event => {
      if (!profileMenu.hidden && !profile.contains(event.target)) showProfileMenu(false);
    });
    profile.addEventListener('focusout', event => {
      if (!profileMenu.hidden && event.relatedTarget && !profile.contains(event.relatedTarget)) showProfileMenu(false);
    });
    profile.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !profileMenu.hidden) {
        event.preventDefault();
        showProfileMenu(false, true);
      }
    });
    for (const button of guestActions) {
      button.addEventListener('click', () => {
        showProfileMenu(false, true);
        openAccount(button.dataset.openAccount);
      });
    }
    logout.addEventListener('click', () => showProfileMenu(false, true));

    function showProfile(email) {
      const signedIn = Boolean(email);
      profile.dataset.signedIn = String(signedIn);
      profileName.textContent = email || '登录 / 注册';
      profileName.title = email || '';
      profileState.textContent = signedIn ? '已登录' : '未登录';
      profileInitial.textContent = email?.charAt(0).toUpperCase() ?? '';
      profileInitial.hidden = !signedIn;
      guestIcon.toggleAttribute('hidden', signedIn);
      for (const button of guestActions) {
        button.hidden = signedIn;
        button.disabled = isBusy();
      }
    }

    function showView(view) {
      const enteringSettings = view === 'settings' && currentView !== view;
      currentView = view;
      for (const name of views) $('desktop-' + name).hidden = name !== view;
      for (const button of sidebar.querySelectorAll('[data-view]')) {
        if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
      }
      if (enteringSettings) {
        server.value = serverAddress();
        $('server-error').hidden = true;
      }
      void checkClipboardInvite();
      drawDeviceSelection();
    }

    async function checkClipboardInvite() {
      clipboardInvite.hidden = true;
      if (currentView !== 'assist' || isBusy() || !access.clipboard) return;
      try {
        const code = await window.flashNative.clipboardInvitation();
        if (!code || currentView !== 'assist' || isBusy() || !access.clipboard) return;
        clipboardInvite.dataset.code = code;
        clipboardInvite.hidden = false;
      } catch { /* The window can lose focus while reading. */ }
    }
    window.addEventListener('focus', checkClipboardInvite);
    clipboardInvite.addEventListener('click', () => {
      if (isBusy()) return;
      const join = $('join-code');
      join.value = clipboardInvite.dataset.code;
      delete clipboardInvite.dataset.code;
      clipboardInvite.hidden = true;
      join.dispatchEvent(new Event('input', { bubbles: true }));
      join.focus();
    });

    for (const button of sidebar.querySelectorAll('[data-view]')) {
      button.addEventListener('click', () => {
        if (button.dataset.view === 'devices') selected = undefined;
        showView(button.dataset.view);
      });
    }
    $('desktop-go-assist').addEventListener('click', () => {
      showView('assist');
      $('join-code').focus();
    });

    let connectionButtonState;
    function setConnectLabel(label, connecting = false) {
      if (connectLabel.textContent !== label) connectLabel.textContent = label;
      connectLabel.toggleAttribute('data-connecting', connecting);
    }

    function showSessionStatus(view, role) {
      if (role === 'host') connectionButtonState = undefined;
      if (view === 'devices' && connectionButtonState) {
        const title = $('status-title').textContent;
        connectionButtonState.connecting = role === 'controller' && sessionStatus.dataset.state === 'working';
        connectionButtonState.label = title === '会话结束' ? connectionButtonState.entryLabel :
          title === '连接未完成' ? '连接已中断 · 重试' : title;
        if (selected === connectionButtonState.id) {
          setConnectLabel(connectionButtonState.label, connectionButtonState.connecting);
          connect.title = $('status-detail').textContent;
          if (!sessionStatus.hasAttribute('data-waiting-unlock')) {
            sessionStatus.hidden = true;
            return;
          }
        }
      }
      const page = $('desktop-' + view);
      if (sessionStatus.parentElement !== page) page.append(sessionStatus);
      sessionStatus.hidden = false;
    }

    function deviceIconSource(item) {
      return item?.platform === 'android' ? '#icon-phone' : '#icon-monitor';
    }

    function deviceIcon(item) {
      const icon = monitorIcon.cloneNode(true);
      icon.querySelector('use').setAttribute('href', deviceIconSource(item));
      return icon;
    }

    function deviceStatus(item) {
      if (item.id === deviceState.ownId) return '本机';
      return item.busy ? '使用中' : item.online ? '在线' : '离线';
    }

    function drawDeviceFacts(item) {
      const facts = $('desktop-device-facts');
      facts.hidden = !item;
      facts.replaceChildren();
      if (!item) return;
      const details = item.details ?? {};
      const phone = item.platform === 'android';
      const lastSeen = Number.isFinite(item.lastSeen) && item.lastSeen > 0 ? lastSeenFormat.format(item.lastSeen) : '';
      const fields = phone ? [
        ['操作系统', details.androidVersion ? `Android ${details.androidVersion}` : 'Android'],
        ['厂商', details.manufacturer], ['型号', details.model], ['最近登记', lastSeen],
      ] : [
        ['操作系统', details.os || 'Windows'], ['上次连接方式', libraryKey ? readSetting(libraryKey + '/route/' + item.id, '') : ''],
        ['上次在线', item.online ? '' : lastSeen], ['主板', details.motherboard], ['处理器', details.cpu],
        ['内存', details.memoryMb > 0 ? `${details.memoryMb.toLocaleString('zh-CN')} MB` : ''], ['显卡', details.gpu],
      ];
      for (const [label, value] of fields) {
        if (typeof value !== 'string' || !value) continue;
        const field = document.createElement('div');
        const name = document.createElement('dt');
        const text = document.createElement('dd');
        name.textContent = label;
        text.textContent = value;
        field.append(name, text);
        facts.append(field);
      }
    }

    refreshDevicesButton.addEventListener('click', async () => {
      refreshDevicesButton.disabled = true;
      try { await deviceState?.refresh(); }
      finally { refreshDevicesButton.disabled = false; }
    });

    const previewImage = $('desktop-preview-image');
    const previewCaption = $('desktop-preview-caption');
    let previewSelection;
    let previewGeneration = 0;
    let previewScope;
    let lastCapture = 0;

    function paintPreview(url, caption) {
      previewImage.hidden = !url;
      if (url) previewImage.src = url;
      else previewImage.removeAttribute('src');
      previewCaption.textContent = caption;
      previewCaption.hidden = !caption;
    }

    function drawPreview(item, own) {
      const key = currentView === 'devices' && item && libraryKey
        ? libraryKey + '/preview/' + item.id : null;
      if (previewSelection === key) return;
      previewSelection = key;
      const generation = ++previewGeneration;
      if (!key) { paintPreview(null, ''); return; }
      if (own) {
        paintPreview(null, '正在读取本机屏幕…');
        window.flashNative.localPreview().catch(() => null).then(url => {
          if (generation === previewGeneration) paintPreview(url, url ? '' : '本机预览暂不可用');
        });
      } else {
        const url = readSetting(key, null);
        paintPreview(url, url ? '最近一次会话画面' : '首次连接后显示屏幕预览');
      }
    }

    function capturePreview() {
      if (!previewScope || previewScope !== libraryKey || Date.now() - lastCapture < 30000) return;
      const current = session;
      if (performance.now() < current.phase?.viewerScrollUntil) return;
      const scope = previewScope;
      const key = scope + '/preview/' + current.pairing.deviceId;
      lastCapture = Date.now();
      requestIdleCallback(() => {
        if (session !== current || scope !== libraryKey) return;
        if (performance.now() < current.phase?.viewerScrollUntil) { lastCapture = 0; return; }
        const frame = !video.hidden && video.readyState >= 2 ? video : $('remote-canvas');
        const width = frame.videoWidth || frame.width;
        const height = frame.videoHeight || frame.height;
        if (frame.hidden || !width || !height) {
          lastCapture = 0;
          return;
        }
        const scale = Math.min(1, 640 / width, 360 / height);
        const thumbnail = document.createElement('canvas');
        thumbnail.width = Math.max(1, Math.round(width * scale));
        thumbnail.height = Math.max(1, Math.round(height * scale));
        thumbnail.getContext('2d').drawImage(frame, 0, 0, thumbnail.width, thumbnail.height);
        thumbnail.toBlob(blob => {
          if (!blob || scope !== libraryKey) return;
          const reader = new FileReader();
          reader.onload = () => {
            if (scope !== libraryKey) return;
            writeSetting(key, reader.result);
            if (key === previewSelection) paintPreview(reader.result, '最近一次会话画面');
          };
          reader.readAsDataURL(blob);
        }, 'image/jpeg', .65);
      }, { timeout: 2500 });
    }

    function drawDeviceSelection() {
      const item = deviceState?.devices.find(device => device.id === selected);
      const own = item && item.id === deviceState.ownId;
      const phone = item?.platform === 'android';
      const remoteWindows = item?.platform === 'windows' && !own;
      const unavailableService = Boolean(deviceState?.serviceUnavailable);
      const allDevices = sidebar.querySelector('[data-view="devices"]');
      if (currentView === 'devices' && !item) allDevices.setAttribute('aria-current', 'page');
      else allDevices.removeAttribute('aria-current');
      const busy = Boolean(deviceState?.busy) || isBusy();
      const overview = Boolean(deviceState?.accountEmail && !item && deviceState.devices.length);
      deviceOverview.hidden = !overview;
      $('desktop-device-detail').hidden = overview;
      refreshDevicesButton.hidden = !unavailableService;
      if (!item && menu.matches(':popover-open')) menu.hidePopover();
      menuTrigger.hidden = !item;
      const favoriteAction = menu.querySelector('[data-device-action=favorite]');
      favoriteAction.hidden = phone;
      favoriteAction.textContent =
        library.favorites.includes(item?.id) ? '取消收藏' : '收藏设备';
      for (const button of menu.querySelectorAll('[data-device-action=rename], [data-device-action=remove]')) button.disabled = busy;
      for (const button of deviceList.children) {
        button.setAttribute('aria-pressed', String(button.dataset.device === selected && currentView === 'devices'));
      }
      const state = $('desktop-device-state');
      state.hidden = !item;
      state.dataset.state = item?.busy ? 'busy' : item?.online ? 'online' : 'offline';
      state.textContent = item ? deviceStatus(item) : '';
      monitorIcon.querySelector('use').setAttribute('href', deviceIconSource(item));
      $('desktop-preview-icon').querySelector('use').setAttribute('href', deviceIconSource(item));
      const emptyTitle = unavailableService ? '设备列表暂不可用' : '暂无设备';
      $('desktop-device-title').textContent = item?.name ?? (deviceState?.accountEmail ? emptyTitle : '登录后查看设备');
      const description = $('desktop-device-description');
      description.textContent = own ? '其他已登录同一账号的设备可以向本机发起连接。'
        : item?.busy ? '此设备正在处理一个连接。'
        : item?.online ? '可通过同一账号直接连接。'
        : phone ? '在手机上打开闪控并保持前台后即可连接。'
        : item ? '在这台电脑上打开闪控后即可连接。'
        : unavailableService ? '连接恢复后会自动刷新设备。'
        : deviceState?.accountEmail ? '在其他电脑或手机上打开闪控并登录同一账号。'
        : '';
      description.hidden = !description.textContent;
      drawDeviceFacts(item);
      drawPreview(item, own);
      connect.hidden = !item;
      $('desktop-device-tools').hidden = !remoteWindows;
      const connectingHere = !!(item && connectionButtonState?.id === item.id);
      const entryLabel = phone ? '远程连接' : '进入桌面';
      const label = own ? '本机屏幕' : connectingHere && busy ? connectionButtonState.label :
        !item?.online ? '设备离线' : item.busy ? '设备正在使用' :
        connectingHere ? connectionButtonState.label : entryLabel;
      setConnectLabel(label, connectingHere && busy && connectionButtonState.connecting);
      if (!connectingHere) connect.removeAttribute('title');
      connect.disabled = !item || own || busy || !item.online || !!item.busy;
      watch.disabled = !remoteWindows || connect.disabled;
      $('desktop-device-wake').disabled = !remoteWindows || !!item?.online || busy;
      $('desktop-device-files').disabled = $('desktop-device-terminal').disabled = watch.disabled;
      $('desktop-quick-start').hidden = !remoteWindows;
      renderLibrary();
    }

    function showDevices(next) {
      const last = deviceState;
      const hadFocus = deviceList.contains(document.activeElement) ? document.activeElement.dataset.device : null;
      deviceState = next;
      const devices = next.devices;
      const key = next.accountEmail ? `flash.windows.library/${serverAddress()}/${next.accountEmail}` : undefined;
      if (key !== libraryKey) {
        libraryKey = key;
        library = { favorites: [], quick: [], recent: [], wake: {}, ...(key ? readSetting(key, {}) : {}) };
        library.quick = Array.isArray(library.quick) ? library.quick.filter(entry => /^[a-z\d_-]{22}$/i.test(entry?.appId ?? '') &&
          typeof entry.name === 'string') : [];
        selected = undefined;
      }
      if (last?.accountEmail !== next.accountEmail && !profileMenu.hidden) showProfileMenu(false, true);
      showProfile(next.accountEmail);
      $('desktop-restore-device').hidden = !next.localDeviceRemoved;
      $('desktop-restore-device').disabled = isBusy();
      $('desktop-sidebar-devices').hidden = !devices.length;
      if (selected && !devices.some(device => device.id === selected)) selected = undefined;
      const sameRows = last?.devices.length === devices.length && devices.every(({ id, name, online, busy, platform }, index) => {
        const old = last.devices[index];
        return old.id === id && old.name === name && old.online === online && old.busy === busy && old.platform === platform && last.ownId === next.ownId;
      });
      if (!sameRows) {
        deviceList.replaceChildren();
        for (const item of devices) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'desktop-device-button';
          button.dataset.device = item.id;
          button.dataset.platform = item.platform;
          button.dataset.online = String(Boolean(item.online));
          const own = item.id === next.ownId;
          button.title = `${item.name} · ${deviceStatus(item)}`;
          const label = document.createElement('span');
          label.className = 'desktop-device-name';
          label.textContent = item.name;
          button.append(deviceIcon(item), label);
          if (own) {
            const localLabel = document.createElement('span');
            localLabel.className = 'desktop-device-local';
            localLabel.textContent = '本机';
            button.append(localLabel);
          }
          const dot = document.createElement('span');
          dot.className = 'status-dot';
          dot.dataset.state = item.busy ? 'busy' : item.online ? 'online' : 'offline';
          dot.setAttribute('aria-hidden', 'true');
          button.append(dot);
          button.addEventListener('click', () => { selected = item.id; showView('devices'); });
          deviceList.append(button);
          if (item.id === hadFocus) button.focus();
        }
      }
      drawDeviceSelection();
      if (quickDialog.open) renderQuickCatalog();
    }

    function rememberConnection(id) {
      if (!id || !libraryKey) return;
      library.recent = [id, ...library.recent.filter(entry => entry !== id)].slice(0, 8);
      saveLibrary();
    }

    function saveLibrary() {
      if (libraryKey) writeSetting(libraryKey, library);
      renderLibrary();
    }

    function openDevice(id) {
      selected = id;
      showView('devices');
    }

    function connectDevice(view, quickLaunch, tool) {
      const device = deviceState?.devices.find(item => item.id === selected);
      if (device?.online && !device.busy && device.id !== deviceState.ownId && !deviceState.busy && !isBusy()) {
        const attempt = connectionButtonState = { id: device.id, label: '正在连接…', connecting: true,
          entryLabel: device.platform === 'android' ? '远程连接' : '进入桌面' };
        setConnectLabel(attempt.label, true);
        Promise.resolve(deviceState.connect(device, view, quickLaunch, undefined, tool)).finally(() => {
          if (!isBusy() && connectionButtonState === attempt && attempt.connecting) {
            attempt.connecting = false;
            attempt.label = '连接未完成 · 重试';
            if (selected === device.id) setConnectLabel(attempt.label);
          }
        });
      }
    }
    connect.addEventListener('click', () => connectDevice(false));
    watch.addEventListener('click', () => connectDevice(true));
    $('desktop-device-files').addEventListener('click', () => connectDevice(false, undefined, 'files'));
    $('desktop-device-terminal').addEventListener('click', () => connectDevice(false, undefined, 'terminal'));

    function renderLibrary() {
      const devices = deviceState?.devices ?? [];
      const device = devices.find(item => item.id === selected);
      const availableApps = new Map((device?.details?.apps ?? []).map(app => [app.id, app]));
      const signature = JSON.stringify([devices.map(({id, name, online, busy, platform}) => [id, name, online, busy, platform]),
        library, assistHistory, selected, deviceState?.ownId, deviceState?.accountEmail, connect.disabled, [...availableApps.values()]]);
      if (overviewSignature === signature) return;
      overviewSignature = signature;
      function rows(container, items, empty) {
        container.replaceChildren();
        for (const item of items) {
          const row = document.createElement('button');
          row.className = 'desktop-card desktop-overview-row';
          row.type = 'button';
          row.dataset.platform = item.platform;
          row.dataset.online = String(Boolean(item.online));
          const name = document.createElement('strong');
          name.textContent = item.name;
          const info = document.createElement('span');
          info.textContent = deviceStatus(item);
          row.append(deviceIcon(item), name, info);
          row.addEventListener('click', () => openDevice(item.id));
          container.append(row);
        }
        if (!items.length) container.append(empty);
      }
      deviceOverview.replaceChildren();
      for (const [platform, label] of [['windows', '电脑'], ['android', '手机']]) {
        const items = devices.filter(device => device.platform === platform);
        if (!items.length) continue;
        const group = document.createElement('section');
        group.className = 'desktop-device-directory';
        const title = document.createElement('h2');
        title.textContent = label;
        const list = document.createElement('div');
        list.className = 'desktop-device-overview';
        rows(list, items, '');
        group.append(title, list);
        deviceOverview.append(group);
      }
      rows(favoriteList, devices.filter(device => device.platform === 'windows' && library.favorites.includes(device.id)),
        deviceState?.accountEmail ? '暂无收藏设备。' : '登录后可收藏账号设备。');
      rows($('desktop-recent-list'), library.recent.flatMap(id => devices.filter(device => device.id === id)),
        assistHistory.length ? '' : '暂无设备连接记录。');
      const assists = $('desktop-assist-history');
      assists.replaceChildren();
      assists.hidden = !assistHistory.length;
      for (const [index, time] of assistHistory.entries()) {
        const row = document.createElement('li');
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'button quiet compact';
        remove.textContent = '×';
        remove.setAttribute('aria-label', '移除此记录');
        remove.addEventListener('click', () => {
          assistHistory = assistHistory.filter((_, entry) => entry !== index);
          writeSetting(assistHistoryKey, assistHistory);
          renderLibrary();
        });
        row.append('邀请码协助 · ' + lastSeenFormat.format(time), remove);
        assists.append(row);
      }
      $('desktop-clear-recent').disabled = !library.recent.length && !assistHistory.length;
      const quick = $('desktop-quick-actions');
      quick.replaceChildren();
      for (const action of library.quick.filter(entry => entry.id === selected)) {
        const app = availableApps.get(action.appId);
        const group = document.createElement('span');
        const button = document.createElement('button');
        button.className = 'button quiet';
        button.type = 'button';
        button.textContent = app?.name ?? action.name;
        button.disabled = connect.disabled || !app;
        button.title = app ? '在被控电脑上启动 ' + app.name : '这台电脑当前未上报此应用';
        button.addEventListener('click', () => connectDevice(false, app));
        const remove = document.createElement('button');
        remove.className = 'button quiet compact';
        remove.type = 'button';
        remove.textContent = '×';
        remove.setAttribute('aria-label', '移除快速启动项 ' + button.textContent);
        remove.addEventListener('click', () => {
          library.quick = library.quick.filter(entry => entry !== action);
          saveLibrary();
        });
        group.append(button, remove);
        quick.append(group);
      }
    }
    $('desktop-clear-recent').addEventListener('click', () => {
      library.recent = [];
      assistHistory = [];
      writeSetting(assistHistoryKey, assistHistory);
      saveLibrary();
    });
    $('desktop-restore-device').addEventListener('click', async event => {
      const button = event.currentTarget;
      button.disabled = true;
      try { await deviceState.restoreLocal(); }
      finally { button.disabled = isBusy(); }
    });

    function renderQuickCatalog() {
      const device = deviceState?.devices.find(item => item.id === quickDeviceId);
      const apps = device?.details?.apps ?? [];
      const existing = new Set(library.quick.filter(entry => entry.id === quickDeviceId).map(entry => entry.appId));
      const query = quickSearch.value.trim().toLocaleLowerCase();
      const matches = apps.filter(app => !existing.has(app.id) && app.name.toLocaleLowerCase().includes(query));
      const signature = JSON.stringify([quickDeviceId, apps.length, query, matches]);
      if (signature === quickCatalogSignature) return;
      quickCatalogSignature = signature;
      quickCatalog.replaceChildren();
      if (!matches.length) {
        const empty = document.createElement('p');
        empty.textContent = !apps.length ? '暂未收到这台电脑的应用列表。' : query ? '没有找到匹配的应用。' : '可用应用均已添加。';
        quickCatalog.append(empty);
        return;
      }
      for (const app of matches) {
        const button = document.createElement('button');
        button.className = 'button quiet';
        button.type = 'button';
        button.textContent = app.name;
        button.addEventListener('click', () => {
          if (!quickDialog.open || quickDeviceId !== device.id) return;
          library.quick.push({ id: device.id, appId: app.id, name: app.name });
          saveLibrary();
          quickDialog.close();
        });
        quickCatalog.append(button);
      }
    }

    function showQuickPicker() {
      const device = deviceState?.devices.find(item => item.id === selected);
      if (device?.platform !== 'windows' || device.id === deviceState.ownId || quickDialog.open) return;
      quickDeviceId = device.id;
      $('desktop-quick-device').textContent = device.name;
      quickSearch.value = '';
      renderQuickCatalog();
      quickDialog.showModal();
      quickSearch.focus();
    }
    quickSearch.addEventListener('input', renderQuickCatalog);
    quickDialog.addEventListener('close', () => { quickDeviceId = quickCatalogSignature = undefined; });

    function showWakeOptions(device) {
      const form = document.createElement('form');
      const field = document.createElement('label');
      field.textContent = '目标电脑网卡的 MAC 地址';
      const mac = document.createElement('input');
      mac.required = true;
      mac.placeholder = '00:11:22:33:44:55';
      mac.value = library.wake[device.id] ?? '';
      mac.maxLength = 17;
      mac.spellcheck = false;
      field.append(mac);
      const help = document.createElement('p');
      help.textContent = '两台电脑需在同一局域网，目标网卡需已启用唤醒。';
      const feedback = document.createElement('p');
      feedback.setAttribute('role', 'status');
      const button = document.createElement('button');
      button.className = 'button primary';
      button.type = 'submit';
      button.textContent = '发送唤醒请求';
      form.append(field, help, feedback, button);
      form.addEventListener('submit', async event => {
        event.preventDefault();
        const raw = mac.value.trim();
        if (!/^(?:[a-f0-9]{12}|[a-f0-9]{2}(?::[a-f0-9]{2}){5}|[a-f0-9]{2}(?:-[a-f0-9]{2}){5})$/i.test(raw)) {
          feedback.textContent = '请输入有效的 MAC 地址。';
          return;
        }
        button.disabled = true;
        try {
          await window.flashNative.wakeDevice(raw.replace(/[:-]/g, ''));
          library.wake[device.id] = raw;
          saveLibrary();
          feedback.textContent = '已发送唤醒请求。电脑启动后可刷新设备状态。';
        } catch { feedback.textContent = '未能发送唤醒请求，请检查局域网连接。'; }
        finally { button.disabled = false; }
      });
      toolList.replaceChildren(form);
      toolDialog.showModal();
      mac.focus();
    }
    $('desktop-quick-add').addEventListener('click', showQuickPicker);
    $('desktop-device-wake').addEventListener('click', () => {
      const device = deviceState?.devices.find(item => item.id === selected);
      if (device?.platform === 'windows' && device.id !== deviceState.ownId && !device.online) showWakeOptions(device);
    });

    menu.addEventListener('click', event => {
      const action = event.target.closest('button')?.dataset.deviceAction;
      const item = deviceState?.devices.find(device => device.id === selected);
      if (!item || !action) return;
      menu.hidePopover();
      if (action === 'refresh') { void deviceState.refresh(); return; }
      if (action === 'favorite') {
        library.favorites = library.favorites.includes(item.id) ? library.favorites.filter(id => id !== item.id)
          : [...library.favorites, item.id];
        saveLibrary();
        drawDeviceSelection();
        return;
      }
      pendingDeviceEdit = { action, item, state: deviceState };
      const rename = action === 'rename';
      $('desktop-device-dialog-title').textContent = rename ? '重命名设备' : '删除设备';
      $('desktop-device-name-field').hidden = !rename;
      $('desktop-device-name').disabled = !rename;
      $('desktop-device-name').value = item.name;
      $('desktop-device-remove-description').hidden = rename;
      $('desktop-device-remove-description').textContent = `将「${item.name}」从当前账号移除？`;
      $('desktop-device-dialog-error').hidden = true;
      $('desktop-device-submit').textContent = rename ? '保存' : '删除设备';
      deviceDialog.showModal();
      if (rename) $('desktop-device-name').select();
    });
    $('desktop-device-cancel').addEventListener('click', () => deviceDialog.close());
    deviceDialog.addEventListener('cancel', event => { if (editingDevice) event.preventDefault(); });
    $('desktop-device-form').addEventListener('submit', async event => {
      event.preventDefault();
      if (!pendingDeviceEdit || editingDevice) return;
      const { action, item, state } = pendingDeviceEdit;
      const submit = $('desktop-device-submit');
      const cancel = $('desktop-device-cancel');
      editingDevice = submit.disabled = cancel.disabled = true;
      try {
        if (action === 'rename') await state.rename(item.id, $('desktop-device-name').value);
        else {
          await state.remove(item.id);
          library.favorites = library.favorites.filter(id => id !== item.id);
          library.recent = library.recent.filter(id => id !== item.id);
          library.quick = library.quick.filter(entry => entry.id !== item.id);
          delete library.wake[item.id];
          if (libraryKey) {
            localStorage.removeItem(libraryKey + '/preview/' + item.id);
            localStorage.removeItem(libraryKey + '/route/' + item.id);
          }
          saveLibrary();
        }
        deviceDialog.close();
      } catch (error) {
        $('desktop-device-dialog-error').textContent = error.message;
        $('desktop-device-dialog-error').hidden = false;
      } finally {
        editingDevice = submit.disabled = cancel.disabled = false;
      }
    });

    function showTools(show) {
      tools.hidden = !show;
      options.setAttribute('aria-expanded', String(show));
      const interactive = Boolean(session?.control) && $('remote-view-only').getAttribute('aria-pressed') !== 'true';
      for (const button of remote.querySelectorAll('[data-remote-combo]')) button.disabled = !interactive || !session?.keyboard;
      syncDesktopTabs();
      if (show) {
        for (const label of menuList.querySelectorAll('[data-menu-shortcut]')) label.textContent = shortcutKey(label.dataset.menuShortcut);
        layoutDock();
        menuCategories[0]?.focus();
      } else {
        openSubmenu(null);
        if (session?.control && !remote.hidden) $('stage').focus({ preventScroll: true });
      }
    }

    async function refreshRemoteInfo() {
      const current = session;
      if (!current) return;
      if (connectedAt) capturePreview();
      const elapsed = connectedAt ? Math.floor((Date.now() - connectedAt) / 1000) : 0;
      const duration = [Math.floor(elapsed / 3600), Math.floor(elapsed / 60) % 60, elapsed % 60];
      $('remote-elapsed').textContent = duration.slice(duration[0] ? 0 : 1).map(n => String(n).padStart(2, '0')).join(':');
      const phase = current.phase;
      if (!phase?.pc) return;
      try {
        const report = await phase.pc.getStats();
        if (session !== current || current.phase !== phase) return;
        const rows = [...report.values()];
        const selectedPair = rows.find(row => row.type === 'transport' && row.selectedCandidatePairId);
        const pair = selectedPair && report.get(selectedPair.selectedCandidatePairId);
        const inbound = rows.find(row => row.type === 'inbound-rtp' && row.kind === 'video');
        if (!phase.playbackTimer) current.reportVideoPlayback(phase, inbound);
        if (phase.connected) {
          const label = current.routeLabel(phase, report, pair);
          const route = $('route-label');
          if (route.textContent !== label) route.textContent = label;
          if (!stats.hidden) $('remote-stats-route').textContent = label;
          if (pair && previewScope && previewScope === libraryKey && phase.routeLabel !== label) {
            phase.routeLabel = label;
            writeSetting(libraryKey + '/route/' + current.pairing.deviceId, label);
          }
        }
        if (stats.hidden) return;
        if (!phase.connected) $('remote-stats-route').textContent = '正在连接';
        const video = $('remote-video');
        const canvas = $('remote-canvas');
        const size = !video.hidden ? [video.videoWidth, video.videoHeight] : !canvas.hidden ? [canvas.width, canvas.height] : [];
        $('remote-stats-size').textContent = size[0] ? size.join(' × ') : '—';
        $('remote-stats-capture').textContent = { native: '原生', compatibility: '兼容', dxgi: 'DXGI', gpu: 'WGC GPU' }[current.capturePath] || '—';
        const rtt = pair?.currentRoundTripTime;
        $('remote-stats-rtt').textContent = Number.isFinite(rtt) ? `${Math.round(rtt * 1000)} ms` : '—';
        const hevc = phase.hevc?.active;
        for (const [element, duration, count] of [
          ['remote-stats-buffer', 'jitterBufferDelay', 'jitterBufferEmittedCount'],
          ['remote-stats-decode', 'totalDecodeTime', 'framesDecoded'],
        ]) {
          const samples = inbound?.[count] - lastStats?.[count];
          const delay = (inbound?.[duration] - lastStats?.[duration]) * 1000 / samples;
          const measured = !hevc && inbound?.id && lastStats?.id === inbound.id && samples > 0 && Number.isFinite(delay) && delay >= 0;
          $(element).textContent = measured ? delay.toFixed(1) + ' ms' : '—';
        }
        $('remote-stats-codec').textContent = hevc ? 'HEVC · Windows 原生' : report.get(inbound?.codecId)?.mimeType?.split('/')[1] || '—';
        if (hevc) {
          const { fps, mbps } = phase.hevc.metrics();
          $('remote-stats-fps').textContent = fps === undefined ? '—' : fps + ' fps';
          $('remote-stats-bitrate').textContent = mbps === undefined ? '—' : mbps.toFixed(1) + ' Mbps';
          $('remote-stats-loss').textContent = '—';
          lastStats = null;
          return;
        }
        if (!inbound) return;
        $('remote-stats-fps').textContent = Number.isFinite(inbound.framesPerSecond) ? `${Math.round(inbound.framesPerSecond)} fps` : '—';
        const total = inbound.packetsReceived + Math.max(inbound.packetsLost, 0);
        $('remote-stats-loss').textContent = total ? `${(Math.max(0, inbound.packetsLost) * 100 / total).toFixed(1)}%` : '—';
        if (lastStats?.id === inbound.id && inbound.timestamp > lastStats.timestamp) {
          const rate = Math.max(0, (inbound.bytesReceived - lastStats.bytesReceived) * 8 / (inbound.timestamp - lastStats.timestamp));
          $('remote-stats-bitrate').textContent = rate >= 1000 ? `${(rate / 1000).toFixed(1)} Mbps` : `${Math.round(rate)} kbps`;
        }
        lastStats = inbound;
      } catch { /* The session can close while statistics are being collected. */ }
    }

    function syncScreenModes() {
      const blocked = pendingScreenMode || session?.displayPending;
      const disabled = !!blocked || !session?.screenModes || !session.phase?.connected ||
        $('remote-view-only').getAttribute('aria-pressed') === 'true';
      for (const button of screenModeButtons) {
        const virtual = button.dataset.screenMode === 'virtual';
        const active = virtual ? session?.virtualActive : session?.superActive;
        button.textContent = (active ? '关闭' : '创建') + (virtual ? '虚拟屏' : '超级屏');
        button.disabled = disabled;
      }
      displaySelect.disabled = !!blocked || !session?.phase?.connected || session.displayCount <= 1;
    }

    function clearScreenModeRequest() {
      clearTimeout(pendingScreenMode?.timer);
      pendingScreenMode = undefined;
    }

    for (const button of screenModeButtons) button.addEventListener('click', () => {
      const mode = button.dataset.screenMode;
      const active = mode === 'virtual' ? session?.virtualActive : session?.superActive;
      const action = active ? `${mode}-off` : mode;
      if (!button.disabled && session?.screenMode(action)) {
        const timer = setTimeout(() => {
          clearScreenModeRequest();
          syncScreenModes();
          syncPrivacy();
          displayNote.hidden = false;
          displayNote.textContent = '显示模式切换超时，请重试。';
          layoutSubmenu();
        }, 25000);
        pendingScreenMode = { action, timer };
        syncScreenModes();
        syncPrivacy();
        displayNote.hidden = false;
        displayNote.textContent = '正在应用显示模式…';
        layoutSubmenu();
      }
    });

    const privacyButton = $('remote-privacy');
    const monitorPrivacyButton = $('remote-monitors-off');
    function syncPrivacy() {
      privacyButton.setAttribute('aria-pressed', String(session?.privacyEnabled === true));
      privacyButton.disabled = typeof session?.privacyEnabled !== 'boolean' || !session?.phase?.connected ||
        !!pendingScreenMode || $('remote-view-only').getAttribute('aria-pressed') === 'true';
      monitorPrivacyButton.hidden = !session?.monitorPrivacy;
      monitorPrivacyButton.setAttribute('aria-pressed', String(session?.monitorsOff === true));
      monitorPrivacyButton.disabled = privacyButton.disabled;
    }
    privacyButton.addEventListener('click', () => session?.screenMode(session.privacyEnabled ? 'privacy-off' : 'privacy'));
    monitorPrivacyButton.addEventListener('click', () => session?.screenMode(session.monitorsOff ? 'monitors-on' : 'monitors-off'));
    function openRemote(next) {
      privacyButton.disabled = true;
      privacyButton.setAttribute('aria-pressed', 'false');
      stats.hidden = !readSetting('flash.windows.showNetwork', false);
      $('remote-stats-toggle').setAttribute('aria-pressed', String(!stats.hidden));
      session = next;
      annotationDisplay = next.displayIndex;
      annotationDesktop = undefined;
      previewScope = next.pairing?.type === 'connect-device' ? libraryKey : null;
      lastCapture = 0;
      connectedAt = null;
      $('remote-title').textContent = next.deviceName || '远程桌面';
      $('route-label').dataset.connected = 'false';
      $('route-label').textContent = '正在连接';
      $('remote-elapsed').textContent = '00:00';
      $('remote-logo').hidden = displaysLabel.hidden = $('remote-elapsed').hidden = options.hidden = $('remote-home').hidden = false;
      $('remote-view-only').setAttribute('aria-pressed', String(!next.control || next.startViewOnly));
      $('remote-view-only').disabled = !next.control;
      syncDesktopTabs();
      displaySelect.replaceChildren();
      for (let index = 0; index < next.displayCount; index++) displaySelect.add(new Option(`显示屏 ${index + 1}`, index));
      clearScreenModeRequest();
      syncScreenModes();
      displayNote.hidden = true;
      volume.disabled = !next.receivesAudio;
      video.muted = !next.receivesAudio;
      volume.value = String(readSetting('flash.windows.remoteVolume', 100));
      video.volume = Number(volume.value) / 100;
      syncHostAudioMute();
      $('remote-power-tools').hidden = !next.powerAllowed;
      powerFeedback.hidden = true;
      for (const name of ['bitrate', 'framerate']) $('remote-' + name).disabled = !next.viewerOptions;
      $('remote-resolution').disabled = !next.resolutionOptions;
      const saved = readSetting('flash.windows.videoQuality', {});
      for (const [name, field] of qualityFields) {
        const inputs = [...field.querySelectorAll('input')];
        const choice = inputs.find(input => input.value === String(saved?.[name])) ??
          inputs.find(input => input.value === String(FlashSession.defaultVideoQuality[name]));
        choice.checked = true;
      }
      $('remote-quality-note').hidden = true;
      lastStats = undefined;
      timer = setInterval(refreshRemoteInfo, 1000);
    }

    function closeRemote() {
      session = connectedAt = null;
      clearScreenModeRequest();
      syncScreenModes();
      clearInterval(timer);
      showTools(false);
      clearFiles();
      if (recording?.state === 'recording') recording.stop();
      if (!annotation.hidden) toggleAnnotation();
      clearAnnotation();
      video.muted = true;
      $('desktop-return-remote').hidden = true;
      stats.hidden = true;
      $('remote-stats-toggle').setAttribute('aria-pressed', 'false');
      for (const value of stats.querySelectorAll('dd')) value.textContent = '—';
      if ($('remote-mini').getAttribute('aria-pressed') === 'true') void toggleMini();
      $('remote-scale').value = 'fit';
      $('stage').classList.remove('actual-size');
    }

    const actionBar = $('remote-actions');
    const anchor = document.createComment('control center');
    options.before(anchor);
    let dockEdge = 'top';
    let dockFraction = 0.75;
    let dockTimer;
    let drag;
    let suppressClick = false;

    function scheduleDockCollapse(delay) {
      clearTimeout(dockTimer);
      dockTimer = setTimeout(() => { delete options.dataset.dockActive; }, delay);
    }

    function revealDock() {
      if (document.fullscreenElement !== remote) return;
      options.dataset.dockActive = '';
      scheduleDockCollapse(1400);
    }

    function layoutSubmenu() {
      if (!submenu || tools.hidden) return;
      const bounds = remote.getBoundingClientRect();
      const primary = tools.getBoundingClientRect();
      const left = primary.left - submenu.offsetWidth - 7;
      const right = primary.right + 7;
      const availableRight = bounds.right - right;
      const preferRight = availableRight >= submenu.offsetWidth + 8 ||
        (left < bounds.left + 8 && availableRight >= primary.left - bounds.left);
      const x = Math.max(bounds.left + 8, Math.min(preferRight ? right : left, bounds.right - submenu.offsetWidth - 8));
      const anchorY = submenuTrigger.getBoundingClientRect().top - 4;
      const y = Math.max(bounds.top + 8, Math.min(anchorY, bounds.bottom - submenu.offsetHeight - 8));
      submenu.style.left = (x - primary.left) + 'px';
      submenu.style.top = (y - primary.top) + 'px';
    }

    function openSubmenu(trigger, focus = false) {
      clearTimeout(submenuHover);
      if (trigger !== submenuTrigger) {
        if (submenu) submenu.hidden = true;
        submenuTrigger?.setAttribute('aria-expanded', 'false');
        submenuTrigger = trigger;
        submenu = trigger ? $(trigger.getAttribute('aria-controls')) : null;
        if (submenu) {
          trigger.setAttribute('aria-expanded', 'true');
          submenu.hidden = false;
          if (submenu.id === 'remote-panel-sound') session?.requestHostAudioMute();
          layoutSubmenu();
        }
      }
      if (focus && submenu) {
        const input = submenu.querySelector('input:checked:not(:disabled), input[type="range"]:not(:disabled), select:not(:disabled), button:not([hidden]):not(:disabled)');
        (input ?? submenuTrigger).focus({ preventScroll: true });
      }
    }

    function layoutDock() {
      if (document.fullscreenElement !== remote) { layoutSubmenu(); return; }
      const maxX = Math.max(0, remote.clientWidth - options.offsetWidth);
      const maxY = Math.max(0, remote.clientHeight - options.offsetHeight);
      const centerX = remote.clientWidth * dockFraction - options.offsetWidth / 2;
      const x = dockEdge === 'top' ? Math.max(0, Math.min(centerX, maxX)) : dockEdge === 'left' ? 0 : maxX;
      const y = dockEdge === 'top' ? 0 : maxY * dockFraction;
      options.dataset.dockEdge = dockEdge;
      options.style.left = x + 'px';
      options.style.top = y + 'px';
      if (tools.hidden) return;
      const panelX = dockEdge === 'left' ? options.offsetWidth + 6 :
        dockEdge === 'right' ? x - tools.offsetWidth - 6 : x + (options.offsetWidth - tools.offsetWidth) / 2;
      tools.style.left = Math.max(0, Math.min(panelX, remote.clientWidth - tools.offsetWidth)) + 'px';
      tools.style.top = Math.max(0, Math.min(dockEdge === 'top' ? options.offsetHeight + 6 : y,
        remote.clientHeight - tools.offsetHeight)) + 'px';
      layoutSubmenu();
    }

    document.addEventListener('fullscreenchange', () => {
      showTools(false);
      if (document.fullscreenElement === remote) {
        options.removeAttribute('title');
        remote.append(options, tools);
        layoutDock();
        revealDock();
      } else {
        clearTimeout(dockTimer);
        delete options.dataset.dockActive;
        options.title = options.getAttribute('aria-label');
        anchor.after(options);
        actionBar.append(tools);
        for (const element of [tools, options]) {
          element.style.removeProperty('left');
          element.style.removeProperty('top');
        }
      }
    });
    window.addEventListener('resize', layoutDock);
    menuList.addEventListener('scroll', layoutSubmenu, { passive: true });
    for (const category of menuCategories) {
      category.addEventListener('pointerenter', event => {
        clearTimeout(submenuHover);
        if (event.pointerType === 'mouse') submenuHover = setTimeout(() => openSubmenu(category), 90);
      });
      category.addEventListener('pointerleave', () => clearTimeout(submenuHover));
      category.addEventListener('click', event => openSubmenu(category, !event.detail));
    }
    menuList.addEventListener('keydown', event => {
      const button = event.target.closest('button');
      if (!button) return;
      if (event.key === 'ArrowRight' && button.hasAttribute('data-remote-submenu')) {
        event.preventDefault();
        openSubmenu(button, true);
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const items = [...menuList.querySelectorAll('button:not([hidden]):not(:disabled)')];
        const step = event.key === 'ArrowDown' ? 1 : -1;
        items[(items.indexOf(button) + items.length + step) % items.length]?.focus();
      }
    });
    options.title = options.getAttribute('aria-label');
    options.addEventListener('pointerenter', revealDock);
    options.addEventListener('pointerleave', () => {
      if (document.fullscreenElement === remote) scheduleDockCollapse(350);
    });
    options.addEventListener('pointerdown', event => {
      suppressClick = false;
      if (document.fullscreenElement !== remote || event.button !== 0) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
      options.dataset.dragging = '';
      options.setPointerCapture(event.pointerId);
    });
    options.addEventListener('pointermove', event => {
      revealDock();
      if (drag?.id !== event.pointerId) return;
      const x = event.clientX, y = event.clientY;
      if (!suppressClick && Math.hypot(x - drag.x, y - drag.y) < 5) return;
      suppressClick = true;
      const width = remote.clientWidth, height = remote.clientHeight;
      dockEdge = y <= Math.min(x, width - x) ? 'top' : x < width / 2 ? 'left' : 'right';
      dockFraction = Math.max(0, Math.min(1, dockEdge === 'top' ? x / width : y / height));
      layoutDock();
    });
    options.addEventListener('lostpointercapture', () => {
      drag = null;
      delete options.dataset.dragging;
    });
    options.addEventListener('click', event => {
      if (!suppressClick || !event.detail) showTools(tools.hidden);
      suppressClick = false;
    });
    document.addEventListener('pointerdown', event => {
      if (!tools.hidden && !tools.contains(event.target) && !options.contains(event.target)) showTools(false);
    });
    remote.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !tools.hidden) {
        event.preventDefault();
        if (submenu) {
          const trigger = submenuTrigger;
          openSubmenu(null);
          trigger.focus();
        } else showTools(false);
      }
    });
    $('remote-view-only').addEventListener('click', event => {
      const button = event.currentTarget;
      const enabled = button.getAttribute('aria-pressed') !== 'true';
      button.setAttribute('aria-pressed', String(enabled));
      setViewOnly(enabled);
      syncPrivacy();
      syncScreenModes();
      syncHostAudioMute();
      for (const shortcut of remote.querySelectorAll('[data-remote-combo]')) shortcut.disabled = enabled || !session?.keyboard;
      syncDesktopTabs();
    });
    $('remote-stats-toggle').addEventListener('click', event => {
      stats.hidden = !stats.hidden;
      writeSetting('flash.windows.showNetwork', !stats.hidden);
      event.currentTarget.setAttribute('aria-pressed', String(!stats.hidden));
      void refreshRemoteInfo();
    });
    $('remote-menu-fullscreen').addEventListener('click', () => { showTools(false); $('fullscreen-button').click(); });
    $('remote-menu-stop').addEventListener('click', () => requestStop());
    $('remote-home').addEventListener('click', () => {
      showTools(false);
      if ($('remote-mini').getAttribute('aria-pressed') === 'true') void toggleMini();
      $('desktop-return-remote').hidden = false;
      if (session?.pairing) showView('devices');
      hideViewer();
    });
    $('desktop-return-remote').addEventListener('click', () => {
      $('desktop-return-remote').hidden = true;
      resumeViewer();
    });
    volume.addEventListener('input', () => {
      video.volume = Number(volume.value) / 100;
      writeSetting('flash.windows.remoteVolume', Number(volume.value));
    });
    mute.addEventListener('click', () => {
      if (!mute.disabled) session?.requestHostAudioMute(!session.phase.hostAudioMuted);
    });
    function requestDisplay(index) {
      if (pendingScreenMode || !session?.selectDisplay(index)) {
        if (session) displaySelect.value = String(session.displayIndex);
        return;
      }
      syncScreenModes();
      displayNote.hidden = false;
      displayNote.textContent = '正在切换显示器…';
    }
    displaySelect.addEventListener('change', () => requestDisplay(Number(displaySelect.value)));
    function cycleDisplay(step) {
      if (session?.displayCount > 1) requestDisplay((session.displayIndex + step + session.displayCount) % session.displayCount);
    }
    $('remote-scale').addEventListener('change', event => {
      $('stage').classList.toggle('actual-size', event.target.value === 'actual');
      drawAnnotations();
    });

    async function toggleMini() {
      const button = $('remote-mini');
      const enabled = button.getAttribute('aria-pressed') !== 'true';
      if (enabled && document.fullscreenElement) await document.exitFullscreen();
      try {
        const applied = await window.flashNative.setMiniWindow(enabled, Number($('remote-opacity').value) / 100);
        button.setAttribute('aria-pressed', String(applied));
        if (applied) showTools(false);
      } catch { /* The viewer can close while the window is resized. */ }
    }
    $('remote-mini').addEventListener('click', toggleMini);
    $('remote-opacity').addEventListener('change', event => {
      if ($('remote-mini').getAttribute('aria-pressed') === 'true') {
        void window.flashNative.setMiniWindow(true, Number(event.target.value) / 100).catch(() => {});
      }
    });
    function applyViewerQuality() {
      const { resolution, framerate, bitrate } = selectedVideoQuality();
      return session?.setViewerQuality(bitrate, framerate, session.resolutionOptions ? resolution : undefined);
    }
    function selectedVideoQuality() {
      return Object.fromEntries(qualityFields.map(([name, field]) =>
        [name, Number(field.querySelector('input:checked').value)]));
    }
    for (const [, field] of qualityFields) {
      field.addEventListener('change', () => {
        writeSetting('flash.windows.videoQuality', selectedVideoQuality());
        if (applyViewerQuality()) {
          $('remote-quality-note').hidden = false;
          $('remote-quality-note').textContent = '正在应用画质…';
          layoutSubmenu();
        }
      });
    }
    function saveScreenshot() {
      const capture = video.hidden ? $('remote-canvas') : video;
      const width = capture.videoWidth || capture.width;
      const height = capture.videoHeight || capture.height;
      if (capture.hidden || !width || !height) return;
      const snapshot = document.createElement('canvas');
      snapshot.width = width;
      snapshot.height = height;
      snapshot.getContext('2d').drawImage(capture, 0, 0);
      snapshot.toBlob(async blob => {
        if (blob) await window.flashNative.saveFile('闪控截图.png', await blob.arrayBuffer()).catch(() => {});
      }, 'image/png');
    }
    $('remote-screenshot').addEventListener('click', saveScreenshot);

    function drawAnnotations() {
      const picture = pictureBounds();
      const width = Math.round(annotation.clientWidth * devicePixelRatio);
      const height = Math.round(annotation.clientHeight * devicePixelRatio);
      if (!width || !height) return;
      if (annotation.width !== width || annotation.height !== height) {
        annotation.width = width;
        annotation.height = height;
      }
      annotationContext.clearRect(0, 0, width, height);
      if (!picture) return;
      const left = (picture.left - picture.viewport.left) * devicePixelRatio;
      const top = (picture.top - picture.viewport.top) * devicePixelRatio;
      const imageWidth = picture.width * devicePixelRatio;
      const imageHeight = picture.height * devicePixelRatio;
      annotationContext.save();
      annotationContext.beginPath();
      annotationContext.rect(left, top, imageWidth, imageHeight);
      annotationContext.clip();
      annotationContext.lineCap = annotationContext.lineJoin = 'round';
      for (const path of strokes) {
        annotationContext.beginPath();
        annotationContext.moveTo(left + path[0].x * imageWidth, top + path[0].y * imageHeight);
        for (const point of path) annotationContext.lineTo(left + point.x * imageWidth, top + point.y * imageHeight);
        if (path.length === 1) annotationContext.lineTo(left + path[0].x * imageWidth + 0.01, top + path[0].y * imageHeight);
        annotationContext.lineWidth = 5 * devicePixelRatio;
        annotationContext.strokeStyle = '#191919';
        annotationContext.stroke();
        annotationContext.lineWidth = 2 * devicePixelRatio;
        annotationContext.strokeStyle = '#ffffff';
        annotationContext.stroke();
      }
      annotationContext.restore();
    }
    new ResizeObserver(drawAnnotations).observe(annotation);
    video.addEventListener('resize', drawAnnotations);

    function flushInk() {
      clearTimeout(annotationTimer);
      annotationTimer = undefined;
      drawAnnotations();
      if (pendingInk.length && session?.sendScreenAnnotation(inkStarted ? 'append' : 'start', pendingInk)) inkStarted = true;
      pendingInk = [];
    }

    function addAnnotationPoint(point) {
      stroke.push(point);
      if (pendingInk.length === 16) pendingInk[15] = point;
      else pendingInk.push(point);
      annotationTimer ??= setTimeout(flushInk, 16);
    }

    function clearAnnotation() {
      clearTimeout(annotationTimer);
      annotationTimer = undefined;
      const pointer = annotationPointer;
      annotationPointer = undefined;
      if (pointer !== undefined && annotation.hasPointerCapture(pointer)) annotation.releasePointerCapture(pointer);
      pendingInk = [];
      inkStarted = false;
      stroke = undefined;
      strokes.length = 0;
      session?.sendScreenAnnotation('clear');
      drawAnnotations();
    }
    function toggleAnnotation() {
      annotation.hidden = !annotation.hidden;
      annotateButton.setAttribute('aria-pressed', String(!annotation.hidden));
      $('remote-annotation-clear').hidden = annotation.hidden;
      if (!annotation.hidden) { releaseInputs(); $('stage').blur(); showTools(false); drawAnnotations(); }
      else clearAnnotation();
    }
    function annotationPoint(event, insideOnly = false) {
      const picture = pictureBounds();
      if (!picture) return null;
      const x = (event.clientX - picture.left) / picture.width;
      const y = (event.clientY - picture.top) / picture.height;
      if (insideOnly && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
      return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
    }
    annotation.addEventListener('pointerdown', event => {
      event.stopPropagation();
      if (event.button !== 0 || stroke) return;
      const point = annotationPoint(event, true);
      if (!point) return;
      if (strokes.length === 60) strokes.shift();
      annotationPointer = event.pointerId;
      inkStarted = false;
      stroke = [];
      strokes.push(stroke);
      annotation.setPointerCapture(event.pointerId);
      addAnnotationPoint(point);
      drawAnnotations();
    });
    annotation.addEventListener('pointermove', event => {
      event.stopPropagation();
      if (!stroke || event.pointerId !== annotationPointer || stroke.length >= 1500) return;
      const point = annotationPoint(event);
      if (point) addAnnotationPoint(point);
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      annotation.addEventListener(type, event => {
        event.stopPropagation();
        if (event.pointerId !== annotationPointer) return;
        flushInk();
        annotationPointer = stroke = undefined;
      });
    }
    annotation.addEventListener('wheel', event => event.stopPropagation());
    annotateButton.addEventListener('click', toggleAnnotation);
    $('remote-annotation-clear').addEventListener('click', clearAnnotation);
    const recordButton = $('remote-record');
    recordButton.addEventListener('click', () => {
      if (recording?.state === 'recording') { recording.stop(); return; }
      if (!video.srcObject || (video.hidden && $('remote-canvas').hidden) || !MediaRecorder.isTypeSupported('video/webm')) return;
      const recorder = new MediaRecorder(video.srcObject, { mimeType: 'video/webm', videoBitsPerSecond: 1800000 });
      const chunks = [];
      let bytes = 0;
      recording = recorder;
      recordButton.textContent = '结束录制并保存';
      recorder.addEventListener('dataavailable', event => {
        if (bytes + event.data.size > 32 * 1024 * 1024) {
          if (recorder.state === 'recording') recorder.stop();
          return;
        }
        if (event.data.size) chunks.push(event.data);
        bytes += event.data.size;
        if (bytes >= 30 * 1024 * 1024 && recorder.state === 'recording') recorder.stop();
      });
      recorder.addEventListener('stop', async () => {
        if (recording === recorder) {
          recording = undefined;
          recordButton.textContent = '录制远程画面';
        }
        if (bytes) {
          const blob = new Blob(chunks, { type: recorder.mimeType });
          await window.flashNative.saveFile('闪控录屏.webm', await blob.arrayBuffer()).catch(() => {});
        }
      }, { once: true });
      recorder.start(1000);
    });

    const shortcutActions = {
      fullscreen: () => $('fullscreen-button').click(),
      viewOnly: () => $('remote-view-only').click(),
      tools: () => showTools(tools.hidden),
      stats: () => $('remote-stats-toggle').click(),
      screenshot: saveScreenshot,
      mini: toggleMini,
      previousScreen: () => cycleDisplay(-1),
      nextScreen: () => cycleDisplay(1),
      annotate: toggleAnnotation,
    };
    const shortcutList = $('desktop-shortcut-list');
    function keyChord(event) {
      if (!event.ctrlKey && !event.altKey && !event.shiftKey) return '';
      const key = event.key.length === 1 && event.key !== ' ' ? event.key.toUpperCase()
        : ({ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓'})[event.key]
          ?? (/^F(?:[1-9]|1[0-2])$/.test(event.key) ? event.key : '');
      if (!key || event.metaKey) return '';
      return [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', key].filter(Boolean).join('+');
    }
    function shortcutKey(id) { return shortcuts[id] ?? defaults[id].keys; }
    function renderShortcuts() {
      shortcutList.replaceChildren();
      for (const [id, { label }] of Object.entries(defaults)) {
        const row = document.createElement('div');
        row.className = 'desktop-setting-row';
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'button quiet compact';
        button.textContent = shortcutKey(id);
        button.setAttribute('aria-label', label + '，当前 ' + button.textContent);
        button.addEventListener('click', () => { button.dataset.editing = 'true'; button.textContent = '按下组合键'; });
        button.addEventListener('blur', () => { delete button.dataset.editing; button.textContent = shortcutKey(id); });
        button.addEventListener('keydown', event => {
          if (!button.dataset.editing) return;
          if (event.key === 'Escape') { event.preventDefault(); button.blur(); return; }
          if (event.key === 'Tab') return;
          event.preventDefault();
          const chord = keyChord(event);
          if (!chord) return;
          if (Object.keys(defaults).some(other => other !== id && shortcutKey(other) === chord)) {
            button.textContent = '请使用其他组合键';
            return;
          }
          shortcuts[id] = chord;
          writeSetting('flash.windows.shortcuts', shortcuts);
          button.blur();
          button.focus();
        });
        row.append(label, button);
        shortcutList.append(row);
      }
    }
    renderShortcuts();
    $('desktop-shortcut-reset').addEventListener('click', () => {
      shortcuts = {};
      writeSetting('flash.windows.shortcuts', shortcuts);
      renderShortcuts();
    });
    const consumedKeys = new Set();
    remote.addEventListener('keydown', event => {
      if (event.target.matches('input, select, textarea')) return;
      const chord = keyChord(event);
      const id = chord && Object.keys(defaults).find(key => shortcutKey(key) === chord);
      if (!id) return;
      event.preventDefault();
      event.stopPropagation();
      consumedKeys.add(event.code);
      if (!event.repeat) shortcutActions[id]();
    }, true);
    remote.addEventListener('keyup', event => {
      if (consumedKeys.delete(event.code)) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, true);

    function requestStop() {
      showTools(false);
      stop();
    }

    function displayChanged({ ok, index, error }) {
      if (ok && Number.isInteger(index) && index !== annotationDisplay) {
        annotationDisplay = index;
        clearAnnotation();
      }
      if (session && displaySelect.options.length !== session.displayCount) {
        displaySelect.replaceChildren(...Array.from({length: session.displayCount}, (_, i) => new Option('显示屏 ' + (i + 1), i)));
      }
      displaySelect.value = String(index);
      syncScreenModes();
      if (!pendingScreenMode) {
        displayNote.hidden = ok;
        displayNote.textContent = ok ? '' : (error || '无法切换到该显示器。');
      }
      layoutSubmenu();
    }

    return {
      syncPrivacy, syncScreenModes, syncHostAudioMute, displayChanged, showView, showDevices, showSessionStatus, openRemote, closeRemote, requestStop, fileEvent, clearAnnotation,
      openFiles: showFileDialog,
      allowsIncoming: kind => access[kind] === true,
      showHostDevice() { if (deviceState?.ownId) openDevice(deviceState.ownId); },
      qualityChanged(result) {
        const note = $('remote-quality-note');
        note.hidden = false;
        note.textContent = result.ok
          ? (result.framerate > 0 ? `已应用 · 目标 ${result.framerate} fps` : '已应用画质设置。')
          : '被控设备无法应用此设置。';
        layoutSubmenu();
      },
      screenModeChanged(result) {
        if (!result.mode || pendingScreenMode?.action === result.mode) clearScreenModeRequest();
        if (result.ok && ['privacy', 'privacy-off', 'monitors-off', 'monitors-on'].includes(result.mode)) clearAnnotation();
        syncPrivacy();
        displayChanged({ ...result, error: result.error || '无法应用显示模式。' });
      },
      virtualDesktopChanged(result) {
        const index = session?.virtualDesktops?.index;
        if (index >= 0 && index !== annotationDesktop) {
          if (annotationDesktop !== undefined) clearAnnotation();
          annotationDesktop = index;
        }
        syncDesktopTabs();
        if (result.ok === false) {
          const action = { new: '新建', switch: '切换', close: '关闭' }[result.action];
          toast(`被控电脑未能${action}桌面。`);
        }
      },
      powerResult(ok) {
        powerFeedback.hidden = false;
        powerFeedback.textContent = ok ? '被控电脑已接受请求。' : '被控电脑未执行此操作。';
      },
      connected() {
        if (!session) return;
        syncScreenModes();
        syncHostAudioMute();
        const current = session;
        const launch = current.quickLaunch;
        if (launch) {
          current.quickLaunch = undefined;
          toast(`正在启动「${launch.name}」…`);
          void current.launchApp(launch.id).then(ok => {
            if (session === current) toast(ok ? `已在被控电脑上启动「${launch.name}」。`
              : `被控电脑未能启动「${launch.name}」。`);
          });
        }
        if (!connectedAt) {
          if (session.pairing) rememberConnection(session.pairing.deviceId);
          else {
            assistHistory = [Date.now(), ...assistHistory].slice(0, 8);
            writeSetting(assistHistoryKey, assistHistory);
            renderLibrary();
          }
        }
        applyViewerQuality();
        syncDesktopTabs();
        connectedAt ??= Date.now();
        void refreshRemoteInfo();
      },
    };
  }

  globalThis.FlashDesktop = Object.freeze({ setupDesktop });
})();
