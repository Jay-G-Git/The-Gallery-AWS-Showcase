// Runs one Apps Script function per request in a worker thread.
'use strict';
const fs = require('fs');
const path = require('path');
const { workerData } = require('worker_threads');
const { createSyncFn } = require('synckit');
const { makeEnv } = require('./gas');
const { SharedLock } = require('./lock');

const GAS_DIR = process.env.GAS_DIR || path.join(__dirname, '..', '..', 'gas');
const io = createSyncFn(process.env.IO_WORKER ? path.resolve(process.env.IO_WORKER) : require.resolve('./io-worker.js'), { timeout: Number(process.env.IO_TIMEOUT_MS || 240000) });
const lock = new SharedLock((workerData && workerData.lockBuffer) || new SharedArrayBuffer(4));

const files = fs.readdirSync(GAS_DIR).filter((f) => f.endsWith('.js')).sort();
const source = files.map((f) => '// ---- ' + f + '\n' + fs.readFileSync(path.join(GAS_DIR, f), 'utf8')).join('\n;\n');
const functionNames = [...new Set([...source.matchAll(/^\s*function\s+([A-Za-z_$][\w$]*)\s*\(/gm)].map((m) => m[1]))];
const ENV_NAMES = Object.keys(makeEnv({ io: () => null, user: null, lock, logs: [] })).filter((n) => !n.startsWith('__'));
// One factory, compiled once. Each call gets fresh globals (like a new Apps Script execution).
// eslint-disable-next-line no-new-func
const factory = new Function(...ENV_NAMES, source +
  '\n;return {' + functionNames.map((n) => JSON.stringify(n) + ': ' + n).join(', ') + '};');

module.exports = async function run({ fn, args, user }) {
  const logs = [];
  const env = makeEnv({ io, user, lock, logs });
  const t0 = Date.now();
  try {
    const api = factory(...ENV_NAMES.map((n) => env[n]));
    if (typeof api[fn] !== 'function') throw new Error('Script function not found: ' + fn);
    const result = api[fn](...(args || []));
    env.__flushAll();
    return { ok: true, result: result === undefined ? null : JSON.parse(JSON.stringify(result)), logs, ms: Date.now() - t0 };
  } catch (err) {
    try { env.__flushAll(); } catch (e) { logs.push('flush after error failed: ' + e.message); }
    return { ok: false, error: String((err && err.message) || err), stack: err && err.stack, logs, ms: Date.now() - t0 };
  } finally {
    lock.release();   // never leave the lock held after a request
  }
};

module.exports.functionNames = functionNames;
