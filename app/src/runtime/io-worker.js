// Async I/O worker: Sheets, Drive, S3, HTTP, Bedrock. Called synchronously via synckit.
'use strict';
const { runAsWorker } = require('synckit');
const { JWT } = require('google-auth-library');
const { S3Client, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const { BedrockRuntimeClient, InvokeModelCommand } = require('@aws-sdk/client-bedrock-runtime');

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets/';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

let jwt = null;
function googleAuth() {
  if (!jwt) {
    const raw = process.env.GOOGLE_SA_JSON;
    if (!raw) throw new Error('GOOGLE_SA_JSON is not set (Google service account key in Secrets Manager).');
    const sa = JSON.parse(raw);
    jwt = new JWT({
      email: sa.client_email,
      key: sa.private_key,
      scopes: ['https://www.googleapis.com/auth/spreadsheets', 'https://www.googleapis.com/auth/drive.readonly'],
    });
  }
  return jwt;
}
async function googleToken() {
  const t = await googleAuth().getAccessToken();
  return t.token;
}

async function gfetch(url, opts = {}, tries = 4) {
  for (let i = 0; ; i++) {
    const tok = await googleToken();
    const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + tok } });
    if ((res.status === 429 || res.status >= 500) && i < tries - 1) {   // Sheets quota or hiccup: back off and retry
      await new Promise((r) => setTimeout(r, 500 * 2 ** i));
      continue;
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`Google API ${res.status}: ${text.slice(0, 400)}`);
    return text ? JSON.parse(text) : {};
  }
}

const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";

async function sheetsMeta(id) {
  const j = await gfetch(SHEETS + id + '?fields=properties(title,timeZone,locale),sheets(properties(sheetId,title,index,hidden,gridProperties(rowCount,columnCount)))');
  return { title: j.properties.title, timeZone: j.properties.timeZone, sheets: j.sheets.map((s) => s.properties) };
}

// Short read cache shared by all workers in the container (Sheets allows 60 reads a minute). Reads made while
// holding the lock (every write path) skip it, and any write through the app clears it for that spreadsheet.
const fsp = require('fs/promises');
const pathm = require('path');
const crypto = require('crypto');
const CACHE_ROOT = pathm.join(require('os').tmpdir(), 'sheets-cache');
const CACHE_MS = Number(process.env.SHEETS_CACHE_SECONDS || 30) * 1000;
const cacheDir = (id) => pathm.join(CACHE_ROOT, crypto.createHash('sha1').update(id).digest('hex'));
const cacheFile = (id, title) => pathm.join(cacheDir(id), crypto.createHash('sha1').update(title).digest('hex') + '.json');
async function dropCache(id) { await fsp.rm(cacheDir(id), { recursive: true, force: true }); }

async function sheetsLoad(id, title, opts = {}) {
  if (!opts.fresh && CACHE_MS > 0) {
    try {
      const f = cacheFile(id, title), st = await fsp.stat(f);
      if (Date.now() - st.mtimeMs < CACHE_MS) return JSON.parse(await fsp.readFile(f, 'utf8'));
    } catch (e) { /* miss */ }
  }
  const data = await sheetsLoadLive(id, title);
  if (CACHE_MS > 0) {
    try {
      await fsp.mkdir(cacheDir(id), { recursive: true });
      const tmp = cacheFile(id, title) + '.' + process.pid + '.' + Math.random().toString(36).slice(2);
      await fsp.writeFile(tmp, JSON.stringify(data));
      await fsp.rename(tmp, cacheFile(id, title));
    } catch (e) { /* cache is optional */ }
  }
  return data;
}

async function sheetsLoadLive(id, title) {
  const get = (render) => gfetch(SHEETS + id + '/values/' + encodeURIComponent(q(title)) +
    '?majorDimension=ROWS&valueRenderOption=' + render + '&dateTimeRenderOption=SERIAL_NUMBER');
  const [v, d, f] = await Promise.all([get('UNFORMATTED_VALUE'), get('FORMATTED_VALUE'), get('FORMULA')]);
  return { values: v.values || [], display: d.values || [], formulas: f.values || [] };
}

async function sheetsBatchUpdate(id, requests) {
  if (!requests.length) return {};
  await dropCache(id);
  return gfetch(SHEETS + id + ':batchUpdate', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests }) });
}

async function sheetsValuesUpdate(id, data) {
  if (!data.length) return {};
  await dropCache(id);
  return gfetch(SHEETS + id + '/values:batchUpdate', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }) });
}

/* ---------- UrlFetchApp ---------- */

let bedrock = null;
function modelFor(name) {
  const map = JSON.parse(process.env.BEDROCK_MODEL_MAP || '{}');
  return map[name] || name;
}

