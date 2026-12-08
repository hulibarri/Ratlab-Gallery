// Drop Watch V4.3.2 staging tests (GPT round 6): synthetic staging source, Discord-free staging, packaging.
// Run: node --import ./test/test-env.mjs test/v432.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Watcher } from '../src/index.js';
import { loadConfig } from '../src/config.js';
import { T0, K, sha, test, done, rig, addSub, users, fakePhone } from './rig.mjs';

const SYN = '1000000000000000001';
const STAGING = { DEPLOY_ENV: 'staging', DELIVERY_MODE: 'owner', PUBLIC_API_ORIGIN: 'https://staging-api.ratlabgolf.com', SITE_ORIGINS: 'https://ratlab-gallery-staging.pages.dev,https://staging.ratlabgolf.com' };
const http = r => (path, body, t, method = 'POST') => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })).then(x => x.json().then(j => ({ st: x.status, j })));
// A staging watcher on the synthetic source: no Discord token, no channel id, the real discord()/channels() code path.
async function synRig(env = {}) {
  const r = rig({ env: {} });
  r.w.env = { ...STAGING, DISCORD_SOURCE: 'synthetic', DISCORD_CHANNEL_ID: SYN, DISCORD_AUTH_MODE: 'bot', ...env };
  delete r.w.discord; delete r.w.channels;
  await r.w.s.put('sess:' + await sha('tok-owner'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 });
  await users(r, [['m1', true]]); await addSub(r, 'ratlab', true); await addSub(r, 'm1', false);
  return r;
}
const discordEgress = r => r.egress.filter(e => /discord/.test(e.host)).length;

await test('config: synthetic source only in staging/test; anything else fails closed', () => {
  assert.equal(loadConfig({ ...STAGING, DISCORD_SOURCE: 'synthetic' }).ok, true);
  assert.equal(loadConfig({ ...STAGING, DISCORD_SOURCE: 'synthetic' }).source, 'synthetic');
  assert.equal(loadConfig({ DEPLOY_ENV: 'production', DELIVERY_MODE: 'off', PUBLIC_API_ORIGIN: 'https://api.ratlabgolf.com', DISCORD_SOURCE: 'synthetic' }).ok, false);
  assert.equal(loadConfig({ SHADOW: '1', DISCORD_SOURCE: 'synthetic' }).ok, false);
  assert.equal(loadConfig({ ...STAGING, DISCORD_SOURCE: 'fake' }).ok, false);
  assert.equal(loadConfig(STAGING).source, 'discord');
  assert.equal(new Watcher({ storage: {} }, { DISCORD_SOURCE: 'synthetic' }).env.DISCORD_CHANNEL_ID, SYN, 'fixed synthetic channel, no real id needed');
});
await test('synthetic release goes through the real ingest -> engine A -> delivery path: one LIVE, owner device only, labelled, no Discord egress', async () => {
  const r = await synRig({ DISPATCH_ENABLED: '1' });
  try {
    const res = await http(r)('/admin/synthetic', { run: true }, 'tok-owner'); assert.equal(res.st, 200, JSON.stringify(res.j));
    assert.equal(res.j.detected.length, 1); assert.equal(res.j.detected[0].rule, 'live');
    await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'owner device only (staging is owner-only)');
    assert.match(r.payloads[0].title || JSON.stringify(r.payloads[0]), /SYNTHETIC TEST/);
    assert.equal(discordEgress(r), 0, 'never contacts discord.com');
    const h = await r.w.healthReport(); assert.ok(h.warnings.some(w => /Synthetic test source/.test(w)));
  } finally { r.restore(); }
});
await test('each synthetic release is an isolated episode: 30 s spacing, then detected again (fresh engine state)', async () => {
  const r = await synRig({ DISPATCH_ENABLED: '1' });
  try {
    assert.equal((await http(r)('/admin/synthetic', { run: true }, 'tok-owner')).st, 200); await r.w.dispatch();
    r.setNow(T0 + 10000); const early = await http(r)('/admin/synthetic', { run: true }, 'tok-owner'); assert.equal(early.st, 409); assert.ok(early.j.nextAllowedAt);
    r.setNow(early.j.nextAllowedAt + 1000);
    const again = await http(r)('/admin/synthetic', { run: true }, 'tok-owner'); assert.equal(again.st, 200, JSON.stringify(again.j));
    assert.equal(again.j.detected.length, 1, 'second independent episode detected'); assert.equal(again.j.detected[0].rule, 'live');
    await r.w.dispatch(); assert.equal(r.pushes.length, 2);
  } finally { r.restore(); }
});
await test('kill switch test (plan test 8): a NEW episode is detected and recorded while the kill switch blocks delivery', async () => {
  const r = await synRig({ DISPATCH_ENABLED: '1' });
  try {
    assert.equal((await http(r)('/admin/synthetic', { run: true }, 'tok-owner')).st, 200); await r.w.dispatch(); assert.equal(r.pushes.length, 1);
    await http(r)('/admin/kill', { on: true }, 'tok-owner');
    r.setNow(T0 + 22 * 60000);
    const k = await http(r)('/admin/synthetic', { run: true }, 'tok-owner'); assert.equal(k.st, 200);
    assert.equal(k.j.detected.length, 1, 'detection happened'); assert.equal(k.j.kill.on, true);
    await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'nothing delivered while the kill switch is on');
    assert.equal(r.data.get(K('alerts')).filter(a => a.channel === 'SYNTHETIC-TEST').length, 2, 'both episodes in the alert log');
  } finally { r.restore(); }
});
await test('phase 1 (DISPATCH_ENABLED unset): synthetic release is detected but not sent; scoped owner test still arrives', async () => {
  const r = await synRig({ DISPATCH_ENABLED: undefined });
  try {
    const res = await http(r)('/admin/synthetic', { run: true }, 'tok-owner'); assert.equal(res.j.detected.length, 1);
    await r.w.dispatch(); assert.equal(r.pushes.length, 0);
    const t = await http(r)('/test', { scope: 'owner-test' }, 'tok-owner'); assert.equal(t.st, 200); assert.equal(r.pushes.length, 1);
  } finally { r.restore(); }
});
await test('synthetic endpoint is owner-only and refused when the source is Discord', async () => {
  const r = await synRig();
  try { assert.ok([401, 403].includes((await http(r)('/admin/synthetic', { run: true }, 'nobody')).st)); } finally { r.restore(); }
  const d = rig({ env: { ...STAGING, DISPATCH_ENABLED: '1' } });
  try { await d.w.s.put('sess:' + await sha('tok-owner'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 }); assert.equal((await http(d)('/admin/synthetic', { run: true }, 'tok-owner')).st, 409); } finally { d.restore(); }
});

