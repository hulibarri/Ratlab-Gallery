// Drop Watch v4.1 offline tests. No network. Run: node worker/test/v41.test.mjs
// Sections: (1) GPT round-2 regressions (adapted to v4.1 storage names; #8 replaced by the display-once contract GPT asked for)
//           (2) the 26 v4 tests ported to v4.1   (3) new: concurrency, expiry, providers, migration, shadow isolation, health
import assert from 'node:assert/strict';
import { Watcher, validEndpoint, isDropWindow } from '../src/index.js';
import { step, newState, CANDIDATES } from '../src/engine.js';
import { classify } from '../src/classify.js';
import { T0, K, sha, realSub, msg, test, done, rig, addSub, users, PUSH_HOST, fakePhone } from './rig.mjs';

const feed = (st, sec, c, a, extra = {}, cfg) => step(st, { id: String(sec) + a, t: T0 + sec * 1000, a, c, mode: 'chat', fresh: true, ...extra }, cfg);
const live = r => r.alerts.filter(x => x.kind === 'live').length;
const H26 = [msg(101, T0 - 20000, 'slow', 'x'), msg(102, T0 - 15000, 'so slow', 'y'), msg(103, T0 - 5000, 'drop live', 'z')];

// ================= (1) GPT round 2 =================
await test('GPT2-1 negated purchase cannot contribute positive evidence', async () => {
  assert.notEqual(classify("I didn't get it, no receipt").cls, 'purchase');
  for (const c of ["I didn't get it, no receipt", 'missed it', 'no luck', "couldn't check out", 'cart got emptied']) assert.notEqual(classify(c).f.purchase, 'success', c);
  const st = newState(); feed(st, 0, "I didn't get it, no receipt", 'a'); assert.equal(live(feed(st, 5, "didn't get it", 'b')), 0);
});
await test('GPT2-2 future announcement cannot alone trigger LIVE (and @here is not confirmation)', async () => {
  let st = newState(); assert.equal(feed(st, 0, '@here Drop tomorrow at 8:30', 'mod', { mode: 'announce' }).alerts.length, 0);
  st = newState(); assert.equal(feed(st, 0, '@here Drop tomorrow at 8:30', 'mod', { mode: 'announce', trusted: true }).alerts.length, 0, 'even from an authorized source');
  st = newState(); assert.equal(feed(st, 0, '@here', 'mod', { mode: 'announce', trusted: true }).alerts.length, 0, 'a bare ping');
});
await test('GPT2-3 unrelated hype alone cannot confirm a drop (any candidate)', async () => {
  for (const cfg of Object.values(CANDIDATES)) { const st = newState(); feed(st, 0, 'go', 'a', {}, cfg); feed(st, 2, 'boom', 'b', {}, cfg); assert.equal(feed(st, 3, 'lfg', 'c', {}, cfg).alerts.length, 0, cfg.name); feed(st, 4, 'LFG', 'd', {}, cfg); assert.equal(st.ep.state, 'suspected'); }
});
await test('GPT2-4 stale alert suppression must not consume first fresh LIVE', async () => {
  const st = newState(); feed(st, -200, 'drop live', 'a', { fresh: false }); feed(st, -190, 'got it', 'b', { fresh: false });
  assert.equal(st.ep.live, 0); assert.equal(st.lastLive, 0); assert.equal(st.ep.state, 'suspected');
  assert.equal(live(feed(st, 0, 'drop live', 'c', { trusted: true })), 1);
});
await test('GPT2-5 late message must not move episode clock backward', async () => {
  const st = newState(); feed(st, 0, 'slow', 'a'); feed(st, 120, 'slow', 'b'); feed(st, 30, 'slow', 'c'); assert.equal(st.ep.last, T0 + 120000);
});
await test('GPT2-6 expired alert must not arm owner repeats; the first owner alert carries the ack id', async () => {
  let r = rig(); try { await addSub(r, 'ratlab', true); await r.w.enqueue({ id: 'expired', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 - 1000 }); await r.w.dispatch(); assert.equal(r.data.get(K('pending')), undefined); assert.equal(r.pushes.length, 0); } finally { r.restore(); }
  r = rig(); try {
    await addSub(r, 'ratlab', true); await r.w.enqueue({ id: 'E:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 }); await r.w.dispatch();
    const pend = r.data.get(K('pending')); assert.equal(pend.expires, T0 + 180000, 'repeats bound to the original expiry');
    assert.equal(r.payloads[0].ackId, pend.id, 'initial alert is acknowledgeable');
    r.setNow(T0 + 181000); await r.w.repeatOwner(); assert.equal(r.data.get(K('pending')), undefined, 'no repeats after expiry'); assert.equal(r.pushes.length, 1);
  } finally { r.restore(); }
});
await test('GPT2-7 concurrent dispatch calls must not send the same event twice', async () => {
  const r = rig(); try { await users(r, [['m1', true]]); await addSub(r, 'm1'); await r.w.vapid(); await r.w.enqueue({ id: 'concurrent', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 }); await Promise.all([r.w.dispatch(), r.w.dispatch(), r.w.dispatch()]); assert.equal(r.pushes.length, 1); } finally { r.restore(); }
});
await test('GPT2-7b two Watcher instances (e.g. after an isolate restart) honour the durable claim', async () => {
  const r = rig(); try {
    await users(r, [['m1', true]]); await addSub(r, 'm1'); await r.w.enqueue({ id: 'claim', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
    r.pushStatus.push('hang'); const w2 = Object.create(Watcher.prototype); Object.assign(w2, { s: r.w.s, state: r.w.state, env: { ...r.w.env, SEND_DEADLINE_MS: '50' }, fetchImpl: r.w.fetchImpl, payloadFor: r.w.payloadFor });
    r.w.env.SEND_DEADLINE_MS = '50';
    await Promise.all([r.w.dispatch(), (async () => { await new Promise(x => setTimeout(x, 5)); await w2.dispatch(); })()]);
    assert.equal(r.pushes.length, 1, 'second instance saw the claim and did not send');
  } finally { r.restore(); }
});
await test('GPT2-8 (replacement contract) provider accepts, storage write fails: at most one resend, same event id, phone displays once', async () => {
  const r = rig(); try {
    await users(r, [['m1', true]]); await addSub(r, 'm1'); await r.w.vapid();
    await r.w.enqueue({ id: 'crash', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
    const put = r.w.s.put; let once = true;
    r.w.s.put = async (k, v) => { if (once && typeof k === 'object' && K('journal') in k) { once = false; throw new Error('storage failure after acceptance'); } return put(k, v); };
    await assert.rejects(r.w.dispatch());
    await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'no resend while the claim lease is live');
    r.setNow(T0 + 30000); await r.w.dispatch(); assert.equal(r.pushes.length, 2, 'one resend after the lease expires (outcome unknown)');
    r.setNow(T0 + 60000); await r.w.dispatch(); assert.equal(r.pushes.length, 2, 'never a second resend');
    const j = r.data.get(K('journal'))[0]; assert.equal(j.resent, 1); assert.ok(j.counts.accepted === 1);
    assert.equal(r.payloads[0].eid, r.payloads[1].eid, 'same event id on the resend');
    const phone = fakePhone(); for (const p of r.payloads) await phone.push(p); assert.equal(phone.shown.length, 1, 'displayed once');
  } finally { r.restore(); }
});

// ================= (2) v4 tests ported =================
await test('later channel 401 no longer discards a pending LIVE from the main channel', async () => {
  const r = rig({ chans: [{ id: 'main', name: 'chat', mode: 'chat' }, { id: 'general', name: 'general', mode: 'chat' }] });
  await r.data.set(K('cursors'), { main: '100', general: '100' }); await r.data.set(K('schema'), { v: 41 }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = H26; r.discord.general = 401;
  await r.w.poll(); await r.w.dispatch();
  assert.equal(r.data.get(K('cursors')).main, '103'); assert.equal(r.data.get(K('cursors')).general, '100');
  assert.equal(r.pushes.length, 1); assert.equal(r.data.get(K('status')).state, 'error'); r.restore();
});
await test('a channel 403 is reported, not overwritten with OK', async () => {
  const r = rig({ chans: [{ id: 'main', name: 'chat', mode: 'chat' }, { id: 'general', name: 'general', mode: 'chat' }] });
  await r.data.set(K('cursors'), { main: '100', general: '100' }); await r.data.set(K('schema'), { v: 41 }); r.discord.main = []; r.discord.general = 403;
  await r.w.poll(); assert.equal(r.data.get(K('status')).state, 'degraded'); assert.match(r.data.get(K('status')).error, /#general: no access/); assert.equal(r.data.get(K('health')).general.ok, false); r.restore();
});
await test('announcement channel: ordinary posts never fire; an explicit "live" fires only when the channel is an AUTHORIZED source', async () => {
  for (const [env, want] of [[{ ENGINE_CANDIDATE: 'C' }, 0], [{ ENGINE_CANDIDATE: 'C', AUTHORIZED_SOURCES: 'channel:ann' }, 1]]) {   // v4.2: worker default is A; C named explicitly
    const r = rig({ env, chans: [{ id: 'main', name: 'chat', mode: 'chat' }, { id: 'ann', name: 'new-release-alert', mode: 'announce' }] });
    await r.data.set(K('cursors'), { main: '100', ann: '100' }); await r.data.set(K('schema'), { v: 41 }); await users(r, [['m1', true]]); await addSub(r, 'm1');
    r.discord.main = []; r.discord.ann = [msg(101, T0, 'Please use the other channel for questions.', 'mod')];
    await r.w.poll(); await r.w.dispatch(); assert.equal(r.pushes.length, 0);
    r.discord.ann.push(msg(102, T0 + 1000, '@here The H26 drop is live now', 'mod')); r.setNow(T0 + 2000); await r.w.poll(); await r.w.dispatch();
    assert.equal(r.pushes.length, want, JSON.stringify(env)); r.restore();
  }
});
await test('signals 10 minutes apart in different channels are not joined', async () => {
  const r = rig({ chans: [{ id: 'main', name: 'chat', mode: 'chat' }, { id: 'general', name: 'general', mode: 'chat' }] });
  await r.data.set(K('cursors'), { main: '100', general: '100' }); await r.data.set(K('schema'), { v: 41 }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = [msg(102, T0 + 600000, 'got it', 'a')]; r.discord.general = [msg(101, T0, 'drop live', 'b')];
  r.setNow(T0 + 610000); await r.w.poll(); await r.w.dispatch(); assert.equal(r.pushes.length, 0); r.restore();
});
await test('stale messages (catch-up after downtime) never push', async () => {
  const r = rig(); await r.data.set(K('cursors'), { main: '100' }); await r.data.set(K('schema'), { v: 41 }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  const old = T0 - 86400000;
  r.discord.main = [msg(101, old, 'slow', 'x'), msg(102, old + 5000, 'so slow', 'y'), msg(103, old + 9000, 'drop live', 'z'), msg(104, old + 9500, 'got it', 'x')];
  await r.w.poll(); await r.w.dispatch(); assert.equal(r.pushes.length, 0);
  assert.ok(r.data.get(K('decisions')).some(d => /stale/.test(d.d))); r.restore();
});
await test('a question alone does not fire LIVE', async () => {
  const st = newState(); const o = step(st, { id: '1', t: T0, a: 'a', c: 'drop live?', fresh: true }); assert.equal(o.alerts.length, 0); assert.equal(o.k.cls, 'question');
});
await test('pagination: a 250-message burst is read in one poll without gaps', async () => {
  const r = rig(); await r.data.set(K('cursors'), { main: '1000' }); await r.data.set(K('schema'), { v: 41 });
  r.discord.main = Array.from({ length: 250 }, (_, i) => msg(1001 + i, T0 + i * 100, 'chatter ' + i, 'p' + (i % 9)));
  await r.w.poll(); assert.equal(r.data.get(K('cursors')).main, '1250'); assert.equal(r.calls.filter(c => c.includes('/messages')).length, 3); r.restore();
});
await test('pagination: a 600-message backlog continues next poll from where it stopped', async () => {
  const r = rig(); await r.data.set(K('cursors'), { main: '1000' }); await r.data.set(K('schema'), { v: 41 });
  r.discord.main = Array.from({ length: 600 }, (_, i) => msg(1001 + i, T0 + i * 100, 'chatter', 'p'));
  await r.w.poll(); assert.equal(r.data.get(K('cursors')).main, '1500'); assert.equal(r.data.get(K('health')).main.backlog, true);
  await r.w.poll(); assert.equal(r.data.get(K('cursors')).main, '1600'); r.restore();
});
await test('429: cursor kept, health shows rate limit, back-off returned', async () => {
  const r = rig(); await r.data.set(K('cursors'), { main: '100' }); await r.data.set(K('schema'), { v: 41 }); r.discord.main = 429;
  const wait = await r.w.poll(); assert.ok(wait >= 2000); assert.equal(r.data.get(K('cursors')).main, '100'); assert.match(r.data.get(K('health')).main.error, /rate/); r.restore();
});
await test('restart between commit and delivery: the queued alert is delivered once after restart', async () => {
  const r = rig(); await r.data.set(K('cursors'), { main: '100' }); await r.data.set(K('schema'), { v: 41 }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = H26;
  await r.w.poll();                                         // poll never sends: the alert waits in the durable outbox
  assert.equal(r.data.get(K('outbox')).filter(o => !o.superseded).length, 1, 'LIVE queued (its heads-up superseded)'); assert.equal(r.pushes.length, 0); assert.equal(r.data.get(K('cursors')).main, '103');
  const w2 = Object.create(Watcher.prototype); Object.assign(w2, { s: r.w.s, state: r.w.state, env: r.w.env, fetchImpl: r.w.fetchImpl, payloadFor: r.w.payloadFor });
  await w2.dispatch(); await w2.dispatch();
  assert.equal(r.pushes.length, 1); assert.equal((r.data.get(K('outbox')) || []).length, 0); r.restore();
});
await test('partial provider failure: 500 is retried, 410 removes the device, no duplicates', async () => {
  const r = rig(); await users(r, [['m1', true], ['m2', true]]); await addSub(r, 'm1'); await addSub(r, 'm2');
  r.pushStatus.push(500, 410);
  await r.w.enqueue({ id: 'E1:live', kind: 'live', level: 'live', title: 'x', body: 'y', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); r.setNow(T0 + 4000); await r.w.dispatch(); r.setNow(T0 + 20000); await r.w.dispatch();
  assert.equal(r.pushes.length, 3); assert.equal(r.data.get('subs').length, 1); assert.deepEqual(r.data.get(K('journal'))[0].counts, { accepted: 1, gone: 1 }); r.restore();
});
await test('the same messages read twice produce one alert', async () => {
  const r = rig(); await r.data.set(K('cursors'), { main: '100' }); await r.data.set(K('schema'), { v: 41 }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = H26;
  await r.w.poll(); await r.w.dispatch(); await r.data.set(K('cursors'), { main: '100' }); await r.w.poll(); await r.w.dispatch();
  assert.equal(r.pushes.length, 1); r.restore();
});
await test('two separate releases in one morning both alert (no 150-minute blackout)', async () => {
  const st = newState(); const f = (t, a, c) => live(step(st, { id: String(t), t, a, c, fresh: true }));
  let n = f(T0, 'a', 'drop!') + f(T0 + 10000, 'b', 'got it') + f(T0 + 20000, 'c', '8444');
  n += f(T0 + 50 * 60000, 'd', 'new covers') + f(T0 + 50 * 60000 + 10000, 'e', 'got the bag') + f(T0 + 50 * 60000 + 20000, 'f', 'live');
  assert.equal(n, 2);
});
await test('an alert past its expiry is not sent', async () => {
  const r = rig(); await users(r, [['m1', true]]); await addSub(r, 'm1');
  await r.w.enqueue({ id: 'E1:live', kind: 'live', level: 'live', title: 'x', body: 'y', audience: 'members', expires: T0 - 1 });
  await r.w.dispatch(); assert.equal(r.pushes.length, 0); assert.equal(r.data.get(K('journal'))[0].counts.expired, 1); r.restore();
});
await test('removing Vault access stops alerts to that account immediately; legacy devices need to re-enable', async () => {
  const r = rig(); await users(r, [['m1', true], ['m2', true]]); await addSub(r, 'm1'); await addSub(r, 'm2');
  const legacy = await realSub(); const subs = r.data.get('subs'); subs.push({ id: 'legacy', ...legacy, owner: false }); await r.w.s.put('subs', subs);
  const u = r.data.get('users'); u.m2.vault = false; await r.w.s.put('users', u); await r.w.revokeDevices('m2');
  await r.w.enqueue({ id: 'E1:live', kind: 'live', level: 'live', title: 'x', body: 'y', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); assert.equal(r.pushes.length, 1); r.restore();
});
await test('subscriptions must point at a real push service', async () => {
  assert.equal(validEndpoint('https://fcm.googleapis.com/fcm/send/abc'), true); assert.equal(validEndpoint('https://web.push.apple.com/abc'), true);
  assert.equal(validEndpoint('http://fcm.googleapis.com/x'), false); assert.equal(validEndpoint('https://evil.example/collect'), false); assert.equal(validEndpoint('https://fcm.googleapis.com.evil.example/x'), false);
});
await test('owner test alert goes to owner devices only', async () => {
  const r = rig(); await users(r, [['m1', true]]); await addSub(r, 'm1'); await addSub(r, 'ratlab', true);
  await r.w.enqueue({ id: 'test:1', kind: 'test', level: 'test', title: 'x', body: 'y', audience: 'owner', expires: T0 + 60000 });
  await r.w.dispatch(); assert.equal(r.pushes.length, 1); r.restore();
});
await test('owner alerts repeat until acknowledged', async () => {
  const r = rig(); await addSub(r, 'ratlab', true);
  await r.w.enqueue({ id: 'E1:live', kind: 'live', level: 'live', title: 'x', body: 'y', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); const pend = r.data.get(K('pending')); assert.ok(pend && pend.event === 'E1:live');
  r.setNow(T0 + 11000); await r.w.repeatOwner(); assert.equal(r.pushes.length, 2);
  await r.w.s.delete(K('pending')); r.setNow(T0 + 22000); await r.w.repeatOwner(); assert.equal(r.pushes.length, 2); r.restore();
});
await test('bot mode is the default and sends a Bot authorization header', async () => {
  const w = Object.create(Watcher.prototype); w.env = { DISCORD_TOKEN: 'abc' }; let h;
  w.fetchImpl = async (u, init) => { h = init.headers.Authorization; return { ok: true }; };
  await w.discord('/channels/1'); assert.equal(h, 'Bot abc');
});
await test('"drop live" from an authorized source alerts alone (candidate C); from anyone else it needs corroboration', async () => {
  let st = newState(); assert.equal(step(st, { id: '1', t: T0, a: 'owner', c: 'drop live', trusted: true, fresh: true }).alerts.length, 1);
  st = newState(); assert.equal(step(st, { id: '1', t: T0, a: 'owner', c: 'drop live', trusted: true, fresh: true }, CANDIDATES.A).alerts.length, 0, 'A has no fast path');
  st = newState(); assert.equal(step(st, { id: '1', t: T0, a: 'rando', c: 'drop live', trusted: false, fresh: true }).alerts.length, 0);
  assert.equal(step(st, { id: '2', t: T0 + 20000, a: 'b', c: 'got the cover', fresh: true }).alerts.length, 1);
});
await test('drop window follows Pacific time across daylight saving', async () => {
  assert.equal(isDropWindow(Date.parse('2026-03-10T15:34:00Z')), true); assert.equal(isDropWindow(Date.parse('2026-03-03T16:34:00Z')), true);
  assert.equal(isDropWindow(Date.parse('2026-03-03T15:34:00Z')), false); assert.equal(isDropWindow(Date.parse('2026-03-07T16:34:00Z')), false);
});
await test('classifier keeps resale, lottery, past, negative, future and links out of the count', async () => {
  for (const c of ['not live yet', 'no drop today', 'still nothing']) assert.ok(!['confirm', 'purchase', 'hype'].includes(classify(c).cls), c);
  for (const [c, cls] of [['got it for 3500 on ebay', 'resale'], ['go enter the drawing @here', 'lottery'], ['it was live yesterday', 'past'], ['its not live yet, drop drop is fake', 'negative'],
    ['[link:reddit.com] Halloween Drop is Live', 'link'], ['is the drop live?', 'question'], ['8444', 'purchase'], ['DROP!!', 'confirm'], ['so slow', 'slow'],
    ['drop tomorrow at 8:30am', 'future'], ['new covers next week', 'future'], ['go', 'hype'], ['missed the bag but got the cover', 'purchase']])
    assert.equal(classify(c).cls, cls, c);
});
await test('push payloads carry no chat text or author names', async () => {
  const r = rig(); await r.data.set(K('cursors'), { main: '100' }); await r.data.set(K('schema'), { v: 41 }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = [H26[0], H26[1], msg(103, T0 - 5000, 'drop live SECRETWORD', 'z')];
  await r.w.poll(); await r.w.dispatch(); assert.ok(r.data.get(K('journal'))[0]);
  assert.ok(!JSON.stringify(r.data.get(K('alerts'))).includes('SECRETWORD') && !JSON.stringify(r.payloads).includes('SECRETWORD') && !('author' in r.data.get(K('alerts'))[0])); r.restore();
});
const http = r => (path, body, t, method = 'POST') => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })).then(x => x.json().then(j => ({ st: x.status, j })));
async function sessions(r) { await r.w.s.put('sess:' + await sha('tok-m1'), { u: 'm1', name: 'm1', owner: false, exp: T0 + 1e9 }); await r.w.s.put('sess:' + await sha('tok-owner'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 }); }
await test('HTTP: /subscribe binds the device to the account; /admin/vault off revokes it; bad endpoints refused', async () => {
  const r = rig(); await users(r, [['m1', true]]); await sessions(r); const call = http(r);
  assert.equal((await call('/subscribe', { sub: { endpoint: 'https://evil.example/x', keys: { p256dh: 'a', auth: 'b' } } }, 'tok-m1')).st, 400);
  const sub = await realSub(); assert.equal((await call('/subscribe', { sub }, 'tok-m1')).st, 200); assert.equal(r.data.get('subs')[0].user, 'm1');
  assert.equal((await call('/admin/vault', { name: 'm1', vault: false }, 'tok-owner')).st, 200); assert.equal(r.data.get('subs').length, 0); r.restore();
});
await test('HTTP: nobody sees the ntfy topic (retired Dec 9), even with it stored and enabled', async () => {
  for (const [env, ownerSees] of [[{ NTFY_TOPIC: 'private-topic' }, undefined], [{ NTFY_TOPIC: 'private-topic', NTFY_ENABLED: '1' }, undefined]]) {
    const r = rig({ env }); await users(r, [['m1', true]]); await sessions(r);
    await r.w.s.put(K('alerts'), [{ id: 'E:live', rule: 'live', level: 'live', title: 'x', author: 'Someone', text: 'raw chat', at: T0 }]);
    const m = (await http(r)('/feed', null, 'tok-m1', 'GET')).j, o = (await http(r)('/feed', null, 'tok-owner', 'GET')).j;
    assert.equal(m.ntfy, undefined); assert.equal(o.ntfy, ownerSees); assert.ok(!JSON.stringify(o).includes('private-topic')); assert.ok(!JSON.stringify(m).includes('raw chat') && !JSON.stringify(m).includes('Someone')); r.restore();
  }
});
await test('legacy owner devices (saved by v3, no id) are each delivered once', async () => {
  const r = rig(); const a = await realSub(), b = await realSub();
  await r.w.s.put('subs', [{ ...a, owner: true }, { ...b, owner: true }]);
  await r.w.enqueue({ id: 'E1:live', kind: 'live', level: 'live', title: 'x', body: 'y', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); assert.equal(r.pushes.length, 2); r.restore();
});

// ================= (3) new in v4.1 =================
await test('expiry is absolute from the observation time: an alert read late is never queued', async () => {
  const r = rig(); await r.data.set(K('cursors'), { main: '100' }); await r.data.set(K('schema'), { v: 41 }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = [msg(101, T0, 'slow', 'x'), msg(102, T0 + 5000, 'so slow', 'y'), msg(103, T0 + 10000, 'drop live', 'z')];
  r.setNow(T0 + 10000 + 170000); await r.w.poll(); await r.w.dispatch();
  assert.equal(r.pushes.length, 1, 'still valid at 170 s'); assert.equal(r.data.get(K('journal'))[0].expires, T0 + 10000 + 180000);
  const r2 = rig(); await r2.data.set(K('cursors'), { main: '100' }); await r2.data.set(K('schema'), { v: 41 }); await users(r2, [['m1', true]]); await addSub(r2, 'm1');
  r2.discord.main = [msg(101, T0, 'drop live', 'z'), msg(102, T0 + 5000, 'got it #8444', 'y')];
  r2.setNow(T0 + 5000 + 179500); await r2.w.poll(); r2.setNow(T0 + 5000 + 181000); await r2.w.dispatch();
  assert.equal(r2.pushes.length, 0, 'expired between queueing and sending: per-send freshness'); r.restore(); r2.restore();
});
await test('future-dated messages are rejected', async () => {
  const st = newState(); const o = step(st, { id: '1', t: T0 + 10 * 60000, a: 'a', c: 'drop live', fresh: true, trusted: true, now: T0 });
  assert.equal(o.alerts.length, 0); assert.match(o.decisions[0], /future/); assert.equal(st.maxT, 0);
});
await test('duplicate message ids are ignored by the engine', async () => {
  const st = newState(); step(st, { id: 'm1', t: T0, a: 'a', c: 'drop live', fresh: true }); const o = step(st, { id: 'm1', t: T0 + 1, a: 'b', c: 'got it', fresh: true });
  assert.equal(o.alerts.length, 0); assert.match(o.decisions[0], /already processed/);
});
await test('event-level deduplication: the same release in two channels gives one LIVE', async () => {
  const r = rig({ chans: [{ id: 'main', name: 'chat', mode: 'chat' }, { id: 'general', name: 'general', mode: 'chat' }] });
  await r.data.set(K('cursors'), { main: '100', general: '100' }); await r.data.set(K('schema'), { v: 41 }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = [msg(101, T0, 'drop live', 'a'), msg(103, T0 + 4000, 'got it 8444', 'b')]; r.discord.general = [msg(102, T0 + 2000, 'drop is live', 'c'), msg(104, T0 + 6000, 'got the cover', 'd')];
  r.setNow(T0 + 8000); await r.w.poll(); await r.w.dispatch(); assert.equal(r.pushes.length, 1); assert.equal(r.data.get(K('alerts')).filter(a => a.rule === 'live').length, 1); r.restore();
});
await test('candidate ids and event ids are separate; a suspicion that never confirms leaves no alert id', async () => {
  const st = newState(); feed(st, 0, 'go', 'a'); assert.match(st.ep.cid, /^C/); assert.equal(st.ep.event, null);
  const o = feed(st, 5, 'drop live', 'b'); feed(st, 6, 'got it 8444', 'c'); const r2 = feed(st, 7, 'got the bag', 'd');
  assert.match(st.ep.event, /^R/); assert.ok(st.ep.cid !== st.ep.event);
});
await test('candidate B: lag then the first hype gives one INCOMING (never LIVE); A and C give none', async () => {
  for (const [cfg, want] of [[CANDIDATES.A, 0], [CANDIDATES.B, 1], [CANDIDATES.C, 0]]) {
    const st = newState(); feed(st, 0, 'slow', 'x', {}, cfg); feed(st, 10, 'so slow', 'y', {}, cfg);
    const o = feed(st, 20, 'GO', 'z', {}, cfg); feed(st, 25, 'gooo', 'w', {}, cfg);
    assert.equal(o.alerts.filter(a => a.kind === 'incoming').length, want, cfg.name); assert.equal(st.ep.live, 0, cfg.name);
  }
});
await test('incoming alerts are only queued when INCOMING_ALERTS=1', async () => {
  for (const [env, want] of [[{ ENGINE_CANDIDATE: 'B' }, 1], [{ ENGINE_CANDIDATE: 'B', INCOMING_ALERTS: '1' }, 2]]) {
    const r = rig({ env }); await r.data.set(K('cursors'), { main: '100' }); await r.data.set(K('schema'), { v: 41 }); await users(r, [['m1', true]]); await addSub(r, 'm1');
    r.discord.main = [msg(101, T0, 'slow', 'x'), msg(102, T0 + 5000, 'so slow', 'y'), msg(103, T0 + 9000, 'GO', 'z')];
    r.setNow(T0 + 10000); await r.w.poll(); assert.equal(r.data.get(K('outbox')).length, want, JSON.stringify(env)); r.restore();
  }
});
await test('a LIVE supersedes its own unsent heads-up and the owner repeat moves to the LIVE', async () => {
  const r = rig(); await r.data.set(K('cursors'), { main: '100' }); await r.data.set(K('schema'), { v: 41 }); await addSub(r, 'ratlab', true);
  r.discord.main = [msg(101, T0, 'slow', 'x'), msg(102, T0 + 5000, 'so slow', 'y')]; r.setNow(T0 + 6000); await r.w.poll(); await r.w.dispatch();
  assert.match(r.data.get(K('pending')).event, /heads/);
  r.discord.main.push(msg(103, T0 + 20000, 'drop is live', 'z')); r.setNow(T0 + 21000); await r.w.poll(); await r.w.dispatch();
  assert.match(r.data.get(K('pending')).event, /live/); r.restore();
});
await test('owner repeats never arm for a superseded or killed event', async () => {
  const r = rig(); await addSub(r, 'ratlab', true);
  await r.w.enqueue({ id: 'C1:heads', kind: 'heads', level: 'heads', title: 'x', audience: 'members', episode: 'C1', expires: T0 + 120000, superseded: 'R1:live' });
  await r.w.dispatch(); assert.equal(r.data.get(K('pending')), undefined); assert.equal(r.pushes.length, 0);
  await r.w.s.put(K('kill'), { on: true }); await r.w.enqueue({ id: 'R2:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); assert.equal(r.pushes.length, 0, 'kill switch: nothing sent'); r.restore();
});
await test('kill switch: items wait, then expire unsent; turning it off sends what is still valid', async () => {
  const r = rig(); await users(r, [['m1', true]]); await addSub(r, 'm1'); await r.w.s.put(K('kill'), { on: true });
  await r.w.enqueue({ id: 'R1:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); assert.equal(r.pushes.length, 0); assert.equal(r.data.get(K('outbox')).length, 1);
  await r.w.s.put(K('kill'), { on: false }); r.setNow(T0 + 10000); await r.w.dispatch(); assert.equal(r.pushes.length, 1);
  const r2 = rig({ env: { DISPATCH_ENABLED: '0' } }); await users(r2, [['m1', true]]); await addSub(r2, 'm1');
  await r2.w.enqueue({ id: 'R1:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
  await r2.w.dispatch(); r2.setNow(T0 + 200000); await r2.w.dispatch(); assert.equal(r2.pushes.length, 0); assert.equal(r2.data.get(K('journal'))[0].counts.expired, 1); r.restore(); r2.restore();
});
await test('Retry-After is honoured, and a retry that would land after expiry becomes expired instead', async () => {
  const r = rig(); await users(r, [['m1', true]]); await addSub(r, 'm1'); r.pushStatus.push({ status: 429, retryAfter: 20 });
  await r.w.enqueue({ id: 'R1:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); r.setNow(T0 + 5000); await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'not retried after 3 s');
  r.setNow(T0 + 21000); await r.w.dispatch(); assert.equal(r.pushes.length, 2);
  const r2 = rig(); await users(r2, [['m1', true]]); await addSub(r2, 'm1'); r2.pushStatus.push({ status: 503, retryAfter: 600 });
  await r2.w.enqueue({ id: 'R1:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
  await r2.w.dispatch(); assert.equal(r2.data.get(K('journal'))[0].counts.expired, 1); r.restore(); r2.restore();
});
await test('bounded parallel sends: one hanging provider does not block the others; it ends uncertain after the deadline', async () => {
  const r = rig({ env: { SEND_DEADLINE_MS: '60' } }); await users(r, [['m1', true], ['m2', true], ['m3', true]]); await addSub(r, 'm1'); await addSub(r, 'm2'); await addSub(r, 'm3');
  r.pushStatus.push('hang', 201, 201);
  await r.w.enqueue({ id: 'R1:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
  const t = Date.now(); await r.w.dispatch();
  const del = Object.values(r.data.get(K('outbox'))[0].del).map(d => d.state).sort();
  assert.deepEqual(del, ['accepted', 'accepted', 'uncertain']);
  await r.w.dispatch(); assert.equal(r.pushes.length, 4, 'one resend to the uncertain device'); r.restore();
});
await test('permission is rechecked at claim time (revoked between queueing and sending)', async () => {
  const r = rig(); await users(r, [['m1', true]]); await addSub(r, 'm1'); r.pushStatus.push(500);
  await r.w.enqueue({ id: 'R1:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); const u = r.data.get('users'); u.m1.vault = false; await r.w.s.put('users', u);
  r.setNow(T0 + 4000); await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'no retry to a revoked account');
  assert.equal(r.data.get(K('journal'))[0].counts.refused, 1); r.restore();
});
await test('legacy subscriptions with an invalid endpoint are refused at dispatch', async () => {
  const r = rig(); await r.w.s.put('subs', [{ endpoint: 'https://evil.example/x', keys: { p256dh: 'a', auth: 'b' }, owner: true }]);
  await r.w.enqueue({ id: 'R1:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); assert.equal(r.pushes.length, 0); assert.equal(r.data.get(K('journal'))[0].counts.refused, 1); r.restore();
});
await test('ntfy is off by default even when a topic is configured', async () => {
  const r = rig({ env: { NTFY_TOPIC: 'old-shared-topic' } }); await users(r, [['m1', true]]); await addSub(r, 'm1');
  await r.w.enqueue({ id: 'R1:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
  await r.w.dispatch(); assert.ok(!r.egress.some(e => e.host === 'ntfy.sh')); r.restore();
});
await test('a personal token is refused unless explicitly allowed', async () => {
  const r = rig({ env: { DISCORD_AUTH_MODE: 'user' } }); await r.data.set(K('schema'), { v: 41 });
  await r.w.poll(); assert.match(r.data.get(K('status')).error, /Personal Discord token refused/); assert.equal(r.calls.length, 0); r.restore();
  const r2 = rig({ env: { DISCORD_AUTH_MODE: 'user', ALLOW_PERSONAL_TOKEN: '1' } }); await r2.data.set(K('cursors'), { main: '1' }); await r2.data.set(K('schema'), { v: 41 }); r2.discord.main = [];
  await r2.w.poll(); assert.equal(r2.data.get(K('status')).state, 'ok'); r2.restore();
});
await test('history collection is off unless HISTORY_ENABLED=1', async () => {
  const r = rig(); await sessions(r); const res = await http(r)('/history/start', {}, 'tok-owner'); assert.equal(res.st, 403); assert.equal(r.data.get('hist'), undefined); r.restore();
});

// ----- concurrency -----
await test('concurrency: overlapping poll, enqueue, dispatch, subscribe and revoke never duplicate or leak', async () => {
  const r = rig(); await r.data.set(K('cursors'), { main: '100' }); await r.data.set(K('schema'), { v: 41 }); await users(r, [['m1', true], ['m2', true]]); await sessions(r);
  await addSub(r, 'm1'); await addSub(r, 'm2'); r.discord.main = H26;
  const sub = await realSub();
  await Promise.all([r.w.poll(), r.w.dispatch(), r.w.enqueue({ id: 'test:1', kind: 'test', level: 'test', title: 't', audience: 'owner', expires: T0 + 60000 }),
    http(r)('/subscribe', { sub }, 'tok-m1'), r.w.dispatch(), r.w.revokeDevices('m2'), r.w.dispatch()]);
  await r.w.dispatch(); await r.w.dispatch();
  const toM2 = r.pushes.filter(p => !r.data.get('subs').some(s => s.endpoint === p.url));
  const perUrl = {}; for (const p of r.pushes) perUrl[p.url] = (perUrl[p.url] || 0) + 1;
  assert.ok(Object.values(perUrl).every(n => n === 1), 'no device got the same event twice');
  assert.ok(r.data.get('subs').every(s => s.user !== 'm2'));
  r.restore();
});
await test('concurrency: two polls racing on the same messages queue one alert', async () => {
  const r = rig(); await r.data.set(K('cursors'), { main: '100' }); await r.data.set(K('schema'), { v: 41 }); await users(r, [['m1', true]]); await addSub(r, 'm1'); r.discord.main = H26;
  await Promise.all([r.w.poll(), r.w.poll()]); await Promise.all([r.w.dispatch(), r.w.dispatch()]);
  assert.equal(r.pushes.length, 1); r.restore();
});

// ----- migration -----
await test('migration from v3: cursors carry over (no reset, no replay); v3 cursor keys stay in step for rollback', async () => {
  const r = rig({ chans: [{ id: 'main', name: 'chat', mode: 'chat' }, { id: 'general', name: 'general', mode: 'chat' }] });
  await r.data.set('last', '500'); await r.data.set('last:general', '700'); await users(r, [['m1', true]]); await addSub(r, 'm1');
  r.discord.main = [msg(450, T0 - 60000, 'drop live', 'old'), msg(501, T0 - 2000, 'chatter', 'a')]; r.discord.general = [msg(701, T0 - 1000, 'hi', 'b')];
  await r.w.poll();
  assert.deepEqual(r.data.get(K('schema')).from, 'v3'); assert.equal(r.data.get(K('cursors')).main, '501'); assert.equal(r.data.get(K('cursors')).general, '701');
  assert.equal(r.data.get('last'), '501', 'v3 cursor mirrored'); assert.equal(r.data.get('last:general'), '701');
  assert.equal((r.data.get(K('outbox')) || []).length, 0, 'message 450 (before the v3 cursor) was not replayed'); r.restore();
});
await test('migration: v4.1 never writes v3-format status/alerts/pending keys (rollback-safe)', async () => {
  const r = rig(); await r.data.set('last', '100'); await r.data.set('status', { state: 'ok', v3: true }); await addSub(r, 'ratlab', true); r.discord.main = H26;
  await r.w.poll(); await r.w.dispatch(); r.setNow(T0 + 11000); await r.w.repeatOwner();
  assert.deepEqual(r.data.get('status'), { state: 'ok', v3: true }); assert.equal(r.data.get('alerts'), undefined); assert.equal(r.data.get('pending'), undefined); assert.equal(r.data.get('outbox'), undefined);
  r.restore();
});
await test('preflight snapshot has no sessions, password hashes or VAPID private key', async () => {
  const r = rig(); await sessions(r); await r.w.s.put('users', { m1: { name: 'm1', status: 'approved', salt: 'SALT', hash: 'HASH' } }); await r.w.vapid();
  const snap = (await http(r)('/admin/snapshot', null, 'tok-owner', 'GET')).j; const t = JSON.stringify(snap);
  assert.ok(!t.includes('sess:') && !t.includes('HASH') && !t.includes('SALT') && !t.includes('"d"')); assert.ok(snap.data.vapid.pub); r.restore();
});
await test('re-enable flow: /feed asks for re-enable when the account has no bound device; an account switch rebinds the endpoint', async () => {
  const r = rig(); await users(r, [['m1', true], ['m2', true]]); await sessions(r); await r.w.s.put('sess:' + await sha('tok-m2'), { u: 'm2', name: 'm2', owner: false, exp: T0 + 1e9 });
  const legacy = await realSub(); await r.w.s.put('subs', [{ ...legacy, owner: false }]);
  assert.equal((await http(r)('/feed', null, 'tok-m1', 'GET')).j.migration.reenable, true);
  const a = await http(r)('/subscribe', { sub: legacy }, 'tok-m1'); assert.equal(a.j.rebound, true); assert.equal((await http(r)('/feed', null, 'tok-m1', 'GET')).j.migration.reenable, false);
  const b = await http(r)('/subscribe', { sub: legacy }, 'tok-m2'); assert.equal(b.j.rebound, true);
  assert.equal(r.data.get('subs').length, 1); assert.equal(r.data.get('subs')[0].user, 'm2'); assert.equal((await http(r)('/feed', null, 'tok-m1', 'GET')).j.migration.reenable, true); r.restore();
});
await test('revoked then re-approved: devices stay removed until the member re-enables', async () => {
  const r = rig(); await users(r, [['m1', true]]); await sessions(r); await addSub(r, 'm1');
  await http(r)('/admin/vault', { name: 'm1', vault: false }, 'tok-owner'); await http(r)('/admin/vault', { name: 'm1', vault: true }, 'tok-owner');
  assert.equal(r.data.get('subs').length, 0); assert.equal((await http(r)('/feed', null, 'tok-m1', 'GET')).j.migration.reenable, true); r.restore();
});

// ----- health -----
await test('health: never green on stale data; stalled alarm detected by the cron check', async () => {
  const r = rig(); await sessions(r); await r.data.set(K('schema'), { v: 41 }); await r.data.set(K('cursors'), { main: '1' }); r.discord.main = [];
  await r.w.poll(); let h = (await http(r)('/admin/health', null, 'tok-owner', 'GET')).j; assert.equal(h.verdict, 'green', JSON.stringify(h.reasons));
  r.setNow(T0 + 4 * 60000); h = (await http(r)('/admin/health', null, 'tok-owner', 'GET')).j; assert.equal(h.verdict, 'amber');
  r.setNow(T0 + 6 * 60000); h = (await http(r)('/admin/health', null, 'tok-owner', 'GET')).j; assert.equal(h.verdict, 'red');
  await r.w.touch({ alarmAt: T0 }); await r.w.stallCheck(); assert.equal(r.data.get(K('live')).stalls, 1);
  r.restore();
});
await test('health: removed channels are reconciled out of the report', async () => {
  const r = rig({ chans: [{ id: 'main', name: 'chat', mode: 'chat' }, { id: 'general', name: 'general', mode: 'chat' }] }); await r.data.set(K('schema'), { v: 41 });
  await r.data.set(K('cursors'), { main: '1', general: '1' }); r.discord.main = []; r.discord.general = []; await r.w.poll();
  r.w.channels = async () => [{ id: 'main', name: 'chat', mode: 'chat', guild: 'g' }]; await r.w.poll();
  assert.deepEqual(Object.keys(r.data.get(K('health'))), ['main']); assert.equal(r.data.get(K('live')).removedChannels[0].id, 'general'); r.restore();
});

// ----- shadow isolation -----
async function shadowRig(extra = {}) {
  const r = rig({ env: { SHADOW: '1', SHADOW_READ_TOKEN: 'shadow-read', ...extra }, discordViaEgress: true }); await r.data.set('shadow:cursors', { main: '100' });
  await users(r, [['m1', true]]); await addSub(r, 'm1'); await addSub(r, 'ratlab', true); return r;
}
await test('shadow: runs v3, v4 and v4.1 A/B/C on one stream and contacts no push provider', async () => {
  const r = await shadowRig({ NTFY_TOPIC: 'x', NTFY_ENABLED: '1' });
  r.discord.main = [msg(101, T0 - 20000, 'slow', 'x'), msg(102, T0 - 15000, 'so slow', 'y'), msg(103, T0 - 9000, 'GO', 'q'), msg(104, T0 - 5000, 'drop live', 'z'), msg(105, T0 - 3000, 'got it 8444', 'w')];
  await r.w.alarm(); await r.w.alarm();
  const log = [...r.data.keys()].filter(k => k.startsWith('shadow:log:')).flatMap(k => r.data.get(k));   /* v4.2: chunked archive */ const engines = new Set(log.map(e => e.engine));
  for (const e of ['v3', 'v4', 'A', 'B', 'C']) assert.ok(engines.has(e), 'engine ran: ' + e);
  assert.ok(r.egress.length > 0 && r.egress.every(e => e.host === 'discord.com'), 'only discord.com: ' + [...new Set(r.egress.map(e => e.host))]);
  assert.equal(r.pushes.length, 0); assert.ok(![...r.data.keys()].some(k => k.startsWith('v41:outbox') || k === 'vapid')); r.restore();
});
await test('shadow: every send path is blocked even if called directly (dispatch, repeats, ntfy, enqueue, vapid, owner test, importer)', async () => {
  const r = await shadowRig({ NTFY_TOPIC: 'x', NTFY_ENABLED: '1' });
  await r.data.set('v41:outbox', [{ id: 'old:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000, del: {} }]);   // an old queued event
  await r.data.set('v41:pending', { id: 'a', event: 'old:live', expires: T0 + 180000, next: 0, n: 1, payload: {} });
  assert.equal(await r.w.dispatch(), null); assert.equal(await r.w.repeatOwner(), null);
  await assert.rejects(r.w.enqueue({ id: 'x' })); await assert.rejects(r.w.vapid());
  assert.throws(() => r.w.egress('https://fcm.googleapis.com/fcm/send/x', {})); assert.throws(() => r.w.egress('https://ntfy.sh/', {}));
  await sessions(r);
  for (const p of ['/test', '/admin/notify', '/subscribe', '/history/start', '/check', '/vapid', '/ack', '/feed']) assert.equal((await http(r)(p, {}, 'tok-owner')).st, 404, p);
  assert.ok(!r.egress.some(e => PUSH_HOST(e.host))); assert.equal(r.pushes.length, 0); r.restore();
});
await test('shadow: a personal token is never used, even with ALLOW_PERSONAL_TOKEN=1', async () => {
  const r = await shadowRig({ DISCORD_AUTH_MODE: 'user', ALLOW_PERSONAL_TOKEN: '1' }); r.discord.main = [];
  await r.w.alarm(); assert.equal(r.egress.length, 0); assert.match(r.data.get('shadow:status').error, /refused/); r.restore();
});
await test('shadow: report needs its own read token and carries no message text', async () => {
  const r = await shadowRig(); r.discord.main = [msg(101, T0 - 20000, 'drop live SECRET', 'x'), msg(102, T0 - 15000, 'got it 8444', 'y')]; await r.w.alarm(); await r.w.alarm();
  assert.equal((await http(r)('/shadow/report', null, 'wrong', 'GET')).st, 404);
  const rep = await http(r)('/shadow/report', null, 'shadow-read', 'GET'); assert.equal(rep.st, 200); assert.ok(!JSON.stringify(rep.j).includes('SECRET')); assert.ok(rep.j.counts.C); r.restore();
});

// ----- phone -----
await test('phone: duplicate pushes for one event display once; owner repeats still show', async () => {
  const phone = fakePhone();
  await phone.push({ title: 'x', eid: 'R1:live', tag: 'R1:live' }); await phone.push({ title: 'x', eid: 'R1:live', tag: 'R1:live' });
  await phone.push({ title: 'x', eid: 'R1:live', owner: true, rep: 2, tag: 'owner:R1:live' }); await phone.push({ title: 'y', eid: 'R2:live' });
  assert.equal(phone.shown.length, 3);
});

done();
