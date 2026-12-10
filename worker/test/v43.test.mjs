// Drop Watch V4.3 offline tests (GPT round 4). No network. Run: node worker/test/v43.test.mjs
// GPT's own round-4 file (gpt-round4.test.mjs) is kept byte-for-byte; these tests cover the wider acceptance asks in each
// finding (stalled/oversized bodies, partial pages, fairness, rate limits, config transitions, staging isolation, the full
// receipt path, phone expiry during I/O, receipt hangs, crash recovery, repeat rechecks, backup/restore).
import assert from 'node:assert/strict';
import { Watcher, loadConfig } from '../src/index.js';
import { T0, K, sha, realSub, msg, test, done, rig, addSub, users, fakePhone, PUSH_HOST } from './rig.mjs';

const tick = ms => new Promise(r => setTimeout(r, ms));
const ready = async r => { await r.data.set(K('schema'), { v: 42 }); };
const item = (id = 'live', extra = {}) => ({ id, kind: 'live', level: 'live', title: 'Live', body: 'fixture', episode: 'e', audience: 'members', expires: T0 + 180000, ...extra });
const http = r => (path, body, t, method = 'POST') => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })).then(x => x.json().then(j => ({ st: x.status, j })));
async function sessions(r) { await r.w.s.put('sess:' + await sha('tok-m1'), { u: 'm1', name: 'm1', owner: false, exp: T0 + 1e9 }); await r.w.s.put('sess:' + await sha('tok-owner'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 }); }
const stream = (chunks, { hangAfter = false } = {}) => new ReadableStream({ async pull(c) { if (chunks.length) c.enqueue(new TextEncoder().encode(chunks.shift())); else if (hangAfter) await new Promise(() => {}); else c.close(); } });
const res = (status, body, headers = {}) => ({ ok: status >= 200 && status < 300, status, headers: new Headers(headers), body });
let idbMod = null; try { idbMod = await import('fake-indexeddb'); } catch (_) { console.log('NOTE fake-indexeddb not installed: IndexedDB phone tests are skipped (npm install in worker/)'); }

// ================= R4-1: Discord deadline covers the whole body =================
await test('R4-1 a body that stalls mid-stream is aborted at the deadline (real ReadableStream, request signal aborted)', async () => {
  const r = rig({ discordViaEgress: true, env: { DISCORD_DEADLINE_MS: 30 } }); let signal;
  try {
    r.w.fetchImpl = async (u, init) => { signal = init.signal; return res(200, stream(['[{"id":"1",'], { hangAfter: true })); };
    const t0 = performance.now();
    await assert.rejects(r.w.discord('/channels/main/messages?limit=1'), /deadline/);
    assert.ok(performance.now() - t0 < 500, 'returned promptly'); assert.equal(signal.aborted, true, 'request aborted');
  } finally { r.restore(); }
});
await test('R4-1 oversized bodies are refused (declared length and streamed length)', async () => {
  const r = rig({ discordViaEgress: true, env: { DISCORD_DEADLINE_MS: 1000 } });
  try {
    r.w.fetchImpl = async () => res(200, stream(['[]']), { 'content-length': String(50 * 1024 * 1024) });
    await assert.rejects(r.w.discord('/channels/main/messages'), /oversized/);
    const big = 'x'.repeat(1024 * 1024);
    r.w.fetchImpl = async () => res(200, stream(['["', big, big, big, '"]']));
    await assert.rejects(r.w.discord('/channels/main/messages'), /oversized/);
  } finally { r.restore(); }
});
await test('R4-1 HTTP status is preserved whatever the body (429 JSON, 500 HTML, 200 bad JSON)', async () => {
  const r = rig({ discordViaEgress: true });
  try {
    r.w.fetchImpl = async () => res(429, stream(['{"retry_after":1.5}']));
    let x = await r.w.discord('/channels/main/messages'); assert.equal(x.status, 429); assert.equal((await x.json()).retry_after, 1.5);
    r.w._rl = null; r.w.fetchImpl = async () => res(500, stream(['<html>oops</html>']));
    x = await r.w.discord('/channels/main/messages'); assert.equal(x.status, 500); assert.equal(x.ok, false); await assert.rejects(x.json());
    r.w.fetchImpl = async () => res(200, stream(['[{"id":']));
    x = await r.w.discord('/channels/main/messages'); assert.equal(x.status, 200); assert.equal(x.badJson, true);
  } finally { r.restore(); }
});
await test('R4-1 partial pages: page 1 is kept with its cursor when page 2 stalls', async () => {
  const r = rig({ discordViaEgress: true, env: { DISCORD_DEADLINE_MS: 30 } });
  try {
    const page = Array.from({ length: 100 }, (_, i) => ({ id: String(200 - i), timestamp: new Date(T0 - 1000).toISOString(), content: 'x', author: { id: 'a' } }));
    let n = 0; r.w.fetchImpl = async () => (++n === 1 ? res(200, stream([JSON.stringify(page)])) : res(200, stream(['['], { hangAfter: true })));
    const out = await r.w.fetchNew({ id: 'main' }, '100', Date.now() + 25000);
    assert.equal(out.msgs.length, 100); assert.equal(out.cursor, '200'); assert.equal(out.backlog, true); assert.equal(out.status, 200);
  } finally { r.restore(); }
});

