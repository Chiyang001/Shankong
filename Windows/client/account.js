(() => {
  const $ = id => document.getElementById(id);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const keyAlgorithm = { name: 'ECDH', namedCurve: 'P-256' };
  const cipherAlgorithm = 'AES-GCM';
  const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const decode = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
  const proxyHint = '若有启动网络代理或VPN，请关闭后重试。';
  const connectionFailed = '无法连接账号服务。' + proxyHint;
  const connectionTimeout = '连接账号服务超时，请重试。' + proxyHint;
  const responseTimeout = '账号服务响应超时，请重试。' + proxyHint;
  const isAccountTransportError = message => [connectionFailed, connectionTimeout, responseTimeout].includes(message);

  async function accountCall(url, action, fields) {
    try { return await accountAttempt(url, action, fields); }
    catch (error) {
      if (!error.beforeOpen) throw error;
      await new Promise(resolve => setTimeout(resolve, 350));
      return accountAttempt(url, action, fields);
    }
  }

  function accountAttempt(url, action, fields) {
    return new Promise((resolve, reject) => {
      let socket;
      try { socket = new WebSocket(url); }
      catch { reject(new Error(connectionFailed)); return; }
      let opened = false;
      let settled = false;
      let timeout = setTimeout(() => finish(new Error(connectionTimeout)), 10000);
      function finish(error, result) {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (socket.readyState < WebSocket.CLOSING) socket.close();
        if (error) reject(Object.assign(error, { beforeOpen: !opened }));
        else resolve(result);
      }
      socket.addEventListener('open', () => {
        if (settled) return;
        opened = true;
        clearTimeout(timeout);
        timeout = setTimeout(() => finish(new Error(responseTimeout)), 25000);
        try { socket.send(JSON.stringify({ type: 'account', action, ...fields })); }
        catch { finish(new Error(connectionFailed)); }
      }, { once: true });
      const disconnect = () => finish(new Error(connectionFailed));
      socket.addEventListener('error', disconnect);
      socket.addEventListener('close', disconnect);
      socket.addEventListener('message', ({ data }) => {
        try {
          const reply = JSON.parse(data);
          if (reply.type === 'account-result') finish(null, reply);
          else if (reply.type === 'error') {
            const message = reply.code === 'MAIL_UNAVAILABLE' ? reply.message + proxyHint : reply.message;
            finish(Object.assign(new Error(message), { code: reply.code }));
          }
          else finish(new Error('账号服务返回了无效消息。'));
        } catch {
          finish(new Error('账号服务返回了无效消息。'));
        }
      });
    });
  }

  async function newDevice() {
    const { publicKey, privateKey } = await crypto.subtle.generateKey(keyAlgorithm, true, ['deriveKey']);
    return {
      id: encode(crypto.getRandomValues(new Uint8Array(16))),
      publicKey: encode(await crypto.subtle.exportKey('raw', publicKey)),
      privateKey: await crypto.subtle.exportKey('jwk', privateKey)
    };
  }

  async function deviceCipher(publicKey, privateKey, usage) {
    const peer = await crypto.subtle.importKey('raw', decode(publicKey), keyAlgorithm, false, []);
    return crypto.subtle.deriveKey({ name: 'ECDH', public: peer }, privateKey,
      { name: cipherAlgorithm, length: 256 }, false, [usage]);
  }

  async function sealInvite(device, invite) {
    const { publicKey, privateKey } = await crypto.subtle.generateKey(keyAlgorithm, true, ['deriveKey']);
    const key = await deviceCipher(device.publicKey, privateKey, 'encrypt');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: cipherAlgorithm, iv, additionalData: encoder.encode(invite.id) }, key, encoder.encode(invite.code));
    return { publicKey: encode(await crypto.subtle.exportKey('raw', publicKey)), iv: encode(iv), data: encode(data) };
  }

  async function openInvite(device, request) {
    const privateKey = await crypto.subtle.importKey('jwk', device.privateKey, keyAlgorithm, false, ['deriveKey']);
    const key = await deviceCipher(request.publicKey, privateKey, 'decrypt');
    const parameters = { name: cipherAlgorithm, iv: decode(request.iv), additionalData: encoder.encode(request.inviteId) };
    const code = decoder.decode(await crypto.subtle.decrypt(parameters, key, decode(request.data)));
    const invite = FlashCrypto.parseInvite(code);
    if (invite.id !== request.inviteId) throw new Error('设备邀请信息不匹配。');
    return invite;
  }

  function load(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
  }

  function deviceKind(device) {
    if (device?.platform !== 'android') return 'computer';
    const { formFactor, model } = device.details ?? {};
    if (formFactor === 'tablet' || formFactor === 'phone') return formFactor;
    // Older registrations only include the hardware model. Ignore user-assigned names.
    return /(?:\b(?:TB-|SM-[TX])\w*\d|\bTab(?:let)?\b|\b(?:Mate|Media|Idea|Mi|Redmi|XiaoMi|OnePlus)?Pad\b|平板)/i.test(model ?? '')
      ? 'tablet' : 'phone';
  }

  function deviceLabel(device) {
    return { computer: '电脑', phone: '手机', tablet: '平板' }[deviceKind(device)];
  }

  function createAccountPanel({ native, getServer, requireServer, begin, isBusy, showDevices, allowsIncoming = () => true }) {
    const panel = $('account-panel');
    const dialog = $('account-dialog');
    const form = $('account-form');
    const list = $('account-devices');
    const email = $('account-email');
    const password = $('account-password');
    const confirmation = $('account-password-confirm');
    const forgot = $('account-forgot');
    const formStatus = $('account-form-status');
    const code = $('account-code');
    let endpoint;
    let login;
    let identity;
    let listening;
    let androidHostSupported = false;
    let offlineListener;
    let retry;
    let listenFailures = 0;
    let devices = [];
    let localDeviceRemoved = false;
    let action = 'login';
    let challenge;
    let resendAt = 0;
    let formBusy = false;
    let connecting = false;
    let pendingRefresh;
    let status = '';
    let formVersion = 0;

    const loginKey = () => `flash.account/${endpoint}`;
    const identityKey = () => `flash.device/${endpoint}/${login.email}`;
    let pendingIdentity;
    async function resolveIdentity(current, replaceId = null) {
      const key = identityKey();
      const scope = new URL(endpoint).href + '/' + current.email.trim().toLowerCase();
      let device = !replaceId && (identity || load(key));
      if (!device && !replaceId) device = await native.deviceIdentity(scope, null, null);
      if (current !== login) return null;
      const candidate = device || await newDevice();
      if (current !== login) return null;
      const stored = await native.deviceIdentity(scope, candidate, replaceId);
      if (current !== login) return null;
      try { localStorage.setItem(key, JSON.stringify(stored)); } catch { /* Native storage owns the identity. */ }
      return stored;
    }

    function ownIdentity(current) {
      if (pendingIdentity?.login === current) return pendingIdentity.promise;
      const pending = { login: current };
      pending.promise = resolveIdentity(current).finally(() => {
        if (pendingIdentity === pending) pendingIdentity = null;
      });
      pendingIdentity = pending;
      return pending.promise;
    }

    const call = (operation, fields = {}) => accountCall(endpoint, operation, { token: login?.token, ...fields });

    function showFormError(message = '') {
      $('account-form-error').textContent = message;
      $('account-form-error').hidden = !message;
    }

    function updateForm() {
      const registering = action === 'register';
      const resetting = action === 'reset';
      const choosingPassword = resetting && !!challenge;
      $('account-dialog-title').textContent = resetting ? '重置密码' : registering ? '注册闪控账号' : '登录闪控';
      $('account-password-label').textContent = resetting ? '新密码' : '密码';
      $('account-password-field').hidden = resetting && !challenge;
      $('account-password-confirm-field').hidden = !choosingPassword;
      password.autocomplete = action === 'login' ? 'current-password' : 'new-password';
      password.disabled = resetting && !challenge;
      password.required = !password.disabled;
      password.readOnly = formBusy || registering && !!challenge;
      confirmation.required = choosingPassword;
      confirmation.disabled = !choosingPassword;
      confirmation.readOnly = formBusy;
      email.readOnly = !!challenge || formBusy;
      $('account-mode').textContent = resetting ? '返回登录' : registering ? '已有账号，去登录' : '注册账号';
      $('account-submit').textContent = action === 'login' ? '登录' : !challenge ? '发送验证码' : resetting ? '重置密码' : '确认注册';
      $('account-code-fields').hidden = !challenge;
      code.required = !!challenge;
      code.disabled = !challenge || formBusy;
      $('account-code-hint').textContent = !challenge ? '' : resetting
        ? '如果此邮箱已注册，你将收到验证码，10 分钟内有效。请同时检查垃圾邮件。'
        : `验证码已发送到 ${email.value.trim()}，10 分钟内有效。`;
      const wait = Math.max(0, Math.ceil((resendAt - Date.now()) / 1000));
      $('account-resend').textContent = wait ? `${wait} 秒后重发` : '重新发送';
      $('account-resend').disabled = formBusy || wait > 0;
      $('account-mode').disabled = $('account-submit').disabled = formBusy;
      forgot.hidden = action !== 'login';
      forgot.disabled = formBusy;
    }

    function render() {
      $('account-summary').textContent = login?.email ?? '登录后查看和连接你的设备。';
      $('account-open').hidden = !!login;
      $('account-open').disabled = isBusy();
      $('account-logout').hidden = !login;
      $('account-logout').disabled = isBusy();
      const details = status || (!showDevices && login && !devices.length ? '登录其他设备后，它们会出现在这里。' : '');
      $('account-status').textContent = details;
      $('account-status').hidden = !details;
      list.hidden = Boolean(showDevices) || !login || !devices.length;
      if (showDevices) {
        showDevices({ devices, accountEmail: login?.email, endpoint, ownId: identity?.id, localDeviceRemoved, busy: connecting,
          serviceUnavailable: isAccountTransportError(status),
          connect: requestDevice, refresh, rename: renameDevice, remove: removeDevice, restoreLocal });
        return;
      }
      list.replaceChildren();
      for (const device of devices) {
        const row = document.createElement('li');
        const label = document.createElement('div');
        const name = document.createElement('strong');
        const availability = document.createElement('span');
        const button = document.createElement('button');
        const own = device.id === identity?.id;
        const system = device.platform === 'android' ? 'Android ' + deviceLabel(device) : 'Windows';
        const presence = device.busy ? '连接中' : (device.online ? '在线' : '离线');
        row.dataset.deviceId = device.id;
        row.dataset.platform = device.platform;
        row.dataset.online = String(device.online);
        name.textContent = device.name;
        availability.textContent = `${system} · ${own ? '本机 · ' : ''}${presence}`;
        button.type = 'button';
        button.className = 'button secondary compact';
        button.textContent = '连接';
        button.hidden = own;
        button.disabled = !device.online || device.busy || isBusy() || connecting;
        button.addEventListener('click', () => requestDevice(device));
        label.append(name, availability);
        row.append(label, button);
        list.append(row);
      }
    }

    function stopListening() {
      offlineListener = null;
      clearTimeout(retry);
      const socket = listening;
      listening = null;
      socket?.close();
    }

    function clearLogin() {
      stopListening();
      androidHostSupported = false;
      localDeviceRemoved = false;
      try { localStorage.removeItem(loginKey()); } catch { /* Clear the in-memory session as well. */ }
      login = identity = null;
      devices = [];
      pendingRefresh = null;
    }

    function accountError(error) {
      if (error.code === 'AUTH_REQUIRED') clearLogin();
      status = error.message;
      render();
    }

    async function loadDevices(request) {
      const listenerAtStart = listening;
      try {
        const includeControllers = ['android', 'windows'].includes(native.platform);
        let result;
        try {
          result = await call('devices', { includeControllers });
        } catch (error) {
          if (!isAccountTransportError(error.message) || pendingRefresh !== request) throw error;
          await new Promise(resolve => setTimeout(resolve, 500));
          if (pendingRefresh !== request) return false;
          result = await call('devices', { includeControllers });
        }
        if (pendingRefresh !== request) return false;
        const previousDevices = devices;
        devices = result.devices.filter(device => device.platform === 'windows' || includeControllers && device.platform === 'android');
        if (native.platform === 'windows' && devices.some(device => !device.online &&
            previousDevices.some(previous => previous.id === device.id && previous.online))) {
          setTimeout(() => { if (login && !document.hidden) void refresh(); }, 2000);
        }
        // A tunnel can lose a presence socket without delivering its close event.
        // Require two server observations of the same open listener before replacing it.
        const own = devices.find(device => device.id === identity?.id);
        if (own?.platform === 'android' && native.formFactor) own.details = { ...own.details, formFactor: native.formFactor };
        if (own && !own.online && !localDeviceRemoved && canListen() &&
            listenerAtStart === listening && listening?.readyState === WebSocket.OPEN) {
          if (offlineListener === listening) {
            stopListening();
            listen();
          } else offlineListener = listening;
        } else offlineListener = null;
        if (includeControllers && !localDeviceRemoved && (!identity || !own)) void publishDevice();
        if (isAccountTransportError(status)) status = '';
        render();
        return true;
      } catch (error) {
        if (pendingRefresh === request) accountError(error);
        return false;
      } finally {
        if (pendingRefresh === request) pendingRefresh = null;
      }
    }

    function refresh() {
      if (!login) return Promise.resolve(false);
      if (pendingRefresh) return pendingRefresh.promise;
      const request = {};
      pendingRefresh = request;
      request.promise = loadDevices(request);
      return request.promise;
    }

    async function manageDevice(operation, deviceId, fields, updateDevices) {
      const current = login;
      if (!current) throw new Error('请先登录闪控账号。');
      try {
        const result = await call(operation, { deviceId, ...fields });
        if (current !== login) throw new Error('账号已切换，请重新打开设备。');
        pendingRefresh = null;
        devices = updateDevices(result);
        render();
      } catch (error) {
        if (current === login && error.code === 'AUTH_REQUIRED') accountError(error);
        if (current === login && error.code === 'DEVICE_NOT_FOUND') refresh();
        throw error;
      }
    }

    function renameDevice(deviceId, name) {
      return manageDevice('rename-device', deviceId, { name }, result =>
        devices.map(device => device.id === deviceId ? { ...device, name: result.name } : device));
    }

    function removeDevice(deviceId) {
      return manageDevice('remove-device', deviceId, {}, () => {
        if (identity?.id === deviceId) markLocalRemoved();
        return devices.filter(device => device.id !== deviceId);
      });
    }

    function markLocalRemoved() {
      stopListening();
      localDeviceRemoved = true;
      devices = devices.filter(device => device.id !== identity?.id);
      status = '本机已从账号的设备列表移除。';
    }

    function restoreLocal() {
      return publishDevice(true);
    }

    function connectDevice(deviceId, watch, signal) {
      const device = devices.find(entry => entry.id === deviceId);
      if (device && device.id !== identity?.id && device.online && !device.busy) return requestDevice(device, watch, undefined, signal);
    }

    async function requestDevice(device, watch = false, quickLaunch, signal, tool) {
      const supported = device.platform === 'windows' ||
        (device.platform === 'android' && ['android', 'windows'].includes(native.platform));
      if (!login || !supported || device.id === identity?.id || !device.online || device.busy ||
          isBusy() || connecting || signal?.aborted) return;
      const current = login;
      connecting = true;
      status = '';
      render();
      try {
        const invite = FlashCrypto.newInvite();
        const sealed = await sealInvite(device, invite);
        if (current !== login || isBusy() || signal?.aborted) return;
        begin('controller', invite, {
          type: 'connect-device', token: login.token, deviceId: device.id, id: invite.id, ...sealed
        }, device.name, watch, quickLaunch, tool);
      } catch (error) {
        if (current === login && !signal?.aborted) accountError(error);
      } finally {
        connecting = false;
        render();
      }
    }

    function canListen() {
      return native.capabilities.host && allowsIncoming() && (native.platform === 'windows' ||
        (native.platform === 'android' && androidHostSupported && (!document.hidden || isBusy())));
    }

    function listen() {
      if (!login || !identity || listening || localDeviceRemoved || !canListen()) return;
      const socket = new WebSocket(endpoint);
      listening = socket;
      const deadline = setTimeout(() => {
        if (listening === socket && socket.readyState < WebSocket.CLOSING) socket.close();
      }, 14000);
      socket.addEventListener('open', () => {
        if (listening === socket) {
          const presence = { type: 'listen-device', token: login.token, deviceId: identity.id };
          if (native.platform === 'android') presence.androidHost = true;
          socket.send(JSON.stringify(presence));
        }
      });
      socket.addEventListener('message', async ({ data }) => {
        if (listening !== socket) return;
        let message;
        try { message = JSON.parse(data); } catch { return; }
        if (message.type === 'error') {
          if (message.code === 'DEVICE_REMOVED') { markLocalRemoved(); render(); return; }
          if (message.code === 'DEVICE_REPLACED') stopListening();
          if (message.code === 'DEVICE_NOT_FOUND') {
            stopListening();
            retry = setTimeout(publishDevice, 5000);
          }
          accountError(Object.assign(new Error(message.message), { code: message.code }));
          return;
        }
        if (message.type === 'device-listening') { clearTimeout(deadline); listenFailures = 0; status = ''; refresh(); return; }
        if (message.type !== 'device-request') return;
        try {
          if (isBusy()) throw new Error('设备正在连接。');
          const invite = await openInvite(identity, message);
          if (listening !== socket) return;
          if (!canListen() || isBusy() || !begin('host', invite, { type: 'accept-device', token: login.token, requestId: message.requestId })) {
            throw new Error('设备暂时无法连接。');
          }
        } catch {
          if (listening === socket && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'decline-device', requestId: message.requestId }));
          }
        }
      });
      socket.addEventListener('close', () => {
        clearTimeout(deadline);
        if (listening !== socket) return;
        listening = null;
        retry = setTimeout(listen, Math.min(15000, 300 * 2 ** Math.min(listenFailures++, 6)) + Math.random() * 250);
      });
    }

    let publication;
    function publishDevice(restore = false) {
      if (!login || localDeviceRemoved && !restore) return Promise.resolve(false);
      if (publication?.login === login) {
        const pending = publication;
        if (!restore || pending.restore) return pending.promise;
        return pending.promise.then(result => pending.login === login && localDeviceRemoved ? publishDevice(true) : result);
      }
      const entry = { login, restore };
      publication = entry;
      entry.promise = registerLocal(login, restore).finally(() => {
        if (publication === entry) publication = null;
      });
      return entry.promise;
    }

    async function registerLocal(current, restore, canReplace = restore) {
      const android = native.platform === 'android';
      if (!android && (native.platform !== 'windows' || !native.capabilities.host)) return false;
      try {
        const device = await ownIdentity(current);
        if (!device || current !== login || localDeviceRemoved && !restore) return false;
        identity = device;
        const information = await native.getDeviceDetails?.().catch(() => undefined);
        if (current !== login || identity !== device || localDeviceRemoved && !restore) return false;
        const controllerName = typeof information?.name === 'string'
          ? information.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 60) : '';
        const name = android ? (controllerName || `Android 设备 ${device.id.slice(0, 4)}`) : `Windows 电脑 ${device.id.slice(0, 4)}`;
        let phoneTag;
        if (android && information?.installationSource) {
          const source = information.installationSource;
          delete information.installationSource;
          phoneTag = encode(await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify([
            new URL(endpoint).href, current.email.trim().toLowerCase(), source
          ]))));
          if (current !== login || localDeviceRemoved && !restore) return false;
        }
        const registration = await call('register-device', { phoneTag,
          id: device.id, publicKey: device.publicKey, platform: native.platform, name, controllerOnly: android,
          details: information
        });
        if (current !== login || localDeviceRemoved && !restore) return false;
        localDeviceRemoved = false;
        status = '';
        androidHostSupported = android && registration.androidHost === true;
        listen();
        render();
        void refresh();
        return true;
      } catch (error) {
        if (current !== login) return false;
        if (error.code === 'DEVICE_REMOVED') {
          markLocalRemoved();
          render();
          if (canReplace && identity) {
            try {
              const next = await resolveIdentity(current, identity.id);
              if (current === login && next && next.id !== identity.id) {
                identity = next;
                return await registerLocal(current, true, false);
              }
            } catch (failure) { if (current === login) accountError(failure); }
          }
          return false;
        }
        accountError(error);
        if (!restore && !localDeviceRemoved && isAccountTransportError(error.message)) {
          retry = setTimeout(() => { if (current === login) void publishDevice(); }, 5000);
        }
        return false;
      }
    }

    function resetForm() {
      formVersion++;
      challenge = null;
      resendAt = 0;
      password.value = confirmation.value = code.value = '';
      formBusy = false;
      showFormError();
      formStatus.textContent = '';
      formStatus.hidden = true;
      updateForm();
    }

    async function submit(resend = false) {
      if (formBusy || (!resend && !form.reportValidity()) || (resend && Date.now() < resendAt)) return;
      if (!resend && action === 'reset' && challenge && password.value !== confirmation.value) {
        showFormError('两次输入的新密码不一致。');
        confirmation.focus();
        return;
      }
      const version = formVersion;
      formBusy = true;
      showFormError();
      formStatus.hidden = true;
      updateForm();
      try {
        if (action !== 'login' && (!challenge || resend)) {
          const result = action === 'reset'
            ? await call('request-password-reset', { email: email.value.trim() })
            : await call('send-code', { purpose: 'register', email: email.value.trim(), password: password.value });
          if (version !== formVersion) return;
          challenge = result.challengeId;
          code.value = '';
          resendAt = Date.now() + 60_000;
        } else if (action === 'reset') {
          await call('reset-password', { challengeId: challenge, code: code.value.trim(), password: password.value });
          if (version !== formVersion) return;
          action = 'login';
          resetForm();
          formStatus.hidden = false;
          formStatus.textContent = '密码已重置，请使用新密码登录。';
          password.focus();
        } else {
          const result = action === 'login'
            ? await call('login', { email: email.value.trim(), password: password.value })
            : await call('verify', { challengeId: challenge, code: code.value.trim() });
          if (version !== formVersion) return;
          login = { email: result.email, token: result.token, expires: result.expires };
          try { localStorage.setItem(loginKey(), JSON.stringify(login)); } catch { /* The session still applies to this run. */ }
          identity = load(identityKey());
          status = '';
          dialog.close();
          render();
          refresh();
          publishDevice();
        }
      } catch (error) {
        if (version === formVersion) showFormError(error.message);
      } finally {
        if (version === formVersion) {
          formBusy = false;
          updateForm();
          if (challenge && !login) code.focus();
        }
      }
    }

    function open(mode) {
      if (login || isBusy() || dialog.open || !requireServer()) return;
      action = mode === 'register' ? 'register' : 'login';
      resetForm();
      dialog.showModal();
      if (native.platform === 'windows') email.focus();
    }

    $('account-open').addEventListener('click', () => open('login'));
    $('account-close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', resetForm);
    $('account-mode').addEventListener('click', () => {
      action = action === 'login' ? 'register' : 'login';
      resetForm();
      email.focus();
    });
    forgot.addEventListener('click', () => {
      action = 'reset';
      resetForm();
      email.focus();
    });
    form.addEventListener('submit', event => { event.preventDefault(); submit(); });
    $('account-resend').addEventListener('click', () => submit(true));
    $('account-logout').addEventListener('click', () => {
      if (!login || isBusy()) return;
      call('logout').catch(() => {});
      clearLogin();
      status = '';
      render();
    });

    function updateServer() {
      stopListening();
      androidHostSupported = false;
      localDeviceRemoved = false;
      pendingRefresh = null;
      resetForm();
      endpoint = getServer();
      login = load(loginKey());
      if (login?.expires <= Date.now()) clearLogin();
      identity = login ? load(identityKey()) : null;
      devices = [];
      status = '';
      render();
      refresh();
      publishDevice();
    }

    const formTimer = setInterval(() => { if (dialog.open && challenge) updateForm(); }, 1000);
    const refreshTimer = setInterval(() => {
      if (!document.hidden || (native.platform === 'windows' && allowsIncoming())) refresh();
    }, 12000);
    function refreshOnReturn() {
      if (document.hidden) {
        if (native.platform === 'android' && !isBusy()) stopListening();
        return;
      }
      if (!login) return;
      listen();
      void refresh();
    }
    document.addEventListener('visibilitychange', refreshOnReturn);
    window.addEventListener('online', refreshOnReturn);
    window.addEventListener('pagehide', () => {
      clearInterval(formTimer);
      clearInterval(refreshTimer);
      stopListening();
    });
    panel.hidden = false;
    updateServer();
    return {
      open, updateServer, refresh, renameDevice, removeDevice, connectDevice, restoreLocal,
      update() {
        if (native.platform === 'android' && document.hidden && !isBusy()) stopListening();
        render();
      },
      setDeviceView(listener) {
        showDevices = listener;
        list.replaceChildren();
        render();
      },
      getDevice: id => devices.find(device => device.id === id),
      getDevices: () => devices,
      getOwnDeviceId: () => identity?.id,
      updateIncoming() {
        if (allowsIncoming()) void publishDevice();
        else { stopListening(); void refresh(); }
      },
    };
  }

  globalThis.FlashAccounts = Object.freeze({ createAccountPanel, deviceKind, deviceLabel });
})();
