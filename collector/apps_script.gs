/**
 * @OnlyCurrentDoc  Only this one spreadsheet: asks for the narrow "current sheet only" permission, not all of your Drive.
 */
// Study 1 batch collector (schema collector-1) — Google Apps Script web app that appends the panel's batches to a Google Sheet.
// Setup: collector/README.md. Paste this whole file into Extensions > Apps Script of a PRIVATE Google Sheet, then
// Deploy > New deployment > Web app, "Execute as: Me", "Who has access: Anyone". The /exec URL goes into config.json collectorUrl.
//
// One row per batch. A batch carries the panel's whole state so far (cumulative), so for each response the row with the
// highest seq of its last page_run_id is the newest state. Repeated batch_ids (retries, the pagehide beacon) are not added again.
// The snapshot JSON is split over snapshot_1..6; each part is stored with one leading "~" so that no part can start with "="
// and be read as a formula. Join: remove the first character of every non-empty part, then concatenate.
// The reply {ok:true, batch_id} is what lets the panel drop the batch from its outbox; anything else makes it retry.

var SHEET_NAME = 'batches';
var MAX_BODY = 300000;   // characters; a full run is about 25,000
var CELL = 45000;        // Google Sheets allows 50,000 characters per cell (+1 for the "~")
var MAX_PARTS = 6;
var HEADER = ['received_utc', 'batch_id', 'page_run_id', 'seq', 'trigger', 'checkpoint_id', 'client_utc', 'response_id', 'pid',
  'variant', 'drones', 'scene', 'layout', 'panel_version', 'snapshot_parts',
  'snapshot_1', 'snapshot_2', 'snapshot_3', 'snapshot_4', 'snapshot_5', 'snapshot_6'];

function doGet() {
  return reply({ ok: true, service: 'hri-study1-collector', schema: 'collector-1' });
}

function doPost(e) {
  var body = (e && e.postData && e.postData.contents) || '';
  if (body.length > MAX_BODY) return reply({ ok: false, error: 'too large' });
  var b;
  try { b = JSON.parse(body); } catch (err) { return reply({ ok: false, error: 'bad json' }); }
  if (!b || b.schema !== 'collector-1' || typeof b.batch_id !== 'string' || !/^[A-Za-z0-9-]{8,64}:\d{1,5}$/.test(b.batch_id)) {
    return reply({ ok: false, error: 'bad batch' });
  }
  var snap = JSON.stringify(b.snapshot === undefined ? null : b.snapshot);
  var parts = [];
  for (var i = 0; i < snap.length; i += CELL) parts.push('~' + snap.slice(i, i + CELL));
  if (parts.length > MAX_PARTS) return reply({ ok: false, error: 'snapshot too large' });
  while (parts.length < MAX_PARTS) parts.push('');

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return reply({ ok: false, error: 'busy' });
  try {
    var sh = sheet_();
    if (sh.getLastRow() > 1) {
      var hit = sh.getRange(2, 2, sh.getLastRow() - 1, 1).createTextFinder(b.batch_id).matchEntireCell(true).findNext();
      if (hit) return reply({ ok: true, batch_id: b.batch_id, duplicate: true });
    }
    var row = [new Date().toISOString(), b.batch_id, text_(b.page_run_id), Number(b.seq) || 0, text_(b.trigger), text_(b.checkpoint_id),
      text_(b.client_utc), text_(b.response_id), text_(b.pid), text_(b.variant), text_(b.drones), text_(b.scene), text_(b.layout),
      text_(b.panel_version), snap.length > CELL ? Math.ceil(snap.length / CELL) : 1].concat(parts);
    if (sh.getLastRow() + 1 > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), 500);
    var target = sh.getRange(sh.getLastRow() + 1, 1, 1, row.length);
    target.setNumberFormat('@');   // plain text: IDs never turn into numbers or dates
    target.setValues([row]);
    return reply({ ok: true, batch_id: b.batch_id });
  } finally {
    lock.releaseLock();
  }
}

function sheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.getRange(1, 1, 1, HEADER.length).setValues([HEADER]);
    sh.setFrozenRows(1);
  }
  return sh;
}

// Text from the browser is never read as a formula: a leading "=", "+", "-" or "@" gets a "_" in front.
function text_(v) {
  var s = v === undefined || v === null ? '' : String(v).slice(0, 500);
  return /^[=+\-@]/.test(s) ? '_' + s : s;
}

function reply(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
