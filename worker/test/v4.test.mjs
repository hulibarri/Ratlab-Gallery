// Drop Watch v4 offline tests. No network: Discord and push services are fakes. Run: node worker/test/v4.test.mjs
import assert from 'node:assert/strict';
import { Watcher, validEndpoint, isDropWindow } from '../src/index.js';
import { step, newState } from '../src/engine.js';
import { classify } from '../src/classify.js';

let pass = 0, fail = 0;
async function test(name, fn) { try { await fn(); pass++; console.log('PASS ' + name); } catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e && e.message || e)); } }

const T0 = Date.parse('2026-06-16T15:34:00Z');                 // Tue 8:34 AM PT
const b64u = u8 => Buffer.from(u8).toString('base64url');
const sha = async t => b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t))));
async function realSub(host = 'fcm.googleapis.com') {        // a real P-256 key pair so encryption runs
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return { endpoint: `https://${host}/fcm/send/${Math.random().toString(36).slice(2)}`, keys: { p256dh: b64u(raw), auth: b64u(crypto.getRandomValues(new Uint8Array(16))) } };
}
const msg = (id, t, c, a = 'a') => ({ id: String(id), timestamp: new Date(t).toISOString(), content: c, author: { id: a, username: 'fixture' } });

// A Watcher with fake storage, fake Discord (per-channel message lists or error codes) and a fake push service.
function rig({ chans = [{ id: 'main', name: 'chat', mode: 'chat' }], env = {}, now = T0 } = {}) {
  const data = new Map();
  const s = {
    get: async k => structuredClone(data.get(k)),
    put: async (k, v) => { if (typeof k === 'object') for (const [x, y] of Object.entries(k)) data.set(x, structuredClone(y)); else data.set(k, structuredClone(v)); },
    delete: async k => data.delete(k),
    list: async ({ prefix }) => new Map([...data].filter(([k]) => k.startsWith(prefix))),
    getAlarm: async () => null, setAlarm: async () => {},
  };
  const w = Object.create(Watcher.prototype); w.s = s; w.state = { storage: s };
  w.env = { DISCORD_TOKEN: 'fixture', DISCORD_CHANNEL_ID: 'main', ...env };
  w.channels = async () => chans.map(c => ({ guild: 'g', ...c }));
  const discord = {}, calls = [], pushes = [], pushStatus = [];
  w.discord = async path => {
    calls.push(path);
    const id = path.match(/channels\/([^/]+)/)[1], src = discord[id];
    if (typeof src === 'number') return { ok: false, status: src, json: async () => ({ retry_after: 2 }) };
    const all = (src || []).slice().sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const after = (path.match(/after=(\d+)/) || [])[1], limit = Number((path.match(/limit=(\d+)/) || [])[1] || 50);
    const got = after ? all.filter(m => BigInt(m.id) > BigInt(after)).slice(0, limit) : all.slice(-limit);
    return { ok: true, status: 200, json: async () => got.slice().reverse() };      // Discord returns newest first
  };
  w.fetchImpl = async (url) => { const st = pushStatus.length ? pushStatus.shift() : 201; pushes.push({ url, st }); if (st === 0) throw new Error('network'); return { status: st, ok: st >= 200 && st < 300 }; };
  const realNow = Date.now; Date.now = () => now;
  return { w, data, discord, calls, pushes, pushStatus, setNow: t => { now = t; }, restore: () => { Date.now = realNow; } };
}
async function addSub(r, user, owner = false, host) {
  const sub = await realSub(host);
  const subs = (await r.w.s.get('subs')) || []; subs.push({ id: (await sha(sub.endpoint)).slice(0, 16), ...sub, owner, user, name: 'phone', added: 0 }); await r.w.s.put('subs', subs);
  return sub;
}
async function users(r, list) { await r.w.s.put('users', Object.fromEntries(list.map(([k, vault]) => [k, { name: k, status: 'approved', vault }]))); }