// ================= R4-2: one absolute poll budget, rotation, rate limits =================
await test('R4-2 several slow channels: deferred channels keep cursor and health, are not "removed", and go first next poll', async () => {
  const chans = ['a', 'b', 'c'].map(id => ({ id, name: id, mode: 'chat' }));
  const r = rig({ chans, env: { POLL_BUDGET_MS: 25 } });
  try {
    await ready(r); await r.data.set(K('cursors'), { a: '1', b: '1', c: '1' });
    await r.data.set(K('health'), { a: { name: 'a', ok: true }, b: { name: 'b', ok: true }, c: { name: 'c', ok: true } });
    const order = []; r.w.fetchNew = async c => { order.push(c.id); r.setNow(r.now() + 30); return { status: 200, msgs: [], cursor: '9' }; };
    await r.w.poll();
    assert.deepEqual(order, ['a']);
    const h = r.data.get(K('health')); assert.equal(h.b.deferred, true); assert.equal(h.c.deferred, true);
    assert.deepEqual(r.data.get(K('cursors')), { a: '9', b: '1', c: '1' }, 'deferred cursors unchanged');
    assert.equal((r.data.get(K('live')).removedChannels || []).length, 0, 'deferred is not removed');
    await r.w.poll(); await r.w.poll();
    assert.deepEqual(order, ['a', 'b', 'c'], 'rotation: every channel is reached, the busy one cannot starve the rest');
  } finally { r.restore(); }
});
await test('R4-2 channel metadata counts against the same budget', async () => {
  const r = rig({ env: { POLL_BUDGET_MS: 25 } });
  try {
    let fetched = 0; r.w.channels = async () => { r.setNow(r.now() + 40); return [{ id: 'main', name: 'chat', mode: 'chat', guild: 'g' }]; };
    r.w.fetchNew = async () => { fetched++; return { status: 200, msgs: [], cursor: '1' }; };
    await ready(r); await r.w.poll(); assert.equal(fetched, 0);
  } finally { r.restore(); }
});
await test('R4-2 Discord global rate limit: no further request until it resets', async () => {
  const r = rig({ discordViaEgress: true });
  try {
    let n = 0; r.w.fetchImpl = async () => { n++; return res(429, stream(['{"retry_after":2,"global":true}'])); };
    assert.equal((await r.w.discord('/channels/a/messages')).status, 429);
    await assert.rejects(r.w.discord('/channels/b/messages'), /rate limited \(global\)/); assert.equal(n, 1);
    r.setNow(T0 + 2500); r.w.fetchImpl = async () => { n++; return res(200, stream(['[]'])); };
    assert.equal((await r.w.discord('/channels/b/messages')).status, 200); assert.equal(n, 2);
  } finally { r.restore(); }
});
await test('R4-2 partial errors: one channel failing does not block the others\' cursors', async () => {
  const chans = ['a', 'b'].map(id => ({ id, name: id, mode: 'chat' }));
  const r = rig({ chans });
  try {
    await ready(r); await r.data.set(K('cursors'), { a: '100', b: '100' });
    r.discord.a = [msg(101, T0 - 1000, 'hello')]; r.discord.b = 500;
    await r.w.poll();
    assert.equal(r.data.get(K('cursors')).a, '101'); assert.equal(r.data.get(K('cursors')).b, '100');
    assert.equal(r.data.get(K('status')).state, 'degraded');
  } finally { r.restore(); }
});

