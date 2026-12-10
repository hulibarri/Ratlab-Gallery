// Combined detection (Discord engine A + direct inventory monitor) in the staging watcher.
// Run: node --import ./test/test-env.mjs test/combined.test.mjs   (offline; synthetic Discord source, fake push service)
import assert from 'node:assert/strict';
import { T0, K, sha, test, done, rig, addSub, users } from './rig.mjs';
import { signedHeaders } from '../src/combined.js';

const SYN = '1000000000000000001', KEY = 'k'.repeat(40), OKEY = 'o'.repeat(40), ORCH = 'https://sc-orch-staging.ratlabgolf.com';
const STAGING = { DEPLOY_ENV: 'staging', DELIVERY_MODE: 'owner', PUBLIC_API_ORIGIN: 'https://staging-api.ratlabgolf.com', SITE_ORIGINS: 'https://ratlab-gallery-staging.pages.dev',
  DISCORD_SOURCE: 'synthetic', DISCORD_CHANNEL_ID: SYN, DISCORD_AUTH_MODE: 'bot', DISPATCH_ENABLED: '1', COMBINED_ALERTS: '1', SIGNAL_KEY: KEY, ORCH_URL: ORCH, ORCH_KEY: OKEY };
const http = r => (path, body, t, method = 'POST') => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })).then(x => x.json().then(j => ({ st: x.status, j })));
let nonce = 0;
async function signal(r, body, { key = KEY, ts = Date.now(), raw } = {}) {
  const b = raw ?? JSON.stringify({ v: 1, nonce: 'n' + String(++nonce).padStart(8, '0'), source: 'direct', monitor: { session: 's1' }, ...body });
  const h = await signedHeaders(key, b, ts);
  const res = await r.w.fetch(new Request('https://api/signal', { method: 'POST', headers: h, body: b }));
  return { st: res.status, j: await res.json() };
}
async function crig(env = {}) {
  const r = rig({ env: {} });
  r.w.env = { ...STAGING, ...env };
  delete r.w.discord; delete r.w.channels;
  await r.w.s.put('sess:' + await sha('tok-owner'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 });
  await users(r, [['m1', true]]); await addSub(r, 'ratlab', true); await addSub(r, 'm1', false);
  r.orch = []; const base = r.w.fetchImpl;
  r.w.fetchImpl = async (url, init = {}) => {
    if (String(url).startsWith(ORCH)) { r.orch.push({ url: String(url), init }); return { ok: true, status: 200, json: async () => ({ ok: true, state: 'running' }) }; }
    return base(url, init);
  };
  // Everything ever queued (Discord alerts are now dispatched alongside the orchestrator wake, so they leave the outbox sooner).
  r.ever = new Map(); const set = r.data.set.bind(r.data);
  r.data.set = (k, v) => { if (k === K('outbox') && Array.isArray(v)) for (const o of v) if (!r.ever.has(o.id)) r.ever.set(o.id, o); return set(k, v); };
  return r;
}
const outbox = r => [...r.ever.values()];
const discordRelease = async r => { const x = await http(r)('/admin/synthetic', { run: true }, 'tok-owner'); assert.equal(x.st, 200, JSON.stringify(x.j)); };

