// Production rollout routing (Vincent, Dec 9 2026): genuine releases -> all Vault subscribers; tests, drills, simulations,
// monitor failures, access denials, spending and admin alerts -> the owner only; Discord + direct never double-alert.
// Run: node --import ./test/test-env.mjs test/routing.test.mjs   (offline; production-like members mode, fake push service)
import assert from 'node:assert/strict';
import { T0, K, sha, test, done, rig, addSub, users, msg } from './rig.mjs';
import { signedHeaders } from '../src/combined.js';

const KEY = 'k'.repeat(40);
const PROD = { DEPLOY_ENV: 'production', DELIVERY_MODE: 'members', MEMBER_DELIVERY_APPROVED: 'approved by owner 2026-12-09', PUBLIC_API_ORIGIN: 'https://api.ratlabgolf.com',
  SITE_ORIGINS: 'https://gallery.ratlabgolf.com', DISPATCH_ENABLED: '1', COMBINED_ALERTS: '1', SIGNAL_KEY: KEY, ENGINE_CANDIDATE: 'A' };
let nonce = 0;
async function post(r, path, obj) {
  const b = JSON.stringify({ v: 1, nonce: 'r' + String(++nonce).padStart(8, '0'), ...obj });
  const res = await r.w.fetch(new Request('https://api' + path, { method: 'POST', headers: await signedHeaders(KEY, b, Date.now(), { method: 'POST', path }), body: b }));
  return { st: res.status, j: await res.json() };
}
const http = r => (path, body, t, method = 'POST') => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })).then(x => x.json().then(j => ({ st: x.status, j })));
async function prig() {
  const r = rig({ env: PROD });
  await r.w.s.put('sess:' + await sha('tok-owner'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 });
  // Vincent (owner) + two Vault members, each with a phone; one approved account WITHOUT Vault also has a phone.
  await users(r, [['ratlab', true], ['m1', true], ['m2', true], ['novault', false]]);
  r.dev = {};
  for (const [u, owner] of [['ratlab', true], ['m1', false], ['m2', false], ['novault', false]]) r.dev[(await addSub(r, u, owner)).endpoint] = u;
  r.who = () => { const c = {}; for (const p of r.pushes) { const u = r.dev[p.url]; if (u) c[u] = (c[u] || 0) + 1; } r.pushes.length = 0; return c; };
  return r;
}
const release = (r, t, base) => { r.discord.main = [['drop live', 'a'], ['got it 8444', 'b'], ['drop is live', 'c'], ['got the cover', 'd']].map(([c, a], i) => msg(base + i, t - 8000 + i * 2000, c, a)); };