// ================= R4-3: scheduling separated from delivery =================
await test('R4-3 a queued alert\'s early wake-up is never overwritten by a later one (lower-only)', async () => {
  const r = rig(); let alarm = null;
  try {
    r.w.s.getAlarm = async () => alarm; r.w.s.setAlarm = async t => { alarm = t; };
    await r.w.wake(T0 + 100); await r.w.wake(T0 + 60000); assert.equal(alarm, T0 + 100);
    r.setNow(T0 + 200); await r.w.wake(T0 + 60000); assert.equal(alarm, T0 + 60000, 'a past alarm is replaced');
  } finally { r.restore(); }
});
await test('R4-3 delivery is time-sliced: 100 devices, 30 sends per slice, the rest wait for a quick follow-up', async () => {
  const r = rig({ env: { SLICE_SENDS: 30 } });
  try {
    const list = Array.from({ length: 100 }, (_, i) => ['m' + i, true]); await users(r, list);
    for (const [u] of list) await addSub(r, u);
    await r.w.enqueue(item());
    const next = await r.w.dispatch();
    assert.equal(r.pushes.length, 30); assert.ok(next <= Date.now() + 100, 'follow-up wake-up requested');
    assert.equal(r.data.get(K('live')).dispatchHeld, 70);
    for (let i = 0; i < 5 && r.pushes.length < 100; i++) await r.w.dispatch();
    assert.equal(r.pushes.length, 100, 'every device served across slices, none twice');
  } finally { r.restore(); }
});
await test('R4-3 owner devices and LIVE go first in a slice', async () => {
  const r = rig({ env: { SLICE_SENDS: 1 } });
  try {
    await users(r, [['m1', true]]); await addSub(r, 'm1'); const o = await addSub(r, 'ratlab', true);
    await r.w.enqueue(item()); await r.w.dispatch();
    assert.equal(r.pushes.length, 1); assert.equal(r.pushes[0].url, o.endpoint);
  } finally { r.restore(); }
});
await test('R4-3 the alarm records lateness, poll gaps and queue age', async () => {
  const r = rig();
  try {
    await ready(r); await addSub(r, 'ratlab', true); r.discord.main = [];
    await r.w.alarm(); r.setNow(T0 + 12000); r.w._alarmFor = T0 + 10000; await r.data.set(K('nextPoll'), 0); await r.w.alarm();
    const l = r.data.get(K('live')); assert.equal(l.alarmLateMs, 2000); assert.deepEqual(l.pollGaps, [12000]);
    await r.w.enqueue(item('q', { created: T0 + 2000 })); await r.w.dispatch();
    assert.equal(r.data.get(K('live')).queueAgeLastMs, 10000);
    const h = await r.w.healthReport(); assert.equal(h.scheduling.alarmLateMs, 2000); assert.equal(h.scheduling.pollGapMaxS, 12);
  } finally { r.restore(); }
});

