/* Batch collector (collector-1): a copy of what the panel sends to Qualtrics, posted to a separate collection server
 * (Google Apps Script web app, see collector/README.md) at Start/Next, Submit, run end and error.
 * Why: Qualtrics saves the panel's embedded data only when the participant clicks the Qualtrics Next button at the end,
 * so a participant who leaves during the run leaves nothing. Each batch carries the WHOLE state so far (cumulative),
 * so the newest batch of a response is enough and a lost batch loses nothing that a later one does not repeat.
 * Delivery: every batch is first stored in localStorage (outbox), then POSTed; it leaves the outbox only when the server
 * answers {ok:true, batch_id}. Failed batches are retried with backoff while the page is open and re-sent from the outbox
 * after a reload of the same response. On pagehide the unsent batches go out once more with sendBeacon (no answer).
 * The server drops repeated batch_ids, so sending a batch twice is harmless.
 * Off when config.collectorUrl is empty. Never blocks or changes the study: all errors are swallowed. */
(function (root) {
  'use strict';
  var SCHEMA = 'collector-1';
  var MAX_OUTBOX = 40;
  var TIMEOUT_MS = 20000;
  var BACKOFF_MS = [2000, 4000, 8000, 15000, 30000];
  var MAX_AUTO_RETRIES = 12;   // about 5 minutes; after that only the next trigger or a reload sends again (nothing is lost)

  function uuid() {
    return (root.crypto && root.crypto.randomUUID) ? root.crypto.randomUUID()
      : Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  }

  // opts: url, ids ({response_id, pid, variant, drones, scene, layout, panel_version}), storage, fetch, beacon, now, setTimeout
  function createCollector(opts) {
    var storage = opts.storage, doFetch = opts.fetch, beacon = opts.beacon;
    var later = opts.setTimeout || root.setTimeout.bind(root);
    var cancel = opts.clearTimeout || root.clearTimeout.bind(root);
    var ids = opts.ids || {};
    var pageRun = uuid();
    var seq = 0, outbox = [], inflight = Object.create(null), tries = 0, timer = null;
    var key = 'hri-collector:' + (ids.response_id || 'pid:' + ids.pid) + '|' + ids.variant + '|' + ids.drones + '|' + (ids.scene || '');
    var stats = { sent: 0, acked: 0, failed: 0, recovered: 0, beacons: 0, dropped: 0 };

    function save() {
      try { storage.setItem(key, JSON.stringify(outbox)); return true; } catch (e) { return false; }
    }
    try {   // unsent batches of THIS response (same browser) from an earlier page load
      var old = JSON.parse(storage.getItem(key) || '[]');
      if (Array.isArray(old)) outbox = old.filter(function (b) { return b && b.schema === SCHEMA && b.batch_id; });
      stats.recovered = outbox.length;
    } catch (e) { outbox = []; }

    function remove(id) {
      outbox = outbox.filter(function (b) { return b.batch_id !== id; });
      save();
    }

    function post(batch) {
      if (inflight[batch.batch_id]) return;
      inflight[batch.batch_id] = true;
      stats.sent++;
      var ctrl = root.AbortController ? new root.AbortController() : null;
      var stop = ctrl ? later(function () { ctrl.abort(); }, TIMEOUT_MS) : null;
      // text/plain + no custom headers = a "simple" request: no CORS preflight (Apps Script cannot answer one)
      doFetch(opts.url, { method: 'POST', body: JSON.stringify(batch), headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        redirect: 'follow', credentials: 'omit', signal: ctrl ? ctrl.signal : undefined })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          if (!j || j.ok !== true || j.batch_id !== batch.batch_id) throw new Error((j && j.error) || 'bad reply');
          stats.acked++; tries = 0;
          remove(batch.batch_id);
        })
        .catch(function () { stats.failed++; schedule(); })
        .then(function () { if (stop) cancel(stop); delete inflight[batch.batch_id]; });
    }

    function schedule() {
      if (timer || !outbox.length || tries >= MAX_AUTO_RETRIES) return;
      var wait = BACKOFF_MS[Math.min(tries, BACKOFF_MS.length - 1)];
      tries++;
      timer = later(function () { timer = null; flush(); }, wait);
    }

    function flush() { outbox.slice().forEach(post); }
    function retryNow() { tries = 0; flush(); }

    // trigger: 'ready' | 'next_click' | 'submit' | 'run_complete' | 'unity_error'; snapshot: the cumulative state
    function send(trigger, checkpointId, snapshot) {
      var batch = {
        schema: SCHEMA, batch_id: pageRun + ':' + (++seq), page_run_id: pageRun, seq: seq,
        trigger: trigger, checkpoint_id: checkpointId || '', client_utc: new Date(opts.now ? opts.now() : Date.now()).toISOString(),
        response_id: ids.response_id || '', pid: ids.pid || '', variant: ids.variant || '', drones: ids.drones == null ? '' : String(ids.drones),
        scene: ids.scene || '', layout: ids.layout || '', panel_version: ids.panel_version || '',
        snapshot: snapshot
      };
      outbox.push(batch);
      while (outbox.length > MAX_OUTBOX) { outbox.shift(); stats.dropped++; }   // newest batches hold everything older ones had
      save();
      retryNow();   // a new trigger also restarts the retries of older unsent batches
      return batch.batch_id;
    }

    // page is going away: one last unanswered try. Only the newest unsent batch: it holds everything older ones had,
    // and the browser caps the beacon queue at about 64 KB.
    function pagehide() {
      var last = outbox[outbox.length - 1];
      if (!beacon || !last) return;
      try { if (beacon(opts.url, JSON.stringify(last))) stats.beacons++; } catch (e) {}
    }

    if (outbox.length) flush();   // re-send the recovered batches now
    return { send: send, flush: flush, pagehide: pagehide, pending: function () { return outbox.length; }, stats: stats, key: key };
  }

  var api = { createCollector: createCollector, SCHEMA: SCHEMA };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HriCollector = api;
})(typeof window !== 'undefined' ? window : globalThis);
