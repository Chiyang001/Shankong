(() => {
  const MAX_TERMINALS = 1;
  const MAX_INPUT = 8192;
  const validId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
  const validName = name => typeof name === 'string' && name.trim().length > 0 && name.trim().length <= 40 &&
    !/[\u0000-\u001f\u007f]/.test(name);
  const validSession = session => session && validId(session.id) && validName(session.name) && Number.isFinite(session.createdAt);

  class RemoteTerminal {
    constructor(channel, { role, native, notify }) {
      Object.assign(this, { channel, role, native, notify });
      this.sessions = new Map();
      this.pending = new Map();
      channel.addEventListener('message', ({ data }) => this.receive(data));
      channel.addEventListener('close', () => this.close());
      if (role === 'host') this.unsubscribe = native.onTerminalEvent(event => this.nativeEvent(event));
    }

    get available() { return !this.closed && this.channel.readyState === 'open'; }

    send(message) {
      if (!this.available || this.channel.bufferedAmount > 128 * 1024) return false;
      try { this.channel.send(JSON.stringify(message)); return true; }
      catch { return false; }
    }

    request(type, fields) {
      if (this.role !== 'controller' || this.pending.size >= 8) return Promise.reject(new Error('终端暂不可用。'));
      const requestId = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        if (!this.send({ type, requestId, ...fields })) { reject(new Error('终端通道没有连接。')); return; }
        const timer = setTimeout(() => {
          this.pending.delete(requestId);
          reject(new Error('终端操作超时，请重试。'));
        }, type === 'create' ? 15000 : 10000);
        this.pending.set(requestId, { resolve, reject, timer });
      });
    }

    create(name = 'PowerShell', size) { return this.request('create', { name, ...size }); }
    terminate(id) { return this.request('terminate', { id }); }

    input(id, text) {
      return this.role === 'controller' && this.sessions.has(id) && typeof text === 'string' && text.length > 0 &&
        text.length <= MAX_INPUT && this.send({ type: 'input', id, text });
    }

    list() {
      return [...this.sessions.values()].filter(session => !session.starting)
        .map(({ id, name, createdAt }) => ({ id, name, createdAt }));
    }

    nativeEvent({ type, id, text, code }) {
      const session = this.sessions.get(id);
      if (!session) return;
      if (type === 'output') {
        if (session.starting) session.welcome = (session.welcome + text).slice(-8192);
        else this.sendOutput(id, text);
      } else if (type === 'exit') {
        if (session.starting) session.exited = true;
        else {
          this.sessions.delete(id);
          if (code) this.send({ type: 'error', message: '电脑上的终端已退出。' });
          this.send({ type: 'sessions', sessions: this.list() });
        }
      }
    }

    sendOutput(id, text) {
      for (let offset = 0; offset < text.length; offset += 4096) {
        if (this.send({ type: 'output', id, text: text.slice(offset, offset + 4096) })) continue;
        if (this.available) this.channel.close();
        this.close();
        return;
      }
    }

    async perform(message) {
      const { type, requestId, id, name, cols, rows } = message;
      if (!validId(requestId) || !['create', 'rename', 'terminate'].includes(type)) return;
      try {
        let value = true;
        if (type === 'create') {
          if (!validName(name) || this.sessions.size >= MAX_TERMINALS ||
              [...this.sessions.values()].some(session => session.starting)) {
            throw new Error('此连接已打开 PowerShell。');
          }
          const size = Number.isInteger(cols) && cols >= 10 && cols <= 400 &&
            Number.isInteger(rows) && rows >= 3 && rows <= 180 ? { cols, rows } : undefined;
          const terminalId = crypto.randomUUID();
          const session = { id: terminalId, name: name.trim(), createdAt: Date.now(), starting: true, welcome: '', size };
          this.sessions.set(terminalId, session);
          let accepted = false;
          try { accepted = await this.native.openTerminal(terminalId, session.name, size); }
          catch { /* The host may disconnect while starting PowerShell. */ }
          if (!accepted || this.closed || session.exited) {
            if (accepted) this.native.closeTerminal(terminalId);
            this.sessions.delete(terminalId);
            throw new Error(session.exited ? '电脑无法启动 PowerShell 终端。' : '电脑端未授权打开终端。');
          }
          session.starting = false;
          value = terminalId;
          this.send({ type: 'sessions', sessions: this.list() });
          if (session.welcome) this.sendOutput(terminalId, session.welcome);
          delete session.welcome;
        } else {
          const session = this.sessions.get(id);
          if (!session || session.starting) throw new Error('此终端已经关闭。');
          if (type === 'rename') {
            if (!validName(name)) throw new Error('请输入 1 到 40 个字符的会话名称。');
            session.name = name.trim();
          } else {
            this.sessions.delete(id);
            this.native.closeTerminal(id);
          }
          this.send({ type: 'sessions', sessions: this.list() });
        }
        this.send({ type: 'result', requestId, ok: true, value });
      } catch (error) { this.send({ type: 'result', requestId, ok: false, message: error.message }); }
    }

    receive(data) {
      if (this.closed || typeof data !== 'string' || data.length > MAX_INPUT * 7) return;
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (!message) return;
      const { type, id, text, sessions, requestId } = message;
      if (this.role === 'host') {
        if (type === 'input') {
          const session = this.sessions.get(id);
          if (session && !session.starting && typeof text === 'string' && text.length > 0 && text.length <= MAX_INPUT) {
            this.native.writeTerminal(id, text);
          }
        } else if (type === 'resize') {
          const session = this.sessions.get(id);
          const { cols, rows } = message;
          if (session && !session.starting && !session.size && Number.isInteger(cols) && cols >= 10 && cols <= 400 &&
              Number.isInteger(rows) && rows >= 3 && rows <= 180) this.native.resizeTerminal?.(id, cols, rows);
        } else void this.perform(message);
        return;
      }
      if (type === 'sessions' && Array.isArray(sessions) && sessions.length <= MAX_TERMINALS && sessions.every(validSession)) {
        this.sessions = new Map(sessions.map(session => [session.id, session]));
        this.notify('sessions', this.list());
      } else if (type === 'output' && this.sessions.has(id) && typeof text === 'string') {
        this.notify('output', { id, text });
      } else if (type === 'error' && typeof message.message === 'string') {
        this.notify('error', { message: message.message.slice(0, 160) });
      } else if (type === 'result') {
        const pending = this.pending.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(requestId);
        if (message.ok === true) pending.resolve(message.value);
        else pending.reject(new Error(typeof message.message === 'string' ? message.message.slice(0, 160) : '操作失败。'));
      }
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.unsubscribe?.();
      if (this.role === 'host') {
        for (const id of this.sessions.keys()) this.native.closeTerminal(id);
      }
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('终端连接已关闭。'));
      }
      this.pending.clear();
      this.sessions.clear();
      this.notify('closed');
    }
  }

  globalThis.FlashRemoteTerminal = RemoteTerminal;
})();