await test('genuine Discord release: all three Vault subscribers (and never the approved account without Vault)', async () => {
  const r = await prig();
  try {
    await r.w.migrate(); r.discord.main = []; await r.w.poll();
    release(r, T0, 1001); await r.w.poll(); await r.w.dispatch();
    assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 });
  } finally { r.restore(); }
});
await test('genuine direct release first, then Discord confirms: one alert each, no duplicate', async () => {
  const r = await prig();
  try {
    await r.w.migrate(); r.discord.main = []; await r.w.poll();
    const a = await post(r, '/signal', { source: 'direct', level: 'available', productIds: ['X1'], products: [{ id: 'X1', name: 'Holiday Cover', state: 'available' }], eventId: 'evt-r-000001' });
    assert.equal(a.j.sent, true); await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 });
    r.setNow(T0 + 30000); release(r, T0 + 30000, 2001); await r.w.poll(); await r.w.dispatch();
    assert.deepEqual(r.who(), {}, 'Discord confirmation of the same release sends nothing');
  } finally { r.restore(); }
});
await test('tests, drills and simulations reach the owner only and never enter the real merger', async () => {
  const r = await prig();
  try {
    await r.w.migrate(); r.discord.main = []; await r.w.poll();
    const t = await post(r, '/signal', { test: true, source: 'direct', level: 'available', productIds: ['T1'], products: [{ id: 'T1', name: 'DRILL product', state: 'available' }] });
    assert.equal(t.j.sent, true); await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1 }, 'test signal: owner only');
    r.setNow(T0 + 20000); release(r, T0 + 20000, 3001); await r.w.poll(); await r.w.dispatch();
    assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 }, 'a genuine release right after a drill still alerts everyone');
    for (const w of ['denial', 'cap-80', 'fly-unreachable']) await post(r, '/signal/heartbeat', { state: 'error', test: true, warning: w });
    await post(r, '/signal/heartbeat', { state: 'blocked', warning: 'denial', warningMsg: 'Akamai 403' });
    await post(r, '/signal/heartbeat', { state: 'error', warning: 'cap-reached' });
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 5 }, 'monitor failures, denials and spending: owner only');
    const ot = await http(r)('/admin/test', {}, 'tok-owner'); await r.w.dispatch();
    assert.deepEqual(r.who(), ot.st === 200 ? { ratlab: 1 } : {}, 'owner test button: owner only');
  } finally { r.restore(); }
});
await test('discovery without a buyable release (new link) and monitor-start finds: owner only', async () => {
  const r = await prig();
  try {
    await r.w.migrate(); r.discord.main = []; await r.w.poll();
    await post(r, '/signal', { source: 'direct', level: 'discovered', productIds: ['N1'], products: [{ id: 'N1', name: 'New link', state: 'listed' }] });
    await post(r, '/signal', { source: 'direct', level: 'available', atStart: true, productIds: ['S1'] });
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 2 });
  } finally { r.restore(); }
});
await test('kill switch holds genuine releases for everyone', async () => {
  const r = await prig();
  try {
    await r.w.migrate(); r.discord.main = []; await r.w.poll();
    const k = await http(r)('/admin/kill', { on: true }, 'tok-owner'); assert.equal(k.st, 200, JSON.stringify(k.j));
    release(r, T0, 4001); await r.w.poll(); await r.w.dispatch(); assert.deepEqual(r.who(), {});
  } finally { r.restore(); }
});
await test('DISCORD_SOURCE "none" (store monitor only): no Discord calls; store releases reach all three; health red without monitor reports', async () => {
  const { loadConfig } = await import('../src/config.js').catch(() => ({}));
  const r = rig({ env: { ...PROD, DISCORD_SOURCE: 'none' } });
  try {
    await r.w.s.put('sess:' + await sha('tok-owner'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 });
    await users(r, [['ratlab', true], ['m1', true], ['m2', true]]);
    const dev = {}; for (const [u, o] of [['ratlab', true], ['m1', false], ['m2', false]]) dev[(await addSub(r, u, o)).endpoint] = u;
    await r.w.alarm(); assert.equal(r.calls.length, 0, 'no Discord request: ' + r.calls.join(','));
    let h = (await http(r)('/admin/health', null, 'tok-owner', 'GET')).j; assert.equal(h.verdict, 'red'); assert.ok(h.reasons.some(x => /no recent store-monitor report/.test(x)));
    await post(r, '/signal/heartbeat', { state: 'running' });
    h = (await http(r)('/admin/health', null, 'tok-owner', 'GET')).j; assert.ok(!h.reasons.some(x => /store-monitor|poll/.test(x)), JSON.stringify(h.reasons));
    const a = await post(r, '/signal', { source: 'direct', level: 'available', productIds: ['Z1'], products: [{ id: 'Z1', name: 'Z', state: 'available' }] }); assert.equal(a.j.sent, true);
    await r.w.dispatch(); const c = {}; for (const p of r.pushes) c[dev[p.url]] = (c[dev[p.url]] || 0) + 1; assert.deepEqual(c, { ratlab: 1, m1: 1, m2: 1 });
  } finally { r.restore(); }
  const bad = rig({ env: { ...PROD, DISCORD_SOURCE: 'none', COMBINED_ALERTS: '' } });
  try { const e = bad.w.cfg().errors; assert.ok(e.some(x => /no release source/.test(x)), JSON.stringify(bad.w.cfg())); } finally { bad.restore(); }
});
await test('ntfy retired (Dec 9): nothing reaches ntfy.sh even with a stored topic and NTFY_ENABLED=1; genuine releases still reach every Vault device', async () => {
  const r = rig({ env: { ...PROD, NTFY_ENABLED: '1', NTFY_TOPIC: 'fixture-topic' } });
  try {
    await r.w.s.put('sess:' + await sha('tok-owner'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 });
    await users(r, [['ratlab', true], ['m1', true]]); await addSub(r, 'ratlab', true); await addSub(r, 'm1');
    const ntfy = () => { const n = r.pushes.filter(p => /ntfy\.sh/.test(p.url)).length; r.pushes.length = 0; return n; };
    await post(r, '/signal', { test: true, source: 'direct', level: 'available', productIds: ['T9'] });
    await post(r, '/signal/heartbeat', { state: 'error', warning: 'cap-80' }); await post(r, '/signal/heartbeat', { state: 'error', test: true, warning: 'denial' });
    await http(r)('/admin/test', {}, 'tok-owner'); await r.w.dispatch(); assert.equal(ntfy(), 0, 'nothing owner-only reaches the shared topic');
    r.setNow(T0 + 60000); await post(r, '/signal', { source: 'direct', level: 'available', productIds: ['G1'] }); await r.w.dispatch();
    const sent = r.pushes.filter(p => !/ntfy\.sh/.test(p.url)).length; assert.equal(ntfy(), 0, 'genuine release: ntfy never'); assert.equal(sent, 2, 'owner + member web push');
    assert.ok(!r.egress.some(e => e.host === 'ntfy.sh'), 'no ntfy egress at all');
  } finally { r.restore(); }
});
await test('ntfy retired: an alert queued before the upgrade with an ntfy entry finishes as removed, never sent; the health check flags a stored topic', async () => {
  const r = rig({ env: { ...PROD, NTFY_TOPIC: 'old-shared-topic' } });
  try {
    await users(r, [['ratlab', true], ['m1', true]]); await addSub(r, 'ratlab', true); await addSub(r, 'm1');
    await post(r, '/signal', { source: 'direct', level: 'available', productIds: ['G2'] });
    const ob = (await r.w.s.get(K('outbox'))) || []; assert.ok(ob.length, 'queued'); for (const it of ob) it.del = { ...(it.del || {}), ntfy: { state: 'pending', tries: 0, next: 0 } };
    await r.w.s.put(K('outbox'), ob); await r.w.dispatch();
    assert.ok(!r.egress.some(e => e.host === 'ntfy.sh'), 'nothing sent to ntfy'); assert.equal(r.pushes.length, 2, 'both web push devices still get it');
    const h = await r.w.healthReport(); assert.ok(h.warnings.some(w => /retired ntfy topic/.test(w)), JSON.stringify(h.warnings)); assert.ok(!('ntfy' in h));
  } finally { r.restore(); }
});
await test('Vault revoked: that member stops receiving at once (planning and send time); no re-registration needed when restored', async () => {
  const r = await prig();
  try {
    await r.w.migrate(); r.discord.main = []; await r.w.poll();
    const us = await r.w.s.get('users'); us.m2.vault = false; await r.w.s.put('users', us);
    release(r, T0, 5001); await r.w.poll(); await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1 });
    us.m2.vault = true; await r.w.s.put('users', us); r.setNow(T0 + 30 * 60000); release(r, T0 + 30 * 60000, 6001); await r.w.poll(); await r.w.dispatch();
    assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 }, 'restored: same device, no new subscription');
  } finally { r.restore(); }
});
await test('kill switch survives a redeploy (new instance, same storage)', async () => {
  const r = await prig();
  try {
    await r.w.migrate(); r.discord.main = []; await r.w.poll();
    await http(r)('/admin/kill', { on: true }, 'tok-owner');
    const { Watcher } = await import('../src/index.js'); const w2 = Object.create(Watcher.prototype); Object.assign(w2, { s: r.w.s, state: r.w.state, env: r.w.env, channels: r.w.channels, fetchImpl: r.w.fetchImpl }); r.w = w2;
    release(r, T0, 7001); await r.w.poll(); await r.w.dispatch(); assert.ok(((await r.w.s.get(K('alerts'))) || []).length >= 1, 'release detected by the new instance'); assert.deepEqual(r.who(), {}); assert.equal((await r.w.killState()).on, true);
  } finally { r.restore(); }
});
await test('monitor-start find: unknown age stays owner-only; a verified transition (recorded sold out, now available) goes to all members', async () => {
  const r = await prig();
  try {
    await r.w.migrate(); r.discord.main = []; await r.w.poll();
    await post(r, '/signal', { source: 'direct', level: 'available', atStart: true, productIds: ['U1'], products: [{ id: 'U1', name: 'Unknown age', state: 'available' }] });
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1 }, 'first sighting at start: owner only');
    r.setNow(T0 + 3 * 3600000); await post(r, '/signal', { source: 'direct', level: 'unavailable', productIds: ['V1'], products: [{ id: 'V1', name: 'Was sold out', state: 'unavailable' }] });
    await post(r, '/signal', { source: 'direct', level: 'available', productIds: ['V1'], products: [{ id: 'V1', name: 'Was sold out', state: 'available' }] });   // first availability: newly-available
    await r.w.dispatch(); r.who();
    r.setNow(T0 + 6 * 3600000); await post(r, '/signal', { source: 'direct', level: 'unavailable', productIds: ['V1'], products: [{ id: 'V1', state: 'unavailable' }] });
    r.setNow(T0 + 9 * 3600000); await post(r, '/signal', { source: 'direct', level: 'available', atStart: true, productIds: ['V1'], products: [{ id: 'V1', state: 'available' }] });
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 }, 'verified restock at monitor start: everyone');
  } finally { r.restore(); }
});
await test('OWNER_REPEATS=off (production default): one immediate owner alert, no reminders', async () => {
  const r = rig({ env: { ...PROD, OWNER_REPEATS: 'off' } });
  try {
    await users(r, [['ratlab', true]]); await addSub(r, 'ratlab', true);
    await r.w.enqueue({ id: 'R9:live', kind: 'live', level: 'live', title: 'L', audience: 'members', expires: T0 + 180000 }); await r.w.dispatch();
    assert.equal(r.pushes.length, 1); assert.equal(await r.w.s.get(K('pending')), undefined, 'no reminder armed');
    r.setNow(T0 + 60000); await r.w.repeatOwner(); await r.w.dispatch(); assert.equal(r.pushes.length, 1);
  } finally { r.restore(); }
});
done();