// ---------------- GPT round-1 regressions, inverted ----------------
await test('later channel 401 no longer discards a pending LIVE from the main channel', async () => {
  const r = rig({ chans: [{ id: 'main', name: 'chat', mode: 'chat' }, { id: 'general', name: 'general', mode: 'chat' }] });
  await r.data.set('cursors', { main: '100', general: '100' }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = [msg(101, T0 - 20000, 'slow', 'x'), msg(102, T0 - 15000, 'so slow', 'y'), msg(103, T0 - 5000, 'drop live', 'z')]; r.discord.general = 401;
  await r.w.poll();
  assert.equal(r.data.get('cursors').main, '103'); assert.equal(r.data.get('cursors').general, '100');
  assert.equal(r.pushes.length, 1, 'alert delivered'); assert.equal(r.data.get('status').state, 'error');
  r.restore();
});
await test('a channel 403 is reported, not overwritten with OK', async () => {
  const r = rig({ chans: [{ id: 'main', name: 'chat', mode: 'chat' }, { id: 'general', name: 'general', mode: 'chat' }] });
  await r.data.set('cursors', { main: '100', general: '100' }); r.discord.main = []; r.discord.general = 403;
  await r.w.poll();
  assert.equal(r.data.get('status').state, 'degraded'); assert.match(r.data.get('status').error, /#general: no access/);
  assert.equal(r.data.get('health').general.ok, false); r.restore();
});
await test('an ordinary post in the announcement channel does not fire LIVE', async () => {
  const r = rig({ chans: [{ id: 'main', name: 'chat', mode: 'chat' }, { id: 'ann', name: 'new-release-alert', mode: 'announce' }] });
  await r.data.set('cursors', { main: '100', ann: '100' }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = []; r.discord.ann = [msg(101, T0, 'Please use the other channel for questions.', 'mod')];
  await r.w.poll(); assert.equal(r.pushes.length, 0);
  r.discord.ann.push(msg(102, T0 + 1000, '@here The H26 drop is live now', 'mod')); await r.w.poll();
  assert.equal(r.pushes.length, 1, 'an explicit announcement still fires'); r.restore();
});
await test('signals 10 minutes apart in different channels are not joined', async () => {
  const r = rig({ chans: [{ id: 'main', name: 'chat', mode: 'chat' }, { id: 'general', name: 'general', mode: 'chat' }] });
  await r.data.set('cursors', { main: '100', general: '100' }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = [msg(102, T0 + 600000, 'got it', 'a')]; r.discord.general = [msg(101, T0, 'drop live', 'b')];
  r.setNow(T0 + 610000); await r.w.poll(); assert.equal(r.pushes.length, 0); r.restore();
});
await test('stale messages (catch-up after downtime) never push', async () => {
  const r = rig(); await r.data.set('cursors', { main: '100' }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  const old = T0 - 86400000;
  r.discord.main = [msg(101, old, 'slow', 'x'), msg(102, old + 5000, 'so slow', 'y'), msg(103, old + 9000, 'drop live', 'z'), msg(104, old + 9500, 'got it', 'x')];
  await r.w.poll(); assert.equal(r.pushes.length, 0);
  assert.ok(r.data.get('decisions').some(d => /stale/.test(d.d)), 'suppression recorded'); r.restore();
});
await test('a question alone does not fire LIVE', async () => {
  const st = newState(); const o = step(st, { id: '1', t: T0, a: 'a', c: 'drop live?', fresh: true });
  assert.equal(o.alerts.length, 0); assert.equal(o.k.cls, 'question');
});

// ---------------- reliability ----------------
await test('pagination: a 250-message burst is read in one poll without gaps', async () => {
  const r = rig(); await r.data.set('cursors', { main: '1000' });
  r.discord.main = Array.from({ length: 250 }, (_, i) => msg(1001 + i, T0 + i * 100, 'chatter ' + i, 'p' + (i % 9)));
  await r.w.poll(); assert.equal(r.data.get('cursors').main, '1250'); assert.equal(r.calls.filter(c => c.includes('/messages')).length, 3); r.restore();
});
await test('pagination: a 600-message backlog continues next poll from where it stopped', async () => {
  const r = rig(); await r.data.set('cursors', { main: '1000' });
  r.discord.main = Array.from({ length: 600 }, (_, i) => msg(1001 + i, T0 + i * 100, 'chatter', 'p'));
  await r.w.poll(); assert.equal(r.data.get('cursors').main, '1500'); assert.equal(r.data.get('health').main.backlog, true);
  await r.w.poll(); assert.equal(r.data.get('cursors').main, '1600'); r.restore();
});
await test('429: cursor kept, health shows rate limit, back-off returned', async () => {
  const r = rig(); await r.data.set('cursors', { main: '100' }); r.discord.main = 429;
  const wait = await r.w.poll(); assert.ok(wait >= 2000); assert.equal(r.data.get('cursors').main, '100'); assert.match(r.data.get('health').main.error, /rate/); r.restore();
});
await test('restart between commit and delivery: the queued alert is delivered once after restart', async () => {
  const r = rig(); await r.data.set('cursors', { main: '100' }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = [msg(101, T0 - 20000, 'slow', 'x'), msg(102, T0 - 15000, 'so slow', 'y'), msg(103, T0 - 5000, 'drop live', 'z')];
  r.w.dispatch = async () => { throw new Error('crash before send'); };
  await assert.rejects(r.w.poll());
  // Nothing committed? The commit happens before dispatch, so the outbox holds the alert.
  assert.equal(r.data.get('outbox').length, 1); assert.equal(r.data.get('cursors').main, '103');
  const w2 = Object.create(Watcher.prototype); Object.assign(w2, { s: r.w.s, state: r.w.state, env: r.w.env, fetchImpl: r.w.fetchImpl });
  await w2.dispatch(); await w2.dispatch();
  assert.equal(r.pushes.length, 1); assert.equal((r.data.get('outbox') || []).length, 0); r.restore();
});
await test('partial provider failure: 500 is retried, 410 removes the device, no duplicates', async () => {
  const r = rig(); await users(r, [['m1', true], ['m2', true]]); await addSub(r, 'm1'); await addSub(r, 'm2');
  r.pushStatus.push(500, 410);
  await r.w.enqueue({ id: 'E1:live', kind: 'live', level: 'live', title: 'x', body: 'y', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); r.setNow(T0 + 4000); await r.w.dispatch(); r.setNow(T0 + 20000); await r.w.dispatch();
  assert.equal(r.pushes.length, 3, 'two first tries + one retry');
  assert.equal(r.data.get('subs').length, 1, 'gone device removed');
  assert.deepEqual(r.data.get('journal')[0].counts, { accepted: 1, gone: 1 }); r.restore();
});
await test('the same messages read twice produce one alert', async () => {
  const r = rig(); await r.data.set('cursors', { main: '100' }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = [msg(101, T0 - 20000, 'slow', 'x'), msg(102, T0 - 15000, 'so slow', 'y'), msg(103, T0 - 5000, 'drop live', 'z')];
  await r.w.poll(); await r.data.set('cursors', { main: '100' }); await r.w.poll();
  assert.equal(r.pushes.length, 1); r.restore();
});
await test('two separate releases in one morning both alert (no 150-minute blackout)', async () => {
  const st = newState(); const f = (t, a, c) => step(st, { id: String(t), t, a, c, fresh: true }).alerts.filter(x => x.kind === 'live').length;
  let n = f(T0, 'a', 'drop!') + f(T0 + 10000, 'b', 'got it') + f(T0 + 20000, 'c', '8444');
  n += f(T0 + 50 * 60000, 'd', 'new covers') + f(T0 + 50 * 60000 + 10000, 'e', 'got the bag') + f(T0 + 50 * 60000 + 20000, 'f', 'live');
  assert.equal(n, 2);
});
await test('an alert past its expiry is not sent', async () => {
  const r = rig(); await users(r, [['m1', true]]); await addSub(r, 'm1');
  await r.w.enqueue({ id: 'E1:live', kind: 'live', level: 'live', title: 'x', body: 'y', audience: 'members', expires: T0 - 1 });
  await r.w.dispatch(); assert.equal(r.pushes.length, 0); assert.equal(r.data.get('journal')[0].counts.expired, 1); r.restore();
});
await test('removing Vault access stops alerts to that account immediately; legacy devices need to re-enable', async () => {
  const r = rig(); await users(r, [['m1', true], ['m2', true]]); await addSub(r, 'm1'); await addSub(r, 'm2');
  const legacy = await realSub(); const subs = r.data.get('subs'); subs.push({ id: 'legacy', ...legacy, owner: false }); await r.w.s.put('subs', subs);
  const u = r.data.get('users'); u.m2.vault = false; await r.w.s.put('users', u);           // revoked (and revokeDevices below)
  await r.w.revokeDevices('m2');
  await r.w.enqueue({ id: 'E1:live', kind: 'live', level: 'live', title: 'x', body: 'y', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'only m1'); r.restore();
});
await test('subscriptions must point at a real push service', async () => {
  assert.equal(validEndpoint('https://fcm.googleapis.com/fcm/send/abc'), true);
  assert.equal(validEndpoint('https://web.push.apple.com/abc'), true);
  assert.equal(validEndpoint('http://fcm.googleapis.com/x'), false);
  assert.equal(validEndpoint('https://evil.example/collect'), false);
  assert.equal(validEndpoint('https://fcm.googleapis.com.evil.example/x'), false);
});
await test('owner test alert goes to owner devices only', async () => {
  const r = rig(); await users(r, [['m1', true]]); await addSub(r, 'm1'); await addSub(r, 'ratlab', true);
  await r.w.enqueue({ id: 'test:1', kind: 'test', level: 'test', title: 'x', body: 'y', audience: 'owner', expires: T0 + 60000 });
  await r.w.dispatch(); assert.equal(r.pushes.length, 1); r.restore();
});
await test('owner alerts repeat until acknowledged', async () => {
  const r = rig(); await addSub(r, 'ratlab', true);
  await r.w.enqueue({ id: 'E1:live', kind: 'live', level: 'live', title: 'x', body: 'y', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); const pend = r.data.get('pending'); assert.ok(pend && pend.event === 'E1:live');
  r.setNow(T0 + 11000); await r.w.repeatOwner(); assert.equal(r.pushes.length, 2);
  await r.w.s.delete('pending'); r.setNow(T0 + 22000); await r.w.repeatOwner(); assert.equal(r.pushes.length, 2); r.restore();
});
await test('bot mode sends a Bot authorization header', async () => {
  const w = Object.create(Watcher.prototype); w.env = { DISCORD_TOKEN: 'abc', DISCORD_AUTH_MODE: 'bot' }; let h;
  w.fetchImpl = async (u, init) => { h = init.headers.Authorization; return { ok: true }; };
  await w.discord('/channels/1'); assert.equal(h, 'Bot abc');
});
await test('"drop live" from a configured trusted member alerts alone; from anyone else it needs corroboration', async () => {
  let st = newState(); assert.equal(step(st, { id: '1', t: T0, a: 'owner', c: 'drop live', trusted: true, fresh: true }).alerts.length, 1);
  st = newState(); assert.equal(step(st, { id: '1', t: T0, a: 'rando', c: 'drop live', trusted: false, fresh: true }).alerts.length, 0);
  assert.equal(step(st, { id: '2', t: T0 + 20000, a: 'b', c: 'got the cover', fresh: true }).alerts.length, 1);
});
await test('drop window follows Pacific time across daylight saving', async () => {
  assert.equal(isDropWindow(Date.parse('2026-03-10T15:34:00Z')), true);   // Tue 8:34 PDT
  assert.equal(isDropWindow(Date.parse('2026-03-03T16:34:00Z')), true);   // Tue 8:34 PST
  assert.equal(isDropWindow(Date.parse('2026-03-03T15:34:00Z')), false);  // Tue 7:34 PST
  assert.equal(isDropWindow(Date.parse('2026-03-07T16:34:00Z')), false);  // Saturday
});
await test('classifier keeps resale, lottery, past, negative and links out of the count', async () => {
  for (const c of ['not live yet', 'no drop today', 'still nothing']) assert.ok(!['confirm', 'purchase', 'weak'].includes(classify(c).cls), c);
  for (const [c, cls] of [['got it for 3500 on ebay', 'resale'], ['go enter the drawing @here', 'lottery'], ['it was live yesterday', 'past'], ['its not live yet, drop drop is fake', 'negative'],
    ['[link:reddit.com] Halloween Drop is Live', 'link'], ['is the drop live?', 'question'], ['8444', 'purchase'], ['DROP!!', 'confirm'], ['so slow', 'slow']])
    assert.equal(classify(c).cls, cls, c);
});
await test('push payloads carry no chat text or author names', async () => {
  const r = rig(); await r.data.set('cursors', { main: '100' }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = [msg(101, T0 - 20000, 'slow', 'x'), msg(102, T0 - 15000, 'so slow', 'y'), msg(103, T0 - 5000, 'drop live SECRETWORD', 'z')];
  await r.w.poll(); const item = r.data.get('journal')[0]; assert.ok(item);
  const a = r.data.get('alerts')[0]; assert.ok(!JSON.stringify(a).includes('SECRETWORD') && !('author' in a)); r.restore();
});

await test('HTTP: /subscribe binds the device to the account; /admin/vault off revokes it; bad endpoints refused', async () => {
  const r = rig(); await users(r, [['m1', true]]);
  const tok = 'tok-m1', own = 'tok-owner';
  await r.w.s.put('sess:' + await sha(tok), { u: 'm1', name: 'm1', owner: false, exp: T0 + 1e9 });
  await r.w.s.put('sess:' + await sha(own), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 });
  const call = (path, body, t) => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method: 'POST', headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).then(x => x.json().then(j => ({ st: x.status, j })));
  const bad = await call('/subscribe', { sub: { endpoint: 'https://evil.example/x', keys: { p256dh: 'a', auth: 'b' } } }, tok); assert.equal(bad.st, 400);
  const sub = await realSub(); const ok = await call('/subscribe', { sub }, tok); assert.equal(ok.st, 200);
  assert.equal(r.data.get('subs')[0].user, 'm1');
  const off = await call('/admin/vault', { name: 'm1', vault: false }, own); assert.equal(off.st, 200);
  assert.equal(r.data.get('subs').length, 0); r.restore();
});
await test('HTTP: members no longer see the ntfy topic or chat text in the feed; the owner sees the topic', async () => {
  const r = rig({ env: { NTFY_TOPIC: 'private-topic' } }); await users(r, [['m1', true]]);
  await r.w.s.put('sess:' + await sha('t1'), { u: 'm1', name: 'm1', owner: false, exp: T0 + 1e9 });
  await r.w.s.put('sess:' + await sha('t2'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 });
  await r.w.s.put('alerts', [{ id: 'E:live', rule: 'live', level: 'live', title: 'x', author: 'Someone', text: 'raw chat', at: T0 }]);
  const get = t => r.w.fetch(new Request('https://api/feed', { headers: { Authorization: 'Bearer ' + t } })).then(x => x.json());
  const m = await get('t1'), o = await get('t2');
  assert.equal(m.ntfy, ''); assert.equal(o.ntfy, 'private-topic'); assert.ok(!JSON.stringify(m).includes('raw chat') && !JSON.stringify(m).includes('Someone')); r.restore();
});

await test('legacy owner devices (saved by v3, no id) are each delivered once', async () => {
  const r = rig(); const a = await realSub(), b = await realSub();
  await r.w.s.put('subs', [{ ...a, owner: true }, { ...b, owner: true }]);
  await r.w.enqueue({ id: 'E1:live', kind: 'live', level: 'live', title: 'x', body: 'y', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); assert.equal(r.pushes.length, 2); r.restore();
});

console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
