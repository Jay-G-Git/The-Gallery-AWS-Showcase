'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseA1, a1, serialToDate, dateToEntered } = require('../src/runtime/spreadsheet');
const { formatDate } = require('../src/runtime/gas');
const { SharedLock } = require('../src/runtime/lock');

test('A1 notation round trip', () => {
  assert.deepStrictEqual(parseA1('B6'), { r: 6, c: 2, nr: 1, nc: 1 });
  assert.deepStrictEqual(parseA1('P5:Q10'), { r: 5, c: 16, nr: 6, nc: 2 });
  assert.deepStrictEqual(parseA1('$AA$2'), { r: 2, c: 27, nr: 1, nc: 1 });
  assert.strictEqual(a1(5, 16, 6, 2), 'P5:Q10');
  assert.strictEqual(a1(1, 703), 'AAA1');
});

test('sheet serial numbers are read in the sheet time zone, across daylight saving changes', () => {
  const tz = 'America/Chicago';
  // 2026-03-08 is the spring-forward day in Chicago; 46089 = 2026-03-08, 46090.5 = 2026-03-09 12:00
  assert.strictEqual(serialToDate(46089, tz).toISOString(), '2026-03-08T06:00:00.000Z');   // midnight CST
  assert.strictEqual(serialToDate(46090.5, tz).toISOString(), '2026-03-09T17:00:00.000Z'); // noon CDT
  assert.strictEqual(dateToEntered(new Date('2026-12-05T20:30:00Z'), tz), '12/5/2026 14:30:00');
});

test('Utilities.formatDate patterns used by the script', () => {
  const d = new Date('2026-12-05T20:30:05Z');
  assert.strictEqual(formatDate(d, 'America/Chicago', 'yyyyMMdd-HHmmss'), '20261205-143005');
  assert.strictEqual(formatDate(d, 'America/Chicago', 'M/d h:mm a'), '12/5 2:30 PM');
});

test('lock: second holder waits, times out, then gets it after release', () => {
  const sab = new SharedArrayBuffer(4);
  const a = new SharedLock(sab), b = new SharedLock(sab);
  const la = a.handle(), lb = b.handle();
  la.waitLock(100);
  assert.strictEqual(lb.tryLock(50), false);
  la.releaseLock();
  assert.strictEqual(lb.tryLock(50), true);
  lb.releaseLock();
});