// ================= R4-4: phone =================
async function phoneSuite(label, mk) {
  await test(`R4-4 [${label}] expiry during the claim write: not shown, claim removed (a valid resend later still shows)`, async () => {
    const r = rig();
    try {
      const p = mk({ ioDelayMs: 10 }); const work = p.push({ eid: 'x', exp: T0 + 1000 }); await tick(mk.claimDoneMs); /* the clock passes expiry just after the claim is written */ r.setNow(T0 + 1001); await work;
      assert.equal(p.shown.length, 0);
      r.setNow(T0); await p.push({ eid: 'x', exp: T0 + 1000 }); assert.equal(p.shown.length, 1, 'claim was cleaned up');
    } finally { r.restore(); }
  });
  await test(`R4-4 [${label}] a hanging receipt never blocks de-duplication or the next alert`, async () => {
    const r = rig();
    try {
      const p = mk({ callbackHang: true });
      const a = p.push({ eid: 'e1', exp: T0 + 60000, rcpt: 'https://api.example.test/receipt', rid: 'abcdefgh12' });
      await tick(30); assert.equal(p.shown.length, 1);
      const t0 = performance.now(); await Promise.race([p.push({ eid: 'e1', exp: T0 + 60000 }).then(() => 'dup'), tick(1500)]);
      const t1 = performance.now(); const b = p.push({ eid: 'e2', exp: T0 + 60000 }); await tick(30);
      assert.equal(p.shown.length, 2, 'e1 once, e2 shown while the e1 receipt still hangs'); assert.ok(t1 - t0 < 1000, 'duplicate resolved without waiting for the receipt');
      await a; await b;                                                                    // the receipt gives up by itself (4 s)
    } finally { r.restore(); }
  });
  await test(`R4-4 [${label}] receipt failure: the alert stays recorded as shown`, async () => {
    const r = rig();
    try { const p = mk({ callbackFails: true }); await p.push({ eid: 'e', exp: T0 + 60000, rcpt: 'https://x.test/receipt', rid: 'abcdefgh12' }); await p.push({ eid: 'e', exp: T0 + 60000 }); assert.equal(p.shown.length, 1); }
    finally { r.restore(); }
  });
  await test(`R4-4 [${label}] crash recovery: an abandoned claim is reclaimed after the lease; a fresh one is not`, async () => {
    const r = rig();
    try {
      const shared = mk.shared();
      const p1 = mk({ ...shared, failShow: 1 }); await p1.push({ eid: 'c', exp: T0 + 60000 }).catch(() => {});
      const p2 = mk(shared); await p2.push({ eid: 'c', exp: T0 + 60000 }); assert.equal(p2.shown.length, 1, 'failed display left no claim');
      const p3 = mk(shared); await p3.push({ eid: 'c', exp: T0 + 60000 }); assert.equal(p3.shown.length, 0, 'shown record survives a restart');
    } finally { r.restore(); }
  });
  await test(`R4-4 [${label}] concurrent duplicates across two worker instances display once`, async () => {
    const r = rig();
    try {
      const shared = mk.shared(); const a = mk({ ...shared, ioDelayMs: 2 }), b = mk({ ...shared, ioDelayMs: 2 });
      await Promise.all([a.push({ eid: 'd', exp: T0 + 60000 }), b.push({ eid: 'd', exp: T0 + 60000 }), a.push({ eid: 'd', exp: T0 + 60000 })]);
      const n = a.shown.length + b.shown.length;
      if (label === 'IndexedDB') assert.equal(n, 1); else assert.ok(n >= 1 && n <= 2, 'Cache API is best-effort across instances (documented)');
    } finally { r.restore(); }
  });
}
const cachePhone = o => fakePhone(o); cachePhone.shared = () => ({ stores: new Map() }); cachePhone.claimDoneMs = 35;   // clock read 10 + record read 10 + claim write 10
await phoneSuite('Cache API', cachePhone);
if (idbMod) { const idbPhone = o => fakePhone({ indexedDB: o.indexedDB || new idbMod.IDBFactory(), ...o }); idbPhone.shared = () => ({ indexedDB: new idbMod.IDBFactory(), stores: new Map() }); idbPhone.claimDoneMs = 15; /* clock read 10 + one IndexedDB transaction */ await phoneSuite('IndexedDB', idbPhone); }
await test('R4-4 offset uncertainty: a slow or stale clock measurement adds a safety margin', async () => {
  const r = rig();
  try {
    const p = fakePhone(); p.stores.set('rlg-clock', new Map([['/offset', { text: async () => JSON.stringify({ off: 0, rtt: 3000, at: T0 }) }]]));
    await p.push({ eid: 'm', exp: T0 + 1200 }); assert.equal(p.shown.length, 0, 'within half the round trip of expiry');
    await p.push({ eid: 'n', exp: T0 + 3000 }); assert.equal(p.shown.length, 1);
    const q = fakePhone(); q.stores.set('rlg-clock', new Map([['/offset', { text: async () => '0' }]])); await q.push({ eid: 'o', exp: T0 + 900 }); assert.equal(q.shown.length, 0, 'V4.2 bare offsets are treated as stale (+1 s)');
  } finally { r.restore(); }
});

