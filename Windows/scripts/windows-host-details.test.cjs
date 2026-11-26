'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHostDetails } = require('../windows-host-details.cjs');

test('publishes device information with opaque app identifiers and opens only approved local catalog entries', async () => {
  const commands = [];
  const host = createHostDetails(async (_file, args) => {
    commands.push(Buffer.from(args.at(-1), 'base64').toString('utf16le'));
    return { stdout: JSON.stringify({
      motherboard: 'Maker Board', os: 'Windows 11', network: 'Ethernet',
      mac: '58-01-02-03-04-05', gpu: 'Display Adapter',
      apps: [{ Name: 'Local App', AppID: "Vendor's.Application" }, { Name: 'Invalid', AppID: '' }],
    }) };
  });
  const details = await host.get();
  assert.equal(details.motherboard, 'Maker Board');
  assert.equal(details.mac, '58:01:02:03:04:05');
  const [app] = details.apps;
  assert.equal(details.apps.length, 1);
  assert.equal(app.name, 'Local App');
  assert.match(app.id, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(await host.appName(app.id), app.name);
  assert.equal(await host.launch('unlisted', () => true), false);
  assert.equal(await host.launch(app.id, () => false), false);
  assert.equal(commands.length, 1);
  assert.equal(await host.launch(app.id, () => true), true);
  assert.match(commands[1], /ParseName\('Vendor''s\.Application'\)/);
});
