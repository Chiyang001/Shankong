'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../../Android/app/src/main/assets/android-updates.js'), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

function boot(storage = new Map(), overrides = {}) {
  const elements = new Map(), calls = [], timers = new Map();
  const document = {
    hidden: false, querySelector: () => null,
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, Object.assign(new EventTarget(), {
        open: false, showModal() { this.open = true; }, close() { this.open = false; },
        removeAttribute(key) { delete this[key]; },
      }));
      return elements.get(id);
    },
  };
  const context = {
    document, window: new EventTarget(), performance,
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    setTimeout(fn) { timers.set(fn, fn); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  };
  vm.runInNewContext(source, context);
  const native = {
    async checkUpdate() { calls.push('check'); return { current: '1.0.1', version: '1.0.2', downloadable: true }; },
    async downloadUpdate(version) { calls.push(version); },
    async installUpdate() { calls.push('install'); },
    async cancelUpdate() { calls.push('cancel'); },
    ...overrides,
  };
  context.FlashAndroidUpdates.setup({ native, isBusy: () => state.busy });
  const state = {
    calls, busy: false, get: id => document.getElementById('update-' + id),
    async tick() {
      for (const fn of [...timers.values()]) { timers.delete(fn); fn(); }
      await flush();
    },
  };
  return state;
}

test('Android defers the startup prompt while connected and waits for explicit consent', async () => {
  const phone = boot();
  phone.busy = true;
  await phone.tick();
  assert.equal(phone.get('dialog').open, false);
  phone.busy = false;
  await phone.tick();
  assert.equal(phone.get('dialog').open, true);
  assert.deepEqual(phone.calls, ['check']);
  await phone.get('now').onclick();
  assert.deepEqual(phone.calls, ['check', '1.0.2', 'install']);
});

test('Android opt-out survives restart, still checks, and does not block manual updates', async () => {
  const storage = new Map();
  let phone = boot(storage);
  await phone.tick();
  phone.get('ignore').checked = true;
  phone.get('ignore').onchange();
  phone.get('later').onclick();
  phone = boot(storage);
  await phone.tick();
  assert.deepEqual(phone.calls, ['check']);
  assert.equal(phone.get('dialog').open, false);
  phone.get('check').onclick();
  await flush();
  assert.equal(phone.get('dialog').open, true);
  assert.equal(phone.get('ignore').checked, true);
});

test('Android does not launch the installer if a cancelled download completes late', async () => {
  const pending = Promise.withResolvers();
  const phone = boot(new Map(), { downloadUpdate: () => pending.promise });
  await phone.tick();
  const request = phone.get('now').onclick();
  phone.get('later').onclick();
  pending.resolve(true);
  await request;
  assert.deepEqual(phone.calls, ['check', 'cancel']);
});
