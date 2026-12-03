
(() => {
  const validId = id => typeof id === 'string' && /^[\da-f-]{36}$/.test(id);
  const validText = text => typeof text === 'string' && text.length > 0 && text.length <= 8192 && !text.includes('\0');

  class ClipboardBridge {
    constructor({ channel, role, native, rich, deferred, send, notify, fileAllowed, active }) {
      Object.assign(this, { channel, role, native, rich, deferred, send, notify, fileAllowed, active });
      const api = {
        sourceChunk: (token, offset, length) => native.clipboardSourceRead(role, token, offset, length),
        closeSource: token => native.clipboardSourceClose(role, token),
        beginReceive: (id, name, size, metadata) => {
          const stamp = role === 'controller' ? this.copyPending?.stamp : undefined;
          return native.clipboardBatchOpen(role, id, size, metadata, stamp, name);
        },
        writeReceive: (id, data) => native.clipboardBatchWrite(role, id, data),
        finishReceive: id => native.clipboardBatchFinish(role, id),
        abortReceive: id => native.clipboardBatchAbort(role, id),
      };
      this.files = new FlashFileTransfer(channel, (type, detail) => this.fileEvent(type, detail),
        () => this.ready, undefined, false, api, false, metadata => this.accepts(metadata));
      const removePaste = deferred && role === 'controller' ? native.onClipboardVirtualPaste(token => {
        if (!this.ready || !this.fileAllowed() || !validId(token)) return;
        this.virtualToken = token;
        if (!this.files.incoming) this.requestVirtualPaste();
      }) : null;
      const removeCancel = native.onClipboardCancelled?.((side, id) => {
        if (side === role && this.files.incoming?.id === id) this.files.failIncoming(this.files.incoming);
      });
      if (deferred) channel.addEventListener('message', event => {
        if (!this.ready || typeof event.data !== 'string' || event.data.length > 160) return;
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (!validId(message?.token)) return;
        if (role === 'host' && message.type === 'clipboard-read-file') void this.sendDeferred(message.token);
        if (role === 'controller' && message.type === 'clipboard-read-failed' && this.virtualToken === message.token)
          this.clearVirtual(true);
      });
      channel.addEventListener('close', () => {
        this.clearCopy();
        this.clearVirtual(true);
        this.hostTextGeneration = (this.hostTextGeneration ?? 0) + 1;
        this.pendingHostSync = undefined;
        removePaste?.();
        removeCancel?.();
      });
    }

    get ready() { return this.enabled && this.active() && this.channel.readyState === 'open'; }

    setEnabled(enabled) {
      this.enabled = enabled;
      if (!enabled) {
        this.clearCopy();
        this.clearVirtual(true);
        this.hostTextGeneration = (this.hostTextGeneration ?? 0) + 1;
        this.pendingHostSync = undefined;
        this.files.cancel();
        this.files.abortIncoming();
      }
    }

    accepts(metadata) {
      if (this.role === 'controller' && metadata?.deferredToken !== undefined) {
        if (!this.deferred || !this.fileAllowed() || !validId(metadata.deferredToken)) return false;
        if (metadata.kind === 'tree') return this.virtualToken === metadata.deferredToken;
        return metadata.kind === 'manifest' && this.copyPending?.id && metadata.copyId === this.copyPending.id;
      }
      if (!metadata || (metadata.kind === 'image' ? !this.rich :
          !this.fileAllowed() || (metadata.kind === 'tree' ? !this.rich : !Array.isArray(metadata.files)))) return false;
      if (this.role === 'host') return metadata.copyId === undefined;
      return this.copyPending?.id && metadata.copyId === this.copyPending.id;
    }

    offer(result, copyId) {
      const { source, kind, manifestBytes, files, fileBytes, deferredToken } = result;
      return this.files.offerSource(source, undefined, { kind, manifestBytes, files, copyId, fileBytes, deferredToken });
    }

    requestVirtualPaste() {
      const token = this.virtualToken;
      if (!token || this.virtualInFlight) return;
      if (this.files.transmit({ type: 'clipboard-read-file', token })) {
        this.virtualInFlight = true;
        this.virtualTimer = setTimeout(() => this.clearVirtual(true), 30000);
      } else this.clearVirtual(true);
    }

    clearVirtual(reject) {
      clearTimeout(this.virtualTimer);
      this.virtualTimer = undefined;
      this.virtualInFlight = false;
      if (reject && this.virtualToken) this.native.clipboardVirtualReject?.(this.virtualToken);
      this.virtualToken = undefined;
    }

    async sendDeferred(token) {
      try {
        if (!this.fileAllowed() || this.files.outgoing) throw new Error();
        const result = await this.native.clipboardSourceActivate(this.role, token);
        if (!result) throw new Error();
        await this.offer(result);
      } catch { this.files.transmit({ type: 'clipboard-read-failed', token }); }
    }

    clearCopy() {
      clearTimeout(this.copyPending?.timeout);
      this.copyPending = undefined;
    }

    async copy() {
      if (!this.ready || this.files.incoming) return;
      this.clearCopy();
      const request = { id: crypto.randomUUID() };
      this.copyPending = request;
      try {
        request.stamp = await this.native.clipboardState(this.role);
        if (this.copyPending !== request || !this.ready || !request.stamp) return;
        if (!this.send({ type: 'clipboard-copy-request', id: request.id })) throw new Error('未能发送复制请求。');
        request.timeout = setTimeout(() => {
          if (this.copyPending !== request) return;
          this.clearCopy();
          this.notify('复制准备超时，请分批重试。');
        }, this.rich ? 45000 : 8000);
      } catch (error) {
        if (this.copyPending === request) { this.clearCopy(); this.notify(error.message); }
      }
    }

    async paste() {
      if (!this.ready || this.pasting || this.files.outgoing) return;
      this.pasting = true;
      try {
        const result = await this.native.clipboardSelection(this.role, this.fileAllowed(), this.rich);
        if (!this.ready) {
          if (result?.source) await this.native.clipboardSourceClose(this.role, result.source.token);
          return;
        }
        if (result?.source) await this.offer(result);
        else this.send(result?.text ? { type: 'clipboard-paste-request', text: result.text } : { type: 'clipboard-paste-native' });
      } catch (error) { this.notify(error.message); }
      finally { this.pasting = false; }
    }

    syncText(text) {
      return this.role === 'controller' && this.ready && validText(text) &&
        this.send({ type: 'clipboard-sync-text', text });
    }

    queueHostText(text, paste) {
      const nativePaste = paste && text === undefined;
      if (!nativePaste && !validText(text)) return;
      if (!paste && this.pendingHostSync) {
        this.pendingHostSync.text = text;
        return;
      }
      const entry = { text };
      if (!paste) this.pendingHostSync = entry;
      const generation = this.hostTextGeneration;
      const write = async () => {
        if (this.pendingHostSync === entry) this.pendingHostSync = undefined;
        if (!this.ready || this.hostTextGeneration !== generation) return;
        try {
          const done = nativePaste ? await this.native.clipboardPasteNative?.() :
            paste ? await this.native.clipboardPutText('host', entry.text) : await this.native.clipboardSyncText(entry.text);
          if (paste && !done && this.ready) this.send({ type: 'clipboard-paste-result', error: '目标剪贴板已变化，请重试。' });
        } catch (error) {
          if (paste && this.ready) this.send({ type: 'clipboard-paste-result',
            error: this.native.platform === 'android' ? String(error.message || '').slice(0, 160) : '未能粘贴剪贴板。' });
        }
      };
      this.hostTextWrite = (this.hostTextWrite ?? Promise.resolve()).then(write);
    }

    async copyOnHost(id) {
      if (this.copying) {
        this.send({ type: 'clipboard-copy-result', id, error: '正在复制上一次的内容。' });
        return;
      }
      this.copying = true;
      try {
        const result = await this.native.clipboardSelection(this.role, this.fileAllowed(), this.rich, this.deferred);
        if (!this.ready) {
          if (result?.source) await this.native.clipboardSourceClose(this.role, result.source.token);
          return;
        }
        if (result?.source) await this.offer(result, id);
        else this.send({ type: 'clipboard-copy-result', id, text: result?.text });
      } catch (error) { this.send({ type: 'clipboard-copy-result', id, error: error.message.slice(0, 160) }); }
      finally { this.copying = false; }
    }

    async writeText(message) {
      const request = this.copyPending;
      if (!request || request.id !== message.id || this.files.incoming) return;
      this.clearCopy();
      if (typeof message.error === 'string') { this.notify(message.error.slice(0, 160)); return; }
      if (!validText(message.text)) {
        if (this.native.platform === 'android') this.notify('电脑未返回可复制的文本。');
        return;
      }
      if (this.writingText) return;
      this.writingText = true;
      try {
        const done = await this.native.clipboardPutText(this.role, message.text, request.stamp);
        if (!done) this.notify('本机剪贴板已变化，请重新复制。');
      } catch {
        this.notify('未能更新本机剪贴板。');
      } finally { this.writingText = false; }
    }

    control(message) {
      if (!this.ready) return;
      if (this.role === 'host') {
        if (message.type === 'clipboard-copy-request' && validId(message.id)) void this.copyOnHost(message.id);
        else if (message.type === 'clipboard-paste-request') this.queueHostText(message.text, true);
        else if (message.type === 'clipboard-sync-text' && this.native.clipboardSyncText) this.queueHostText(message.text, false);
        else if (message.type === 'clipboard-paste-native') this.queueHostText(undefined, true);
      } else if (message.type === 'clipboard-copy-result') void this.writeText(message);
      else if (message.type === 'clipboard-paste-result' && typeof message.error === 'string') this.notify(message.error.slice(0, 160));
    }

    fileEvent(type) {
      if (this.role !== 'controller') return;
      if (type === 'incoming') {
        clearTimeout(this.copyPending?.timeout);
        if (this.files.incoming?.metadata?.kind === 'tree' && this.files.incoming.metadata.deferredToken) {
          clearTimeout(this.virtualTimer);
          this.virtualTimer = undefined;
        }
      } else if (type === 'received') {
        this.clearCopy();
        if (this.virtualToken && this.virtualInFlight) this.clearVirtual(false);
        else if (this.virtualToken) this.requestVirtualPaste();
      } else if (type === 'sent') this.notify('剪贴板内容已发送到被控端。');
      else if (type === 'save-failed' || type === 'incoming-cancelled') {
        this.clearCopy();
        this.clearVirtual(true);
        this.notify('剪贴板复制失败，请重新复制。');
      } else if (type === 'rejected') this.notify('剪贴板内容未能粘贴，请在目标位置重试。');
    }
  }

  globalThis.FlashClipboardBridge = ClipboardBridge;
})();
