// Unit tests for js/collector.js (no browser):   node collector/test/collector.test.cjs
'use strict';
const assert = require('assert/strict');
const { createCollector, SCHEMA } = require('../../js/collector.js');

function memStore() { const m = {}; return { m, getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); } }; }
// fake timers: run by hand
function clock() {
  let id = 0; const q = new Map();
  return { setTimeout: (f, ms) => { q.set(++id, { f, ms }); return id; }, clearTimeout: (i) => q.delete(i),
    run(filter) { const due = [...q].filter(([, t]) => !filter || filter(t)); due.forEach(([i, t]) => { q.delete(i); t.f(); }); return due.length; },
    waits: () => [...q.values()].map((t) => t.ms) };
}
// fake server: mode 'ok' | 'fail' | 'bad' ; records bodies
function server() {
  const s = { mode: 'ok', bodies: [], fetch(url, init) {
    s.bodies.push({ url, init });
    const b = JSON.parse(init.body);
    if (s.mode === 'fail') return Promise.reject(new TypeError('network'));
    if (s.mode === 'bad') return Promise.resolve({ json: () => Promise.resolve({ ok: false, error: 'x' }) });
    return Promise.resolve({ json: () => Promise.resolve({ ok: true, batch_id: b.batch_id }) });
  } };
  return s;
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const ids = { response_id: 'R_test1', pid: 'P1', variant: 'P2', drones: '3', scene: '1', layout: '7', panel_version: 'b1214c' };

(async () => {
  // 1. normal: batch is stored, posted as a simple text/plain request, removed on the matching ack
  {
    const st = memStore(), sv = server(), ck = clock();
    const c = createCollector({ url: 'https://x/exec', ids, storage: st, fetch: sv.fetch, setTimeout: ck.setTimeout, clearTimeout: ck.clearTimeout });
    const id = c.send('next_click', 'cp1', { cp1: null, timeline: [1] });
    assert.equal(c.pending(), 1, 'stored before the answer');
    assert.equal(JSON.parse(st.m[c.key]).length, 1, 'outbox persisted');
    await tick(); await tick(); await tick();
    assert.equal(c.pending(), 0); assert.equal(JSON.parse(st.m[c.key]).length, 0);
    const init = sv.bodies[0].init, body = JSON.parse(init.body);
    assert.equal(init.method, 'POST'); assert.equal(init.headers['Content-Type'], 'text/plain;charset=utf-8');
    assert.equal(Object.keys(init.headers).length, 1, 'no other headers (would trigger a CORS preflight)');
    assert.equal(init.credentials, 'omit');
    assert.equal(body.schema, SCHEMA); assert.equal(body.batch_id, id); assert.equal(body.seq, 1);
    assert.equal(body.trigger, 'next_click'); assert.equal(body.checkpoint_id, 'cp1');
    assert.equal(body.response_id, 'R_test1'); assert.equal(body.drones, '3'); assert.deepEqual(body.snapshot, { cp1: null, timeline: [1] });
    assert.match(body.batch_id, /^[A-Za-z0-9-]{8,64}:\d{1,5}$/, 'batch_id passes the Apps Script check');
    assert.equal(c.stats.acked, 1);
    console.log('ok 1 normal send + ack');
  }
  // 2. network failure -> kept, retried with backoff, removed after success; error reply ({ok:false}) is also a failure
  {
    const st = memStore(), sv = server(), ck = clock();
    sv.mode = 'fail';
    const c = createCollector({ url: 'u', ids, storage: st, fetch: sv.fetch, setTimeout: ck.setTimeout, clearTimeout: ck.clearTimeout });
    c.send('submit', 'cp1', { a: 1 });
    await tick(); await tick(); await tick();
    assert.equal(c.pending(), 1); assert.deepEqual(ck.waits().filter((w) => w !== 20000), [2000], 'first retry after 2 s');
    sv.mode = 'bad';
    ck.run((t) => t.ms !== 20000); await tick(); await tick(); await tick();
    assert.equal(c.pending(), 1, 'ok:false reply keeps the batch');
    assert.ok(ck.waits().includes(4000), 'backoff grows');
    sv.mode = 'ok';
    ck.run((t) => t.ms !== 20000); await tick(); await tick(); await tick();
    assert.equal(c.pending(), 0); assert.equal(sv.bodies.length, 3);
    console.log('ok 2 retry with backoff');
  }
  // 3. a reply for a different batch_id is not an ack
  {
    const st = memStore(), ck = clock();
    const f = () => Promise.resolve({ json: () => Promise.resolve({ ok: true, batch_id: 'other:1' }) });
    const c = createCollector({ url: 'u', ids, storage: st, fetch: f, setTimeout: ck.setTimeout, clearTimeout: ck.clearTimeout });
    c.send('submit', 'cp2', {}); await tick(); await tick(); await tick();
    assert.equal(c.pending(), 1);
    console.log('ok 3 wrong ack ignored');
  }
  // 4. reload of the same response: unsent batches are recovered and re-sent; another response's outbox is not touched
  {
    const st = memStore(), sv = server(), ck = clock();
    sv.mode = 'fail';
    const c1 = createCollector({ url: 'u', ids, storage: st, fetch: sv.fetch, setTimeout: ck.setTimeout, clearTimeout: ck.clearTimeout });
    const lost = c1.send('submit', 'cp1', { cp1: 'x' }); await tick(); await tick();
    const other = createCollector({ url: 'u', ids: Object.assign({}, ids, { response_id: 'R_other' }), storage: st, fetch: sv.fetch, setTimeout: ck.setTimeout, clearTimeout: ck.clearTimeout });
    assert.equal(other.pending(), 0, 'other response starts empty');
    sv.mode = 'ok'; sv.bodies.length = 0;
    const c2 = createCollector({ url: 'u', ids, storage: st, fetch: sv.fetch, setTimeout: ck.setTimeout, clearTimeout: ck.clearTimeout });
    assert.equal(c2.stats.recovered, 1);
    await tick(); await tick(); await tick();
    assert.equal(JSON.parse(sv.bodies[0].init.body).batch_id, lost, 'same batch_id re-sent (server dedups)');
    assert.equal(c2.pending(), 0);
    const b2 = c2.send('next_click', 'cp2', {});
    assert.notEqual(b2.split(':')[0], lost.split(':')[0], 'new page run id after reload');
    console.log('ok 4 recovery after reload');
  }
  // 5. pagehide beacons only the newest unsent batch; outbox capped at 40 (oldest dropped)
  {
    const st = memStore(), ck = clock(), beams = [];
    const c = createCollector({ url: 'u', ids, storage: st, fetch: () => Promise.reject(new Error('x')), beacon: (u, b) => { beams.push(JSON.parse(b)); return true; },
      setTimeout: ck.setTimeout, clearTimeout: ck.clearTimeout });
    for (let i = 0; i < 45; i++) c.send('next_click', 'cp1', { i });
    assert.equal(c.pending(), 40); assert.equal(c.stats.dropped, 5);
    c.pagehide();
    assert.equal(beams.length, 1); assert.equal(beams[0].snapshot.i, 44);
    console.log('ok 5 beacon + cap');
  }
  // 6. storage that throws does not break sending
  {
    const sv = server(), ck = clock();
    const bad = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('quota'); } };
    const c = createCollector({ url: 'u', ids, storage: bad, fetch: sv.fetch, setTimeout: ck.setTimeout, clearTimeout: ck.clearTimeout });
    c.send('submit', 'cp1', {}); await tick(); await tick(); await tick();
    assert.equal(c.pending(), 0); assert.equal(sv.bodies.length, 1);
    console.log('ok 6 blocked storage');
  }
  // 7. no double post of a batch that is still in flight
  {
    const st = memStore(), ck = clock(); let calls = 0;
    const c = createCollector({ url: 'u', ids, storage: st, fetch: () => { calls++; return new Promise(() => {}); }, setTimeout: ck.setTimeout, clearTimeout: ck.clearTimeout });
    c.send('submit', 'cp1', {}); c.flush(); c.flush();
    assert.equal(calls, 1);
    console.log('ok 7 in-flight not repeated');
  }
  // 8. automatic retries stop after 12 failures; the next trigger starts them again and older batches go with it
  {
    const st = memStore(), sv = server(), ck = clock();
    sv.mode = 'fail';
    const c = createCollector({ url: 'u', ids, storage: st, fetch: sv.fetch, setTimeout: ck.setTimeout, clearTimeout: ck.clearTimeout });
    c.send('submit', 'cp1', {}); await tick(); await tick(); await tick();
    let rounds = 0;
    while (ck.run((t) => t.ms !== 20000)) { rounds++; await tick(); await tick(); await tick(); if (rounds > 50) break; }
    assert.equal(rounds, 12, 'stops after 12 automatic retries');
    assert.equal(sv.bodies.length, 13);
    sv.mode = 'ok';
    c.send('next_click', 'cp2', {}); await tick(); await tick(); await tick();
    assert.equal(c.pending(), 0, 'the old batch went out with the new one');
    console.log('ok 8 retry cap + restart on next trigger');
  }
  console.log('ALL COLLECTOR UNIT TESTS PASSED');
})().catch((e) => { console.error('FAIL', e); process.exit(1); });