await test('direct first: one owner alert; the Discord LIVE for the same release is recorded with its lag, not queued', async () => {
  const r = await crig();
  try {
    const a = await signal(r, { level: 'available', productIds: ['23301', '23302'], products: [{ id: '23301', name: 'Holiday Headcover', url: 'https://www.scottycameron.com/store/accessories/x/' }], observedAt: T0 - 2000 });
    assert.equal(a.st, 200, JSON.stringify(a.j)); assert.equal(a.j.sent, true);
    assert.equal(outbox(r).length, 1); assert.match(outbox(r)[0].title, /Now available/);   // Dec 9: first available with no prior state = "Now available" (GPT rev 3 review) assert.match(outbox(r)[0].body, /Holiday Headcover/);
    await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'owner device only (staging owner mode)');
    r.setNow(T0 + 40000); await discordRelease(r);
    assert.equal(outbox(r).filter(o => o.source === 'discord').length, 0, 'Discord echo not queued');
    const dec = (r.data.get(K('decisions')) || []).find(d => d.cls === 'merged'); assert.ok(dec, 'merge decision logged'); assert.match(dec.d, /already alerted by direct/);
    const mon = (await http(r)('/admin/monitor', null, 'tok-owner', 'GET')).j;
    const rel = mon.releases[0]; assert.equal(rel.firstSource, 'direct'); assert.ok(rel.gapMs >= 30000 && rel.gapMs <= 45000, JSON.stringify(rel));   // gap = Discord message time - direct observedAt
  } finally { r.restore(); }
});
await test('Discord first: the direct signal for the same release is a duplicate (no second alert); gap recorded', async () => {
  const r = await crig();
  try {
    await discordRelease(r); assert.equal(outbox(r).length, 1);
    r.setNow(T0 + 25000);
    const a = await signal(r, { level: 'available', productIds: ['9'] }); assert.equal(a.j.sent, false); assert.equal(a.j.duplicateOf, 'discord');
    assert.equal(outbox(r).length, 1);
    const rel = (await http(r)('/admin/monitor', null, 'tok-owner', 'GET')).j.releases[0]; assert.equal(rel.firstSource, 'discord'); assert.ok(rel.gapMs >= 20000, JSON.stringify(rel));
  } finally { r.restore(); }
});
await test('separate releases and genuine restocks still alert: disjoint products, sell-out then restock, a new Discord episode', async () => {
  const r = await crig();
  try {
    assert.equal((await signal(r, { level: 'available', productIds: ['A'] })).j.sent, true);
    r.setNow(T0 + 120000); assert.equal((await signal(r, { level: 'available', productIds: ['B'] })).j.sent, true, 'disjoint batch = separate release');
    r.setNow(T0 + 180000); assert.equal((await signal(r, { level: 'unavailable', productIds: ['A'] })).j.recordOnly, true);
    r.setNow(T0 + 300000); assert.equal((await signal(r, { level: 'available', productIds: ['A'] })).j.sent, true, 'restock after sell-out alerts again');
    r.setNow(T0 + 330000); assert.equal((await signal(r, { level: 'available', productIds: ['A'] })).j.sent, false, 'same restock seen again: no second alert');
    assert.equal(outbox(r).filter(o => o.source === 'direct').length, 3);
  } finally { r.restore(); }
});
await test('listed and Discord incoming are record-only; a first-read change (atStart) alerts the owner only and never suppresses the real alert', async () => {
  const r = await crig();
  try {
    assert.equal((await signal(r, { level: 'listed', productIds: ['L1'] })).j.recordOnly, true); assert.equal(outbox(r).length, 0);
    const s = await signal(r, { level: 'available', productIds: ['S1'], atStart: true }); assert.equal(s.j.sent, true);
    assert.equal(outbox(r)[0].audience, 'owner'); assert.match(outbox(r)[0].title, /Found at monitor start/);
    r.setNow(T0 + 10000); await discordRelease(r);
    assert.equal(outbox(r).filter(o => o.source === 'discord').length, 1, 'Discord LIVE still alerts (start-of-session finds are not a release)');
  } finally { r.restore(); }
});
await test('signal security: signature, clock window, single-use nonce, key required, feature flag', async () => {
  const r = await crig();
  try {
    assert.equal((await signal(r, { level: 'available', productIds: ['A'] }, { key: 'x'.repeat(40) })).st, 401, 'wrong key');
    assert.equal((await signal(r, { level: 'available', productIds: ['A'] }, { ts: T0 - 5 * 60000 })).st, 401, 'old timestamp');
    const raw = JSON.stringify({ v: 1, nonce: 'fixednonce1', source: 'direct', level: 'available', productIds: ['A'] });
    assert.equal((await signal(r, null, { raw })).st, 200); assert.equal((await signal(r, null, { raw })).st, 409, 'replay refused');
    assert.equal((await signal(r, { level: 'LIVE', productIds: ['A'] })).st, 400);
    assert.equal(outbox(r).length, 1);
  } finally { r.restore(); }
  const n = await crig({ SIGNAL_KEY: '' }); try { assert.equal((await signal(n, { level: 'available', productIds: ['A'] })).st, 503); } finally { n.restore(); }
  const off = await crig({ COMBINED_ALERTS: '0' }); try { assert.equal((await signal(off, { level: 'available', productIds: ['A'] })).st, 409); } finally { off.restore(); }
});
await test('kill switch holds direct alerts too (detected, queued, never sent)', async () => {
  const r = await crig();
  try {
    await http(r)('/admin/kill', { on: true }, 'tok-owner');
    assert.equal((await signal(r, { level: 'available', productIds: ['K'] })).j.sent, true);
    await r.w.dispatch(); assert.equal(r.pushes.length, 0);
  } finally { r.restore(); }
});
await test('Discord incoming/LIVE wake the browser monitor through the orchestrator, signed with ORCH_KEY; failures are logged, never block', async () => {
  const r = await crig();
  try {
    await discordRelease(r);
    const wakes = r.orch.filter(x => x.url === ORCH + '/wake'); assert.ok(wakes.length >= 1, 'wake sent');
    const w = wakes[0], body = w.init.body, h = await signedHeaders(OKEY, body, Number(w.init.headers['X-RL-Ts']), { method: 'POST', path: '/wake' }); assert.equal(w.init.headers['X-RL-V'], '2');
    assert.equal(w.init.headers['X-RL-Sig'], h['X-RL-Sig']); assert.match(JSON.parse(body).reason, /^discord-(live|incoming)$/);
  } finally { r.restore(); }
  const u = await crig({ ORCH_URL: '' });
  try { await discordRelease(u); const log = u.data.get(K('wakes')) || []; assert.equal(log[0].ok, false); assert.match(log[0].why, /not connected/); assert.equal(outbox(u).length, 1, 'Discord alert unaffected'); } finally { u.restore(); }
});
await test('owner dashboard: heartbeat stored and shown; stale or blocked monitor warns; start/stop/kill relayed to the orchestrator', async () => {
  const r = await crig();
  try {
    const hb = JSON.stringify({ nonce: 'hbnonce0001', state: 'running', session: 's1', since: T0, lastCheckAt: T0, checks: 12, costMonthUsd: 0.41, runtimeMonthMin: 380, capUsd: 2, wakesToday: 0,
      machine: { id: 'm1', region: 'sjc', state: 'started' }, breaker: { open: false }, nextWindows: [{ start: T0 + 3600e3, end: T0 + 3 * 3600e3, reason: 'Mon-Thu 8:15-10:15 PT' }], errors: [] });
    const res = await r.w.fetch(new Request('https://api/signal/heartbeat', { method: 'POST', headers: await signedHeaders(KEY, hb), body: hb })); assert.equal(res.status, 200);
    let h = (await http(r)('/admin/health', null, 'tok-owner', 'GET')).j;
    assert.equal(h.combined.heartbeat.costMonthUsd, 0.41); assert.ok(!h.warnings.some(x => /Browser monitor/.test(x)));
    r.setNow(T0 + 4 * 60000); h = (await http(r)('/admin/health', null, 'tok-owner', 'GET')).j; assert.ok(h.warnings.some(x => /no heartbeat/.test(x)), JSON.stringify(h.warnings));
    const hb2 = JSON.stringify({ nonce: 'hbnonce0002', state: 'blocked', breaker: { open: true, reason: 'Akamai 403' } });
    await r.w.fetch(new Request('https://api/signal/heartbeat', { method: 'POST', headers: await signedHeaders(KEY, hb2), body: hb2 }));
    h = (await http(r)('/admin/health', null, 'tok-owner', 'GET')).j; assert.ok(h.warnings.some(x => /BLOCKED: Akamai 403/.test(x)));
    const acts = ['start', 'stop', 'reset-breaker', 'kill', 'unkill', 'enable', 'disable'];
    for (const action of acts) { const x = await http(r)('/admin/monitor', { action }, 'tok-owner'); assert.equal(x.st, 200, JSON.stringify(x.j)); }
    assert.equal((await http(r)('/admin/monitor', { action: 'start', minutes: 30 }, 'tok-owner')).st, 200);
    assert.equal((await http(r)('/admin/monitor', { action: 'start', minutes: 500 }, 'tok-owner')).st, 400);
    assert.equal((await http(r)('/admin/monitor', { action: 'set-schedule', skip: ['2026-12-24'], extra: { '2026-12-26': ['09:00', '10:30'] } }, 'tok-owner')).st, 200);
    assert.equal((await http(r)('/admin/monitor', { action: 'set-schedule', skip: ['Dec 24'] }, 'tok-owner')).st, 400);
    assert.equal((await http(r)('/admin/monitor', { action: 'approve-widen', proposal: T0 }, 'tok-owner')).st, 200);
    const sent = r.orch.filter(x => x.url === ORCH + '/control').map(x => JSON.parse(x.init.body));
    assert.deepEqual(sent.map(x => x.action), [...acts, 'start', 'set-schedule', 'approve-widen']);
    assert.equal(sent[7].minutes, 30); assert.deepEqual(sent[8].skip, ['2026-12-24']); assert.equal(sent[9].proposal, T0);
    assert.equal((await http(r)('/admin/monitor', { action: 'reboot' }, 'tok-owner')).st, 400);
    assert.equal((await http(r)('/admin/monitor', null, 'tok-owner', 'GET')).j.orchestrator.state, 'running', 'status proxied');
  } finally { r.restore(); }
});
await test('combined alerts off (production default): Discord path unchanged, no merge state, no wake calls', async () => {
  const r = await crig({ COMBINED_ALERTS: undefined });
  try { await discordRelease(r); assert.equal(outbox(r).length, 1); assert.equal(r.data.get(K('merge')), undefined); assert.equal(r.orch.length, 0); } finally { r.restore(); }
});

