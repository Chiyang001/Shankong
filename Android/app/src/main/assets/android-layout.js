globalThis.FlashAndroid = Object.freeze({ setup: function setupAndroid({ accounts, toast, setViewOnly, viewerState, sendInput, releaseInputs, inputPoint, pictureBounds, getSession, setViewerVisible, stopConnection }) {
  const $ = id => document.getElementById(id);
  const home = $('home');
  const remote = $('remote');
  const stage = $('stage');
  const keysButton = $('keys-button');
  const keyBar = $('key-bar');
  const permission = $('permission-label');
  const rightClick = $('right-click');
  const native = window.flashNative;
  if (native?.platform !== 'android') return;

  function syncHostTitle() {
    const tablet = native.formFactor === 'tablet';
    const title = document.querySelector('.host-panel .panel-title');
    title.querySelector('i').className = tablet ? 'icon icon-tablet' : 'icon icon-phone';
    title.querySelector('h2').textContent = tablet ? '共享这台平板' : '共享这台手机';
  }
  syncHostTitle();

  const touchNotice = $('android-touch-notice');
  const touchSettings = $('android-touch-notice-settings');
  let resumeApproval;
  function dismissTouchNotice() {
    touchNotice.hidden = true;
    touchNotice.removeAttribute('data-role');
    const resume = resumeApproval;
    resumeApproval = undefined;
    resume?.();
  }
  function showTouchPermission(role, resume) {
    resumeApproval = resume;
    touchNotice.dataset.role = role;
    touchNotice.hidden = false;
    touchSettings.hidden = role !== 'host';
    $('android-touch-notice-title').textContent = role === 'host' ? '远程触控尚未开启' : '被控手机尚未开启远程触控';
    $('android-touch-notice-detail').textContent = role === 'host'
      ? '请在系统无障碍设置中开启「闪控远程触控」，以允许对方操作这台手机。'
      : '请在被控手机的系统无障碍设置中开启「闪控远程触控」，然后重新连接。';
    window.scrollTo(0, 0);
  }
  async function refreshTouchPermission() {
    if (document.hidden || touchNotice.dataset.role !== 'host') return;
    if (await native.accessibilityReady().catch(() => false) && touchNotice.dataset.role === 'host') dismissTouchNotice();
  }
  touchSettings.addEventListener('click', () => {
    void native.openAccessibility().catch(() => toast('无法打开系统无障碍设置。'));
  });
  $('android-touch-notice-close').addEventListener('click', dismissTouchNotice);
  document.addEventListener('visibilitychange', refreshTouchPermission);
  window.addEventListener('focus', refreshTouchPermission);

  const login = $('account-open');
  const navigation = home.querySelector('.android-nav');
  const refreshButton = $('android-refresh');
  $('android-login').addEventListener('click', () => login.click());
  refreshButton.addEventListener('click', async () => {
    if (!login.hidden) { toast('登录后可以刷新设备列表'); return; }
    refreshButton.setAttribute('aria-busy', 'true');
    refreshButton.disabled = true;
    try {
      toast(await accounts.refresh() ? '设备列表已刷新' : '设备列表刷新失败，请重试');
    } finally {
      refreshButton.removeAttribute('aria-busy');
      refreshButton.disabled = false;
    }
  });

  const appearances = { system: '跟随系统', light: '浅色', dark: '深色' };
  const appearanceDialog = $('appearance-dialog');
  FlashAndroidUpdates.setup({ native, isBusy: () => Boolean(getSession()) });
  $('about-button').addEventListener('click', () => {
    $('about-dialog').showModal();
    native.getVersion().then(version => { $('about-version').textContent = version; }).catch(() => {});
  });
  $('about-close').addEventListener('click', () => $('about-dialog').close());
  $('appearance-button').addEventListener('click', () => appearanceDialog.showModal());
  $('appearance-close').addEventListener('click', () => appearanceDialog.close());
  let appearanceMode = 'system';
  appearanceDialog.addEventListener('change', async event => {
    const control = event.target;
    if (control.name !== 'appearance') return;
    try {
      await native.setAppearance(control.value);
    } catch {
      appearanceDialog.querySelector(`input[value="${appearanceMode}"]`).checked = true;
    }
  });
  window.addEventListener('flash-appearance', ({ detail }) => {
    syncHostTitle();
    if (!Object.hasOwn(appearances, detail.mode)) return;
    appearanceMode = detail.mode;
    document.documentElement.dataset.theme = detail.dark ? 'dark' : 'light';
    appearanceDialog.querySelector(`input[value="${appearanceMode}"]`).checked = true;
    $('appearance-value').textContent = appearances[appearanceMode];
  });

  let activePage = 'devices';
  const filters = $('android-device-filters');
  const restore = $('android-restore-device');
  const assistHistoryKey = 'flash.android.assist-history';
  const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
  const rememberedSessions = new WeakSet();
  let deviceView = 'available';
  let selected;
  let deviceEntries = [];
  let deviceState;
  let libraryKey;
  let favorites = [];
  let recent = [];
  let restoring = false;
  let assistHistory = readList(assistHistoryKey).filter(time => Number.isFinite(time) && time > 0 && time <= 8.64e15);
  let sessionName = '';
  let connectionStatus;
  let connectionAttempt;
  const connect = $('android-connect');
  const connectLabel = $('android-connect-label');
  const connectDetail = $('android-connect-detail');
  const cancelConnection = $('android-cancel-connect');
  const sessionStrip = home.querySelector('.session-strip');
  const collapsed = new Set();
  const search = $('device-search');
  const searchToggle = $('device-search-toggle');
  const layout = $('device-layout');
  const gallery = $('android-device-groups');
  const avatarPicker = $('avatar-dialog');
  const animalNames = new Map([...document.querySelectorAll('symbol[data-avatar]')].map(node => [node.id, node.dataset.avatar]));
  let animal;
  let draftAnimal;
  let lastGallery = '';

  function randomAnimal(except) {
    const choices = [...animalNames.keys()].filter(id => id !== except);
    return choices[Math.floor(Math.random() * choices.length)];
  }
  function displayAnimal() {
    for (const button of document.querySelectorAll('.avatar-button')) {
      button.querySelector('i').hidden = Boolean(animal);
      button.querySelector('svg').toggleAttribute('hidden', !animal);
      button.querySelector('use').setAttribute('href', animal ? '#' + animal : '');
    }
    $('profile-avatar').setAttribute('aria-label', animal ? '更换头像' : '登录');
    $('profile-shortcut').setAttribute('aria-label', animal ? '账号设置' : '登录');
  }
  function previewAnimal(id) {
    draftAnimal = id;
    const preview = avatarPicker.querySelector('.animal-choice svg');
    preview.querySelector('use').setAttribute('href', '#' + id);
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      preview.animate([{ transform: 'scale(.86) rotate(-7deg)' }, { transform: 'scale(1.06)' }, { transform: 'none' }], 260);
    }
    $('animal-name').textContent = animalNames.get(id);
    for (const button of $('animal-library').children) button.setAttribute('aria-pressed', String(button.dataset.id === id));
  }
  for (const [id, name] of animalNames) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.id = id;
    button.setAttribute('aria-label', name);
    button.innerHTML = '<svg viewBox="0 0 100 100"><use/></svg>';
    button.querySelector('use').setAttribute('href', '#' + id);
    button.addEventListener('click', () => previewAnimal(id));
    $('animal-library').append(button);
  }
  $('profile-shortcut').addEventListener('click', () => libraryKey ? showPage('profile') : login.click());
  $('profile-avatar').addEventListener('click', () => {
    if (!animal) return login.click();
    avatarPicker.showModal();
    previewAnimal(animal);
  });
  $('random-animal').addEventListener('click', () => previewAnimal(randomAnimal(draftAnimal)));
  $('avatar-close').addEventListener('click', () => avatarPicker.close());
  $('save-animal').addEventListener('click', () => {
    if (!libraryKey || !draftAnimal) return;
    animal = draftAnimal;
    saveList(libraryKey + '/avatar', [animal]);
    displayAnimal();
    avatarPicker.close();
  });
  function setLayout(compact) {
    gallery.classList.toggle('compact', compact);
    layout.setAttribute('aria-label', compact ? '切换到卡片' : '切换到列表');
    layout.firstElementChild.toggleAttribute('hidden', compact);
    layout.lastElementChild.toggleAttribute('hidden', !compact);
  }
  displayAnimal();
  setLayout(readList('flash.android.layout')[0] === 'list');
  layout.addEventListener('click', () => {
    setLayout(!gallery.classList.contains('compact'));
    saveList('flash.android.layout', [gallery.classList.contains('compact') ? 'list' : 'cards']);
    lastGallery = '';
    renderGroups();
  });
  function toggleSearch(open) {
    search.hidden = !open;
    searchToggle.setAttribute('aria-expanded', String(open));
    if (open) search.focus();
    else search.value = '';
  }
  searchToggle.addEventListener('click', () => { toggleSearch(search.hidden); renderGroups(); });
  search.addEventListener('input', renderGroups);

  function selectedDevice() {
    const entry = deviceEntries.find(device => device.id === selected);
    if (!entry) return;
    const session = getSession();
    const connectable = !entry.own;
    const canResume = connectable && session?.pairing?.deviceId === entry.id;
    const canConnect = connectable && entry.online && !entry.busy && !session && !deviceState.busy;
    return { ...entry, canConnect, canResume };
  }

  function readList(key) {
    if (!key) return [];
    try {
      const stored = JSON.parse(localStorage.getItem(key));
      return Array.isArray(stored) ? stored : [];
    } catch { return []; }
  }

  function saveList(key, entries) {
    try { localStorage.setItem(key, JSON.stringify(entries)); } catch { /* Keep the list for this run. */ }
  }

  function saveLibrary() {
    if (!libraryKey) return;
    saveList(libraryKey + '/favorites', favorites);
    saveList(libraryKey + '/recent', recent);
  }

  function rememberConnection(session) {
    if (session.role !== 'controller' || rememberedSessions.has(session)) return;
    rememberedSessions.add(session);
    const id = session.pairing?.deviceId;
    if (id && libraryKey) {
      recent = [id, ...recent.filter(entry => entry !== id)].slice(0, 8);
      saveLibrary();
    } else if (!session.pairing) {
      assistHistory = [Date.now(), ...assistHistory].slice(0, 8);
      saveList(assistHistoryKey, assistHistory);
    }
    renderGroups();
    renderDetail();
  }

  function showPage(page) {
    if (activePage === page && home.dataset.page === page) return;
    activePage = page;
    home.dataset.page = page;
    for (const name of ['devices', 'assist', 'profile', 'detail']) $('android-' + name).hidden = name !== page;
    for (const item of navigation.children) {
      if (item.dataset.page === (page === 'detail' ? 'devices' : page)) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
    renderConnectionStatus();
    window.scrollTo(0, 0);
  }

  navigation.addEventListener('click', event => {
    const page = event.target.closest('button')?.dataset.page;
    if (page) showPage(page);
  });
  window.addEventListener('flash-android-back', event => {
    if (!event.defaultPrevented && activePage === 'devices' && !search.hidden) {
      event.preventDefault();
      toggleSearch(false);
      renderGroups();
      return;
    }
    if (event.defaultPrevented || activePage === 'devices') return;
    event.preventDefault();
    showPage('devices');
  });
  $('android-back').addEventListener('click', () => showPage('devices'));
  $('android-use-invite').addEventListener('click', () => showPage('assist'));
  filters.addEventListener('click', event => {
    const view = event.target.closest('button')?.dataset.deviceView;
    if (!view || view === deviceView) return;
    deviceView = view;
    toggleSearch(false);
    renderGroups();
  });

  function showDeviceState(element, entry) {
    element.dataset.state = entry.own ? 'own' : entry.busy ? 'busy' : entry.online ? 'online' : 'offline';
    element.textContent = {
      own: '本机', online: '在线', offline: '离线', busy: '使用中',
    }[element.dataset.state];
  }

  function renderGroups() {
    const target = gallery;
    target.replaceChildren();
    const query = search.value.trim().toLowerCase();
    const matches = deviceEntries.filter(item => !query ||
      [item.name, item.platform, FlashAccounts.deviceLabel(item)].some(value => value.toLowerCase().includes(query)));
    const computers = matches.filter(entry => entry.platform === 'windows');
    const phones = matches.filter(entry => entry.platform === 'android');
    const remoteDevices = matches.filter(entry => !entry.own);
    const signedIn = Boolean(deviceState?.accountEmail);
    const catalog = {
      available: [['在线设备', remoteDevices.filter(entry => entry.online)], ['离线设备', remoteDevices.filter(entry => !entry.online)]],
      all: [['电脑', computers], ['手机／平板', phones]],
      favorites: [['已收藏', remoteDevices.filter(entry => favorites.includes(entry.id))]],
      recent: [['账号设备', recent.flatMap(id => remoteDevices.filter(entry => entry.id === id))]],
    };
    const groups = catalog[deviceView];
    $('android-devices').classList.toggle('guest', !signedIn);
    $('android-devices').querySelector('.android-page-actions').hidden = !signedIn;
    filters.hidden = !signedIn && !assistHistory.length;
    let visibleFilters = 0;
    for (const button of filters.children) {
      const view = button.dataset.deviceView;
      button.hidden = !signedIn && ['all', 'favorites'].includes(view);
      button.setAttribute('aria-pressed', String(view === deviceView));
      if (button.hidden) continue;
      if (view === deviceView) filters.style.setProperty('--filter-index', visibleFilters);
      visibleFilters++;
    }
    filters.style.setProperty('--filter-count', visibleFilters);
    const showEmpty = !groups.some(([, entries]) => entries.length);
    $('android-account-empty').hidden = !!query || !showEmpty || !['available', 'all'].includes(deviceView);
    if (showEmpty && (query || deviceView === 'favorites' || deviceView === 'recent' && !assistHistory.length)) {
      const message = document.createElement('p');
      message.className = 'android-library-empty';
      message.textContent = query ? '没有匹配的设备' : deviceView === 'favorites' ? '点按设备卡片上的星标，收藏常用设备。' : '暂无连接记录。';
      target.append(message);
    }
    const signature = JSON.stringify([deviceView, groups.map(([, items]) => items.map(item => item.id))]);
    const reveal = signature !== lastGallery && !query;
    lastGallery = signature;
    let index = 0;
    for (const [label, entries] of groups) {
      if (!entries.length) continue;
      const group = document.createElement('section');
      const heading = document.createElement('h2');
      group.className = 'android-device-group';
      const rows = document.createElement('div');
      rows.className = 'android-device-list';
      if (deviceView !== 'available') heading.textContent = label;
      else {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'android-device-group-toggle';
        toggle.textContent = label;
        toggle.setAttribute('aria-expanded', String(!collapsed.has(label)));
        toggle.addEventListener('click', () => {
          if (collapsed.has(label)) collapsed.delete(label);
          else collapsed.add(label);
          rows.hidden = collapsed.has(label);
          toggle.setAttribute('aria-expanded', String(!rows.hidden));
        });
        rows.hidden = collapsed.has(label);
        heading.append(toggle);
      }
      group.append(heading, rows);
      for (const entry of entries) {
        const card = document.createElement('article');
        card.className = 'mobile-device';
        card.dataset.deviceId = entry.id;
        card.dataset.online = String(entry.online);
        const kind = FlashAccounts.deviceKind(entry);
        card.dataset.kind = kind;
        if (reveal) {
          card.classList.add('reveal');
          card.style.animationDelay = Math.min(index++, 5) * 40 + 'ms';
        }
        card.innerHTML = `<button type="button" class="device-open">
          <span class="device-art"><span class="${kind === 'computer' ? 'notebook' : kind === 'tablet' ? 'tablet' : 'handset'}"></span></span>
          <span class="device-state"></span>
          <span class="android-device-copy"><strong></strong><small></small></span></button>`;
        card.querySelector('strong').textContent = entry.name;
        card.querySelector('small').textContent = kind === 'computer' ? 'Windows 电脑' : 'Android ' + FlashAccounts.deviceLabel(entry);
        const preview = globalThis.FlashAndroidTools?.thumbnail(entry.id);
        if (preview) {
          const image = document.createElement('img');
          image.alt = '';
          image.src = preview;
          card.querySelector('.device-art span').append(image);
        }
        showDeviceState(card.querySelector('.device-state'), entry);
        const open = () => {
          selected = entry.id;
          renderDetail();
          showPage('detail');
        };
        card.querySelector('.device-open').addEventListener('click', open);
        if (!entry.own && libraryKey) {
          const star = document.createElement('button');
          star.type = 'button';
          star.className = 'device-star';
          star.innerHTML = '<svg class="line-icon" viewBox="0 0 24 24"><path d="m12 2 3 6.5 7 .9-5.1 5 1.3 7L12 18l-6.2 3.4 1.3-7L2 9.4l7-.9Z"/></svg>';
          const syncStar = () => {
            const saved = favorites.includes(entry.id);
            star.setAttribute('aria-label', (saved ? '取消收藏' : '收藏') + entry.name);
            star.setAttribute('aria-pressed', String(saved));
          };
          syncStar();
          star.addEventListener('click', () => {
            toggleFavorite(entry.id);
            if (deviceView === 'favorites') renderGroups();
            else syncStar();
          });
          card.append(star);
        }
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'tile-action';
        const available = !entry.own && entry.online && !entry.busy && !getSession() && !deviceState.busy;
        action.classList.toggle('connect', available);
        action.textContent = available ? '立即连接' : '查看详情';
        action.setAttribute('aria-label', action.textContent + ' ' + entry.name);
        action.addEventListener('click', () => {
          open();
          if (available && selectedDevice()?.canConnect) connect.click();
        });
        card.append(action);
        rows.append(card);
      }
      target.append(group);
    }
    if (query || deviceView !== 'recent' || showEmpty && !assistHistory.length) return;
    if (assistHistory.length) {
      const group = document.createElement('section');
      group.className = 'android-device-group';
      const heading = document.createElement('h2');
      heading.textContent = '邀请码协助';
      const rows = document.createElement('div');
      rows.className = 'android-setting-group';
      for (const [index, time] of assistHistory.entries()) {
        const row = document.createElement('div');
        row.className = 'android-history-row';
        const timestamp = document.createElement('time');
        timestamp.dateTime = new Date(time).toISOString();
        timestamp.textContent = dateFormat.format(time);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'android-text-button';
        remove.textContent = '移除';
        remove.setAttribute('aria-label', `移除 ${timestamp.textContent} 的协助记录`);
        remove.addEventListener('click', () => {
          assistHistory = assistHistory.filter((_, entry) => entry !== index);
          saveList(assistHistoryKey, assistHistory);
          if (!signedIn && !assistHistory.length) deviceView = 'available';
          renderGroups();
        });
        row.append(timestamp, remove);
        rows.append(row);
      }
      group.append(heading, rows);
      target.append(group);
    }
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'android-text-button android-clear-history';
    clear.textContent = '清空记录';
    clear.addEventListener('click', () => {
      recent = [];
      assistHistory = [];
      saveLibrary();
      saveList(assistHistoryKey, assistHistory);
      if (!signedIn) deviceView = 'available';
      renderGroups();
    });
    target.append(clear);
  }

  function renderConnectionStatus(entry = selectedDevice()) {
    const status = activePage === 'detail' && entry?.id === connectionStatus?.deviceId ? connectionStatus : undefined;
    const connecting = status?.state === 'working';
    let detail = '';
    if (status?.state === 'error' || ['等待被控电脑解锁', '等待手机授权'].includes(status?.title)) detail = status.detail;
    else if (entry?.platform === 'android' && !entry.online && !entry.own) detail = `请在被控${FlashAccounts.deviceLabel(entry)}上打开闪控。`;
    const available = entry?.canConnect || (entry?.canResume && getSession()?.captureMode);
    connect.disabled = $('android-watch').disabled = connecting || !available;
    connect.dataset.state = status?.state ?? '';
    connectLabel.textContent = status?.state === 'error' ? '连接未完成 · 重试' :
      connecting ? status.title : entry?.platform === 'android' ? '远程控制' : '进入桌面';
    connectLabel.toggleAttribute('data-connecting', connecting);
    connectDetail.textContent = detail;
    connectDetail.hidden = !detail;
    cancelConnection.hidden = !connecting;
    sessionStrip.hidden = connecting || status?.state === 'error';
  }

  function setSessionStatus(page, session, title, detail, state) {
    connectionStatus = page === 'devices' && session?.role === 'controller' &&
      session.pairing?.type === 'connect-device' && !session.deviceTool
      ? { deviceId: session.pairing.deviceId, title, detail, state } : undefined;
    renderConnectionStatus();
  }

  function renderDetail() {
    const entry = selectedDevice();
    if (!entry) {
      selected = undefined;
      const details = $('android-device-info');
      if (details?.open) details.close();
      globalThis.FlashAndroidTools?.deviceChanged(null);
      if (activePage === 'detail') showPage('devices');
      renderConnectionStatus();
      return;
    }
    $('android-detail-title').textContent = entry.name;
    showDeviceState($('android-detail-status'), entry);
    const phone = entry.platform === 'android';
    $('android-detail-icon').className = `icon icon-${phone ? FlashAccounts.deviceKind(entry) : 'monitor'}`;
    $('android-connect-icon').className = $('android-detail-icon').className;
    $('android-device-platform').textContent = phone ? 'Android ' + FlashAccounts.deviceLabel(entry) : 'Windows 电脑';
    const deviceHome = $('android-device-home');
    deviceHome.hidden = entry.own;
    deviceHome.dataset.platform = entry.platform;
    $('android-files-entry').hidden = $('android-terminal-entry').hidden = $('android-more-entry').hidden = phone;
    $('android-quick-start').hidden = phone || entry.own;
    const favorite = $('android-favorite');
    favorite.hidden = entry.own;
    favorite.querySelector('span').textContent = favorites.includes(entry.id) ? '取消收藏' : '收藏设备';
    $('android-rename').disabled = $('android-remove').disabled = Boolean(getSession()) || deviceState.busy;
    renderConnectionStatus(entry);
    globalThis.FlashAndroidTools?.deviceChanged(entry);
  }

  function toggleFavorite(id) {
    favorites = favorites.includes(id) ? favorites.filter(item => item !== id) : [...favorites, id];
    saveLibrary();
  }
  $('android-favorite').addEventListener('click', () => {
    const entry = selectedDevice();
    if (!entry || entry.own || !libraryKey) return;
    toggleFavorite(entry.id);
    renderGroups();
    renderDetail();
  });

  for (const [id, watch] of [['android-connect', false], ['android-watch', true]]) {
    $(id).addEventListener('click', async () => {
      const entry = selectedDevice();
      if (!entry) return;
      const current = getSession?.();
      if (entry.canResume && current.captureMode) {
        if (current.control) setViewOnly(watch);
        setViewerVisible(true);
        return;
      }
      if (!entry.canConnect) return;
      sessionName = entry.name;
      const attempt = connectionAttempt = new AbortController();
      const preparing = connectionStatus = { deviceId: entry.id, title: '正在准备连接', state: 'working' };
      renderConnectionStatus(entry);
      try {
        await accounts.connectDevice(entry.id, watch, attempt.signal);
      } finally {
        if (connectionAttempt === attempt) connectionAttempt = undefined;
        if (connectionStatus === preparing) {
          connectionStatus = attempt.signal.aborted ? undefined : {
            deviceId: entry.id, detail: '请确认设备在线后重试。', state: 'error',
          };
          renderConnectionStatus();
        }
      }
    });
  }
  cancelConnection.addEventListener('click', () => {
    if (selected && getSession()?.pairing?.deviceId === selected) stopConnection();
    else if (connectionAttempt) {
      connectionAttempt.abort();
      connectionStatus = undefined;
      renderConnectionStatus();
    }
  });

  const deviceDialog = $('device-action-dialog');
  const deviceName = $('device-name');
  const deviceCancel = $('device-action-cancel');
  const deviceConfirm = $('device-action-confirm');
  const deviceError = $('device-action-error');
  let deviceAction;
  for (const [id, remove] of [['android-rename', false], ['android-remove', true]]) {
    $(id).addEventListener('click', () => {
      const entry = selectedDevice();
      if (!entry || deviceDialog.open) return;
      deviceAction = { id: entry.id, remove };
      $('device-action-title').textContent = remove ? '删除设备' : '重命名设备';
      $('device-name-field').hidden = remove;
      const warning = $('device-remove-warning');
      warning.hidden = !remove;
      warning.textContent = `「${entry.name}」将从账号设备列表移除。通过账号建立的会话也会断开。可在对应设备的闪控中选择「重新添加本机」。`;
      deviceName.value = remove ? '' : entry.name;
      deviceName.required = !remove;
      deviceError.hidden = true;
      deviceConfirm.textContent = remove ? '确认删除' : '保存名称';
      deviceConfirm.classList.toggle('danger', remove);
      deviceConfirm.classList.toggle('primary', !remove);
      deviceDialog.showModal();
      if (!remove) { deviceName.focus(); deviceName.select(); }
    });
  }
  deviceCancel.addEventListener('click', () => deviceDialog.close());
  deviceDialog.addEventListener('cancel', event => { if (deviceConfirm.disabled) event.preventDefault(); });
  $('device-action-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!deviceAction || deviceConfirm.disabled) return;
    const { id, remove } = deviceAction;
    const name = deviceName.value.trim();
    deviceError.hidden = true;
    deviceConfirm.disabled = deviceCancel.disabled = deviceName.readOnly = true;
    try {
      if (remove) {
        await accounts.removeDevice(id);
        favorites = favorites.filter(entry => entry !== id);
        recent = recent.filter(entry => entry !== id);
        saveLibrary();
        globalThis.FlashAndroidTools?.forgetDevice(id);
        renderGroups();
      } else await accounts.renameDevice(id, name);
      deviceDialog.close();
      toast(remove ? '设备已删除' : '设备名称已更新');
    } catch (error) {
      deviceError.textContent = error.code === 'INVALID_ACTION' ? '当前信令服务器需要更新才能管理设备。' : error.message;
      deviceError.hidden = false;
    } finally {
      deviceConfirm.disabled = deviceCancel.disabled = deviceName.readOnly = false;
    }
  });

  restore.addEventListener('click', async () => {
    if (restoring || getSession()) return;
    restoring = restore.disabled = true;
    try {
      if (await accounts.restoreLocal()) toast('本机已重新添加');
    } finally {
      restoring = false;
      restore.disabled = Boolean(getSession());
    }
  });

  function updateDevices(next) {
    deviceState = next;
    const { accountEmail, devices, endpoint, ownId, localDeviceRemoved, serviceUnavailable } = next;
    deviceEntries = devices.map(device => ({ ...device, own: device.id === ownId }));
    const signedIn = Boolean(accountEmail);
    const scope = signedIn ? `flash.android.library/${endpoint}/${accountEmail}` : undefined;
    if (scope !== libraryKey) {
      libraryKey = scope;
      toggleSearch(false);
      if (avatarPicker.open) avatarPicker.close();
      animal = scope && readList(scope + '/avatar')[0];
      if (scope && !animalNames.has(animal)) {
        animal = randomAnimal();
        saveList(scope + '/avatar', [animal]);
      }
      displayAnimal();
      favorites = readList(scope && scope + '/favorites');
      recent = readList(scope && scope + '/recent');
      deviceView = 'available';
      selected = undefined;
      collapsed.clear();
    }
    restore.hidden = !localDeviceRemoved;
    restore.disabled = restoring || Boolean(getSession());
    $('android-login').hidden = signedIn;
    $('android-login').disabled = login.disabled;
    $('android-email').textContent = accountEmail ?? '未登录';
    $('android-empty-title').textContent = signedIn
      ? (serviceUnavailable ? '设备列表暂不可用' : '还没有可连接的设备') : '登录后查看设备';
    $('android-empty-description').hidden = signedIn;
    renderGroups();
    renderDetail();
  }

  accounts.setDeviceView(updateDevices);
  showPage('devices');

  const tools = document.createElement('div');
  tools.className = 'android-remote-tools';
  tools.id = 'android-remote-tools';
  tools.hidden = true;
  tools.setAttribute('role', 'toolbar');
  tools.setAttribute('aria-label', '远控工具');
  tools.innerHTML = '<button type="button" id="android-remote-options" aria-controls="android-remote-drawer" aria-expanded="false"><i class="icon icon-sliders" aria-hidden="true"></i>控制中心</button>';
  const toolHandle = document.createElement('button');
  toolHandle.type = 'button';
  toolHandle.className = 'android-tools-handle';
  toolHandle.setAttribute('aria-controls', tools.id);
  toolHandle.innerHTML = '<span aria-hidden="true"></span>';
  const drawer = document.createElement('section');
  drawer.className = 'android-remote-drawer';
  drawer.id = 'android-remote-drawer';
  drawer.hidden = true;
  drawer.setAttribute('aria-labelledby', 'android-drawer-title');
  drawer.innerHTML = `
    <div class="android-drawer-head"><h2 id="android-drawer-title">操作</h2><button class="android-close" id="android-close-options" type="button" aria-label="关闭操作面板"><i class="icon icon-close" aria-hidden="true"></i></button></div>
    <div class="android-drawer-group">
      <button id="android-immersive" type="button" aria-pressed="true">全屏显示 <span class="android-toggle" aria-hidden="true"></span></button>
      <button id="android-hide-navigation" type="button" aria-pressed="false" hidden>隐藏底部导航栏 <span class="android-toggle" aria-hidden="true"></span></button>
      <button id="android-view-only" type="button" aria-pressed="false">仅观看 <span class="android-toggle" aria-hidden="true"></span></button>
      <button id="android-picture-in-picture" type="button">小窗观看 <i class="icon icon-windows" aria-hidden="true"></i></button>
    </div>
    <details class="android-drawer-group" data-windows-viewer open>
      <summary data-icon="input">操作方式</summary>
      <div class="android-input-modes" role="group" aria-label="鼠标模式">
        <button id="android-touch-mode" type="button" aria-pressed="true">屏幕触控</button>
        <button id="android-pointer-mode" type="button" aria-pressed="false">鼠标指针</button>
      </div>
      <button id="android-tablet-touch" type="button" aria-pressed="false" aria-describedby="android-tablet-help">平板触控模式 <span class="android-toggle" aria-hidden="true"></span></button>
      <p id="android-tablet-help">将多根手指分别传到支持触控的电脑应用。</p>
      <button id="android-touch-mouse" type="button" aria-pressed="false">虚拟鼠标 <span class="android-toggle" aria-hidden="true"></span></button>
      <button id="android-mouse-buttons" type="button" aria-pressed="false">显示鼠标按键 <span class="android-toggle" aria-hidden="true"></span></button>
      <label id="android-size-setting" class="android-mouse-sizing">鼠标按键大小
        <input id="android-mouse-size" type="range" min="70" max="180" step="5" aria-label="鼠标按键大小">
        <output id="android-size-value" for="android-mouse-size"></output>
      </label>
      <button id="android-mouse-reset" type="button">恢复按钮默认配置</button>
      <button id="android-key-mapping" type="button" aria-pressed="false">按键映射 <span class="android-toggle" aria-hidden="true"></span></button>
      <button id="android-edit-key-mapping" type="button">编辑映射 <i class="icon icon-chevron" aria-hidden="true"></i></button>
    </details>
    <details class="android-drawer-group" id="android-viewer-display"><summary data-icon="display">显示</summary>
      <button type="button" data-remote-shortcut="newDesktop" data-windows-viewer>新建虚拟桌面</button>
      <label class="android-display-label">画面缩放 <select id="android-remote-scale">
        <option value="fit">自适应</option><option value="fill">填满画面</option><option value="actual">实际大小 1:1</option>
      </select></label>
    </details>
    <details class="android-drawer-group" id="android-viewer-safety"><summary data-icon="shield">安全与权限</summary>
      <p id="android-session-security"></p>
    </details>
    <details class="android-drawer-group" data-windows-viewer><summary data-icon="shortcut">系统快捷操作</summary>
      <button type="button" data-remote-shortcut="desktop">显示桌面</button>
      <button type="button" data-remote-shortcut="windows">显示所有窗口</button>
    </details>`;
  remote.append(toolHandle, tools, drawer);
  const stop = $('stop-remote');
  const shortcutsByName = {
    newDesktop: ['MetaLeft', 'ControlLeft', 'KeyD'], desktop: ['MetaLeft', 'KeyD'], windows: ['MetaLeft', 'Tab'],
  };
  for (const [action, icon, label] of [['desktop', 'monitor', '显示桌面'], ['windows', 'windows', '所有窗口']]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.remoteShortcut = action;
    button.innerHTML = `<i class="icon icon-${icon}" aria-hidden="true"></i>${label}`;
    tools.append(button);
  }
  for (const [button, symbol, label] of [[keysButton, 'keyboard', '键盘'], [stop, 'close', '断开']]) {
    button.innerHTML = `<i class="icon icon-${symbol}" aria-hidden="true"></i>${label}`;
    if (button === keysButton) tools.insertBefore(button, tools.children[1]);
    else tools.append(button);
  }
  drawer.querySelector('.android-input-modes').after(rightClick);
  const sessionHeading = $('android-drawer-title');
  keysButton.setAttribute('aria-controls', 'key-bar');

  const inputKey = 'flash.android.inputPreferences.v1';
  let prefs = {};
  try { prefs = JSON.parse(localStorage.getItem(inputKey)) || {}; } catch { /* Use defaults. */ }
  function storeInput() { try { localStorage.setItem(inputKey, JSON.stringify(prefs)); } catch {} }
  let immersive = prefs.immersive !== false;
  let pointerMode = prefs.pointerMode === true;
  let tabletMode = prefs.tabletMode === true;
  $('android-immersive').setAttribute('aria-pressed', String(immersive));
  $('android-tablet-touch').setAttribute('aria-pressed', String(tabletMode));
  const toggleIds = ['android-mouse-buttons', 'android-touch-mouse', 'android-key-mapping'];
  for (const id of toggleIds) $(id).setAttribute('aria-pressed', String(prefs[id] === true));
  const scalePicker = $('android-remote-scale');
  scalePicker.value = ['fit', 'fill', 'actual'].includes(prefs.scale) ? prefs.scale : prefs['android-fill-screen'] === true ? 'fill' : 'fit';
  function syncScale() {
    stage.classList.toggle('android-fill', scalePicker.value === 'fill');
    stage.classList.toggle('actual-size', scalePicker.value === 'actual');
  }
  syncScale();
  scalePicker.addEventListener('change', () => {
    prefs.scale = scalePicker.value;
    delete prefs['android-fill-screen'];
    storeInput();
    releaseInputs();
    syncScale();
    zoom.reset();
    if (pointerMode) movePointer();
    globalThis.FlashAndroidTools?.refreshDrawing();
  });
  const options = $('android-remote-options');
  const showDrawer = open => {
    const restoreFocus = !open && drawer.contains(document.activeElement);
    drawer.hidden = !open;
    options.setAttribute('aria-expanded', String(open));
    if (open) globalThis.FlashAndroidTools?.syncDrawer();
    if (restoreFocus) options.focus({ preventScroll: true });
  };
  function showTools(open) {
    if (!open) {
      showDrawer(false);
      if (!keyBar.hidden) hideKeys();
    }
    if (!open && tools.contains(document.activeElement)) toolHandle.focus({ preventScroll: true });
    tools.hidden = !open;
    remote.classList.toggle('android-tools-open', open);
    toolHandle.setAttribute('aria-expanded', String(open));
    toolHandle.setAttribute('aria-label', open ? '收起远控工具' : '展开远控工具');
  }
  showTools(false);
  toolHandle.addEventListener('click', () => showTools(tools.hidden));
  const phoneViewer = () => getSession()?.captureMode === 'frames';
  const syncNative = () => native.setViewerMode(!remote.hidden, !remote.hidden && immersive, !phoneViewer()).catch(() => {});

  options.addEventListener('click', () => {
    if (!keyBar.hidden) hideKeys();
    showDrawer(drawer.hidden);
  });
  $('android-close-options').addEventListener('click', () => showDrawer(false));
  rightClick.addEventListener('click', () => showDrawer(false));
  $('android-immersive').addEventListener('click', event => {
    prefs.immersive = immersive = !immersive;
    storeInput();
    event.currentTarget.setAttribute('aria-pressed', String(immersive));
    syncNative();
  });
  $('android-view-only').addEventListener('click', () => {
    prefs.viewOnly = !viewerState().viewOnly;
    setViewOnly(prefs.viewOnly);
    storeInput();
    syncInputSettings();
  });
  $('android-picture-in-picture').addEventListener('click', async () => {
    releaseInputs();
    try {
      await native.enterPictureInPicture();
      showTools(false);
    } catch (error) { toast(error.message); }
  });
  window.addEventListener('flash-picture-in-picture', event => {
    remote.classList.toggle('android-picture-in-picture', event.detail);
    if (event.detail) {
      releaseInputs();
      clearAndroidTouches();
    }
    syncInputSettings();
  });
  const mouse = document.createElement('div');
  mouse.className = 'android-virtual-mouse';
  mouse.hidden = true;
  mouse.setAttribute('role', 'group');
  mouse.setAttribute('aria-label', '虚拟鼠标按键');
  mouse.innerHTML = `
    <div class="android-mouse-clicks">
      <button type="button" class="android-mouse-key" data-mouse-button="0" aria-label="左键"></button>
      <button type="button" class="android-mouse-key" data-mouse-button="2" aria-label="右键"></button>
    </div>
    <div class="android-mouse-wheel">
      <button type="button" class="android-mouse-key" data-mouse-button="1" aria-label="中键"></button>
      <button type="button" class="android-wheel-rocker" aria-label="滚轮，上下滑动" aria-keyshortcuts="ArrowUp ArrowDown">
        <span class="android-wheel-track" aria-hidden="true"><span class="android-wheel-thumb"></span></span>
      </button>
    </div>`;
  remote.append(mouse);
  const mapping = FlashAndroidKeyMapping.setup({ remote, sendInput });
  const clamp = value => Math.max(0, Math.min(1, value));
  const cursor = { x: .5, y: .5 };
  const video = $('remote-video');
  const canvas = $('remote-canvas');
  const wheel = mouse.querySelector('.android-wheel-rocker');
  const wheelStep = 14;
  const wheelLimit = wheelStep * 2;
  const wheelRepeatDelay = 120;
  const mousePressDelay = 450;
  let wheelDrag;
  let touchPointer;
  let mouseHeld = false;
  let canPoint = false;
  const touchContacts = new Map();
  const tabletTouch = $('android-tablet-touch');
  const tabletHelp = $('android-tablet-help');
  const touchMouse = $('android-touch-mouse');
  const mouseButtons = $('android-mouse-buttons');
  const mappingButton = $('android-key-mapping');
  const mappingEditor = $('android-edit-key-mapping');
  const phoneNavigation = remote.querySelector('.android-remote-navigation');
  const hideNavigation = $('android-hide-navigation');
  hideNavigation.addEventListener('click', () => {
    prefs.hideNavigation = !prefs.hideNavigation;
    storeInput();
    syncInputSettings();
  });
  const navigationButtons = phoneNavigation.querySelectorAll('[data-android-navigation]');
  for (const button of navigationButtons) {
    button.addEventListener('click', () => {
      releaseInputs();
      sendInput('androidNavigation', { target: button.dataset.androidNavigation });
    });
  }

  const zoom = FlashAndroidViewerZoom.setup({ stage, video, frame: canvas, pictureBounds, releaseInputs,
    canScroll: () => canPoint && !pointerMode && !phoneViewer(),
    scroll(center, dx, dy) {
      const point = inputPoint({ clientX: center.x, clientY: center.y });
      const delta = value => Math.max(-1800, Math.min(1800, value));
      if (point) sendInput('scroll', { ...point, deltaX: delta(dx), deltaY: delta(dy) });
    },
  });

  function clampPointer(image = zoom.imageBounds()) {
    if (!image) return;
    const { viewport, width, height, left, top } = image;
    // A zoomed or cropped picture can be offset within the viewport.
    cursor.x = Math.max(clamp((viewport.left - left) / width), Math.min(clamp((viewport.right - left) / width), cursor.x));
    cursor.y = Math.max(clamp((viewport.top - top) / height), Math.min(clamp((viewport.bottom - top) / height), cursor.y));
  }

  function movePointer(image = zoom.imageBounds()) {
    if (!canPoint || !image) return;
    clampPointer(image);
    sendInput('move', { ...cursor });
  }

  function clickPointer(button) {
    clampPointer();
    sendInput('down', { ...cursor, button });
    sendInput('up', { ...cursor, button });
  }
  const gestures = new Map();
  const sizeSlider = $('android-mouse-size');
  function layoutButtons() {
    sizeSlider.value = String(prefs.size || 100);
    const progress = (sizeSlider.valueAsNumber - Number(sizeSlider.min)) / (Number(sizeSlider.max) - Number(sizeSlider.min));
    sizeSlider.style.setProperty('--range-progress', progress);
    $('android-size-value').textContent = sizeSlider.value + '%';
    mouse.style.setProperty('--mouse-scale', sizeSlider.value / 100);
    for (const key of mouse.querySelectorAll('button')) {
      const saved = prefs.positions?.[key.dataset.mouseButton ?? 'wheel'];
      for (const [axis, value] of [['x', saved?.x], ['y', saved?.y]]) {
        if (Number.isFinite(value)) key.style.setProperty('--key-' + axis, clamp(value) * 100 + '%');
        else key.style.removeProperty('--key-' + axis);
      }
    }
  }
  layoutButtons();
  sizeSlider.addEventListener('input', () => {
    prefs.size = Number(sizeSlider.value);
    layoutButtons();
    storeInput();
  });
  $('android-mouse-reset').addEventListener('click', () => {
    delete prefs.positions;
    delete prefs.size;
    layoutButtons();
    storeInput();
  });

  function pressKey(g) {
    clearTimeout(g.timer);
    if (g.editing || g.sent || g.key === wheel) return;
    g.sent = true;
    if (g.number === 0) {
      mouseHeld = true;
      clearTimeout(touchPointer?.pressTimer);
      if (touchPointer?.dragging) return;
    }
    clampPointer();
    sendInput('down', { ...cursor, button: g.number });
  }

  mouse.addEventListener('pointerdown', event => {
    const key = event.target.closest('button');
    if (!key || event.button !== 0 || !canPoint || [...gestures.values()].some(g => g.key === key)) return;
    event.preventDefault();
    key.setPointerCapture(event.pointerId);
    const box = key.getBoundingClientRect();
    const g = { key, number: Number(key.dataset.mouseButton), x: event.clientX, y: event.clientY,
      dx: box.left + box.width / 2 - event.clientX, dy: box.top + box.height / 2 - event.clientY };
    gestures.set(event.pointerId, g);
    g.timer = setTimeout(() => {
      g.editing = true;
      key.classList.add('repositioning');
    }, mousePressDelay);
    if (key !== wheel && touchPointer) pressKey(g);
  }, true);
  mouse.addEventListener('pointermove', event => {
    const g = gestures.get(event.pointerId);
    if (!g) return;
    if (!g.editing) {
      if (Math.hypot(event.clientX - g.x, event.clientY - g.y) > 5) {
        clearTimeout(g.timer);
        if (g.key !== wheel) pressKey(g);
      }
      return;
    }
    event.stopImmediatePropagation();
    const box = mouse.getBoundingClientRect();
    const position = { x: clamp((event.clientX + g.dx - box.left) / box.width),
      y: clamp((event.clientY + g.dy - box.top) / box.height) };
    (prefs.positions ??= {})[g.key.dataset.mouseButton ?? 'wheel'] = position;
    g.key.style.setProperty('--key-x', position.x * 100 + '%');
    g.key.style.setProperty('--key-y', position.y * 100 + '%');
  }, true);
  function releaseGesture(id, clicked) {
    const g = gestures.get(id);
    if (!g) return;
    clearTimeout(g.timer);
    gestures.delete(id);
    if (g.editing) {
      g.key.classList.remove('repositioning');
      storeInput();
      if (g.key === wheel) endWheelDrag(id);
    } else if (g.key !== wheel) {
      if (clicked && !g.sent) pressKey(g);
      if (g.sent) {
        if (g.number === 0) mouseHeld = false;
        if (g.number !== 0 || !touchPointer?.dragging) sendInput('up', { ...cursor, button: g.number });
      }
    }
    return g.editing;
  }
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    mouse.addEventListener(name, event => {
      if (releaseGesture(event.pointerId, name === 'pointerup')) event.stopImmediatePropagation();
    }, true);
  }
  mouse.addEventListener('contextmenu', event => event.preventDefault());
  for (const key of mouse.querySelectorAll('[data-mouse-button]')) {
    key.addEventListener('click', event => { if (!event.detail) clickPointer(Number(key.dataset.mouseButton)); });
  }

  function scrollWheel(steps) {
    const deltaY = Math.max(-8, Math.min(8, steps)) * 40;
    clampPointer();
    sendInput('scroll', { ...cursor, deltaX: 0, deltaY });
  }
  wheel.addEventListener('pointerdown', event => {
    if (event.button !== 0 || wheelDrag || $('route-label').dataset.connected !== 'true') return;
    event.preventDefault();
    wheel.setPointerCapture(event.pointerId);
    wheelDrag = { id: event.pointerId, startY: event.clientY, scrollOffset: 0, repeatDirection: 0, releasedEnd: 0 };
    wheel.setAttribute('data-dragging', '');
  });
  function stopWheelRepeat(drag) {
    window.clearInterval(drag.repeatTimer);
    drag.repeatDirection = 0;
  }
  function moveWheel(event, allowRepeat = true) {
    const drag = wheelDrag;
    if (drag?.id !== event.pointerId) return;
    const offset = Math.max(-wheelLimit, Math.min(wheelLimit, event.clientY - drag.startY));
    wheel.style.setProperty('--wheel-thumb-offset', `${offset / 2}px`);
    const atEnd = Math.abs(offset) === wheelLimit ? Math.sign(offset) : 0;
    if (drag.repeatDirection) {
      if (atEnd === drag.repeatDirection) return;
      drag.releasedEnd = drag.repeatDirection;
      stopWheelRepeat(drag);
    }
    // Let the thumb return to center without scrolling in the opposite direction.
    if (drag.releasedEnd && Math.sign(offset) !== drag.releasedEnd) {
      drag.releasedEnd = 0;
      drag.scrollOffset = 0;
    }
    if (!drag.releasedEnd) {
      const steps = Math.trunc((offset - drag.scrollOffset) / wheelStep);
      if (steps) {
        drag.scrollOffset += steps * wheelStep;
        scrollWheel(steps);
      }
    }
    if (allowRepeat && atEnd) {
      drag.repeatDirection = atEnd;
      drag.repeatTimer = window.setInterval(() => scrollWheel(atEnd), wheelRepeatDelay);
    }
  }
  function endWheelDrag(pointerId = wheelDrag?.id) {
    if (!wheelDrag || wheelDrag.id !== pointerId) return;
    stopWheelRepeat(wheelDrag);
    wheelDrag = undefined;
    wheel.removeAttribute('data-dragging');
    wheel.style.removeProperty('--wheel-thumb-offset');
    if (wheel.hasPointerCapture(pointerId)) wheel.releasePointerCapture(pointerId);
  }
  wheel.addEventListener('pointermove', moveWheel);
  wheel.addEventListener('pointerup', event => {
    moveWheel(event, false);
    endWheelDrag(event.pointerId);
  });
  for (const eventName of ['pointercancel', 'lostpointercapture']) {
    wheel.addEventListener(eventName, event => endWheelDrag(event.pointerId));
  }
  wheel.addEventListener('keydown', event => {
    if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    scrollWheel(event.key === 'ArrowUp' ? -1 : 1);
  });

  function clearAndroidTouches() {
    const stagePointers = [...touchContacts.keys()];
    if (touchPointer) stagePointers.push(touchPointer.id);
    for (const [id, gesture] of gestures) {
      releaseGesture(id, false);
      if (gesture.key.hasPointerCapture(id)) gesture.key.releasePointerCapture(id);
    }
    endWheelDrag();
    touchContacts.clear();
    clearTimeout(touchPointer?.pressTimer);
    touchPointer = null;
    for (const id of stagePointers) if (stage.hasPointerCapture(id)) stage.releasePointerCapture(id);
    mouseHeld = false;
    for (const button of mouse.querySelectorAll('[data-pointer]')) delete button.dataset.pointer;
  }
  for (const [id, enabled] of [['android-touch-mode', false], ['android-pointer-mode', true]]) {
    $(id).addEventListener('click', () => {
      releaseInputs();
      prefs.pointerMode = pointerMode = enabled;
      storeInput();
      syncInputSettings();
      if (pointerMode) movePointer();
    });
  }
  tabletTouch.addEventListener('click', () => {
    releaseInputs();
    prefs.tabletMode = tabletMode = !tabletMode;
    storeInput();
    tabletTouch.setAttribute('aria-pressed', String(tabletMode));
    syncInputSettings();
  });
  mappingEditor.addEventListener('click', () => {
    showDrawer(false);
    mapping.edit();
  });
  for (const id of toggleIds) {
    $(id).addEventListener('click', event => {
      const button = event.currentTarget;
      const enabled = button.getAttribute('aria-pressed') !== 'true';
      button.setAttribute('aria-pressed', String(enabled));
      prefs[id] = enabled;
      storeInput();
      syncInputSettings();
    });
  }
  function syncInputSettings() {
    const { control, keyboard, touch, viewOnly, landscape } = viewerState();
    const phone = phoneViewer();
    const connected = $('route-label').dataset.connected === 'true';
    canPoint = connected && !remote.hidden && (landscape || phone) && control && !viewOnly &&
      !remote.classList.contains('android-picture-in-picture') && !remote.classList.contains('android-annotating');
    const canType = canPoint && keyboard;
    keysButton.disabled = !canType;
    if (!canType && !keyBar.hidden) hideKeys();
    remote.querySelector('.android-rotate-hint').hidden = phone || viewOnly || !control;
    hideNavigation.hidden = !phone || !getSession()?.androidNavigation;
    hideNavigation.setAttribute('aria-pressed', String(prefs.hideNavigation === true));
    phoneNavigation.hidden = hideNavigation.hidden || prefs.hideNavigation === true;
    for (const button of navigationButtons) button.disabled = !canPoint;
    for (const group of drawer.querySelectorAll('[data-windows-viewer]')) group.hidden = phone;
    for (const tab of keyTabs) tab.hidden = phone && tab.dataset.keyPane !== 'text';
    $('android-view-only').setAttribute('aria-pressed', String(viewOnly || !control));
    $('android-view-only').disabled = !control;
    $('android-touch-mode').setAttribute('aria-pressed', String(!pointerMode));
    $('android-pointer-mode').setAttribute('aria-pressed', String(pointerMode));
    $('android-touch-mode').disabled = $('android-pointer-mode').disabled = !canPoint;
    tabletTouch.hidden = tabletHelp.hidden = touchMouse.hidden = pointerMode;
    tabletTouch.disabled = !canPoint || !touch;
    tabletHelp.textContent = touch ? '将多根手指分别传到支持触控的电脑应用。' : '需要连接支持多点触控的新版 Windows 客户端。';
    mouseButtons.hidden = !pointerMode;
    $('android-size-setting').hidden = $('android-mouse-reset').hidden = !pointerMode;
    mouseButtons.disabled = touchMouse.disabled = !canPoint;
    mappingButton.disabled = !canType;
    const showMapping = !phone && canType && mappingButton.getAttribute('aria-pressed') === 'true';
    mappingEditor.disabled = !showMapping;
    rightClick.hidden = phone || !canPoint || pointerMode || (tabletMode && touch);
    const showMouse = (pointerMode ? mouseButtons : touchMouse).getAttribute('aria-pressed') === 'true';
    mouse.hidden = phone || !canPoint || !showMouse;
    if (mouse.hidden && (gestures.size || wheelDrag)) clearAndroidTouches();
    mapping.setEnabled(showMapping);
    if (!canPoint && (touchContacts.size || touchPointer || mouseHeld)) {
      releaseInputs();
    }
    for (const button of tools.querySelectorAll('[data-remote-shortcut]')) button.hidden = phone;
    for (const button of remote.querySelectorAll('[data-remote-shortcut]')) button.disabled = phone || !canType;
    $('android-session-security').textContent = `${$('route-label').textContent} · ${permission.textContent}`;
    $('android-picture-in-picture').disabled = !connected;
    globalThis.FlashAndroidTools?.syncDrawer();
  }
  new ResizeObserver(syncInputSettings).observe(stage);

  function tabletPointer(event, action) {
    if (!tabletMode || pointerMode || event.pointerType !== 'touch' || !viewerState().touch) return false;
    event.stopImmediatePropagation();
    const previous = touchContacts.get(event.pointerId);
    const point = inputPoint(event, action === 'touchDown') ?? previous?.point;
    if (!point) return true;
    if (action === 'touchDown') {
      if (!canPoint || previous) return true;
      const used = new Set(Array.from(touchContacts.values(), contact => contact.id));
      const id = Array.from({ length: 10 }, (_, index) => index + 1).find(candidate => !used.has(candidate));
      if (!id) return true;
      event.preventDefault();
      stage.setPointerCapture(event.pointerId);
      stage.focus({ preventScroll: true });
      touchContacts.set(event.pointerId, { id, point, time: event.timeStamp });
      sendInput(action, { ...point, contact: id });
    } else if (previous && !(action === 'touchMove' && event.timeStamp - previous.time < Math.max(8, 6 * touchContacts.size))) {
      sendInput(action, { ...point, contact: previous.id });
      if (action === 'touchMove') {
        previous.time = event.timeStamp;
        previous.point = point;
      } else touchContacts.delete(event.pointerId);
    }
    return true;
  }
  function alignTouchMouse(event) {
    if (phoneViewer() || pointerMode || !canPoint) return;
    const point = inputPoint(event, true);
    if (!point) return;
    Object.assign(cursor, point);
  }
  stage.addEventListener('pointerdown', event => {
    if (!drawer.hidden) {
      showDrawer(false);
      event.stopImmediatePropagation();
      return;
    }
    const forwardTouches = !phoneViewer() && canPoint && tabletMode && !pointerMode && viewerState().touch;
    if (!forwardTouches && !remote.hidden && !remote.classList.contains('android-picture-in-picture') &&
        zoom.pointerDown(event)) return;
    alignTouchMouse(event);
    if (phoneViewer() || tabletPointer(event, 'touchDown')) return;
    if (!pointerMode || event.pointerType !== 'touch') return;
    event.stopImmediatePropagation();
    if (touchPointer || !canPoint) return;
    event.preventDefault();
    for (const g of gestures.values()) if (!g.editing) pressKey(g);
    stage.setPointerCapture(event.pointerId);
    stage.focus({ preventScroll: true });

    const touch = touchPointer = { id: event.pointerId, x: event.clientX, y: event.clientY, distance: 0 };
    if (!mouseHeld) touch.pressTimer = setTimeout(() => {
      if (touchPointer !== touch || !canPoint || mouseHeld) return;
      touch.dragging = true;
      clampPointer();
      sendInput('down', { ...cursor, button: 0 });
    }, mousePressDelay);
  }, { capture: true });
  stage.addEventListener('pointermove', event => {
    if (zoom.pointerMove(event) || phoneViewer()) return;
    alignTouchMouse(event);
    if (tabletPointer(event, 'touchMove')) return;
    if (!pointerMode || event.pointerType !== 'touch') return;
    event.stopImmediatePropagation();
    if (touchPointer?.id !== event.pointerId) return;
    const dx = event.clientX - touchPointer.x;
    const dy = event.clientY - touchPointer.y;
    touchPointer.x = event.clientX;
    touchPointer.y = event.clientY;
    touchPointer.distance += Math.hypot(dx, dy);
    if (touchPointer.distance > 6) clearTimeout(touchPointer.pressTimer);
    const image = zoom.imageBounds();
    if (!image) return;
    cursor.x = clamp(cursor.x + dx / image.width);
    cursor.y = clamp(cursor.y + dy / image.height);
    movePointer(image);
  }, { capture: true });
  function endPointer(event) {
    if (zoom.pointerEnd(event) || phoneViewer()) return;
    if (tabletPointer(event, event.type === 'pointerup' ? 'touchUp' : 'touchCancel')) return;
    if (touchPointer?.id !== event.pointerId) return;
    clearTimeout(touchPointer.pressTimer);
    if (touchPointer.dragging && !mouseHeld) {
      sendInput('up', { ...cursor, button: 0 });
    } else if (event.type === 'pointerup') {
      if (touchPointer.distance <= 4 && !mouseHeld) clickPointer(0);
      else sendInput('move', { ...cursor });
    }
    touchPointer = null;
  }
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    stage.addEventListener(name, endPointer, { capture: true });
  }

  const typing = $('touch-typing');
  const existingKeys = Array.from(keyBar.querySelectorAll('button'));
  keyBar.innerHTML = `
    <div class="android-key-head"><div class="android-key-tabs" aria-label="键盘模式">
      <button type="button" data-key-pane="text">输入法</button><button type="button" data-key-pane="shortcuts">快捷键</button><button type="button" data-key-pane="keyboard">电脑键盘</button>
    </div><button type="button" class="android-close" id="android-close-keys" aria-label="收起键盘"><i class="icon icon-close" aria-hidden="true"></i></button></div>
    <div class="android-key-content" id="android-key-text"></div>
    <div class="android-key-content" id="android-key-shortcuts" hidden></div>
    <div class="android-key-content" id="android-key-keyboard" hidden></div>`;
  $('android-key-text').append(typing);
  // Keep surrounding text available to IMEs that stop repeating Backspace at an empty editor.
  const imeAnchor = '\u200b'.repeat(128);
  let composing = false;
  let commitTimer;
  typing.removeAttribute('placeholder');
  function resetEditor() {
    typing.value = imeAnchor;
    typing.setSelectionRange(imeAnchor.length, imeAnchor.length);
  }
  function commitText() {
    if (composing || document.activeElement !== typing) return;
    const value = typing.value;
    const text = value.startsWith(imeAnchor) ? value.slice(imeAnchor.length) : value;
    const points = Array.from(text);
    for (let i = 0; i < points.length; i += 128) sendInput('text', { text: points.slice(i, i + 128).join('') });
    resetEditor();
  }
  function openIme() {
    if (document.activeElement !== typing) resetEditor();
    typing.focus({ preventScroll: true });
    void native.showRemoteKeyboard().catch(() => {});
  }
  typing.addEventListener('compositionstart', () => { clearTimeout(commitTimer); composing = true; });
  typing.addEventListener('compositionend', () => {
    composing = false;
    commitTimer = setTimeout(commitText, 0);
  });
  typing.addEventListener('blur', () => {
    clearTimeout(commitTimer);
    composing = false;
    resetEditor();
  });
  const editKeys = { deleteContentBackward: 'Backspace', deleteContentForward: 'Delete', insertLineBreak: 'Enter', insertParagraph: 'Enter' };
  typing.addEventListener('beforeinput', event => {
    if (composing || event.isComposing || !event.cancelable || !editKeys[event.inputType]) return;
    event.preventDefault();
    sendKeys([editKeys[event.inputType]]);
    resetEditor();
  });
  typing.addEventListener('input', event => {
    if (composing || event.isComposing) return;
    clearTimeout(commitTimer);
    if (editKeys[event.inputType]) {
      sendKeys([editKeys[event.inputType]]);
      resetEditor();
    } else commitText();
  });
  typing.addEventListener('keydown', event => {
    if (composing || event.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && event.code === 'KeyC') {
      event.preventDefault();
      if (!event.repeat) sendKeys(['ControlLeft', 'KeyC']);
      return;
    }
    if (!['Backspace', 'Delete', 'Enter', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Tab'].includes(event.key)) return;
    event.preventDefault();
    sendKeys([event.key]);
  });
  const modifierKeys = new Set();
  const modifierButtons = [];
  const shortcuts = $('android-key-shortcuts');
  shortcuts.innerHTML = `
    <div class="android-shortcut-editor">
      <button type="button" id="android-edit-shortcuts" aria-expanded="false" aria-controls="android-shortcut-order">编辑顺序</button>
      <div id="android-shortcut-order" hidden>
        <select id="android-shortcut-select" aria-label="选择需要调整的快捷键"></select>
        <button type="button" id="android-shortcut-up">前移</button>
        <button type="button" id="android-shortcut-down">后移</button>
      </div>
    </div>
    <div class="android-shortcut-buttons"></div>`;
  const shortcutGrid = shortcuts.querySelector('.android-shortcut-buttons');

  function sendRemoteKeys(codes) {
    const { keyboard, viewOnly, landscape } = viewerState();
    if (!keyboard || viewOnly || (!landscape && !phoneViewer())) return;
    for (const [action, list] of [['keyDown', codes], ['keyUp', [...codes].reverse()]]) {
      for (const code of list) sendInput(action, { code });
    }
  }
  function sendKeys(codes) {
    if (!canPoint || !viewerState().keyboard) return;
    if (codes.length === 2 && /^(ControlLeft|ControlRight)$/.test(codes[0])) {
      const operation = codes[1] === 'KeyC' ? 'copy' : codes[1] === 'KeyV' ? 'paste' : null;
      if (operation && FlashAndroidClipboard[operation](getSession(), sendRemoteKeys, toast)) return;
    }
    sendRemoteKeys(codes);
  }
  for (const button of remote.querySelectorAll('[data-remote-shortcut]')) {
    button.addEventListener('click', () => {
      sendKeys(shortcutsByName[button.dataset.remoteShortcut]);
      showDrawer(false);
    });
  }

  function makeKey(label, codes) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.shortcutName = label;
    const combination = document.createElement('kbd');
    const names = { ControlLeft: 'Ctrl', MetaLeft: 'Win', CapsLock: 'Caps Lock', Tab: 'Tab' };
    combination.textContent = codes.map(code => names[code] ?? code.replace(/^Key/, '')).join('+');
    const hint = document.createElement('span');
    hint.textContent = label;
    button.append(combination, hint);
    button.addEventListener('click', () => sendKeys(codes));
    return button;
  }

  const shortcutButtons = [
    ['大小写锁定', ['CapsLock']], ['复制', ['ControlLeft', 'KeyC']], ['粘贴', ['ControlLeft', 'KeyV']],
    ['剪切', ['ControlLeft', 'KeyX']], ['全选', ['ControlLeft', 'KeyA']], ['撤销', ['ControlLeft', 'KeyZ']],
    ['保存', ['ControlLeft', 'KeyS']], ['开始', ['MetaLeft']], ['显示桌面', shortcutsByName.desktop],
    ['切换窗口', shortcutsByName.windows],
  ].map(([label, codes]) => makeKey(label, codes)).concat(existingKeys);
  const shortcutStorage = 'flash.android.shortcutOrder';
  let shortcutOrder = shortcutButtons.map((_, index) => index);
  try {
    let saved = JSON.parse(localStorage.getItem(shortcutStorage));
    if (Array.isArray(saved) && saved.length === shortcutOrder.length + 1) {
      const removedLockIndex = shortcutButtons.length - existingKeys.length;
      saved = saved.filter(index => index !== removedLockIndex)
        .map(index => index > removedLockIndex ? index - 1 : index);
    }
    if (Array.isArray(saved) && saved.length === shortcutOrder.length && shortcutOrder.every(index => saved.includes(index))) {
      shortcutOrder = saved;
    }
  } catch { /* Use the default shortcut order. */ }
  const shortcutSelect = $('android-shortcut-select');
  const shortcutUp = $('android-shortcut-up');
  const shortcutDown = $('android-shortcut-down');
  const editShortcuts = $('android-edit-shortcuts');
  const editor = $('android-shortcut-order');
  function updateShortcutArrows() {
    shortcutUp.disabled = shortcutSelect.selectedIndex <= 0;
    shortcutDown.disabled = shortcutSelect.selectedIndex >= shortcutOrder.length - 1;
  }
  function renderShortcuts(selectedIndex = shortcutOrder[0]) {
    shortcutGrid.replaceChildren(...shortcutOrder.map(index => shortcutButtons[index]));
    shortcutSelect.replaceChildren(...shortcutOrder.map(index => {
      const button = shortcutButtons[index];
      return new Option(button.dataset.shortcutName || button.textContent, index);
    }));
    shortcutSelect.value = String(selectedIndex);
    updateShortcutArrows();
  }
  editShortcuts.addEventListener('click', () => {
    editor.hidden = !editor.hidden;
    editShortcuts.setAttribute('aria-expanded', String(!editor.hidden));
    editShortcuts.textContent = editor.hidden ? '编辑顺序' : '完成';
  });
  shortcutSelect.addEventListener('change', updateShortcutArrows);
  for (const [button, offset] of [[shortcutUp, -1], [shortcutDown, 1]]) {
    button.addEventListener('click', () => {
      const index = shortcutSelect.selectedIndex;
      const [moved] = shortcutOrder.splice(index, 1);
      shortcutOrder.splice(index + offset, 0, moved);
      try { localStorage.setItem(shortcutStorage, JSON.stringify(shortcutOrder)); } catch { /* Keep the order in this run. */ }
      renderShortcuts(moved);
    });
  }
  renderShortcuts();

  function clearModifiers() {
    modifierKeys.clear();
    for (const button of modifierButtons) button.setAttribute('aria-pressed', 'false');
  }

  const keyboard = $('android-key-keyboard');
  const modifierRow = document.createElement('div');
  modifierRow.className = 'android-key-row android-key-modifiers';
  for (const [label, code] of [['Ctrl', 'ControlLeft'], ['Shift', 'ShiftLeft'], ['Alt', 'AltLeft'], ['Win', 'MetaLeft']]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => {
      if (modifierKeys.has(code)) modifierKeys.delete(code);
      else modifierKeys.add(code);
      button.setAttribute('aria-pressed', String(modifierKeys.has(code)));
    });
    modifierButtons.push(button);
    modifierRow.append(button);
  }
  const combines = document.createElement('label');
  combines.className = 'android-key-combine';
  combines.innerHTML = '<input type="checkbox">组合键模式';
  const combine = combines.querySelector('input');
  combine.addEventListener('change', clearModifiers);
  modifierRow.prepend(combines);
  keyboard.append(modifierRow);
  const letterRows = ['1234567890', 'QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'].map(row => Array.from(row, key => [key, /[0-9]/.test(key) ? 'Digit' + key : 'Key' + key]));
  letterRows[2].push(['⌫', 'Backspace']);
  letterRows[3].push(['空格', 'Space'], ['回车', 'Enter']);
  const extraRows = [
    Array.from({ length: 12 }, (_, index) => ['F' + (index + 1), 'F' + (index + 1)]),
    [['Esc', 'Escape'], ['Tab', 'Tab'], ['Caps', 'CapsLock'], ['PrtSc', 'PrintScreen'], ['Insert', 'Insert'], ['Delete', 'Delete'], ['Home', 'Home'], ['End', 'End'], ['PgUp', 'PageUp'], ['PgDn', 'PageDown']],
    [['`', 'Backquote'], ['-', 'Minus'], ['=', 'Equal'], ['[', 'BracketLeft'], [']', 'BracketRight'], ['\\', 'Backslash'], [';', 'Semicolon'], ["'", 'Quote'], [',', 'Comma'], ['.', 'Period'], ['/', 'Slash']],
    [['←', 'ArrowLeft'], ['↑', 'ArrowUp'], ['↓', 'ArrowDown'], ['→', 'ArrowRight'], ['菜单', 'ContextMenu'], ['退格', 'Backspace'], ['空格', 'Space'], ['回车', 'Enter']],
    [['Num', 'NumLock'], ...Array.from('7894561230', digit => [digit, 'Numpad' + digit])],
    [['÷', 'NumpadDivide'], ['×', 'NumpadMultiply'], ['−', 'NumpadSubtract'], ['+', 'NumpadAdd'], ['.', 'NumpadDecimal'], ['数字键回车', 'NumpadEnter']],
  ];
  const keyboardPages = [letterRows, extraRows].map(rows => {
    const panel = document.createElement('div');
    panel.className = 'android-computer-key-page';
    for (const keys of rows) {
      const row = document.createElement('div');
      row.className = 'android-key-row';
      for (const [label, code] of keys) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.setAttribute('aria-label', label === '⌫' ? '退格' : label);
        button.addEventListener('click', () => {
          sendKeys([...modifierKeys, code]);
          if (!combine.checked) clearModifiers();
        });
        row.append(button);
      }
      panel.append(row);
    }
    return panel;
  });
  const pageNavigation = document.createElement('div');
  pageNavigation.className = 'android-key-page-selector';
  pageNavigation.setAttribute('role', 'group');
  pageNavigation.setAttribute('aria-label', '电脑键盘分页');
  pageNavigation.innerHTML = '<button type="button">字母数字</button><button type="button">功能符号</button>';
  keyboard.append(...keyboardPages, pageNavigation);
  const pageButtons = Array.from(pageNavigation.children);
  let keyboardPage = 0;
  function selectKeyboardPage(page) {
    keyboardPage = page;
    for (const [index, panel] of keyboardPages.entries()) {
      panel.hidden = index !== page;
      pageButtons[index].setAttribute('aria-pressed', String(index === page));
    }
  }
  pageButtons.forEach((button, index) => button.addEventListener('click', () => selectKeyboardPage(index)));
  selectKeyboardPage(0);
  let swipeStart;
  let swallowClick = false;
  keyboard.addEventListener('touchstart', event => {
    if (!event.target.closest('.android-computer-key-page') || event.touches.length !== 1) return;
    const { clientX, clientY } = event.touches[0];
    swipeStart = { clientX, clientY };
    swallowClick = false;
  }, { passive: true });
  keyboard.addEventListener('touchend', event => {
    if (!swipeStart) return;
    const { clientX, clientY } = event.changedTouches[0];
    const dx = clientX - swipeStart.clientX;
    const dy = clientY - swipeStart.clientY;
    swipeStart = null;
    if (Math.abs(dx) < 55 || Math.abs(dx) < Math.abs(dy) * 1.3) return;
    swallowClick = true;
    selectKeyboardPage(dx < 0 ? 1 : 0);
  }, { passive: true });
  keyboard.addEventListener('touchcancel', () => { swipeStart = null; });
  keyboard.addEventListener('click', event => {
    if (!swallowClick || !event.detail) return;
    swallowClick = false;
    event.stopImmediatePropagation();
  }, true);

  const keyTabs = Array.from(keyBar.querySelectorAll('[data-key-pane]'));
  function selectKeyPane(pane) {
    for (const tab of keyTabs) {
      const selected = tab.dataset.keyPane === pane;
      tab.setAttribute('aria-pressed', String(selected));
      $('android-key-' + tab.dataset.keyPane).hidden = !selected;
    }
    if (pane !== 'keyboard') clearModifiers();
  }
  keyTabs.forEach(tab => tab.addEventListener('click', () => {
    selectKeyPane(tab.dataset.keyPane);
    if (tab.dataset.keyPane === 'text') openIme();
    else typing.blur();
  }));
  selectKeyPane('text');
  function hideKeys() {
    keyBar.hidden = true;
    keysButton.setAttribute('aria-expanded', 'false');
    typing.blur();
    clearModifiers();
  }
  $('android-close-keys').addEventListener('click', hideKeys);
  keysButton.addEventListener('click', () => {
    if (!keyBar.hidden) {
      showDrawer(false);
      selectKeyPane('text');
      openIme();
    } else hideKeys();
  });

  function syncViewer() {
    if (remote.hidden) {
      showTools(false);
      sessionName = '';
      clearAndroidTouches();
      cursor.x = cursor.y = .5;
      clearModifiers();
    } else sessionHeading.textContent = getSession?.()?.deviceName || sessionName || '远程屏幕';
    syncNative();
    syncInputSettings();
  }
  new MutationObserver(syncViewer).observe(remote, { attributes: true, attributeFilter: ['hidden'] });
  const sessionObserver = new MutationObserver(syncInputSettings);
  for (const label of [permission, $('route-label')]) {
    sessionObserver.observe(label, { childList: true, characterData: true });
  }
  globalThis.FlashAndroidTools?.setup({ accounts, toast, selectedDevice, rememberConnection, getSession, setViewOnly,
    defaultViewOnly: () => prefs.viewOnly === true, syncInputSettings, setViewerVisible, drawer, showDrawer, viewerState,
    releaseInputs, inputPoint, imageBounds: zoom.imageBounds });
  renderGroups();
  return {
    setSessionStatus,
    showTouchPermission,
    clearRemoteTouchPermission() {
      if (touchNotice.dataset.role === 'controller') dismissTouchNotice();
    },
    imageBounds: zoom.imageBounds,
    resetZoom: zoom.reset,
    resetInput() { zoom.cancel(); clearAndroidTouches(); mapping.release(); clearModifiers(); },
    back() {
      const annotation = $('android-finish-annotation');
      if (annotation && !annotation.hidden) {
        annotation.click();
        return true;
      }
      if (mapping.closeEditor()) return true;
      if (!keyBar.hidden) hideKeys();
      else if (!drawer.hidden) showDrawer(false);
      else if (!tools.hidden) showTools(false);
      else return false;
      return true;
    },
  };
} });
