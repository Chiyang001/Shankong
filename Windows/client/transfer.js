(() => {
  const WINDOW = 512 * 1024;
  const CHUNK = 16 * 1024;

  class FileTransfer {
    constructor(channel, notify, enabled, selectFile, supportsRequest = true, native, serveBrowser, acceptsOffer) {
      Object.assign(this, { channel, notify, enabled, selectFile, supportsRequest, native, serveBrowser, acceptsOffer });
      channel.binaryType = 'arraybuffer';
      channel.addEventListener('message', event => this.receive(event.data));
      channel.addEventListener('close', () => this.close());
    }

    get available() { return this.enabled() && this.channel.readyState === 'open'; }

    transmit(message) {
      if (this.channel.readyState !== 'open') return false;
      try { this.channel.send(JSON.stringify(message)); return true; }
      catch { return false; }
    }

    async offer(file, requestId, metadata) {
      if (!this.available || this.outgoing) throw new Error('当前无法发送文件。');
      if (!file || typeof file.name !== 'string' || !Number.isSafeInteger(file.size) || file.size < 0) {
        throw new Error('无法读取文件大小。');
      }
      const transfer = { id: crypto.randomUUID(), file };
      this.outgoing = transfer;
      if (!this.transmit({ type: 'offer', id: transfer.id, name: file.name.slice(0, 200), size: file.size, requestId, metadata })) {
        this.outgoing = null;
        throw new Error('未能发出文件传输请求。');
      }
      this.notify('outgoing', { id: transfer.id, name: file.name, size: file.size, progress: 0 });
    }

    browse(parts, page = 0) {
      if (!this.available) throw new Error('文件连接已断开。');
      this.browseId = crypto.randomUUID();
      if (!this.transmit({ type: 'browse', id: this.browseId, parts, page })) throw new Error('无法读取目录。');
    }

    download(parts) {
      if (!this.available || this.requested || this.incoming) throw new Error('当前无法下载文件。');
      const id = crypto.randomUUID();
      if (!this.transmit({ type: 'download', id, parts })) throw new Error('无法下载文件。');
      this.requested = id;
      this.notify('requesting', { id, name: parts.at(-1) });
    }

    async offerSource(selected, requestId, metadata) {
      const { token, name, size } = selected;
      try { await this.offer({ token, name, size }, requestId, metadata); }
      catch (error) { await this.native.closeSource(token); throw error; }
    }

    releaseOutgoing() {
      const file = this.outgoing?.file;
      this.outgoing = null;
      if (file?.token) void this.native.closeSource(file.token).catch(() => {});
    }

    async serve(message) {
      const { type, id, parts, page } = message;
      try {
        if (!this.available || !this.serveBrowser || this.serving) throw new Error();
        this.serving = id;
        if (type === 'browse') {
          const result = await this.native.browseFiles(parts, page);
          if (this.available) this.transmit({ type: 'directory', id, ...result });
        } else {
          const selected = await this.native.readSharedFile(parts);
          await this.offerSource(selected, id);
        }
      } catch {
        this.transmit({ type: type === 'browse' ? 'browse-error' : 'request-failed', id });
      } finally { if (this.serving === id) this.serving = null; }
    }

    request() {
      if (!this.available || this.requested || this.incoming) throw new Error('当前无法请求电脑文件。');
      if (!this.supportsRequest) throw new Error('请更新电脑端闪控后再请求下载文件。');
      const id = crypto.randomUUID();
      if (!this.transmit({ type: 'request', id })) throw new Error('未能发出下载请求。');
      this.requested = id;
      this.notify('requesting', { id });
    }

    async chooseForPeer(id) {
      if (!this.available || !this.selectFile || this.selecting || this.outgoing) {
        this.transmit({ type: 'request-failed', id });
        return;
      }
      this.selecting = id;
      try {
        const selected = await this.selectFile();
        if (this.selecting !== id || !this.available) { if (selected) await this.native.closeSource(selected.token); return; }
        if (selected) await this.offerSource(selected, id);
        else this.transmit({ type: 'request-cancelled', id });
      } catch {
        if (this.selecting === id) this.transmit({ type: 'request-failed', id });
      } finally {
        if (this.selecting === id) this.selecting = null;
      }
    }

    receive(data) {
      if (data instanceof ArrayBuffer) {
        const transfer = this.incoming;
        if (!transfer?.accepted || transfer.complete || !this.available || !data.byteLength) return;
        if (data.byteLength > CHUNK || transfer.queued + data.byteLength > transfer.size ||
            transfer.queued - transfer.written > WINDOW * 8) {
          this.failIncoming(transfer);
          return;
        }
        transfer.queued += data.byteLength;
        transfer.tail = transfer.tail.then(async () => {
          if (this.incoming !== transfer) return;
          await this.native.writeReceive(transfer.id, data);
          if (this.incoming !== transfer) return;
          transfer.written += data.byteLength;
          const progress = Math.floor(transfer.written * 100 / transfer.size);
          if (progress !== transfer.progress) {
            transfer.progress = progress;
            this.notify('progress', { id: transfer.id, name: transfer.name, size: transfer.size, progress });
          }
          if (transfer.written - transfer.ack >= WINDOW / 2) {
            transfer.ack = transfer.written;
            this.transmit({ type: 'written', id: transfer.id, offset: transfer.ack });
          }
          if (transfer.written === transfer.size) await this.finish(transfer);
        }).catch(() => this.failIncoming(transfer));
        return;
      }
      if (typeof data !== 'string' || data.length > 16000) return;
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (!message || !/^[0-9a-f-]{36}$/.test(message.id)) return;
      const { type, id, name, size, requestId, metadata } = message;
      if (type === 'browse' || type === 'download') { void this.serve(message); return; }
      if ((type === 'directory' || type === 'browse-error') && id === this.browseId) {
        this.browseId = null;
        if (type === 'directory' && Array.isArray(message.entries) && message.entries.length <= 12 &&
            message.entries.every(entry => entry && typeof entry.name === 'string' && typeof entry.dir === 'boolean')) {
          this.notify('directory', message);
        } else this.notify('browse-error', {});
        return;
      }
      if (type === 'request') { void this.chooseForPeer(id); return; }
      if ((type === 'request-cancelled' || type === 'request-failed') && id === this.requested) {
        this.requested = null;
        this.notify(type, { id });
        return;
      }
      if (type === 'offer') {
        if (!this.available || this.incoming || (requestId !== undefined && requestId !== this.requested) ||
            typeof name !== 'string' || !name || name.length > 200 ||
            !Number.isSafeInteger(size) || size < 0 || (this.acceptsOffer && !this.acceptsOffer(metadata))) {
          this.transmit({ type: 'reject', id });
          if (requestId && requestId === this.requested) {
            this.requested = null;
            this.notify('request-failed', { id: requestId });
          }
          return;
        }
        if (requestId) this.requested = null;
        this.incoming = { id, name, size, metadata, tail: Promise.resolve(), queued: 0, written: 0, ack: 0 };
        this.notify('incoming', { id, name, size, requestId });
        void this.accept(this.incoming);
        return;
      }
      const transfer = this.outgoing;
      if (type === 'cancel' && this.incoming?.id === id) {
        this.abortIncoming();
        this.notify('incoming-cancelled', { id });
      }
      if (id !== transfer?.id) return;
      if (type === 'written' && Number.isSafeInteger(message.offset) && message.offset > transfer.ack && message.offset <= transfer.file.size) {
        transfer.ack = message.offset;
      } else if (type === 'accept' && !transfer.started) {
        transfer.ack = message.streaming ? 0 : Infinity;
        transfer.started = true;
        void this.send(transfer);
      } else if (type === 'received' || type === 'reject') {
        this.releaseOutgoing();
        this.notify(type === 'received' ? 'sent' : 'rejected', { id, name: transfer.file.name, size: transfer.file.size });
      }
    }

    async send(transfer) {
      const { file, id } = transfer;
      try {
        let progress = -1;
        let block;
        let blockStart = 0;
        for (let offset = 0; offset < file.size; offset += CHUNK) {
          while (this.outgoing === transfer && this.available && (this.channel.bufferedAmount > WINDOW || offset - transfer.ack >= WINDOW)) {
            await new Promise(resolve => setTimeout(resolve, 4));
          }
          if (this.outgoing !== transfer || !this.available) return;
          if (!block || offset >= blockStart + block.byteLength) {
            blockStart = offset;
            const length = Math.min(WINDOW, file.size - offset);
            block = file.token ? await this.native.sourceChunk(file.token, offset, length)
              : await file.slice(offset, offset + length).arrayBuffer();
            if (block.byteLength !== length) throw new Error('文件已更改。');
          }
          const chunk = new Uint8Array(block, offset - blockStart, Math.min(CHUNK, file.size - offset));
          if (this.outgoing !== transfer || !this.available) return;
          this.channel.send(chunk);
          const percent = Math.floor((offset + chunk.byteLength) * 100 / file.size);
          if (percent !== progress) {
            progress = percent;
            this.notify('outgoing', { id, name: file.name, size: file.size, progress });
          }
        }
      } catch {
        if (this.outgoing === transfer) {
          this.releaseOutgoing();
          this.transmit({ type: 'cancel', id });
          this.notify('rejected', { id, name: file.name, size: file.size });
        }
      }
    }

    async accept(transfer) {
      try {
        await this.native.beginReceive(transfer.id, transfer.name, transfer.size, transfer.metadata);
        if (this.incoming !== transfer || !this.available) {
          await this.native.abortReceive(transfer.id);
          return;
        }
        transfer.accepted = true;
        if (!this.transmit({ type: 'accept', id: transfer.id, streaming: true })) throw new Error();
        if (!transfer.size) await this.finish(transfer);
      } catch { this.failIncoming(transfer); }
    }

    async finish(transfer) {
      transfer.complete = true;
      this.notify('complete', { id: transfer.id, name: transfer.name, size: transfer.size });
      if (!await this.native.finishReceive(transfer.id)) throw new Error();
      if (this.incoming !== transfer) return;
      this.incoming = null;
      this.transmit({ type: 'received', id: transfer.id });
      this.notify('received', { id: transfer.id, name: transfer.name, size: transfer.size });
    }

    abortIncoming() {
      const transfer = this.incoming;
      this.incoming = null;
      if (transfer) void this.native.abortReceive(transfer.id).catch(() => {});
    }

    failIncoming(transfer) {
      if (this.incoming !== transfer) return;
      this.abortIncoming();
      this.transmit({ type: 'reject', id: transfer.id });
      this.notify('save-failed', { name: transfer.name });
    }

    cancel() {
      const transfer = this.outgoing;
      if (!transfer) return;
      this.releaseOutgoing();
      this.transmit({ type: 'cancel', id: transfer.id });
      this.notify('rejected', { id: transfer.id, name: transfer.file.name, size: transfer.file.size });
    }

    close() {
      this.releaseOutgoing();
      this.abortIncoming();
      this.requested = this.selecting = null;
      this.browseId = null;
      this.notify('closed');
    }
  }

  globalThis.FlashFileTransfer = FileTransfer;
})();
