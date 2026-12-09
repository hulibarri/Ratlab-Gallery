// Silent seeding of the product history from the store monitor's accepted baseline (Vincent, Dec 9 21:13 UTC; GPT rev 3 review).
// Run: node --import ./test/test-env.mjs test/seed.test.mjs
import assert from 'node:assert/strict';
import { T0, K, sha, test, done, rig, addSub, users } from './rig.mjs';
import { signedHeaders } from '../src/combined.js';
import { mergeBaseline } from '../src/products.js';

const KEY = 'k'.repeat(40), OKEY = 'o'.repeat(40);
const ENV = { DEPLOY_ENV: 'production', DELIVERY_MODE: 'members', MEMBER_DELIVERY_APPROVED: '1', PUBLIC_API_ORIGIN: 'https://api.ratlabgolf.com', SITE_ORIGINS: 'https://gallery.ratlabgolf.com',
  DISCORD_SOURCE: 'none', DISPATCH_ENABLED: '1', COMBINED_ALERTS: '1', SIGNAL_KEY: KEY, EMAIL_FROM: 'alerts@ratlabgolf.com', ORCH_URL: 'https://sc-orch.ratlabgolf.com', ORCH_KEY: OKEY };
const http = r => (path, body, t, method = 'POST') => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })).then(x => x.json().then(j => ({ st: x.status, j })));
let nonce = 0;
async function signal(r, body) {
  const b = JSON.stringify({ v: 1, nonce: 's' + String(++nonce).padStart(8, '0'), source: 'direct', monitor: { session: 's1' }, ...body });
  const res = await r.w.fetch(new Request('https://api/signal', { method: 'POST', headers: await signedHeaders(KEY, b), body: b }));
  return { st: res.status, j: await res.json() };
}
const ACC = '/store/accessories/', APP = '/store/apparel/', STORE = '/store/';
const BASE = { [APP]: { 21823: 'sold-out', 21824: 'available' }, [ACC]: { 23130: 'sold-out', 23131: 'coming-soon', 23132: 'available' }, [STORE]: { 23132: 'sold-out', 0: 'available', 'test-1': 'available' } };
async function srig(orchReply) {
  const r = rig({ env: {} });
  r.mails = []; r.orchCalls = [];
  r.w.env = { ...ENV, EMAIL: { send: async m => { r.mails.push(m); return { messageId: 'm' } } } };
  delete r.w.discord; delete r.w.channels;
  const eg = r.w.egress && r.w.egress.bind(r.w);
  r.w.egress = async (url, init) => { if (String(url).startsWith('https://sc-orch.ratlabgolf.com/')) { r.orchCalls.push(new URL(url).pathname); return new Response(JSON.stringify(orchReply ? orchReply(new URL(url).pathname) : { ok: true }), { status: 200 }); } return eg(url, init); };
  await r.w.s.put('sess:' + await sha('tok-owner'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 });
  await users(r, [['m1', true]]); await addSub(r, 'ratlab', true); await addSub(r, 'm1', false);
  await http(r)('/admin/email', { to: 'owner@example.com' }, 'tok-owner');
  return r;
}
const outbox = r => r.data.get(K('outbox')) || [];
const prod = (r, id) => r.data.get(K('prod:' + id));
const sideEffects = r => JSON.stringify(['outbox', 'emailQueue', 'merge', 'signals', 'releases', 'drawings'].map(n => r.data.get(K(n)) || null));

