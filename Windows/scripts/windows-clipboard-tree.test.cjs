'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { decodeTree } = require('../windows-clipboard-tree.cjs');

test('preserves file sizes larger than 4 GiB in the clipboard manifest', () => {
  const size = 5 * 1024 ** 3 + 17;
  const manifest = Buffer.from(JSON.stringify([[0, ['Folder'], null], [0, ['Folder', 'Large.bin'], size]]));
  const tree = decodeTree(manifest, size);
  assert.equal(tree.entries[1].size, size);
  assert.throws(() => decodeTree(manifest, size - 1), /大小/);
});

test('rejects clipboard file totals outside the safe integer range', () => {
  const size = Number.MAX_SAFE_INTEGER;
  const manifest = Buffer.from(JSON.stringify([[0, ['One.bin'], size], [1, ['Two.bin'], 1]]));
  assert.throws(() => decodeTree(manifest, size), /大小/);
});