await test('delayed owner test (round 7): fires on the server clock while the phone is locked, owner devices only; never widened', async () => {
  const r = await synRig({ DISPATCH_ENABLED: undefined });
  try {
    assert.equal((await http(r)('/test', { delayS: 30 }, 'tok-owner')).st, 409, 'sending is off: an unscoped test is refused, scheduled or not');
    assert.equal((await http(r)('/test', { scope: 'owner-test', delayS: 5 }, 'tok-owner')).st, 400);
    const s1 = await http(r)('/test', { scope: 'owner-test', delayS: 30 }, 'tok-owner'); assert.equal(s1.st, 200); assert.equal(s1.j.scheduledAt, T0 + 30000);
    await r.w.alarm(); assert.equal(r.pushes.length, 0, 'not before it is due');
    r.setNow(T0 + 31000); await r.w.alarm(); await r.w.dispatch();
    assert.equal(r.pushes.length, 1, 'owner device only'); assert.match(r.payloads[0].title || JSON.stringify(r.payloads[0]), /Scheduled test/);
  } finally { r.restore(); }
  const k = await synRig({ DISPATCH_ENABLED: '1' });
  try {
    assert.equal((await http(k)('/test', { delayS: 30 }, 'tok-owner')).st, 200);
    await http(k)('/admin/kill', { on: true }, 'tok-owner');
    k.setNow(T0 + 31000); await k.w.alarm(); await k.w.dispatch(); assert.equal(k.pushes.length, 0, 'kill switch came on: unscoped scheduled test dropped');
  } finally { k.restore(); }
});

await test('health: deliberate test-only mode is amber with its reason; an owner kill or invalid config stays red', async () => {
  const r = await synRig({ DISPATCH_ENABLED: '0' });
  try {
    r.data.set(K('live'), { pollOkAt: T0 }); let h = await r.w.healthReport();
    assert.equal(h.verdict, 'amber', JSON.stringify(h.reasons)); assert.ok(h.reasons.some(x => /test-only mode/.test(x)));
    await http(r)('/admin/kill', { on: true }, 'tok-owner'); h = await r.w.healthReport(); assert.equal(h.verdict, 'red');
  } finally { r.restore(); }
  const u = await synRig({ DISPATCH_ENABLED: undefined });
  try { u.data.set(K('live'), { pollOkAt: T0 }); const h = await u.w.healthReport(); assert.equal(h.verdict, 'red', 'unset switch is not a deliberate test-only deploy'); } finally { u.restore(); }
});

