'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const globals = { performance: { now: () => 100 }, clearTimeout, setTimeout };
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
