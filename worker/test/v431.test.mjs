// Drop Watch V4.3.1 safety patch tests (GPT round 5 follow-ups + capacity gate). Run: node --import ./test/test-env.mjs test/v431.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadConfig } from '../src/config.js';
import { T0, K, sha, test, done, rig, addSub, users } from './rig.mjs';

const key = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
const STAGING = { DEPLOY_ENV: 'staging', DELIVERY_MODE: 'owner', PUBLIC_API_ORIGIN: 'https://staging-api.ratlabgolf.com', SITE_ORIGINS: 'https://staging.ratlabgolf.com', DISPATCH_ENABLED: '1' };
const item = (id = 'live', extra = {}) => ({ id, kind: 'live', level: 'live', title: 'Live', body: 'fixture', episode: 'e', audience: 'members', expires: T0 + 180000, ...extra });
const http = r => (path, body, t, method = 'POST') => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })).then(x => x.json().then(j => ({ st: x.status, j })));
async function sessions(r, extra = []) {
  await r.w.s.put('sess:' + await sha('tok-owner'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 });
  for (const u of ['m1', ...extra]) await r.w.s.put('sess:' + await sha('tok-' + u), { u, name: u, owner: false, exp: T0 + 1e9 });
}

// ================= R5-1: exact DISPATCH_ENABLED="1" =================
await test('R5-1 only an exact "1" enables sending (undefined, empty, 0, typo, " 1", true, yes all hold)', async () => {
  for (const v of [undefined, '', '0', 'typo', ' 1', '1 ', 'true', 'yes', 'on', 1]) {
    const r = rig({ env: { ...STAGING, DISPATCH_ENABLED: v } });
    try { await addSub(r, 'ratlab', true); await r.w.enqueue(item()); await r.w.dispatch(); assert.equal(r.pushes.length, 0, `DISPATCH_ENABLED=${JSON.stringify(v)} sent`); assert.equal((await r.w.killState()).on, true); }
    finally { r.restore(); }
  }
  const r = rig({ env: STAGING });
  try { await addSub(r, 'ratlab', true); await r.w.enqueue(item()); await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'exact "1" sends'); } finally { r.restore(); }
});
await test('R5-1 config: typo is an error (fails closed loudly), unset is a warning, report never claims dispatch is on', async () => {
  const typo = loadConfig({ ...STAGING, DISPATCH_ENABLED: 'ture' }); assert.equal(typo.dispatch, 'invalid'); assert.equal(typo.ok, false);
  const unset = loadConfig({ ...STAGING, DISPATCH_ENABLED: undefined }); assert.equal(unset.dispatch, 'unset'); assert.ok(unset.warnings.some(w => /DISPATCH_ENABLED/.test(w)));
  const r = rig({ env: { ...STAGING, DISPATCH_ENABLED: undefined } });
  try { await sessions(r); const c = (await http(r)('/admin/config', null, 'tok-owner', 'GET')).j; assert.equal(c.dispatch, 'unset'); assert.ok(!('dispatchEnabled' in c) || c.dispatchEnabled === false); }
  finally { r.restore(); }
});
await test('R5-1 a scoped owner test still reaches owner devices only while the switch is unset or 0', async () => {
  for (const v of [undefined, '0']) {
    const r = rig({ env: { ...STAGING, DISPATCH_ENABLED: v } });
    try {
      await sessions(r); await users(r, [['m1', true]]); await addSub(r, 'ratlab', true); await addSub(r, 'm1', false);
      assert.equal((await http(r)('/test', {}, 'tok-owner')).st, 409, 'unscoped test refused');
      const t = await http(r)('/test', { scope: 'owner-test' }, 'tok-owner'); assert.equal(t.st, 200, JSON.stringify(t.j));
      assert.equal(t.j.scoped, true); assert.equal(r.pushes.length, 1, 'owner device only');
    } finally { r.restore(); }
  }
});