// ---- SC thread contract, Dec 9 (GPT round 4 items 6-7) ----
async function post(r, path, obj, { v = 1, key = KEY, ts = Date.now() } = {}) {
  const b = JSON.stringify({ v: 1, nonce: 'n' + String(++nonce).padStart(8, '0'), ...obj });
  const h = await signedHeaders(key, b, ts, v === 2 ? { method: 'POST', path } : null);
  const res = await r.w.fetch(new Request('https://api' + path, { method: 'POST', headers: h, body: b }));
  return { st: res.status, j: await res.json() };
}
await test('eventId: a retried event answers 200 {ok, duplicate} and never alerts twice; stale observedAt (>15 min) is record-only', async () => {
  const r = await crig();
  try {
    const ev = { source: 'direct', level: 'available', productIds: ['E1'], products: [{ id: 'E1', name: 'E one', state: 'available' }], eventId: 'evt-000000001', attempt: 1, observedAt: T0 - 1000 };
    const a = await post(r, '/signal', ev); assert.equal(a.j.sent, true);
    const b = await post(r, '/signal', { ...ev, attempt: 2 }); assert.equal(b.st, 200); assert.equal(b.j.ok, true); assert.equal(b.j.duplicate, true);
    assert.equal(outbox(r).length, 1, 'one alert');
    r.setNow(T0 + 3 * 3600000);
    const old = await post(r, '/signal', { source: 'direct', level: 'available', productIds: ['E2'], products: [{ id: 'E2', name: 'E two', state: 'available' }], eventId: 'evt-000000002', observedAt: Date.now() - 16 * 60000 });
    assert.equal(old.j.stale, true); assert.equal(old.j.sent, false); assert.equal(old.j.discovery, false); assert.equal(outbox(r).length, 1, 'stale: no alert');
    assert.ok(r.data.get(K('prod:E2')), 'stale: still in history');
    assert.equal((await post(r, '/signal', { source: 'direct', level: 'available', productIds: ['E3'], eventId: 'bad id!' })).st, 400);
  } finally { r.restore(); }
});
await test('signature v2 (ts.METHOD.path.body) accepted on /signal and /heartbeat; v1 still accepted; v2 for another path rejected; non-finite ts rejected', async () => {
  const r = await crig();
  try {
    assert.equal((await post(r, '/signal/heartbeat', { state: 'idle' }, { v: 2 })).st, 200);
    assert.equal((await post(r, '/signal', { source: 'direct', level: 'listed', productIds: ['V2'] }, { v: 2 })).st, 200);
    assert.equal((await post(r, '/signal/heartbeat', { state: 'idle' }, { v: 1 })).st, 200);
    const b = JSON.stringify({ v: 1, nonce: 'n' + String(++nonce).padStart(8, '0'), state: 'idle' });
    const h = await signedHeaders(KEY, b, Date.now(), { method: 'POST', path: '/signal' });          // signed for /signal, sent to /heartbeat
    assert.equal((await r.w.fetch(new Request('https://api/signal/heartbeat', { method: 'POST', headers: h, body: b }))).status, 401);
    const h2 = { ...(await signedHeaders(KEY, b)), 'X-RL-Ts': 'Infinity' };
    assert.equal((await r.w.fetch(new Request('https://api/signal/heartbeat', { method: 'POST', headers: h2, body: b }))).status, 401);
    assert.equal((await http(r)('/admin/monitor', null, 'tok-owner', 'GET')).j.signatureVersion.v, 1);
  } finally { r.restore(); }
});
await test('heartbeat warning -> one private owner push (6 h dedupe); test:true is marked TEST, pushed, and never stored as monitor state or warning history', async () => {
  const r = await crig();
  try {
    await post(r, '/signal/heartbeat', { state: 'running', session: 's1' });
    const t = await post(r, '/signal/heartbeat', { state: 'blocked', test: true, warning: 'denial', session: 'sim' });
    assert.equal(t.j.pushed, true); assert.match(outbox(r).at(-1).title, /^🧪 TEST · ⚠️ Browser monitor: store denied access/); assert.equal(outbox(r).at(-1).audience, 'owner');
    let mon = (await http(r)('/admin/monitor', null, 'tok-owner', 'GET')).j; assert.equal(mon.heartbeat.state, 'running', 'test did not touch state'); assert.equal(mon.warnings.length, 0);
    for (const w of ['start-failed', 'stop-failed', 'cap-80', 'cap-reached', 'monitor-silent', 'monitor-crashing', 'fly-unreachable', 'monitor-exited']) assert.equal((await post(r, '/signal/heartbeat', { state: 'error', test: true, warning: w })).j.pushed, true, w);
    const real = await post(r, '/signal/heartbeat', { state: 'error', warning: 'cap-80', warningMsg: '$3.60 of $4.50' }); assert.equal(real.j.pushed, true);
    assert.equal((await post(r, '/signal/heartbeat', { state: 'error', warning: 'cap-80' })).j.pushed, false, 'same warning within 6 h');
    assert.equal((await post(r, '/signal/heartbeat', { state: 'error', warning: 'nope' })).st, 400); assert.equal((await post(r, '/signal/heartbeat', { state: 'error', warning: 'orchestrator-silent' })).st, 400);
    assert.equal((await post(r, '/signal/heartbeat', { state: 'error', warning: 'monitor-silent', warningId: 'w-1' })).j.pushed, true, 'browser-silent is a real warning, separate from our own silence check');
    mon = (await http(r)('/admin/monitor', null, 'tok-owner', 'GET')).j; assert.equal(mon.warnings.length, 2); assert.equal(mon.warnings[0].warningId, 'w-1'); assert.equal(mon.heartbeat.warning, 'monitor-silent');
    await r.w.dispatch(); assert.ok(r.pushes.length >= 1);
  } finally { r.restore(); }
});
await test('no heartbeat for 20 min -> one "monitor went silent" push per silence; none while killed', async () => {
  const { silenceCheck } = await import('../src/combined.js');
  const r = await crig();
  try {
    await post(r, '/signal/heartbeat', { state: 'idle' });
    r.setNow(T0 + 19 * 60000); await silenceCheck(r.w); assert.equal(outbox(r).length, 0);
    r.setNow(T0 + 21 * 60000); await silenceCheck(r.w); await silenceCheck(r.w);
    assert.equal(outbox(r).filter(o => /went silent/.test(o.title)).length, 1);
    await post(r, '/signal/heartbeat', { state: 'killed' }); r.setNow(T0 + 60 * 60000); await silenceCheck(r.w);
    assert.equal(outbox(r).filter(o => /went silent/.test(o.title)).length, 1, 'killed: no push');
  } finally { r.restore(); }
});
await test('Discord alert is sent while the orchestrator wake is still hanging (never waits on it)', async () => {
  const r = await crig();
  try {
    let atAbort = null; const base = r.w.fetchImpl;
    r.w.fetchImpl = (url, init = {}) => String(url).startsWith(ORCH)
      ? new Promise((_, rej) => init.signal.addEventListener('abort', () => { atAbort = r.pushes.length; rej(new Error('aborted')); }))
      : base(url, init);
    await discordRelease(r);
    assert.ok(atAbort >= 1, 'pushed before the wake timed out: ' + atAbort);
    assert.equal((r.data.get(K('wakes')) || [])[0].why, 'timed out');
  } finally { r.restore(); }
});
await test('warning push text is strings only: object session/drill/daily fields never become "[object Object]"', async () => {
  const r = await crig();
  try {
    const x = await post(r, '/signal/heartbeat', { state: 'error', test: true, warning: 'monitor-crashing', warningMsg: 'DRILL: Direct monitor keeps stopping.', session: { id: 'sess-9', startedAt: 1 }, drill: { kind: 'crash', log: [] }, daily: [{}], wakeLog: [{}], machine: { id: 'm' } });
    assert.equal(x.j.pushed, true); const o = outbox(r).at(-1);
    assert.equal(o.body, 'DRILL: Direct monitor keeps stopping.'); assert.ok(!/object Object/.test(o.title + o.body));
    await post(r, '/signal/heartbeat', { state: 'running', session: { id: 'sess-9' }, warningMsg: { a: 1 } });
    const mon = (await http(r)('/admin/monitor', null, 'tok-owner', 'GET')).j; assert.equal(mon.heartbeat.session, 'sess-9');
    assert.equal((await post(r, '/signal/heartbeat', { state: 'error', warning: 'cap-80', warningMsg: { x: 1 } })).j.pushed, true); assert.equal(outbox(r).at(-1).body, 'Discord is still covering.');
  } finally { r.restore(); }
});
await test('warningId: the same warning re-sent (lost reply) answers ok, duplicate, pushed:false, and echoes warning; no second push', async () => {
  const r = await crig();
  try {
    const a = await post(r, '/signal/heartbeat', { state: 'error', warning: 'fly-unreachable', warningId: 'wid-1' }); assert.deepEqual([a.j.ok, a.j.warning, a.j.pushed, a.j.warningId], [true, 'fly-unreachable', true, 'wid-1']);
    const n = outbox(r).length;
    const b = await post(r, '/signal/heartbeat', { state: 'error', warning: 'fly-unreachable', warningId: 'wid-1' }); assert.deepEqual([b.j.ok, b.j.duplicate, b.j.pushed, b.j.warning], [true, true, false, 'fly-unreachable']);
    assert.equal(outbox(r).length, n);
  } finally { r.restore(); }
});
await test('silent synthetic incoming (CI early-wake test): signed v2 /wake sent and logged, nothing queued', async () => {
  const r = await crig();
  try {
    const x = await http(r)('/admin/synthetic', { run: true, incoming: true }, 'tok-owner'); assert.equal(x.st, 200, JSON.stringify(x.j));
    const wakes = r.orch.filter(o => o.url === ORCH + '/wake'); assert.ok(wakes.length >= 1, 'wake sent: ' + JSON.stringify(x.j));
    assert.equal(wakes[0].init.headers['X-RL-V'], '2'); assert.match(JSON.parse(wakes[0].init.body).reason, /^discord-(incoming|heads|live)$/);
    assert.equal(outbox(r).length, 0, 'silent: nothing queued'); assert.equal(x.j.wakes[0].ok, true);
    assert.equal((await http(r)('/admin/monitor', null, 'tok-owner', 'GET')).j.releases.length, 0, 'never entered the merger');
  } finally { r.restore(); }
});
await test('DISCORD_OBSERVE=1: a Discord release queues nothing and never suppresses a direct alert; the wake still goes out', async () => {
  const r = await crig({ DISCORD_OBSERVE: '1' });
  try {
    await discordRelease(r); assert.equal(outbox(r).length, 0); assert.ok(r.orch.some(o => o.url === ORCH + '/wake'));
    r.setNow(T0 + 20000); const a = await signal(r, { level: 'available', productIds: ['OB1'] }); assert.equal(a.j.sent, true, 'direct alert still sent');
    assert.equal(outbox(r).length, 1);
  } finally { r.restore(); }
});
done();