await test('phase 2: delayed test release fires on the server clock; results report detect -> displayed time from the phone receipt', async () => {
  const r = await synRig({ DISPATCH_ENABLED: '1' });
  try {
    const s1 = await http(r)('/admin/synthetic', { run: true, delayS: 30 }, 'tok-owner'); assert.equal(s1.st, 200); assert.equal(s1.j.scheduledAt, T0 + 30000);
    assert.equal((await http(r)('/admin/synthetic', { run: true }, 'tok-owner')).st, 409, 'one scheduled at a time');
    await r.w.alarm(); assert.equal(r.pushes.length, 0);
    r.setNow(T0 + 30000); await r.w.alarm(); await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'released to the owner device');
    const rid = (r.data.get(K('rids')) || [])[0]; assert.ok(rid);
    r.setNow(T0 + 31500);
    await r.w.fetch(new Request('https://api/receipt', { method: 'POST', body: JSON.stringify({ rid: rid.rid, eid: rid.eid, shownAt: T0 + 31200, off: 0, rep: 1 }) }));
    const res = (await http(r)('/admin/results', null, 'tok-owner', 'GET')).j;
    const e = res.events.find(x => x.eid === rid.eid); assert.ok(e, JSON.stringify(res));
    assert.equal(e.postedAt, T0 + 30000); assert.equal(e.firstShownAt, T0 + 31200); assert.equal(e.postToShownMs, 1200); assert.equal(e.firstDisplays, 1);
    assert.deepEqual(res.duplicates, []); assert.equal(res.syntheticRuns.length, 1); assert.ok(!JSON.stringify(res).includes('fcm.googleapis'), 'no endpoints');
  } finally { r.restore(); }
});

await test('automated test plan end to end with the REAL service worker: releases, reminders + tap, phone-blocked duplicate, server replay ignored, kill switch + expiry, phone-blocked expired alert', async () => {
  const r = await synRig({ DISPATCH_ENABLED: '1' });
  const phone = fakePhone({ onPost: async (u, init) => { const res = await r.w.fetch(new Request(String(u).replace(/^https:\/\/[^/]+/, 'https://api'), { method: 'POST', body: init.body })); return { ok: res.ok }; } });
  const sent = []; const rp = r.w.repeatPayload.bind(r.w); r.w.repeatPayload = pend => { const x = rp(pend); r.payloads.push(x); return x; };
  let seen = 0; const deliver = async () => { while (seen < r.payloads.length) await phone.push(r.payloads[seen++]); };
  try {
    const st = await http(r)('/admin/testplan', { start: true, delayS: 0 }, 'tok-owner'); assert.equal(st.st, 200, JSON.stringify(st.j));
    assert.equal((await http(r)('/admin/testplan', { start: true }, 'tok-owner')).st, 409, 'one plan at a time');
    for (let t = T0; t <= T0 + 430000; t += 2500) { r.setNow(t); await r.w.alarm(); await r.w.dispatch(); await r.w.repeatOwner(); await deliver(); }
    const plan = (await http(r)('/admin/testplan', null, 'tok-owner', 'GET')).j.plan;
    assert.equal(plan.done, true); assert.equal(plan.outcome, 'completed', JSON.stringify(plan));
    const res = (await http(r)('/admin/results', null, 'tok-owner', 'GET')).j;
    const rel = plan.steps.filter(x => x.k === 'release').map(x => x.result);
    assert.equal(rel.length, 3); assert.ok(rel.every(x => x.detected.length === 1), JSON.stringify(rel));
    const ev = id => res.events.find(e => e.eid === id);
    const R1 = ev(rel[0].detected[0]), R2 = ev(rel[1].detected[0]), R3 = ev(rel[2].detected[0]);
    assert.equal(R1.firstDisplays, 1); assert.ok(R1.reminderDisplays.length >= 1, 'reminders shown: ' + JSON.stringify({ R1, rem: r.payloads.filter(p => p.rep > 1).map(p => ({ rep: p.rep, rid: p.rid, rcpt: !!p.rcpt })) })); assert.ok(R1.detectToShownMs != null && R1.detectToShownMs < 10000);
    const acks = plan.steps.filter(x => x.k === 'ack').map(x => x.result), ack = acks[0]; assert.equal(ack.acked, true);
    assert.equal(acks.length, 2); assert.equal(acks[1].acked, true, 'plan taps R3 too: ' + JSON.stringify(acks[1])); assert.equal(acks[1].event, rel[2].detected[0]);
    assert.ok(Math.max(1, ...R3.reminderDisplays) <= acks[1].remindersBeforeAck + 1, 'R3 reminders stopped after the tap');
    // reminders share the first alert's tag, so one banner per event stays on screen
    const openByTag = {}; for (const n of phone.shown.filter(n => !n.closed)) openByTag[n.tag] = (openByTag[n.tag] || 0) + 1;
    assert.ok(Object.values(openByTag).every(c => c === 1), 'each reminder replaces the previous banner (iOS stacks same-tag banners): ' + JSON.stringify(openByTag));
    assert.ok(phone.shown.filter(n => n.closed).length >= 1, 'an earlier banner was closed by a reminder');
    const lastRem = Math.max(...R1.reminderDisplays); assert.ok(lastRem <= ack.remindersBeforeAck + 1, 'reminders stopped after the tap');
    assert.equal(R2.killOnAtDetection, true); assert.equal(R2.providerRequests, 0, 'kill switch: never sent'); assert.equal(R2.firstDisplays, 0);
    assert.equal(R3.firstDisplays, 1);
    const dup = res.events.find(e => e.eid.startsWith('probe-dup:')); assert.equal(dup.firstDisplays, 1); assert.deepEqual(dup.swBlocked, ['duplicate']); assert.equal(dup.providerRequests, 2);
    const exp = res.events.find(e => e.eid.startsWith('probe-exp:')); assert.equal(exp.firstDisplays, 0); assert.deepEqual(exp.swBlocked, ['expired']);
    assert.equal(plan.steps.find(x => x.k === 'replay').result.newAlerts, 0, 'replayed messages did not alert again');
    assert.deepEqual(res.duplicates, []);
    assert.ok(phone.shown.some(n => /duplicate blocked/.test(n.title)) && phone.shown.some(n => /expired alert blocked/.test(n.title)), 'blocked probes are visible, never silent');
    assert.equal((await r.w.killState()).on, false, 'kill switch restored');
    assert.equal(r.egress.filter(e => /discord/.test(e.host)).length, 0);
  } finally { r.restore(); }
});
await test('test plan: refused unless staging synthetic with owner alerts on; stops if the owner turns the kill switch on', async () => {
  const r = await synRig({ DISPATCH_ENABLED: '0' });
  try { assert.equal((await http(r)('/admin/testplan', { start: true }, 'tok-owner')).st, 409); } finally { r.restore(); }
  const k = await synRig({ DISPATCH_ENABLED: '1' });
  try {
    await http(k)('/admin/testplan', { start: true, delayS: 0 }, 'tok-owner'); await http(k)('/admin/kill', { on: true }, 'tok-owner');
    await k.w.alarm(); const plan = (await http(k)('/admin/testplan', null, 'tok-owner', 'GET')).j.plan;
    assert.equal(plan.done, true); assert.match(plan.outcome, /owner kill switch/); assert.equal((await k.w.killState()).on, true, 'owner kill left on');
  } finally { k.restore(); }
});

