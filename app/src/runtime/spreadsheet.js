// SpreadsheetApp on the Sheets API: tab snapshots + a batched write queue.
'use strict';
const { DateTime } = require('luxon');

const SERIAL_EPOCH = Date.UTC(1899, 11, 30);
const DATEISH = /^\s*(\d{1,4}[\/\-.]\d{1,2}[\/\-.]\d{1,4}|\d{1,2}:\d{2}|(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d|(mon|tue|wed|thu|fri|sat|sun)[a-z]*,)/i;

function colName(n) { let s = ''; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }
function colNum(s) { let n = 0; for (const ch of s.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64); return n; }
function a1(r, c, nr = 1, nc = 1) { const s = colName(c) + r; return nr === 1 && nc === 1 ? s : s + ':' + colName(c + nc - 1) + (r + nr - 1); }
function parseA1(s) {
  const m = String(s).replace(/\$/g, '').match(/^([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/i);
  if (!m) throw new Error('Range not supported by the runtime: ' + s);
  const r = Number(m[2]), c = colNum(m[1]);
  const r2 = m[4] ? Number(m[4]) : r, c2 = m[3] ? colNum(m[3]) : c;
  return { r: Math.min(r, r2), c: Math.min(c, c2), nr: Math.abs(r2 - r) + 1, nc: Math.abs(c2 - c) + 1 };
}
const qname = (t) => "'" + String(t).replace(/'/g, "''") + "'";

function serialToDate(serial, tz) {
  const ms = Math.round(serial * 86400000) + SERIAL_EPOCH;
  const w = new Date(ms);   // wall clock in the sheet's zone, read as UTC
  return DateTime.fromObject({ year: w.getUTCFullYear(), month: w.getUTCMonth() + 1, day: w.getUTCDate(), hour: w.getUTCHours(),
    minute: w.getUTCMinutes(), second: w.getUTCSeconds(), millisecond: w.getUTCMilliseconds() }, { zone: tz }).toJSDate();
}
function dateToEntered(d, tz) { return DateTime.fromJSDate(d).setZone(tz).toFormat('M/d/yyyy H:mm:ss'); }
function displayOf(v, tz) {
  if (v instanceof Date) return DateTime.fromJSDate(v).setZone(tz).toFormat('M/d/yyyy H:mm:ss');
  if (v === null || v === undefined) return '';
  return String(v);
}
function entered(v, tz) {
  if (v instanceof Date) return dateToEntered(v, tz);
  if (v === null || v === undefined) return '';
  return v;
}

class Book {
  constructor(io, id, opts = {}) {
    this.io = io; this.id = id; this.tzDefault = opts.timeZone || 'America/Chicago';
    this.meta = null; this.sheets = new Map(); this.queue = []; this.nextId = 0;
    this.fresh = !!opts.fresh;   // true while the request holds the lock: always read the live sheet
  }
  ensureMeta() {
    if (!this.meta) {
      this.meta = this.io('sheetsMeta', this.id);
      this.tz = this.meta.timeZone || this.tzDefault;
      for (const p of this.meta.sheets) this.sheets.set(p.title, new Sheet(this, p));
    }
    return this.meta;
  }
  getId() { return this.id; }
  getName() { this.ensureMeta(); return this.meta.title; }
  getSpreadsheetTimeZone() { this.ensureMeta(); return this.tz; }
  getSheetByName(name) { this.ensureMeta(); return this.sheets.get(String(name)) || null; }
  getSheets() { this.ensureMeta(); return [...this.sheets.values()].sort((a, b) => a.props.index - b.props.index); }
  newSheetId() { return 1000000000 + Math.floor(Math.random() * 900000000) + (this.nextId++); }
  insertSheet(name) {
    this.ensureMeta();
    const props = { sheetId: this.newSheetId(), title: String(name), index: this.sheets.size, hidden: false,
      gridProperties: { rowCount: 1000, columnCount: 26 } };
    this.struct({ addSheet: { properties: props } });
    const sh = new Sheet(this, props);
    sh.setData({ values: [], display: [], formulas: [] });
    this.sheets.set(props.title, sh);
    return sh;
  }
  deleteSheet(sh) {
    this.struct({ deleteSheet: { sheetId: sh.props.sheetId } });
    this.sheets.delete(sh.props.title);
  }
  struct(req) { this.queue.push({ kind: 'struct', req }); }
  value(sheet, r, c, rows) { this.queue.push({ kind: 'value', range: qname(sheet.props.title) + '!' + a1(r, c, rows.length, rows[0].length), rows }); }

  /** Sends queued writes in order. Returns true if anything was sent. */
  flush() {
    if (!this.queue.length) return false;
    const q = this.queue; this.queue = [];
    let i = 0;
    while (i < q.length) {
      const kind = q[i].kind, batch = [];
      while (i < q.length && q[i].kind === kind) batch.push(q[i++]);
      if (kind === 'struct') this.io('sheetsBatchUpdate', this.id, batch.map((b) => b.req));
      else this.io('sheetsValuesUpdate', this.id, batch.map((b) => ({ range: b.range, majorDimension: 'ROWS',
        values: b.rows.map((row) => row.map((v) => entered(v, this.tz))) })));
    }
    return true;
  }
  /** Flushes, then forgets loaded cells so the next read sees recalculated formulas. */
  refresh() { this.flush(); for (const s of this.sheets.values()) s.loaded = false; }
}

class Sheet {
  constructor(book, props) { this.book = book; this.props = props; this.loaded = false; }
  load() {
    if (this.loaded) return;
    this.book.flush();
    const d = this.book.io('sheetsLoad', this.book.id, this.props.title, { fresh: this.book.fresh });
    this.setData(d);
  }
  setData(d) {
    const tz = this.book.tz || this.book.tzDefault;
    this.values = d.values.map((row, r) => row.map((v, c) => {
      if (typeof v === 'number') {
        const shown = (d.display[r] && d.display[r][c]) || '';
        if (DATEISH.test(shown)) return serialToDate(v, tz);
      }
      return v;
    }));
    this.display = d.display.map((row) => row.slice());
    this.formulas = d.formulas.map((row) => row.map((f) => (typeof f === 'string' && f.charAt(0) === '=' ? f : '')));
    const height = Math.max(this.values.length, this.formulas.length);
    let width = 0;
    for (const g of [this.values, this.formulas]) for (const row of g) {
      for (let c = row.length - 1; c >= 0; c--) if (row[c] !== '' && row[c] !== null && row[c] !== undefined) { width = Math.max(width, c + 1); break; }
    }
    let last = 0;
    for (let r = height - 1; r >= 0 && !last; r--) {
      const v = this.values[r] || [], f = this.formulas[r] || [];
      if (v.some((x) => x !== '' && x !== null && x !== undefined) || f.some((x) => x)) last = r + 1;
    }
    this.lastRow = last; this.lastCol = width; this.loaded = true;
  }
  cell(grid, r, c) { const row = grid[r - 1]; const v = row ? row[c - 1] : undefined; return v === undefined || v === null ? '' : v; }
  put(grid, r, c, v) { while (grid.length < r) grid.push([]); const row = grid[r - 1]; while (row.length < c) row.push(''); row[c - 1] = v; }
  touch(r, c) { if (r > this.lastRow) this.lastRow = r; if (c > this.lastCol) this.lastCol = c; }
  /** Grows the grid if a write lands past its edge (the API rejects writes outside the grid). */
  grow(r, c) {
    const g = this.props.gridProperties || (this.props.gridProperties = { rowCount: 1000, columnCount: 26 });
    if (r > g.rowCount) { this.book.struct({ appendDimension: { sheetId: this.props.sheetId, dimension: 'ROWS', length: r - g.rowCount + 50 } }); g.rowCount = r + 50; }
    if (c > g.columnCount) { this.book.struct({ appendDimension: { sheetId: this.props.sheetId, dimension: 'COLUMNS', length: c - g.columnCount } }); g.columnCount = c; }
  }
  gridRange(r, c, nr, nc) { return { sheetId: this.props.sheetId, startRowIndex: r - 1, endRowIndex: r - 1 + nr, startColumnIndex: c - 1, endColumnIndex: c - 1 + nc }; }

  getName() { return this.props.title; }
  getSheetName() { return this.props.title; }
  getSheetId() { return this.props.sheetId; }
  getParent() { return this.book; }
  getLastRow() { this.load(); return this.lastRow; }
  getLastColumn() { this.load(); return this.lastCol; }
  getMaxRows() { return this.props.gridProperties.rowCount; }
  getMaxColumns() { return this.props.gridProperties.columnCount; }
  isSheetHidden() { return !!this.props.hidden; }
  getRange(a, b, c, d) {
    if (typeof a === 'string') { const p = parseA1(a); return new Range(this, p.r, p.c, p.nr, p.nc); }
    return new Range(this, a, b, c === undefined ? 1 : c, d === undefined ? 1 : d);
  }
  getDataRange() { this.load(); return new Range(this, 1, 1, Math.max(1, this.lastRow), Math.max(1, this.lastCol)); }
  getRangeList(list) {
    const ranges = list.map((x) => this.getRange(x));
    return { getRanges: () => ranges, clearContent() { ranges.forEach((r) => r.clearContent()); return this; } };
  }
  appendRow(row) {
    this.load();
    const r = this.lastRow + 1;
    this.getRange(r, 1, 1, row.length).setValues([row]);
    return this;
  }
  clear() {
    this.load();
    this.book.struct({ updateCells: { range: { sheetId: this.props.sheetId }, fields: 'userEnteredValue,userEnteredFormat,note' } });
    this.setData({ values: [], display: [], formulas: [] });
    return this;
  }
  clearContents() {
    this.book.struct({ updateCells: { range: { sheetId: this.props.sheetId }, fields: 'userEnteredValue' } });
    this.setData({ values: [], display: [], formulas: [] });
    return this;
  }
  setName(name) {
    this.book.struct({ updateSheetProperties: { properties: { sheetId: this.props.sheetId, title: String(name) }, fields: 'title' } });
    this.book.sheets.delete(this.props.title); this.props.title = String(name); this.book.sheets.set(this.props.title, this);
    return this;
  }
  hideSheet() { this.book.struct({ updateSheetProperties: { properties: { sheetId: this.props.sheetId, hidden: true }, fields: 'hidden' } }); this.props.hidden = true; return this; }
  showSheet() { this.book.struct({ updateSheetProperties: { properties: { sheetId: this.props.sheetId, hidden: false }, fields: 'hidden' } }); this.props.hidden = false; return this; }
  setFrozenRows(n) {
    this.book.struct({ updateSheetProperties: { properties: { sheetId: this.props.sheetId, gridProperties: { frozenRowCount: n } }, fields: 'gridProperties.frozenRowCount' } });
    return this;
  }
  setColumnWidth(col, px) {
    this.book.struct({ updateDimensionProperties: { range: { sheetId: this.props.sheetId, dimension: 'COLUMNS', startIndex: col - 1, endIndex: col },
      properties: { pixelSize: px }, fields: 'pixelSize' } });
    return this;
  }
  setColumnWidths(col, n, px) { for (let i = 0; i < n; i++) this.setColumnWidth(col + i, px); return this; }
  hideColumns() { return this; }
  activate() { return this; }
  /** Same spreadsheet only (that is all this code does): a full copy named "Copy of <name>". */
  copyTo(book) {
    if (book !== this.book) throw new Error('copyTo another spreadsheet is not supported by the runtime');
    const props = { sheetId: this.book.newSheetId(), title: 'Copy of ' + this.props.title, index: this.book.sheets.size,
      hidden: false, gridProperties: { ...this.props.gridProperties } };
    this.book.struct({ duplicateSheet: { sourceSheetId: this.props.sheetId, newSheetId: props.sheetId, newSheetName: props.title, insertSheetIndex: props.index } });
    const sh = new Sheet(this.book, props);
    this.book.sheets.set(props.title, sh);
    return sh;
  }
}

const R1C1 = 'R1C1|';

class Range {
  constructor(sheet, r, c, nr, nc) {
    if (!(r >= 1 && c >= 1 && nr >= 1 && nc >= 1)) {
      throw new Error('The coordinates of the range are outside the dimensions of the sheet. (' + [r, c, nr, nc].join(',') + ')');
    }
    Object.assign(this, { sheet, r, c, nr, nc });
  }
  grid(name) {
    this.sheet.load();
    const g = this.sheet[name], out = [];
    for (let i = 0; i < this.nr; i++) { const row = []; for (let j = 0; j < this.nc; j++) row.push(this.sheet.cell(g, this.r + i, this.c + j)); out.push(row); }
    return out;
  }
  getRow() { return this.r; }
  getColumn() { return this.c; }
  getNumRows() { return this.nr; }
  getNumColumns() { return this.nc; }
  getSheet() { return this.sheet; }
  getA1Notation() { return a1(this.r, this.c, this.nr, this.nc); }
  getValues() { return this.grid('values'); }
  getValue() { return this.getValues()[0][0]; }
  getDisplayValues() { return this.grid('display').map((row) => row.map(String)); }
  getDisplayValue() { return this.getDisplayValues()[0][0]; }
  getFormulas() { return this.grid('formulas'); }
  getFormula() { return this.getFormulas()[0][0]; }
  // Only used to copy a row's formulas to a new row; the marker says which cell to copy from (copyPaste keeps references relative).
  getFormulasR1C1() {
    const f = this.getFormulas();
    return f.map((row, i) => row.map((x, j) => (x ? R1C1 + this.sheet.props.sheetId + '|' + (this.r + i) + '|' + (this.c + j) : '')));
  }
  setFormulaR1C1(marker) {
    const m = String(marker).split('|');
    if (m[0] + '|' !== R1C1) throw new Error('setFormulaR1C1: only formulas read with getFormulasR1C1 can be written back');
    const [srcId, sr, sc] = [Number(m[1]), Number(m[2]), Number(m[3])];
    this.sheet.load();
    this.sheet.grow(this.r, this.c);
    this.sheet.book.struct({ copyPaste: {
      source: { sheetId: srcId, startRowIndex: sr - 1, endRowIndex: sr, startColumnIndex: sc - 1, endColumnIndex: sc },
      destination: this.sheet.gridRange(this.r, this.c, 1, 1), pasteType: 'PASTE_FORMULA' } });
    const src = [...this.sheet.book.sheets.values()].find((s) => s.props.sheetId === srcId);
    const f = src ? src.cell(src.formulas, sr, sc) : '=';
    this.sheet.put(this.sheet.formulas, this.r, this.c, f || '=');
    this.sheet.put(this.sheet.values, this.r, this.c, '');
    this.sheet.put(this.sheet.display, this.r, this.c, '');
    this.sheet.touch(this.r, this.c);
    return this;
  }
  setValues(rows) {
    if (!Array.isArray(rows) || rows.length !== this.nr || rows.some((row) => !Array.isArray(row) || row.length !== this.nc)) {
      throw new Error('The number of rows or columns in the data does not match the range (' + this.nr + 'x' + this.nc + ')');
    }
    const sh = this.sheet;
    sh.load();
    sh.grow(this.r + this.nr - 1, this.c + this.nc - 1);
    const tz = sh.book.tz || sh.book.tzDefault;
    rows.forEach((row, i) => row.forEach((v, j) => {
      const r = this.r + i, c = this.c + j;
      const isF = typeof v === 'string' && v.charAt(0) === '=';
      sh.put(sh.values, r, c, isF ? '' : (v === null || v === undefined ? '' : v));
      sh.put(sh.display, r, c, isF ? '' : displayOf(v, tz));
      sh.put(sh.formulas, r, c, isF ? v : '');
      if (v !== '' && v !== null && v !== undefined) sh.touch(r, c);
    }));
    sh.book.value(sh, this.r, this.c, rows);
    return this;
  }
  setValue(v) { return this.getCellFirst().setValues([[v]]); }
  getCellFirst() { return this.nr === 1 && this.nc === 1 ? this : new Range(this.sheet, this.r, this.c, 1, 1); }
  setFormula(f) { return this.setValue(f); }
  clearContent() {
    const sh = this.sheet;
    sh.load();
    sh.book.struct({ updateCells: { range: sh.gridRange(this.r, this.c, this.nr, this.nc), fields: 'userEnteredValue' } });
    for (let i = 0; i < this.nr; i++) for (let j = 0; j < this.nc; j++) {
      const r = this.r + i, c = this.c + j;
      if (r <= sh.values.length || r <= sh.formulas.length) { sh.put(sh.values, r, c, ''); sh.put(sh.display, r, c, ''); sh.put(sh.formulas, r, c, ''); }
    }
    return this;
  }
  clear() { this.clearContent(); return this.format({}, 'userEnteredFormat'); }
  format(fmt, fields) {
    this.sheet.grow(this.r + this.nr - 1, this.c + this.nc - 1);
    this.sheet.book.struct({ repeatCell: { range: this.sheet.gridRange(this.r, this.c, this.nr, this.nc), cell: { userEnteredFormat: fmt }, fields } });
    return this;
  }
  setNumberFormat(p) {
    return this.format({ numberFormat: p === '@' ? { type: 'TEXT', pattern: '@' } : { type: 'NUMBER', pattern: String(p) } }, 'userEnteredFormat.numberFormat');
  }
  setFontWeight(w) { return this.format({ textFormat: { bold: w === 'bold' } }, 'userEnteredFormat.textFormat.bold'); }
  setFontSize(n) { return this.format({ textFormat: { fontSize: n } }, 'userEnteredFormat.textFormat.fontSize'); }
  setBackground(hex) { return hex ? this.format({ backgroundColorStyle: { rgbColor: rgb(hex) } }, 'userEnteredFormat.backgroundColorStyle') : this; }
  setFontColor(hex) { return hex ? this.format({ textFormat: { foregroundColorStyle: { rgbColor: rgb(hex) } } }, 'userEnteredFormat.textFormat.foregroundColorStyle') : this; }
  setWrap(on) { return this.format({ wrapStrategy: on ? 'WRAP' : 'OVERFLOW_CELL' }, 'userEnteredFormat.wrapStrategy'); }
  setVerticalAlignment(v) { return this.format({ verticalAlignment: String(v).toUpperCase() }, 'userEnteredFormat.verticalAlignment'); }
  setNote(text) {
    this.sheet.book.struct({ repeatCell: { range: this.sheet.gridRange(this.r, this.c, this.nr, this.nc), cell: { note: String(text || '') }, fields: 'note' } });
    return this;
  }
  clearNote() { return this.setNote(''); }
  getNote() { return ''; }
  clearDataValidations() {
    this.sheet.book.struct({ setDataValidation: { range: this.sheet.gridRange(this.r, this.c, this.nr, this.nc) } });
    return this;
  }
  setDataValidation() { return this; }
}

function rgb(hex) {
  const h = String(hex).replace('#', '');
  const n = parseInt(h.length === 3 ? h.split('').map((x) => x + x).join('') : h, 16);
  return { red: ((n >> 16) & 255) / 255, green: ((n >> 8) & 255) / 255, blue: (n & 255) / 255 };
}

module.exports = { Book, Sheet, Range, a1, parseA1, colName, serialToDate, dateToEntered };
