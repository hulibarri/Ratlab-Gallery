// GPT rev 3 review, correction 1: the held production phase (DISPATCH_ENABLED=0) must let a TEST warning reach Vincent's
// own devices (an owner test), keep real warnings and everything else held, report "pushed" honestly, and let every
// pending synthetic item be cleared before member delivery.
// Run: node --import ./test/test-env.mjs test/held-phase.test.mjs
import assert from 'node:assert/strict';
import { T0, sha, test, done, rig, addSub, users } from './rig.mjs';
import { monitorWarning } from '../src/combined.js';
const HELD = { DEPLOY_ENV: 'production', PUBLIC_API_ORIGIN: 'https://api.ratlabgolf.com', SITE_ORIGINS: 'https://gallery.ratlabgolf.com', DELIVERY_MODE: 'owner', DISPATCH_ENABLED: '0', COMBINED_ALERTS: '1' };
const MEMBERS = { DELIVERY_MODE: 'members', MEMBER_DELIVERY_APPROVED: 'approved by owner 2026-12-09', DISPATCH_ENABLED: '1' };
async function setup(env = HELD) {
  const r = rig({ env: { ...env } }); await users(r, [['ratlab', true], ['m1', true]]);
  r.o = await addSub(r, 'ratlab', true); r.m = await addSub(r, 'm1', false);
  await r.w.s.put('sess:' + await sha('tok-owner'), { u: 'ratlab', name: 'ratlab', owner: true, exp: T0 + 1e9 });
  r.http = (path, body) => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method: 'POST', headers: { Authorization: 'Bearer tok-owner', 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })).then(x => x.json());
  r.to = () => { const c = { owner: 0, member: 0, other: 0 }; for (const p of r.pushes) c[p.url === r.o.endpoint ? 'owner' : p.url === r.m.endpoint ? 'member' : 'other']++; r.pushes.length = 0; return c; };
  return r;
}
await test('held: a TEST warning reaches the owner device exactly once, never the member; reported pushed', async () => {
  const r = await setup();
  try { assert.equal((await r.w.killState()).on, true, 'held');
    const m = await monitorWarning(r.w, 'denial', { test: true }); await r.w.dispatch();
    assert.deepEqual(r.to(), { owner: 1, member: 0, other: 0 }); assert.equal(m.pushed, true); assert.equal(m.held, false);
  } finally { r.restore(); }
});
await test('held: a REAL warning is not sent and is reported pushed:false, held:true (no false "pushed")', async () => {
  const r = await setup();
  try { const m = await monitorWarning(r.w, 'cap-80', {}); await r.w.dispatch();
    assert.deepEqual(r.to(), { owner: 0, member: 0, other: 0 }); assert.deepEqual([m.queued, m.pushed, m.held], [true, false, true]);
  } finally { r.restore(); }
});
await test('Stop all alerts on (sending on): TEST warning still owner-only; real warning held', async () => {
  const r = await setup({ ...HELD, ...MEMBERS });
  try { await r.http('/admin/kill', { on: true });
    await monitorWarning(r.w, 'denial', { test: true }); await monitorWarning(r.w, 'fly-unreachable', {}); await r.w.dispatch();
    assert.deepEqual(r.to(), { owner: 1, member: 0, other: 0 });
  } finally { r.restore(); }
});
await test('clear-tests: pending synthetic items are removed before member delivery; genuine items stay; a leftover never reaches a member', async () => {
  const r = await setup();
  try {
    // queue (without dispatching) a TEST warning, an owner test and a genuine member item while held
    await r.w.tx(async t => { const ob = (await t.get(r.w.k('outbox'))) || [];
      ob.push({ id: 'warn:test:denial:1', kind: 'info', level: 'info', del: {}, created: T0, at: T0, expires: T0 + 9e5, audience: 'owner', killExempt: 'owner-test', title: 't' });
      ob.push({ id: 'test:1', kind: 'test', level: 'test', del: {}, created: T0, at: T0, expires: T0 + 9e5, audience: 'owner', title: 't' });
      ob.push({ id: 'G:live', kind: 'live', level: 'live', del: {}, created: T0, at: T0, expires: T0 + 9e5, audience: 'members', title: 'real' });
      await t.put(r.w.k('outbox'), ob); });
    const c = await r.http('/admin/clear-tests'); assert.equal(c.cleared, 2);
    const ids = ((await r.w.s.get(r.w.k('outbox'))) || []).map(i => i.id); assert.deepEqual(ids, ['G:live']);
    assert.equal((await r.http('/admin/clear-tests')).cleared, 0, 'idempotent');
  } finally { r.restore(); }
});
await test('switching held -> members: an owner-test item still pending reaches only the owner', async () => {
  const r = await setup();
  try { await r.w.tx(async t => { const ob = (await t.get(r.w.k('outbox'))) || [];
      ob.push({ id: 'warn:test:denial:2', kind: 'info', level: 'info', del: {}, created: T0, at: T0, expires: T0 + 9e5, audience: 'owner', killExempt: 'owner-test', title: 't' }); await t.put(r.w.k('outbox'), ob); });
    Object.assign(r.w.env, MEMBERS); await r.w.dispatch();
    assert.equal(r.to().member, 0);
  } finally { r.restore(); }
});
done();
