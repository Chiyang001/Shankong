import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';
import { AccountError, createAccounts } from './accounts.mjs';

const MAX_PAYLOAD = 96 * 1024;
const MINUTE = 60_000;
const MAX_RATE_ENTRIES = 16_384;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const ID = /^[0-9A-F]{12}$/;

function isBase64url(text, min, max = min) {
  return typeof text === 'string' && text.length >= min && text.length <= max && BASE64URL.test(text);
}

function fields(message, keys) {
  return Object.keys(message).length === keys.length && keys.every(key => Object.hasOwn(message, key));
}

function permit(rates, key, limit, now, amount = 1) {
  let counter = rates.get(key);
  if (!counter || counter.expires <= now) {
    if (!counter && rates.size >= MAX_RATE_ENTRIES) return false;
    counter = { used: 0, expires: now + MINUTE };
    rates.set(key, counter);
  }
  if (counter.used + amount > limit) return false;
  counter.used += amount;
  return true;
}

function clientAddress(request, config) {
  const address = request.socket.remoteAddress;
  if (!config.trustLoopbackProxy || !['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(address)) {
    return config.requireProxyTls ? null : address;
  }
  if (config.requireProxyTls && request.headers['x-forwarded-proto'] !== 'https') return null;
  const forwarded = request.headers['x-forwarded-for'];
  return typeof forwarded === 'string' && isIP(forwarded) ? forwarded : address;
}

function refuseUpgrade(socket, status) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function transmit(socket, message) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  if (socket.bufferedAmount > 4 * MAX_PAYLOAD) {
    socket.terminate();
    return false;
  }
  socket.send(JSON.stringify(message));
  return true;
}

function fail(socket, code, message) {
  transmit(socket, { type: 'error', code, message });
  socket.close(1008);
}