await test('merge: duplicate ids across pages with conflicting states become "unknown"; wiring tests and bad ids are dropped', async () => {
  const m = Object.fromEntries(mergeBaseline(BASE).map(x => [x.id, x]));
  assert.equal(m['23132'].state, 'unknown'); assert.equal(m['23132'].conflict, true); assert.equal(m['23132'].everAvailable, true);
  assert.equal(m['21823'].state, 'unavailable'); assert.equal(m['23131'].state, 'listed'); assert.ok(!m['0'] && !m['test-1']);
});
await test('dry run: counts only, writes nothing; apply: insert-only, no push, no email, no release/merger state, provenance kept, no invented names or dates', async () => {
  const r = await srig();
  try {
    const before = sideEffects(r);
    const d = await http(r)('/admin/seed-products', { baseline: BASE }, 'tok-owner');
    assert.equal(d.st, 200); assert.equal(d.j.dryRun, true); assert.equal(d.j.counts.baselineIds, 5); assert.equal(d.j.counts.inserted, 5); assert.equal(prod(r, '21823'), undefined, 'dry run wrote nothing');
    const a = await http(r)('/admin/seed-products', { baseline: BASE, dryRun: false }, 'tok-owner');
    assert.equal(a.j.counts.inserted, 5); assert.equal(sideEffects(r), before, 'no outbox, email, merge or release side effects'); assert.equal(r.mails.length, 0);
    const q = prod(r, '21823'); assert.equal(q.state, 'unavailable'); assert.equal(q.name, null); assert.equal(q.firstSeenAt, null); assert.equal(q.firstAvailableAt, null); assert.ok(q.seededAt); assert.match(q.seedSource, /request/);
    assert.equal(r.data.get(K('prodSeedLog'))[0].inserted.length, 5);
    const again = await http(r)('/admin/seed-products', { baseline: BASE, dryRun: false }, 'tok-owner');
    assert.equal(again.j.counts.inserted, 0); assert.equal(again.j.counts.existing, 5, 'idempotent');
  } finally { r.restore(); }
});
await test('never overwrites newer history: a product already recorded keeps its own state and changes', async () => {
  const r = await srig();
  try {
    await signal(r, { level: 'available', productIds: ['21824'], products: [{ id: '21824', name: 'Polo', url: 'https://www.scottycameron.com/store/apparel/polo/', state: 'available', prevState: 'available' }] });
    const mine = JSON.stringify(prod(r, '21824'));
    const a = await http(r)('/admin/seed-products', { baseline: { [APP]: { 21824: 'sold-out' } }, dryRun: false }, 'tok-owner');
    assert.equal(a.j.counts.existing, 1); assert.equal(JSON.stringify(prod(r, '21824')), mine);
  } finally { r.restore(); }
});
await test('after seeding: the Quarter-Zip seen sold out is silent; sold out -> available reaches members as a Restock; a coming-soon product becoming available reaches members', async () => {
  const r = await srig();
  try {
    await http(r)('/admin/seed-products', { baseline: BASE, dryRun: false }, 'tok-owner');
    const QZ = { id: '21823', name: 'Scotty Bulldog Quarter-Zip', url: 'https://www.scottycameron.com/store/apparel/qz/', price: '$150.00' };
    const s = await signal(r, { level: 'unavailable', productIds: ['21823'], products: [{ ...QZ, state: 'unavailable' }] });
    assert.deepEqual(s.j.events || [], []); assert.equal(outbox(r).length, 0); assert.equal(prod(r, '21823').name, QZ.name, 'real name filled from the monitor');
    r.setNow(T0 + 60000);
    const a = await signal(r, { level: 'available', productIds: ['21823'], products: [{ ...QZ, state: 'available', prevState: 'sold-out' }] });
    assert.deepEqual(a.j.events, [{ type: 'restock', id: '21823' }]); assert.equal(outbox(r).at(-1).audience, 'members');
    r.setNow(T0 + 30 * 60000);
    const b = await signal(r, { level: 'available', productIds: ['23131'], products: [{ id: '23131', name: 'Headcover', url: 'https://www.scottycameron.com/store/accessories/hc/', state: 'available', prevState: 'coming-soon' }] });
    assert.deepEqual(b.j.events, [{ type: 'newly-available', id: '23131' }]); assert.equal(outbox(r).at(-1).audience, 'members');
  } finally { r.restore(); }
});
await test('conflicting seeded state ("unknown"): the next signal\'s prevState decides (sold out -> available = Restock to members)', async () => {
  const r = await srig();
  try {
    await http(r)('/admin/seed-products', { baseline: BASE, dryRun: false }, 'tok-owner');
    const a = await signal(r, { level: 'available', productIds: ['23132'], products: [{ id: '23132', name: 'Pivot Tool', url: 'https://www.scottycameron.com/store/accessories/pt/', state: 'available', prevState: 'sold-out' }] });
    assert.deepEqual(a.j.events, [{ type: 'restock', id: '23132' }]); assert.equal(outbox(r).at(-1).audience, 'members');
  } finally { r.restore(); }
});
await test('annotate marks the two misclassified alerts without touching raw history; nothing is replayed', async () => {
  const r = await srig();
  try {
    await signal(r, { level: 'unavailable', productIds: ['21823'], products: [{ id: '21823', name: 'Quarter-Zip', url: 'https://www.scottycameron.com/store/apparel/qz/', state: 'unavailable' }] });
    const raw = prod(r, '21823'), n = outbox(r).length, m = r.mails.length;
    const a = await http(r)('/admin/seed-products', { baseline: BASE, dryRun: false, annotate: [{ id: '21823', note: 'Dec 9 21:02 UTC false New product spotted (owner only)' }, { id: '99999' }] }, 'tok-owner');
    assert.deepEqual(a.j.annotate.map(x => x.ok), [true, false]);
    const after = prod(r, '21823'); assert.equal(after.annotations[0].kind, 'misclassified'); assert.deepEqual({ ...after, annotations: undefined }, { ...raw, annotations: undefined });
    assert.equal(outbox(r).length, n); assert.equal(r.mails.length, m);
  } finally { r.restore(); }
});
await test('baseline read from the orchestrator (signed GET /baseline) when none is posted; owner only', async () => {
  const r = await srig(p => p === '/baseline' ? { ok: true, baseline: BASE, updatedAt: T0 } : { ok: true });
  try {
    const d = await http(r)('/admin/seed-products', { dryRun: false }, 'tok-owner');
    assert.equal(d.j.counts.inserted, 5); assert.deepEqual(r.orchCalls, ['/baseline']); assert.match(prod(r, '21823').seedSource, /orchestrator/);
    const x = await http(r)('/admin/seed-products', { baseline: BASE }, 'nobody'); assert.ok(x.st === 401 || x.st === 403);
  } finally { r.restore(); }
});
done();
