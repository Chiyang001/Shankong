
(() => {
  const validId = id => typeof id === 'string' && /^[\da-f-]{36}$/.test(id);

  class ClipboardBridge {
    constructor({ channel, role, native, rich, send, notify, fileAllowed, active }) {
      Object.assign(this, { channel, role, native, rich, send, notify, fileAllowed, active });
      const api = {
        sourceChunk: (token, offset, length) => native.clipboardSourceRead(role, token, offset, length),
        closeSource: token => native.clipboardSourceClose(role, token),
        beginReceive: (id, _name, size, metadata) => {
          const stamp = role === 'controller' ? this.copyPending?.stamp : undefined;
          return native.clipboardBatchOpen(role, id, size, metadata, stamp);
        },
        writeReceive: (id, data) => native.clipboardBatchWrite(role, id, data),
        finishReceive: id => native.clipboardBatchFinish(role, id),
        abortReceive: id => native.clipboardBatchAbort(role, id),
      };
      this.files = new FlashFileTransfer(channel, (type, detail) => this.fileEvent(type, detail),
        () => this.ready, undefined, false, api, false, metadata => this.accepts(metadata));
      channel.addEventListener('close', () => this.clearCopy());
    }

    get ready() { return this.enabled && this.active() && this.channel.readyState === 'open'; }

    setEnabled(enabled) {
      this.enabled = enabled;
      if (!enabled) {
        this.clearCopy();
        this.files.cancel();
        this.files.abortIncoming();
      }
    }

    accepts(metadata) {
      if (!metadata || (metadata.kind === 'image' ? !this.rich :
          !this.fileAllowed() || (metadata.kind === 'tree' ? !this.rich : !Array.isArray(metadata.files)))) return false;
      if (this.role === 'host') return metadata.copyId === undefined;
      return this.copyPending?.id && metadata.copyId === this.copyPending.id;
    }

    offer(result, copyId) {
      const { source, kind, manifestBytes, files } = result;
      return this.files.offerSource(source, undefined, { kind, manifestBytes, files, copyId });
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

    async copyOnHost(id) {
      if (this.copying) {
        this.send({ type: 'clipboard-copy-result', id, error: '正在复制上一次的内容。' });
        return;
      }
      this.copying = true;
      try {
        const result = await this.native.clipboardSelection(this.role, this.fileAllowed(), this.rich);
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
      const host = this.role === 'host';
      const request = this.copyPending;
      if (!host && (!request || request.id !== message.id || this.files.incoming)) return;
      if (!host) this.clearCopy();
      if (typeof message.error === 'string' && !host) { this.notify(message.error.slice(0, 160)); return; }
      if (typeof message.text !== 'string' || !message.text || message.text.length > 8192) {
        if (!host && this.native.platform === 'android') this.notify('电脑未返回可复制的文本。');
        return;
      }
      if (this.writingText) return;
      this.writingText = true;
      try {
        const done = await this.native.clipboardPutText(this.role, message.text, request?.stamp);
        if (host && !done) this.send({ type: 'clipboard-paste-result', error: '目标剪贴板已变化，请重试。' });
        else if (!host && !done) this.notify('本机剪贴板已变化，请重新复制。');
      } catch {
        if (host) this.send({ type: 'clipboard-paste-result', error: '未能粘贴剪贴板。' });
        else this.notify('未能更新本机剪贴板。');
      } finally { this.writingText = false; }
    }

    control(message) {
      if (!this.ready) return;
      if (this.role === 'host') {
        if (message.type === 'clipboard-copy-request' && validId(message.id)) void this.copyOnHost(message.id);
        else if (message.type === 'clipboard-paste-request') void this.writeText(message);
        else if (message.type === 'clipboard-paste-native') void this.native.clipboardPasteNative().catch(() => {});
      } else if (message.type === 'clipboard-copy-result') void this.writeText(message);
      else if (message.type === 'clipboard-paste-result' && typeof message.error === 'string') this.notify(message.error.slice(0, 160));
    }

    fileEvent(type) {
      if (this.role !== 'controller') return;
      if (type === 'incoming') {
        clearTimeout(this.copyPending?.timeout);
        this.notify('正在复制剪贴板内容…');
      } else if (type === 'received') {
        this.clearCopy();
        this.notify('剪贴板已就绪，可以在本机粘贴。');
      } else if (type === 'sent') this.notify('剪贴板内容已发送到被控端。');
      else if (type === 'save-failed' || type === 'incoming-cancelled') {
        this.clearCopy();
        this.notify('剪贴板复制失败，请重新复制。');
      } else if (type === 'rejected') this.notify('剪贴板内容未能粘贴，请在目标位置重试。');
    }
  }

  globalThis.FlashClipboardBridge = ClipboardBridge;
})();
