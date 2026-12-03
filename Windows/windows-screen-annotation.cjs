'use strict';

const { release } = require('node:os');
const { BrowserWindow } = require('electron');

// Older Windows versions may substitute a black rectangle for an excluded window.
const supported = Number(release().split('.')[2]) >= 19041;

function installCanvas() {
  const canvas = document.querySelector('canvas');
  const ink = canvas.getContext('2d');
  const strokes = [];
  let frame;

  function paint() {
    frame = undefined;
    const ratio = devicePixelRatio;
    const width = Math.round(innerWidth * ratio);
    const height = Math.round(innerHeight * ratio);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    ink.clearRect(0, 0, width, height);
    ink.lineCap = ink.lineJoin = 'round';
    for (const points of strokes) {
      const [first] = points;
      ink.beginPath();
      ink.moveTo(first.x * width, first.y * height);
      for (const point of points) ink.lineTo(point.x * width, point.y * height);
      if (points.length === 1) ink.lineTo(first.x * width + 0.01, first.y * height);
      ink.lineWidth = 5 * ratio;
      ink.strokeStyle = '#191919';
      ink.stroke();
      ink.lineWidth = 2 * ratio;
      ink.strokeStyle = '#fff';
      ink.stroke();
    }
  }

  function queuePaint() { frame ??= requestAnimationFrame(paint); }
  addEventListener('resize', queuePaint);
  window.applyAnnotation = packets => {
    for (const { action, points } of packets) {
      if (action === 'start') {
        if (strokes.length === 60) strokes.shift();
        strokes.push([]);
      }
      const stroke = strokes.at(-1);
      if (stroke) stroke.push(...points.slice(0, 1500 - stroke.length));
    }
    queuePaint();
  };
}

const page = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
  <style>html,body,canvas{margin:0;display:block;width:100%;height:100%;overflow:hidden}</style>
  <canvas aria-hidden="true"></canvas><script>(${installCanvas.toString()})();</script>`);

function createScreenAnnotation() {
  let overlay;
  let rateSince = 0;
  let packetsThisSecond = 0;

  function clear() {
    const window = overlay?.window;
    overlay = undefined;
    if (window && !window.isDestroyed()) window.destroy();
  }

  async function flush(current) {
    if (overlay !== current || !current.ready || current.sending || !current.pending.length) return;
    current.sending = true;
    try {
      while (overlay === current && current.pending.length) {
        const packets = current.pending.splice(0);
        await current.window.webContents.executeJavaScript('window.applyAnnotation(' + JSON.stringify(packets) + ')');
      }
    } catch {
      if (overlay === current) clear();
    } finally {
      current.sending = false;
    }
  }

  function open(display) {
    const window = new BrowserWindow({ ...display.bounds, title: '闪控 · 画面批注',
      frame: false, transparent: true, show: false, focusable: false, skipTaskbar: true,
      hasShadow: false, resizable: false,
      webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false, devTools: false },
    });
    const current = { window, displayId: display.id, pending: [] };
    overlay = current;
    window.setIgnoreMouseEvents(true);
    window.setContentProtection(true);
    window.setAlwaysOnTop(true, 'screen-saver');
    window.setBounds(display.bounds);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.on('render-process-gone', () => { if (overlay === current) clear(); });
    window.on('closed', () => { if (overlay === current) overlay = undefined; });
    void window.loadURL(page).then(() => {
      if (overlay !== current) return;
      current.ready = true;
      window.showInactive();
      void flush(current);
    }).catch(() => { if (overlay === current) clear(); });
  }

  function update(display, packet) {
    if (!supported) return;
    if (packet?.action === 'clear') { clear(); return; }
    const { action, points } = packet || {};
    if (!display || (action !== 'start' && action !== 'append') || !Array.isArray(points) ||
        !points.length || points.length > 16 ||
        points.some(p => !Number.isFinite(p?.x) || !Number.isFinite(p?.y) || p.x < 0 || p.x > 1 || p.y < 0 || p.y > 1)) return;

    const now = performance.now();
    if (now - rateSince >= 1000) { rateSince = now; packetsThisSecond = 0; }
    if (++packetsThisSecond > 100) return;
    if (overlay && overlay.displayId !== display.id) clear();
    if (!overlay) {
      if (action !== 'start') return;
      open(display);
    }
    if (overlay.pending.length >= 120) return;
    overlay.pending.push({ action, points: points.map(({ x, y }) => ({ x, y })) });
    void flush(overlay);
  }

  return { supported, update, clear };
}

module.exports = { createScreenAnnotation };
