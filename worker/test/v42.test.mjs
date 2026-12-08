// Drop Watch v4.2 offline tests (GPT round 3). No network. Run: node worker/test/v42.test.mjs
// The earlier suites stay unchanged and must also pass: gpt-round2.test.mjs (GPT, 7/8 by design), gpt-round3.test.mjs (GPT),
// v41.test.mjs (66). Durable Object behaviour in the real workerd runtime: workerd.integration.mjs.
import assert from 'node:assert/strict';
import { Watcher, pollSchedule } from '../src/index.js';
import { step, newState, CANDIDATES } from '../src/engine.js';
import { classify } from '../src/classify.js';
import { T0, K, sha, realSub, msg, test, done, rig, addSub, users, fakePhone, PUSH_HOST } from './rig.mjs';

const f = (s, t, c, a, extra = {}, cfg = CANDIDATES.A) => step(s, { id: `${t}:${a}`, t: T0 + t * 1000, a, c, fresh: true, now: T0 + t * 1000, mode: 'chat', ...extra }, cfg);
const live = r => r.alerts.filter(a => a.kind === 'live').length;
const H26 = [msg(101, T0 - 20000, 'slow', 'x'), msg(102, T0 - 15000, 'so slow', 'y'), msg(103, T0 - 5000, 'drop live', 'z')];
const tick = ms => new Promise(r => setTimeout(r, ms));
const gateSend = r => { let started, release; const ready = new Promise(x => started = x), gate = new Promise(x => release = x); const orig = r.w.sendOne.bind(r.w); r.w.sendOne = async (...a) => { started(); await gate; return orig(...a); }; return { ready, release, restore: () => { r.w.sendOne = orig; } }; };
const ready = async r => { await r.data.set(K('schema'), { v: 42 }); };

// ================= R3-1 / R3-2: classification =================
await test('R3-1 past purchases are never current evidence (mixed-clause fixtures)', async () => {
  for (const c of ['I bought it yesterday', 'I ordered yesterday', 'got the bag last drop', 'already got it last week', 'ordered one back in March', 'got it, that was yesterday'])
    assert.notEqual(classify(c).f.purchase, 'success', c);
  for (const c of ['got it just now, missed it yesterday', 'got it', '8444', 'order 2546']) assert.equal(classify(c).f.purchase, 'success', c);
  const s = newState(); f(s, 0, 'I bought it yesterday', 'a'); assert.equal(live(f(s, 3, 'got the bag last drop', 'b')), 0);
});
await test('R3-2 a retraction or correction anywhere withdraws the confirmation, even from an authorized source', async () => {
  for (const c of ["It's live! Just kidding", 'drop is live... nvm', 'DROP!! jk', 'drop is live, wrong tab', 'its live lol not real', 'drop is live. scratch that', 'Drop is live — correction, not yet', 'live now (my bad, that was the other store)'])
    for (const cfg of Object.values(CANDIDATES)) assert.equal(live(f(newState(), 0, c, 'mod', { trusted: true }, cfg)), 0, `${cfg.name}: ${c}`);
  assert.equal(live(f(newState(), 0, "It's live!", 'mod', { trusted: true }, CANDIDATES.C)), 1, 'unretracted authorized confirmation still works under C');
});
await test('R3-2 quoted text is someone else\'s words: no evidence, and no trust is borrowed', async () => {
  for (const c of ['he said "drop is live" lol', '> drop is live\nwho said that', '“drop is live” is what they posted last year', '"got it"'])
    assert.ok(!['confirm', 'purchase'].includes(classify(c).cls), c);
  assert.equal(live(f(newState(), 0, 'someone posted "drop is live" in the other group', 'mod', { trusted: true }, CANDIDATES.C)), 0);
});
await test('synthetic negatives for the dev-tuned rules (lag + short call, lag + "done")', async () => {
  // outage elsewhere is not store lag
  for (const c of ['discord is so slow', 'my wifi is slow', 'app is lagging', 'ebay is slow af']) assert.notEqual(classify(c).cls, 'slow', c);
  let s = newState(); f(s, 0, 'discord is so slow', 'x'); f(s, 5, 'discord slow for anyone else?', 'y'); assert.equal(live(f(s, 10, 'DROP!!', 'z')), 0, 'Discord outage + DROP');
  // lag only from the same people who say "done": no independent corroboration
  s = newState(); f(s, 0, 'slow', 'a'); f(s, 5, 'slow', 'b'); f(s, 10, 'done', 'a'); assert.equal(live(f(s, 12, 'done', 'b')), 0, 'self-corroboration');
  // lag older than the 5-minute lookback
  s = newState(); f(s, 0, 'slow', 'x'); f(s, 5, 'so slow', 'y'); f(s, 400, 'done', 'a'); assert.equal(live(f(s, 405, 'done', 'b')), 0, 'stale lag');
  // the word "drop" used another way
  for (const c of ['price drop on the bag', 'drop it', 'drop me a line', 'dropped my phone']) assert.notEqual(classify(c).cls, 'confirm', c);
  // a single "done" after lag is not enough
  s = newState(); f(s, 0, 'slow', 'x'); f(s, 5, 'so slow', 'y'); assert.equal(live(f(s, 10, 'done', 'a')), 0, 'one done');
});
await test('worker default candidate is A; C only when named; channel trust only for announcement channels', async () => {
  for (const [env, want] of [[{}, 0], [{ ENGINE_CANDIDATE: 'C', AUTHORIZED_SOURCES: 'author:boss' }, 1]]) {
    const r = rig({ env }); await ready(r); await r.data.set(K('cursors'), { main: '100' }); r.discord.main = [msg(101, T0 - 1000, 'drop is live', 'boss')];
    await r.w.poll(); assert.equal((r.data.get(K('outbox')) || []).length, want, JSON.stringify(env)); r.restore();
  }
  const r = rig({ env: { ENGINE_CANDIDATE: 'C', AUTHORIZED_SOURCES: 'channel:main' } }); await ready(r); await r.data.set(K('cursors'), { main: '100' });
  r.discord.main = [msg(101, T0 - 1000, 'drop is live', 'anyone')]; await r.w.poll();
  assert.equal((r.data.get(K('outbox')) || []).length, 0, 'a writable chat channel is never trusted wholesale');
  assert.ok((await r.w.healthReport()).warnings.some(w => /not an announcement channel/.test(w))); r.restore();
});