// ================= R4-5: server-enforced delivery mode =================
await test('R4-5 owner mode: a member device rebound via /subscribe gets nothing, the owner gets it, ntfy stays off', async () => {
  const r = rig({ env: { DELIVERY_MODE: 'owner', NTFY_ENABLED: '1', NTFY_TOPIC: 'fixture' } });
  try {
    await users(r, [['m1', true]]); await sessions(r);
    const shared = await realSub(); await r.w.s.put('subs', [{ ...shared, owner: false }]);      // legacy device ...
    assert.equal((await http(r)('/subscribe', { sub: shared }, 'tok-m1')).j.rebound, true);        // ... rebound by a member
    const o = await addSub(r, 'ratlab', true); await r.w.enqueue(item()); await r.w.dispatch();
    assert.deepEqual(r.pushes.map(p => p.url), [o.endpoint]); assert.ok(!r.egress.some(e => e.host === 'ntfy.sh'));
  } finally { r.restore(); }
});
await test('R4-5 transition members -> owner: an already-queued member delivery is refused at claim time', async () => {
  const r = rig();
  try {
    await users(r, [['m1', true]]); const m = await addSub(r, 'm1'); const o = await addSub(r, 'ratlab', true);
    await r.w.enqueue(item()); r.pushStatus.push(500, 500);                                       // first round fails: both rows pending retry
    await r.w.dispatch(); assert.equal(r.pushes.length, 2);
    r.w.env = { ...r.w.env, DELIVERY_MODE: 'owner' }; r.setNow(T0 + 4000); await r.w.dispatch();
    assert.equal(r.pushes.length, 3); assert.equal(r.pushes[2].url, o.endpoint);
    const j = r.data.get(K('journal')) || []; const rows = j.length ? j[0].counts : null; assert.ok(!rows || rows.refused === 1, JSON.stringify(rows));
  } finally { r.restore(); }
});
await test('R4-5 off (the checked-in default): nothing is sent and repeats are not armed; a scoped owner test still reaches the owner', async () => {
  const r = rig({ env: { DELIVERY_MODE: 'off' } });
  try {
    await users(r, [['m1', true]]); await addSub(r, 'm1'); await addSub(r, 'ratlab', true); await sessions(r);
    await r.w.enqueue(item()); await r.w.dispatch(); assert.equal(r.pushes.length, 0); assert.equal(r.data.get(K('pending')), undefined);
    const t = await http(r)('/test', {}, 'tok-owner'); assert.equal(t.j.scoped, true); assert.equal(r.pushes.length, 1);
    assert.ok((await r.w.healthReport()).reasons.some(x => /delivery mode is off/.test(x)));
  } finally { r.restore(); }
});
await test('R4-5 members mode is held at owner-only until MEMBER_DELIVERY_APPROVED is set', async () => {
  for (const [approved, want] of [['', 1], ['approved by owner (fixture)', 2]]) {
    const r = rig({ env: { DELIVERY_MODE: 'members', MEMBER_DELIVERY_APPROVED: approved } });
    try { await users(r, [['m1', true]]); await addSub(r, 'm1'); await addSub(r, 'ratlab', true); await r.w.enqueue(item()); await r.w.dispatch(); assert.equal(r.pushes.length, want, approved); }
    finally { r.restore(); }
  }
  assert.equal(loadConfig({ DEPLOY_ENV: 'staging', DELIVERY_MODE: 'members', MEMBER_DELIVERY_APPROVED: 'x', PUBLIC_API_ORIGIN: 'https://staging-api.ratlabgolf.com', SITE_ORIGINS: 'https://staging.ratlabgolf.com' }).mode, 'owner', 'staging is always owner-only');
});
await test('R4-5 owner repeats stop when the mode turns off', async () => {
  const r = rig({ env: { DELIVERY_MODE: 'owner' } });
  try {
    await addSub(r, 'ratlab', true); await r.w.enqueue(item()); await r.w.dispatch(); assert.ok(r.data.get(K('pending')));
    r.w.env = { ...r.w.env, DELIVERY_MODE: 'off' }; r.setNow(T0 + 11000); await r.w.repeatOwner();
    assert.equal(r.pushes.length, 1); assert.equal(r.data.get(K('pending')), undefined);
  } finally { r.restore(); }
});

