// Vault notification onboarding (Dec 2026): self-test to ONE device, delivery state in /feed, onboarding answers, device
// self-reports and the owner view. Real alert routing must be unaffected.
// Run: node --import ./test/test-env.mjs test/onboarding.test.mjs
import assert from 'node:assert/strict';
import { T0, K, sha, test, done, rig, addSub, users } from './rig.mjs';

const PROD = { DEPLOY_ENV: 'production', DELIVERY_MODE: 'members', MEMBER_DELIVERY_APPROVED: 'approved by owner 2026-12-09', PUBLIC_API_ORIGIN: 'https://api.ratlabgolf.com',
  SITE_ORIGINS: 'https://gallery.ratlabgolf.com', DISPATCH_ENABLED: '1', NTFY_ENABLED: '1', NTFY_TOPIC: 'fixture-topic' };
const call = (r, tok) => (path, body, method = 'POST') => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method, headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })).then(x => x.json().then(j => ({ st: x.status, j })));
async function orig(env = {}) {
  const r = rig({ env: { ...PROD, ...env } });
  await users(r, [['ratlab', true], ['m1', true], ['m2', true], ['nov', false]]);
  for (const [u, owner] of [['ratlab', true], ['m1', false], ['m2', false], ['nov', false]]) await r.w.s.put('sess:' + await sha('tok-' + u), { u, name: u, owner, exp: T0 + 1e9 });
  r.dev = {}; r.ep = {};
  for (const [u, owner, n] of [['ratlab', true, 'a'], ['m1', false, 'a'], ['m1', false, 'b'], ['m2', false, 'a'], ['nov', false, 'a']]) { const s = await addSub(r, u, owner); r.dev[s.endpoint] = u + ':' + n; r.ep[u + ':' + n] = s.endpoint; }
  r.got = () => { const c = {}; for (const p of r.pushes) { const k = r.dev[p.url] || (/ntfy/.test(p.url) ? 'ntfy' : '?'); c[k] = (c[k] || 0) + 1; } r.pushes.length = 0; return c; };
  return r;
}

await test('self-test reaches exactly the requesting device: not the member\'s other phone, not other members, not ntfy, not the owner', async () => {
  const r = await orig();
  try {
    const x = await call(r, 'tok-m1')('/device-test', { endpoint: r.ep['m1:b'] }); assert.equal(x.st, 200, JSON.stringify(x.j)); assert.equal(x.j.accepted, true);
    assert.deepEqual(r.got(), { 'm1:b': 1 });
  } finally { r.restore(); }
});
await test('self-test refuses: another member\'s device, an unregistered device, an account without Vault; 3 an hour', async () => {
  const r = await orig();
  try {
    assert.equal((await call(r, 'tok-m2')('/device-test', { endpoint: r.ep['m1:a'] })).j.why, 'not-registered');
    assert.equal((await call(r, 'tok-m1')('/device-test', { endpoint: 'https://fcm.googleapis.com/fcm/send/none' })).st, 404);
    assert.equal((await call(r, 'tok-nov')('/device-test', { endpoint: r.ep['nov:a'] })).st, 403);
    for (let i = 0; i < 3; i++) assert.equal((await call(r, 'tok-m1')('/device-test', { endpoint: r.ep['m1:a'] })).st, 200);
    const lim = await call(r, 'tok-m1')('/device-test', { endpoint: r.ep['m1:a'] }); assert.equal(lim.st, 429); assert.equal(lim.j.why, 'rate-limited');
    r.got();
  } finally { r.restore(); }
});
await test('self-test obeys the same ceiling as real alerts: owner-only mode -> not-live; kill switch -> stopped; /feed says so', async () => {
  const r = await orig({ DELIVERY_MODE: 'owner' });
  try {
    assert.equal((await call(r, 'tok-m1')('/device-test', { endpoint: r.ep['m1:a'] })).j.why, 'not-live');
    let f = (await call(r, 'tok-m1')('/feed', null, 'GET')).j; assert.equal(f.delivery.live, false); assert.equal(f.delivery.mode, 'owner');
    f = (await call(r, 'tok-ratlab')('/feed', null, 'GET')).j; assert.equal(f.delivery.live, true, 'owner still live');
    await call(r, 'tok-ratlab')('/admin/kill', { on: true });
    assert.equal((await call(r, 'tok-ratlab')('/device-test', { endpoint: r.ep['ratlab:a'] })).j.why, 'stopped');
    f = (await call(r, 'tok-ratlab')('/feed', null, 'GET')).j; assert.equal(f.delivery.live, false); assert.equal(f.delivery.stopped, true);
    assert.deepEqual(r.got(), {});
  } finally { r.restore(); }
});
await test('a self-test never changes real routing: a genuine release right after still reaches every Vault device and ntfy once', async () => {
  const r = await orig();
  try {
    await call(r, 'tok-m2')('/device-test', { endpoint: r.ep['m2:a'] }); r.got();
    await r.w.enqueue({ id: 'R1:live', kind: 'live', level: 'live', title: 'L', audience: 'members', expires: T0 + 180000 }); await r.w.dispatch();
    assert.deepEqual(r.got(), { 'ratlab:a': 1, 'm1:a': 1, 'm1:b': 1, 'm2:a': 1, ntfy: 1 });
  } finally { r.restore(); }
});
await test('onboarding answers and device self-reports never touch Vault or subscriptions; owner view shows them without endpoints', async () => {
  const r = await orig();
  try {
    const before = JSON.stringify(await r.w.s.get('subs'));
    assert.equal((await call(r, 'tok-m1')('/onboarding', { state: 'skipped' })).j.ok, true);
    assert.equal((await call(r, 'tok-m2')('/onboarding', { state: 'opted-out' })).j.ok, true);
    assert.equal((await call(r, 'tok-m1')('/onboarding', { state: 'nope' })).st, 400);
    assert.equal((await call(r, 'tok-m1')('/device-report', { id: 'abc12345', platform: 'ios', installed: true, permission: 'granted', subscribed: true, registered: true, os: '18.2' })).j.ok, true);
    assert.equal((await call(r, 'tok-m1')('/device-report', { id: 'BAD id' })).st, 400);
    await call(r, 'tok-m1')('/onboarding', { state: 'confirmed' });
    assert.equal(JSON.stringify(await r.w.s.get('subs')), before, 'subscriptions unchanged'); assert.equal((await r.w.s.get('users')).m2.vault, true, 'Vault unchanged');
    const v = (await call(r, 'tok-ratlab')('/admin/users', null, 'GET')).j, m1 = v.users.find(u => u.name === 'm1');
    assert.equal(m1.devices.length, 2); assert.ok(m1.devices.every(d => d.receives && d.valid)); assert.equal(m1.onboarding.state, 'skipped'); assert.ok(m1.onboarding.confirmedAt);
    assert.equal(m1.reports[0].permission, 'granted'); assert.equal(m1.reports[0].id, 'abc1…');
    assert.ok(!JSON.stringify(v).includes('fcm.googleapis.com'), 'no endpoints in the owner view');
    assert.equal(v.users.find(u => u.name === 'nov').devices[0].receives, false, 'no Vault: registered but not receiving');
    assert.equal((await call(r, 'tok-m1')('/admin/users', null, 'GET')).st, 403);
  } finally { r.restore(); }
});
done();
