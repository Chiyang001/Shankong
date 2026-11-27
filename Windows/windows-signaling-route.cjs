'use strict';

const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const { createServer } = require('node:http');
const { connect, isIP } = require('node:net');

const physicalTimeout = 4500;
const fallbackTimeout = 2500;

function openPhysicalSocket(helper, signal, address, port) {
  return new Promise(resolve => {
    const child = spawn(helper, [address, String(port)], { windowsHide: true });
    let status = '';
    let finished = false;
    const dispose = () => child.kill();
    const timer = setTimeout(() => finish(), physicalTimeout);
    const stop = () => finish();

    function finish(upstream) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (!upstream) dispose();
      resolve(upstream);
    }

    child.once('exit', stop);
    child.once('error', stop);
    child.stdin.on('error', stop);
    child.stderr.setEncoding('utf8').on('data', data => {
      if (finished) return;
      status += data;
      if (status.length > 16) { finish(); return; }
      if (!status.includes('\n')) return;
      if (status.trim() !== 'ready') { finish(); return; }

      // The child's exit can precede stdout EOF. Keep the read pipe open for the final TLS records.
      finish({ writable: child.stdin, readable: child.stdout, dispose });
    });
    if (signal.aborted) finish();
    else signal.addEventListener('abort', stop, { once: true });
  });
}

function openDefaultSocket(signal, address, port) {
  return new Promise(resolve => {
    const socket = connect({ host: address, port, signal });
    const timer = setTimeout(() => { socket.destroy(); resolve(); }, fallbackTimeout);
    socket.once('error', () => { clearTimeout(timer); resolve(); });
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve({ writable: socket, readable: socket, dispose: () => socket.destroy() });
    });
  });
}

async function tunnel(helper, socket, firstChunk, host, port, directHost) {
  // A VPN may accept TCP immediately but never return a TLS ServerHello.
  // Race only the initial TLS handshake. Chromium authenticates the winner and
  // sends account and session data only after its certificate checks succeed.
  const controller = new AbortController();
  const candidates = new Set();
  const hello = [];
  let helloBytes = 0;
  let winner;
  const appendHello = data => {
    helloBytes += data.length;
    if (helloBytes > 65536) { socket.destroy(); return; }
    hello.push(data);
    for (const path of candidates) path.writable.write(data);
  };
  const deadline = setTimeout(() => socket.destroy(), 8500);
  socket.once('close', () => {
    clearTimeout(deadline);
    controller.abort();
    for (const path of candidates) path.dispose();
  });
  socket.on('data', appendHello);
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  if (firstChunk.length) appendHello(firstChunk);

  async function tryRoute(open, delay) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    if (winner || socket.destroyed) return;
    const path = await open(controller.signal);
    if (!path) return;
    if (winner || socket.destroyed) { path.dispose(); return; }
    candidates.add(path);
    const lost = () => {
      if (!candidates.delete(path)) return;
      path.dispose();
      if (winner === path) socket.destroy();
    };
    path.readable.once('error', lost);
    path.writable.once('error', lost);
    path.readable.once('close', lost);
    // Wait for a handshake record, not a TCP connect or a TLS alert.
    path.readable.once('readable', () => {
      const prefix = path.readable.read(1);
      if (!prefix || prefix[0] !== 22 || winner || socket.destroyed) { lost(); return; }
      winner = path;
      clearTimeout(deadline);
      socket.removeListener('data', appendHello);
      for (const other of candidates) {
        if (other !== path) { candidates.delete(other); other.dispose(); }
      }
      socket.write(prefix);
      path.readable.pipe(socket);
      socket.pipe(path.writable);
    });
    for (const data of hello) path.writable.write(data);
  }
  const directRoutes = directHost && directHost !== host ? [
    tryRoute(signal => openDefaultSocket(signal, directHost, port), 0),
    tryRoute(signal => openPhysicalSocket(helper, signal, directHost, port), 120),
  ] : [];
  await Promise.all([...directRoutes,
    tryRoute(signal => openDefaultSocket(signal, host, port), directRoutes.length ? 220 : 0),
    tryRoute(signal => openPhysicalSocket(helper, signal, host, port), directRoutes.length ? 400 : 120),
  ]);
  if (!winner && !candidates.size && !socket.destroyed) socket.destroy();
}

async function configureSignalingRoute(session, helper, { url, directHost }) {
  if (!url || !existsSync(helper)) return () => {};
  let endpoint;
  try { endpoint = new URL(url); } catch { return () => {}; }
  const host = endpoint.hostname;
  if (endpoint.protocol !== 'wss:' || !/^[a-z0-9.-]+$/i.test(host)) return () => {};
  const port = Number(endpoint.port || 443);
  const authority = `${host}:${port}`;
  const configured = await session.resolveProxy(`https://${endpoint.host}/`).catch(() => 'DIRECT');
  const fallback = configured.split(';').map(value => value.trim()).filter(value =>
    /^(?:PROXY|HTTPS|SOCKS4?|SOCKS5) [a-zA-Z0-9.:[\]-]+:[0-9]+$/.test(value));
  const routes = [...fallback, 'DIRECT'].join('; ');

  // The loopback connector accepts only the built-in public signaling authority.
  // Chromium retains the original WSS URL, TLS validation, and WebSocket protocol.
  const server = createServer({ headersTimeout: 5000, requestTimeout: 5000 }, (_request, response) => {
    response.writeHead(405, { Connection: 'close' }).end();
  });
  const sockets = new Set();
  server.maxConnections = 32;
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('connect', (request, socket, firstChunk) => {
    if (request.url?.toLowerCase() !== authority) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    void tunnel(helper, socket, firstChunk, host, port, directHost).catch(() => socket.destroy());
  });
  const stop = () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const listener = server.address().port;
    const script = `function FindProxyForURL(url, host) {
      if (host === ${JSON.stringify(host)} && (url.indexOf(${JSON.stringify(`wss://${endpoint.host}/`)}) === 0 ||
          url.indexOf(${JSON.stringify(`wss://${authority}/`)}) === 0)) return ${JSON.stringify("PROXY 127.0.0.1:" + listener + "; " + routes)};
      return "DIRECT";
    }`;
    await session.setProxy({ mode: 'pac_script', pacScript: 'data:application/x-ns-proxy-autoconfig,' + encodeURIComponent(script) });
    return stop;
  } catch {
    stop();
    await session.setProxy({ mode: 'system' });
    return () => {};
  }
}

// A VPN can resolve the built-in STUN hostname to a synthetic IP. Keep the
// advertised hostname and also try the packaged IP for this same service.
function stunFallbackUrls(config, signalUrl, servers) {
  if (!config.url || !isIP(config.directHost || '') || !Array.isArray(servers)) return [];
  const endpoint = new URL(config.url);
  if (endpoint.pathname === '/') endpoint.pathname = '/ws';
  if (signalUrl !== endpoint.href) return [];

  const address = isIP(config.directHost) === 6 ? '[' + config.directHost + ']' : config.directHost;
  const advertised = new Set(servers.flatMap(server => [server?.urls].flat()));
  const extra = new Set();
  for (const url of advertised) {
    if (typeof url !== 'string') continue;
    const match = /^stun:([a-z0-9.-]+)(:\d{1,5})?$/i.exec(url);
    if (!match || match[1].toLowerCase() !== endpoint.hostname) continue;
    const fallback = 'stun:' + address + (match[2] || '');
    if (!advertised.has(fallback)) extra.add(fallback);
  }
  return [...extra];
}

module.exports = { configureSignalingRoute, stunFallbackUrls };