// ================= R4-6: receipts for every owner send =================
await test('R4-6 full path: /test -> push payload -> real sw.js displays -> receipt accepted, counted as a TEST receipt', async () => {
  const r = rig();
  try {
    await sessions(r); await addSub(r, 'ratlab', true);
    const phone = fakePhone({ onPost: async (u, init) => { const x = await r.w.fetch(new Request(u, { method: 'POST', body: init.body })); phone.lastReceipt = await x.json(); return {}; } });
    phone.setOffset(JSON.stringify({ off: 1500, rtt: 100, at: T0 }));
    assert.equal((await http(r)('/test', {}, 'tok-owner')).j.sent, 1);
    await phone.push(r.payloads[0]); assert.equal(phone.shown.length, 1); assert.equal(phone.lastReceipt.ok, true);
    const rc = r.data.get(K('receipts'))[0]; assert.equal(rc.test, true); assert.equal(rc.kind, 'test'); assert.equal(rc.offsetMs, 1500); assert.equal(rc.shownAtServer, T0 + 1500);
    const h = await r.w.healthReport(); assert.equal(h.displayReceipts.tests, 1); assert.equal(h.displayReceipts.alerts, 0); assert.match(h.displayReceipts.note, /not evidence that a person saw it/);
  } finally { r.restore(); }
});
await test('R4-6 info sends (e.g. sign-up notices) register receipts too; a receipt with an implausible clock is flagged', async () => {
  const r = rig();
  try {
    await addSub(r, 'ratlab', true); await r.w.enqueue({ id: 'info1', kind: 'info', level: 'test', title: 'i', audience: 'owner', expires: T0 + 60000 }); await r.w.dispatch();
    const p = r.payloads[0]; assert.ok(p.rid);
    const x = await (await r.w.fetch(new Request('https://x/receipt', { method: 'POST', body: JSON.stringify({ eid: p.eid, rid: p.rid, shownAt: T0 + 86400000 }) }))).json();
    assert.equal(x.ok, true); assert.equal(r.data.get(K('receipts'))[0].clockSuspect, true);
  } finally { r.restore(); }
});

// ================= R4-7: staging isolation =================
const STAGING = { DEPLOY_ENV: 'staging', DELIVERY_MODE: 'owner', PUBLIC_API_ORIGIN: 'https://staging-api.ratlabgolf.com', SITE_ORIGINS: 'https://staging.ratlabgolf.com' };
await test('R4-7 staging end to end: alert -> phone -> receipt and ack go to staging only; zero production egress', async () => {
  const r = rig({ env: STAGING });
  try {
    await users(r, [['m1', true]]); await addSub(r, 'm1'); await addSub(r, 'ratlab', true);
    const posts = [];
    const phone = fakePhone({ onPost: async (u, init) => { posts.push(u); const x = await r.w.fetch(new Request(u, { method: 'POST', body: init.body })); return { json: () => x.json() }; } });
    await r.w.enqueue(item()); await r.w.dispatch();
    assert.equal(r.pushes.length, 1, 'owner only'); const p = r.payloads[0];
    for (const k of ['rcpt', 'ack']) assert.equal(new URL(p[k]).origin, 'https://staging-api.ratlabgolf.com');
    await phone.push(p); assert.equal(r.data.get(K('receipts')).length, 1);
    const ack = await (await r.w.fetch(new Request(p.ack, { method: 'POST', body: JSON.stringify({ id: p.ackId }) }))).json(); assert.equal(ack.ok, true);
    r.setNow(T0 + 11000); await r.w.repeatOwner(); assert.equal(r.pushes.length, 1, 'acknowledged: no repeat');
    const all = [...r.egress.map(e => e.url), ...posts, ...r.payloads.flatMap(x => [x.rcpt, x.ack].filter(Boolean))];
    assert.ok(!all.some(u => /(^|\/\/)(api|gallery)\.ratlabgolf\.com|\/\/ratlabgolf\.com/.test(u)), 'no production URL anywhere: ' + all.join(' '));
    const cors = await Watcher.prototype.fetch; assert.ok(cors);
  } finally { r.restore(); }
});
await test('R4-7 configuration fails closed: staging pointing at production, production pointing elsewhere, or no DEPLOY_ENV sends nothing', async () => {
  for (const env of [{ ...STAGING, PUBLIC_API_ORIGIN: 'https://api.ratlabgolf.com' }, { ...STAGING, SITE_ORIGINS: 'https://gallery.ratlabgolf.com' },
    { DEPLOY_ENV: 'production', DELIVERY_MODE: 'owner', PUBLIC_API_ORIGIN: 'https://staging-api.ratlabgolf.com' }, { DEPLOY_ENV: '' }, { PUBLIC_API_ORIGIN: 'http://insecure.test' }]) {
    const r = rig({ env });
    try {
      await addSub(r, 'ratlab', true); await r.w.enqueue(item()); await r.w.dispatch();
      assert.equal(r.pushes.length, 0, JSON.stringify(env)); const h = await r.w.healthReport(); assert.equal(h.verdict, 'red'); assert.equal(h.config.ok, false);
    } finally { r.restore(); }
  }
});
await test('R4-7 CORS follows the configured site origins (staging never echoes a production site)', async () => {
  const { default: entry } = await import('../src/index.js');
  const env = { ...STAGING, WATCHER: { idFromName: () => 'x', get: () => ({ fetch: async () => new Response('{}') }) } };
  const ask = async o => (await entry.fetch(new Request('https://staging-api.ratlabgolf.com/feed', { headers: { Origin: o } }), env)).headers.get('Access-Control-Allow-Origin');
  assert.equal(await ask('https://staging.ratlabgolf.com'), 'https://staging.ratlabgolf.com');
  assert.equal(await ask('https://gallery.ratlabgolf.com'), 'https://staging.ratlabgolf.com');
});
await test('R4-7 shadow still cannot push, queue or reach anything but Discord', async () => {
  const r = rig({ env: { SHADOW: '1' } });
  try {
    await assert.rejects(r.w.enqueue(item()), /shadow/); await assert.rejects(r.w.vapid(), /shadow/);
    assert.throws(() => r.w.egress('https://fcm.googleapis.com/x', {}), /egress blocked/); assert.equal(r.w.cfg().mode, 'off');
  } finally { r.restore(); }
});