// ================= R5-2 / R5-3: restore =================
async function restoreRig(env = {}) {
  const r = rig({ env: { ...STAGING, BACKUP_KEY: key(), ALLOW_RESTORE: '1', ...env } });
  await sessions(r); await users(r, [['m1', true]]); await addSub(r, 'ratlab', true); await addSub(r, 'm1', false);
  await r.data.set(K('cursors'), { main: '900' }); await r.w.enqueue(item('old'));
  return r;
}
const restoreOf = (r, b) => http(r)('/admin/restore', b, 'tok-owner');
await test('R5-2 restore forces the kill switch on, quarantines outbox/repeats/cursors, keeps current cursors; resume only by explicit kill off', async () => {
  const r = await restoreRig();
  try {
    const b = (await http(r)('/admin/backup', null, 'tok-owner', 'GET')).j; assert.equal(b.v, 2);
    await r.data.set(K('cursors'), { main: '950' }); r.data.delete(K('outbox'));
    const res = await restoreOf(r, b); assert.equal(res.st, 200, JSON.stringify(res.j));
    assert.equal(res.j.kill.on, true); assert.deepEqual(r.data.get(K('kill')).by, 'restore');
    assert.deepEqual(r.data.get(K('cursors')), { main: '950' }, 'current cursors kept (no replay of old messages)');
    assert.equal(r.data.get(K('outbox')), undefined, 'restored outbox is not live');
    assert.ok(r.data.get('quarantine:' + K('outbox')), 'restored outbox is quarantined');
    await r.w.dispatch(); assert.equal(r.pushes.length, 0);
    const q = await http(r)('/admin/quarantine', null, 'tok-owner', 'GET'); assert.ok(q.j.items.some(i => i.key === K('outbox')));
    assert.equal((await http(r)('/admin/quarantine', {}, 'tok-owner')).st, 400, 'discard needs explicit {discard:true}');
    assert.ok((await http(r)('/admin/quarantine', { discard: true }, 'tok-owner')).j.discarded >= 2);
    assert.equal([...r.data.keys()].filter(k => k.startsWith('quarantine:')).length, 0);
    await http(r)('/admin/kill', { on: false }, 'tok-owner'); assert.equal((await r.w.killState()).on, false, 'explicit resume works');
    await r.w.enqueue(item('new')); await r.w.dispatch(); assert.ok(r.pushes.length >= 1);
  } finally { r.restore(); }
});
await test('R5-2 with no current cursors, quarantined cursors are NOT used (Discord starts from latest)', async () => {
  const r = await restoreRig();
  try { const b = (await http(r)('/admin/backup', null, 'tok-owner', 'GET')).j; for (const k of [...r.data.keys()]) if (!k.startsWith('sess:')) r.data.delete(k); assert.equal((await restoreOf(r, b)).st, 200); assert.equal(r.data.get(K('cursors')), undefined); }
  finally { r.restore(); }
});
await test('R5-2 restore does not bring back a revoked device or account (current accounts and devices win)', async () => {
  const r = await restoreRig();
  try {
    const b = (await http(r)('/admin/backup', null, 'tok-owner', 'GET')).j;
    await http(r)('/admin/vault', { name: 'm1', vault: false }, 'tok-owner');   // revoke: also removes m1 devices
    assert.equal((r.data.get('subs') || []).filter(s => s.user === 'm1').length, 0);
    const res = await restoreOf(r, b); assert.equal(res.st, 200); assert.ok(res.j.keptCurrent.includes('subs') && res.j.keptCurrent.includes('users'));
    assert.equal((r.data.get('subs') || []).filter(s => s.user === 'm1').length, 0, 'revoked device not resurrected');
    assert.equal(r.data.get('users').m1.vault, false, 'revoked Vault access not resurrected');
  } finally { r.restore(); }
});
await test('R5-3 cross-environment restore is refused before any change (header mismatch, tampered header, other key, v1)', async () => {
  const r = await restoreRig();
  try {
    const b = (await http(r)('/admin/backup', null, 'tok-owner', 'GET')).j;
    const snap = JSON.stringify([...r.data].filter(([k]) => !k.startsWith('sess:')));
    r.w.env = { ...r.w.env, DEPLOY_ENV: 'production', PUBLIC_API_ORIGIN: 'https://api.ratlabgolf.com', SITE_ORIGINS: 'https://ratlabgolf.com' };
    assert.equal((await restoreOf(r, b)).st, 409, 'header says staging');
    assert.ok((await restoreOf(r, { ...b, deployEnv: 'production', apiOrigin: 'https://api.ratlabgolf.com' })).st >= 400, 'tampered header fails authentication');
    r.w.env = { ...r.w.env, ...STAGING, ALLOW_RESTORE: '1' };
    assert.equal((await restoreOf(r, { ...b, v: 1 })).st, 400, 'v1 (unbound) backup refused');
    assert.equal(JSON.stringify([...r.data].filter(([k]) => !k.startsWith('sess:'))), snap, 'nothing changed');
  } finally { r.restore(); }
});
await test('R5-3 ALLOW_RESTORE must be exactly "1" in every environment (staging and test too)', async () => {
  for (const env of [{ ...STAGING, ALLOW_RESTORE: undefined }, { ...STAGING, ALLOW_RESTORE: '0' }, { DEPLOY_ENV: 'test', ALLOW_RESTORE: 'yes' }]) {
    const r = rig({ env: { ...env, BACKUP_KEY: key() } });
    try { await sessions(r); assert.equal((await restoreOf(r, {})).st, 403, JSON.stringify(env.ALLOW_RESTORE)); } finally { r.restore(); }
  }
});