// The grading code speaks the Anthropic Messages API. With AI_PROVIDER=bedrock the same request goes to
// Amazon Bedrock instead (same body format; Bedrock wants anthropic_version in the body and the model in the URL).
async function anthropicViaBedrock(payload) {
  bedrock = bedrock || new BedrockRuntimeClient({ region: process.env.BEDROCK_REGION || process.env.AWS_REGION });
  const body = JSON.parse(payload);
  const modelId = modelFor(body.model);
  delete body.model;
  body.anthropic_version = 'bedrock-2023-05-31';
  try {
    const out = await bedrock.send(new InvokeModelCommand({ modelId, contentType: 'application/json', accept: 'application/json',
      body: JSON.stringify(body) }));
    const text = Buffer.from(out.body).toString('utf8');
    return { code: 200, headers: { 'Content-Type': 'application/json' }, body: Buffer.from(text).toString('base64') };
  } catch (err) {
    const code = err.name === 'ThrottlingException' || err.name === 'ServiceQuotaExceededException' ? 429
      : (err.$metadata && err.$metadata.httpStatusCode) || 500;
    const msg = JSON.stringify({ type: 'error', error: { type: err.name, message: 'Bedrock: ' + err.message } });
    return { code, headers: { 'Content-Type': 'application/json' }, body: Buffer.from(msg).toString('base64') };
  }
}

async function http(req) {
  if (req.url === ANTHROPIC_URL && process.env.AI_PROVIDER === 'bedrock') return anthropicViaBedrock(req.payload);
  // Photos saved on AWS have ids like "s3:grading/...". The grader asks Drive for a thumbnail first; skip that call.
  if (/googleapis\.com\/drive\/v3\/files\/s3%3A/.test(req.url)) return { code: 404, headers: {}, body: '' };
  const headers = { ...(req.headers || {}) };
  if (req.contentType) headers['Content-Type'] = req.contentType;
  let body;
  if (req.payload !== undefined && req.payload !== null) {
    if (typeof req.payload === 'object' && !req.payloadIsBytes) {   // Apps Script sends an object payload as a form
      body = new URLSearchParams(req.payload).toString();
      if (!req.contentType) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else body = req.payloadIsBytes ? Buffer.from(req.payload, 'base64') : String(req.payload);
  }
  const res = await fetch(req.url, { method: (req.method || 'get').toUpperCase(), headers, body, redirect: 'follow',
    signal: AbortSignal.timeout(Number(process.env.HTTP_TIMEOUT_MS || 120000)) });
  const buf = Buffer.from(await res.arrayBuffer());
  const h = {};
  res.headers.forEach((v, k) => { h[k] = v; h[k.replace(/(^|-)\w/g, (m) => m.toUpperCase())] = v; });
  if (!req.muteHttpExceptions && res.status >= 400) {
    throw new Error(`Request failed for ${req.url} returned code ${res.status}. Truncated server response: ${buf.toString('utf8').slice(0, 300)}`);
  }
  return { code: res.status, headers: h, body: buf.toString('base64') };
}

/* ---------- photos (S3) ---------- */

let s3 = null;
const s3c = () => (s3 = s3 || new S3Client({ region: process.env.AWS_REGION }));
async function s3Put(key, b64, type) {
  await s3c().send(new PutObjectCommand({ Bucket: process.env.PHOTO_BUCKET, Key: key, Body: Buffer.from(b64, 'base64'),
    ContentType: type, ServerSideEncryption: 'AES256' }));
  return key;
}
async function s3Get(key) {
  const out = await s3c().send(new GetObjectCommand({ Bucket: process.env.PHOTO_BUCKET, Key: key }));
  const bytes = Buffer.from(await out.Body.transformToByteArray());
  return { type: out.ContentType || 'image/jpeg', b64: bytes.toString('base64') };
}

async function driveDownload(fileId) {
  const tok = await googleToken();
  const res = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(fileId) + '?alt=media&supportsAllDrives=true',
    { headers: { Authorization: 'Bearer ' + tok } });
  if (!res.ok) throw new Error('Drive file ' + fileId + ' could not be read (' + res.status + ')');
  return { type: res.headers.get('content-type') || 'application/octet-stream', b64: Buffer.from(await res.arrayBuffer()).toString('base64') };
}

const ops = {
  googleToken, sheetsMeta, sheetsLoad, sheetsBatchUpdate, sheetsValuesUpdate, http,
  httpAll: (reqs) => Promise.all(reqs.map((r) => http(r).catch((e) => ({ code: 599, headers: {}, body: Buffer.from(String(e.message)).toString('base64') })))),
  s3Put, s3Get, driveDownload,
};

runAsWorker(async (op, ...args) => {
  if (!ops[op]) throw new Error('Unknown I/O op ' + op);
  return ops[op](...args);
});

module.exports = { ops };   // for tests
