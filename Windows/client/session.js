(() => {
  const DIRECT_TIMEOUT = 20000;
  const FRAME_CHUNK = 12000;
  const FRAME_LIMIT = 220 * 1024;
  const FRAME_HEADER = 12;
  const SERVER_TIMEOUT = 15000;
  const RECONNECT_DELAY = 4500;
  const defaultCaptureResolution = 1080;
  const defaultCaptureRate = 60;
  const scrollInputInterval = 12;
  const scrollActiveMs = 750;
  const scrollVideoSampleMs = 200;
  const desktopVideoSampleMs = 250;
  const desktopCadenceBackoffMs = 600;
  const desktopCadenceRecoveryMs = 750;
  const resolutionWidths = new Map([[480, 854], [720, 1280], [1080, 1920], [1440, 2560], [2160, 3840]]);
  const automaticResolutions = [2160, 1080, 720];
  const captureSourceSizes = new WeakMap();
  const gpuRequests = new Map();
  let nextGpuRequest = 0;
  let nextGpuOwner = 0;
  if (typeof window !== 'undefined' && window.flashNative?.gpuFrame) {
    window.addEventListener('message', event => {
      if (event.source !== window || event.origin !== window.origin || event.data?.type !== 'flash-gpu-frame') return;
      const { token, frame } = event.data;
      if (!(frame instanceof VideoFrame)) return;
      const request = gpuRequests.get(token);
      if (request) request(frame);
      else frame.close();
    });
  }

  async function readGpuFrame(native, source, owner, resolution, rate, allowUnchanged, timestamp, cursor) {
    const token = ++nextGpuRequest;
    let timer, received, transferred, expired = false;
    const ready = new Promise(resolve => {
      timer = setTimeout(() => { expired = true; resolve(null); }, 2000);
      gpuRequests.set(token, frame => {
        if (expired || received) frame.close();
        else { received = frame; resolve(frame); }
      });
    });
    try {
      const result = await native.gpuFrame(source, owner, resolution, rate, allowUnchanged, token, timestamp, cursor);
      if (result === 'idle') return { unchanged: true };
      if (result !== 'frame') return null;
      transferred = await ready;
      return transferred ? { gpuFrame: transferred, accelerated: true } : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      gpuRequests.delete(token);
      if (received && received !== transferred) received.close();
    }
  }

  function videoBitrate({ bitrate, framerate, resolution }, track) {
    if (bitrate) return bitrate * 1000000;
    const height = resolution || track.getSettings().height || defaultCaptureResolution;
    const width = resolutionWidths.get(height) || Math.round(height * 16 / 9);
    return Math.min(80000000, Math.max(1000000, Math.round(width * height * (framerate || defaultCaptureRate) * 0.085)));
  }

  function videoBitrateCeiling(phase, quality, track) {
    const resolution = quality.resolution === 0 ? automaticResolutionLimit(track) : quality.resolution;
    if (!phase.interactiveWan) return videoBitrate({ ...quality, resolution }, track);
    const suitable = videoBitrate({ resolution, bitrate: 0, framerate: Math.min(defaultCaptureRate, quality.framerate || defaultCaptureRate) }, track);
    return quality.bitrate ? Math.min(quality.bitrate * 1000000, suitable) : suitable;
  }

  function updateVideoSender(phase, update) {
    const sender = phase.videoSender;
    const pending = (phase.senderUpdates ?? Promise.resolve()).catch(() => {}).then(() => {
      if (!sender?.track || phase.pc.signalingState === 'closed') return false;
      const parameters = sender.getParameters();
      if (!parameters.encodings?.length || update(parameters, sender.track) === false) return false;
      return sender.setParameters(parameters).then(() => true);
    });
    phase.senderUpdates = pending;
    return pending;
  }

  function automaticResolutionLimit(track) {
    return automaticResolutionForSize(captureSourceSizes.get(track) ?? track.getSettings());
  }

  function automaticResolutionForSize({ width, height } = {}) {
    if (!(width > 0 && height > 0)) return defaultCaptureResolution;
    const shortEdge = Math.min(width, height), longEdge = Math.max(width, height);
    if (shortEdge >= 2160 && longEdge >= 3840) return 2160;
    return shortEdge >= 1080 ? 1080 : 720;
  }

  function videoBitsPerFrame(track, resolution) {
    const maxWidth = resolutionWidths.get(resolution);
    const { width, height } = captureSourceSizes.get(track) ?? track.getSettings();
    if (!(width > 0 && height > 0)) return maxWidth * resolution * 0.04;
    const scale = Math.min(1, maxWidth / Math.max(width, height), resolution / Math.min(width, height));
    return width * height * scale * scale * 0.04;
  }

  function automaticFrameRate(track, bitrate, resolution, observedBitsPerFrame) {
    const fullPictureBudget = videoBitsPerFrame(track, resolution);
    // Leave room for a change in scene complexity. A small moving region need not
    // pay the full-screen estimate on every frame.
    const bitsPerFrame = observedBitsPerFrame > 0
      ? Math.min(fullPictureBudget, Math.max(fullPictureBudget / 4, observedBitsPerFrame * 2)) : fullPictureBudget;
    return [60, 30, 15].find(rate => bitrate >= bitsPerFrame * rate) ?? 15;
  }

  function averageVideoDelay(inbound, previous, total, count, minimumFrames = 5) {
    const frames = inbound[count] - previous[count];
    const delay = (inbound[total] - previous[total]) * 1000 / frames;
    return frames >= minimumFrames && Number.isFinite(delay) && delay >= 0 ? Math.min(2000, Math.round(delay)) : undefined;
  }

  function setVideoEncoderLimits(phase, quality, cap = Infinity, current = () => true, automaticRate = defaultCaptureRate) {
    return updateVideoSender(phase, (parameters, track) => {
      if (!current()) return false;
      // Capture chooses the resolution. Congestion can lower quality or FPS within that size.
      parameters.degradationPreference = 'maintain-resolution';
      const encoding = parameters.encodings[0];
      encoding.maxBitrate = Math.min(videoBitrateCeiling(phase, quality, track), cap);
      const rate = quality.framerate || automaticRate;
      encoding.maxFramerate = phase.interactiveWan ? Math.min(defaultCaptureRate, rate) : rate;
      encoding.scaleResolutionDownBy = 1;
    });
  }

  function isHevcCodec(codec) {
    return codec.mimeType.toLowerCase() === 'video/h265';
  }

  function preferHevc(transceiver, endpoint, allowVp) {
    const codecs = endpoint.getCapabilities?.('video')?.codecs;
    if (!transceiver?.setCodecPreferences || !codecs?.length || (allowVp && !codecs.some(isHevcCodec))) return;
    const allowed = allowVp ? codecs : codecs.filter(codec => !/^video\/vp/i.test(codec.mimeType));
    try {
      transceiver.setCodecPreferences([...allowed.filter(isHevcCodec), ...allowed.filter(codec => !isHevcCodec(codec))]);
    } catch { /* The Windows SDP filter still enforces the codec restriction. */ }
  }

  let androidReceiveCodecs;
  async function androidVideoCodecs() {
    const codecs = RTCRtpReceiver.getCapabilities?.('video')?.codecs;
    const media = globalThis.navigator?.mediaCapabilities;
    if (!codecs?.length || !media?.decodingInfo) return;
    // Test the actual WebRTC profiles offered by WebView, including their fmtp parameters.
    const ranks = new Map();
    let timer;
    const probe = Promise.all(codecs.filter(codec => /^video\/(h26[45]|av1)$/i.test(codec.mimeType)).map(async codec => {
      const contentType = [codec.mimeType, codec.sdpFmtpLine].filter(Boolean).join(';');
      try {
        const result = await media.decodingInfo({ type: 'webrtc',
          video: { contentType, width: 1920, height: 1080, bitrate: 6000000, framerate: 60 } });
        if (result.supported && result.powerEfficient) ranks.set(codec, result.smooth ? 2 : 1);
      } catch { /* Older WebViews may not report WebRTC decoder capabilities. */ }
    }));
    await Promise.race([probe, new Promise(resolve => { timer = setTimeout(resolve, 300); })]);
    clearTimeout(timer);
    if (!ranks.size) return;
    return [...codecs].sort((a, b) => (ranks.get(b) ?? 0) - (ranks.get(a) ?? 0) || Number(isHevcCodec(b)) - Number(isHevcCodec(a)));
  }

  function minimizeVideoBuffer(receiver) {
    for (const property of ['jitterBufferTarget', 'playoutDelayHint']) {
      if (!(property in receiver)) continue;
      try { receiver[property] = 0; return; }
      catch { /* Try the older WebView hint if the standard setter is unavailable. */ }
    }
  }

  function windowsVideoSdp(sdp) {
    const newline = sdp.includes('\r\n') ? '\r\n' : '\n';
    return sdp.split(/(?=^m=)/m).map(section => {
      const lines = section.split(newline);
      const media = /^(m=video\s+(?!0(?:[\s/]|$))\d+(?:\/\d+)?\s+\S+\s+)(.+)$/.exec(lines[0]);
      if (!media) return section;
      const codecs = new Map(lines.flatMap(line => {
        const match = /^a=rtpmap:(\d+)\s+([^/\s]+)\//i.exec(line);
        return match ? [[match[1], match[2].toLowerCase()]] : [];
      }));
      const removed = new Set([...codecs].filter(([, codec]) => codec.startsWith('vp')).map(([payload]) => payload));
      if (!removed.size) return section;
      for (const line of lines) {
        const match = /^a=fmtp:(\d+)\s+(?:.*;\s*)?apt\s*=\s*(\d+)(?:\s*;|\s*$)/i.exec(line);
        if (match && codecs.get(match[1]) === 'rtx' && removed.has(match[2])) removed.add(match[1]);
      }
      const payloads = media[2].trim().split(/\s+/).filter(payload => !removed.has(payload));
      if (!payloads.some(payload => codecs.has(payload) && !/^(?:rtx|red|ulpfec|flexfec(?:-03)?)$/.test(codecs.get(payload)))) {
        throw new Error('双方需要支持 HEVC、H.264 或 AV1 等非 VP 系列的画面编码。');
      }
      lines[0] = media[1] + payloads.join(' ');
      return lines.filter(line => !removed.has(/^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)(?:\s|$)/i.exec(line)?.[1])).join(newline);
    }).join('');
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

  const pointerBarriers = new Set(['reset', 'down', 'up', 'tap', 'scroll', 'androidNavigation']);
  const cursorKeywords = new Set(['default', 'text', 'pointer', 'wait', 'progress', 'crosshair', 'help', 'move',
    'nwse-resize', 'nesw-resize', 'ew-resize', 'ns-resize', 'not-allowed']);

  function cursorCssValue(shape) {
    if (cursorKeywords.has(shape)) return shape;
    if (typeof shape !== 'string' || shape.length > 43990) return null;
    const match = /^image (\d{1,2}) (\d{1,2}) ([A-Za-z0-9+/]+={0,2})$/.exec(shape);
    if (!match) return null;
    const [, x, y, encoded] = match;
    if (encoded.length < 32 || encoded.length % 4) return null;
    const prefix = atob(encoded.slice(0, 32));
    if (!prefix.startsWith('\x89PNG\r\n\x1a\n\0\0\0\rIHDR') ||
        prefix.slice(16, 19) !== '\0\0\0' || prefix.slice(20, 23) !== '\0\0\0') return null;
    const width = prefix.charCodeAt(19), height = prefix.charCodeAt(23);
    if (width > 96 || height > 96 || Number(x) >= width || Number(y) >= height) return null;
    return `url("data:image/png;base64,${encoded}") ${Number(x)} ${Number(y)}, default`;
  }

  function parseInput(message) {
    if (!message || typeof message !== 'object') return null;
    const { action } = message;
    if (action === 'reset') return { action };
    if (action === 'androidNavigation' && ['back', 'home', 'recents'].includes(message.target)) {
      return { action, target: message.target };
    }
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
    static defaultVideoQuality = Object.freeze({ resolution: defaultCaptureResolution, framerate: 0, bitrate: 0 });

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
            this.approvalTimer = setTimeout(() => this.fail(this.waitingForUnlock
              ? '等待被控电脑解锁超时，请解锁后重试。' : '对方未在约定时间内确认共享。'), 120000);
            let controllerName;
            try {
              const name = this.native.platform === 'android'
                ? (await this.native.getDeviceDetails())?.name : await this.native.getLocalDeviceName?.();
              if (typeof name === 'string') controllerName = name.slice(0, 80);
            } catch { /* The host can display a generic device label. */ }
            this.canReceiveHevc = await FlashHevc.canReceive();
            if (this.closed) return;
            const supportsAudio = ['android', 'windows'].includes(this.native.platform);
            await this.send({ hevc: this.canReceiveHevc, type: 'knock', challenge: this.challenge, separateCursor: this.native.platform === 'windows',
              cursorShapes: this.native.platform === 'windows',
              mobileInput: this.native.platform === 'android',
              remoteCursor: this.native.platform === 'android', captureState: true, interactiveVideo: true, automaticQuality: true,
              desktopLatency: this.native.platform === 'windows', desktopDirectPaint: this.native.platform === 'windows',
              desktopTabs: ['android', 'windows'].includes(this.native.platform), controllerName, startViewOnly: this.startViewOnly === true,
              clipboard: !!this.native.receiveClipboard, clipboardBridge: !!this.native.clipboardSelection && !!globalThis.FlashClipboardBridge,
              clipboardRich: !!this.native.clipboardSelection && !!globalThis.FlashClipboardBridge && this.native.capabilities.clipboardRich !== false,
              clipboardDeferred: typeof this.native.onClipboardVirtualPaste === 'function',
              clipboardFiles: this.native.capabilities.clipboardFiles !== false,
              reconnect: true, fastPointer: true, audio: supportsAudio, androidPlaybackAudio: supportsAudio,
              remoteDesktop: this.pairing?.type === 'connect-device' && !this.startViewOnly && !this.deviceTool &&
                typeof this.native.localRemoteDesktopTarget === 'function',
              files: !!globalThis.FlashFileTransfer && typeof this.native.saveFile === 'function',
              terminal: this.native.capabilities.terminal !== false && !!globalThis.FlashRemoteTerminal && this.pairing?.type === 'connect-device' });
          }
          return;
        }
        case 'peer':
          if (this.role !== 'host' || !this.ready || this.hasPeer) return;
          this.hasPeer = true;
          this.approvalTimer = setTimeout(() => this.fail(this.waitingForUnlock
            ? '等待本机解锁超时，共享请求已结束。' : '共享请求已超时。'), 120000);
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

    captureState(track) {
      if (!track) return { cursorInVideo: this.remoteCursor === true && !this.separateCursor };
      return {
        capturePath: this.gpuTracks?.has(track) ? 'gpu' : this.acceleratedTracks?.has(track) ? 'dxgi' : 'compatibility',
        cursorInVideo: this.remoteCursor === true && !this.separateCursor,
      };
    }

    setCaptureState(message) {
      this.capturePath = ['native', 'compatibility', 'dxgi', 'gpu'].includes(message.capturePath) ? message.capturePath : '';
      this.cursorInVideo = message.cursorInVideo === true;
    }

    async attachSystemAudio() {
      const context = new AudioContext({ sampleRate: 48000 });
      const output = context.createMediaStreamDestination();
      let next = 0;
      const unsubscribe = this.native.onSystemAudio(bytes => {
        if (context.state !== 'running' || !bytes.byteLength || bytes.byteLength % 4 || next > context.currentTime + 0.25) return;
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
      let resumeTimer;
      try {
        if (this.native.platform === 'android') {
          await Promise.race([context.resume(), new Promise(resolve => { resumeTimer = setTimeout(resolve, 1200); })]);
        } else await context.resume();
        if (this.closed || !this.stopSystemAudio) return;
        if (context.state === 'running' && await this.native.startSystemAudio() && !this.closed && this.stopSystemAudio) {
          this.stream.addTrack(output.stream.getAudioTracks()[0]);
          return;
        }
      } catch { /* The playback device may be unavailable. */ }
      finally { clearTimeout(resumeTimer); }
      this.stopSystemAudio?.();
    }

    async captureVideo(sourceId) {
      const currentQuality = () => this.videoQuality || FlashSession.defaultVideoQuality;
      const sourceSize = await this.native.captureSourceSize?.(sourceId).catch(() => null);
      const limit = sourceSize ? automaticResolutionForSize(sourceSize) : 2160;
      const captureResolution = () => currentQuality().resolution ||
        Math.min(this.phase?.videoResolution ?? defaultCaptureResolution, limit);
      const captureRate = () => Math.min(currentQuality().framerate || this.phase?.videoFrameRate || defaultCaptureRate,
        this.phase?.interactiveWan ? defaultCaptureRate : Infinity);
      const paced = this.native.compatibilityPacing === true;
      if (typeof MediaStreamTrackGenerator === 'function' && typeof ImageDecoder === 'function') {
        const track = new MediaStreamTrackGenerator({ kind: 'video' });
        if (sourceSize) captureSourceSizes.set(track, sourceSize);
        const writer = track.writable.getWriter();
        const timestamp = () => Math.round(performance.now() * 1000);
        let raw = true;
        const cursorInVideo = this.remoteCursor === true && !this.separateCursor;
        const useGpu = Boolean(this.control && this.native.gpuFrame &&
          (this.desktopLatency && this.separateCursor || this.peerMobileVideo));
        let gpuOwner, gpuStarted = false, failedGpuResolution;
        const stopGpu = async () => {
          if (!gpuOwner) return;
          const owner = gpuOwner;
          gpuOwner = undefined;
          gpuStarted = false;
          await this.native.stopGpuCapture(sourceId, owner).catch(() => {});
        };
        let lastFrameAt = -Infinity;
        let lastPulse = -Infinity;
        const read = async (allowUnchanged = false) => {
          const refresh = this.captureRefreshTrack === track;
          if (refresh) this.captureRefreshTrack = undefined;
          const phase = this.phase;
          const now = performance.now();
          const interactive = (phase?.desktopQuality || phase?.mobileVideo) && phase.connected && !this.peerStartedViewOnly &&
            phase.videoSender?.track === track;
          const bursting = now < (phase?.captureBurstUntil ?? 0);
          // Keep the steady heartbeat and fill short gaps after local input.
          const pulse = interactive && (bursting && phase.localNetwork
            ? now - lastFrameAt >= 24 : now - lastPulse >= (bursting ? 72 : 125));
          if (pulse) lastPulse = now;
          const resolution = captureResolution();
          const rate = captureRate();
          const skipUnchanged = allowUnchanged && !refresh && !pulse;
          if (useGpu && raw && failedGpuResolution !== resolution) {
            gpuOwner ??= ++nextGpuOwner;
            const frame = await readGpuFrame(this.native, sourceId, gpuOwner, resolution, rate, skipUnchanged, timestamp(), cursorInVideo);
            if (frame?.gpuFrame) { gpuStarted = true; return frame; }
            if (frame?.unchanged && gpuStarted) return frame;
            failedGpuResolution = resolution;
          }
          if (gpuOwner) await stopGpu();
          return this.native.compatibilityFrame(sourceId, resolution,
            this.remoteCursor === true && !this.separateCursor, raw, paced ? rate : undefined, skipUnchanged);
        };
        const write = async (image, capturedAt = timestamp()) => {
          if (!image) throw new Error('显示器暂时无法采集。');
          let frame;
          this.acceleratedTracks ??= new WeakSet();
          this.gpuTracks ??= new WeakSet();
          const accelerated = image.accelerated === true;
          const gpu = Boolean(image.gpuFrame);
          if (this.acceleratedTracks.has(track) !== accelerated || this.gpuTracks.has(track) !== gpu) {
            if (accelerated) this.acceleratedTracks.add(track);
            else this.acceleratedTracks.delete(track);
            if (gpu) this.gpuTracks.add(track);
            else this.gpuTracks.delete(track);
            const phase = this.phase;
            if (phase?.videoSender?.track === track && phase.controlChannel?.readyState === 'open') {
              try { phase.controlChannel.send(JSON.stringify({ type: 'capture-state', ...this.captureState(track) })); }
              catch { /* The captured display can change while reporting its capture path. */ }
            }
          }
          if (image.gpuFrame) frame = image.gpuFrame;
          else if (image.data) {
            frame = new VideoFrame(image.data, { format: 'I420', codedWidth: image.width, codedHeight: image.height,
              colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false },
              timestamp: capturedAt, transfer: [image.data.buffer] });
          } else {
            const decoder = new ImageDecoder({ type: 'image/jpeg', data: image });
            try {
              const decoded = await decoder.decode();
              try { frame = new VideoFrame(decoded.image, { timestamp: capturedAt }); }
              finally { decoded.image.close(); }
            } finally { decoder.close(); }
          }
          try { await writer.write(frame); } finally { frame.close(); }
        };
        try {
          try {
            await write(await read());
          } catch {
            raw = false;
            await write(await read());
          }
          const stream = new MediaStream([track]);
          const live = () => !this.closed && track.readyState === 'live';
          let latest, submitting, writeError;
          const submitLatest = async () => {
            try {
              while (latest && live()) {
                const { image, capturedAt } = latest;
                latest = undefined;
                await write(image, capturedAt);
              }
            } catch (error) {
              writeError = error;
            } finally { submitting = undefined; }
          };
          const pump = async () => {
            let missingSince;
            try {
              while (live()) {
                const started = performance.now();
                const bytes = await read(true).catch(() => null);
                if (!live() || writeError) {
                  bytes?.gpuFrame?.close();
                  if (writeError) throw writeError;
                  break;
                }
                if (bytes) {
                  if (!bytes.unchanged) {
                    lastFrameAt = performance.now();
                    // While the writer is busy, retain just the newest available image.
                    latest?.image.gpuFrame?.close();
                    latest = { image: bytes, capturedAt: timestamp() };
                    submitting ??= submitLatest();
                  }
                  missingSince = undefined;
                } else {
                  missingSince ??= started;
                  if (started - missingSince > 10000) throw new Error('显示器暂时无法采集。');
                }
                const retryDelay = started - (missingSince ?? started) < 200 ? 16 : 100;
                const delay = bytes ? (paced ? 0 : 1000 / captureRate() - (performance.now() - started)) : retryDelay;
                if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
              }
            } catch {
              if (!this.closed && this.stream?.getVideoTracks().includes(track)) void this.screenTrackEnded({ target: track });
            } finally {
              latest?.image.gpuFrame?.close();
              latest = undefined;
              try { await submitting; }
              finally {
                writer.releaseLock();
                await stopGpu();
              }
            }
          };
          void pump();
          return stream;
        } catch {
          writer.releaseLock();
          track.stop();
          await stopGpu();
        }
      }
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d', { alpha: false });
      const draw = async () => {
        const bytes = await this.native.compatibilityFrame(sourceId, captureResolution(),
          this.remoteCursor === true && !this.separateCursor, false, paced ? captureRate() : undefined);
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
      if (sourceSize) captureSourceSizes.set(track, sourceSize);
      track.requestFrame();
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
        else setTimeout(next, Math.max(0, 1000 / captureRate() - (performance.now() - started)));
      };
      setTimeout(next, 0);
      return stream;
    }

    async prepareApprovedCapture() {
      const sameAccount = this.pairing?.type === 'accept-device';
      const prepare = () => this.native.prepareCapture(this.control, sameAccount, this.peerSupportsAndroidAudio);
      let source = await prepare();
      if (source !== null || this.closed || !sameAccount || this.native.platform !== 'windows') return source;

      this.waitingForUnlock = true;
      this.notify('waiting-unlock');
      const remoteDesktop = this.peerRemoteDesktop && !this.peerStartedViewOnly
        ? await this.native.lockedRemoteDesktop?.().catch(() => undefined) : undefined;
      if (this.closed) return source;
      await this.send({ type: 'host-locked', challenge: this.challenge, remoteDesktop: remoteDesktop ?? undefined });
      // A locked host has no capture grant. Try again only while this request is still open.
      while (!this.closed && source === null) {
        await new Promise(resolve => setTimeout(resolve, 750));
        if (!this.closed) source = await prepare();
      }
      this.waitingForUnlock = false;
      if (!this.closed) this.notify('preparing');
      return source;
    }

    async approveDeviceRequest() {
      if (this.closed || !this.hasPeer || this.captureStarted || this.role !== 'host' ||
          this.pairing?.type !== 'accept-device') return;
      if (this.native.platform !== 'android') return this.approve(true);
      if (this.peerStartedViewOnly) return this.approve(false);
      const ready = await this.native.accessibilityReady().catch(() => false);
      if (this.closed) return;
      if (ready) return this.approve(true);
      this.notify('touch-required');
      try { await this.send({ type: 'reject', challenge: this.challenge, touchRequired: true }); }
      finally { this.fail('请在系统无障碍设置中启用「闪控远程触控」，然后重新连接。'); }
    }

    async openLockedRemoteDesktop(offer) {
      if (offer?.state !== 'ready' || this.startViewOnly || this.deviceTool || this.native.platform !== 'windows' ||
          !this.native.localRemoteDesktopTarget || !this.native.openRemoteDesktop) return;
      const stillWaiting = () => !this.closed && this.waitingForUnlock;
      try {
        const target = await this.native.localRemoteDesktopTarget(offer);
        if (!stillWaiting()) return;
        if (!target) {
          this.notify('waiting-unlock', { state: 'off-link' });
          return;
        }
        this.notify('waiting-unlock', { state: 'opening' });
        const opened = await this.native.openRemoteDesktop(target);
        if (!stillWaiting()) return;
        if (opened) this.close('已打开 Windows 远程桌面，请在系统窗口登录。');
        else this.notify('waiting-unlock', { state: 'launch-failed' });
      } catch {
        if (stillWaiting()) this.notify('waiting-unlock', { state: 'launch-failed' });
      }
    }

    async approve(control) {
      if (this.closed || !this.hasPeer || this.captureStarted || this.role !== 'host') return;
      this.captureStarted = true;
      this.control = control;
      this.mobileInput = !!(control && this.mobileInput);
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
        const sourceId = await this.prepareApprovedCapture();
        if (this.closed) return;
        if (this.native.platform === 'android' && !this.native.capabilities.keyboard) {
          this.clipboardSupported = this.clipboardBridge = false;
        }
        this.preparePeer();
        if (this.captureMode === 'video') {
          const stream = await this.captureVideo(sourceId);
          if (this.closed) {
            stream.getTracks().forEach(track => track.stop());
            return;
          }
          this.stream = stream;
          const track = stream.getVideoTracks()[0];
          track.contentHint = this.control && !this.peerStartedViewOnly ? 'motion' : 'detail';
          track.addEventListener('ended', this.screenTrackEnded, { once: true });
        } else {
          this.frameListener = event => {
            if (typeof event.detail?.data !== 'string' || event.detail.data.length > Math.ceil(FRAME_LIMIT / 3) * 4) return;
            this.lastFrame = event.detail.data;
            this.sendFrame();
          };
          window.addEventListener('flash-frame', this.frameListener);
        }
        this.cursorShapes = !!(this.control && this.cursorShapes);
        if (this.cursorShapes) this.removeCursorShapeListener = this.native.onHostCursorShape(shape => {
          if (!cursorCssValue(shape)) return;
          this.hostCursorShape = shape;
          this.reportCursorShape(this.phase);
        });
        await this.native.setShareState(true, this.control, this.cursorShapes);
        const shareAudio = this.native.platform === 'android' ? this.peerSupportsAndroidAudio : this.audioSharingAllowed?.();
        if (!this.closed && this.native.startSystemAudio && this.peerSupportsAudio && shareAudio) {
          this.stream ??= new MediaStream();
          await this.attachSystemAudio();
        }
        if (this.closed) return;
        const accountShared = this.pairing?.type === 'accept-device';
        const [count, preferences, screenAnnotations] = await Promise.all([this.native.getDisplayCount?.(),
          accountShared ? this.native.getPreferences?.() : null, this.control && this.native.supportsScreenAnnotation?.()]);
        this.displayCount = count || 1;
        this.displayIndex = 0;
        this.screenAnnotations = screenAnnotations === true;
        this.powerAllowed = this.control && accountShared && preferences?.allowPower === true;
        this.appLaunchAllowed = this.control && this.pairing?.type === 'accept-device' && typeof this.native.launchRemoteApp === 'function';
        clearTimeout(this.approvalTimer);
        await this.send({ type: 'accept', challenge: this.challenge, platform: this.native.platform, displays: this.displayCount, reconnect: true,
          ...this.captureState(this.stream?.getVideoTracks()[0]), cursorShapes: this.cursorShapes, mobileInput: this.mobileInput,
          clipboard: this.control && this.clipboardSupported,
          clipboardBridge: this.control && this.clipboardBridge,
          clipboardTextSync: this.control && this.clipboardBridge && typeof this.native.clipboardSyncText === 'function',
          clipboardFiles: this.control && this.clipboardBridge && this.peerSupportsClipboardFiles && this.fileSharingAllowed?.(),
          clipboardRich: this.control && this.clipboardRich,
          clipboardDeferred: this.clipboardDeferred === true,
          audio: this.stream?.getAudioTracks().length > 0,
          hostAudioMute: this.control && typeof this.native.hostAudioMute === 'function', screenAnnotations: this.screenAnnotations,
          fileBrowser: accountShared && typeof this.native.browseFiles === 'function',
          fileRequest: typeof this.native.selectFileForPeer === 'function',
          fileDestination: accountShared && this.peerSupportsFiles && this.fileSharingAllowed?.() &&
            typeof preferences?.downloadDirectory === 'string' ? preferences.downloadDirectory.slice(0, 512) : undefined,
          power: this.powerAllowed === true,
          screenModes: this.appLaunchAllowed && typeof this.native.screenMode === 'function',
          monitorPrivacy: this.appLaunchAllowed && typeof this.native.screenMode === 'function',
          desktopTabs: this.desktopTabs,
          launchApps: this.appLaunchAllowed === true,
          viewerOptions: this.native.platform === 'windows', resolutionOptions: this.native.platform === 'windows',
          automaticQuality: this.native.platform === 'windows',
          desktopLatency: this.desktopLatency,
          mode: this.captureMode, control: this.control, keyboard: this.control && this.native.capabilities.keyboard === true,
          androidNavigation: this.control && this.native.platform === 'android',
          formFactor: this.native.platform === 'android' ? this.native.formFactor : undefined,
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
        this.peerSupportsAndroidAudio = this.peerSupportsAudio && message.androidPlaybackAudio === true;
        this.peerInteractiveVideo = message.interactiveVideo === true;
        this.peerAutomaticQuality = message.automaticQuality === true;
        this.desktopLatency = this.native.platform === 'windows' && message.desktopLatency === true;
        this.peerDesktopDirectPaint = this.desktopLatency && message.desktopDirectPaint === true;
        this.peerHevc = message.hevc === true && !!this.native.startHevc && typeof MediaStreamTrackProcessor === 'function';
        this.peerFastPointer = message.fastPointer === true;
        this.remoteCursor = message.remoteCursor === true;
        this.separateCursor = message.separateCursor === true;
        this.peerMobileVideo = this.native.platform === 'windows' && this.peerInteractiveVideo &&
          this.remoteCursor && !this.separateCursor;
        this.mobileInput = this.peerMobileVideo && message.mobileInput === true;
        this.peerCaptureState = message.captureState === true;
        this.desktopTabs = message.desktopTabs === true && typeof this.native.virtualDesktop === 'function';
        this.clipboardBridge = message.clipboardBridge === true && !!this.native.clipboardSelection && !!globalThis.FlashClipboardBridge;
        this.clipboardSupported = message.clipboard === true && (this.clipboardBridge || !!this.native.readHostClipboard);
        this.peerSupportsClipboardFiles = message.clipboardFiles !== false;
        this.clipboardRich = this.clipboardBridge && message.clipboardRich === true && this.native.capabilities.clipboardRich !== false;
        this.clipboardDeferred = this.clipboardRich && message.clipboardDeferred === true &&
          typeof this.native.clipboardSourceActivate === 'function';
        this.cursorShapes = this.native.platform === 'windows' && this.separateCursor && message.cursorShapes === true &&
          typeof this.native.onHostCursorShape === 'function';
        this.peerSupportsTerminal = message.terminal === true;
        this.peerRemoteDesktop = message.remoteDesktop === true;
        this.peerCanReconnect = message.reconnect === true;
        this.notify('request');
        return;
      }
      if (this.role === 'controller') {
        const supportsAndroid = ['android', 'windows'].includes(this.native.platform) && this.devicePlatform !== 'windows';
        const androidControlRequest = supportsAndroid &&
          this.pairing?.type === 'connect-device' && !this.startViewOnly;
        const touchRequired = '请在被控手机上启用「闪控远程触控」，然后重新连接。';
        if (type === 'host-locked' && this.challenge && message.challenge === this.challenge &&
            this.pairing?.type === 'connect-device' && this.devicePlatform !== 'android' && !this.captureMode) {
          if (this.waitingForUnlock) return;
          this.waitingForUnlock = true;
          this.notify('waiting-unlock', message.remoteDesktop);
          void this.openLockedRemoteDesktop(message.remoteDesktop);
          return;
        }
        if (type === 'accept' && message.challenge === this.challenge && !this.captureMode && ['video', 'frames'].includes(message.mode)) {
          const androidShare = supportsAndroid && message.platform === 'android' && message.mode === 'frames';
          const windowsShare = message.mode === 'video' && this.devicePlatform !== 'android' &&
            (!message.platform || message.platform === 'windows');
          if (!androidShare && !windowsShare) {
            this.fail('此客户端不支持对方使用的共享模式。');
            return;
          }
          if (androidShare && androidControlRequest && message.control !== true) {
            this.notify('touch-required');
            this.fail(touchRequired);
            return;
          }
          clearTimeout(this.approvalTimer);
          this.waitingForUnlock = false;
          this.approvalTimer = setTimeout(() => this.fail(P2P_ERROR), DIRECT_TIMEOUT);
          this.captureMode = message.mode;
          this.control = message.control === true;
          this.androidNavigation = androidShare && this.control && message.androidNavigation === true;
          if (androidShare && ['phone', 'tablet'].includes(message.formFactor)) this.formFactor = message.formFactor;
          this.mobileInput = windowsShare && this.control && this.native.platform === 'android' && message.mobileInput === true;
          this.cursorShapes = windowsShare && this.control && this.native.platform === 'windows' && message.cursorShapes === true;
          this.screenAnnotations = this.control && message.screenAnnotations === true;
          this.desktopTabs = this.control && message.desktopTabs === true && ['android', 'windows'].includes(this.native.platform);
          this.keyboard = this.control && message.keyboard === true;
          this.touch = this.control && message.touch === true;
          this.timedTap = this.control && message.timedTap === true;
          this.viewerOptions = message.viewerOptions === true;
          this.resolutionOptions = message.resolutionOptions === true;
          this.automaticQualityOptions = message.automaticQuality === true;
          this.desktopLatency = this.native.platform === 'windows' && message.desktopLatency === true;
          this.displayCount = Number.isInteger(message.displays) ? Math.max(1, Math.min(16, message.displays)) : 1;
          this.displayIndex = 0;
          this.setCaptureState(message);
          this.clipboardSupported = message.clipboard === true && !!this.native.receiveClipboard;
          this.clipboardBridge = this.control && message.clipboardBridge === true && !!this.native.clipboardSelection && !!globalThis.FlashClipboardBridge;
          this.clipboardTextSync = this.clipboardBridge && message.clipboardTextSync === true;
          this.clipboardFiles = this.clipboardBridge && message.clipboardFiles === true && this.native.capabilities.clipboardFiles !== false;
          this.clipboardRich = this.clipboardBridge && message.clipboardRich === true;
          this.clipboardDeferred = this.clipboardRich && message.clipboardDeferred === true &&
            typeof this.native.onClipboardVirtualPaste === 'function';
          this.receivesAudio = message.audio === true;
          this.hostAudioMuteAllowed = this.control && message.hostAudioMute === true;
          this.peerCanReconnect = message.reconnect === true;
          this.fileDestination = this.pairing?.type === 'connect-device' && typeof message.fileDestination === 'string'
            ? message.fileDestination.slice(0, 512) : '';
          this.peerSupportsFileBrowser = message.fileBrowser === true;
          this.peerSupportsFileRequest = message.fileRequest === true;
          this.powerAllowed = message.power === true && this.pairing?.type === 'connect-device';
          this.appLaunchAllowed = this.control && message.launchApps === true && this.pairing?.type === 'connect-device';
          this.screenModes = this.appLaunchAllowed && message.screenModes === true;
          this.monitorPrivacy = this.screenModes && message.monitorPrivacy === true;
          this.notify('accepted', { control: this.control, keyboard: this.keyboard, touch: this.touch });
          return;
        }
        if (type === 'reject' && message.challenge === this.challenge) {
          if (androidControlRequest && message.touchRequired === true) {
            this.notify('touch-required');
            this.fail(touchRequired);
          }
          else if (message.captureFailed === true) this.fail('被控端未能启动屏幕共享。');
          else this.close('对方没有授权共享。');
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
      if (phase.delayCandidates) {
        // Android's Wi-Fi host candidate may be advertised as a Chromium mDNS name.
        const onLink = protocol?.toLowerCase() === 'udp' && type === 'host' &&
          (Object.hasOwn(phase.network.matches, address) || this.peerMobileVideo && address?.endsWith('.local'));
        if (!onLink) {
          if (phase.deferredCandidates.length < 128) phase.deferredCandidates.push(candidate);
          return;
        }
      }
      try { await phase.pc.addIceCandidate(candidate); } catch { /* ICE can reject an unsupported candidate while other paths remain usable. */ }
    }

    async setPeerDescription(phase, type, message) {
      let sdp = directSdp(message.sdp);
      if (this.native.platform === 'windows') sdp = windowsVideoSdp(sdp);
      phase.network = await this.native.lanPaths?.(message.interfaces);
      if (this.closed || this.phase !== phase) return;
      const candidates = [];
      const localNetwork = Boolean(phase.network && Object.keys(phase.network.matches).length);
      phase.localNetwork = localNetwork;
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
        phase.interactiveWan = this.peerInteractiveVideo && this.control && !this.peerStartedViewOnly && !localNetwork;
        const height = quality.resolution || phase.videoSender.track.getSettings().height || 1080;
        const start = (localNetwork ? 6500 : phase.interactiveWan ? 1450 : 2500) * Math.min(1, (height / 1080) ** 2);
        const kbps = Math.round(Math.min(videoBitrateCeiling(phase, quality, phase.videoSender.track) / 1000, Math.max(600, start)));
        // Give the first keyframe a usable budget. Transport congestion control can still lower it.
        sdp = setVideoStartBitrate(sdp, kbps);
        if (phase.interactiveWan || quality.resolution === 0 || quality.framerate === 0) phase.videoBitrateCap = kbps * 1000;
      }
      await phase.pc.setRemoteDescription({ type, sdp });
      if (phase.videoBitrateCap && this.phase === phase && !this.closed) {
        const quality = this.videoQuality ?? FlashSession.defaultVideoQuality;
        await setVideoEncoderLimits(phase, quality, phase.videoBitrateCap, () => this.phase === phase && !this.closed).catch(() => {});
      }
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
        if (previous && previous.port === remote?.port && previous.peerPort === local?.port &&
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
      const decoderProbe = this.native.platform === 'android' && this.control && this.captureMode === 'video'
        ? (androidReceiveCodecs ??= androidVideoCodecs().catch(() => undefined)) : undefined;
      await this.setPeerDescription(phase, 'offer', message);
      const codecs = decoderProbe && await decoderProbe;
      if (this.closed || this.phase !== phase) return;
      for (const transceiver of phase.pc.getTransceivers()) {
        if (transceiver.receiver.track.kind !== 'video') continue;
        if (codecs && transceiver.setCodecPreferences) {
          try { transceiver.setCodecPreferences(codecs); continue; }
          catch { /* Keep the usual codec order if WebView rejects the capabilities. */ }
        }
        preferHevc(transceiver, RTCRtpReceiver, this.native.platform !== 'windows');
      }
      const answer = await phase.pc.createAnswer();
      if (this.native.platform === 'windows') answer.sdp = windowsVideoSdp(answer.sdp);
      phase.rtpHevc = prefersHevc(answer.sdp);
      await phase.pc.setLocalDescription(answer);
      if (this.phase !== phase || this.closed) return;
      await this.send({ type: 'answer', epoch: phase.epoch, interfaces: phase.network?.local, sdp: directSdp(phase.pc.localDescription.sdp) });
      await this.flushLocal(phase);
    }

    async offer(epoch = 1) {
      if (this.closed) return;
      const phase = this.makePeer(epoch);
      if (this.control && (this.desktopLatency || this.mobileInput)) this.bindChannel(phase, phase.pc.createDataChannel('flash-input'));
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
        this.bindChannel(phase, phase.pc.createDataChannel('flash-frames', { ordered: false, maxPacketLifeTime: 120 }));
      }
      for (const track of this.stream?.getTracks() ?? []) {
        // Interactive peers can play both tracks without linking their RTP playout buffers.
        const separateAudio = this.captureMode === 'video' && track.kind === 'audio' && this.peerInteractiveVideo &&
          this.control && !this.peerStartedViewOnly;
        const sender = phase.pc.addTrack(track, separateAudio ? new MediaStream([track]) : this.stream);
        if (track.kind === 'video') {
          phase.videoSender = sender;
          preferHevc(phase.pc.getTransceivers().find(transceiver => transceiver.sender === sender), RTCRtpSender, this.native.platform !== 'windows');
        }
      }
      const offer = await phase.pc.createOffer();
      if (this.native.platform === 'windows') offer.sdp = windowsVideoSdp(offer.sdp);
      await phase.pc.setLocalDescription(offer);
      if (phase.videoSender && this.phase === phase && !this.closed) {
        try { await setVideoEncoderLimits(phase, this.videoQuality ?? FlashSession.defaultVideoQuality); }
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
      const phase = { pc, epoch, localCandidates: [], remoteCandidates: [], connected: false, pointerBarrier: 0, pointerSeq: 0,
        desktopQuality: this.role === 'host' && this.desktopLatency && this.control,
        mobileVideo: this.role === 'host' && this.peerMobileVideo && this.control };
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
        if (this.phase === phase && this.role === 'controller' && this.captureMode === 'video') {
          if (event.track.kind === 'video') {
            minimizeVideoBuffer(event.receiver);
            phase.videoReceiver = event.receiver;
            phase.playbackStats = undefined;
          } else if (this.native.platform !== 'android') minimizeVideoBuffer(event.receiver);
          phase.rtpStream ??= new MediaStream();
          phase.rtpStream.addTrack(event.track);
          if (event.track.kind === 'video' && !phase.hevc?.active) this.notify('video', phase.rtpStream);
          if (event.track.kind === 'audio') phase.hevc?.addAudio?.(event.track);
        } else if (this.phase === phase && this.role === 'controller' && this.captureMode === 'frames' &&
            this.receivesAudio && event.track.kind === 'audio') {
          this.notify('audio', new MediaStream([event.track]));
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
      } else if ((channel.label === 'flash-hevc' || (channel.label === 'flash-hevc-live' && this.desktopLatency)) &&
          this.role === 'controller' && this.canReceiveHevc) {
        phase.hevc?.close();
        const direct = channel.label === 'flash-hevc-live';
        phase.hevc = FlashHevc.receive(channel, () => phase.rtpStream,
          stream => this.notify('video', stream), shown => {
            phase.hevc = null;
            if (shown && !this.closed && this.phase === phase && phase.connected && phase.rtpStream) this.notify('video', phase.rtpStream);
          }, direct ? frame => { if (this.phase === phase && phase.connected) this.notify('native-frame', frame); } : undefined);
      } else if (channel.label === 'flash-pointer' && this.control && !phase.pointerChannel) {
        phase.pointerChannel = channel;
        if (this.role === 'host') channel.addEventListener('message', event => this.receiveInputPacket(phase, event.data, true));
      } else if (channel.label === 'flash-input' && this.control && (this.desktopLatency || this.mobileInput) && !phase.inputChannel) {
        phase.inputChannel = channel;
        if (this.role === 'host') {
          channel.addEventListener('message', event => this.receiveInputPacket(phase, event.data));
          channel.addEventListener('close', () => { if (this.phase === phase) this.resetInput(); });
        } else channel.addEventListener('close', () => {
          if (this.phase !== phase || phase.inputLane !== channel || !phase.connected) return;
          this.clearMoves(phase);
          phase.inputLane = phase.controlChannel;
          this.sendInput({ action: 'reset' });
        });
      } else if (channel.label === 'flash-clipboard' && this.clipboardBridge && this.control && !phase.clipboard) {
        const bridge = phase.clipboard = new FlashClipboardBridge({
          channel, role: this.role, native: this.native, rich: this.clipboardRich, deferred: this.clipboardDeferred,
          active: () => this.phase === phase && phase.connected && !this.closed &&
            (this.role !== 'host' || !this.peerStartedViewOnly),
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
        if (this.role === 'controller' && this.clipboardTextSync) {
          const flush = () => {
            if (this.phase === phase && phase.pendingClipboardText && bridge.syncText(phase.pendingClipboardText))
              phase.pendingClipboardText = undefined;
          };
          channel.addEventListener('open', flush);
          flush();
        }
      } else if (channel.label === 'flash-frames' && !phase.frameChannel && this.captureMode === 'frames') {
        phase.frameChannel = channel;
        channel.binaryType = 'arraybuffer';
        channel.bufferedAmountLowThreshold = FRAME_CHUNK;
        channel.addEventListener('open', () => this.sendFrame());
        channel.addEventListener('bufferedamountlow', () => this.sendFrame());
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
      if (this.role === 'host') this.reportCursorShape(phase);
      if (this.role === 'host' && this.control && this.desktopTabs) {
        void this.reportVirtualDesktops(phase);
        phase.desktopTimer ??= setInterval(() => void this.reportVirtualDesktops(phase), 1500);
      }
      if (this.role === 'host' && phase.videoSender) {
        const fastFeedback = phase.desktopQuality || phase.mobileVideo;
        this.captureRefreshTrack = phase.videoSender.track;
        phase.videoBudgetTimer ??= setInterval(() => {
          const now = performance.now();
          const interval = now < phase.scrollUntil ? scrollVideoSampleMs : fastFeedback ? desktopVideoSampleMs : 500;
          if (!phase.connected || phase.videoBudgetSample || now - (phase.lastVideoBudgetSample ?? -Infinity) < interval - 1) return;
          phase.lastVideoBudgetSample = now;
          phase.videoBudgetSample = this.sampleVideoBudget(phase).catch(() => {}).finally(() => {
            phase.videoBudgetSample = null;
          });
        }, fastFeedback ? 50 : 500);
      }
      if (this.role === 'controller' && this.control &&
          (this.desktopLatency || this.native.platform === 'android' && this.viewerOptions)) {
        phase.playbackTimer ??= setInterval(() => void this.sampleVideoPlayback(phase), desktopVideoSampleMs);
      }
      if (this.peerHevc) void this.startHevc(phase);
      this.notify('connected', 'direct');
      this.setClipboardViewing(this.clipboardViewOnly ?? !!this.startViewOnly);
      this.sendFrame();
    }

    reportVideoPlayback(phase, inbound) {
      if ((!this.viewerOptions && !this.desktopLatency) || !this.control || this.clipboardViewOnly || this.role !== 'controller' ||
          this.phase !== phase || !phase.connected || phase.controlChannel?.readyState !== 'open') return;
      const previous = phase.playbackStats;
      const scrolling = performance.now() < phase.viewerScrollUntil;
      const fastFeedback = this.desktopLatency || this.native?.platform === 'android';
      const minimumInterval = scrolling ? 180 : fastFeedback ? desktopVideoSampleMs - 20 : 500;
      if (!phase.hevc?.active && inbound && previous?.id === inbound.id &&
          inbound.timestamp >= previous.timestamp && inbound.timestamp - previous.timestamp < minimumInterval) return;
      phase.playbackStats = phase.hevc?.active ? undefined : inbound;
      if (!phase.playbackStats || !previous || inbound.id !== previous.id) return;
      const interval = inbound.timestamp - previous.timestamp;
      if (!(interval >= minimumInterval && interval <= 2500)) return;
      const minimumFrames = scrolling || fastFeedback ? 3 : 5;
      const bufferMs = averageVideoDelay(inbound, previous, 'jitterBufferDelay', 'jitterBufferEmittedCount', minimumFrames);
      const decodeMs = averageVideoDelay(inbound, previous, 'totalDecodeTime', 'framesDecoded', minimumFrames);
      if (bufferMs === undefined && decodeMs === undefined) return;
      const fps = (inbound.framesDecoded - previous.framesDecoded) * 1000 / interval;
      if (phase.controlChannel.bufferedAmount > 4096) return;
      try { phase.controlChannel.send(JSON.stringify({ type: 'video-playback', bufferMs, decodeMs })); }
      catch { /* The session has ended. */ }
      return { bufferMs, decodeMs, fps };
    }

    async sampleVideoPlayback(phase) {
      const receiver = phase.videoReceiver;
      if (!phase.connected || !receiver?.getStats || phase.playbackReading) return;
      phase.playbackReading = true;
      try {
        const report = await receiver.getStats();
        if (this.phase !== phase || !phase.connected || receiver !== phase.videoReceiver) return;
        const inbound = [...report.values()].find(row => row.type === 'inbound-rtp' && row.kind === 'video');
        const playback = this.reportVideoPlayback(phase, inbound);
        if (playback && this.native?.platform === 'android') this.adjustAndroidDecodeResolution(phase, inbound, playback);
      } catch { /* The receiver may close during a sample. */ }
      finally { phase.playbackReading = false; }
    }

    adjustAndroidDecodeResolution(phase, inbound, { fps, decodeMs, bufferMs }) {
      const state = phase.androidDecode;
      const now = performance.now();
      if (!state || now < state.nextChange || this.superActive || this.displayPending) return;
      if (now - (state.lastSample ?? -Infinity) < 480) return;
      if (now - state.lastSample > 1500) state.slow = state.clear = 0;
      state.lastSample = now;
      const framePixels = inbound.frameWidth * inbound.frameHeight;
      const decodeBudget = Math.max(15, 800 / Math.max(fps, state.quality.framerate || 30));
      const slow = fps >= 20 && decodeMs >= decodeBudget && framePixels > 1280 * 720;
      state.slow = slow ? state.slow + 1 : 0;
      state.clear = fps >= 20 && decodeMs <= decodeBudget / 2 && bufferMs < 45 ? state.clear + 1 : 0;
      const cap = state.slow >= 4 ? (framePixels > 1920 * 1080 && state.cap === 0 ? 1080 : 720) :
        state.cap && state.clear >= 20 ? 0 : state.cap;
      if (cap === state.cap) return;
      phase.controlChannel.send(JSON.stringify({ type: 'video-quality', ...state.quality, resolution: cap }));
      state.cap = cap;
      state.slow = state.clear = 0;
      state.nextChange = now + (cap ? 5000 : 10000);
    }

    async sampleVideoBudget(phase) {
      const quality = this.videoQuality ?? FlashSession.defaultVideoQuality;
      const track = phase.videoSender?.track;
      const desktop = phase.desktopQuality;
      const desktopControl = desktop && this.native?.platform === 'windows' && !this.peerStartedViewOnly;
      const mobileControl = phase.mobileVideo && !this.peerStartedViewOnly;
      const stableCadence = desktopControl || mobileControl;
      const now = performance.now();
      const scrolling = stableCadence && now < phase.scrollUntil;
      const automaticResolution = quality.resolution === 0;
      const automaticFps = quality.framerate === 0;
      const automaticPicture = automaticResolution || automaticFps;
      const current = () => !this.closed && this.phase === phase && phase.connected && !phase.hevc &&
        !phase.adjustingQuality && !phase.switchingDisplay && !phase.screenBusy &&
        (!quality.bitrate || phase.interactiveWan || automaticPicture || (this.desktopLatency && !this.peerStartedViewOnly)) &&
        phase.videoSender?.track === track && quality === (this.videoQuality ?? FlashSession.defaultVideoQuality);
      if (!track || !current()) return;
      const report = await phase.videoSender.getStats();
      if (!current()) return;
      const outbound = [...report.values()].find(item => item.type === 'outbound-rtp' && item.kind === 'video');
      const previous = phase.videoSendStats;
      phase.videoSendStats = outbound;
      if (!outbound || previous?.id !== outbound.id) {
        phase.slowEncoderSamples = 0;
        phase.lowCadenceMs = phase.stableCadenceMs = 0;
        return;
      }
      const packets = outbound.packetsSent - previous.packetsSent;
      if (packets < (desktop ? 1 : 10)) {
        phase.slowEncoderSamples = 0;
        phase.lowCadenceMs = phase.stableCadenceMs = 0;
        return;
      }
      const packetDelay = (outbound.totalPacketSendDelay - previous.totalPacketSendDelay) / packets;
      if (!Number.isFinite(packetDelay) || packetDelay < 0) return;
      const sendDelay = desktop && packets < 10 ? 0 : packetDelay;
      const transport = report.get(outbound.transportId);
      const pair = report.get(transport?.selectedCandidatePairId);
      const slowPath = pair?.currentRoundTripTime >= 0.075;
      const ceiling = videoBitrateCeiling(phase, quality, track);
      const cap = Math.min(ceiling, phase.videoBitrateCap ?? ceiling);
      const interval = outbound.timestamp - previous.timestamp;
      const sendRate = (outbound.bytesSent - previous.bytesSent) * 8000 / interval;
      const busy = packets >= 10 && (!Number.isFinite(sendRate) || sendRate >= Math.min(cap * 0.65, 750000));
      const interactive = phase.interactiveWan && !this.peerStartedViewOnly;
      const windowsWan = interactive && this.native?.platform === 'windows' && this.control;
      const available = pair?.availableOutgoingBitrate;
      const hasEstimate = Number.isFinite(available) && available > 0;
      const playback = phase.viewerPlayback;
      phase.viewerPlayback = undefined;
      const freshPlayback = playback && now - playback.time <= 2000;
      const requestedRate = quality.framerate || phase.videoFrameRate || defaultCaptureRate;
      const currentRate = phase.interactiveWan ? Math.min(defaultCaptureRate, requestedRate) : requestedRate;
      const decodePressure = freshPlayback && playback.decodeMs >= 900 / currentRate;
      const encodeMs = averageVideoDelay(outbound, previous, 'totalEncodeTime', 'framesEncoded', scrolling ? 3 : 5);
      const encoderSlow = encodeMs >= 900 / currentRate;
      // A cold encoder or a keyframe can dominate one interval even with an empty packet queue.
      if (windowsWan) {
        phase.slowEncoderSamples = encoderSlow && interval >= 160 && interval <= 1500
          ? Math.min(2, (phase.slowEncoderSamples ?? 0) + 1) : 0;
      }
      const encodePressure = encoderSlow && (!windowsWan || phase.slowEncoderSamples >= 2);
      const processingPressure = decodePressure || encodePressure;
      const bitratePressure = decodePressure || !windowsWan && encodePressure;
      const fastPlayback = scrolling || desktopControl;
      const warning = desktop && !fastPlayback ? 65 : 45;
      const playbackPressure = freshPlayback &&
        (desktop ? playback.bufferMs >= 140 || (scrolling || desktopControl && busy) && playback.bufferMs >= 80 ||
          busy && playback.bufferMs >= warning && phase.bufferWarning
          : playback.bufferMs >= 65 || playback.bufferMs >= warning && phase.bufferWarning);
      if (freshPlayback) phase.bufferWarning = playback.bufferMs >= warning;
      if (playbackPressure || processingPressure) phase.playbackPressureTime = now;
      const playbackRecovering = phase.playbackPressureTime !== undefined && now - phase.playbackPressureTime < 3000;
      let next = cap;
      const queueWarning = scrolling ? (interactive ? 0.006 : 0.009) : interactive ? 0.009 : slowPath ? 0.012 : 0.018;
      const queueLimit = scrolling ? (interactive ? 0.011 : 0.015) : interactive ? 0.014 : slowPath ? 0.018 : 0.028;
      phase.queuedVideoSamples = sendDelay >= queueWarning ? (phase.queuedVideoSamples ?? 0) + 1 : 0;
      // The estimate is frequently below the configured cap when a static desktop barely sends packets.
      const belowBudget = hasEstimate && available < cap * 0.9 && (!desktop || busy);
      const shouldReduceBitrate = playbackPressure || bitratePressure || sendDelay >= queueLimit || phase.queuedVideoSamples >= 2 ||
        ((interactive || automaticPicture) && belowBudget);
      const minimum = desktop ? (interactive ? 720000 : 1350000) : automaticPicture ? 200000 : 500000;
      const backoffInterval = scrolling ? 250 : desktopControl ? 400 : 0;
      if (shouldReduceBitrate && now - (phase.lastVideoBackoff ?? -Infinity) >= backoffInterval) {
        const headroom = hasEstimate ? available * (interactive ? 0.72 : 0.85) : cap;
        const backoff = freshPlayback && playback.bufferMs >= 120 ? 0.65 : scrolling ? 0.74 : 0.8;
        next = Math.max(Math.min(ceiling, minimum), Math.min(cap * backoff, headroom));
        phase.quietVideoSamples = 0;
        phase.queuedVideoSamples = 0;
      } else if (!shouldReduceBitrate) {
        // Probe a WAN link while it is carrying video. Idle estimates can be stale or very low.
        phase.quietVideoSamples = (!windowsWan || busy && !encoderSlow) && !playbackRecovering && sendDelay < (interactive ? 0.007 : 0.012)
          ? (phase.quietVideoSamples ?? 0) + 1 : 0;
        if (phase.quietVideoSamples >= (windowsWan || !desktop && interactive ? 4 : 3) * (scrolling ? 2 : 1)) {
          const headroom = (interactive || automaticPicture) && hasEstimate ? Math.max(cap * 1.06, available * 0.9) : ceiling;
          let probe;
          if (windowsWan) {
            probe = hasEstimate ? Math.min(cap * 1.18, Math.max(cap, available * 0.9)) : cap * 1.08;
          } else {
            probe = desktop ? Math.max(cap * 1.22, cap + 220000) : Math.min(cap * 1.2, headroom);
          }
          next = Math.min(ceiling, probe);
          phase.quietVideoSamples = 0;
        }
      }
      next = Math.round(next);
      const oldResolution = phase.videoResolution ?? defaultCaptureResolution;
      let resolution = oldResolution;
      if (automaticResolution) {
        const limit = automaticResolutionLimit(track);
        const targetFps = Math.min(defaultCaptureRate, quality.framerate || defaultCaptureRate);
        const budget = hasEstimate && busy ? Math.min(next, available * 0.9) : next;
        const recommended = automaticResolutions.find(size => size <= limit &&
          budget >= videoBitsPerFrame(track, size) * targetFps) ?? 720;
        phase.resolutionRecoverySamples = recommended > oldResolution && !playbackRecovering && sendDelay < queueWarning
          ? (phase.resolutionRecoverySamples ?? 0) + 1 : 0;
        if (recommended < oldResolution || phase.resolutionRecoverySamples >= (scrolling ? 12 : 6)) resolution = recommended;
      }
      const oldRate = phase.videoFrameRate ?? defaultCaptureRate;
      const encodedFrames = outbound.framesEncoded - previous.framesEncoded;
      const canUseFrameCost = automaticFps && this.native?.platform === 'windows' && this.control && !this.peerStartedViewOnly &&
        !processingPressure && (!windowsWan || !encoderSlow) && !playbackRecovering && !phase.bufferWarning && sendDelay < queueWarning &&
        resolution === oldResolution && encodedFrames >= 5 && interval > 0 && interval <= 2000;
      const observedBitsPerFrame = canUseFrameCost ? (outbound.bytesSent - previous.bytesSent) * 8 / encodedFrames : undefined;
      const rateBudget = hasEstimate && busy ? Math.min(next, available * 0.9) : next;
      let rate = automaticFps ? automaticFrameRate(track, canUseFrameCost ? rateBudget : next,
        automaticResolution ? resolution : quality.resolution || defaultCaptureResolution, observedBitsPerFrame) : defaultCaptureRate;
      const responsiveLan = desktopControl && phase.localNetwork && automaticFps &&
        (automaticResolution ? resolution : quality.resolution) <= defaultCaptureResolution &&
        pair?.currentRoundTripTime < 0.045 && sendDelay < queueWarning && !phase.bufferWarning &&
        !playbackRecovering && !processingPressure && outbound.qualityLimitationReason !== 'cpu' &&
        !(encodeMs >= 900 / defaultCaptureRate);
      // The full-screen bit estimate is conservative for desktop motion. In a healthy
      // LAN session, give the encoder a 60 fps target and let its bitrate cap bound traffic.
      if (responsiveLan) rate = defaultCaptureRate;
      if (windowsWan && automaticFps && !processingPressure && !shouldReduceBitrate && !playbackRecovering &&
          !phase.bufferWarning && sendDelay < queueWarning) {
        // After a quiet recovery window, probe a higher cadence without increasing the bitrate cap.
        rate = Math.max(rate, encoderSlow || !busy ? Math.max(30, oldRate) : 30);
      }
      // A busy but responsive path needs a useful scroll cadence, even when each frame has more motion.
      if (scrolling && automaticFps && !processingPressure && rateBudget >= 1500000) rate = Math.max(rate, 30);
      if (stableCadence && automaticFps) {
        // Preserve a 30 fps target through transient congestion. Below 30, wait for
        // sustained compute pressure or a WAN queue that persists at the bitrate floor.
        const recentSample = interval >= 160 && interval <= 1500;
        const strugglingAtFloor = interactive && cap <= minimum && hasEstimate && available < minimum &&
          busy && (sendDelay >= queueLimit || playbackPressure);
        const sustainedRisk = recentSample && oldRate <= 30 && (processingPressure || strugglingAtFloor);
        phase.lowCadenceMs = sustainedRisk ? (phase.lowCadenceMs ?? 0) + interval : 0;
        rate = phase.lowCadenceMs >= desktopCadenceBackoffMs ? 15 :
          processingPressure ? 30 : Math.max(30, rate);
        const recoveringCadence = oldRate < 30 && recentSample && !processingPressure && !playbackPressure &&
          !phase.bufferWarning && !shouldReduceBitrate && sendDelay < queueWarning;
        phase.stableCadenceMs = recoveringCadence ? (phase.stableCadenceMs ?? 0) + interval : 0;
        if (oldRate < 30) rate = phase.stableCadenceMs >= desktopCadenceRecoveryMs ? 30 : oldRate;
      } else if (automaticFps && processingPressure) {
        rate = Math.min(rate, oldRate > 30 ? 30 : 15);
      }
      phase.frameRecoverySamples = !playbackRecovering && rate > oldRate && sendDelay < queueWarning ? (phase.frameRecoverySamples ?? 0) + 1 : 0;
      const recoverySamples = responsiveLan && now < phase.captureBurstUntil ? 2 : scrolling ? 12 : 6;
      if (rate > oldRate && !(stableCadence && oldRate < 30) && phase.frameRecoverySamples < recoverySamples) rate = oldRate;
      if ((next !== cap || resolution !== oldResolution || rate !== oldRate) &&
          await setVideoEncoderLimits(phase, quality, next, current, rate) && current()) {
        phase.videoBitrateCap = next;
        phase.videoResolution = resolution;
        phase.videoFrameRate = rate;
        if (stableCadence && rate !== oldRate) phase.frameRecoverySamples = 0;
        if (next < cap) phase.lastVideoBackoff = now;
      }
    }

    async startHevc(phase) {
      try {
        await phase.shareReady;
        const quality = this.videoQuality || FlashSession.defaultVideoQuality;
        const desktopDirect = phase.desktopQuality && phase.localNetwork && !this.peerStartedViewOnly &&
          phase.hevcRtpFailed && !phase.desktopHevcFailed && quality.resolution > 0 && quality.resolution <= defaultCaptureResolution;
        if (!this.peerHevc || (!desktopDirect && phase.rtpHevc && !phase.hevcRtpFailed) || !phase.connected || this.phase !== phase ||
            this.closed || phase.hevc || phase.adjustingQuality || phase.switchingDisplay || !phase.videoSender?.track) return;
        const sender = phase.videoSender;
        // Keep the paced RTP path first. Native HEVC is a recovery route for desktop peers.
        if (!desktopDirect && (quality.resolution === 0 || quality.framerate === 0 || (this.peerAutomaticQuality && !quality.bitrate))) return;
        const ceiling = videoBitrateCeiling(phase, quality, sender.track);
        const bitrate = desktopDirect && !quality.bitrate ? Math.min(ceiling, 5000000) : phase.interactiveWan
          ? Math.min(ceiling, Math.max(850000, Math.min(2600000, Math.round(ceiling * 0.55))))
          : ceiling;
        const setActive = active => {
          phase.hevcSwitch = updateVideoSender(phase, params => {
            if (this.closed || this.phase !== phase || (!active && !phase.connected) || params.encodings[0].active === active)
              return false;
            params.encodings[0].active = active;
          });
          return phase.hevcSwitch;
        };
        const live = desktopDirect && this.peerDesktopDirectPaint;
        const channel = phase.pc.createDataChannel(live ? 'flash-hevc-live' : 'flash-hevc');
        const fps = quality.framerate || defaultCaptureRate;
        const encodeQuality = { framerate: phase.interactiveWan ? Math.min(defaultCaptureRate, fps) : fps };
        phase.desktopNativeHevc = desktopDirect;
        phase.hevc = FlashHevc.send(channel, this.native, sender.track, encodeQuality, bitrate,
          () => setActive(false), () => {
            phase.hevc = null;
            phase.desktopNativeHevc = false;
            if (desktopDirect && phase.connected && !phase.adjustingQuality && !phase.switchingDisplay) phase.desktopHevcFailed = true;
            void setActive(true).then(applied => {
              if (applied && !this.closed && this.phase === phase) this.captureRefreshTrack = sender.track;
            }).catch(() => {
              if (phase.connected && this.phase === phase && !this.closed) this.routeTimeout(phase);
            });
          }, live);
      } catch (error) { console.warn('HEVC 通道未启动', error.message); }
    }

    async recoverHevcRtp(phase) {
      phase.hevcRtpFailed = true;
      try {
        await updateVideoSender(phase, params => {
          const preferred = this.native.platform === 'windows' ? ['h264', 'av1'] : ['vp8', 'h264', 'vp9', 'av1'];
          const codec = preferred.map(name => params.codecs.find(item => item.mimeType.toLowerCase() === 'video/' + name)).find(Boolean);
          if (!codec) throw Error('没有可用的兼容视频编码');
          params.encodings[0].codec = codec;
        });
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
      if (viewOnly && this.phase) this.phase.pendingClipboardText = undefined;
      if (this.role === 'controller') this.phase?.clipboard?.setEnabled(!viewOnly);
      if (this.role === 'controller' && this.control && this.phase?.controlChannel?.readyState === 'open') {
        try {
          this.phase.controlChannel.send(JSON.stringify({ type: 'viewer-mode', viewOnly }));
          if (this.clipboardSupported) this.phase.controlChannel.send(JSON.stringify({ type: 'clipboard-watch', enabled: !viewOnly }));
          if (!viewOnly) this.requestHostAudioMute();
        } catch { /* The connection is closing. */ }
      }
    }

    reportCursorShape(phase) {
      if (this.closed || !this.cursorShapes || this.peerStartedViewOnly || this.phase !== phase ||
          !phase?.connected || phase.controlChannel?.readyState !== 'open' ||
          !this.hostCursorShape || this.hostCursorShape === phase.sentCursorShape) return;
      clearTimeout(phase.cursorTimer);
      if (phase.controlChannel.bufferedAmount >= 16384) {
        phase.cursorTimer = setTimeout(() => this.reportCursorShape(phase), 30);
        return;
      }
      try {
        phase.controlChannel.send(JSON.stringify({ type: 'cursor-shape', shape: this.hostCursorShape }));
        phase.sentCursorShape = this.hostCursorShape;
      } catch { /* The session is closing. */ }
    }

    syncClipboardText(text) {
      const phase = this.phase;
      if (this.role !== 'controller' || !this.clipboardTextSync || this.clipboardViewOnly || !phase?.connected ||
          typeof text !== 'string' || !text || text.length > 8192 || text.includes('\0')) return;
      phase.pendingClipboardText = phase.clipboard?.syncText(text) ? undefined : text;
    }

    requestHostAudioMute(muted) {
      const phase = this.phase;
      const channel = phase?.controlChannel;
      if (!this.hostAudioMuteAllowed || this.clipboardViewOnly || this.role !== 'controller' ||
          !phase?.connected || channel?.readyState !== 'open' || phase.audioMuteRequest) return false;
      const id = phase.audioMuteId = (phase.audioMuteId ?? 0) + 1;
      const changing = typeof muted === 'boolean';
      try { channel.send(JSON.stringify({ type: 'audio-output-mute', id, muted })); }
      catch { return false; }
      const timer = setTimeout(() => {
        phase.audioMuteRequest = null;
        if (this.phase === phase) this.notify('audio-output-mute', { failed: changing });
      }, 3500);
      phase.audioMuteRequest = { id, changing, timer };
      this.notify('audio-output-mute', {});
      return true;
    }

    async handleHostAudioMute(phase, { id, muted }) {
      if (this.role !== 'host' || !this.control || !this.native.hostAudioMute || this.peerStartedViewOnly ||
          !Number.isSafeInteger(id) || id < 1 || (muted !== undefined && typeof muted !== 'boolean')) return;
      if (phase.audioMuteBusy) return;
      phase.audioMuteBusy = true;
      let state;
      try {
        await phase.shareReady;
        if (this.phase !== phase || !phase.connected || this.peerStartedViewOnly) return;
        state = await this.native.hostAudioMute(muted);
      } catch { /* The selected audio output may have been disconnected. */ }
      finally { phase.audioMuteBusy = false; }
      if (this.phase !== phase || !phase.connected || phase.controlChannel?.readyState !== 'open') return;
      try { phase.controlChannel.send(JSON.stringify({ type: 'audio-output-mute-result', id, muted: state })); }
      catch { /* The connection is closing. */ }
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
        clearTimeout(phase.cursorTimer);
        phase.sentCursorShape = undefined;
        if (this.role === 'host' && this.screenAnnotations) this.native.paintScreenAnnotation('clear');
        phase.videoSendStats = undefined;
        phase.playbackStats = phase.viewerPlayback = phase.playbackPressureTime = undefined;
        phase.bufferWarning = false;
        phase.queuedVideoSamples = phase.quietVideoSamples = 0;
        phase.resolutionRecoverySamples = phase.frameRecoverySamples = 0;
        phase.lowCadenceMs = phase.stableCadenceMs = 0;
        phase.lastVideoBackoff = undefined;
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

    sendInput(input, batchedScroll = false) {
      const phase = this.phase;
      if (this.closed || this.role !== 'controller' || !this.control || !this.phase?.connected || this.displayPending || phase.desktopPending) return;
      if (input.action === 'androidNavigation' && !this.androidNavigation) return;
      // Keep button and key transitions ordered on the same stream for the life of the connection.
      const channel = phase.inputLane ??= phase.inputChannel?.readyState === 'open' ? phase.inputChannel : phase.controlChannel;
      if (channel?.readyState !== 'open') return;
      const interactivePointer = this.desktopLatency || this.mobileInput;
      if (interactivePointer && !batchedScroll) {
        if (input.action === 'scroll') { this.queueScroll(phase, input); return; }
        if (input.action === 'reset') this.clearScroll(phase);
        else this.flushScroll(phase);
      }
      if (input.action === 'move') {
        if (this.captureMode === 'frames' && !phase.controllerMouseButtons) return;
        phase.latestMove = input;
        const elapsed = performance.now() - (phase.moveTime ?? -Infinity);
        const startsDrag = interactivePointer && phase.controllerMouseButtons && !phase.dragMovementSent;
        if (startsDrag || elapsed >= 8) this.flushMove(phase);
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
          phase.controllerMouseButtons = 0;
          phase.dragMovementSent = false;
          try { channel.send(JSON.stringify({ action: 'reset', barrier: ++phase.pointerBarrier })); } catch { /* Closing. */ }
        }
        phase.inputCongested = true;
        return;
      }
      phase.inputCongested = false;
      // A button, scroll, or reset carries its own position or cancels pending movement.
      if (pointerBarriers.has(input.action)) {
        if ((interactivePointer || this.captureMode === 'frames') && input.action === 'up' && phase.controllerMouseButtons)
          this.flushMove(phase, true);
        this.clearMoves(phase);
        phase.moveTime = undefined;
        input = { ...input, barrier: ++phase.pointerBarrier };
      }
      if (input.action === 'down') phase.controllerMouseButtons = (phase.controllerMouseButtons ?? 0) | (1 << input.button);
      if (input.action === 'up') phase.controllerMouseButtons = (phase.controllerMouseButtons ?? 0) & ~(1 << input.button);
      if (input.action === 'reset') phase.controllerMouseButtons = 0;
      if (!phase.controllerMouseButtons) phase.dragMovementSent = false;
      try { channel.send(JSON.stringify(input)); } catch { /* Connection is closing. */ }
    }

    queueScroll(phase, input) {
      const now = performance.now();
      phase.viewerScrollUntil = now + scrollActiveMs;
      const pending = phase.pendingScroll;
      // Preserve the location and direction of the wheel, and avoid clipping the merged delta in the native input helper.
      const limit = 320;
      if (pending && (pending.x !== input.x || pending.y !== input.y ||
          pending.deltaX * input.deltaX < 0 || pending.deltaY * input.deltaY < 0 ||
          Math.abs(pending.deltaX + input.deltaX) > limit || Math.abs(pending.deltaY + input.deltaY) > limit)) {
        this.flushScroll(phase);
      }
      if (phase.pendingScroll) {
        phase.pendingScroll.deltaX += input.deltaX;
        phase.pendingScroll.deltaY += input.deltaY;
      } else {
        phase.pendingScroll = { ...input };
      }
      const wait = scrollInputInterval - (now - (phase.lastScrollSent ?? -Infinity));
      if (wait <= 0 || Math.abs(input.deltaX) > limit || Math.abs(input.deltaY) > limit) this.flushScroll(phase);
      else phase.scrollTimer ??= setTimeout(() => this.flushScroll(phase), wait);
    }

    clearScroll(phase) {
      clearTimeout(phase.scrollTimer);
      phase.scrollTimer = phase.pendingScroll = undefined;
    }

    flushScroll(phase) {
      const input = phase.pendingScroll;
      this.clearScroll(phase);
      if (!input || this.phase !== phase || this.closed || !phase.connected) return;
      phase.lastScrollSent = performance.now();
      this.sendInput(input, true);
    }

    clearMoves(phase) {
      clearTimeout(phase.moveTimer);
      clearTimeout(phase.settleTimer);
      phase.moveTimer = null;
      phase.latestMove = null;
    }

    flushMove(phase, beforeRelease = false) {
      clearTimeout(phase.moveTimer);
      phase.moveTimer = null;
      const input = phase.latestMove;
      if (!input || this.closed || this.phase !== phase || !phase.connected || this.displayPending) return;
      phase.latestMove = null;
      phase.moveTime = performance.now();
      const reliable = phase.inputLane ?? phase.controlChannel;
      const fast = this.captureMode !== 'frames' && phase.pointerChannel?.readyState === 'open';
      const channel = fast ? phase.pointerChannel : reliable;
      const packet = JSON.stringify({ ...input, seq: ++phase.pointerSeq, barrier: phase.pointerBarrier });
      const startsDrag = (this.desktopLatency || this.mobileInput) && phase.controllerMouseButtons && !phase.dragMovementSent;
      try {
        if (channel.readyState === 'open' && channel.bufferedAmount < 4096) channel.send(packet);
        else if (!fast) return;
        // Keep drag transitions ahead of the release even if the fast packet arrives late.
        if (startsDrag || beforeRelease) {
          if (fast && reliable.readyState === 'open' && reliable.bufferedAmount < 4096) reliable.send(packet);
          else if (fast) return;
          phase.dragMovementSent = true;
          clearTimeout(phase.settleTimer);
          return;
        }
      } catch { return; }
      if (fast) {
        clearTimeout(phase.settleTimer);
        phase.settleTimer = setTimeout(() => {
          if (this.phase === phase && phase.connected && !this.displayPending &&
              reliable.readyState === 'open' && reliable.bufferedAmount < 4096) {
            try { reliable.send(packet); } catch { /* Session ended. */ }
          }
        }, 48);
      }
    }

    setViewerQuality(bitrate, framerate, resolution) {
      const channel = this.phase?.controlChannel;
      if (this.closed || this.role !== 'controller' || !this.viewerOptions || !this.phase?.connected ||
          channel?.readyState !== 'open') return false;
      if (!this.automaticQualityOptions) {
        if (framerate === 0) framerate = defaultCaptureRate;
        if (resolution === 0) resolution = defaultCaptureResolution;
      }
      const quality = { bitrate, framerate, resolution };
      try {
        channel.send(JSON.stringify({ type: 'video-quality', ...quality }));
        if (this.native?.platform === 'android') {
          this.phase.androidDecode = resolution === 0 ? { quality, cap: 0, slow: 0, clear: 0, nextChange: performance.now() + 3000 } : undefined;
        }
        return quality;
      }
      catch { return false; }
    }

    canSyncAnnotations() {
      const phase = this.phase;
      return !this.closed && this.role === 'controller' && this.control && this.screenAnnotations &&
        phase?.connected && phase.controlChannel?.readyState === 'open' && !this.clipboardViewOnly &&
        !this.displayPending && !phase.desktopPending && !this.privacyEnabled && !this.monitorsOff;
    }

    sendScreenAnnotation(action, points) {
      const phase = this.phase;
      const channel = phase?.controlChannel;
      if (this.closed || this.role !== 'controller' || !this.control || !this.screenAnnotations ||
          !phase?.connected || channel?.readyState !== 'open') return false;
      if (action !== 'clear' && (!this.canSyncAnnotations() || channel.bufferedAmount >= 16384)) return false;
      try {
        channel.send(JSON.stringify({ type: 'screen-annotation', action, display: this.displayIndex, points }));
        return true;
      } catch { return false; }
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
      }, action === 'new' ? 55000 : action === 'close' ? 35000 : 8000);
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
          !['virtual', 'virtual-off', 'super', 'super-off', 'privacy', 'privacy-off', 'normal', 'monitors-off', 'monitors-on'].includes(mode)) return;
      const sendResult = result => {
        if (this.phase !== phase || this.closed || phase.controlChannel?.readyState !== 'open') return;
        try {
          phase.controlChannel.send(JSON.stringify({ type: 'screen-mode-result', mode, index: this.displayIndex,
            ok: result.ok === true, error: result.error, virtualActive: this.virtualActive === true,
            superActive: this.superActive === true, monitorsOff: this.monitorsOff === true }));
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
        if (typeof result.monitorsOff === 'boolean') this.monitorsOff = result.monitorsOff;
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
        const createdForPrivacy = mode === 'monitors-off' && !this.virtualActive;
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
        if (mode === 'monitors-off') {
          result = await callMode('monitors-off-active');
          if (!result?.ok) return;
          this.removePrivacyMonitor = createdForPrivacy || this.removePrivacyMonitor;
          if (!await captureTarget(result.index, true)) {
            const restored = await callMode('monitors-on');
            if (restored?.ok) await captureTarget(restored.index, true);
            result = { ok: false, error: '无法采集隐私显示器。' };
          }
        }
        if (mode === 'monitors-on' && this.removePrivacyMonitor) {
          result = await callMode('virtual-off-commit');
          if (result?.ok) this.removePrivacyMonitor = false;
        }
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

    async switchDisplay(phase, index, refresh = false, sameDisplay = false, qualityOverride) {
      if (!this.native.prepareDisplay || !Number.isInteger(index) || index < 0 || index >= this.displayCount ||
          phase.switchingDisplay || (phase.adjustingQuality && !qualityOverride)) return false;
      phase.switchingDisplay = true;
      phase.refreshingSameDisplay = refresh && index === this.displayIndex;
      let replacement;
      let prepared = false;
      let swapped = false;
      let ok = false;
      const sender = phase.pc.getSenders().find(item => item.track?.kind === 'video');
      try {
        if (sender && (refresh || index !== this.displayIndex)) {
          phase.hevc?.close();
          await phase.hevcSwitch;
          const sourceId = await this.native.prepareDisplay(index, sameDisplay);
          prepared = Boolean(sourceId);
          if (prepared) {
            replacement = await this.captureVideo(sourceId);
            if (this.closed || this.phase !== phase) return;
            const track = replacement.getVideoTracks()[0];
            track.contentHint = this.control && !this.peerStartedViewOnly ? 'motion' : 'detail';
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
      if (![0, 8, 14, 30].includes(bitrate) || ![0, 15, 30, 60, 90, 120, 144].includes(framerate) ||
          (resolution !== undefined && resolution !== 0 && !resolutionWidths.has(resolution))) return;
      if (phase.adjustingQuality || phase.switchingDisplay || (phase.screenBusy && !duringScreenMode)) { phase.pendingQuality = message; return; }
      const sender = phase.pc.getSenders().find(item => item.track?.kind === 'video');
      if (!sender) return;
      phase.adjustingQuality = true;
      let ok = false;
      try {
        phase.hevc?.close();
        await phase.hevcSwitch;
        const currentQuality = this.videoQuality ?? FlashSession.defaultVideoQuality;
        const adaptivePicture = resolution === 0 || framerate === 0;
        const cap = phase.interactiveWan || adaptivePicture ? phase.videoBitrateCap : undefined;
        const rate = framerate === 0 && currentQuality.framerate === 0 ? phase.videoFrameRate ?? defaultCaptureRate : defaultCaptureRate;
        if (!await setVideoEncoderLimits(phase, message, cap, () => true, rate)) return;
        this.videoQuality = { bitrate, resolution, framerate };
        phase.videoBitrateCap = cap;
        if (resolution !== currentQuality.resolution) phase.videoResolution = undefined;
        phase.videoFrameRate = rate;
        phase.videoSendStats = undefined;
        phase.queuedVideoSamples = phase.quietVideoSamples = 0;
        phase.resolutionRecoverySamples = phase.frameRecoverySamples = 0;
        phase.lowCadenceMs = phase.stableCadenceMs = 0;
        phase.lastVideoBackoff = undefined;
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

    receiveControl(phase, data) {
      if (this.phase !== phase || !phase.connected || typeof data !== 'string' || data.length > 50000) return;
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (message?.type === 'cursor-shape') {
        if (this.role === 'controller' && this.cursorShapes && !this.clipboardViewOnly) {
          const cursor = cursorCssValue(message.shape);
          if (cursor) this.notify('cursor-shape', cursor);
        }
        return;
      }
      if (message?.type === 'screen-annotation') {
        if (data.length > 1600 || this.role !== 'host' || !this.control || !this.screenAnnotations ||
            message.display !== this.displayIndex) return;
        const { action, points } = message;
        if (action === 'clear') this.native.paintScreenAnnotation('clear');
        else if ((action === 'start' || action === 'append') && !this.peerStartedViewOnly &&
            !phase.desktopAction && !phase.screenBusy && (!phase.switchingDisplay || phase.refreshingSameDisplay)) {
          this.native.paintScreenAnnotation(action, points);
        }
        return;
      }
      if (message?.type === 'route-query' && phase.network) {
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
      if (message?.type === 'route-endpoint' && phase.network && typeof message.address === 'string' &&
          Object.hasOwn(phase.network.matches, message.address) && Number.isInteger(message.port) && Number.isInteger(message.peerPort)) {
        phase.peerEndpoint = { address: message.address, port: message.port, peerPort: message.peerPort, time: performance.now() };
        return;
      }
      if (message?.type === 'session-ended') {
        this.close('对方已退出会话。');
        return;
      }
      if (message?.type === 'audio-output-mute') {
        void this.handleHostAudioMute(phase, message);
        return;
      }
      if (message?.type === 'audio-output-mute-result' && this.role === 'controller' &&
          phase.audioMuteRequest && message.id === phase.audioMuteRequest.id) {
        const { changing, timer } = phase.audioMuteRequest;
        clearTimeout(timer);
        phase.audioMuteRequest = null;
        const known = typeof message.muted === 'boolean';
        if (known) phase.hostAudioMuted = message.muted;
        this.notify('audio-output-mute', { failed: changing && !known });
        return;
      }
      if (this.role === 'host' && message?.type === 'viewer-mode' && typeof message.viewOnly === 'boolean') {
        if (this.peerStartedViewOnly && !message.viewOnly) phase.sentCursorShape = undefined;
        this.peerStartedViewOnly = message.viewOnly;
        if (message.viewOnly) {
          phase.viewerPlayback = phase.playbackPressureTime = undefined;
          phase.bufferWarning = false;
        }
        const track = phase.videoSender?.track;
        if (track && this.control) track.contentHint = message.viewOnly ? 'detail' : 'motion';
        this.native.reportViewerMode?.(message.viewOnly);
        if (!message.viewOnly) this.reportCursorShape(phase);
        return;
      }
      if (message?.type === 'video-playback') {
        if (this.role !== 'host' || (!this.peerInteractiveVideo && !this.desktopLatency) || !this.control || this.peerStartedViewOnly) return;
        const { bufferMs, decodeMs } = message;
        const valid = delay => Number.isFinite(delay) && delay >= 0 && delay <= 2000;
        const now = performance.now();
        const interval = now < phase.scrollUntil ? 180 : phase.desktopQuality || phase.mobileVideo ? desktopVideoSampleMs - 20 : 400;
        if ((!valid(bufferMs) && !valid(decodeMs)) || now - (phase.lastPlaybackReport ?? -Infinity) < interval) return;
        phase.lastPlaybackReport = now;
        phase.viewerPlayback = { time: now, bufferMs: valid(bufferMs) ? bufferMs : 0, decodeMs: valid(decodeMs) ? decodeMs : 0 };
        return;
      }
      if (this.control && this.clipboardSupported) {
        if (message?.type === 'clipboard-watch' && this.role === 'host') {
          if (this.clipboardBridge) {
            phase.clipboardEnabled = message.enabled === true;
            phase.clipboard?.setEnabled(phase.clipboardEnabled);
          } else if (this.native.readHostClipboard) this.watchClipboard(phase, message.enabled === true);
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
            ['native', 'compatibility', 'dxgi', 'gpu'].includes(message.capturePath)) {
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
          if (this.monitorPrivacy && typeof message.monitorsOff === 'boolean') this.monitorsOff = message.monitorsOff;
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
      this.receiveInput(phase, message);
    }

    receiveInputPacket(phase, data, pointerOnly = false) {
      if (this.phase !== phase || !phase.connected || typeof data !== 'string' || data.length > 4096) return;
      let message;
      try { message = JSON.parse(data); } catch { return; }
      if (pointerOnly && (message?.action !== 'move' || !Number.isSafeInteger(message.seq))) return;
      this.receiveInput(phase, message);
    }

    receiveInput(phase, message) {
      if (this.role !== 'host' || !this.control || phase.desktopAction || (phase.switchingDisplay && !phase.refreshingSameDisplay)) return;
      const input = parseInput(message);
      if (!input || (input.action === 'androidNavigation' && this.native.platform !== 'android') ||
          ((input.action.startsWith('key') || input.action === 'text') && !this.native.capabilities.keyboard) ||
          (input.action.startsWith('touch') && !this.native.capabilities.touch)) return;
      const now = performance.now();
      if (input.action === 'move' && Number.isSafeInteger(message.seq)) {
        if (message.seq <= phase.pointerSeq) return;
        if (message.barrier !== phase.pointerBarrier) {
          // The unreliable pointer packet can overtake the reliable button-down that it belongs to.
          if ((phase.desktopQuality || this.mobileInput) && message.barrier === phase.pointerBarrier + 1 &&
              (!phase.pendingBarrierMove || message.seq > phase.pendingBarrierMove.message.seq)) {
            phase.pendingBarrierMove = { message, time: now };
          }
          return;
        }
        phase.pointerSeq = message.seq;
      } else if (Number.isSafeInteger(message.barrier) && pointerBarriers.has(input.action)) {
        if (message.barrier <= phase.pointerBarrier) return;
        phase.pointerBarrier = message.barrier;
      }
      if (!phase.inputTime || now - phase.inputTime >= 1000) { phase.inputTime = now; phase.inputCount = 0; }
      if (++phase.inputCount > 250) {
        if (phase.inputCount === 251) this.resetInput();
        return;
      }
      try {
        Promise.resolve(this.native.input(input)).catch(() => {});
        if (!phase.desktopQuality && !phase.mobileVideo) return;
        if (input.action === 'down') phase.mouseButtons = (phase.mouseButtons ?? 0) | (1 << input.button);
        if (input.action === 'up') phase.mouseButtons = (phase.mouseButtons ?? 0) & ~(1 << input.button);
        if (input.action === 'reset') {
          phase.mouseButtons = 0;
          phase.pendingBarrierMove = undefined;
          phase.scrollUntil = undefined;
          return;
        }
        if (['down', 'up', 'tap', 'keyDown', 'scroll'].includes(input.action) || (input.action === 'move' && phase.mouseButtons)) {
          phase.captureBurstUntil = now + (phase.localNetwork ? 280 : 160);
        }
        if (input.action === 'scroll') phase.scrollUntil = now + scrollActiveMs;
        const pending = phase.pendingBarrierMove;
        if (pending && pending.message.barrier <= phase.pointerBarrier) {
          phase.pendingBarrierMove = undefined;
          if (pending.message.barrier === phase.pointerBarrier && now - pending.time <= 150) this.receiveInput(phase, pending.message);
        }
      } catch { /* Invalid or stale input is discarded. */ }
    }

    resetInput() {
      if (this.phase) {
        this.clearScroll(this.phase);
        this.phase.pendingBarrierMove = undefined;
        this.phase.mouseButtons = 0;
        this.phase.controllerMouseButtons = 0;
        this.phase.dragMovementSent = false;
        this.phase.captureBurstUntil = undefined;
        this.phase.scrollUntil = this.phase.viewerScrollUntil = this.phase.lastScrollSent = undefined;
      }
      if (this.role === 'host' && this.control) Promise.resolve(this.native.input({ action: 'reset' })).catch(() => {});
    }

    sendFrame() {
      const phase = this.phase;
      const channel = phase?.frameChannel;
      const frame = this.lastFrame;
      if (this.role !== 'host' || !phase?.connected || channel?.readyState !== 'open' || !frame || frame === phase.lastFrameSent) return;
      const now = performance.now();
      if (channel.bufferedAmount > FRAME_CHUNK) {
        phase.frameBlockedSince ??= now;
        return;
      }
      if (this.native.captureFramePacing) {
        const delayed = now - (phase.frameBlockedSince ?? now) >= 24;
        phase.delayedFrames = delayed ? (phase.delayedFrames || 0) + 1 : 0;
        phase.clearFrames = delayed ? 0 : (phase.clearFrames || 0) + 1;
        if ((!phase.frameConstrained && phase.delayedFrames >= 3) || (phase.frameConstrained && phase.clearFrames >= 45)) {
          phase.frameConstrained = !phase.frameConstrained;
          this.native.captureFramePacing(phase.frameConstrained);
        }
      }
      phase.frameBlockedSince = undefined;
      let source;
      try {
        source = Uint8Array.fromBase64 ? Uint8Array.fromBase64(frame) : Uint8Array.from(atob(frame), char => char.charCodeAt(0));
      } catch { return; }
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
        bytes.set(source.subarray(offset, offset + length), FRAME_HEADER);
        try { channel.send(bytes); } catch { return; }
      }
      phase.lastFrameSent = frame;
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
      const assemblies = phase.frameAssemblies ??= new Map();
      let frame = assemblies.get(id);
      if (!frame) {
        if (assemblies.size >= 2) {
          const oldest = Math.min(...assemblies.keys());
          if (id < oldest) return;
          assemblies.delete(oldest);
        }
        frame = { length, parts: new Set(), bytes: new Uint8Array(length) };
        assemblies.set(id, frame);
      }
      if (length !== frame.length || frame.parts.has(part)) return;
      frame.bytes.set(new Uint8Array(data, FRAME_HEADER), offset);
      frame.parts.add(part);
      if (frame.parts.size === count) {
        phase.drawnId = id;
        for (const queuedId of assemblies.keys()) if (queuedId <= id) assemblies.delete(queuedId);
        this.notify('frame', new Blob([frame.bytes], { type: 'image/jpeg' }));
      }
    }

    dropPeer(phase) {
      if (!phase) return;
      if (this.role === 'host' && this.screenAnnotations) this.native.paintScreenAnnotation('clear');
      clearTimeout(phase.fallbackTimer);
      clearTimeout(phase.timer);
      clearTimeout(phase.retryTimer);
      clearTimeout(phase.cursorTimer);
      phase.connected = false;
      if (phase.frameConstrained) this.native.captureFramePacing?.(false);
      phase.hevc?.close();
      this.clearMoves(phase);
      this.clearScroll(phase);
      clearTimeout(phase.clipboardTimer);
      clearTimeout(phase.audioMuteRequest?.timer);
      phase.clipboard?.setEnabled(false);
      clearInterval(phase.desktopTimer);
      clearInterval(phase.videoBudgetTimer);
      clearInterval(phase.playbackTimer);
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
      this.removeCursorShapeListener?.();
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