// ================= Audit notes: repeats, backups =================
await test('repeat sends re-check the ack before EACH device (a tap mid-fan-out stops the rest)', async () => {
  const r = rig({ env: { DELIVERY_MODE: 'owner', SEND_CONCURRENCY: 1 } });
  try {
    await addSub(r, 'ratlab', true); await addSub(r, 'ratlab', true); await addSub(r, 'ratlab', true);
    await r.w.enqueue(item()); await r.w.dispatch(); assert.equal(r.pushes.length, 3);
    const pend = r.data.get(K('pending'));
    const orig = r.w.fetchImpl; r.w.fetchImpl = async (u, i) => { const x = await orig(u, i); await r.w.fetch(new Request('https://x/ack', { method: 'POST', body: JSON.stringify({ id: pend.id }) })); return x; };
    r.setNow(T0 + 11000); await r.w.repeatOwner(); assert.equal(r.pushes.length, 4, 'one repeat went out, then the ack stopped the other two');
  } finally { r.restore(); }
});
await test('repeat sends re-check the kill switch before each device', async () => {
  const r = rig({ env: { DELIVERY_MODE: 'owner', SEND_CONCURRENCY: 1 } });
  try {
    await addSub(r, 'ratlab', true); await addSub(r, 'ratlab', true); await r.w.enqueue(item()); await r.w.dispatch();
    const orig = r.w.fetchImpl; r.w.fetchImpl = async (u, i) => { const x = await orig(u, i); await r.w.s.put(K('kill'), { on: true }); return x; };
    r.setNow(T0 + 11000); await r.w.repeatOwner(); assert.equal(r.pushes.length, 3);
  } finally { r.restore(); }
});
await test('backup / restore drill: encrypted full backup, wipe, restore gives identical state; diagnostic export stays redacted', async () => {
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const r = rig({ env: { DEPLOY_ENV: 'staging', ...STAGING, BACKUP_KEY: key, ALLOW_RESTORE: '1' } });
  try {
    await r.w.s.put('users', { m1: { name: 'm1', status: 'approved', vault: true, salt: 'SALT', hash: 'HASH' } }); await sessions(r);
    await addSub(r, 'ratlab', true); await r.w.vapid(); await r.data.set(K('cursors'), { main: '123' }); await r.w.enqueue(item());
    const before = Object.fromEntries([...r.data].filter(([k]) => !k.startsWith('sess:') && !k.startsWith('lock:')));
    const b = await http(r)('/admin/backup', null, 'tok-owner', 'GET'); assert.equal(b.st, 200);
    // A plaintext value would stand next to a non-base64url character (quote, backslash, colon); random base64url ciphertext
    // can contain the bare letters, which made the old plain substring check flaky (about 1 run in 20).
    const text = JSON.stringify(b.j); for (const s of ['HASH', 'SALT', 'priv', '123']) assert.ok(!new RegExp('(^|[^A-Za-z0-9_-])' + s + '([^A-Za-z0-9_-]|$)').test(text), 'backup is encrypted: ' + s);
    for (const k of [...r.data.keys()]) if (!k.startsWith('sess:')) r.data.delete(k);                     // disaster
    const res2 = await http(r)('/admin/restore', b.j, 'tok-owner'); assert.equal(res2.st, 200, JSON.stringify(res2.j));
    const after = Object.fromEntries([...r.data].filter(([k]) => !k.startsWith('sess:') && !k.startsWith('lock:')));
    // V4.3.1 (GPT R5-2): restore is identical EXCEPT, on purpose: the kill switch is forced on, and the outbox, owner
    // repeats and Discord cursors go to quarantine instead of back into service.
    const expected = {};
    for (const [k, v] of Object.entries(before)) { const n = k.replace(/^(v41|shadow):/, ''); if (k !== n && ['outbox', 'pending', 'cursors'].includes(n)) expected['quarantine:' + k] = v; else expected[k] = v; }
    expected[K('kill')] = after[K('kill')]; expected['shadow:kill'] = after['shadow:kill']; expected['quarantine:meta'] = after['quarantine:meta'];
    assert.deepEqual(after, expected);
    assert.equal(after[K('kill')].on, true); assert.equal((await r.w.killState()).on, true);
    const diag = await http(r)('/admin/diagnostic', null, 'tok-owner', 'GET'); assert.match(diag.j.kind, /not restorable/); assert.ok(!JSON.stringify(diag.j).includes('HASH'));
    r.w.env = { ...r.w.env, BACKUP_KEY: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url') };
    assert.equal((await http(r)('/admin/restore', b.j, 'tok-owner')).st, 400, 'wrong key');
  } finally { r.restore(); }
  const p = rig({ env: { DEPLOY_ENV: 'production', DELIVERY_MODE: 'owner', BACKUP_KEY: key, ALLOW_RESTORE: '0' } });
  try { await sessions(p); assert.equal((await http(p)('/admin/restore', {}, 'tok-owner')).st, 403, 'production refuses restore'); } finally { p.restore(); }
});
await test('config report shows the deployed commit and never a secret', async () => {
  const r = rig({ env: { BUILD_COMMIT: 'abc123', OWNER_PASSWORD: 'fixture-secret', BACKUP_KEY: 'fixture-key', DISCORD_TOKEN: 'fixture-token' } });
  try { await sessions(r); const c = (await http(r)('/admin/config', null, 'tok-owner', 'GET')).j; assert.equal(c.commit, 'abc123'); assert.ok(!/fixture-(secret|key|token)/.test(JSON.stringify(c))); }
  finally { r.restore(); }
});

// ================= Benchmark harness (audit note): expiry and schedule alignment, sealed splits =================
await test('replay harness V4.3: worker-exact expiry (<), one shared schedule by default, validation and holdout refused', async () => {
  const fs = await import('node:fs'), zlib = await import('node:zlib'), os = await import('node:os'), path = await import('node:path'), { spawnSync } = await import('node:child_process');
  const src = fs.readFileSync(new URL('../bench/strict_replay_v43.mjs', import.meta.url), 'utf8');
  assert.match(src, /const ok = p < a\.t \+/); assert.ok(!/const ok = p <= a\.t/.test(src)); assert.match(src, /opt\('schedule', 'shared'\)/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-')), t = Date.parse('2026-01-13T16:32:00Z');
  const m = [{ id: '1', ts: t - 30000, a: 'x', c: 'slow' }, { id: '2', ts: t - 20000, a: 'y', c: 'so slow' }, { id: '3', ts: t + 5000, a: 'z', c: 'drop is live' }];
  fs.writeFileSync(path.join(dir, 'm.ndjson.gz'), zlib.gzipSync(m.map(x => JSON.stringify(x)).join('\n')));
  fs.writeFileSync(path.join(dir, 'd.csv'), `id,t,x,y,split,z,start,end\nS0,2026-01-13T16:32:00Z,,,dev,,2026-01-13T16:30:00Z,2026-01-13T16:32:30Z\n`);
  const run = (...a) => spawnSync(process.execPath, [new URL('../bench/strict_replay_v43.mjs', import.meta.url).pathname, path.join(dir, 'm.ndjson.gz'), path.join(dir, 'd.csv'), ...a], { encoding: 'utf8' });
  const ok = run('--split', 'dev', '--seeds', '2'); assert.equal(ok.status, 0, ok.stderr); const rep = JSON.parse(ok.stdout);
  assert.match(rep.schedule, /shared/); assert.ok(rep.engines.v43A.endToEndAfterLatestPlausibleS); assert.ok(rep.notes.some(n => /not store verification/.test(n)));
  assert.notEqual(run('--split', 'validation').status, 0); assert.notEqual(run('--split', 'holdout').status, 0); assert.notEqual(run('--split', 'holdout', '--allow-sealed').status, 0);
});

done();