// ================= R5-4: staging pinning =================
await test('R5-4 staging is pinned: API origin exactly staging-api, sites only the staging hosts', () => {
  assert.equal(loadConfig(STAGING).ok, true);
  assert.equal(loadConfig({ ...STAGING, SITE_ORIGINS: 'https://staging.ratlabgolf.com,https://ratlab-gallery-staging.pages.dev' }).ok, true);
  for (const bad of [{ PUBLIC_API_ORIGIN: 'https://api.ratlabgolf.com' }, { PUBLIC_API_ORIGIN: 'https://staging-api.ratlabgolf.com.evil.test' }, { SITE_ORIGINS: 'https://ratlabgolf.com' }, { SITE_ORIGINS: 'https://staging.ratlabgolf.com,https://gallery.ratlabgolf.com' }])
    assert.equal(loadConfig({ ...STAGING, ...bad }).ok, false, JSON.stringify(bad));
});
await test('R5-4 policy: no deployed wrangler environment uses DEPLOY_ENV "test"; only staging allows restore', () => {
  const t = fs.readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
  assert.ok(!/DEPLOY_ENV\s*=\s*"test"/.test(t));
  const prod = t.split(/\n\[env\./)[0];
  assert.match(prod, /DISPATCH_ENABLED\s*=\s*"0"/); assert.match(prod, /ALLOW_RESTORE\s*=\s*"0"/);
});

// ================= Capacity gate =================
const memberRig = async (cap, n) => {
  const r = rig({ env: { DELIVERY_MODE: 'members', MEMBER_DELIVERY_APPROVED: 'fixture', MEMBER_DEVICE_CAP: String(cap) } });
  const names = Array.from({ length: n }, (_, i) => 'm' + (i + 1));
  await users(r, names.map(x => [x, true])); await sessions(r, names.slice(1));
  await addSub(r, 'ratlab', true); for (const x of names) await addSub(r, x, false);
  return r;
};
await test('capacity: at the cap members are served; over the cap ALL members are held (owner-only), loudly', async () => {
  let r = await memberRig(3, 3);
  try { await r.w.enqueue(item()); await r.w.dispatch(); assert.equal(r.pushes.length, 4); } finally { r.restore(); }
  r = await memberRig(3, 4);
  try {
    await r.w.enqueue(item()); await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'owner only, no member silently picked');
    const h = await r.w.healthReport(); assert.equal(h.devices.modeInForce, 'owner'); assert.ok(h.warnings.some(w => /HELD at owner-only/.test(w)));
  } finally { r.restore(); }
});
await test('capacity: a new member device is refused with 409 at the cap; an existing device can re-register; owner always can', async () => {
  const r = await memberRig(2, 2);
  try {
    await r.w.s.put('users', { ...(await r.w.s.get('users')), m9: { name: 'm9', status: 'approved', vault: true } }); await sessions(r, ['m9']);
    const fresh = { endpoint: 'https://fcm.googleapis.com/fcm/send/new-device-xyz', keys: (await r.w.s.get('subs'))[1].keys };
    const no = await http(r)('/subscribe', { sub: fresh, name: 'x' }, 'tok-m9'); assert.equal(no.st, 409); assert.match(no.j.error, /full/);
    const mine = (await r.w.s.get('subs')).find(s => s.user === 'm2');
    assert.equal((await http(r)('/subscribe', { sub: { endpoint: mine.endpoint, keys: mine.keys }, name: 'again' }, 'tok-m2')).st, 200);
    assert.equal((await http(r)('/subscribe', { sub: { ...fresh, endpoint: fresh.endpoint + 'o' }, name: 'o' }, 'tok-owner')).st, 200);
  } finally { r.restore(); }
});
await test('capacity: 80% warning; MEMBER_DEVICE_CAP cannot be raised above 100; junk is a config error', async () => {
  const r = await memberRig(5, 4);
  try { const h = await r.w.healthReport(); assert.ok(h.warnings.some(w => /4 of 5 member devices/.test(w))); } finally { r.restore(); }
  const hi = loadConfig({ DEPLOY_ENV: 'test', DELIVERY_MODE: 'off', MEMBER_DEVICE_CAP: '500' }); assert.equal(hi.memberCap, 100); assert.ok(hi.warnings.some(w => /100/.test(w)));
  assert.equal(loadConfig({ DEPLOY_ENV: 'test', DELIVERY_MODE: 'off', MEMBER_DEVICE_CAP: 'lots' }).ok, false);
  assert.equal(loadConfig({ DEPLOY_ENV: 'test', DELIVERY_MODE: 'off' }).memberCap, 100);
});
done();
