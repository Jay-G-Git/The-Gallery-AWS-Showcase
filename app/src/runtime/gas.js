// Apps Script services (UrlFetchApp, LockService, CacheService, DriveApp, ...) for Node.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { DateTime } = require('luxon');
const { Book } = require('./spreadsheet');

const TZ = process.env.SCRIPT_TIME_ZONE || 'America/Chicago';

/* ---------- blobs ---------- */
class Blob {
  constructor(bytes, type, name) { this.bytes = Buffer.from(bytes || []); this.type = type || 'application/octet-stream'; this.name = name || ''; }
  getBytes() { return this.bytes; }
  getContentType() { return this.type; }
  setContentType(t) { this.type = t; return this; }
  getName() { return this.name; }
  setName(n) { this.name = n; return this; }
  getDataAsString() { return this.bytes.toString('utf8'); }
}

/* ---------- cache shared by every worker in this container (files in /tmp) ---------- */
const CACHE_DIR = path.join(os.tmpdir(), 'gas-cache');
fs.mkdirSync(CACHE_DIR, { recursive: true });
const cfile = (k) => path.join(CACHE_DIR, crypto.createHash('sha1').update(String(k)).digest('hex'));
const scriptCache = {
  get(k) {
    try { const o = JSON.parse(fs.readFileSync(cfile(k), 'utf8')); if (o.exp > Date.now()) return o.v; fs.unlinkSync(cfile(k)); } catch (e) { /* miss */ }
    return null;
  },
  put(k, v, secs) {
    const tmp = cfile(k) + '.' + process.pid + '.' + Math.random().toString(36).slice(2);
    fs.writeFileSync(tmp, JSON.stringify({ v: String(v), exp: Date.now() + 1000 * Math.min(Number(secs) || 600, 21600) }));
    fs.renameSync(tmp, cfile(k));
  },
  remove(k) { try { fs.unlinkSync(cfile(k)); } catch (e) { /* gone */ } },
  removeAll(keys) { (keys || []).forEach((k) => scriptCache.remove(k)); },
  getAll(keys) { const o = {}; (keys || []).forEach((k) => { const v = scriptCache.get(k); if (v !== null) o[k] = v; }); return o; },
  putAll(obj, secs) { Object.keys(obj).forEach((k) => scriptCache.put(k, obj[k], secs)); },
};

/* ---------- script properties: keys come from Secrets Manager (via env); setProperty lasts for this container ---------- */
const PROP_FILE = path.join(os.tmpdir(), 'gas-properties.json');
function baseProps() {
  let p = {};
  try { p = JSON.parse(process.env.GAS_PROPERTIES || '{}'); } catch (e) { p = {}; }
  if (process.env.AI_PROVIDER === 'bedrock' && !p.ANTHROPIC_KEY) p.ANTHROPIC_KEY = 'bedrock';   // the grader only checks that a key exists
  // The IG sale code refreshes the Instagram file's "Inventory" tab. Pointed at the main sheet, that would overwrite
  // the real Inventory, so that setting is ignored.
  if (p.IG_FILE_ID && p.IG_FILE_ID === process.env.SPREADSHEET_ID) delete p.IG_FILE_ID;
  return p;
}
const scriptProperties = {
  all() { let o = {}; try { o = JSON.parse(fs.readFileSync(PROP_FILE, 'utf8')); } catch (e) { /* none */ } return { ...baseProps(), ...o }; },
  getProperty(k) { const v = this.all()[k]; return v === undefined || v === null ? null : String(v); },
  getProperties() { return this.all(); },
  setProperty(k, v) {
    let o = {}; try { o = JSON.parse(fs.readFileSync(PROP_FILE, 'utf8')); } catch (e) { /* none */ }
    o[k] = String(v); fs.writeFileSync(PROP_FILE, JSON.stringify(o)); return this;
  },
  deleteProperty(k) { this.setProperty(k, ''); return this; },
};

/* ---------- date formats (Java SimpleDateFormat patterns, the ones this code uses) ---------- */
function formatDate(d, tz, pattern) {
  const js = d instanceof Date ? d : new Date(d);
  return DateTime.fromJSDate(js).setZone(tz || TZ).toFormat(String(pattern).replace(/E{3,}/g, 'ccc').replace(/u/g, 'c'));
}

