'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const globals = { performance: { now: () => 100 }, atob, clearTimeout, setTimeout };
vm.runInNewContext(readFileSync(join(__dirname, '../client/session.js'), 'utf8'), globals);

test('preserves the first and queued final drag moves when fast packets arrive late', () => {
  const controller = new globals.FlashSession({ role: 'controller' });
  controller.control = true;
  controller.desktopLatency = true;
  const ordered = [], fast = [];
  const channel = packets => ({ readyState: 'open', bufferedAmount: 0, send: data => packets.push(data) });
  controller.phase = {
    connected: true, inputChannel: channel(ordered), pointerChannel: channel(fast), pointerSeq: 0, pointerBarrier: 0,
  };

  controller.sendInput({ action: 'down', button: 0, x: 0.2, y: 0.2 });
  controller.sendInput({ action: 'move', x: 0.3, y: 0.2 });
  controller.sendInput({ action: 'move', x: 0.4, y: 0.2 });
  controller.sendInput({ action: 'up', button: 0, x: 0.4, y: 0.2 });
  assert.equal(fast.length, 2);

  const received = [];
  const host = new globals.FlashSession({ role: 'host' });
  host.control = true;
  host.native = { input: input => received.push([input.action, input.x]) };
  host.phase = { connected: true, desktopQuality: true, pointerSeq: 0, pointerBarrier: 0 };
  for (const packet of ordered) host.receiveInputPacket(host.phase, packet);
  for (const packet of fast) host.receiveInputPacket(host.phase, packet, true);

  assert.deepEqual(received, [['down', 0.2], ['move', 0.3], ['move', 0.4], ['up', 0.4]]);
});

test('synchronizes Windows cursor changes on the control channel without sending duplicates', () => {
  const changes = [];
  const viewer = new globals.FlashSession({ role: 'controller', notify: (type, css) => changes.push([type, css]) });
  viewer.cursorShapes = true;
  viewer.phase = { connected: true };
  const host = new globals.FlashSession({ role: 'host' });
  host.cursorShapes = true;
  host.native = {};
  host.phase = { connected: true, controlChannel: { readyState: 'open', bufferedAmount: 0,
    send: packet => viewer.receiveControl(viewer.phase, packet) } };

  for (const shape of ['default', 'text', 'text', 'pointer', 'nwse-resize']) {
    host.hostCursorShape = shape;
    host.reportCursorShape(host.phase);
  }
  assert.deepEqual(changes, ['default', 'text', 'pointer', 'nwse-resize'].map(css => ['cursor-shape', css]));

  host.peerStartedViewOnly = true;
  host.hostCursorShape = 'ew-resize';
  host.reportCursorShape(host.phase);
  assert.equal(changes.length, 4);
  host.receiveControl(host.phase, JSON.stringify({ type: 'viewer-mode', viewOnly: false }));
  assert.deepEqual(changes.at(-1), ['cursor-shape', 'ew-resize']);
});

test('accepts a bounded PNG cursor with a hotspot and rejects arbitrary or stale cursor updates', () => {
  const shapes = [];
  const viewer = new globals.FlashSession({ role: 'controller', notify: (_type, css) => shapes.push(css) });
  viewer.phase = { connected: true };
  const cursor = (shape, phase = viewer.phase) => viewer.receiveControl(phase, JSON.stringify({ type: 'cursor-shape', shape }));
  cursor('text');
  assert.deepEqual(shapes, []);

  viewer.cursorShapes = true;
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aT6sAAAAASUVORK5CYII=';
  cursor('url(https://example.com/cursor.png), auto');
  cursor('image 1 0 ' + png);
  cursor('image 0 0 ' + Buffer.alloc(28).toString('base64'));
  cursor('pointer', { connected: true });
  cursor('image 0 0 ' + png);
  assert.deepEqual(shapes, [`url("data:image/png;base64,${png}") 0 0, default`]);
  viewer.clipboardViewOnly = true;
  cursor('text');
  assert.equal(shapes.length, 1);
});

test('sends the first wheel update immediately and merges nearby updates without delaying a click', t => {
  let now = 100;
  t.mock.method(globals.performance, 'now', () => now);
  const controller = new globals.FlashSession({ role: 'controller' });
  controller.control = controller.desktopLatency = true;
  const sent = [];
  controller.phase = { connected: true, pointerBarrier: 0,
    inputChannel: { readyState: 'open', bufferedAmount: 0, send: packet => sent.push(JSON.parse(packet)) } };
  const scroll = (x, deltaY) => controller.sendInput({ action: 'scroll', x, y: 0.5, deltaX: 0, deltaY });

  scroll(0.3, 18);
  assert.equal(sent.length, 1);
  now += 2;
  scroll(0.3, 14);
  now += 2;
  scroll(0.3, 15);
  assert.equal(sent.length, 1);
  scroll(0.3, -6);
  scroll(0.7, -7);
  controller.sendInput({ action: 'down', x: 0.7, y: 0.5, button: 0 });
  assert.deepEqual(sent.map(({ action, x, deltaY, barrier }) => [action, x, deltaY, barrier]),
    [['scroll', 0.3, 18, 1], ['scroll', 0.3, 29, 2], ['scroll', 0.3, -6, 3],
      ['scroll', 0.7, -7, 4], ['down', 0.7, undefined, 5]]);
  scroll(0.7, 10);
  controller.sendInput({ action: 'reset' });
  assert.equal(controller.phase.pendingScroll, undefined);
  assert.equal(sent.at(-1).action, 'reset');
});
