(() => {
  const decoderConfig = { codec: 'hev1.1.6.L120.B0', optimizeForLatency: true };
  const limit = 4 * 1024 * 1024;
  const chunkSize = 16 * 1024 - 5;
  async function canReceive() {
    if (typeof VideoDecoder !== 'function' || typeof MediaStreamTrackGenerator !== 'function') return false;
    let timeout;
    try {
      return await Promise.race([
        VideoDecoder.isConfigSupported(decoderConfig).then(result => result.supported),
        new Promise(resolve => { timeout = setTimeout(() => resolve(false), 1500); }),
      ]);
    } catch { return false; }
    finally { clearTimeout(timeout); }
  }

  // Annex B access units from Media Foundation. IRAP NAL types 16..21
  // are independently decodable when the encoder includes the parameter sets.
  function isKey(bytes) {
    for (let i = 2; i + 1 < bytes.length; ++i) {
      if (bytes[i] !== 1 || bytes[i - 1] || bytes[i - 2]) continue;
      const type = (bytes[i + 1] >> 1) & 63;
      if (type < 32) return type >= 16 && type <= 21;
    }
    return false;
  }

  function sendUnit(channel, unit) {
    if (!unit.length || unit.length > limit) throw Error('HEVC 帧大小超出上限');
    for (let offset = 0; offset < unit.length; offset += chunkSize) {
      const bytes = unit.subarray(offset, offset + chunkSize);
      const part = new Uint8Array(5 + bytes.length);
      part[0] = offset === 0 ? 1 : 0;
      new DataView(part.buffer).setUint32(1, unit.length);
      part.set(bytes, 5);
      channel.send(part);
    }
  }

  function send(channel, native, track, quality, bitrate, onDecoded, onClose, fastOutput = false) {
    let closed = false, id, clone, reader, config;
    let confirmed = false, waitingSince = 0, finishDrain;
    let outputDelivery = Promise.resolve(), pendingUnits = 0;
    const streamOutput = fastOutput && typeof native.onHevcEncoded === 'function';
    let timeout = setTimeout(() => { console.warn('HEVC 数据通道打开超时'); close(); }, 7000);
    // Keep the reliable channel short. A single large keyframe may exceed the budget.
    const queueLimit = Math.max(12 * 1024, Math.min(64 * 1024, Math.floor(bitrate / 200)));
    channel.bufferedAmountLowThreshold = Math.floor(queueLimit / 2);
    const watchdog = setInterval(() => {
      if (confirmed && waitingSince && performance.now() - waitingSince > 1500) close();
    }, 250);
    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      clearInterval(watchdog);
      unsubscribe?.();
      finishDrain?.();
      reader?.cancel().catch(() => {});
      clone?.stop();
      if (id) native.stopHevc(id);
      channel.close();
      onClose();
    }
    function waitForQueue() {
      if (closed || channel.bufferedAmount <= channel.bufferedAmountLowThreshold) return Promise.resolve();
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          console.warn('HEVC 发送队列持续积压');
          close();
        }, 125);
        finishDrain = () => {
          clearTimeout(timer);
          channel.removeEventListener('bufferedamountlow', finishDrain);
          finishDrain = undefined;
          resolve();
        };
        channel.addEventListener('bufferedamountlow', finishDrain, { once: true });
      });
    }
    async function deliver(unit) {
      if (channel.bufferedAmount > channel.bufferedAmountLowThreshold &&
          channel.bufferedAmount + unit.length > queueLimit) await waitForQueue();
      if (closed) return;
      if (confirmed && !waitingSince) waitingSince = performance.now();
      sendUnit(channel, unit);
    }
    const unsubscribe = streamOutput ? native.onHevcEncoded((encoderId, unit) => {
      if (closed || !id || encoderId !== id) return;
      if (pendingUnits >= 3) { close(); return; }
      pendingUnits++;
      outputDelivery = outputDelivery.then(() => { if (!closed) return deliver(unit); })
        .catch(close).finally(() => { pendingUnits--; });
    }) : undefined;
    channel.addEventListener('close', close);
    channel.addEventListener('error', close);
    channel.addEventListener('message', e => {
      if (!closed && e.data === 'decoded') {
        waitingSince = 0;
        if (confirmed) return;
        confirmed = true;
        clearTimeout(timeout);
        Promise.resolve(onDecoded()).catch(close);
      }
    });
    async function pump() {
      clone = track.clone();
      reader = new MediaStreamTrackProcessor({ track: clone, maxBufferSize: 1 }).readable.getReader();
      while (!closed) {
        if (streamOutput) await outputDelivery;
        else if (channel.bufferedAmount >= queueLimit) await waitForQueue();
        if (closed) break;
        const { value: frame, done } = await reader.read();
        if (done) break;
        try {
          if (closed) break;
          const visible = frame.visibleRect;
          const rect = { x: visible.x, y: visible.y, width: visible.width & ~1, height: visible.height & ~1 };
          const format = ['NV12', 'I420'].includes(frame.format) ? frame.format : 'RGBX';
          const key = [rect.width, rect.height, format].join('/');
          if (id && key !== config) {
            native.stopHevc(id);
            id = null;
          }
          if (!id) {
            config = key;
            id = await native.startHevc(rect.width, rect.height, quality.framerate, bitrate, format, streamOutput);
            if (!id) throw Error('原生编码器未启动');
            if (closed) { native.stopHevc(id); break; }
          }
          const options = format === frame.format ? { rect } : { rect, format, colorSpace: 'srgb' };
          const pixels = new Uint8Array(frame.allocationSize(options));
          await frame.copyTo(pixels, options);
          if (closed) break;
          const units = await native.encodeHevc(id, pixels);
          if (closed) break;
          if (!units) throw Error('原生编码器停止输出');
          for (const unit of units) await deliver(unit);
        } finally { frame.close(); }
      }
    }
    const start = () => {
      if (closed) return;
      clearTimeout(timeout);
      timeout = setTimeout(() => { console.warn('HEVC 首帧解码确认超时'); close(); }, 7000);
      void pump().catch(error => console.warn('HEVC 编码回退', error.message)).finally(close);
    };
    if (channel.readyState === 'open') start();
    else channel.addEventListener('open', start, { once: true });
    return { close };
  }

  function receive(channel, getRtp, onVideo, onClose, onFrame) {
    let closed = false, decoder, writer, track, stream;
    let pending, ackTimer, offset = 0, decoded = false, writing = false;
    const stats = { frames: 0, bytes: 0 };
    let last = performance.now(), lastFrames = 0, lastBytes = 0;
    let rates = {};
    function metrics() {
      const now = performance.now(), ms = now - last;
      if (ms >= 500) {
        rates = { fps: Math.round((stats.frames - lastFrames) * 1000 / ms), mbps: (stats.bytes - lastBytes) * 0.008 / ms };
        last = now; lastFrames = stats.frames; lastBytes = stats.bytes;
      }
      return rates;
    }
    function close() {
      if (closed) return;
      closed = true;
      clearTimeout(ackTimer);
      if (decoder && decoder.state !== 'closed') decoder.close();
      writer?.abort().catch(() => {});
      track?.stop();
      channel.close();
      onClose(Boolean(stream));
    }
    function output(frame) {
      if (frame.codedWidth > 3840 || frame.codedHeight > 3840 || frame.codedWidth * frame.codedHeight > 3840 * 2160) {
        frame.close(); close(); return;
      }
      if (closed) { frame.close(); return; }
      try {
        if (!stream) {
          track = new MediaStreamTrackGenerator({ kind: 'video' });
          writer = track.writable.getWriter();
          stream = new MediaStream([track, ...(getRtp()?.getAudioTracks() || [])]);
          onVideo(stream);
        }
        // Interactive desktop presentation can draw the newest decoded frame without a media-element queue.
        onFrame?.(frame);
        if (writing) { frame.close(); return; }
        writing = true;
        writer.write(frame).then(() => {
          if (closed) return;
          stats.frames++;
          if (!decoded) { decoded = true; channel.send('decoded'); }
          else if (!ackTimer) ackTimer = setTimeout(() => {
            ackTimer = null;
            if (channel.readyState !== 'open') return;
            try { channel.send('decoded'); } catch { close(); }
          }, 250);
        }).catch(close).finally(() => { frame.close(); writing = false; });
      } catch (error) {
        console.warn('HEVC 画面输出回退', error.message);
        frame.close();
        close();
      }
    }
    channel.binaryType = 'arraybuffer';
    channel.addEventListener('close', close);
    channel.addEventListener('error', close);
    channel.addEventListener('message', ({ data }) => {
      try {
        if (closed) return;
        if (!(data instanceof ArrayBuffer) || data.byteLength <= 5 || data.byteLength > 5 + chunkSize) return close();
        const total = new DataView(data).getUint32(1);
        const first = new Uint8Array(data)[0];
        if (!total || total > limit || first !== (pending ? 0 : 1)) return close();
        pending ??= new Uint8Array(total);
        if (pending.length !== total || data.byteLength - 5 !== Math.min(chunkSize, total - offset)) return close();
        pending.set(new Uint8Array(data, 5), offset);
        offset += data.byteLength - 5;
        stats.bytes += data.byteLength;
        if (offset !== total) return;
        const unit = pending;
        pending = undefined;
        offset = 0;
        const key = isKey(unit);
        if (!decoder) {
          if (!key) return;
          decoder = new VideoDecoder({ output, error(error) { console.warn('HEVC 解码回退', error.message); close(); } });
          decoder.configure(decoderConfig);
        }
        if (decoder.decodeQueueSize >= 6) return close();
        decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta',
          timestamp: Math.round(performance.now() * 1000), data: unit }));
      } catch { close(); }
    });
    return { close, stats, metrics, addAudio: track => { if (!closed && stream) stream.addTrack(track); },
      get active() { return decoded && !closed; } };
  }

  globalThis.FlashHevc = { canReceive, send, receive };
})();
