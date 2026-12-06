// A stand-in for io-worker.js in tests: an in-memory Google Sheets (from test/fixtures/sheet.json, a snapshot of the
// real workbook's structure), fake S3, and canned answers for KicksDB / Claude. It does not evaluate formulas.
'use strict';
const fs = require('fs');
const path = require('path');
const { runAsWorker } = require('synckit');

const FIX = path.join(__dirname, 'fixtures', 'sheet.json');
const books = {};
const s3 = {};
const calls = [];

function load(id) {
  if (books[id]) return books[id];
  if (id === 'IG') {
    books[id] = { title: 'IG', sheets: [
      { sheetId: 1, title: 'IG Sales', index: 0, hidden: false, rowCount: 100, columnCount: 26,
        values: [['Sale Date', 'Pair from Inventory', 'Shoe', 'Size', 'Condition', 'SKU', 'Paid ($)', 'Sale Price ($)', 'Buyer (IG @)', 'Trade?',
          'Got in Trade', 'Trade Value ($)', 'Fees ($)', 'Channel', 'Listed At ($)', 'Order #', 'Notes', 'In calculator?', 'Sync key']] },
      { sheetId: 2, title: 'Inventory', index: 1, hidden: false, rowCount: 1000, columnCount: 10,
        values: [['Pair', 'Shoe', 'Size', 'Condition', 'Paid', 'Ask', 'SKU']] }] };
    for (const s of books[id].sheets) { s.display = s.values.map((r) => r.map(String)); s.formulas = s.values.map((r) => r.slice()); }
    return books[id];
  }
  books[id] = JSON.parse(fs.readFileSync(FIX, 'utf8'));
  return books[id];
}
const byTitle = (b, t) => b.sheets.find((s) => s.title === t);
const byId = (b, id) => b.sheets.find((s) => s.sheetId === id);
function trim(g) {
  const out = g.map((row) => { const r = row.slice(); while (r.length && (r[r.length - 1] === '' || r[r.length - 1] === null)) r.pop(); return r; });
  while (out.length && !out[out.length - 1].length) out.pop();
  return out;
}
function put(g, r, c, v) { while (g.length <= r) g.push([]); while (g[r].length <= c) g[r].push(''); g[r][c] = v; }
function get(g, r, c) { return (g[r] && g[r][c] !== undefined) ? g[r][c] : ''; }
function colNum(s) { let n = 0; for (const ch of s) n = n * 26 + ch.charCodeAt(0) - 64; return n; }
const EPOCH = Date.UTC(1899, 11, 30);

function entered(v) {
  if (typeof v !== 'string') return { value: v, display: v === true ? 'TRUE' : v === false ? 'FALSE' : String(v), formula: v };
  if (v.charAt(0) === '=') return { value: '', display: '', formula: v };
  const n = v.replace(/[$,]/g, '');
  if (/^-?\d+(\.\d+)?$/.test(n) && !/^0\d/.test(n)) return { value: Number(n), display: v, formula: Number(n) };
  const d = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?: (\d{1,2}):(\d{2}):(\d{2}))?$/);
  if (d) {
    const serial = (Date.UTC(+d[3], +d[1] - 1, +d[2], +(d[4] || 0), +(d[5] || 0), +(d[6] || 0)) - EPOCH) / 86400000;
    return { value: serial, display: d[0], formula: serial };
  }
  return { value: v, display: v, formula: v };
}