// ================= R3-3 / R3-4: phone =================
await test('R3-3 concurrent duplicates display once (with real async storage gaps), 3-way', async () => {
  const p = fakePhone({ ioDelayMs: 2 }); await Promise.all([p.push({ eid: 'e', title: 'L' }), p.push({ eid: 'e', title: 'L' }), p.push({ eid: 'e', title: 'L' })]);
  assert.equal(p.shown.length, 1);
});
await test('R3-3 showNotification rejects: nothing is marked shown, so the resend displays', async () => {
  const p = fakePhone({ failShow: 1 }); await p.push({ eid: 'e', title: 'L' }); assert.equal(p.shown.length, 0);
  await p.push({ eid: 'e', title: 'L' }); assert.equal(p.shown.length, 1); await p.push({ eid: 'e', title: 'L' }); assert.equal(p.shown.length, 1);
});
await test('R3-3 worker restart: a new worker instance on the same phone still suppresses a shown event', async () => {
  const stores = new Map(); const a = fakePhone({ stores }); await a.push({ eid: 'e', title: 'L' });
  const b = fakePhone({ stores }); await b.push({ eid: 'e', title: 'L' }); assert.equal(a.shown.length + b.shown.length, 1);
});
await test('R3-3 recovery: a claim left by a worker that died mid-display expires, so the resend shows', async () => {
  const stores = new Map([['rlg-alerts-seen-v2', new Map([['/seen/e', { text: async () => JSON.stringify({ state: 'claimed', at: Date.now() - 60000 }) }]])]]);
  const p = fakePhone({ stores }); await p.push({ eid: 'e', title: 'L' }); assert.equal(p.shown.length, 1);
  const fresh = new Map([['rlg-alerts-seen-v2', new Map([['/seen/e', { text: async () => JSON.stringify({ state: 'claimed', at: Date.now() }) }]])]]);
  const q = fakePhone({ stores: fresh }); await q.push({ eid: 'e', title: 'L' }); assert.equal(q.shown.length, 0, 'a live claim (being shown right now) suppresses');
});
await test('R3-3 storage failure or eviction fails open (shows; documented duplicate risk)', async () => {
  const p = fakePhone({ storageFails: true }); await p.push({ eid: 'e', title: 'L' }); await p.push({ eid: 'e', title: 'L' }); assert.equal(p.shown.length, 2);
  const q = fakePhone(); await q.push({ eid: 'e', title: 'L' }); q.evict(); await q.push({ eid: 'e', title: 'L' }); assert.equal(q.shown.length, 2);
});
await test('R3-3 owner repeats are not de-duplicated; first alerts and repeats of other events are independent', async () => {
  const p = fakePhone(); const exp = Date.now() + 60000;
  await p.push({ eid: 'R1', title: 'L', owner: true, rep: 1, exp }); await p.push({ eid: 'R1', title: 'L', owner: true, rep: 2, exp }); await p.push({ eid: 'R1', title: 'L', owner: true, rep: 3, exp });
  await p.push({ eid: 'R2', title: 'L', exp }); assert.equal(p.shown.length, 4);
});
await test('R3-4 expiry is checked right before display, for repeats too; the boundary itself is expired', async () => {
  const p = fakePhone(); await p.push({ eid: 'a', exp: Date.now() - 1 }); await p.push({ eid: 'b', owner: true, rep: 4, exp: Date.now() - 1 }); await p.push({ eid: 'c', exp: Date.now() });
  assert.equal(p.shown.length, 0);
  await p.push({ eid: 'd', exp: Date.now() + 30000 }); assert.equal(p.shown.length, 1);
});
await test('R3-4 clock skew: the server-measured offset corrects a phone clock that is fast or slow', async () => {
  const fast = fakePhone(); fast.setOffset(-120000);              // phone 2 min fast: would wrongly see a 60 s-valid alert as expired
  await fast.push({ eid: 'a', exp: Date.now() + 60000 - 120000 + 1000 }); assert.equal(fast.shown.length, 1);
  const slow = fakePhone(); slow.setOffset(+120000);              // phone 2 min slow: would wrongly show an expired alert
  await slow.push({ eid: 'b', exp: Date.now() + 60000 }); assert.equal(slow.shown.length, 0);
});
await test('R3-4 repeat payloads carry the event id, ordinal and the original expiry (never extended)', async () => {
  const r = rig(); try {
    await addSub(r, 'ratlab', true); await r.w.enqueue({ id: 'R1:live', kind: 'live', level: 'live', title: 'L', audience: 'members', expires: T0 + 180000 }); await r.w.dispatch();
    const seen = []; const orig = r.w.repeatPayload.bind(r.w); r.w.repeatPayload = p => { const x = orig(p); seen.push(x); return x; };
    r.setNow(T0 + 11000); await r.w.repeatOwner(); r.setNow(T0 + 22000); await r.w.repeatOwner();
    assert.deepEqual(seen.map(x => [x.eid, x.rep, x.exp]), [['R1:live', 2, T0 + 180000], ['R1:live', 3, T0 + 180000]]);
    r.setNow(T0 + 180000); assert.equal(await r.w.repeatOwner(), null, 'no repeat at the expiry instant');
  } finally { r.restore(); }
});