export function createSignaling(config, sendCode) {
  const accounts = createAccounts(config, sendCode);
  const iceServers = config.stunUrls.length ? [{ urls: config.stunUrls }] : [];
  const invitations = new Map();
  const connections = new Map();
  const online = new Map();
  const deviceRequests = new Map();
  const ipCounts = new Map();
  const upgradeRates = new Map();
  const pairRates = new Map();
  const ws = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
  const http = createServer({ maxHeaderSize: 8192, headersTimeout: 10000, requestTimeout: 10000 }, (request, response) => {
    if (request.url === '/healthz' && (request.method === 'GET' || request.method === 'HEAD')) {
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    response.writeHead(404).end();
  });
  http.maxConnections = config.maxConnections + 64;
  http.maxRequestsPerSocket = 100;
  http.on('upgrade', (request, socket, head) => {
    if (request.method !== 'GET' || request.url !== '/ws') {
      refuseUpgrade(socket, '404 Not Found');
      return;
    }
    const ip = clientAddress(request, config);
    if (!ip) {
      refuseUpgrade(socket, '403 Forbidden');
      return;
    }
    if (connections.size >= config.maxConnections || (ipCounts.get(ip) ?? 0) >= config.maxConnectionsPerIp ||
        !permit(upgradeRates, ip, config.attemptsPerIp * 2, Date.now())) {
      refuseUpgrade(socket, '429 Too Many Requests');
      return;
    }
    ws.handleUpgrade(request, socket, head, client => ws.emit('connection', client, ip));
  });

  function paired(socket, room, type) {
    const reply = { type, iceServers };
    if (socket.protocol === 'flash-resume-v1') {
      const role = socket === room.host ? 'host' : 'controller';
      room.links ??= {};
      const ticket = randomBytes(32).toString('base64url');
      room.links[role] = { ticket, auth: connections.get(socket).auth, history: [], sequence: 0 };
      reply.ticket = ticket;
    }
    transmit(socket, reply);
  }

  function resume(socket, state, message) {
    const room = invitations.get(message.id);
    const role = message.role;
    const link = ['host', 'controller'].includes(role) && room?.links?.[role];
    if (!link || room.expires <= Date.now() || !isBase64url(message.ticket, 43) ||
        !timingSafeEqual(Buffer.from(message.ticket), Buffer.from(link.ticket))) {
      throw new AccountError('RESUME_DENIED', '原会话已结束。');
    }
    if (link.auth) {
      const auth = accounts.authenticate(message.token);
      if (link.auth.hash !== auth.hash) throw new AccountError('AUTH_REQUIRED', '登录已失效。');
      state.auth = auth;
    }
    const other = room.links[role === 'host' ? 'controller' : 'host'];
    const seen = message.received;
    if (!other || !Number.isSafeInteger(seen) || seen < 0 || seen > other.sequence ||
        (seen < other.sequence && seen + 1 < (other.history[0]?.seq ?? Infinity))) {
      throw new AccountError('RESUME_DENIED', '原会话的信令无法恢复。');
    }
    const previous = room[role];
    if (connections.get(previous)?.invitation === room) {
      connections.get(previous).invitation = null;
      previous.terminate();
    }
    clearTimeout(link.timer);
    room[role] = socket;
    state.invitation = room;
    state.sequence = link.sequence;
    transmit(socket, { type: 'resumed', received: state.sequence });
    for (const packet of other.history) if (packet.seq > seen) transmit(socket, packet);
  }

  function endInvitation(invitation, departing, reason) {
    if (invitations.get(invitation.id) !== invitation) return;
    invitations.delete(invitation.id);
    for (const link of Object.values(invitation.links ?? {})) clearTimeout(link.timer);
    if (invitation.presence?.busy === invitation) invitation.presence.busy = null;
    for (const socket of [invitation.host, invitation.controller]) {
      if (!socket || socket === departing) continue;
      if (reason) {
        fail(socket, reason.code, reason.message);
      } else {
        transmit(socket, { type: 'left' });
        socket.close(1000);
      }
    }
  }

  function pair(socket, state, message) {
    if (!fields(message, ['type', 'id', 'proof']) ||
        typeof message.id !== 'string' || !ID.test(message.id) || !isBase64url(message.proof, 43)) {
      fail(socket, 'INVALID_PAIRING', '连接码格式不正确。');
      return;
    }
    const now = Date.now();
    if (!permit(pairRates, state.ip, config.attemptsPerIp, now)) {
      fail(socket, 'RATE_LIMIT', '连接请求过多，请稍后再试。');
      return;
    }

    const existing = invitations.get(message.id);
    const proof = Buffer.from(message.proof, 'ascii');
    if (message.type === 'create') {
      if (existing) {
        fail(socket, 'CODE_IN_USE', '连接码已占用，请重新生成。');
        return;
      }
      const expires = now + config.invitationMs;
      const invitation = { id: message.id, proof, host: socket, controller: null, expires };
      invitations.set(message.id, invitation);
      state.invitation = invitation;
      paired(socket, invitation, 'created');
      return;
    }
    if (!existing || existing.expires <= now || existing.controller ||
        existing.host.readyState !== WebSocket.OPEN || !timingSafeEqual(existing.proof, proof)) {
      fail(socket, 'JOIN_DENIED', '连接码无效、已过期或已有设备正在连接。');
      return;
    }
    existing.controller = socket;
    existing.expires = now + config.sessionMs;
    state.invitation = existing;
    paired(socket, existing, 'joined');
    transmit(existing.host, { type: 'peer' });
  }

  const deviceKey = (email, id) => `${email}/${id}`;

  async function accountAction(state, message) {
    if (message.action === 'login') return accounts.requestCode({ ...message, purpose: 'login' }, state.ip, true);
    if (message.action === 'send-code') return accounts.requestCode(message, state.ip);
    if (message.action === 'verify') return accounts.verify(message, state.ip);
    if (message.action === 'request-password-reset') return accounts.requestPasswordReset(message, state.ip);
    if (message.action === 'reset-password') {
      const email = await accounts.resetPassword(message, state.ip);
      const reason = { code: 'AUTH_REQUIRED', message: '密码已重置，请重新登录。' };
      for (const invitation of invitations.values()) {
        if (invitation.presence?.auth.email === email) endInvitation(invitation, null, reason);
      }
      for (const [socket, connection] of connections) {
        if (connection.auth?.email === email && socket.readyState === WebSocket.OPEN) fail(socket, reason.code, reason.message);
      }
      return {};
    }
    const { email, hash } = accounts.authenticate(message.token);
    switch (message.action) {
      case 'register-device':
        accounts.registerDevice(email, message);
        return message.platform === 'android' ? { androidHost: true } : {};
      case 'rename-device':
        if (!isBase64url(message.deviceId, 22)) throw new AccountError('INVALID_DEVICE', '设备信息无效。');
        return { name: accounts.renameDevice(email, message.deviceId, message.name) };
      case 'remove-device': {
        if (!isBase64url(message.deviceId, 22)) throw new AccountError('INVALID_DEVICE', '设备信息无效。');
        if (!accounts.removeDevice(email, message.deviceId)) {
          throw new AccountError('DEVICE_NOT_FOUND', '此设备已不在你的账号列表中。');
        }
        const key = deviceKey(email, message.deviceId);
        const presence = online.get(key);
        const reason = { code: 'DEVICE_REMOVED', message: '此设备已从账号移除。' };
        if (presence) {
          online.delete(key);
          if (presence.pending) finishRequest(presence.pending, reason.code, reason.message);
          fail(presence.socket, reason.code, reason.message);
        }
        for (const invitation of invitations.values()) {
          if (invitation.presence?.key === key) endInvitation(invitation, null, reason);
        }
        return {};
      }
      case 'devices':
        return { email, devices: accounts.devices(email, message.includeControllers === true).map(device => {
          const presence = online.get(deviceKey(email, device.id));
          return { ...device, online: !!presence, busy: !!(presence?.pending || presence?.busy) };
        }) };
      case 'logout':
        accounts.revoke(hash);
        for (const [socket, connection] of connections) {
          if (connection.auth?.hash === hash) fail(socket, 'AUTH_REQUIRED', '登录已退出。');
        }
        return {};
      default:
        throw new AccountError('INVALID_ACTION', '未知的账号操作。');
    }
  }

  async function replyToAccount(socket, state, message) {
    state.handlingAccount = true;
    try {
      const result = await accountAction(state, message);
      transmit(socket, { type: 'account-result', ...result });
      socket.close(1000);
    } catch (error) {
      if (error instanceof AccountError) fail(socket, error.code, error.message);
      else {
        console.error('账号操作失败。');
        fail(socket, 'ACCOUNT_UNAVAILABLE', '账号服务暂不可用。');
      }
    }
  }

  function listenDevice(socket, state, message) {
    const auth = accounts.authenticate(message.token);
    const device = isBase64url(message.deviceId, 22) ? accounts.device(auth.email, message.deviceId) : null;
    if (device?.platform !== 'windows' && !(device?.platform === 'android' && message.androidHost === true)) {
      if (isBase64url(message.deviceId, 22) && accounts.wasDeviceRemoved(auth.email, message.deviceId)) {
        throw new AccountError('DEVICE_REMOVED', '此设备已从账号移除。');
      }
      throw new AccountError('DEVICE_NOT_FOUND', '此设备尚未添加到你的账号。');
    }
    const key = deviceKey(auth.email, message.deviceId);
    const previous = online.get(key);
    if (previous) {
      online.delete(key);
      if (previous.pending) finishRequest(previous.pending, 'DEVICE_OFFLINE', '设备已重新连接，请重试。');
      fail(previous.socket, 'DEVICE_REPLACED', '此设备已在另一窗口上线。');
    }
    state.auth = auth;
    state.presence = { socket, key, auth, pending: null, busy: null };
    online.set(key, state.presence);
    accounts.seen(auth.email, message.deviceId);
    transmit(socket, { type: 'device-listening' });
  }

  function finishRequest(request, code, message) {
    clearTimeout(request.timer);
    deviceRequests.delete(request.id);
    if (request.presence.pending === request) request.presence.pending = null;
    request.controllerState.pending = null;
    if (code) fail(request.controller, code, message);
  }

  function connectDevice(socket, state, message) {
    const auth = accounts.authenticate(message.token);
    if (!isBase64url(message.deviceId, 22) || typeof message.id !== 'string' || !ID.test(message.id) ||
        !isBase64url(message.proof, 43) || !isBase64url(message.publicKey, 87) ||
        !isBase64url(message.iv, 16) || !isBase64url(message.data, 68)) {
      throw new AccountError('INVALID_PAIRING', '设备连接信息无效。');
    }
    const now = Date.now();
    if (!permit(pairRates, state.ip, config.attemptsPerIp, now)) {
      throw new AccountError('RATE_LIMIT', '连接请求过多，请稍后再试。');
    }
    const presence = online.get(deviceKey(auth.email, message.deviceId));
    if (!presence || presence.socket.readyState !== WebSocket.OPEN || presence.auth.expires <= now) {
      throw new AccountError('DEVICE_OFFLINE', '设备未在线，请在对方设备上打开闪控。');
    }
    if (presence.pending || presence.busy) throw new AccountError('DEVICE_BUSY', '设备正在处理另一个连接。');
    const id = randomBytes(24).toString('base64url');
    const request = {
      id, inviteId: message.id, proof: Buffer.from(message.proof, 'ascii'),
      controller: socket, controllerState: state, presence
    };
    deviceRequests.set(id, request);
    state.auth = auth;
    state.pending = presence.pending = request;
    request.timer = setTimeout(() => finishRequest(request, 'DEVICE_TIMEOUT', '设备未响应连接请求。'), 8000);
    const delivered = transmit(presence.socket, {
      type: 'device-request', requestId: id, inviteId: message.id,
      publicKey: message.publicKey, iv: message.iv, data: message.data
    });
    if (!delivered) finishRequest(request, 'DEVICE_OFFLINE', '设备已离线，请重试。');
  }

  function acceptDevice(socket, state, message) {
    const auth = accounts.authenticate(message.token);
    const request = deviceRequests.get(message.requestId);
    if (!request || auth.email !== request.presence.auth.email ||
        request.presence.auth.hash !== auth.hash || request.controller.readyState !== WebSocket.OPEN ||
        !isBase64url(message.proof, 43) || !timingSafeEqual(request.proof, Buffer.from(message.proof, 'ascii'))) {
      throw new AccountError('JOIN_DENIED', '设备连接请求无效或已失效。');
    }
    if (invitations.has(request.inviteId)) {
      finishRequest(request, 'CODE_IN_USE', '设备连接码已占用，请重试。');
      throw new AccountError('CODE_IN_USE', '设备连接码已占用，请重试。');
    }
    finishRequest(request);
    const invitation = {
      id: request.inviteId, host: socket, controller: request.controller,
      expires: Date.now() + config.sessionMs, presence: request.presence
    };
    invitations.set(invitation.id, invitation);
    state.auth = auth;
    state.invitation = request.controllerState.invitation = request.presence.busy = invitation;
    paired(socket, invitation, 'created');
    paired(request.controller, invitation, 'joined');
    transmit(socket, { type: 'peer' });
  }

  function forward(socket, state, message, size) {
    const invitation = state.invitation;
    if (invitations.get(invitation.id) !== invitation || invitation.expires <= Date.now() || !invitation.controller) {
      fail(socket, 'NO_PEER', '当前没有可用的对端连接。');
      return;
    }
    if (message.type !== 'signal' || !fields(message, ['type', 'seq', 'iv', 'data']) ||
        !Number.isSafeInteger(message.seq) || message.seq <= state.sequence ||
        !isBase64url(message.iv, 16) || !isBase64url(message.data, 22, 92 * 1024)) {
      fail(socket, 'INVALID_SIGNAL', '信令格式不正确。');
      return;
    }
    const now = Date.now();
    if (state.signalBudgetReset <= now) {
      state.signalBudgetReset = now + MINUTE;
      state.signalBudget = 256;
      state.signalBytes = 1024 * 1024;
    }
    state.signalBudget -= 1;
    state.signalBytes -= size;
    if (state.signalBudget < 0 || state.signalBytes < 0) {
      fail(socket, 'RATE_LIMIT', '信令请求过多，请重新连接。');
      return;
    }
    state.sequence = message.seq;
    const link = invitation.links?.[socket === invitation.host ? 'host' : 'controller'];
    if (link) {
      link.sequence = message.seq;
      link.history.push(message);
      if (link.history.length > 16) link.history.shift();
    }
    const peer = socket === invitation.host ? invitation.controller : invitation.host;
    transmit(peer, message);
  }

  ws.on('connection', (socket, ip) => {
    const state = {
      ip,
      invitation: null,
      sequence: 0,
      awaitingPong: false,
      signalBudgetReset: 0,
      signalBudget: 0,
      signalBytes: 0
    };
    connections.set(socket, state);
    ipCounts.set(ip, (ipCounts.get(ip) ?? 0) + 1);
    const actionDeadline = setTimeout(() => {
      if (!state.invitation && !state.presence && !state.pending && !state.handlingAccount) {
        fail(socket, 'PAIRING_TIMEOUT', '等待连接请求超时。');
      }
    }, config.waitForActionMs);
    socket.on('error', () => socket.terminate());
    socket.on('pong', () => { state.awaitingPong = false; });
    socket.once('close', code => {
      clearTimeout(actionDeadline);
      connections.delete(socket);
      const remaining = ipCounts.get(ip) - 1;
      if (remaining) ipCounts.set(ip, remaining);
      else ipCounts.delete(ip);
      if (state.pending) finishRequest(state.pending);
      if (state.presence && online.get(state.presence.key) === state.presence) {
        online.delete(state.presence.key);
        if (state.presence.pending) finishRequest(state.presence.pending, 'DEVICE_OFFLINE', '设备已离线，请重试。');
      }
      const room = state.invitation;
      if (room && invitations.get(room.id) === room) {
        const link = room.links?.[socket === room.host ? 'host' : 'controller'];
        if ((code === 1006 || code === 4001) && link && room.links.host && room.links.controller) {
          link.timer = setTimeout(() => endInvitation(room, socket), 30000);
          link.timer.unref();
        } else endInvitation(room, socket);
      }
    });
    socket.on('message', (data, binary) => {
      if (socket.readyState !== WebSocket.OPEN || state.handlingAccount) return;
      let message;
      if (!binary) {
        try {
          message = JSON.parse(data.toString('utf8'));
        } catch {
          // Malformed JSON is handled below without logging raw input.
        }
      }
      if (!message || typeof message !== 'object' || Array.isArray(message)) {
        fail(socket, 'INVALID_MESSAGE', '信令必须是有效的 JSON 文本。');
        return;
      }
      try {
        if (state.auth && state.auth.expires <= Date.now()) throw new AccountError('AUTH_REQUIRED', '登录已失效，请重新登录。');
        if (state.invitation) return forward(socket, state, message, data.length);
        if (state.presence && message.type === 'decline-device') {
          const request = state.presence.pending;
          if (request?.id === message.requestId) finishRequest(request, 'DEVICE_BUSY', '设备当前无法接受连接请求。');
          return;
        }
        if (state.presence || state.pending) throw new AccountError('INVALID_ACTION', '此连接正在等待设备响应。');
        switch (message.type) {
          case 'account': return void replyToAccount(socket, state, message);
          case 'resume-session': return resume(socket, state, message);
          case 'listen-device': return listenDevice(socket, state, message);
          case 'connect-device': return connectDevice(socket, state, message);
          case 'accept-device': return acceptDevice(socket, state, message);
          case 'create':
          case 'join': return pair(socket, state, message);
          default: fail(socket, 'NOT_PAIRED', '请先创建或加入连接。');
        }
      } catch (error) {
        if (error instanceof AccountError) fail(socket, error.code, error.message);
        else {
          console.error('设备连接操作失败。');
          fail(socket, 'ACCOUNT_UNAVAILABLE', '设备连接服务暂不可用。');
        }
      }
    });
  });

  const housekeeping = setInterval(() => {
    const now = Date.now();
    accounts.sweep(now);
    for (const invitation of invitations.values()) {
      if (invitation.expires > now) continue;
      const reason = invitation.controller
        ? { code: 'SESSION_EXPIRED', message: '会话已到达最长连接时间。' }
        : { code: 'INVITATION_EXPIRED', message: '连接码已过期，请重新生成。' };
      endInvitation(invitation, null, reason);
    }
    for (const [socket, state] of connections) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (state.auth && state.auth.expires <= now) {
        fail(socket, 'AUTH_REQUIRED', '登录已失效，请重新登录。');
        continue;
      }
      if (state.awaitingPong) {
        socket.terminate();
      } else {
        state.awaitingPong = true;
        socket.ping();
      }
    }
    for (const rates of [upgradeRates, pairRates]) {
      for (const [ip, counter] of rates) {
        if (counter.expires <= now) rates.delete(ip);
      }
    }
  }, config.heartbeatMs);
  housekeeping.unref();

  function shutdown() {
    clearInterval(housekeeping);
    for (const socket of connections.keys()) socket.terminate();
    ws.close();
    http.close();
    accounts.close();
  }

  return { http, shutdown };
}
