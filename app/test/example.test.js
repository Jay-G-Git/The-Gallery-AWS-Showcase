// Runs the example Apps Script (app/gas/Example.js) on the Node runtime against an in-memory Sheets fake.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

process.env.IO_WORKER = path.join(__dirname, 'fake-io-worker.js');
process.env.SPREADSHEET_ID = 'MAIN';
const { createSyncFn } = require('synckit');
const run = require('../src/runtime/run-worker');
const io = createSyncFn(process.env.IO_WORKER);

const call = async (fn, ...args) => {
  const r = await run({ fn, args, user: { email: 'staff@example.com' } });
  assert.ok(r.ok, fn + ' failed: ' + r.error);
  return r.result;
};

test('search reads the sheet through the runtime', async () => {
  const list = await call('inventorySearch', 'jordan');
  assert.deepStrictEqual(list.map((p) => p.item), ['AIR JORDAN 1 HIGH OG']);
});

test('a buy is written with one batched API call', async () => {
  io('__calls');
  const msg = await call('saveBuy', { item: 'NIKE DUNK LOW', size: '10M', price: '120' });
  assert.strictEqual(msg, 'Added NIKE DUNK LOW (10M) at $120');
  const writes = io('__calls').filter((c) => c[0] === 'valuesCall');
  assert.strictEqual(writes.length, 1, '5 cell writes -> 1 request');
  const rows = io('__dump', 'MAIN', 'Inventory').values;
  assert.strictEqual(rows[rows.length - 1][0], 'NIKE DUNK LOW');
});