const ops = {
  googleToken: () => 'fake-token',
  sheetsMeta(id) {
    const b = load(id);
    return { title: b.title, timeZone: 'America/Chicago', sheets: b.sheets.map((s) => ({ sheetId: s.sheetId, title: s.title, index: s.index,
      hidden: s.hidden, gridProperties: { rowCount: s.rowCount, columnCount: s.columnCount } })) };
  },
  sheetsLoad(id, title) {
    calls.push(['load', title]);
    const s = byTitle(load(id), title);
    return { values: trim(s.values), display: trim(s.display), formulas: trim(s.formulas) };
  },
  sheetsBatchUpdate(id, reqs) {
    const b = load(id);
    calls.push(['batchCall', reqs.length]);
    for (const r of reqs) {
      const k = Object.keys(r)[0], x = r[k];
      if (k === 'updateCells') {
        const s = byId(b, x.range.sheetId);
        if (x.range.startRowIndex === undefined) { if (/userEnteredValue/.test(x.fields)) { s.values = []; s.display = []; s.formulas = []; } continue; }
        for (let i = x.range.startRowIndex; i < x.range.endRowIndex; i++) for (let j = x.range.startColumnIndex; j < x.range.endColumnIndex; j++) {
          if (s.values[i]) { put(s.values, i, j, ''); put(s.display, i, j, ''); put(s.formulas, i, j, ''); }
        }
      } else if (k === 'copyPaste') {
        const src = byId(b, x.source.sheetId), dst = byId(b, x.destination.sheetId);
        const f = get(src.formulas, x.source.startRowIndex, x.source.startColumnIndex);
        const shift = x.destination.startRowIndex - x.source.startRowIndex;
        const moved = typeof f === 'string' ? f.replace(/(\$?[A-Z]{1,3})(\d+)\b/g, (m, c, n) => c + (c.indexOf('$') === 0 && false ? n : Number(n) + shift)) : f;
        put(dst.formulas, x.destination.startRowIndex, x.destination.startColumnIndex, moved);
        put(dst.values, x.destination.startRowIndex, x.destination.startColumnIndex, '(formula)');
        put(dst.display, x.destination.startRowIndex, x.destination.startColumnIndex, '(formula)');
      } else if (k === 'appendDimension') {
        const s = byId(b, x.sheetId);
        if (x.dimension === 'ROWS') s.rowCount += x.length; else s.columnCount += x.length;
      } else if (k === 'addSheet') {
        const p = x.properties;
        b.sheets.push({ sheetId: p.sheetId, title: p.title, index: b.sheets.length, hidden: false, rowCount: 1000, columnCount: 26, values: [], display: [], formulas: [] });
      } else if (k === 'deleteSheet') {
        b.sheets = b.sheets.filter((s) => s.sheetId !== x.sheetId);
      } else if (k === 'duplicateSheet') {
        const s = byId(b, x.sourceSheetId);
        b.sheets.push({ ...JSON.parse(JSON.stringify(s)), sheetId: x.newSheetId, title: x.newSheetName, index: b.sheets.length });
      } else if (k === 'updateSheetProperties') {
        const s = byId(b, x.properties.sheetId);
        if (x.properties.title) s.title = x.properties.title;
        if (x.properties.hidden !== undefined) s.hidden = x.properties.hidden;
      }
    }
    return {};
  },
  sheetsValuesUpdate(id, data) {
    const b = load(id);
    calls.push(['valuesCall', data.length]);
    for (const d of data) {
      const m = d.range.match(/^'((?:[^']|'')*)'!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/);
      const s = byTitle(b, m[1].replace(/''/g, "'"));
      const r0 = Number(m[3]) - 1, c0 = colNum(m[2]) - 1;
      d.values.forEach((row, i) => row.forEach((v, j) => {
        const e = entered(v);
        put(s.values, r0 + i, c0 + j, e.value); put(s.display, r0 + i, c0 + j, e.display); put(s.formulas, r0 + i, c0 + j, e.formula);
      }));
    }
    return {};
  },
  http(req) {
    calls.push(['http', req.url]);
    let body = { error: 'not faked' }, code = 404;
    if (/kicks\.dev|pckt\.sh/.test(req.url) && /query=/.test(req.url)) { code = 200; body = { data: [{ id: 'sx-1', sku: decodeURIComponent(req.url.match(/query=([^&]+)/)[1]), title: 'Fake Shoe From StockX' }] }; }
    else if (/kicks\.dev|pckt\.sh/.test(req.url)) { code = 200; body = { data: { title: 'Fake Shoe', release_date: '2024-01-01', variants: [{ size: '10', size_type: 'us m', lowest_ask: 180, total_asks: 12, sales_count_30_days: 9 }] } }; }
    else if (/anthropic/.test(req.url)) {
      code = 200;
      const p = JSON.parse(req.payload);
      const isInspect = /You are a sneaker condition inspector/.test(JSON.stringify(p.messages));
      body = { content: [{ type: 'text', text: isInspect
        ? JSON.stringify({ defects: [{ area: 'Toe box', flaw: 'creasing', severity: 'light', where: 'left shoe' }], unseen: [], summary: 'Light wear.' })
        : JSON.stringify({ grade: 'VNDS', score: 9.4, mix: { DS: 0, VNDS: 80, 'V/G/U': 20, 'G/U': 0, U: 0 }, confidence: 'high', notes: 'light toe waves', description: 'light waves', definitive: [] }) }] };
    }
    return { code, headers: { 'content-type': 'application/json', 'Content-Type': 'application/json' }, body: Buffer.from(JSON.stringify(body)).toString('base64') };
  },
  httpAll(reqs) { return reqs.map((r) => ops.http(r)); },
  s3Put(key, b64, type) { s3[key] = { b64, type }; calls.push(['s3Put', key]); return key; },
  s3Get(key) { if (!s3[key]) throw new Error('NoSuchKey ' + key); return s3[key]; },
  driveDownload(id) { throw new Error('Drive file ' + id + ' could not be read (404)'); },
  // test helpers
  __dump(id, title) { const s = byTitle(load(id), title); return { values: s.values, display: s.display, formulas: s.formulas }; },
  __calls() { const c = calls.slice(); calls.length = 0; return c; },
};

runAsWorker(async (op, ...args) => { if (!ops[op]) throw new Error('fake: unknown op ' + op); return ops[op](...args); });