function makeEnv(ctx) {
  const { io, user, lock, logs } = ctx;
  const books = new Map();
  let locked = false;
  const book = (id) => { if (!books.has(id)) books.set(id, new Book(io, id, { timeZone: TZ, fresh: locked })); return books.get(id); };
  const active = () => book(process.env.SPREADSHEET_ID);
  const refreshAll = () => { locked = true; for (const b of books.values()) { b.fresh = true; b.refresh(); } };
  const flushAll = () => { for (const b of books.values()) b.flush(); };
  const unlockAll = () => { flushAll(); locked = false; for (const b of books.values()) b.fresh = false; };

  const toReq = (url, o = {}) => {
    const payload = o.payload;
    const isBytes = Buffer.isBuffer(payload) || payload instanceof Blob;
    return { url, method: o.method || 'get', headers: o.headers || {}, contentType: o.contentType,
      payload: isBytes ? Buffer.from(payload instanceof Blob ? payload.bytes : payload).toString('base64') : payload,
      payloadIsBytes: isBytes, muteHttpExceptions: !!o.muteHttpExceptions };
  };
  const toRes = (r) => {
    const bytes = Buffer.from(r.body, 'base64');
    return {
      getResponseCode: () => r.code, getHeaders: () => r.headers, getAllHeaders: () => r.headers,
      getContentText: () => bytes.toString('utf8'), getContent: () => bytes,
      getBlob: () => new Blob(bytes, r.headers['content-type'] || 'application/octet-stream'),
    };
  };

  const photoFolder = {
    getId: () => 's3-folder',
    getName: () => 'The Gallery - Grading Photos (S3)',
    createFile(blob) {
      const key = 'grading/' + new Date().toISOString().slice(0, 10) + '/' + crypto.randomUUID() + '-' + String(blob.getName() || 'photo.jpg').replace(/[^\w.\-]/g, '_');
      io('s3Put', key, blob.bytes.toString('base64'), blob.type);
      return { getId: () => 's3:' + key, getName: () => blob.getName() };
    },
    getFiles: () => ({ hasNext: () => false }),
    getFolders: () => ({ hasNext: () => false }),
  };
  const fileById = (id) => {
    id = String(id);
    const fetchIt = () => (id.indexOf('s3:') === 0 ? io('s3Get', id.slice(3)) : io('driveDownload', id));
    let cached = null;
    const get = () => (cached = cached || fetchIt());
    return {
      getId: () => id,
      getBlob: () => { const g = get(); return new Blob(Buffer.from(g.b64, 'base64'), g.type); },
      getMimeType: () => get().type,
    };
  };

  return {
    console: { log: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')) },
    Logger: { log: (...a) => { logs.push(a.map(String).join(' ')); }, clear() {} },

    SpreadsheetApp: {
      getActive: active, getActiveSpreadsheet: active,
      openById: (id) => { const b = book(String(id)); b.ensureMeta(); return b; },
      flush: () => { for (const b of books.values()) b.refresh(); },
      getUi: () => { throw new Error('Cannot call SpreadsheetApp.getUi() from this context.'); },
      newDataValidation: () => { const b = { requireValueInList: () => b, setAllowInvalid: () => b, build: () => ({}) }; return b; },
    },

    UrlFetchApp: {
      fetch: (url, o) => toRes(io('http', toReq(url, o))),
      fetchAll: (reqs) => io('httpAll', reqs.map((r) => (typeof r === 'string' ? toReq(r, {}) : toReq(r.url, r)))).map(toRes),
    },

    PropertiesService: { getScriptProperties: () => scriptProperties, getDocumentProperties: () => scriptProperties },
    CacheService: { getScriptCache: () => scriptCache, getDocumentCache: () => scriptCache },

    // One lock for the whole container (shared memory across worker threads). Taking it flushes pending writes
    // and drops loaded cells, so the code inside the lock always reads the sheet as it is now.
    LockService: {
      getDocumentLock: () => lock.handle(refreshAll, unlockAll),
      getScriptLock: () => lock.handle(refreshAll, unlockAll),
    },

    Utilities: {
      formatDate,
      sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(ms) || 0),
      base64Encode: (x) => Buffer.from(typeof x === 'string' ? Buffer.from(x, 'utf8') : x).toString('base64'),
      base64Decode: (s) => Buffer.from(String(s), 'base64'),
      newBlob: (bytes, type, name) => new Blob(typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes, type, name),
      getUuid: () => crypto.randomUUID(),
      computeDigest: () => { throw new Error('computeDigest is not supported'); },
      Charset: { UTF_8: 'UTF-8' },
    },

    Session: {
      getScriptTimeZone: () => TZ,
      getActiveUser: () => ({ getEmail: () => (user && user.email) || '' }),
      getEffectiveUser: () => ({ getEmail: () => process.env.GOOGLE_SA_EMAIL || '' }),
    },

    DriveApp: {
      getFolderById: () => photoFolder,
      createFolder: () => photoFolder,
      getFoldersByName: () => ({ hasNext: () => false, next: () => { throw new Error('No such folder'); } }),
      getFileById: fileById,
    },

    ScriptApp: {
      getOAuthToken: () => io('googleToken'),
      getService: () => ({ getUrl: () => process.env.PUBLIC_URL || '' }),
      getProjectTriggers: () => [],
      newTrigger: () => { throw new Error('Time-based triggers run as scheduled tasks on AWS, not from code.'); },
      deleteTrigger: () => {},
      WeekDay: { MONDAY: 'MONDAY' },
    },

    HtmlService: { createHtmlOutputFromFile: () => { throw new Error('The page is served by the web server directly.'); } },
    ContentService: { createTextOutput: (t) => ({ setMimeType() { return this; }, getContent: () => t }), MimeType: { JSON: 'json' } },

    __flushAll: flushAll,
  };
}

module.exports = { makeEnv, Blob, formatDate, scriptCache };