// ================= Packaging (GPT round 6, item 1, 2, 4) =================
const root = new URL('../../', import.meta.url);
const read = p => { try { return fs.readFileSync(new URL(p, root), 'utf8'); } catch (_) { return null; } };
await test('staging site artifact includes manifest-staging.webmanifest and the build asserts it', () => {
  const wf = read('.github/workflows/staging.yml'); assert.ok(wf, 'staging workflow present');
  assert.match(wf, /manifest-staging\.webmanifest/); assert.match(wf, /test -s _site\/manifest-staging\.webmanifest/);
  const m = JSON.parse(read('manifest-staging.webmanifest')); assert.equal(m.name, 'RatLab STAGING'); assert.equal(m.id, '/?app=staging');
});
await test('staging workflow: verifies HTTPS site, manifest and API after deploy; Discord optional; never production names', () => {
  const wf = read('.github/workflows/staging.yml');
  assert.match(wf, /SITE=https:\/\/ratlab-gallery-staging\.pages\.dev/); assert.match(wf, /"\$SITE\/manifest-staging\.webmanifest"/); assert.match(wf, /Origin: \$SITE/);
  assert.match(wf, /staging-api\.ratlabgolf\.com/);
  assert.match(wf, /DISCORD_SOURCE/);
  assert.ok(!/--env production|deploy\s*$|name=ratlab-drop-watch"|project-name=ratlab-gallery[^-]/m.test(wf), 'no production target');
  assert.ok(!/secrets\.DISCORD_TOKEN\b/.test(wf), 'never the production (personal) Discord token');
});
await test('wrangler staging: Pages origin allowed and consistent with the site', () => {
  const t = read('worker/wrangler.toml'); const stg = t.split('[env.staging.vars]')[1].split('\n[')[0];
  assert.match(stg, /SITE_ORIGINS = "https:\/\/ratlab-gallery-staging\.pages\.dev, https:\/\/staging\.ratlabgolf\.com"/);
  const v = Object.fromEntries([...stg.matchAll(/^(\w+) = "([^"]*)"/gm)].map(m => [m[1], m[2]]));
  assert.equal(loadConfig({ ...v }).ok, true, JSON.stringify(loadConfig({ ...v }).errors));
  assert.equal(v.DISPATCH_ENABLED, '0', 'staging starts with ordinary sending off (scoped owner test only)');
});
done();
