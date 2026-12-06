/**
 * Example Apps Script code (stand-in for the business's private script, which is not in this repo).
 * Written the normal Apps Script way: SpreadsheetApp, LockService, UrlFetchApp. It runs on the Node runtime unchanged.
 */

function inventory_() { return SpreadsheetApp.getActive().getSheetByName('Inventory'); }

function headerMap_(sheet) {
  var h = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0], m = {};
  h.forEach(function (name, i) { if (name !== '') m[String(name).trim()] = i + 1; });
  return m;
}

/** In-stock pairs whose name contains every typed word. */
function inventorySearch(q) {
  var sh = inventory_(), c = headerMap_(sh), last = sh.getLastRow();
  if (last < 2) return [];
  var words = String(q || '').toUpperCase().split(/\s+/).filter(String);
  return sh.getRange(2, 1, last - 1, sh.getLastColumn()).getValues()
    .map(function (r, i) { return { row: i + 2, item: r[c['Item'] - 1], size: r[c['Size'] - 1], paid: r[c['Paid ($)'] - 1], status: r[c['Status'] - 1] }; })
    .filter(function (p) { return p.item && p.status !== 'Sold' && words.every(function (w) { return String(p.item).toUpperCase().indexOf(w) >= 0; }); });
}

/** Adds a bought pair. Several cell writes; the runtime batches them into one API call. */
function saveBuy(e) {
  var lock = LockService.getDocumentLock();
  lock.waitLock(20000);
  try {
    var sh = inventory_(), c = headerMap_(sh), row = sh.getLastRow() + 1;
    sh.getRange(row, c['Item']).setValue(e.item);
    sh.getRange(row, c['Size']).setValue(e.size);
    sh.getRange(row, c['Paid ($)']).setValue(Number(e.price));
    sh.getRange(row, c['Date Bought']).setValue(new Date());
    sh.getRange(row, c['Status']).setValue('Needs photos');
    return 'Added ' + e.item + ' (' + e.size + ') at $' + e.price;
  } finally {
    lock.releaseLock();
  }
}

/** Calls an outside API the Apps Script way. */
function marketPrice(sku) {
  var res = UrlFetchApp.fetch('https://api.example.com/price?sku=' + encodeURIComponent(sku), { muteHttpExceptions: true });
  return res.getResponseCode() === 200 ? JSON.parse(res.getContentText()).price : null;
}
