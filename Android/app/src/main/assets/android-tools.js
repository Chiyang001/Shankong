(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const labels = { files: '文件传输', watch: '观看模式', terminal: '终端', wake: '局域网唤醒', restart: '重启', shutdown: '关机' };
  const lastSeenFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
  const settingsKey = 'flash.android.deviceTools.v1';
  let context;
  let selected;
  let requested;
  let transfer = { busy: {}, sent: [], received: [] };
  let terminalId;
  let terminalView;
  let startTerminalOnReady = false;
  let startingTerminal;
  let terminalEpoch = 0;
  let terminalMessage;
  let command;
  let editOrder = false;
  let preferences = {};
  let networkTimer;
  let previousNetwork;
  let networkRead;
  let connectedAt;
  let viewerMedia;
  let annotationTarget;
  async function refreshNetwork() {
    const box = $('android-network-overlay');
    const session = getSession();
    const phase = session?.phase;
    box.hidden = !preferences.showNetwork || !phase?.connected || $('remote').hidden;
    if (!phase?.connected || !phase.pc || networkRead) return;
    networkRead = true;
    try {
      const report = await phase.pc.getStats();
      if (getSession() !== session || session.phase !== phase || !phase.connected) return;
      const rows = [...report.values()];
      const inbound = rows.find(row => row.type === 'inbound-rtp' && row.kind === 'video');
      const transport = rows.find(row => row.type === 'transport' && row.selectedCandidatePairId);
      const pair = transport && report.get(transport.selectedCandidatePairId);
      const route = session.routeLabel(phase, report, pair);
      const routeLabel = $('route-label');
      if (routeLabel.textContent !== route) routeLabel.textContent = route;
      if (box.hidden) return;
      const video = $('remote-video');
      const frame = $('remote-canvas');
      const size = !video.hidden ? [video.videoWidth, video.videoHeight] : !frame.hidden ? [frame.width, frame.height] : [];
      const elapsed = Math.floor((Date.now() - connectedAt) / 1000);
      const duration = [Math.floor(elapsed / 3600), Math.floor(elapsed / 60) % 60, elapsed % 60];
      const rtt = pair?.currentRoundTripTime;
      const path = { native: '原生', compatibility: '兼容', dxgi: 'DXGI', gpu: 'WGC GPU' }[session.capturePath];
      const lines = [route + ' · ' + duration.slice(duration[0] ? 0 : 1).map(n => String(n).padStart(2, '0')).join(':'),
        '屏幕采集 ' + (path || '—'), '往返延迟 ' + (Number.isFinite(rtt) ? Math.round(rtt * 1000) + ' ms' : '—'),
        '画面尺寸 ' + (size[0] ? size.join(' × ') : '—')];
      if (phase.hevc?.active) {
        const { fps, mbps } = phase.hevc.metrics();
        lines.push('视频编码 HEVC · Windows 原生');
        if (fps !== undefined) lines.push('帧率 ' + fps + ' fps');
        if (mbps !== undefined) lines.push('接收码率 ' + mbps.toFixed(1) + ' Mbps');
        previousNetwork = null;
      } else if (inbound) {
        const codec = report.get(inbound.codecId)?.mimeType?.split('/')[1];
        if (codec) lines.push('视频编码 ' + codec);
        if (Number.isFinite(inbound.framesPerSecond)) lines.push('帧率 ' + Math.round(inbound.framesPerSecond) + ' fps');
        if (previousNetwork?.id === inbound.id && inbound.timestamp > previousNetwork.timestamp) {
          const rate = Math.max(0, (inbound.bytesReceived - previousNetwork.bytesReceived) * 8 / (inbound.timestamp - previousNetwork.timestamp));
          lines.push('接收码率 ' + (rate >= 1000 ? (rate / 1000).toFixed(1) + ' Mbps' : Math.round(rate) + ' kbps'));
          for (const [label, duration, count] of [
            ['视频缓冲', 'jitterBufferDelay', 'jitterBufferEmittedCount'], ['视频解码', 'totalDecodeTime', 'framesDecoded'],
          ]) {
            const samples = inbound[count] - previousNetwork[count];
            const ms = (inbound[duration] - previousNetwork[duration]) * 1000 / samples;
            if (samples > 0 && Number.isFinite(ms) && ms >= 0) lines.push(label + ' ' + ms.toFixed(1) + ' ms');
          }
        }
        const lost = Math.max(0, inbound.packetsLost || 0);
        if (inbound.packetsReceived + lost) lines.push('丢包 ' + (100 * lost / (inbound.packetsReceived + lost)).toFixed(1) + '%');
        previousNetwork = inbound;
      }
      box.textContent = lines.join('\n');
    } catch { /* The peer may disconnect between samples. */ }
    finally { networkRead = false; }
  }
  let nextPreviewAt = 0;

  function create(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, callback, className = 'button compact quiet') {
    const result = create('button', text, className);
    result.type = 'button';
    if (callback) result.addEventListener('click', callback);
    return result;
  }

  function savePreferences() {
    try { localStorage.setItem(settingsKey, JSON.stringify(preferences)); } catch { /* Keep settings for this run. */ }
  }

  function deviceSettings(id = selected?.id) {
    if (!id) return {};
    return (preferences.devices ??= {})[id] ??= {};
  }

  function sessionDevice(session) { return session?.pairing?.deviceId; }
  function getSession() { return context?.getSession(); }
  function matchingSession(id = selected?.id) {
    const current = getSession();
    return current && sessionDevice(current) === id ? current : undefined;
  }

  function show(dialog) { if (!dialog.open) dialog.showModal(); }
  function close(dialog) { if (dialog.open) dialog.close(); }

  function toast(message) {
    const dialog = Array.from(document.querySelectorAll('dialog[open]')).pop();
    if (!dialog) { context.toast(message); return; }
    const output = dialog.querySelector('.android-utility-feedback') || create('p', '', 'android-utility-feedback');
    output.setAttribute('role', 'status');
    output.textContent = message;
    if (!output.isConnected) dialog.append(output);
  }

  function toolOrder() {
    const names = Object.keys(labels);
    const order = preferences.order;
    return Array.isArray(order) && order.length === names.length && names.every(name => order.includes(name)) ? [...order] : names;
  }

  function renderMore() {
    const list = $('android-more-list');
    const order = toolOrder();
    list.replaceChildren(...order.map((name, index) => {
      const row = create('div', '', 'android-tool-row');
      const action = button(labels[name], () => openTool(name), 'android-tool-label');
      const device = context.selectedDevice();
      action.disabled = !device || (name === 'wake' ? device.online : !device.canConnect && !device.canResume);
      if (editOrder) {
        action.disabled = true;
        for (const [offset, title] of [[-1, '前移'], [1, '后移']]) {
          const move = button(title, () => {
            [order[index], order[index + offset]] = [order[index + offset], order[index]];
            preferences.order = order;
            savePreferences();
            renderMore();
          });
          move.setAttribute('aria-label', labels[name] + title);
          move.disabled = index + offset < 0 || index + offset >= order.length;
          row.append(move);
        }
      }
      row.prepend(action);
      return row;
    }));
  }

  function deviceDetails() {
    const entry = context.selectedDevice();
    if (!entry) return;
    const details = entry.details ?? {};
    const lastSeen = Number.isFinite(entry.lastSeen) && entry.lastSeen > 0 ? lastSeenFormat.format(entry.lastSeen) : '';
    const values = [
      ['名称', entry.name],
      ['设备状态', $('android-detail-status').textContent],
      ...(entry.platform === 'android' ? [
        ['操作系统', details.androidVersion ? `Android ${details.androidVersion}` : 'Android'],
        ['厂商', details.manufacturer], ['型号', details.model], ['最近登记', lastSeen],
      ] : [
        ['操作系统', details.os || 'Windows'], ['上次在线', entry.online ? '' : lastSeen],
        ['主板', details.motherboard], ['处理器', details.cpu], ['网卡', [details.network, details.networkMac || details.mac].filter(Boolean).join(' · ')],
        ['内存', details.memoryMb > 0 ? details.memoryMb.toLocaleString('zh-CN') + ' MB' : ''], ['显卡', details.gpu],
      ]),
    ];
    $('android-device-specifications').replaceChildren(...values.filter(([, value]) => typeof value === 'string' && value).map(([label, value]) => {
      const row = create('div');
      row.append(create('dt', label), create('dd', value));
      return row;
    }));
  }

  function openTool(name) {
    const entry = context.selectedDevice();
    if (!entry || entry.platform === 'android') return;
    close($('android-more-tools'));
    if (name === 'watch') {
      const current = matchingSession(entry.id);
      if (current?.control) context.setViewOnly(true);
      if (current?.captureMode) context.setViewerVisible(true);
      else if (entry.canConnect) context.accounts.connectDevice(entry.id, true);
      return;
    }
    if (name === 'files' || name === 'terminal') {
      if (!connectFor(name, entry)) return;
      $('android-' + (name === 'files' ? 'file' : 'terminal') + '-title').textContent = entry.name + ' · ' + labels[name];
      if (name === 'files') show($('android-file-panel'));
      else openTerminalPanel();
      renderFiles();
      renderTerminal();
      return;
    }
    openCommand(name, entry);
  }

  function connectFor(kind, entry, fields) {
    const current = matchingSession(entry.id);
    const active = getSession();
    if (!current && !entry.canConnect) {
      toast(active ? '请先结束当前连接。' : !entry.online ? '设备离线，请先唤醒电脑。' : '设备暂时无法连接，请稍后重试。');
      return false;
    }
    const request = requested = { id: entry.id, kind, ...fields };
    if (current?.phase?.connected) runPending(current);
    if (!active) {
      if (kind === 'terminal') request.abort = new AbortController();
      const started = context.accounts.connectDevice(entry.id, false, request.abort?.signal);
      Promise.resolve(started).then(() => { if (!getSession() && requested === request) {
        requested = null;
        renderFiles();
        renderTerminal();
      } });
    }
    return true;
  }

  function runPending(session) {
    if (!requested || sessionDevice(session) !== requested.id || !session.phase?.connected) return;
    if (requested.kind === 'launch') {
      const { appId } = requested;
      requested = null;
      if (typeof session.launchApp !== 'function') { toast('电脑端需要更新才能启动应用。'); return; }
      void session.launchApp(appId).then(ok => {
        if (!ok) { toast('电脑端未启动应用。'); return; }
        toast('已在电脑上启动应用');
        context.setViewerVisible(true);
      }, error => toast(error.message));
    } else if (requested.kind === 'power') {
      const { action } = requested;
      requested = null;
      toast(session.requestPower(action) ? '已发送电源请求。' : '请先在电脑端打开远程电源权限。');
    }
  }

  function openCommand(action, entry) {
    if (action !== 'wake') {
      connectFor('power', entry, { action });
      return;
    }
    command = entry;
    const mac = $('android-wake-mac');
    const device = context.accounts.getDevice?.(entry.id);
    $('android-device-command-title').textContent = labels.wake + '「' + entry.name + '」';
    $('android-device-command-note').textContent = '连接与电脑相同的局域网，并在电脑上启用有线网卡的唤醒功能。';
    $('android-wake-address').hidden = false;
    $('android-device-command-confirm').textContent = '发送唤醒请求';
    mac.required = true;
    mac.value = deviceSettings(entry.id).mac || device?.details?.mac || '';
    show($('android-device-command'));
  }

  function renderQuick() {
    const entry = context.selectedDevice();
    const host = entry && context.accounts.getDevice?.(entry.id);
    const catalog = host?.details?.apps ?? [];
    const pinned = deviceSettings(entry?.id).apps ?? [];
    $('android-quick-apps').replaceChildren(...pinned.map(id => catalog.find(app => app.id === id)).filter(Boolean).map(app => {
      const row = create('div', '', 'android-tool-row');
      const launch = button(app.name, () => connectFor('launch', entry, { appId: app.id }), 'android-tool-label');
      launch.disabled = !entry.canConnect && !entry.canResume;
      const remove = button('移除', () => {
        deviceSettings(entry.id).apps = pinned.filter(id => app.id !== id);
        savePreferences();
        renderQuick();
      });
      remove.setAttribute('aria-label', '移除 ' + app.name);
      row.append(launch, remove);
      return row;
    }));
  }

  function renderCatalog() {
    const entry = context.selectedDevice();
    const host = entry && context.accounts.getDevice?.(entry.id);
    const pinned = deviceSettings(entry?.id).apps ?? [];
    const apps = host?.details?.apps ?? [];
    const search = $('android-quick-search').value.trim().toLowerCase();
    const filtered = apps.filter(app => !pinned.includes(app.id) && app.name.toLowerCase().includes(search));
    $('android-quick-catalog').replaceChildren(...(filtered.length ? filtered.map(app => {
      const row = create('div', '', 'android-tool-row');
      row.append(button(app.name, () => {
        deviceSettings(entry.id).apps = [...pinned, app.id];
        savePreferences();
        renderQuick();
        close($('android-quick-picker'));
      }, 'android-tool-label'));
      return row;
    }) : [create('p', apps.length ? '没有符合条件的应用。' : '等待电脑上报可启动应用。')]));
  }

  function fileChannel() {
    const session = getSession();
    if (transfer.deviceId && sessionDevice(session) !== transfer.deviceId) return null;
    return session?.phase?.files;
  }

  function terminalChannel() { return getSession()?.phase?.terminal; }

  let folder = [];
  let folderPage = 0;

  function browseFolder(parts, page = 0) {
    const files = fileChannel();
    if (!files?.available) return;
    folder = parts;
    folderPage = page;
    show($('android-file-browser'));
    const trail = $('android-folder-name');
    trail.replaceChildren();
    ['此电脑', ...parts].forEach((name, depth) => {
      if (depth) trail.append(create('span', '›'));
      const crumb = button(name, () => browseFolder(parts.slice(0, depth)), 'browser-crumb');
      if (depth === parts.length) crumb.setAttribute('aria-current', 'location');
      trail.append(crumb);
    });
    trail.scrollLeft = trail.scrollWidth;
    $('android-folder-entries').textContent = '正在读取…';
    $('android-browser-pages').hidden = true;
    try { files.browse(parts, page); } catch (error) { toast(error.message); }
  }

  function displayFolder({ entries, more, error }) {
    const list = $('android-folder-entries');
    list.replaceChildren();
    let group;
    for (const entry of entries) {
      const path = [...folder, entry.name];
      const drive = !folder.length && /^[A-Z]:$/.test(entry.name);
      const section = drive ? '磁盘' : folder.length ? '' : '常用文件夹';
      if (section && section !== group) list.append(create('h3', section));
      group = section;
      const row = button('', () => {
        if (entry.dir) return browseFolder(path);
        try {
          fileChannel().download(path);
          close($('android-file-browser'));
        } catch (error) { toast(error.message); }
      }, 'android-browser-entry');
      const kind = drive ? 'drive' : entry.dir ? 'folder' : 'document';
      const badge = create('span', '', 'browser-symbol ' + kind);
      badge.setAttribute('aria-hidden', 'true');
      badge.append(create('i', '', 'icon icon-' + kind));
      const label = create('span', '', 'browser-label');
      label.append(create('strong', drive ? '磁盘 (' + entry.name + ')' : entry.name));
      if (drive && Number.isFinite(entry.total) && entry.total > 0) {
        const gb = value => (value / 1024 ** 3).toLocaleString('zh-CN', { maximumFractionDigits: 1 }) + ' GB';
        const meter = create('progress');
        meter.max = entry.total;
        meter.value = entry.total - entry.free;
        meter.setAttribute('aria-label', '已用空间');
        label.append(meter, create('small', gb(entry.free) + ' 可用，共 ' + gb(entry.total)));
      } else if (!entry.dir) {
        const ext = entry.name.match(/\.([a-z0-9]{1,8})$/i)?.[1];
        label.append(create('small', ext ? ext.toUpperCase() + ' 文件' : '文件'));
      }
      const action = create('span', entry.dir ? '›' : '↓', 'browser-action');
      action.setAttribute('aria-hidden', 'true');
      row.append(badge, label, action);
      list.append(row);
    }
    if (!entries.length) {
      list.append(create('p', error ? '无法读取此位置' : '此文件夹为空'));
      if (error) list.append(button('重新读取', () => browseFolder(folder, folderPage)));
    }
    list.scrollTop = 0;
    const pages = $('android-browser-pages');
    pages.replaceChildren();
    pages.hidden = !folderPage && !more;
    if (!pages.hidden) {
      const previous = button('上一页', () => browseFolder(folder, folderPage - 1));
      const next = button('下一页', () => browseFolder(folder, folderPage + 1));
      previous.disabled = folderPage === 0;
      next.disabled = !more;
      pages.append(previous, create('span', '第 ' + (folderPage + 1) + ' 页'), next);
    }
  }

  function renderFiles() {
    const files = fileChannel();
    const current = getSession();
    const working = Object.values(transfer.busy);
    $('android-file-status').textContent = files?.available ? 'P2P 直连已建立'
      : current?.phase?.connected ? '电脑端未授权文件传输。' : current ? '正在连接电脑…' : '连接断开。';
    $('android-send-media').disabled = $('android-send-file').disabled = !files?.available || !!transfer.busy.outgoing;
    const download = $('android-download-file');
    download.textContent = current?.peerSupportsFileBrowser || !current?.peerSupportsFileRequest
      ? '从电脑下载' : '请电脑选择文件';
    download.disabled = !files?.available || (!current?.peerSupportsFileBrowser && !current?.peerSupportsFileRequest) ||
      Boolean(transfer.busy.incoming || transfer.busy.request);

    const destination = $('android-file-folder');
    destination.hidden = !current?.fileDestination;
    destination.textContent = current?.fileDestination ? '电脑接收目录　' + current.fileDestination : '';
    $('android-transferring-title').textContent = '传输中（' + working.length + '）';
    $('android-transferring').replaceChildren(...working.map(record => {
      const row = create('li', '', 'android-tool-row');
      row.append(create('span', record.name));
      if (Number.isFinite(record.progress)) {
        const progress = create('progress');
        progress.value = record.progress;
        progress.max = 100;
        progress.setAttribute('aria-label', record.name + '传输进度');
        row.append(progress);
      }
      if (record.phase === 'sending') row.append(button('取消', () => fileChannel()?.cancel()));
      if (record.phase === 'complete') row.append(create('small', '正在保存'));
      return row;
    }));
    for (const [id, title] of [['received', '已接收'], ['sent', '已发送']]) {
      $('android-' + id + '-title').textContent = title + '（' + transfer[id].length + '）';
      $('android-' + id).replaceChildren(...transfer[id].map(name => create('li', name, 'android-tool-row')));
    }
  }

  function fileEvent({ type, detail = {} }) {
    switch (type) {
      case 'directory':
        displayFolder(detail);
        break;
      case 'browse-error':
        displayFolder({ entries: [], error: true });
        break;
      case 'save-failed':
        delete transfer.busy.incoming;
        toast('无法保存到 Download，请检查存储权限和可用空间。');
        break;
      case 'incoming':
        delete transfer.busy.request;
        transfer.busy.incoming = { name: detail.name, phase: 'offered' };
        break;
      case 'progress':
        transfer.busy.incoming = { name: detail.name || transfer.busy.incoming?.name, progress: detail.progress, phase: 'receiving' };
        break;
      case 'complete':
        transfer.busy.incoming = { name: detail.name, phase: 'complete' };
        break;
      case 'outgoing':
        transfer.busy.outgoing = { name: detail.name, progress: detail.progress, phase: 'sending' };
        break;
      case 'sent':
        transfer.sent.unshift(detail.name);
        delete transfer.busy.outgoing;
        break;
      case 'received':
        transfer.received.unshift(detail.name || transfer.busy.incoming?.name);
        delete transfer.busy.incoming;
        break;
      case 'rejected':
      case 'cancelled':
      case 'outgoing-cancelled':
        delete transfer.busy.outgoing;
        if (type === 'rejected') toast('文件传输未完成。');
        break;
      case 'incoming-cancelled':
        delete transfer.busy.incoming;
        break;
      case 'requesting':
        transfer.busy.request = { name: detail.name || '等待电脑选择文件' };
        break;
      case 'request-cancelled':
      case 'request-failed':
        delete transfer.busy.request;
        toast(type === 'request-cancelled' ? '电脑取消了文件选择。' : '电脑无法发送文件，请重试。');
        break;
      case 'closed':
        transfer.busy = {};
        close($('android-file-browser'));
        break;
    }
    renderFiles();
  }

  function openTerminalPanel() {
    const panel = $('android-terminal-panel');
    if (!panel.open) {
      terminalMessage = undefined;
      startTerminalOnReady = true;
    }
    show(panel);
    void window.flashNative.setTerminalMode?.(true)?.catch(() => {});
    renderTerminal();
  }

  async function startTerminal(terminal) {
    if (!startTerminalOnReady || startingTerminal || !terminal?.available || !getSession()?.phase?.connected ||
        !$('android-terminal-panel').open) return;
    startTerminalOnReady = false;
    const request = startingTerminal = { terminal, epoch: terminalEpoch };
    try {
      const size = terminalView.prepare();
      const id = await terminal.create('PowerShell', size);
      if (terminal !== terminalChannel()) return;
      if (request.epoch === terminalEpoch && $('android-terminal-panel').open) terminalId = id;
      else await terminal.terminate(id);
    } catch (error) {
      if (request.epoch === terminalEpoch) terminalMessage = error.message;
    } finally {
      if (startingTerminal === request) startingTerminal = undefined;
      renderTerminal();
    }
  }

  function renderTerminal() {
    const terminal = terminalChannel();
    const current = getSession();
    const status = $('android-terminal-status');
    const message = terminalMessage ?? (terminalId ? '' :
      !current?.phase?.connected ? '正在连接电脑…' :
      terminal?.available ? '正在启动 PowerShell…' : '正在等待终端通道…');
    status.hidden = !message;
    status.textContent = message;
    void startTerminal(terminal);
  }

  function resetTerminal() {
    terminalEpoch++;
    terminalId = undefined;
    startTerminalOnReady = false;
    terminalMessage = undefined;
    terminalView.reset();
  }

  function terminalEvent({ type, detail }) {
    switch (type) {
      case 'output':
        if (terminalId === detail.id || (startingTerminal?.epoch === terminalEpoch && !terminalId))
          terminalView.write(detail.text);
        return;
      case 'sessions':
        if (terminalId && !detail.some(entry => entry.id === terminalId)) {
          terminalId = undefined;
          terminalMessage = 'PowerShell 会话已结束。';
        }
        break;
      case 'closed':
        terminalId = undefined;
        terminalMessage = '终端连接已断开。';
        break;
      case 'error':
        terminalMessage = detail.message;
        break;
    }
    renderTerminal();
  }


  const resolutions = [0, 480, 720, 1080, 1440, 2160];
  const frameRates = [0, 15, 30, 60, 90, 120, 144];
  const bitrates = [0, 8, 14, 30];
  let pendingQuality;
  let pendingDisplay;
  let pendingScreenMode;

  function viewerNote(id, message = '') {
    const note = $(id);
    note.textContent = message;
    note.hidden = !message;
  }

  function requestedQuality(session) {
    const fps = $('android-remote-fps');
    return {
      bitrate: Number($('android-remote-bitrate').value),
      framerate: fps.selectedOptions[0]?.disabled ? FlashSession.defaultVideoQuality.framerate : Number(fps.value),
      resolution: session.resolutionOptions ? Number($('android-remote-resolution').value) : undefined,
    };
  }

  function applyVideoSettings(session) {
    if (!session?.viewerOptions) return false;
    const { bitrate, framerate, resolution } = requestedQuality(session);
    const applied = session.setViewerQuality(bitrate, framerate, resolution);
    if (!applied) return false;
    clearTimeout(pendingQuality?.timer);
    const timer = setTimeout(() => {
      pendingQuality = undefined;
      viewerNote('android-video-settings', '画质设置未收到确认。');
      syncDrawer();
    }, 8000);
    pendingQuality = { ...applied, timer };
    viewerNote('android-video-settings', '正在应用画质…');
    syncDrawer();
    return true;
  }

  function requestDisplay(session, index, restore = false) {
    if (!session?.phase?.connected || pendingScreenMode || pendingQuality || session.displayPending ||
        !Number.isInteger(index) || index === session.displayIndex || index < 0 || index >= session.displayCount) return false;
    context.releaseInputs();
    if (!session.selectDisplay(index)) return false;
    pendingDisplay = { index, restore };
    viewerNote('android-display-note', '正在切换显示器…');
    syncDrawer();
    return true;
  }

  function clearScreenMode() {
    clearTimeout(pendingScreenMode?.timer);
    pendingScreenMode = undefined;
  }

  function requestScreenMode(mode) {
    const session = getSession();
    if (!session?.control || context.viewerState().viewOnly || pendingQuality || pendingScreenMode || session.displayPending) return;
    if (!session.screenMode(mode)) { toast('当前会话无法调整被控端显示。'); return; }
    context.releaseInputs();
    const timer = setTimeout(() => {
      clearScreenMode();
      viewerNote('android-display-note', '显示模式切换超时，请重试。');
      syncDrawer();
    }, 25000);
    pendingScreenMode = { mode, timer };
    viewerNote('android-display-note', '正在应用显示模式…');
    syncDrawer();
  }

  function requestDesktop(action, index) {
    const session = getSession();
    if (!session?.control || context.viewerState().viewOnly) return;
    context.releaseInputs();
    if (!session.requestVirtualDesktop(action, index)) toast('当前无法调整虚拟桌面。');
    syncDrawer();
  }

  function setting(section, id, title, tag = 'select') {
    const label = create('label', title, 'android-display-label');
    const control = create(tag);
    control.id = id;
    label.append(control);
    section.append(label);
    return control;
  }

  const drawerIcons = {
    input: 'M12 2a7 7 0 0 0-7 7v6a7 7 0 0 0 14 0V9a7 7 0 0 0-7-7Zm0 4v4',
    display: 'M4 3h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V5q0-2 2-2ZM12 17v4m-4 0h8',
    shield: 'M12 2 3 6v5q0 7 9 11 9-4 9-11V6ZM8 12l3 3 5-6',
    shortcut: 'M14 2 4 14h7l-1 8 10-12h-7Z',
    quality: 'M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM3 17l5-5 3 3 5-6 5 6M8 8h.1',
    sound: 'M3 9h4l5-5v16l-5-5H3ZM16 8q4 4 0 8m3-11q6 7 0 14',
    tools: 'M3 3h7v7H3ZM14 3h7v7h-7ZM3 14h7v7H3Zm11 0h7v7h-7Z',
    power: 'M12 2v10M6 5a9 9 0 1 0 12 0',
  };

  function drawerGroup(drawer, title, icon, before = null) {
    const group = create('details', '', 'android-drawer-group');
    const summary = create('summary', title);
    summary.dataset.icon = icon;
    group.append(summary);
    drawer.insertBefore(group, before);
    return group;
  }

  function animateDrawerGroup(group) {
    const summary = group.querySelector('summary');
    const path = drawerIcons[summary.dataset.icon];
    if (path) summary.insertAdjacentHTML('afterbegin',
      `<svg class="line-icon" aria-hidden="true" viewBox="0 0 24 24"><path d="${path}"/></svg>`);
    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
    let animation;
    summary.addEventListener('click', event => {
      if (event.defaultPrevented || reduceMotion.matches) return;
      event.preventDefault();
      const opening = !group.open || group.classList.contains('is-collapsing');
      const start = group.getBoundingClientRect().height;
      animation?.cancel();
      group.open = true;
      group.classList.toggle('is-collapsing', !opening);
      const end = opening ? group.offsetHeight : summary.offsetHeight + group.offsetHeight - group.clientHeight;
      animation = group.animate({ height: [`${start}px`, `${end}px`] }, {
        duration: 230,
        easing: 'cubic-bezier(.2, .7, .2, 1)',
      });
      animation.onfinish = () => {
        group.open = opening;
        group.classList.remove('is-collapsing');
        animation = null;
      };
    });
  }

  function drawerToggle(title, action) {
    const control = button(title, action, '');
    const indicator = create('span', '', 'android-toggle');
    indicator.setAttribute('aria-hidden', 'true');
    control.append(indicator);
    return control;
  }

  function drawerNote(section, id) {
    const note = create('p');
    note.id = id;
    note.hidden = true;
    note.setAttribute('role', 'status');
    section.append(note);
  }

  function buildDrawer(drawer) {
    const general = drawer.querySelector('.android-drawer-group');
    const flip = button('翻转横屏', () => window.flashNative.flipViewer().catch(error => toast(error.message)), '');
    flip.dataset.windowsViewer = '';
    general.append(flip);

    const display = $('android-viewer-display');
    const displays = setting(display, 'android-remote-display', '当前显示器');
    displays.parentElement.dataset.windowsViewer = '';
    displays.addEventListener('change', () => {
      if (!requestDisplay(getSession(), Number(displays.value))) syncDrawer();
    });
    const desktops = create('div');
    desktops.id = 'android-virtual-desktops';
    desktops.hidden = true;
    const desktop = setting(desktops, 'android-virtual-desktop', '当前虚拟桌面');
    desktop.addEventListener('change', () => requestDesktop('switch', Number(desktop.value)));
    const newDesktop = button('新建虚拟桌面', () => requestDesktop('new'), '');
    newDesktop.id = 'android-new-desktop';
    const closeDesktop = button('关闭当前虚拟桌面', () => requestDesktop('close', getSession()?.virtualDesktops?.index), '');
    closeDesktop.id = 'android-close-desktop';
    desktops.append(newDesktop, closeDesktop);
    display.append(desktops);
    for (const [mode, title] of [['virtual', '创建虚拟屏'], ['super', '创建超级屏'], ['normal', '恢复本机显示']]) {
      const control = button(title, () => {
        const session = getSession();
        const active = mode === 'virtual' ? session?.virtualActive : mode === 'super' && session?.superActive;
        requestScreenMode(active ? `${mode}-off` : mode);
      }, '');
      control.dataset.screenMode = mode;
      control.dataset.windowsViewer = '';
      display.append(control);
    }
    drawerNote(display, 'android-display-note');

    const quality = drawerGroup(drawer, '画质', 'quality', general.nextElementSibling);
    quality.dataset.windowsViewer = '';
    const resolution = setting(quality, 'android-remote-resolution', '分辨率上限');
    const fps = setting(quality, 'android-remote-fps', '帧率上限');
    const bitrate = setting(quality, 'android-remote-bitrate', '码率上限');
    resolution.append(...resolutions.map(value => new Option(value === 0 ? '自动' : value === 2160 ? '4K' : `${value}p`, value)));
    fps.append(...frameRates.map(value => new Option(value ? `${value} fps` : '自动', value)));
    bitrate.append(...bitrates.map(value => new Option(value ? `${value} Mbps` : '自动', value)));
    resolution.value = resolutions.includes(preferences.resolution) ? preferences.resolution : FlashSession.defaultVideoQuality.resolution;
    fps.value = frameRates.includes(preferences.framerate) ? preferences.framerate : FlashSession.defaultVideoQuality.framerate;
    bitrate.value = bitrates.includes(preferences.bitrate) ? preferences.bitrate : FlashSession.defaultVideoQuality.bitrate;
    for (const control of [resolution, fps, bitrate]) control.addEventListener('change', () => {
      preferences.resolution = Number(resolution.value);
      preferences.framerate = Number(fps.value);
      preferences.bitrate = Number(bitrate.value);
      savePreferences();
      if (!applyVideoSettings(getSession())) viewerNote('android-video-settings', '当前无法调整画质。');
    });
    drawerNote(quality, 'android-video-settings');

    const sound = drawerGroup(drawer, '声音', 'sound');
    const volume = setting(sound, 'android-remote-volume', '播放音量', 'input');
    volume.type = 'range';
    volume.min = '0';
    volume.max = '100';
    volume.value = Number.isFinite(preferences.volume) ? preferences.volume : 100;
    const updateVolumeFill = () => volume.style.setProperty('--range-progress', volume.valueAsNumber / Number(volume.max));
    updateVolumeFill();
    volume.addEventListener('input', () => {
      updateVolumeFill();
      preferences.volume = Number(volume.value);
      $('remote-video').volume = preferences.volume / 100;
      savePreferences();
    });
    const mute = drawerToggle('被控端静音', toggleAudio);
    mute.id = 'android-remote-audio';
    sound.append(mute);
    drawerNote(sound, 'android-audio-note');

    const safety = $('android-viewer-safety');
    const privacy = drawerToggle('隐私屏保', () => requestScreenMode(getSession()?.privacyEnabled ? 'privacy-off' : 'privacy'));
    privacy.id = 'android-privacy';
    privacy.dataset.windowsViewer = '';
    const monitorPrivacy = drawerToggle('停用实体显示器', () => requestScreenMode(getSession()?.monitorsOff ? 'monitors-on' : 'monitors-off'));
    monitorPrivacy.id = 'android-monitor-privacy';
    const preview = drawerToggle('保存设备预览', () => {
      preferences.preview = preferences.preview === false;
      if (!preferences.preview) for (const device of Object.values(preferences.devices ?? {})) delete device.thumbnail;
      savePreferences();
      syncDrawer();
      deviceChanged(selected);
    });
    preview.id = 'android-remember-preview';
    preview.dataset.windowsViewer = '';
    safety.append(privacy, monitorPrivacy, preview);

    const more = drawerGroup(drawer, '工具', 'tools');
    const capture = button('保存截图', null, '');
    const record = button('录制远程画面', null, '');
    record.dataset.windowsViewer = '';
    const annotate = drawerToggle('画面批注');
    const clear = button('清除批注', null, '');
    const stats = drawerToggle('显示网络状态', () => {
      preferences.showNetwork = !preferences.showNetwork;
      savePreferences();
      stats.setAttribute('aria-pressed', String(preferences.showNetwork));
      void refreshNetwork();
    });
    stats.setAttribute('aria-pressed', String(!!preferences.showNetwork));
    const files = button('文件传输', () => openRemoteTool('files'), '');
    const terminal = button('终端', () => openRemoteTool('terminal'), '');
    files.id = 'android-viewer-files';
    terminal.dataset.windowsViewer = '';
    more.append(capture, record, annotate, clear);
    drawerNote(more, 'android-annotation-note');
    more.append(stats, files, terminal);
    viewerMedia.bindControls({ capture, record, annotate, clear });
    if (globalThis.FlashAndroidClipboard) {
      for (const [action, title] of [['copy', '复制被控端所选文字'], ['paste', '粘贴手机剪贴板']]) {
        const clipboard = button(title, () => {
          context.showDrawer(false);
          globalThis.FlashAndroidClipboard[action](getSession());
        }, '');
        clipboard.dataset.viewerClipboard = action;
        more.append(clipboard);
      }
    }
    const power = drawerGroup(drawer, '电源', 'power');
    power.id = 'android-viewer-power';
    power.append(button('重启被控电脑', () => openRemotePower('restart'), ''), button('关闭被控电脑', () => openRemotePower('shutdown'), ''));
    drawer.querySelectorAll('details.android-drawer-group').forEach(animateDrawerGroup);
    syncDrawer();
  }

  function openRemoteTool(kind) {
    const session = getSession();
    if (!session || session.captureMode === 'frames' && (kind === 'terminal' || !session.phase?.files?.available)) return;
    context.showDrawer(false);
    if (kind === 'files') {
      $('android-file-title').textContent = (session.deviceName || '远程电脑') + ' · 文件传输';
      renderFiles();
      show($('android-file-panel'));
    } else {
      openTerminalPanel();
    }
  }

  function openRemotePower(action) {
    const session = getSession();
    if (!session?.powerAllowed) { toast('请先在电脑端打开远程电源权限。'); return; }
    context.showDrawer(false);
    openCommand(action, { id: sessionDevice(session), name: session.deviceName || '远程电脑' });
  }

  function toggleAudio() {
    if ($('android-remote-audio').disabled) return;
    const session = getSession();
    session?.requestHostAudioMute(!session.phase.hostAudioMuted);
  }

  function syncDrawer() {
    const displays = $('android-remote-display');
    if (!context || !displays) return;
    const session = getSession();
    const connected = session?.phase?.connected === true;
    const interactive = connected && session.control && !context.viewerState().viewOnly;
    const screenBusy = Boolean(pendingScreenMode || session?.displayPending);
    const displayBusy = screenBusy || Boolean(pendingQuality);
    const privacy = $('android-privacy');
    privacy.setAttribute('aria-pressed', String(session?.privacyEnabled === true));
    privacy.disabled = !interactive || !session.screenModes || displayBusy || typeof session.privacyEnabled !== 'boolean';
    const monitorPrivacy = $('android-monitor-privacy');
    monitorPrivacy.hidden = !session?.monitorPrivacy;
    monitorPrivacy.disabled = privacy.disabled;
    monitorPrivacy.setAttribute('aria-pressed', String(session?.monitorsOff === true));
    const audio = $('android-remote-audio');
    const video = $('remote-video');
    const phone = session?.captureMode === 'frames';
    const syncInk = interactive && session.canSyncAnnotations();
    const target = connected ? [session.displayIndex, session.virtualDesktops?.index, interactive,
      !!session.privacyEnabled, !!session.monitorsOff].join('/') : undefined;
    if (annotationTarget && target !== annotationTarget) viewerMedia.clearDrawing();
    annotationTarget = target;
    viewerNote('android-annotation-note', !connected || phone ? '' : syncInk
      ? '批注会实时显示在被控电脑上。' : '当前仅在本机显示批注。');
    const available = connected && session.receivesAudio && video.srcObject?.getAudioTracks().some(track => track.readyState === 'live');
    audio.hidden = phone;
    audio.setAttribute('aria-pressed', String(session?.phase?.hostAudioMuted === true));
    audio.disabled = !interactive || !session.hostAudioMuteAllowed || !!session.phase.audioMuteRequest ||
      typeof session.phase.hostAudioMuted !== 'boolean';
    $('android-remote-volume').disabled = !available;
    const audioMessage = available ? '' : session?.receivesAudio ? '正在等待远程声音…' :
      phone ? '被控手机未共享媒体声音。' : '电脑未共享系统声音。';
    const audioNote = $('android-audio-note');
    if (audioNote.textContent !== audioMessage) viewerNote(audioNote.id, audioMessage);

    const display = $('android-viewer-display');
    for (const control of display.querySelectorAll('[data-screen-mode]')) {
      const mode = control.dataset.screenMode;
      control.disabled = !interactive || !session.screenModes || displayBusy;
      if (mode === 'virtual') control.textContent = session?.virtualActive ? '关闭虚拟屏' : '创建虚拟屏';
      if (mode === 'super') control.textContent = session?.superActive ? '关闭超级屏' : '创建超级屏';
      if (mode === 'normal') control.hidden = !session?.virtualActive && !session?.superActive;
    }
    const count = session?.displayCount ?? 1;
    if (displays.options.length !== count) displays.replaceChildren(...Array.from({ length: count }, (_, index) =>
      new Option(index === 0 ? '主显示器' : `显示器 ${index + 1}`, index)));
    displays.value = String(pendingDisplay?.index ?? session?.displayIndex ?? 0);
    displays.disabled = count < 2 || !connected || displayBusy;

    const desktopSupported = session?.desktopTabs === true;
    display.querySelector('[data-remote-shortcut="newDesktop"]').hidden = phone || desktopSupported;
    const desktops = $('android-virtual-desktops');
    desktops.hidden = !desktopSupported;
    const desktop = $('android-virtual-desktop');
    const currentDesktop = session?.virtualDesktops;
    const desktopCount = currentDesktop?.count ?? 0;
    const desktopIndex = currentDesktop?.index ?? -1;
    const desktopBusy = session?.phase?.desktopPending === true;
    const desktopReady = interactive && desktopSupported && session.keyboard && !desktopBusy;
    desktops.setAttribute('aria-busy', String(desktopBusy));
    if (desktop.options.length !== desktopCount) desktop.replaceChildren(...Array.from({ length: desktopCount }, (_, index) =>
      new Option(`桌面 ${index + 1}`, index)));
    desktop.value = String(desktopIndex);
    desktop.disabled = !desktopReady || desktopCount < 2 || desktopIndex < 0;
    $('android-new-desktop').disabled = !desktopReady;
    $('android-close-desktop').hidden = desktopCount < 2;
    $('android-close-desktop').disabled = !desktopReady || desktopIndex < 0 || !currentDesktop?.revision;

    const ready = connected && session.viewerOptions;
    $('android-remote-resolution').disabled = !ready || !session.resolutionOptions || screenBusy;
    $('android-remote-fps').disabled = $('android-remote-bitrate').disabled = !ready || screenBusy;
    for (const option of $('android-remote-fps').options) option.disabled = ready && !session.resolutionOptions && [15, 120].includes(Number(option.value));
    $('android-viewer-power').hidden = !session?.powerAllowed;
    $('android-viewer-files').hidden = phone && !session.phase?.files?.available;
    for (const control of context.drawer.querySelectorAll('[data-viewer-clipboard]')) {
      control.hidden = !session?.clipboardBridge;
      control.disabled = !interactive || !session.phase.clipboard?.ready;
    }
    $('android-remember-preview')?.setAttribute('aria-pressed', String(preferences.preview !== false));
  }

  function rememberPreview(frame) {
    if (performance.now() < nextPreviewAt || preferences.preview === false) return;
    const id = sessionDevice(getSession());
    if (!id || $('remote').hidden || frame.hidden) return;
    const width = frame.videoWidth ?? frame.width;
    const height = frame.videoHeight ?? frame.height;
    if (!width || !height || frame.readyState < 2) return;
    const scale = Math.min(1, 640 / width, 360 / height);
    const canvas = create('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    try {
      canvas.getContext('2d').drawImage(frame, 0, 0, canvas.width, canvas.height);
      const url = canvas.toDataURL('image/jpeg', .65);
      deviceSettings(id).thumbnail = url;
      nextPreviewAt = performance.now() + 30000;
      savePreferences();
      if (selected?.id === id) {
        const thumb = $('android-desktop-thumb');
        thumb.src = url;
        thumb.hidden = false;
      }
    } catch { /* A video frame may not be available yet. */ }
  }

  function deviceChanged(entry) {
    selected = entry;
    if (!context || !entry) return;
    const thumb = $('android-desktop-thumb');
    const url = preferences.preview !== false && deviceSettings(entry.id).thumbnail;
    if (url && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(url)) thumb.src = url;
    else thumb.removeAttribute('src');
    thumb.hidden = !thumb.hasAttribute('src');
    $('android-files-entry').disabled = $('android-terminal-entry').disabled = !entry.canConnect && !entry.canResume;
    renderQuick();
    if ($('android-more-tools').open) renderMore();
    if ($('android-device-info').open) deviceDetails();
  }

  function thumbnail(id) {
    const value = preferences.preview !== false && preferences.devices?.[id]?.thumbnail;
    return typeof value === 'string' && /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(value) ? value : '';
  }

  function forgetDevice(id) {
    if (!preferences.devices?.[id]) return;
    delete preferences.devices[id];
    savePreferences();
  }

  function sessionEvent(session, type, data) {
    if (!context) return;
    switch (type) {
      case 'accepted': {
        nextPreviewAt = 0;
        if (transfer.deviceId !== sessionDevice(session)) transfer = { deviceId: sessionDevice(session), busy: {}, sent: [], received: [] };
        const video = $('remote-video');
        video.muted = !session.receivesAudio;
        video.volume = Number($('android-remote-volume').value) / 100;
        viewerNote('android-display-note');
        viewerNote('android-video-settings');
        if (session.control && context.defaultViewOnly() && !session.startViewOnly) context.setViewOnly(true);
        break;
      }
      case 'audio':
      case 'video':
        for (const track of data.getAudioTracks()) track.addEventListener('ended', syncDrawer, { once: true });
        data.addEventListener('addtrack', ({ track }) => {
          if (track.kind !== 'audio') return;
          track.addEventListener('ended', syncDrawer, { once: true });
          syncDrawer();
        });
        data.addEventListener('removetrack', syncDrawer);
        break;
      case 'route':
      case 'interrupted':
        viewerMedia.clearDrawing();
        pendingDisplay = undefined;
        clearScreenMode();
        clearTimeout(pendingQuality?.timer);
        pendingQuality = undefined;
        viewerNote('android-display-note');
        viewerNote('android-video-settings');
        $('android-network-overlay').hidden = true;
        break;
      case 'screen-mode': {
        const matched = pendingScreenMode?.mode === data.mode;
        if (matched) clearScreenMode();
        if (matched || !pendingScreenMode) viewerNote('android-display-note', data.ok ? '' : data.error || '无法应用显示模式。');
        if (matched && data.mode?.startsWith('privacy')) {
          toast(data.ok ? (data.mode === 'privacy' ? '隐私屏保已开启。' : '隐私屏保已关闭。') : data.error || '无法调整隐私屏保。');
        }
        break;
      }
      case 'virtual-desktop':
        if (data.ok === false) {
          const action = { new: '新建', switch: '切换', close: '关闭' }[data.action];
          toast(action ? `被控电脑未能${action}虚拟桌面。` : '被控电脑未能调整虚拟桌面。');
        }
        break;
      case 'connected': {
        context.rememberConnection(session);
        clearInterval(networkTimer);
        previousNetwork = null;
        connectedAt ??= Date.now();
        networkTimer = setInterval(refreshNetwork, 1000);
        void refreshNetwork();
        context.syncInputSettings();

        const display = preferences.devices?.[sessionDevice(session)]?.display;
        if (!session.superActive && !requestDisplay(session, display, true)) applyVideoSettings(session);
        runPending(session);
        break;
      }
      case 'files':
        fileEvent(data);
        return;
      case 'terminal':
        terminalEvent(data);
        return;
      case 'power':
        toast(data ? '电脑已接受电源请求。' : '电脑未执行电源操作。');
        break;
      case 'display': {
        if (!pendingDisplay) break;
        const { index, restore } = pendingDisplay;
        pendingDisplay = undefined;
        const switched = data.ok && data.index === index;
        viewerNote('android-display-note', switched ? '' : '电脑无法切换到所选显示器。');
        if (switched && !restore && sessionDevice(session)) {
          deviceSettings(sessionDevice(session)).display = index;
          savePreferences();
        }
        if (restore) applyVideoSettings(session);
        break;
      }
      case 'quality':
        if (!pendingQuality || data.resolution !== pendingQuality.resolution ||
            (data.framerate !== undefined && data.framerate !== pendingQuality.framerate) ||
            (data.bitrate !== undefined && data.bitrate !== pendingQuality.bitrate)) break;
        clearTimeout(pendingQuality.timer);
        pendingQuality = undefined;
        viewerNote('android-video-settings', data.ok ? (data.resolution > 0 && data.framerate > 0 && data.width && data.height ?
          `已应用 · ${data.width} × ${data.height}${data.fps > 0 ? ` · ${data.fps} fps` : ''}` : '已应用画质设置。') : '电脑未能应用所选画质。');
        break;
      case 'closed':
        clearInterval(networkTimer);
        connectedAt = undefined;
        pendingDisplay = undefined;
        clearScreenMode();
        clearTimeout(pendingQuality?.timer);
        pendingQuality = undefined;
        $('remote-video').muted = true;
        $('android-network-overlay').hidden = true;
        viewerMedia.endSession();
        requested = null;
        transfer.busy = {};
        close($('android-file-browser'));
        terminalId = undefined;
        startTerminalOnReady = false;
        if ($('android-terminal-panel').open) terminalMessage = '终端连接已断开。';
        deviceChanged(context.selectedDevice());
        break;
    }
    renderFiles();
    renderTerminal();
    syncDrawer();
  }

  function setup(args) {
    context = args;
    terminalView = FlashAndroidTerminal.setup($('android-terminal-output'), {
      send: data => { if (terminalId) terminalChannel()?.input(terminalId, data); },
    });
    const video = $('remote-video');
    const stage = $('stage');
    viewerMedia = FlashAndroidViewerMedia.setup({ stage, video, frame: $('remote-canvas'), inputPoint: args.inputPoint,
      imageBounds: args.imageBounds, toast, getSession,
      onAnnotating(active) {
        if (active) {
          context.releaseInputs();
          stage.blur();
          context.showDrawer(false);
        }
        context.syncInputSettings();
      },
    });
    for (const event of ['playing', 'timeupdate']) video.addEventListener(event, () => rememberPreview(video));
    try {
      const saved = JSON.parse(localStorage.getItem(settingsKey));
      if (saved && typeof saved === 'object') preferences = saved;
    } catch { /* Use defaults. */ }
    for (const control of document.querySelectorAll('[data-close-tool]')) {
      control.addEventListener('click', () => close(control.closest('dialog')));
    }
    $('android-open-device-info').addEventListener('click', () => {
      if (!context.selectedDevice()) return;
      deviceDetails();
      show($('android-device-info'));
    });
    $('android-more-entry').addEventListener('click', () => { renderMore(); show($('android-more-tools')); });
    $('android-edit-tool-order').addEventListener('click', event => {
      editOrder = !editOrder;
      event.currentTarget.textContent = editOrder ? '完成' : '调整顺序';
      event.currentTarget.setAttribute('aria-pressed', String(editOrder));
      renderMore();
    });
    for (const [id, kind] of [['android-files-entry', 'files'], ['android-terminal-entry', 'terminal']]) {
      $(id).addEventListener('click', () => openTool(kind));
    }
    $('android-quick-add').addEventListener('click', () => {
      $('android-quick-search').value = '';
      renderCatalog();
      show($('android-quick-picker'));
    });
    $('android-quick-search').addEventListener('input', renderCatalog);
    $('android-device-command-form').addEventListener('submit', async event => {
      event.preventDefault();
      const confirm = $('android-device-command-confirm');
      if (!command || confirm.disabled) return;
      const entry = command;
      const address = $('android-wake-mac');
      const raw = address.value.trim();
      if (!/^(?:[a-f0-9]{12}|[a-f0-9]{2}(?::[a-f0-9]{2}){5}|[a-f0-9]{2}(?:-[a-f0-9]{2}){5})$/i.test(raw)) {
        toast('请输入有效的有线网卡 MAC 地址。');
        return;
      }
      const device = context.accounts.getDevice(entry.id);
      if (!device || device.online) { toast(device ? '设备已在线。' : '此设备已不在账号列表中。'); return; }
      confirm.disabled = address.readOnly = true;
      try {
        await window.flashNative.wakeDevice(raw.replace(/[:-]/g, ''));
        deviceSettings(entry.id).mac = raw;
        savePreferences();
        close($('android-device-command'));
        toast('已发送唤醒请求，电脑启动后可以刷新列表。');
      } catch (error) { toast(error.message); }
      finally { confirm.disabled = address.readOnly = false; }
    });
    for (const [action, picker] of [['android-send-media', 'android-media-picker'], ['android-send-file', 'android-file-picker']]) {
      const input = $(picker);
      let pickedFor;
      $(action).addEventListener('click', () => {
        pickedFor = fileChannel();
        if (pickedFor?.available) input.click();
      });
      input.addEventListener('cancel', () => { pickedFor = undefined; });
      input.addEventListener('change', async () => {
        const file = input.files[0];
        input.value = '';
        const files = pickedFor;
        pickedFor = undefined;
        if (!file) return;
        if (!files?.available || fileChannel() !== files) { toast('文件连接已变化，请重新选择文件。'); return; }
        try { await files.offer(file); } catch (error) { toast(error.message); }
      });
    }
    $('android-download-file').addEventListener('click', () => {
      if (getSession()?.peerSupportsFileBrowser) browseFolder([]);
      else {
        try { fileChannel()?.request(); }
        catch (error) { toast(error.message); }
      }
    });
    const terminalPanel = $('android-terminal-panel');
    function closeTerminalPanel() {
      const terminal = terminalChannel();
      const id = terminalId;
      const request = requested?.kind === 'terminal' ? requested : undefined;
      close(terminalPanel);
      void window.flashNative.setTerminalMode?.(false)?.catch(() => {});
      resetTerminal();
      if (request) requested = null;
      if (request?.abort) {
        request.abort.abort();
        if ($('remote').hidden && !$('android-file-panel').open) {
          matchingSession(request.id)?.close('你已退出终端。');
          return;
        }
      }
      if (id && terminal?.available) void terminal.terminate(id).catch(() => {});
    }
    $('android-terminal-close').addEventListener('click', closeTerminalPanel);
    terminalPanel.addEventListener('cancel', event => {
      event.preventDefault();
      closeTerminalPanel();
    });
    buildDrawer(args.drawer);
    renderFiles();
    renderTerminal();
    deviceChanged(args.selectedDevice());
  }

  const prefersToolView = session => requested?.id === sessionDevice(session) &&
    ['files', 'terminal', 'power'].includes(requested?.kind);
  globalThis.FlashAndroidTools = Object.freeze({ setup, sessionEvent, deviceChanged, forgetDevice, thumbnail, prefersToolView,
    syncDrawer, refreshDrawing: () => viewerMedia?.refreshDrawing() });
})();