// ================= R3-5: expiry boundary and TTL =================
await test('R3-5 TTL is floored, and a send with under one second left is not made', async () => {
  const r = rig(); try {
    await users(r, [['m1', true]]); await addSub(r, 'm1'); const ttls = [];
    const fi = r.w.fetchImpl; r.w.fetchImpl = (u, i) => { if (i && i.headers && i.headers.TTL) ttls.push(i.headers.TTL); return fi(u, i); };
    await r.w.enqueue({ id: 'a', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 1900 }); await r.w.dispatch();
    await r.w.enqueue({ id: 'b', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 900 }); await r.w.dispatch();
    assert.deepEqual(ttls, ['1']); assert.equal(r.data.get(K('journal'))[0].counts.expired, 1);
  } finally { r.restore(); }
});

// ================= R3-6: transactional storage under overlap =================
await test('R3-6 a poll that queues a new alert while a send is in flight is preserved and sent', async () => {
  const r = rig(); try {
    await ready(r); await r.data.set(K('cursors'), { main: '100' }); await users(r, [['m1', true]]); await addSub(r, 'm1');
    await r.w.enqueue({ id: 'first', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
    const g = gateSend(r); const d = r.w.dispatch(); await g.ready;
    r.discord.main = H26; await r.w.poll();                      // ingestion commits during the in-flight send
    g.release(); await d; g.restore(); await r.w.dispatch();
    const ids = r.data.get(K('journal')).map(j => j.id); assert.ok(ids.includes('first') && ids.some(x => /:live$/.test(x) && x !== 'first'), ids.join());
  } finally { r.restore(); }
});
await test('R3-6 concurrent polls over the same messages commit once (fencing)', async () => {
  const r = rig(); try {
    await ready(r); await r.data.set(K('cursors'), { main: '100' }); r.discord.main = H26;
    const w2 = Object.create(Watcher.prototype); Object.assign(w2, { s: r.w.s, state: r.w.state, env: r.w.env, discord: r.w.discord, channels: r.w.channels, fetchImpl: r.w.fetchImpl });
    await Promise.all([r.w.poll(), w2.poll()]);
    assert.equal(r.data.get(K('outbox')).filter(o => !o.superseded).length, 1); assert.equal(r.data.get(K('ingestSeq')), 1, 'exactly one commit');
  } finally { r.restore(); }
});
await test('R3-6 revocation, kill and device removal while a send is in flight: later sends honour them', async () => {
  for (const change of ['revoke', 'kill', 'remove']) {
    const r = rig(); try {
      await users(r, [['m1', true], ['m2', true]]); const a = await addSub(r, 'm1'); await addSub(r, 'm2');
      await r.w.enqueue({ id: 'x', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
      r.pushStatus.push(500, 500);                                // both fail first, so both would retry
      const g = gateSend(r); const d = r.w.dispatch(); await g.ready;
      if (change === 'revoke') await r.w.tx(async t => { const u = await t.get('users'); u.m2.vault = false; await t.put('users', u); });
      if (change === 'kill') await r.w.tx(t => t.put(K('kill'), { on: true }));
      if (change === 'remove') await r.w.tx(async t => t.put('subs', (await t.get('subs')).filter(s => s.endpoint === a.endpoint)));
      g.release(); await d; g.restore();
      r.setNow(T0 + 4000); await r.w.dispatch(); r.setNow(T0 + 200000); await r.w.dispatch();
      const sentAfter = r.pushes.length - 2;
      if (change === 'kill') assert.equal(sentAfter, 0, 'kill: no retries');
      else assert.equal(sentAfter, 1, change + ': only the remaining device is retried');
      const j = r.data.get(K('journal'))[0]; assert.ok(j, change + ': item reached a terminal state');
      if (change === 'remove') assert.equal(j.counts.removed, 1); if (change === 'revoke') assert.equal(j.counts.refused, 1);
    } finally { r.restore(); }
  }
});
await test('R3-6 claims are made at send time: a device revoked while earlier sends are in flight is never sent', async () => {
  const r = rig(); try {
    const names = Array.from({ length: 8 }, (_, i) => 'm' + i); await users(r, names.map(n => [n, true])); for (const n of names) await addSub(r, n);
    await r.w.enqueue({ id: 'x', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
    const g = gateSend(r); const d = r.w.dispatch(); await g.ready; await tick(5);
    const claimed = Object.values(r.data.get(K('outbox'))[0].del).filter(x => x.state === 'sending').length;
    await r.w.tx(async t => { const u = await t.get('users'); u.m7.vault = false; await t.put('users', u); });
    g.release(); await d; g.restore();
    assert.ok(claimed <= 6, 'only the pool\'s in-flight sends are claimed: ' + claimed);
    assert.equal(r.pushes.length, 7); const j = r.data.get(K('journal'))[0]; assert.deepEqual(j.counts, { accepted: 7 }, 'the revoked device never got a claim or a send');
  } finally { r.restore(); }
});
await test('R3-6 an ack during a send is never undone (no re-arm), and a resend does not re-arm either', async () => {
  const r = rig({ env: { SEND_DEADLINE_MS: '30' } }); try {
    await addSub(r, 'ratlab', true); await r.w.enqueue({ id: 'R1:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
    r.pushStatus.push('hang'); await r.w.dispatch();              // times out -> uncertain; repeat armed at claim
    const pend = r.data.get(K('pending')); assert.ok(pend);
    const ack = await r.w.fetch(new Request('https://api/ack', { method: 'POST', body: JSON.stringify({ id: pend.id }) })).then(x => x.json()); assert.equal(ack.ok, true);
    await r.w.dispatch();                                         // the one resend to the uncertain owner device
    assert.equal(r.data.get(K('pending')), undefined, 'not re-armed after ack'); assert.ok(r.data.get(K('acks')).includes('R1:live'));
  } finally { r.restore(); }
});
await test('R3-6 restart mid-send: the stale claim becomes uncertain and gets exactly one resend; a late result from the old attempt is ignored', async () => {
  const r = rig(); try {
    await users(r, [['m1', true]]); await addSub(r, 'm1'); await r.w.enqueue({ id: 'x', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 });
    const g = gateSend(r); const d = r.w.dispatch(); await g.ready;  // attempt 1 is "lost" (instance died), but its promise is still pending
    r.setNow(T0 + 20000);                                          // lease expired
    const w2 = Object.create(Watcher.prototype); Object.assign(w2, { s: r.w.s, state: r.w.state, env: r.w.env, fetchImpl: r.w.fetchImpl, payloadFor: r.w.payloadFor });
    await w2.dispatch();                                           // resend by a new instance
    g.release(); await d; g.restore();                             // the old attempt finishes late: fenced out
    const j = r.data.get(K('journal'))[0]; assert.equal(j.resent, 1); assert.equal(j.counts.accepted, 1); assert.equal(r.pushes.length, 2);
  } finally { r.restore(); }
});

// ================= R3-7: bounded network =================
await test('R3-7 a hung Discord cannot stall a poll beyond its deadline; health shows it', async () => {
  const r = rig({ env: { DISCORD_DEADLINE_MS: '40' }, discordViaEgress: true }); try {
    await ready(r); await r.data.set(K('cursors'), { main: '100' }); await r.data.set(K('chan'), { id: 'main', name: 'chat', guild: 'g' }); r.discord.hang = true;
    r.w.channels = async () => [{ id: 'main', name: 'chat', mode: 'chat', guild: 'g' }];
    const t = Date.now(); const ok = await Promise.race([r.w.poll().then(() => true), tick(400).then(() => false)]);
    assert.equal(ok, true); assert.match(r.data.get(K('health')).main.error, /did not answer in time/);
  } finally { r.restore(); }
});
await test('R3-7 a hung owner device does not delay ingestion of a new event in the same alarm', async () => {
  const r = rig({ env: { SEND_DEADLINE_MS: '40' } }); try {
    await ready(r); await r.data.set(K('cursors'), { main: '100' }); await addSub(r, 'ratlab', true);
    await r.w.enqueue({ id: 'old:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 }); await r.w.dispatch();
    r.hangPushes(true); r.setNow(T0 + 11000); r.discord.main = [msg(201, T0 + 9000, 'slow', 'x'), msg(202, T0 + 9500, 'so slow', 'y'), msg(203, T0 + 10000, 'drop is live', 'z')];
    const finished = await Promise.race([r.w.alarm().then(() => true), tick(600).then(() => false)]);
    assert.equal(finished, true, 'alarm bounded'); assert.ok(r.data.get(K('outbox')).some(o => /^R.*:live$/.test(o.id)), 'new event ingested and queued');
  } finally { r.restore(); }
});

// ================= shadow =================
await test('shadow: shared polling schedule — the shadow goes hot on release evidence like production', async () => {
  const r = rig({ env: { SHADOW: '1', SHADOW_READ_TOKEN: 't' }, discordViaEgress: true }); try {
    await r.data.set('shadow:cursors', { main: '100' }); r.discord.main = H26; await r.w.alarm();
    assert.ok(r.data.get('shadow:heat') >= T0 - 20000); const wait = await r.w.pollWait(); assert.ok(wait >= 8000 && wait <= 12000, String(wait));
    assert.equal(pollSchedule(T0, null, 0), 20000);
  } finally { r.restore(); }
});
await test('shadow: archive is chunked with sequence numbers, pages by ?after=, records coverage and gaps', async () => {
  const r = rig({ env: { SHADOW: '1', SHADOW_READ_TOKEN: 't', SHADOW_CHUNK: '2' }, discordViaEgress: true, chans: [{ id: 'main', name: 'chat', mode: 'chat' }, { id: 'gen', name: 'general', mode: 'chat' }] }); try {
    await r.data.set('shadow:cursors', { main: '1000', gen: '1' });
    r.discord.main = Array.from({ length: 120 }, (_, i) => msg(1001 + i, T0 - 170000 + i * 1000, i % 2 ? 'slow' : 'drop is live', 'p' + i)); r.discord.gen = 403;
    await r.w.shadowPoll(); await r.w.shadowPoll();
    const get = q => r.w.fetch(new Request('https://x/shadow/report' + q, { headers: { Authorization: 'Bearer t' } })).then(x => x.json());
    const all = await get('?limit=1000'); assert.ok(all.seq >= 5 && [...r.data.keys()].filter(k => k.startsWith('shadow:log:')).length >= 3, 'spans several chunks: ' + all.seq);
    const seqs = all.log.map(e => e.seq); assert.deepEqual(seqs, seqs.slice().sort((a, b) => a - b)); assert.equal(new Set(seqs).size, seqs.length);
    const page = await get('?after=2&limit=2'); assert.equal(page.log[0].seq, 3); assert.equal(page.nextAfter, 4);
    assert.ok(all.coverage.length === 2 && all.gaps.some(g => g.channel === 'general'), 'coverage and per-channel gap recorded');
    assert.ok(all.log.every(e => 'arrived' in e && 'sim' in e));
  } finally { r.restore(); }
});
await test('shadow: simulated dispatch marks a heads-up superseded by the same engine\'s LIVE in one poll, and expired-before-queue', async () => {
  const r = rig({ env: { SHADOW: '1', SHADOW_READ_TOKEN: 't' }, discordViaEgress: true }); try {
    await r.data.set('shadow:cursors', { main: '100' });
    r.discord.main = [msg(101, T0 - 20000, 'slow', 'x'), msg(102, T0 - 15000, 'so slow', 'y'), msg(103, T0 - 5000, 'drop is live', 'z'), msg(104, T0 - 4000, 'got it 8444', 'w')];
    await r.w.shadowPoll();
    const log = [...r.data.keys()].filter(k => k.startsWith('shadow:log:')).flatMap(k => r.data.get(k));
    const headsA = log.find(e => e.engine === 'A' && e.kind === 'heads'); assert.ok(headsA && headsA.sim.supersededBy && !headsA.sim.members);
    const liveA = log.find(e => e.engine === 'A' && e.kind === 'live'); assert.ok(liveA.sim.wouldQueue && liveA.sim.ownerRepeatWindowS <= 180);
  } finally { r.restore(); }
});
await test('bot access check: identity, history and a missing Message Content intent are reported', async () => {
  const r = rig({ env: { AUTHORIZED_SOURCES: '' } }); try {
    r.discord.main = [{ id: '1', timestamp: new Date(T0).toISOString(), content: '', author: { id: 'a' } }, { id: '2', timestamp: new Date(T0).toISOString(), content: '', author: { id: 'b' } }];
    const c = await r.w.authCheck(true);
    assert.equal(c.bot, 'RatLab Bot'); assert.equal(c.channels.main.history, true); assert.equal(c.channels.main.content, false);
    assert.ok(c.warnings.some(w => /Message Content intent/.test(w)) && c.warnings.some(w => /candidate C cannot be exercised/.test(w)));
  } finally { r.restore(); }
});

// ================= migration, kill-scoped test, receipts =================
await test('migration: the preflight snapshot is taken BEFORE migrating, in the same transaction, without secrets', async () => {
  const r = rig(); try {
    await r.data.set('last', '500'); await r.data.set('status', { state: 'ok', v3: true }); await r.data.set('pending', { id: 'v3pend' });
    await r.w.s.put('users', { m1: { name: 'm1', status: 'approved', salt: 'SALT', hash: 'HASH' } }); await r.w.s.put('sess:abc', { u: 'm1' }); await r.w.vapid();
    r.discord.main = []; await r.w.poll();
    const snap = r.data.get(K('presnap')); assert.ok(snap && snap.data.last === '500' && snap.data.status.v3 && snap.data.pending.id === 'v3pend');
    assert.equal(snap.data[K('schema')], undefined, 'snapshot predates the schema record'); assert.equal(r.data.get(K('schema')).v, 42);
    const t = JSON.stringify(snap); assert.ok(!t.includes('HASH') && !t.includes('SALT') && !t.includes('sess:') && !t.includes('"d"'));
  } finally { r.restore(); }
});
const http = r => (path, body, t, method = 'POST') => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })).then(x => x.json().then(j => ({ st: x.status, j })));
await test('kill switch: a blanket test is refused; a scoped owner test reaches owner devices only and is journaled as exempt', async () => {
  const r = rig(); try {
    await users(r, [['m1', true]]); await addSub(r, 'm1'); await addSub(r, 'ratlab', true);
    await r.w.s.put('sess:' + await sha('own'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 }); await r.w.tx(t => t.put(K('kill'), { on: true }));
    assert.equal((await http(r)('/test', {}, 'own')).st, 409);
    const ok = await http(r)('/test', { scope: 'owner-test' }, 'own'); assert.equal(ok.j.scoped, true); assert.equal(r.pushes.length, 1);
    assert.equal(r.data.get(K('journal'))[0].killExempt, 'owner-test');
    await r.w.enqueue({ id: 'R1:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 }); await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'real alerts stay blocked');
  } finally { r.restore(); }
});
await test('owner pilot: the phone reports DISPLAY (not provider acceptance) with an unguessable attempt id', async () => {
  const r = rig(); try {
    await addSub(r, 'ratlab', true); await r.w.enqueue({ id: 'R1:live', kind: 'live', level: 'live', title: 'x', audience: 'members', expires: T0 + 180000 }); await r.w.dispatch();
    const p = r.payloads[0]; assert.ok(p.rcpt && p.rid && p.exp === T0 + 180000);
    const phone = fakePhone(); await phone.push({ ...p, exp: Date.now() + 60000 }); assert.equal(phone.posts.length, 1);
    const body = JSON.parse(phone.posts[0].body);
    const ok = await r.w.fetch(new Request('https://api/receipt', { method: 'POST', body: JSON.stringify(body) })).then(x => x.json()); assert.equal(ok.ok, true);
    const bad = await r.w.fetch(new Request('https://api/receipt', { method: 'POST', body: JSON.stringify({ ...body, rid: 'ZZZZZZZZZZZZ' }) })).then(x => x.json()); assert.equal(bad.ok, false);
    assert.equal((await r.w.healthReport()).displayReceipts.count, 1);
  } finally { r.restore(); }
});
await test('every outbound request goes through the bounded path (no raw fetch in send, repeat or Discord code)', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  assert.equal((src.match(/this\.fetchImpl\(/g) || []).length, 1, 'fetchImpl is called only from egress()');
  const calls = [...src.matchAll(/(^|[^.\w])fetch\(/gm)].map(m => src.slice(m.index, m.index + 60)).filter(x => !/async fetch\(|fetch\(req, env\)|fetch\(req\)/.test(x));
  assert.equal(calls.length, 1, 'one raw fetch: ' + calls.join(' | ')); assert.ok(calls[0].trim().startsWith('fetch(url, init); }'), 'it is the fetchImpl body');
  assert.ok(/egress\(u, i\)|bounded\(u, i, this\.deadline\(\)\)/.test(src) && !/sendPush\([^)]*this\.fetchImpl/.test(src), 'push sends use the bounded path');
});

done();
