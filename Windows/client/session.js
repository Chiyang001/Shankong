(() => {
  const DIRECT_TIMEOUT = 20000;
  const FRAME_CHUNK = 12000;
  const FRAME_LIMIT = 220 * 1024;
  const FRAME_HEADER = 12;
  const SERVER_TIMEOUT = 15000;
  const RECONNECT_DELAY = 4500;
  const resolutionWidths = new Map([[480, 854], [720, 1280], [1080, 1920], [1440, 2560], [2160, 3840]]);
  function videoConstraints({ resolution, framerate }) {
    const constraints = { frameRate: { ideal: framerate, max: framerate } };
    if (resolutionWidths.has(resolution)) {
      constraints.width = { max: resolutionWidths.get(resolution) };
      constraints.height = { max: resolution };
    }
    return constraints;
  }
  function videoBitrate({ bitrate, framerate, resolution }, track) {
    if (bitrate) return bitrate * 1000000;
    const height = resolution || track.getSettings().height || 1080;
    const width = resolutionWidths.get(height) || Math.round(height * 16 / 9);
    return Math.min(120000000, Math.max(2000000, Math.round(width * height * framerate * 0.16)));
  }

  function setVideoEncoderLimits(sender, quality) {
    const parameters = sender.getParameters();
    parameters.degradationPreference = 'maintain-resolution';
    const encoding = parameters.encodings[0];
    encoding.maxBitrate = videoBitrate(quality, sender.track);
    encoding.maxFramerate = quality.framerate;
    return sender.setParameters(parameters);
  }

  function isHevcCodec(codec) {
    return codec.mimeType.toLowerCase() === 'video/h265';
  }

  function preferHevc(transceiver, endpoint) {
    const codecs = endpoint.getCapabilities?.('video')?.codecs;
    if (!transceiver?.setCodecPreferences || !codecs?.some(isHevcCodec)) return;
    try {
      transceiver.setCodecPreferences([...codecs.filter(isHevcCodec), ...codecs.filter(codec => !isHevcCodec(codec))]);
    } catch { /* Keep the engine's codec order if it rejects the preferences. */ }
  }

  function prefersHevc(sdp) {
    const payload = /^m=video \d+ \S+ (\d+)/m.exec(sdp)?.[1];
    return Boolean(payload && new RegExp(`^a=rtpmap:${payload} H265/90000\\r?$`, 'im').test(sdp));
  }

  function setVideoStartBitrate(sdp, kbps) {
    const separator = sdp.includes('\r\n') ? '\r\n' : '\n';
    const hint = 'x-google-start-bitrate=' + kbps;
    return sdp.split(/(?=^m=)/m).map(section => {
      if (!section.startsWith('m=video ')) return section;
      const lines = section.split(separator);
      const payloads = new Set(lines.flatMap(line => {
        const match = /^a=rtpmap:(\d+) (?:VP8|VP9|H264|H265|AV1)\/90000$/i.exec(line);
        return match ? [match[1]] : [];
      }));
      const configured = new Set();
      const updated = lines.map(line => {
        const match = /^a=fmtp:(\d+) (.+)$/.exec(line);
        if (!match || !payloads.has(match[1])) return line;
        configured.add(match[1]);
        const options = match[2].split(';').filter(value => !/^\s*x-google-start-bitrate\s*=/i.test(value));
        return `a=fmtp:${match[1]} ${[...options, hint].join(';')}`;
      });
      return updated.flatMap(line => {
        const payload = /^a=rtpmap:(\d+) /.exec(line)?.[1];
        return payloads.has(payload) && !configured.has(payload) ? [line, `a=fmtp:${payload} ${hint}`] : [line];
      }).join(separator);
    }).join('');
  }
  const P2P_ERROR = '无法建立 P2P 连接。';

  function parseServer(value, native) {
    let url;
    try { url = new URL(value.trim()); } catch { throw new Error('请输入完整的 WSS 信令地址。'); }
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback && native?.capabilities?.allowLoopbackWs !== false)) {
      throw new Error('公网信令地址必须使用 WSS。');
    }
    if (url.username || url.password || url.search || url.hash) throw new Error('信令地址不能包含账号、密码、参数或片段。');
    if (url.pathname === '/') url.pathname = '/ws';
    return url.href;
  }

  function stunServers(servers) {
    return servers.flatMap(server => {
      const urls = [server?.urls].flat().filter(url => typeof url === 'string' && /^stuns?:/i.test(url));
      return urls.length ? [{ urls }] : [];
    });
  }

  function isRelayCandidate(value) {
    return /(?:^|\s)typ\s+relay(?:\s|$)/i.test(value);
  }

  function directSdp(sdp) {
    if (typeof sdp !== 'string') throw new Error(P2P_ERROR);
    return sdp.split('\n').filter(line => !line.startsWith('a=candidate:') || !isRelayCandidate(line)).join('\n');
  }

  const pointerBarriers = new Set(['reset', 'down', 'up', 'tap', 'scroll']);

  function parseInput(message) {
    if (!message || typeof message !== 'object') return null;
    const { action } = message;
    if (action === 'reset') return { action };
    if (action === 'text' && typeof message.text === 'string' && message.text.length > 0 && message.text.length <= 256) return { action, text: message.text };
    if ((action === 'keyDown' || action === 'keyUp') && /^[A-Za-z0-9]{1,32}$/.test(message.code)) return { action, code: message.code };
    const { x, y, button, deltaX, deltaY } = message;
    if (![x, y].every(value => Number.isFinite(value) && value >= 0 && value <= 1)) return null;
    if (['touchDown', 'touchMove', 'touchUp', 'touchCancel'].includes(action)) {
      const { contact } = message;
      if (Number.isInteger(contact) && contact >= 1 && contact <= 10) return { action, contact, x, y };
      return null;
    }
    if (action === 'move') return { action, x, y };
    if (action === 'tap' && Number.isInteger(message.interval) && message.interval >= 0 && message.interval <= 300) {
      return { action, x, y, interval: message.interval };
    }
    if ((action === 'down' || action === 'up') && [0, 1, 2].includes(button)) return { action, x, y, button };
    if (action === 'scroll' && [deltaX, deltaY].every(value => Number.isFinite(value) && Math.abs(value) <= 1800)) return { action, x, y, deltaX, deltaY };
    return null;
  }

  class FlashSession {
    static defaultVideoQuality = Object.freeze({ resolution: 1080, framerate: 60, bitrate: 0 });

    constructor({ url, invite, role, native, notify, pairing }) {
      Object.assign(this, { url, invite, role, native, notify, pairing });
      this.closed = false;
      this.ready = false;
      this.hasPeer = false;
      this.control = false;
      this.phase = null;
      this.sendChain = this.receiveChain = Promise.resolve();
      this.signalHistory = [];
      this.receivedSequence = 0;
    }

    openSignaling(resume = false) {
      const socket = this.socket = new WebSocket(this.url, 'flash-resume-v1');
      socket.addEventListener('message', event => {
        this.receiveChain = this.receiveChain.then(() => {
          if (!this.closed && socket === this.socket) return this.receive(event.data);
        }).catch(error => this.fail(error.message || '会话协商失败。'));
      });
      socket.addEventListener('close', event => {
        this.receiveChain = this.receiveChain.then(() => {
          if (this.closed || this.socket !== socket) return;
          if (!this.ticket || !this.everConnected || ![1006, 4001].includes(event.code)) {
            this.fail('信令连接已断开。');
            return;
          }
          this.resumeDeadline ??= setTimeout(() => this.fail('信令连接中断，30 秒内未能恢复。'), 30000);
          this.resumeRetry = setTimeout(() => {
            if (!this.closed) this.openSignaling(true);
          }, 350);
        });
      });
      if (resume) socket.addEventListener('open', () => {
        if (!this.closed && this.socket === socket) socket.send(JSON.stringify({
          type: 'resume-session', id: this.invite.id, role: this.role, ticket: this.ticket,
          received: this.receivedSequence, token: this.pairing?.token
        }));
      });
      return socket;
    }

    async connect() {
      try {
        this.openSignaling();
        this.openTimer = setTimeout(() => this.fail('连接信令服务器超时，请检查网络和信令地址。'), SERVER_TIMEOUT);
        const opened = new Promise(resolve => this.socket.addEventListener('open', resolve, { once: true }));
        this.cipher = await FlashCrypto.makeCipher(this.invite, this.role);
        if (this.closed) return;
        await opened;
        if (this.closed || this.socket.readyState !== WebSocket.OPEN) return;
        const pairing = this.pairing ?? { type: this.role === 'host' ? 'create' : 'join', id: this.invite.id };
        this.socket.send(JSON.stringify({ ...pairing, proof: this.cipher.proof }));
      } catch (error) {
        this.fail(error.message || '此设备暂时无法启动加密连接。');
      }
    }

    async receive(raw) {
      if (this.closed) return;
      if (typeof raw !== 'string' || raw.length > 98000) throw new Error('收到无效的信令。');
      const message = JSON.parse(raw);
      switch (message.type) {
        case 'resumed': {
          if (!this.resumeDeadline || !Number.isSafeInteger(message.received)) return;
          const sent = this.signalHistory.at(-1)?.seq ?? 0;
          if (message.received < 0 || message.received > sent ||
              (message.received < sent && message.received + 1 < this.signalHistory[0].seq)) {
            this.fail('原会话的信令无法恢复。');
            return;
          }
          if (this.socket.readyState !== WebSocket.OPEN) return;
          for (const packet of this.signalHistory) if (packet.seq > message.received) this.socket.send(JSON.stringify(packet));
          clearTimeout(this.resumeDeadline);
          this.resumeDeadline = null;
          if (this.phase && !this.phase.connected) this.connectionChanged(this.phase);
          return;
        }
        case 'created':
        case 'joined': {
          if (this.ready || (message.type === 'created') !== (this.role === 'host')) return;
          clearTimeout(this.openTimer);
          this.ready = true;
          this.ticket = message.ticket;
          this.ice = stunServers(Array.isArray(message.iceServers) ? message.iceServers : []);
          if (this.native.stunFallbackUrls && this.ice.length) {
            const urls = await this.native.stunFallbackUrls(this.url, this.ice).catch(() => []);
            if (this.closed) return;
            if (urls.length) this.ice.push({ urls });
          }
          this.notify(message.type);
          if (message.type === 'joined') {
            this.preparePeer();
            this.hasPeer = true;
            this.challenge = Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, '0')).join('');
            this.approvalTimer = setTimeout(() => this.fail('对方未在约定时间内确认共享。'), 120000);
            let controllerName;
            try {
              const name = this.native.platform === 'android'
                ? (await this.native.getDeviceDetails())?.name : await this.native.getLocalDeviceName?.();
              if (typeof name === 'string') controllerName = name.slice(0, 80);
            } catch { /* The host can display a generic device label. */ }
            this.canReceiveHevc = await FlashHevc.canReceive();
            if (this.closed) return;
            await this.send({ hevc: this.canReceiveHevc, type: 'knock', challenge: this.challenge, separateCursor: this.native.platform === 'windows',
              remoteCursor: this.native.platform === 'android', captureState: true,
              desktopTabs: ['android', 'windows'].includes(this.native.platform), controllerName, startViewOnly: this.startViewOnly === true,
              clipboard: !!this.native.receiveClipboard, clipboardBridge: !!this.native.clipboardSelection && !!globalThis.FlashClipboardBridge,
              clipboardRich: !!this.native.clipboardSelection && !!globalThis.FlashClipboardBridge && this.native.capabilities.clipboardRich !== false,
              clipboardFiles: this.native.capabilities.clipboardFiles !== false,
              reconnect: true, fastPointer: true, audio: ['android', 'windows'].includes(this.native.platform),
              files: !!globalThis.FlashFileTransfer && typeof this.native.saveFile === 'function',
              terminal: !!globalThis.FlashRemoteTerminal && this.pairing?.type === 'connect-device' });
          }
          return;
        }
        case 'peer':
          if (this.role !== 'host' || !this.ready || this.hasPeer) return;
          this.hasPeer = true;
          this.approvalTimer = setTimeout(() => this.fail('共享请求已超时。'), 120000);
          return;
        case 'signal':
          if (this.hasPeer) {
            const signal = await this.cipher.open(message);
            this.receivedSequence = message.seq;
            await this.receiveSignal(signal);
          }
          return;
        case 'left':
          if (this.captureMode && !this.phase?.wasConnected) this.fail(P2P_ERROR);
          else this.close('对方已退出会话。');
          return;
        case 'error':
          this.fail(typeof message.message === 'string' ? message.message.slice(0, 160) : '服务器拒绝了连接。');
          return;
      }
    }

    send(message) {
      const operation = this.sendChain.then(async () => {
        if (this.closed) return;
        const encrypted = await this.cipher.seal(message);
        if (this.ticket) {
          this.signalHistory.push(encrypted);
          if (this.signalHistory.length > 16) this.signalHistory.shift();
        }
        if (!this.closed && !this.resumeDeadline && this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(encrypted));
      });
      this.sendChain = operation.catch(() => this.fail('无法发送加密信令。'));
      return this.sendChain;
    }

    async captureVideo(sourceId, audio = false, quality) {
      if (!audio && !this.peerCaptureState && (this.separateCursor || this.remoteCursor) && this.native.compatibilityFrame) {
        return this.captureCompatibilityVideo(sourceId);
      }
      const source = { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId };
      const { resolution, framerate } = { ...FlashSession.defaultVideoQuality, ...quality };
      if (!audio && this.separateCursor && this.native.compatibilityPacing && resolution <= 1080 && framerate >= 60) {
        const stream = await this.captureCompatibilityVideo(sourceId, true);
        if (stream) return stream;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: audio ? { mandatory: source } : false,
          video: { mandatory: { ...source, maxWidth: resolutionWidths.get(resolution) || 1920,
            maxHeight: resolution || 1080, maxFrameRate: framerate } },
        });
        const [track] = stream.getVideoTracks();
        if (!audio && this.remoteCursor && !this.separateCursor && this.native.compatibilityFrame &&
            ['never', 'motion'].includes(track?.getSettings().cursor)) {
          try {
            const fallback = await this.captureCompatibilityVideo(sourceId);
            stream.getTracks().forEach(item => item.stop());
            return fallback;
          } catch { /* Keep the native stream if the compatibility capture is unavailable. */ }
        }
        return stream;
      } catch (error) {
        if (audio || !this.native.compatibilityFrame ||
            !['NotReadableError', 'AbortError', 'OverconstrainedError'].includes(error.name)) throw error;
        return this.captureCompatibilityVideo(sourceId);
      }
    }

    captureState(track) {
      if (!track) return { cursorInVideo: this.remoteCursor === true };
      const compatibility = this.compatibilityTracks?.has(track) === true;
      return {
        capturePath: this.acceleratedTracks?.has(track) ? 'dxgi' : compatibility ? 'compatibility' : 'native',
        cursorInVideo: compatibility ? this.remoteCursor === true && !this.separateCursor : track.getSettings().cursor !== 'never',
      };
    }

    setCaptureState(message) {
      this.capturePath = ['native', 'compatibility', 'dxgi'].includes(message.capturePath) ? message.capturePath : '';
      this.cursorInVideo = message.cursorInVideo === true;
    }

    async attachSystemAudio() {
      const context = new AudioContext({ sampleRate: 48000 });
      const output = context.createMediaStreamDestination();
      let next = 0;
      const unsubscribe = this.native.onSystemAudio(bytes => {
        if (context.state !== 'running' || next > context.currentTime + 0.25) return;
        const frames = bytes.byteLength / 4;
        const buffer = context.createBuffer(2, frames, 48000);
        const pcm = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let ch = 0; ch < 2; ch++) {
          const data = buffer.getChannelData(ch);
          for (let i = 0; i < frames; i++) data[i] = pcm.getInt16(i * 4 + ch * 2, true) / 32768;
        }
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(output);
        if (next < context.currentTime) next = context.currentTime + 0.04;
        source.start(next);
        next += buffer.duration;
      });
      this.stopSystemAudio = () => {
        this.stopSystemAudio = null;
        unsubscribe();
        this.native.stopSystemAudio();
        output.stream.getTracks().forEach(track => track.stop());
        void context.close();
      };
      try {
        await context.resume();
        if (this.closed || !this.stopSystemAudio) return;
        if (await this.native.startSystemAudio() && !this.closed && this.stopSystemAudio) {
          this.stream.addTrack(output.stream.getAudioTracks()[0]);
          return;
        }
      } catch { /* The playback device may be unavailable. */ }
      this.stopSystemAudio?.();
    }

    async captureCompatibilityVideo(sourceId, requireDxgi = false) {
      const currentQuality = () => this.videoQuality || FlashSession.defaultVideoQuality;
      const paced = this.native.compatibilityPacing === true;
      if (typeof MediaStreamTrackGenerator === 'function' && typeof ImageDecoder === 'function') {
        const track = new MediaStreamTrackGenerator({ kind: 'video' });
        const writer = track.writable.getWriter();
        const timestamp = () => Math.round(performance.now() * 1000);
        let raw = true;
        const read = () => {
          const { resolution, framerate } = currentQuality();
          return this.native.compatibilityFrame(sourceId, resolution || 1080,
            this.remoteCursor === true && !this.separateCursor, raw, paced ? framerate : undefined);
        };
        const write = async image => {
          if (!image) throw new Error('显示器暂时无法采集。');
          let frame;
          if (image.data) {
            this.acceleratedTracks ??= new WeakSet();
            if (this.acceleratedTracks.has(track) !== (image.accelerated === true)) {
              if (image.accelerated) this.acceleratedTracks.add(track);
              else this.acceleratedTracks.delete(track);
              const phase = this.phase;
              if (phase?.videoSender?.track === track && phase.controlChannel?.readyState === 'open') {
                try { phase.controlChannel.send(JSON.stringify({ type: 'capture-state', ...this.captureState(track) })); }
                catch { /* The captured display can change while reporting its capture path. */ }
              }
            }
            frame = new VideoFrame(image.data, { format: 'I420', codedWidth: image.width, codedHeight: image.height,
              colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
              timestamp: timestamp(), transfer: [image.data.buffer] });
          } else {
            const decoder = new ImageDecoder({ type: 'image/jpeg', data: image });
            try {
              const decoded = await decoder.decode();
              try { frame = new VideoFrame(decoded.image, { timestamp: timestamp() }); }
              finally { decoded.image.close(); }
            } finally { decoder.close(); }
          }
          try { await writer.write(frame); } finally { frame.close(); }
        };
        try {
          try {
            const image = await read();
            if (requireDxgi && !image?.accelerated) throw new Error('DXGI 采集不可用。');
            await write(image);
          } catch (error) {
            if (requireDxgi) throw error;
            raw = false;
            await write(await read());
          }
          this.compatibilityTracks ??= new WeakSet();
          this.compatibilityTracks.add(track);
          const stream = new MediaStream([track]);
          const pump = async () => {
            let pending = paced ? null : read().catch(() => null);
            let missingSince;
            try {
              while (!this.closed && track.readyState === 'live') {
                const started = performance.now();
                const bytes = await (pending ?? read().catch(() => null));
                if (this.closed || track.readyState !== 'live') break;
                if (!paced) pending = read().catch(() => null);
                if (bytes) { await write(bytes); missingSince = undefined; }
                else {
                  missingSince ??= started;
                  if (started - missingSince > 10000) throw new Error('显示器暂时无法采集。');
                }
                const delay = bytes ? (paced ? 0 : 1000 / currentQuality().framerate - (performance.now() - started)) : 150;
                if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
              }
            } catch {
              if (!this.closed && this.stream?.getVideoTracks().includes(track)) void this.screenTrackEnded({ target: track });
            } finally { writer.releaseLock(); }
          };
          void pump();
          return stream;
        } catch {
          writer.releaseLock();
          track.stop();
        }
      }
      if (requireDxgi) return null;
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', { alpha: false });
      const draw = async () => {
        const { resolution, framerate } = currentQuality();
        const bytes = await this.native.compatibilityFrame(sourceId, resolution || 1080,
          this.remoteCursor === true && !this.separateCursor, false, paced ? framerate : undefined);
        if (!bytes || this.closed) throw new Error('显示器暂时无法采集。');
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
        try {
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
          }
          context.drawImage(bitmap, 0, 0);
        } finally { bitmap.close(); }
      };
      await draw();
      const stream = canvas.captureStream(0);
      const track = stream.getVideoTracks()[0];
      track.requestFrame();
      this.compatibilityTracks ??= new WeakSet();
      this.compatibilityTracks.add(track);
      let missingSince;
      const next = async () => {
        if (this.closed || track.readyState === 'ended') return;
        const started = performance.now();
        try { await draw(); track.requestFrame(); missingSince = undefined; }
        catch {
          if (this.closed || track.readyState === 'ended') return;
          missingSince ??= performance.now();
          if (performance.now() - missingSince > 10000 && this.stream?.getVideoTracks().includes(track) && !this.phase?.switchingDisplay) {
            this.close('显示器持续无法采集。');
            return;
          }
          setTimeout(next, 150);
          return;
        }
        if (paced) void next();
        else setTimeout(next, Math.max(0, 1000 / currentQuality().framerate - (performance.now() - started)));
      };
      setTimeout(next, 0);
      return stream;
    }

    async approve(control) {
      if (this.closed || !this.hasPeer || this.captureStarted || this.role !== 'host') return;
      this.captureStarted = true;
      this.control = control;
      this.captureMode = this.native.capabilities.cameraCapture ? 'video' : 'frames';
      this.notify('preparing');
      const capturedEnded = this.captureEndedListener = reason => this.close(
        (typeof reason === 'string' ? reason : reason?.detail?.message) || '屏幕共享已结束。');
      this.screenTrackEnded = async event => {
        const phase = this.phase;
        if (phase?.screenBusy || !this.stream?.getTracks().includes(event.target)) return;
        if (phase?.connected && this.native.compatibilityFrame) {
          await this.switchDisplay(phase, this.displayIndex, true, true);
          if (this.closed || this.stream?.getVideoTracks()[0] !== event.target) return;
        }
        capturedEnded();
      };
      this.nativeStop = this.native.onCaptureStopped?.(capturedEnded);
      window.addEventListener('flash-capture-ended', capturedEnded);
      try {
        const sourceId = await this.native.prepareCapture(this.control, this.pairing?.type === 'accept-device');
        if (this.closed) return;
        this.preparePeer();
        if (this.captureMode === 'video') {
          let stream;
          if (!this.native.startSystemAudio && this.peerSupportsAudio && this.audioSharingAllowed?.()) {
            try { stream = await this.captureVideo(sourceId, true); }
            catch { /* Share without audio if system loopback is unavailable. */ }
          }
          if (this.closed) { stream?.getTracks().forEach(track => track.stop()); return; }
          stream ??= await this.captureVideo(sourceId);
          if (this.closed) {
            stream.getTracks().forEach(track => track.stop());
            return;
          }
          this.stream = stream;
          const track = stream.getVideoTracks()[0];
          track.contentHint = 'detail';
          track.addEventListener('ended', this.screenTrackEnded, { once: true });
        } else {
          this.frameListener = event => {
            if (typeof event.detail?.data !== 'string' || event.detail.data.length > Math.ceil(FRAME_LIMIT / 3) * 4) return;
            this.lastFrame = event.detail.data;
            this.sendFrame();
          };
          window.addEventListener('flash-frame', this.frameListener);
        }
        await this.native.setShareState(true, this.control, this.viewerUsesLocalCursor === true);
        if (!this.closed && this.stream && this.native.startSystemAudio && this.peerSupportsAudio && this.audioSharingAllowed?.()) {
          await this.attachSystemAudio();
        }
        if (this.closed) return;
        const accountShared = this.pairing?.type === 'accept-device';
        const [count, preferences] = await Promise.all([this.native.getDisplayCount?.(),
          accountShared ? this.native.getPreferences?.() : null]);
        this.displayCount = count || 1;
        this.displayIndex = 0;
        this.powerAllowed = this.control && accountShared && preferences?.allowPower === true;
        this.appLaunchAllowed = this.control && this.pairing?.type === 'accept-device' && typeof this.native.launchRemoteApp === 'function';
        clearTimeout(this.approvalTimer);
        await this.send({ type: 'accept', challenge: this.challenge, platform: this.native.platform, displays: this.displayCount, reconnect: true,
          ...this.captureState(this.stream?.getVideoTracks()[0]), clipboard: this.control && this.clipboardSupported,
          clipboardBridge: this.control && this.clipboardBridge,
          clipboardFiles: this.control && this.clipboardBridge && this.peerSupportsClipboardFiles && this.fileSharingAllowed?.(),
          clipboardRich: this.control && this.clipboardRich,
          audio: this.stream?.getAudioTracks().length > 0,
          fileBrowser: accountShared && typeof this.native.browseFiles === 'function',
          fileRequest: typeof this.native.selectFileForPeer === 'function',
          fileDestination: accountShared && this.peerSupportsFiles && this.fileSharingAllowed?.() &&
            typeof preferences?.downloadDirectory === 'string' ? preferences.downloadDirectory.slice(0, 512) : undefined,
          power: this.powerAllowed === true,
          screenModes: this.appLaunchAllowed && typeof this.native.screenMode === 'function',
          desktopTabs: this.desktopTabs,
          launchApps: this.appLaunchAllowed === true,
          viewerOptions: this.native.platform === 'windows', resolutionOptions: this.native.platform === 'windows',
          mode: this.captureMode, control: this.control, keyboard: this.control && this.native.capabilities.keyboard === true,
          touch: this.control && this.native.capabilities.touch === true,
          timedTap: this.control && this.native.platform === 'windows' });
      } catch (error) {
        if (this.closed) return;
        await this.send({ type: 'reject', challenge: this.challenge, captureFailed: true });
        const detail = String(error?.message || error?.name || '').replace(/^Error invoking remote method '[^']+': Error: /, '');
        this.fail('未能启动本机屏幕共享。' + detail.slice(0, 160));
        return;
      }
      await this.offer().catch(() => this.fail(P2P_ERROR));
    }

    async reject() {
      clearTimeout(this.approvalTimer);
      await this.send({ type: 'reject', challenge: this.challenge });
      this.close('已拒绝协助请求。');
    }

    async receiveSignal(message) {
      if (this.closed) return;
      const { type, epoch } = message;
      if (this.role === 'host' && type === 'knock' && !this.challenge && typeof message.challenge === 'string' && /^[0-9a-f]{32}$/.test(message.challenge)) {
        this.challenge = message.challenge;
        this.controllerName = typeof message.controllerName === 'string' ? message.controllerName.slice(0, 80) : '';
        this.peerStartedViewOnly = message.startViewOnly === true;
        this.peerSupportsFiles = message.files === true;
        this.peerSupportsAudio = message.audio === true;
        this.peerHevc = message.hevc === true && !!this.native.startHevc && typeof MediaStreamTrackProcessor === 'function';
        this.peerFastPointer = message.fastPointer === true;
        this.remoteCursor = message.remoteCursor === true;
        this.separateCursor = message.separateCursor === true;
        this.peerCaptureState = message.captureState === true;
        this.desktopTabs = message.desktopTabs === true && typeof this.native.virtualDesktop === 'function';
        this.clipboardSupported = message.clipboard === true && !!this.native.readHostClipboard;
        this.clipboardBridge = message.clipboardBridge === true && !!this.native.clipboardSelection && !!globalThis.FlashClipboardBridge;
        this.peerSupportsClipboardFiles = message.clipboardFiles !== false;
        this.clipboardRich = this.clipboardBridge && message.clipboardRich === true;
        this.viewerUsesLocalCursor = message.localCursor === true;
        this.peerSupportsTerminal = message.terminal === true;
        this.peerCanReconnect = message.reconnect === true;
        this.notify('request');
        return;
      }
      if (this.role === 'controller') {
        if (type === 'accept' && message.challenge === this.challenge && !this.captureMode && ['video', 'frames'].includes(message.mode)) {
          if (message.mode !== 'video' || (message.platform && message.platform !== 'windows')) {
            this.fail('闪控目前只支持连接 Windows 电脑。');
            return;
          }
          clearTimeout(this.approvalTimer);
          this.approvalTimer = setTimeout(() => this.fail(P2P_ERROR), DIRECT_TIMEOUT);
          this.captureMode = message.mode;
          this.control = message.control === true;
          this.desktopTabs = this.control && message.desktopTabs === true && ['android', 'windows'].includes(this.native.platform);
          this.keyboard = this.control && message.keyboard === true;
          this.touch = this.control && message.touch === true;
          this.timedTap = this.control && message.timedTap === true;
          this.viewerOptions = message.viewerOptions === true;
          this.resolutionOptions = message.resolutionOptions === true;
          this.displayCount = Number.isInteger(message.displays) ? Math.max(1, Math.min(16, message.displays)) : 1;
          this.displayIndex = 0;
          this.setCaptureState(message);
          this.clipboardSupported = message.clipboard === true && !!this.native.receiveClipboard;
          this.clipboardBridge = this.control && message.clipboardBridge === true && !!this.native.clipboardSelection && !!globalThis.FlashClipboardBridge;
          this.clipboardFiles = this.clipboardBridge && message.clipboardFiles === true && this.native.capabilities.clipboardFiles !== false;
          this.clipboardRich = this.clipboardBridge && message.clipboardRich === true;
          this.receivesAudio = message.audio === true;
          this.peerCanReconnect = message.reconnect === true;
          this.fileDestination = this.pairing?.type === 'connect-device' && typeof message.fileDestination === 'string'
            ? message.fileDestination.slice(0, 512) : '';
          this.peerSupportsFileBrowser = message.fileBrowser === true;
          this.peerSupportsFileRequest = message.fileRequest === true;
          this.powerAllowed = message.power === true && this.pairing?.type === 'connect-device';
          this.appLaunchAllowed = this.control && message.launchApps === true && this.pairing?.type === 'connect-device';
          this.screenModes = this.appLaunchAllowed && message.screenModes === true;
          this.notify('accepted', { control: this.control, keyboard: this.keyboard, touch: this.touch });
          return;
        }
        if (type === 'reject' && message.challenge === this.challenge) {
          this.close(message.captureFailed === true ? '被控端未能启动屏幕共享。' : '对方没有授权共享。');
          return;
        }
        if (type === 'offer' && this.captureMode && message.route === 'direct') {
          const previous = this.phase;
          const expected = previous ? this.peerCanReconnect && epoch === previous.epoch + 1 : epoch === 1;
          if (expected) {
            clearTimeout(this.approvalTimer);
            await this.answer(message, previous);
          }
          return;
        }
      }
      const phase = this.phase;
      if (!phase || phase.epoch !== epoch) return;
      if (this.role === 'host' && type === 'reconnect') {
        await this.reconnectPeer(phase);
      } else if (this.role === 'host' && type === 'answer' && !phase.pc.remoteDescription) {
        await this.setPeerDescription(phase, 'answer', message);
        for (const candidate of phase.remoteCandidates) await this.addCandidate(phase, candidate);
        phase.remoteCandidates = [];
      } else if (type === 'candidate' && typeof message.candidate?.candidate === 'string' && !isRelayCandidate(message.candidate.candidate)) {
        if (phase.pc.remoteDescription) await this.addCandidate(phase, message.candidate);
        else if (phase.remoteCandidates.length < 64) phase.remoteCandidates.push(message.candidate);
      }
    }

    async addCandidate(phase, candidate) {
      const [, , protocol, , address, , , type] = candidate.candidate.split(/\s+/);
      if (phase.delayCandidates && !(protocol?.toLowerCase() === 'udp' && type === 'host' && Object.hasOwn(phase.network.matches, address))) {
        if (phase.deferredCandidates.length < 128) phase.deferredCandidates.push(candidate);
        return;
      }
      try { await phase.pc.addIceCandidate(candidate); } catch { /* ICE can reject an unsupported candidate while other paths remain usable. */ }
    }

    async setPeerDescription(phase, type, message) {
      let sdp = directSdp(message.sdp);
      phase.network = await this.native.lanPaths?.(message.interfaces);
      if (this.closed || this.phase !== phase) return;
      const candidates = [];
      const localNetwork = Boolean(phase.network && Object.keys(phase.network.matches).length);
      if (localNetwork) {
        let index = -1;
        sdp = sdp.split('\n').filter(line => {
          if (line.startsWith('m=')) index++;
          if (line.startsWith('a=candidate:')) {
            candidates.push({ candidate: line.slice(2).trim(), sdpMLineIndex: index });
            return false;
          }
          return !line.startsWith('a=end-of-candidates');
        }).join('\n');
      }
      if (type === 'answer' && this.role === 'host' && phase.videoSender) {
        phase.rtpHevc = prefersHevc(sdp);
        const quality = this.videoQuality ?? FlashSession.defaultVideoQuality;
        const height = quality.resolution || phase.videoSender.track.getSettings().height || 1080;
        const start = (localNetwork ? 6500 : 2500) * Math.min(1, (height / 1080) ** 2);
        const kbps = Math.round(Math.min(videoBitrate(quality, phase.videoSender.track) / 1000, Math.max(600, start)));
        // Give the first keyframe a usable budget. Transport congestion control can still lower it.
        sdp = setVideoStartBitrate(sdp, kbps);
      }
      await phase.pc.setRemoteDescription({ type, sdp });
      if (localNetwork) {
        phase.delayCandidates = true;
        phase.deferredCandidates = [];
        phase.fallbackTimer = setTimeout(() => {
          phase.delayCandidates = false;
          if (this.phase !== phase || this.closed) return;
          for (const candidate of phase.deferredCandidates.splice(0)) void this.addCandidate(phase, candidate);
        }, 900);
      }
      for (const candidate of candidates) await this.addCandidate(phase, candidate);
    }

    routeLabel(phase, report, pair) {
      if (!pair) return 'P2P 直连';
      const ice = phase.pc.sctp?.transport?.iceTransport?.getSelectedCandidatePair?.();
      const local = report.get(pair.localCandidateId), remote = report.get(pair.remoteCandidateId);
      const protocol = (local?.protocol || ice?.local?.protocol || '').toUpperCase();
      const localIP = local?.address || ice?.local?.address;
      let remoteIP = remote?.address || ice?.remote?.address;
      if (protocol === 'UDP' && phase.network?.local.includes(localIP) &&
          (!remoteIP || remoteIP === 'redacted-ip.invalid') && phase.controlChannel?.readyState === 'open') {
        const previous = phase.peerEndpoint;
        if (previous && previous.port === remote.port && previous.peerPort === local.port &&
            performance.now() - previous.time < 5000) remoteIP = previous.address;
        if (!phase.endpointRequest || performance.now() - phase.endpointRequest > 3000) {
          phase.endpointRequest = performance.now();
          phase.controlChannel.send(JSON.stringify({ type: 'route-query' }));
        }
      }
      if (protocol === 'UDP' && phase.network?.matches[remoteIP]?.includes(localIP)) return 'UDP 局域网直连';
      return protocol === 'TCP' || protocol === 'UDP' ? protocol + ' P2P 直连' : 'P2P 直连';
    }

    async answer(message, previous) {
      if (previous) {
        clearTimeout(this.displayTimeout);
        this.displayPending = false;
        this.appLaunch?.finish(false);
        this.dropPeer(previous);
      }
      const phase = this.makePeer(message.epoch);
      await this.setPeerDescription(phase, 'offer', message);
      if (this.closed || this.phase !== phase) return;
      for (const transceiver of phase.pc.getTransceivers()) {
        if (transceiver.receiver.track.kind === 'video') preferHevc(transceiver, RTCRtpReceiver);
      }
      const answer = await phase.pc.createAnswer();
      phase.rtpHevc = prefersHevc(answer.sdp);
      await phase.pc.setLocalDescription(answer);
      if (this.phase !== phase || this.closed) return;
      await this.send({ type: 'answer', epoch: phase.epoch, interfaces: phase.network?.local, sdp: directSdp(phase.pc.localDescription.sdp) });
      await this.flushLocal(phase);
    }

    async offer(epoch = 1) {
      if (this.closed) return;
      const phase = this.makePeer(epoch);
      this.bindChannel(phase, phase.pc.createDataChannel('flash-control'));
      if (this.control && this.clipboardBridge) this.bindChannel(phase, phase.pc.createDataChannel('flash-clipboard'));
      if (this.control && this.peerFastPointer) {
        this.bindChannel(phase, phase.pc.createDataChannel('flash-pointer', { ordered: false, maxRetransmits: 0 }));
      }
      if (this.peerSupportsFiles && this.fileSharingAllowed?.() && globalThis.FlashFileTransfer) {
        this.bindChannel(phase, phase.pc.createDataChannel('flash-files'));
      }
      if (this.peerSupportsTerminal && this.control && this.pairing?.type === 'accept-device' &&
          globalThis.FlashRemoteTerminal && this.native.openTerminal) {
        this.bindChannel(phase, phase.pc.createDataChannel('flash-terminal'));
      }
      if (this.captureMode === 'frames') {
        this.bindChannel(phase, phase.pc.createDataChannel('flash-frames', { ordered: false, maxPacketLifeTime: 450 }));
      } else {
        for (const track of this.stream.getTracks()) {
          const sender = phase.pc.addTrack(track, this.stream);
          if (track.kind === 'video') {
            phase.videoSender = sender;
            preferHevc(phase.pc.getTransceivers().find(transceiver => transceiver.sender === sender), RTCRtpSender);
          }
        }
      }
      await phase.pc.setLocalDescription(await phase.pc.createOffer());
      if (phase.videoSender && this.phase === phase && !this.closed) {
        try { await setVideoEncoderLimits(phase.videoSender, this.videoQuality ?? FlashSession.defaultVideoQuality); }
        catch { /* Older engines can use the desktop content hint. */ }
      }
      if (this.phase !== phase || this.closed) return;
      const network = await this.native.lanPaths?.([]);
      if (this.closed || this.phase !== phase) return;
      await this.send({ type: 'offer', epoch: phase.epoch, route: 'direct', interfaces: network?.local, sdp: directSdp(phase.pc.localDescription.sdp) });
      await this.flushLocal(phase);
    }

    async flushLocal(phase) {
      phase.descriptionSent = true;
      const pending = phase.localCandidates.map(candidate => this.send({ type: 'candidate', epoch: phase.epoch, candidate }));
      phase.localCandidates = [];
      await Promise.all(pending);
    }

    preparePeer() {
      this.preparedPeer ??= new RTCPeerConnection({
        iceServers: this.ice, bundlePolicy: 'max-bundle', iceCandidatePoolSize: 1,
      });
    }

    makePeer(epoch) {
      if (epoch > 1 && this.everConnected) this.routeDeadline ||= Date.now() + 60000;
      this.preparePeer();
      const pc = this.preparedPeer;
      this.preparedPeer = null;
      const phase = { pc, epoch, localCandidates: [], remoteCandidates: [], connected: false, pointerBarrier: 0, pointerSeq: 0 };
      this.phase = phase;
      this.notify(epoch === 1 ? 'route' : 'interrupted', 'direct');
      phase.timer = setTimeout(() => this.routeTimeout(phase), DIRECT_TIMEOUT);
      pc.addEventListener('icecandidate', event => {
        if (this.phase !== phase || this.closed || !event.candidate || isRelayCandidate(event.candidate.candidate)) return;
        const candidate = event.candidate.toJSON();
        if (phase.descriptionSent) this.send({ type: 'candidate', epoch, candidate });
        else phase.localCandidates.push(candidate);
      });
      pc.addEventListener('connectionstatechange', () => this.connectionChanged(phase));
      pc.addEventListener('datachannel', event => this.bindChannel(phase, event.channel));
      pc.addEventListener('track', event => {
        if (this.role === 'controller') {
          try {
            if ('jitterBufferTarget' in event.receiver) event.receiver.jitterBufferTarget = 0;
            else if ('playoutDelayHint' in event.receiver) event.receiver.playoutDelayHint = 0;
          } catch { /* Older WebViews manage their own playout buffer. */ }
        }
        if (this.phase === phase && this.role === 'controller' && this.captureMode === 'video' && event.track.kind === 'video') {
          phase.rtpStream = event.streams[0] || new MediaStream([event.track]);
          if (!phase.hevc?.active) this.notify('video', phase.rtpStream);
        }
      });
      return phase;
    }

    bindChannel(phase, channel) {
      if (this.phase !== phase || this.closed) { channel.close(); return; }
      if (channel.label === 'flash-control' && !phase.controlChannel) {
        phase.controlChannel = channel;
        channel.addEventListener('open', () => this.markConnected(phase));
        channel.addEventListener('message', event => this.receiveControl(phase, event.data));
        channel.addEventListener('close', () => this.connectionChanged(phase));
        this.markConnected(phase);
      } else if (channel.label === 'flash-hevc' && this.role === 'controller' && this.canReceiveHevc) {
        phase.hevc?.close();
        phase.hevc = FlashHevc.receive(channel, () => phase.rtpStream,
          stream => this.notify('video', stream), shown => {
            phase.hevc = null;
            if (shown && !this.closed && this.phase === phase && phase.connected && phase.rtpStream) this.notify('video', phase.rtpStream);
          });
      } else if (channel.label === 'flash-pointer' && this.control && !phase.pointerChannel) {
        phase.pointerChannel = channel;
        if (this.role === 'host') channel.addEventListener('message', event => this.receiveControl(phase, event.data, true));
      } else if (channel.label === 'flash-clipboard' && this.clipboardBridge && this.control && !phase.clipboard) {
        const bridge = phase.clipboard = new FlashClipboardBridge({
          channel, role: this.role, native: this.native, rich: this.clipboardRich,
          active: () => this.phase === phase && phase.connected && !this.closed,
          fileAllowed: () => this.role === 'host'
            ? this.peerSupportsClipboardFiles && !!this.fileSharingAllowed?.() : this.clipboardFiles,
          send: message => {
            if (phase.controlChannel?.readyState !== 'open') return false;
            try { phase.controlChannel.send(JSON.stringify(message)); return true; }
            catch { return false; }
          },
          notify: message => this.notify('clipboard-notice', message),
        });
        bridge.setEnabled(this.role === 'controller' ? !(this.clipboardViewOnly ?? this.startViewOnly) : phase.clipboardEnabled === true);
      } else if (channel.label === 'flash-frames' && !phase.frameChannel && this.captureMode === 'frames') {
        phase.frameChannel = channel;
        channel.binaryType = 'arraybuffer';
        channel.addEventListener('open', () => this.sendFrame());
        channel.addEventListener('message', event => this.receiveFrame(phase, event.data));
      } else if (channel.label === 'flash-files' && !phase.files && globalThis.FlashFileTransfer &&
          typeof this.native.saveFile === 'function') {
        phase.files = new FlashFileTransfer(channel, (type, detail) => this.notify('files', { type, detail }),
          () => !this.closed && !!this.fileSharingAllowed?.(),
          this.role === 'host' && this.native.selectFileForPeer, this.peerSupportsFileRequest, this.native, this.role === 'host' && this.pairing?.type === 'accept-device');
        channel.addEventListener('open', () => this.notify('files', { type: 'ready' }));
        if (channel.readyState === 'open') this.notify('files', { type: 'ready' });
      } else if (channel.label === 'flash-terminal' && !phase.terminal && globalThis.FlashRemoteTerminal && this.control &&
          (this.role === 'controller' ? this.pairing?.type === 'connect-device' :
            this.pairing?.type === 'accept-device' && this.native.openTerminal)) {
        const notify = (type, detail) => this.notify('terminal', { type, detail });
        const native = this.role === 'host' ? { ...this.native, openTerminal: async (id, name, size) => {
          this.markConnected(phase);
          await phase.shareReady;
          if (!phase.connected || this.phase !== phase || this.closed) return false;
          return this.native.openTerminal(id, name, size);
        } } : this.native;
        phase.terminal = new FlashRemoteTerminal(channel, { role: this.role, native, notify });
        channel.addEventListener('open', () => notify('ready'));
        if (channel.readyState === 'open') notify('ready');
      } else channel.close();
    }

    markConnected(phase) {
      if (this.closed || this.phase !== phase || phase.connected || phase.controlChannel?.readyState !== 'open') return;
      phase.connected = true;
      phase.wasConnected = true;
      this.everConnected = true;
      this.routeDeadline = 0;
      clearTimeout(phase.timer);
      clearTimeout(phase.retryTimer);
      if (this.role === 'host' && this.native.shareConnected) {
        phase.shareReady = this.native.shareConnected(this.controllerName, this.peerStartedViewOnly);
        void phase.shareReady.then(() => this.reportPrivacy(phase)).catch(() => {});
      }
      if (this.role === 'host' && this.control && this.desktopTabs) {
        void this.reportVirtualDesktops(phase);
        phase.desktopTimer ??= setInterval(() => void this.reportVirtualDesktops(phase), 1500);
      }
      if (this.peerHevc) void this.startHevc(phase);
      this.notify('connected', 'direct');
      this.setClipboardViewing(this.clipboardViewOnly ?? !!this.startViewOnly);
      this.sendFrame();
    }

    async startHevc(phase) {
      try {
        await phase.shareReady;
        if (!this.peerHevc || (phase.rtpHevc && !phase.hevcRtpFailed) || !phase.connected || this.phase !== phase ||
            this.closed || phase.hevc || phase.adjustingQuality || phase.switchingDisplay || !phase.videoSender?.track) return;
        const sender = phase.videoSender;
        const quality = this.videoQuality || FlashSession.defaultVideoQuality;
        const setActive = active => {
          phase.hevcSwitch = (phase.hevcSwitch || Promise.resolve()).catch(() => {}).then(() => {
            if (this.closed || this.phase !== phase || phase.pc.signalingState === 'closed' || (!active && !phase.connected)) return;
            const params = sender.getParameters();
            if (!params.encodings.length || params.encodings[0].active === active) return;
            params.encodings[0].active = active;
            return sender.setParameters(params);
          });
          return phase.hevcSwitch;
        };
        const channel = phase.pc.createDataChannel('flash-hevc');
        phase.hevc = FlashHevc.send(channel, this.native, sender.track, quality, videoBitrate(quality, sender.track),
          () => setActive(false), () => {
            phase.hevc = null;
            void setActive(true).catch(() => {
              if (phase.connected && this.phase === phase && !this.closed) this.routeTimeout(phase);
            });
          });
      } catch (error) { console.warn('HEVC 通道未启动', error.message); }
    }

    async recoverHevcRtp(phase) {
      phase.hevcRtpFailed = true;
      try {
        const sender = phase.videoSender;
        const params = sender.getParameters();
        const codec = params.codecs.find(codec => codec.mimeType === 'video/VP8') ||
          params.codecs.find(codec => /^video\/(?:H264|VP9|AV1)$/i.test(codec.mimeType));
        if (!codec || !params.encodings[0]) throw Error('没有可用的兼容视频编码');
        params.encodings[0].codec = codec;
        await sender.setParameters(params);
      } catch (error) {
        console.warn('HEVC 视频轨回退失败', error.message);
        if (this.phase === phase && phase.connected && this.native.compatibilityFrame) {
          await this.switchDisplay(phase, this.displayIndex, true, true);
        }
      }
      void this.startHevc(phase);
    }

    setClipboardViewing(viewOnly) {
      this.clipboardViewOnly = viewOnly;
      if (this.role === 'controller') this.phase?.clipboard?.setEnabled(!viewOnly);
      if (this.role === 'controller' && this.control && this.clipboardSupported && this.phase?.controlChannel?.readyState === 'open')
        this.phase.controlChannel.send(JSON.stringify({ type: 'clipboard-watch', enabled: !viewOnly }));
    }

    watchClipboard(phase, enabled) {
      clearTimeout(phase.clipboardTimer);
      const version = phase.clipboardVersion = (phase.clipboardVersion || 0) + 1;
      if (!enabled) return;
      let previous;
      const sample = async () => {
        const update = await this.native.readHostClipboard(previous).catch(() => null);
        if (this.closed || this.phase !== phase || !phase.connected || phase.clipboardVersion !== version ||
            phase.controlChannel.readyState !== 'open') return;
        if (update && phase.controlChannel.bufferedAmount < 65536) {
          if (update.text && update.text !== phase.pastedText)
            phase.controlChannel.send(JSON.stringify({ type: 'clipboard-copy', text: update.text }));
          if (update.revision !== previous) phase.pastedText = null;
          previous = update.revision;
        }
        phase.clipboardTimer = setTimeout(sample, 180);
      };
      void sample();
    }

    connectionChanged(phase) {
      if (this.closed || this.phase !== phase) return;
      const { connectionState } = phase.pc;
      if (connectionState === 'connected' && phase.controlChannel?.readyState !== 'closed') {
        if (phase.connected) clearTimeout(phase.timer);
        this.markConnected(phase);
        return;
      }
      if (phase.connected) {
        phase.connected = false;
        this.routeDeadline ||= Date.now() + 60000;
        this.clearMoves(phase);
        this.resetInput();
        this.notify('interrupted', 'direct');
        clearTimeout(phase.timer);
        phase.timer = setTimeout(() => this.routeTimeout(phase), DIRECT_TIMEOUT);
        if (this.peerCanReconnect) phase.retryTimer = setTimeout(() => {
          if (!phase.connected) void this.reconnectPeer(phase).catch(() => this.routeTimeout(this.phase));
        }, connectionState === 'failed' ? 0 : RECONNECT_DELAY);
      }
      if (!phase.wasConnected && (connectionState === 'failed' || phase.controlChannel?.readyState === 'closed')) {
        this.routeTimeout(phase);
      }
    }

    async reconnectPeer(phase) {
      if (this.closed || this.phase !== phase || !this.everConnected || !this.peerCanReconnect ||
          this.resumeDeadline || this.socket?.readyState !== WebSocket.OPEN) return;
      if (this.role === 'controller') {
        await this.send({ type: 'reconnect', epoch: phase.epoch });
        return;
      }
      this.dropPeer(phase);
      await this.offer(phase.epoch + 1);
    }

    routeTimeout(phase) {
      if (this.closed || this.phase !== phase) return;
      if (this.everConnected && this.peerCanReconnect && this.routeDeadline > Date.now()) {
        clearTimeout(phase.timer);
        phase.timer = setTimeout(() => this.routeTimeout(phase), 5000);
        if (!phase.connected) void this.reconnectPeer(phase).catch(() => {});
        return;
      }
      this.fail(phase.wasConnected || phase.epoch > 1 ? '远程画面连接中断，请重新发起连接。' : P2P_ERROR);
    }

    sendInput(input) {
      const phase = this.phase;
      if (this.closed || this.role !== 'controller' || !this.control || !this.phase?.connected || this.displayPending || phase.desktopPending) return;
      const channel = this.phase.controlChannel;
      if (channel?.readyState !== 'open') return;
      if (input.action === 'move') {
        phase.latestMove = input;
        const elapsed = performance.now() - (phase.moveTime ?? -Infinity);
        if (elapsed >= 8) this.flushMove(phase);
        else if (!phase.moveTimer) phase.moveTimer = setTimeout(() => this.flushMove(phase), 8 - elapsed);
        return;
      }
      if (input.action === 'tap' && !this.timedTap) {
        const { x, y } = input;
        this.sendInput({ action: 'down', x, y, button: 0 });
        this.sendInput({ action: 'up', x, y, button: 0 });
        return;
      }
      if (input.action === 'touchMove' && channel.bufferedAmount > 16384) return;
      if (channel.bufferedAmount > 65536) {
        if (!phase.inputCongested) {
          this.clearMoves(phase);
          try { channel.send(JSON.stringify({ action: 'reset', barrier: ++phase.pointerBarrier })); } catch { /* Closing. */ }
        }
        phase.inputCongested = true;
        return;
      }
      phase.inputCongested = false;
      // A button, scroll, or reset carries its own position or cancels pending movement.
      if (pointerBarriers.has(input.action)) {
        this.clearMoves(phase);
        input = { ...input, barrier: ++phase.pointerBarrier };
      }
      try { channel.send(JSON.stringify(input)); } catch { /* Connection is closing. */ }
    }

    clearMoves(phase) {
      clearTimeout(phase.moveTimer);
      clearTimeout(phase.settleTimer);
      phase.moveTimer = null;
      phase.latestMove = null;
    }

    flushMove(phase) {
      clearTimeout(phase.moveTimer);
      phase.moveTimer = null;
      const input = phase.latestMove;
      if (!input || this.closed || this.phase !== phase || !phase.connected || this.displayPending) return;
      phase.latestMove = null;
      phase.moveTime = performance.now();
      const fast = phase.pointerChannel?.readyState === 'open';
      const channel = fast ? phase.pointerChannel : phase.controlChannel;
      const packet = JSON.stringify({ ...input, seq: ++phase.pointerSeq, barrier: phase.pointerBarrier });
      try {
        if (channel.readyState === 'open' && channel.bufferedAmount < 4096) channel.send(packet);
        else if (!fast) return;
      } catch { return; }
      if (fast) {
        clearTimeout(phase.settleTimer);
        phase.settleTimer = setTimeout(() => {
          if (this.phase === phase && phase.connected && !this.displayPending && phase.controlChannel.readyState === 'open') {
            try { phase.controlChannel.send(packet); } catch { /* Session ended. */ }
          }
        }, 48);
      }
    }

    setViewerQuality(bitrate, framerate, resolution) {
      const channel = this.phase?.controlChannel;
      if (this.closed || this.role !== 'controller' || !this.viewerOptions || !this.phase?.connected ||
          channel?.readyState !== 'open') return false;
      try { channel.send(JSON.stringify({ type: 'video-quality', bitrate, framerate, resolution })); return true; }
      catch { return false; }
    }

    requestVirtualDesktop(action, index) {
      const phase = this.phase;
      const channel = phase?.controlChannel;
      if (this.role !== 'controller' || !this.desktopTabs || !phase?.connected || phase.desktopPending ||
          channel?.readyState !== 'open' || !['new', 'switch', 'close'].includes(action)) return false;
      const revision = action === 'close' ? this.virtualDesktops?.revision : undefined;
      if (action === 'close' && (!revision || this.virtualDesktops.count <= 1)) return false;
      const id = (phase.desktopRequestId || 0) + 1;
      try { channel.send(JSON.stringify({ type: 'virtual-desktop', action, index, id, revision })); }
      catch { return false; }
      phase.desktopRequestId = id;
      this.clearMoves(phase);
      phase.desktopPending = true;
      phase.desktopTimeout = setTimeout(() => {
        phase.desktopPending = false;
        this.notify('virtual-desktop', { ok: false, action });
      }, action === 'close' ? 12000 : 8000);
      phase.desktopOperation = action;
      return true;
    }

    async reportVirtualDesktops(phase, action = 'state', index, id, revision) {
      const operation = action !== 'state';
      if (this.phase !== phase || !phase.connected || phase.desktopAction || (!operation && phase.desktopReading)) return;
      if (operation) phase.desktopAction = true;
      else phase.desktopReading = true;
      const state = await this.native.virtualDesktop(action, index, revision).catch(() => null);
      if (operation) phase.desktopAction = false;
      else phase.desktopReading = false;
      if (this.phase !== phase || !phase.connected || phase.controlChannel?.readyState !== 'open' ||
          (!operation && (phase.desktopAction || !state?.ok))) return;
      const current = state ?? phase.desktopState ?? { count: 1, index: 0 };
      if (!operation && current.count === phase.desktopState?.count && current.index === phase.desktopState.index &&
          current.revision === phase.desktopState.revision) return;
      phase.desktopState = current;
      try {
        phase.controlChannel.send(JSON.stringify({ type: 'virtual-desktop-state', count: current.count,
          index: current.index, revision: current.revision, id, ok: state?.ok === true }));
      } catch { /* The session has ended. */ }
    }

    async reportPrivacy(phase) {
      if (!this.appLaunchAllowed || !this.native.privacyState) return;
      const enabled = await this.native.privacyState();
      if (this.phase === phase && phase.controlChannel?.readyState === 'open')
        phase.controlChannel.send(JSON.stringify({ type: 'privacy-state', enabled }));
    }

    screenMode(mode) {
      const channel = this.phase?.controlChannel;
      if (!this.screenModes || !this.phase?.connected || channel?.readyState !== 'open') return false;
      try { channel.send(JSON.stringify({ type: 'screen-mode', mode })); return true; }
      catch { return false; }
    }

    async applyScreenMode(phase, mode) {
      if (!this.appLaunchAllowed || !this.native.screenMode ||
          !['virtual', 'virtual-off', 'super', 'super-off', 'privacy', 'privacy-off', 'normal'].includes(mode)) return;
      const sendResult = result => {
        if (this.phase !== phase || this.closed || phase.controlChannel?.readyState !== 'open') return;
        try {
          phase.controlChannel.send(JSON.stringify({ type: 'screen-mode-result', mode, index: this.displayIndex,
            ok: result.ok === true, error: result.error, virtualActive: this.virtualActive === true, superActive: this.superActive === true }));
        } catch { /* The session has ended. */ }
      };
      if (phase.screenBusy || phase.switchingDisplay || phase.adjustingQuality) {
        sendResult({ ok: false, error: '显示设置正在切换，请稍后重试。' });
        return;
      }
      phase.screenBusy = true;
      const callMode = async action => {
        const result = await this.native.screenMode(action);
        if (this.phase !== phase || this.closed) return null;
        if (typeof result.virtualActive === 'boolean') this.virtualActive = result.virtualActive;
        if (typeof result.superActive === 'boolean') this.superActive = result.superActive;
        if (Number.isInteger(result.count) && result.count >= 1 && result.count <= 16 && result.count !== this.displayCount) {
          this.displayCount = result.count;
          phase.controlChannel.send(JSON.stringify({ type: 'display-count', displays: result.count }));
        }
        if (Number.isInteger(result.current) && result.current >= -1 && result.current < this.displayCount) this.displayIndex = result.current;
        return result;
      };
      const captureTarget = async (index, refresh = false, quality) => {
        if (!refresh && index >= 0 && this.displayIndex === index &&
            this.stream?.getVideoTracks()[0]?.readyState === 'live') return true;
        return this.switchDisplay(phase, index, true, false, quality);
      };
      let result = { ok: false };
      try {
        result = await callMode(mode);
        if (!result?.ok) return;
        const restoreQuality = this.superActive ? null : this.qualityBeforeSuper;
        const previousQuality = this.videoQuality;
        if (restoreQuality) this.videoQuality = restoreQuality;
        if (!await captureTarget(result.index, Boolean(restoreQuality), restoreQuality)) {
          this.videoQuality = previousQuality;
          result = { ok: false, error: '无法切换到目标显示器。' };
          return;
        }
        if (restoreQuality) {
          await this.updateVideoQuality(phase, restoreQuality, true);
          this.qualityBeforeSuper = null;
        }
        if (mode === 'virtual-off') result = await callMode('virtual-off-commit');
        if (mode === 'super') {
          result = await callMode('super-active');
          if (!result?.ok) return;
          this.qualityBeforeSuper ??= this.videoQuality ?? FlashSession.defaultVideoQuality;
          const superQuality = { bitrate: 0, framerate: 60, resolution: 2160 };
          this.videoQuality = superQuality;
          if (!await captureTarget(result.index, true, superQuality)) {
            const restored = await callMode('super-off');
            if (!this.superActive) {
              this.videoQuality = this.qualityBeforeSuper;
              if (restored?.ok) await captureTarget(restored.index, true, this.videoQuality);
              this.qualityBeforeSuper = null;
            }
            result = { ok: false, error: '无法采集超级屏画面。' };
            return;
          }
          await this.updateVideoQuality(phase, superQuality, true);
        }
      } catch { result = { ok: false, error: '显示模式切换失败。' }; }
      finally {
        phase.screenBusy = false;
        if (result) sendResult(result);
        this.flushVideoQuality(phase);
        await this.reportPrivacy(phase).catch(() => {});
        if (!this.closed && this.stream?.getVideoTracks()[0]?.readyState === 'ended') this.close('显示模式改变后无法恢复采集。');
      }
    }

    requestPower(action) {
      const channel = this.phase?.controlChannel;
      if (this.role !== 'controller' || !this.powerAllowed || !this.phase?.connected || channel?.readyState !== 'open' ||
          !['restart', 'shutdown'].includes(action)) return false;
      try { channel.send(JSON.stringify({ type: 'device-power', action })); return true; }
      catch { return false; }
    }

    launchApp(id) {
      const channel = this.phase?.controlChannel;
      if (this.role !== 'controller' || !this.appLaunchAllowed || !this.phase?.connected ||
          channel?.readyState !== 'open' || this.appLaunch || typeof id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(id)) {
        return Promise.resolve(false);
      }
      const requestId = crypto.randomUUID();
      return new Promise(resolve => {
        const timer = setTimeout(() => this.appLaunch?.finish(false), 26_000);
        this.appLaunch = { requestId, finish: ok => {
          clearTimeout(timer);
          this.appLaunch = undefined;
          resolve(ok);
        } };
        try { channel.send(JSON.stringify({ type: 'launch-app', id, requestId })); }
        catch { this.appLaunch.finish(false); }
      });
    }

    async applyAppLaunch(phase, { id, requestId }) {
      if (!this.appLaunchAllowed || phase.appLaunching || typeof id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(id) ||
          typeof requestId !== 'string' || !/^[a-f\d-]{36}$/.test(requestId)) return;
      phase.appLaunching = true;
      let ok = false;
      try {
        await phase.shareReady;
        if (this.phase === phase && phase.connected && !this.closed) ok = await this.native.launchRemoteApp(id) === true;
      }
      catch { /* The Windows host can decline or end sharing before opening the app. */ }
      finally {
        phase.appLaunching = false;
        if (this.phase === phase && phase.connected && phase.controlChannel.readyState === 'open') {
          try { phase.controlChannel.send(JSON.stringify({ type: 'app-launch-result', requestId, ok })); }
          catch { /* The session has ended. */ }
        }
      }
    }

    async applyPower(phase, action) {
      if (!this.powerAllowed || phase.powerInFlight || !['restart', 'shutdown'].includes(action)) return;
      phase.powerInFlight = true;
      let ok = false;
      try { ok = await this.native.devicePower(action); }
      catch { /* Windows can block the action in the current session. */ }
      if (!ok) phase.powerInFlight = false;
      try { phase.controlChannel.send(JSON.stringify({ type: 'power-result', ok })); }
      catch { /* A successful shutdown can close the connection immediately. */ }
    }

    selectDisplay(index) {
      const channel = this.phase?.controlChannel;
      if (this.role !== 'controller' || !this.phase?.connected || channel?.readyState !== 'open' ||
          this.displayPending || index === this.displayIndex || index < 0 || index >= this.displayCount) return false;
      try { channel.send(JSON.stringify({ type: 'select-display', index })); }
      catch { return false; }
      this.displayPending = true;
      this.displayTimeout = setTimeout(() => this.fail('切换远程显示器超时。'), 10000);
      return true;
    }

    async switchDisplay(phase, index, refresh = false, compatibility = false, qualityOverride) {
      if (!this.native.prepareDisplay || !Number.isInteger(index) || index < 0 || index >= this.displayCount ||
          phase.switchingDisplay || (phase.adjustingQuality && !qualityOverride)) return false;
      phase.switchingDisplay = true;
      phase.refreshingSameDisplay = refresh && index === this.displayIndex;
      let replacement;
      let prepared = false;
      let swapped = false;
      let ok = false;
      const sender = phase.pc.getSenders().find(item => item.track?.kind === 'video');
      const quality = qualityOverride ?? this.videoQuality;
      try {
        if (sender && (refresh || index !== this.displayIndex)) {
          phase.hevc?.close();
          await phase.hevcSwitch;
          const sourceId = await this.native.prepareDisplay(index, compatibility);
          prepared = Boolean(sourceId);
          if (prepared) {
            replacement = compatibility ? await this.captureCompatibilityVideo(sourceId) :
              await this.captureVideo(sourceId, false, quality);
            if (this.closed || this.phase !== phase) return;
            const track = replacement.getVideoTracks()[0];
            track.contentHint = 'detail';
            if (quality && !this.compatibilityTracks?.has(track)) await track.applyConstraints(videoConstraints(quality));
            await sender.replaceTrack(track);
            swapped = true;
            await this.native.finishDisplay(true);
            track.addEventListener('ended', this.screenTrackEnded, { once: true });
            const previous = this.stream.getVideoTracks()[0];
            this.stream.removeTrack(previous);
            this.stream.addTrack(track);
            previous.stop();
            this.displayIndex = index;
            if (phase.controlChannel?.readyState === 'open') {
              try { phase.controlChannel.send(JSON.stringify({ type: 'capture-state', ...this.captureState(track) })); }
              catch { /* The session has ended. */ }
            }
          }
        }
        ok = this.displayIndex === index;
      } catch {
        if (prepared) await this.native.finishDisplay(false).catch(() => {});
        if (swapped && !this.closed) {
          const previous = this.stream?.getVideoTracks()[0];
          if (previous?.readyState === 'live') {
            try { await sender.replaceTrack(previous); } catch { this.fail('无法恢复远程显示器。'); }
          } else this.fail('远程显示器已断开。');
        }
      } finally {
        phase.switchingDisplay = false;
        phase.refreshingSameDisplay = false;
        if (!phase.adjustingQuality && this.peerHevc) void this.startHevc(phase);
        this.flushVideoQuality(phase);
        if (!ok) replacement?.getTracks().forEach(track => track.stop());
        if (!qualityOverride) {
          try { phase.controlChannel.send(JSON.stringify({ type: 'display-result', ok, index: this.displayIndex })); }
          catch { /* The session has ended. */ }
        }
      }
      return ok && swapped;
    }

    flushVideoQuality(phase) {
      if (this.phase !== phase || !phase.connected || phase.screenBusy || phase.adjustingQuality || phase.switchingDisplay || !phase.pendingQuality) return;
      const request = phase.pendingQuality;
      phase.pendingQuality = null;
      void this.updateVideoQuality(phase, request);
    }

    async updateVideoQuality(phase, message, duringScreenMode = false) {
      const { bitrate, framerate, resolution } = message;
      if (![0, 8, 14, 30].includes(bitrate) || ![15, 30, 60, 90, 120, 144].includes(framerate) ||
          resolution !== undefined && !resolutionWidths.has(resolution)) return;
      if (phase.adjustingQuality || phase.switchingDisplay || (phase.screenBusy && !duringScreenMode)) { phase.pendingQuality = message; return; }
      const sender = phase.pc.getSenders().find(item => item.track?.kind === 'video');
      if (!sender) return;
      phase.adjustingQuality = true;
      let ok = false;
      try {
        phase.hevc?.close();
        await phase.hevcSwitch;
        if (resolution > 1080 && this.acceleratedTracks?.has(sender.track)) {
          // Keep the existing native high-resolution route when leaving the faster I420 capture range.
          if (!await this.switchDisplay(phase, this.displayIndex, true, false, message)) return;
        } else if (!this.compatibilityTracks?.has(sender.track)) await sender.track.applyConstraints(videoConstraints(message));
        await setVideoEncoderLimits(sender, message);
        this.videoQuality = { bitrate, resolution, framerate };
        ok = true;
      } catch { /* The capture or encoder may reject the requested limits. */ }
      finally {
        phase.adjustingQuality = false;
        if (this.peerHevc) void this.startHevc(phase);
        if (phase.controlChannel.readyState === 'open') {
          try {
            const { width, height, frameRate } = sender.track.getSettings();
            phase.controlChannel.send(JSON.stringify({ type: 'quality-result', ok, fps: frameRate || 0, width, height, framerate, resolution, bitrate }));
          } catch { /* The session has ended. */ }
        }
        this.flushVideoQuality(phase);
      }
    }

    receiveControl(phase, data, pointerOnly = false) {
      if (this.phase !== phase || !phase.connected || typeof data !== 'string' || data.length > 50000) return;
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (!pointerOnly && message?.type === 'route-query' && phase.network) {
        if (!phase.endpointReply || performance.now() - phase.endpointReply > 1000) {
          phase.endpointReply = performance.now();
          void phase.pc.getStats().then(report => {
            if (this.phase !== phase || phase.controlChannel.readyState !== 'open') return;
            const transport = [...report.values()].find(row => row.type === 'transport' && row.selectedCandidatePairId);
            const pair = transport && report.get(transport.selectedCandidatePairId);
            const local = pair && report.get(pair.localCandidateId), remote = pair && report.get(pair.remoteCandidateId);
            if (local?.protocol === 'udp' && phase.network.local.includes(local.address) && remote?.port)
              phase.controlChannel.send(JSON.stringify({ type: 'route-endpoint', address: local.address, port: local.port, peerPort: remote.port }));
          }).catch(() => {});
        }
        return;
      }
      if (!pointerOnly && message?.type === 'route-endpoint' && phase.network && typeof message.address === 'string' &&
          Object.hasOwn(phase.network.matches, message.address) && Number.isInteger(message.port) && Number.isInteger(message.peerPort)) {
        phase.peerEndpoint = { address: message.address, port: message.port, peerPort: message.peerPort, time: performance.now() };
        return;
      }
      if (!pointerOnly && message?.type === 'session-ended') {
        this.close('对方已退出会话。');
        return;
      }
      if (!pointerOnly && this.control && this.clipboardSupported) {
        if (message?.type === 'clipboard-watch' && this.role === 'host') {
          if (this.clipboardBridge) {
            phase.clipboardEnabled = message.enabled === true;
            phase.clipboard?.setEnabled(phase.clipboardEnabled);
          } else this.watchClipboard(phase, message.enabled === true);
          return;
        }
        if (this.clipboardBridge && typeof message?.type === 'string' && message.type.startsWith('clipboard-')) {
          phase.clipboard?.control(message);
          return;
        }
        if ((message?.type === 'clipboard-copy' && this.role === 'controller' && !this.clipboardViewOnly) ||
            (message?.type === 'clipboard-paste' && this.role === 'host')) {
          if (typeof message.text === 'string' && message.text.length <= 8192) {
            if (this.role === 'host') phase.pastedText = message.text;
            void this.native.receiveClipboard(message.text, this.role === 'host').catch(() => {});
          }
          return;
        }
      }
      if (data.length > 1600) return;
      if (pointerOnly && (this.role !== 'host' || message?.action !== 'move' || !Number.isSafeInteger(message.seq))) return;
      if (this.role === 'controller') {
        if (message?.type === 'virtual-desktop-state' && this.desktopTabs &&
            Number.isInteger(message.count) && message.count >= 1 && message.count <= 1024 &&
            Number.isInteger(message.index) && message.index >= -1 && message.index < message.count) {
          const revision = typeof message.revision === 'string' && /^[A-F0-9]{64}$/.test(message.revision)
            ? message.revision : undefined;
          this.virtualDesktops = { count: message.count, index: message.index, revision };
          const finished = phase.desktopPending && message.id === phase.desktopRequestId;
          if (finished) {
            clearTimeout(phase.desktopTimeout);
            phase.desktopPending = false;
          }
          this.notify('virtual-desktop', finished ? { ok: message.ok === true, action: phase.desktopOperation } : {});
          return;
        }
        if (message?.type === 'capture-state' && this.captureMode === 'video' &&
            ['native', 'compatibility', 'dxgi'].includes(message.capturePath)) {
          this.setCaptureState(message);
          this.notify('capture-state');
          return;
        }
        if (this.viewerOptions && message?.type === 'quality-result' && Number.isFinite(message.fps)) {
          this.notify('quality', { ok: message.ok === true, fps: Math.round(message.fps), width: message.width, height: message.height,
            resolution: message.resolution, framerate: message.framerate, bitrate: message.bitrate });
        }
        if ((this.displayPending || this.screenModes) && message?.type === 'display-result' && Number.isInteger(message.index) &&
            message.index >= 0 && message.index < this.displayCount) {
          clearTimeout(this.displayTimeout);
          this.displayPending = false;
          this.displayIndex = message.index;
          this.notify('display', { ok: message.ok === true, index: this.displayIndex });
        }
        if (this.screenModes && message?.type === 'privacy-state' && typeof message.enabled === 'boolean') {
          this.privacyEnabled = message.enabled;
          this.notify('privacy-state', message.enabled);
        }
        if (this.screenModes && message?.type === 'display-count' && Number.isInteger(message.displays) && message.displays >= 1 && message.displays <= 16)
          this.displayCount = message.displays;
        if (this.screenModes && message?.type === 'screen-mode-result') {
          if (Number.isInteger(message.index) && message.index >= 0 && message.index < this.displayCount) this.displayIndex = message.index;
          if (typeof message.virtualActive === 'boolean') this.virtualActive = message.virtualActive;
          if (typeof message.superActive === 'boolean') this.superActive = message.superActive;
          this.notify('screen-mode', { mode: message.mode, ok: message.ok === true,
            error: String(message.error || '').slice(0, 60), index: this.displayIndex });
        }
        if (this.powerAllowed && message?.type === 'power-result') this.notify('power', message.ok === true);
        if (message?.type === 'app-launch-result' && this.appLaunch?.requestId === message.requestId) {
          this.appLaunch.finish(message.ok === true);
        }
        return;
      }
      if (message?.type === 'screen-mode') { void this.applyScreenMode(phase, message.mode); return; }
      if (message?.type === 'device-power') { void this.applyPower(phase, message.action); return; }
      if (message?.type === 'launch-app') { void this.applyAppLaunch(phase, message); return; }
      if (message?.type === 'refresh-video') {
        const missingFirstFrame = message.reason === 'no-first-frame' && this.peerCaptureState;
        if (missingFirstFrame && phase.rtpHevc && !phase.hevcRtpFailed && phase.videoSender &&
            !phase.screenBusy && !phase.switchingDisplay && !phase.adjustingQuality) {
          void this.recoverHevcRtp(phase);
          return;
        }
        if ((this.control || missingFirstFrame) && this.native.compatibilityFrame &&
            !phase.screenBusy && !phase.switchingDisplay && !phase.adjustingQuality &&
            (!phase.lastVideoRefresh || performance.now() - phase.lastVideoRefresh > 10000)) {
          phase.lastVideoRefresh = performance.now();
          void this.switchDisplay(phase, this.displayIndex, true, true);
        }
        return;
      }
      if (message?.type === 'select-display') {
        if (phase.screenBusy || phase.adjustingQuality || phase.switchingDisplay) {
          try { phase.controlChannel.send(JSON.stringify({ type: 'display-result', ok: false, index: this.displayIndex })); }
          catch { /* The session has ended. */ }
        } else void this.switchDisplay(phase, message.index);
        return;
      }
      if (message?.type === 'video-quality' && this.native.platform === 'windows') {
        void this.updateVideoQuality(phase, message);
        return;
      }
      if (message?.type === 'virtual-desktop' && this.control && this.desktopTabs &&
          Number.isSafeInteger(message.id) && message.id > 0 &&
          (message.action === 'new' || (message.action === 'switch' && Number.isInteger(message.index) &&
           message.index >= 0 && message.index < (phase.desktopState?.count ?? 1)) ||
           (message.action === 'close' && Number.isInteger(message.index) && message.index >= 0 && message.index < 1024 &&
            typeof message.revision === 'string' && /^[A-F0-9]{64}$/.test(message.revision)))) {
        void this.reportVirtualDesktops(phase, message.action, message.index, message.id, message.revision);
        return;
      }
      if (!this.control || phase.desktopAction || (phase.switchingDisplay && !phase.refreshingSameDisplay)) return;
      if (message?.action === 'move' && Number.isSafeInteger(message.seq)) {
        if (message.seq <= phase.pointerSeq || message.barrier !== phase.pointerBarrier) return;
        phase.pointerSeq = message.seq;
      } else if (!pointerOnly && Number.isSafeInteger(message?.barrier) && pointerBarriers.has(message.action)) {
        phase.pointerBarrier = message.barrier;
      }
      const now = performance.now();
      if (!phase.inputTime || now - phase.inputTime >= 1000) { phase.inputTime = now; phase.inputCount = 0; }
      if (++phase.inputCount > 250) {
        if (phase.inputCount === 251) this.resetInput();
        return;
      }
      try {
        const input = parseInput(message);
        if (!input || ((input.action.startsWith('key') || input.action === 'text') && !this.native.capabilities.keyboard) ||
            (input.action.startsWith('touch') && !this.native.capabilities.touch)) return;
        Promise.resolve(this.native.input(input)).catch(() => {});
      } catch { /* Invalid or stale input is discarded. */ }
    }

    resetInput() {
      if (this.role === 'host' && this.control) Promise.resolve(this.native.input({ action: 'reset' })).catch(() => {});
    }

    sendFrame() {
      const phase = this.phase;
      const channel = phase?.frameChannel;
      const frame = this.lastFrame;
      if (this.role !== 'host' || !phase?.connected || channel?.readyState !== 'open' || channel.bufferedAmount > 96000 || !frame) return;
      let source;
      try { source = atob(frame); } catch { return; }
      if (!source.length || source.length > FRAME_LIMIT) return;
      const id = phase.frameId = (phase.frameId || 0) + 1;
      const count = Math.ceil(source.length / FRAME_CHUNK);
      for (let part = 0; part < count; part++) {
        const offset = part * FRAME_CHUNK;
        const length = Math.min(FRAME_CHUNK, source.length - offset);
        const bytes = new Uint8Array(length + FRAME_HEADER);
        const header = new DataView(bytes.buffer);
        header.setUint32(0, id);
        header.setUint16(4, part);
        header.setUint16(6, count);
        header.setUint32(8, source.length);
        for (let i = 0; i < length; i++) bytes[i + FRAME_HEADER] = source.charCodeAt(offset + i);
        try { channel.send(bytes); } catch { return; }
      }
    }

    receiveFrame(phase, data) {
      if (this.phase !== phase || this.role !== 'controller' || !(data instanceof ArrayBuffer) || data.byteLength <= FRAME_HEADER) return;
      const header = new DataView(data);
      const id = header.getUint32(0);
      const part = header.getUint16(4);
      const count = header.getUint16(6);
      const length = header.getUint32(8);
      const offset = part * FRAME_CHUNK;
      if (!id || length > FRAME_LIMIT || count !== Math.ceil(length / FRAME_CHUNK) || part >= count || data.byteLength !== FRAME_HEADER + Math.min(FRAME_CHUNK, length - offset) || id <= (phase.drawnId || 0)) return;
      let frame = phase.frame;
      if (!frame || id > frame.id) frame = phase.frame = { id, length, parts: new Set(), bytes: new Uint8Array(length) };
      if (id !== frame.id || length !== frame.length || frame.parts.has(part)) return;
      frame.bytes.set(new Uint8Array(data, FRAME_HEADER), offset);
      frame.parts.add(part);
      if (frame.parts.size === count) {
        phase.drawnId = id;
        phase.frame = null;
        this.notify('frame', new Blob([frame.bytes], { type: 'image/jpeg' }));
      }
    }

    dropPeer(phase) {
      if (!phase) return;
      clearTimeout(phase.fallbackTimer);
      clearTimeout(phase.timer);
      clearTimeout(phase.retryTimer);
      phase.connected = false;
      phase.hevc?.close();
      this.clearMoves(phase);
      clearTimeout(phase.clipboardTimer);
      phase.clipboard?.setEnabled(false);
      clearInterval(phase.desktopTimer);
      clearTimeout(phase.desktopTimeout);
      phase.terminal?.close();
      phase.pc.close();
      this.resetInput();
    }

    fail(message) { this.close(message, true); }

    close(message, error = false) {
      if (this.closed) return;
      this.closed = true;
      clearTimeout(this.resumeDeadline);
      clearTimeout(this.resumeRetry);
      if (this.phase?.controlChannel?.readyState === 'open') {
        try { this.phase.controlChannel.send(JSON.stringify({ type: 'session-ended' })); } catch { /* Already closing. */ }
      }
      this.stopSystemAudio?.();
      this.preparedPeer?.close();
      this.preparedPeer = null;
      this.appLaunch?.finish(false);
      clearTimeout(this.openTimer);
      clearTimeout(this.approvalTimer);
      clearTimeout(this.displayTimeout);
      this.socket?.close();
      this.dropPeer(this.phase);
      this.phase = null;
      this.lastFrame = null;
      this.stream?.getTracks().forEach(track => track.stop());
      if (this.captureStarted) {
        this.nativeStop?.();
        window.removeEventListener('flash-frame', this.frameListener);
        window.removeEventListener('flash-capture-ended', this.captureEndedListener);
        Promise.resolve(this.native.stopCapture()).catch(() => {});
      }
      this.notify('closed', { message, error });
    }
  }

  globalThis.FlashSession = FlashSession;
  globalThis.FlashServer = Object.freeze({ parseServer });
})();
