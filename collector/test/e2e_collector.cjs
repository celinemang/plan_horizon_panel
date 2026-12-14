// Real browser + REAL Unity build + panel inside a stand-in parent page, against the mock collector (mock_servers.py running).
// A: full run; the collector's newest snapshot must equal what the parent ("Qualtrics") received; 2 injected server failures
//    during the run must be retried with no duplicate rows.  B: participant closes the tab at CP2: CP1 must be on the server.
//   python3 collector/test/mock_servers.py --out OUT &   NODE_PATH=.../node_modules node collector/test/e2e_collector.cjs OUT
'use strict';
const assert = require('assert/strict');
const fs = require('fs'), path = require('path');
const { chromium } = require('playwright');
const OUT = process.argv[2] || '.';
const STAMP = Date.now().toString(36);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const PANEL = 'http://127.0.0.1:8850/index.html';
const get = (p) => fetch('http://127.0.0.1:8851' + p).then((r) => r.json());

async function open(ctx, tag, drones, variant) {
  const pid = `E2E_${STAMP}_${tag}`, rid = `R_${STAMP}${tag}`;
  const page = await ctx.newPage({ viewport: { width: 1480, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|404/.test(m.text())) errors.push(m.text()); });
  await page.goto(`http://127.0.0.1:8850/parent.html?pid=${pid}&drones=${drones}&variant=${variant}&scene=1&layout=7&response_id=${rid}`);
  return { page, pid, rid, errors };
}
const panel = (page) => page.frames().find((f) => f.url().startsWith(PANEL));
const parentMsgs = (page) => page.evaluate(() => window.__parent);
async function advance(page) {
  const f = panel(page);
  return f.evaluate(() => {
    const vis = (id) => { const e = document.getElementById(id); return e && !e.hidden && e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden' ? e : null; };
    let b;
    if ((b = vis('confirm'))) { document.getElementById('confirm-yes').click(); return 'confirm'; }
    if ((b = vis('next-confirm'))) { document.getElementById('next-confirm-yes').click(); return 'next-confirm'; }
    if ((b = vis('practice-pop'))) { document.getElementById('practice-pop-ok').click(); return 'popup'; }
    if ((b = vis('scene-next'))) { b.click(); return 'scene-next'; }
    b = document.getElementById('submit-btn');
    if (b && !b.disabled && !b.hidden) { b.click(); return 'submit'; }
    return null;
  });
}
// rows arrive in network order (a retried batch comes late); seq is the order the panel made them
async function rowsFor(rid) { return (await get('/rows')).rows.filter((r) => r.response_id === rid).sort((a, b) => a.page_run_id === b.page_run_id ? Number(a.seq) - Number(b.seq) : 0); }
const snap = (r) => JSON.parse([1, 2, 3, 4, 5, 6].map((i) => r['snapshot_' + i]).filter(Boolean).map((p) => p.slice(1)).join(''));
const strip = (m) => JSON.parse(JSON.stringify(m));

(async () => {
  await get('/reset');
  const browser = await chromium.launch();
  const summary = { stamp: STAMP };

  // ---------- A: full run with two injected server failures ----------
  {
    const ctx = await browser.newContext();
    const { page, rid, errors } = await open(ctx, 'A', 3, 'P2');
    const t0 = Date.now(); let failed = false, last = '';
    for (;;) {
      const pm = await parentMsgs(page);
      if (pm.some((m) => m.type === 'run_complete' || m.type === 'unity_error')) break;
      if (Date.now() - t0 > 15 * 60000) throw new Error('run timeout');
      if (!failed && pm.some((m) => m.type === 'response_submitted' && m.checkpoint_id === 'cp1')) { await get('/control?fail=2'); failed = true; log('injected 2 server failures'); }
      const did = await advance(page).catch(() => null);
      if (did && did !== last) log('A', did);
      last = did || last;
      await page.waitForTimeout(400);
    }
    // let retries finish (backoff 2 s + 4 s)
    const f = panel(page);
    for (let i = 0; i < 40 && (await f.evaluate(() => window.collector.pending())) > 0; i++) await page.waitForTimeout(500);
    const stats = await f.evaluate(() => Object.assign({ pending: window.collector.pending() }, window.collector.stats));
    log('A collector stats', JSON.stringify(stats));
    assert.equal(stats.pending, 0, 'all batches acknowledged');
    assert.ok(stats.failed >= 2, 'the injected failures were seen');
    const pm = await parentMsgs(page);
    const rows = await rowsFor(rid);
    const triggers = rows.map((r) => r.trigger + (r.checkpoint_id ? '@' + r.checkpoint_id : ''));
    log('A rows', triggers.join(' '));
    assert.deepEqual(triggers, ['ready', 'next_click@cp1', 'submit@cp1', 'next_click@cp2', 'submit@cp2', 'next_click@cp3', 'submit@cp3', 'run_complete@cp3'],
      'one row per trigger, in order, no duplicates');
    assert.deepEqual(rows.map((r) => Number(r.seq)), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(new Set(rows.map((r) => r.batch_id)).size, rows.length);
    const s = snap(rows[rows.length - 1]);
    ['cp1', 'cp2', 'cp3'].forEach((c) => assert.deepEqual(s[c], strip(pm.find((m) => m.type === 'response_submitted' && m.checkpoint_id === c)), c + ' = what Qualtrics got'));
    assert.deepEqual(s.run_complete, strip(pm.find((m) => m.type === 'run_complete')), 'run_complete = what Qualtrics got');
    assert.deepEqual(s.ready, strip(pm.find((m) => m.type === 'unity_ready')), 'ready = what Qualtrics got');
    assert.equal(s.run_complete.run_log.run_status, 'completed');
    // the batch at the cp2 Next click already had cp1, and its timeline matches the rows
    const atNext2 = snap(rows[3]);
    assert.ok(atNext2.cp1 && !atNext2.cp2, 'cp2 Next batch carries cp1 only');
    assert.equal(s.timeline.length, 8);
    assert.equal(rows[0].pid, `E2E_${STAMP}_A`); assert.equal(rows[0].drones, '3'); assert.equal(rows[0].variant, 'P2');
    assert.equal(rows[0].panel_version, 'b1214c');
    assert.ok(Number(rows[rows.length - 1].snapshot_parts) >= 1);
    // the two injected HTTP 500s have no CORS header, so Chrome logs each as a blocked fetch + ERR_FAILED: expected, nothing else is
    const injected = errors.filter((e) => /8851\/exec' from origin .* blocked by CORS|^Failed to load resource: net::ERR_FAILED$/.test(e));
    summary.A = { rows: triggers, stats, snapshot_chars: JSON.stringify(s).length, errors, injected_failure_logs: injected.length };
    assert.equal(injected.length, 4, 'exactly the 2 injected failures (2 log lines each)');
    assert.deepEqual(errors.filter((e) => !injected.includes(e)), [], 'no other page errors');
    await page.screenshot({ path: path.join(OUT, 'A_end.png') });
    await ctx.close();
    log('A OK');
  }

  // ---------- B: participant leaves at CP2 (tab closed, Qualtrics Next never pressed) ----------
  {
    const ctx = await browser.newContext();
    const { page, rid, errors } = await open(ctx, 'B', 0, 'P1');
    const t0 = Date.now();
    for (;;) {
      const rows = await rowsFor(rid);
      if (rows.some((r) => r.trigger === 'next_click' && r.checkpoint_id === 'cp2')) break;
      if (Date.now() - t0 > 10 * 60000) throw new Error('B timeout');
      await advance(page).catch(() => null);
      await page.waitForTimeout(400);
    }
    const pm = await parentMsgs(page);
    await page.close({ runBeforeUnload: false });
    await new Promise((r) => setTimeout(r, 1500));
    const rows = await rowsFor(rid);
    const triggers = rows.map((r) => r.trigger + (r.checkpoint_id ? '@' + r.checkpoint_id : ''));
    log('B rows', triggers.join(' '));
    assert.deepEqual(triggers.slice(0, 4), ['ready', 'next_click@cp1', 'submit@cp1', 'next_click@cp2']);
    const s = snap(rows.filter((r) => r.trigger !== 'pagehide').pop());
    assert.deepEqual(s.cp1, strip(pm.find((m) => m.type === 'response_submitted' && m.checkpoint_id === 'cp1')), 'cp1 saved before leaving');
    assert.equal(s.cp2, null); assert.equal(s.run_complete, null);
    summary.B = { rows: triggers, pagehide_row: triggers.includes('pagehide@cp2'), errors };
    assert.deepEqual(errors, [], 'no page errors');
    await ctx.close();
    log('B OK', triggers.includes('pagehide@cp2') ? '(pagehide batch arrived)' : '(no pagehide batch: fine, cp1 was already saved)');
  }

  // ---------- C: collector off (empty collectorUrl in the real config) -> nothing is sent ----------
  summary.real_config_collectorUrl = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'config', 'config.json'))).collectorUrl;
  assert.ok(summary.real_config_collectorUrl === '' || /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(summary.real_config_collectorUrl), 'repo config: off or an Apps Script \/exec URL');

  fs.writeFileSync(path.join(OUT, `e2e_collector_summary_${STAMP}.json`), JSON.stringify(summary, null, 2));
  await browser.close();
  log('ALL E2E PASSED');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
