// Unexpected product discovery, notifier side: permanent history, new / newly-available / restock, push + owner email.
// Run: node --import ./test/test-env.mjs test/discovery.test.mjs   (offline; fake email binding and push service)
import assert from 'node:assert/strict';
import { T0, K, sha, test, done, rig, addSub, users } from './rig.mjs';
import { signedHeaders } from '../src/combined.js';

const SYN = '1000000000000000001', KEY = 'k'.repeat(40);
const STAGING = { DEPLOY_ENV: 'staging', DELIVERY_MODE: 'owner', PUBLIC_API_ORIGIN: 'https://staging-api.ratlabgolf.com', SITE_ORIGINS: 'https://ratlab-gallery-staging.pages.dev',
  DISCORD_SOURCE: 'synthetic', DISCORD_CHANNEL_ID: SYN, DISCORD_AUTH_MODE: 'bot', DISPATCH_ENABLED: '1', COMBINED_ALERTS: '1', SIGNAL_KEY: KEY, EMAIL_FROM: 'alerts@ratlabgolf.com' };
const http = r => (path, body, t, method = 'POST') => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })).then(x => x.json().then(j => ({ st: x.status, j })));
let nonce = 0;
async function signal(r, body) {
  const b = JSON.stringify({ v: 1, nonce: 'd' + String(++nonce).padStart(8, '0'), source: 'direct', monitor: { session: 's1' }, ...body });
  const res = await r.w.fetch(new Request('https://api/signal', { method: 'POST', headers: await signedHeaders(KEY, b), body: b }));
  return { st: res.status, j: await res.json() };
}
const H25 = { id: '24001', name: 'Super Select H25 Newport 2', url: 'https://www.scottycameron.com/store/gallery-putters/h25-newport-2/', price: '$650.00', category: 'putters' };
async function drig(env = {}, mail = {}) {
  const r = rig({ env: {} });
  r.mails = []; r.mailFail = mail.fail || 0; r.mailCode = mail.code || 'E_DELIVERY_FAILED';
  r.w.env = { ...STAGING, EMAIL: { send: async m => { if (r.mailFail > 0) { r.mailFail--; const e = new Error('fail'); e.code = r.mailCode; throw e; } r.mails.push(m); return { messageId: 'msg-' + r.mails.length }; } }, ...env };
  delete r.w.discord; delete r.w.channels;
  await r.w.s.put('sess:' + await sha('tok-owner'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 });
  await users(r, [['m1', true]]); await addSub(r, 'ratlab', true); await addSub(r, 'm1', false);
  if (mail.to !== null) await http(r)('/admin/email', { to: mail.to || 'owner@example.com' }, 'tok-owner');
  return r;
}
const outbox = r => r.data.get(K('outbox')) || [];

await test('new product link (not yet buyable) -> one owner push "New product spotted" + owner email with the direct link; seen again -> nothing', async () => {
  const r = await drig();
  try {
    const a = await signal(r, { level: 'discovered', productIds: [H25.id], products: [{ ...H25, state: 'listed' }], path: '/store/gallery-putters/' });
    assert.equal(a.st, 200, JSON.stringify(a.j)); assert.deepEqual(a.j.events, [{ type: 'new-product', id: H25.id }]); assert.equal(a.j.discovery, true);
    assert.equal(outbox(r).length, 1, 'one item'); assert.match(outbox(r)[0].title, /New product spotted/); assert.equal(outbox(r)[0].audience, 'owner'); assert.equal(outbox(r)[0].link, H25.url);
    assert.equal(r.mails.length, 1, 'mail: ' + JSON.stringify(r.data.get(K('emailLog')))); assert.match(r.mails[0].subject, /New product: Super Select H25/); assert.ok(r.mails[0].html.includes(`<a href="${H25.url}">`)); assert.equal(r.mails[0].to, 'owner@example.com');
    await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'owner device only');
    r.setNow(T0 + 60000); const b = await signal(r, { level: 'discovered', productIds: [H25.id], products: [{ ...H25, state: 'listed' }] });
    assert.deepEqual(b.j.events, []); assert.equal(b.j.discovery, false); await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'no second push'); assert.equal(r.mails.length, 1, 'still one mail');
  } finally { r.restore(); }
});
await test('lifecycle: listed -> available = "Now available"; sold out -> nothing; back -> "Restock"; same restock again -> nothing; every change kept in permanent history', async () => {
  const r = await drig();
  try {
    await signal(r, { level: 'discovered', productIds: [H25.id], products: [{ ...H25, state: 'listed' }] });
    r.setNow(T0 + 600e3); const a = await signal(r, { level: 'available', productIds: [H25.id], products: [{ ...H25, state: 'available' }] });
    assert.deepEqual(a.j.events, [{ type: 'newly-available', id: H25.id }]); assert.equal(a.j.sent, true); assert.match(outbox(r).at(-1).title, /Now available/);
    r.setNow(T0 + 900e3); const u = await signal(r, { level: 'unavailable', productIds: [H25.id], products: [{ ...H25, state: 'unavailable' }] }); assert.deepEqual(u.j.events, []);
    r.setNow(T0 + 3600e3); const s = await signal(r, { level: 'available', productIds: [H25.id], products: [{ ...H25, price: '$675.00', state: 'available' }] });
    assert.deepEqual(s.j.events, [{ type: 'restock', id: H25.id }]); assert.match(outbox(r).at(-1).title, /Restock/);
    r.setNow(T0 + 3700e3); assert.deepEqual((await signal(r, { level: 'available', productIds: [H25.id], products: [{ ...H25, state: 'available' }] })).j.events, []);
    assert.deepEqual(r.mails.map(m => m.subject.split(':')[1].trim()), ['New product', 'Now available', 'Restock']);
    assert.ok(true, 'mails ok');
    const p = (await http(r)('/admin/products', null, 'tok-owner', 'GET')).j.products.find(x => x.id === H25.id);
    assert.equal(p.firstSeenAt, T0); assert.equal(p.firstAvailableAt, T0 + 600e3); assert.ok(p.changes.some(c => c.price === '$675.00'), 'price at restock recorded'); assert.equal(p.url, H25.url);
    assert.deepEqual(p.changes.map(c => c.state), ['available', 'available', 'unavailable', 'available', 'listed']); assert.equal(p.changes[0].price, '$650.00', 'price change recorded, not alerted');
  } finally { r.restore(); }
});
// Dec 9 (GPT lottery rev 3 review): a first available signal with no prior state is no longer called "new product";
// it is "Now available", still ONE alert, still delivered to members as an ordinary release, with the product link.
await test('first sighting already buyable (no prior state): one member alert "Now available", not two, not "new product"', async () => {
  const r = await drig();
  try {
    const a = await signal(r, { level: 'available', productIds: [H25.id], products: [{ ...H25, state: 'available' }] });
    assert.deepEqual(a.j.events, [{ type: 'newly-available', id: H25.id }]); assert.equal(a.j.sent, true);
    assert.equal(outbox(r).length, 1); assert.match(outbox(r)[0].title, /Now available/); assert.doesNotMatch(outbox(r)[0].title, /New product/);
    assert.equal(outbox(r)[0].audience, 'members'); assert.equal(r.mails.length, 1);
  } finally { r.restore(); }
});
await test('monitor sequence "discovered" then "available" for the same new product: owner discovery, then ONE release alert (no double push)', async () => {
  const r = await drig();
  try {
    await signal(r, { level: 'discovered', productIds: [H25.id], products: [{ ...H25, state: 'listed' }] });
    assert.equal(outbox(r).length, 1); assert.match(outbox(r)[0].title, /New product spotted/); assert.equal(outbox(r)[0].audience, 'owner');
    r.setNow(T0 + 60000);
    const a = await signal(r, { level: 'available', productIds: [H25.id], products: [{ ...H25, state: 'available', prevState: 'listed' }] });
    assert.deepEqual(a.j.events, [{ type: 'newly-available', id: H25.id }]); assert.equal(outbox(r).length, 2);
    assert.match(outbox(r)[1].title, /Now available/); assert.equal(outbox(r)[1].audience, 'members');
    r.setNow(T0 + 80000);
    const b = await signal(r, { level: 'available', productIds: [H25.id], products: [{ ...H25, state: 'available', prevState: 'available' }] });
    assert.deepEqual(b.j.events || [], []); assert.equal(outbox(r).length, 2, 'no second release push');
  } finally { r.restore(); }
});
await test('Discord already alerted the release: no second push, but the email still carries the product details', async () => {
  const r = await drig();
  try {
    assert.equal((await http(r)('/admin/synthetic', { run: true }, 'tok-owner')).st, 200); const n = outbox(r).length;
    r.setNow(T0 + 20000); const a = await signal(r, { level: 'available', productIds: [H25.id], products: [{ ...H25, state: 'available' }] });
    assert.equal(a.j.duplicateOf, 'discord'); assert.equal(outbox(r).length, n, 'no second push'); assert.equal(r.mails.length, 1);
  } finally { r.restore(); }
});
await test('sweep finds (outside the window) alert the owner, labelled as possibly up to 2 h old', async () => {
  const r = await drig();
  try {
    await signal(r, { level: 'discovered', productIds: [H25.id], products: [{ ...H25, state: 'listed' }], sweep: true, atStart: true });
    assert.match(outbox(r)[0].title, /2-hourly sweep/); assert.match(r.mails[0].text, /up to 2 hours earlier/);
  } finally { r.restore(); }
});
await test('email failures: logged with the provider code, retried with back-off, health warns; the push is unaffected', async () => {
  const r = await drig({}, { fail: 2, code: 'E_SENDER_DOMAIN_NOT_AVAILABLE' });
  try {
    await signal(r, { level: 'discovered', productIds: [H25.id], products: [{ ...H25, state: 'listed' }] });
    assert.equal(r.mails.length, 0); let log = r.data.get(K('emailLog')); assert.equal(log[0].ok, false); assert.equal(log[0].code, 'E_SENDER_DOMAIN_NOT_AVAILABLE');
    let h = (await http(r)('/admin/health', null, 'tok-owner', 'GET')).j; assert.ok(h.warnings.some(x => /Owner email failed: E_SENDER_DOMAIN_NOT_AVAILABLE/.test(x)), JSON.stringify(h.warnings));
    await r.w.dispatch(); assert.equal(r.pushes.length, 1, 'push still sent');
    r.setNow(T0 + 30000); await r.w.fetch(new Request('https://do/kick')); assert.equal(r.mails.length, 0, 'not before the back-off');
    r.setNow(T0 + 61000); await r.w.fetch(new Request('https://do/kick')); assert.equal(r.mails.length, 0, 'second failure');
    r.setNow(T0 + 61000 + 300001); await r.w.fetch(new Request('https://do/kick')); assert.equal(r.mails.length, 1, 'third try delivers');
    log = r.data.get(K('emailLog')); assert.equal(log[0].ok, true); assert.equal(log.length, 3);
    h = (await http(r)('/admin/health', null, 'tok-owner', 'GET')).j; assert.ok(!h.warnings.some(x => /Owner email failed/.test(x)));
  } finally { r.restore(); }
});
await test('email not configured (no binding / no address): health says so, attempts are logged as NOT_CONFIGURED, push still works', async () => {
  const r = await drig({ EMAIL: undefined }, { to: null });
  try {
    await signal(r, { level: 'discovered', productIds: [H25.id], products: [{ ...H25, state: 'listed' }] });
    assert.match(r.data.get(K('emailLog'))[0].code, /^NOT_CONFIGURED: email binding missing/);
    const h = (await http(r)('/admin/health', null, 'tok-owner', 'GET')).j; assert.ok(h.warnings.some(x => /Owner email is not ready: Cloudflare email sending is not connected/.test(x)));
    assert.equal(outbox(r).length, 1);
  } finally { r.restore(); }
});
await test('owner email settings: address validated and masked; test email reports success or the provider code', async () => {
  const r = await drig({}, { to: null });
  try {
    assert.equal((await http(r)('/admin/email', { to: 'not-an-email' }, 'tok-owner')).st, 400);
    assert.equal((await http(r)('/admin/email', { to: 'owner@example.com' }, 'tok-owner')).st, 200);
    const g = (await http(r)('/admin/email', null, 'tok-owner', 'GET')).j; assert.equal(g.to, 'o…@example.com'); assert.equal(g.ready, true);
    const t = (await http(r)('/admin/email', { test: true }, 'tok-owner')).j; assert.equal(t.ok, true); assert.equal(r.mails.length, 1); assert.ok(r.mails[0].html.includes('<a href="https://www.scottycameron.com/store/">'));
    r.mailFail = 1; r.mailCode = 'E_RECIPIENT_PLAN_RESTRICTED'; const t2 = (await http(r)('/admin/email', { test: true }, 'tok-owner')).j; assert.equal(t2.ok, false); assert.equal(t2.last.code, 'E_RECIPIENT_PLAN_RESTRICTED');
  } finally { r.restore(); }
});
await test('product links outside scottycameron.com are dropped; ids are validated; history is per product key', async () => {
  const r = await drig();
  try {
    await signal(r, { level: 'discovered', productIds: ['x1'], products: [{ id: 'x1', name: 'X', url: 'https://evil.example/x', state: 'listed' }, { id: '../../bad', name: 'Y', state: 'listed' }] });
    const p = r.data.get(K('prod:x1')); assert.equal(p.url, null); assert.equal(r.data.get(K('prod:../../bad')), undefined); assert.deepEqual(r.data.get(K('prodIndex')), ['x1']);
    assert.ok(!r.mails[0].html.includes('evil.example'));
  } finally { r.restore(); }
});
await test('test:true signals alert (marked TEST) but never enter the permanent history; earlier wiring tests (id "0", "test-…") are purged once', async () => {
  const r = await drig();
  try {
    await r.w.s.put(K('prod:0'), { id: '0', name: 'x' }); await r.w.s.put(K('prod:24001'), { id: '24001', name: 'H25' }); await r.w.s.put(K('prodIndex'), ['0', '24001']);
    const a = await signal(r, { test: true, level: 'discovered', productIds: ['test-1'], products: [{ id: 'test-1', name: 'RatLab TEST discovery (not a real product)', state: 'listed' }] });
    assert.deepEqual(a.j.events, [{ type: 'new-product', id: 'test-1' }]); assert.match(outbox(r)[0].title, /^🧪 TEST/); assert.match(r.mails[0].subject, /^TEST /);
    assert.deepEqual(r.data.get(K('prodIndex')), ['24001'], 'permanent history: test and id "0" gone, real kept'); assert.equal(r.data.get(K('prod:0')), undefined);
    assert.deepEqual(r.data.get(K('tprodIndex')), ['test-1']); assert.equal(r.data.get(K('prod:test-1')), undefined);
    const again = await signal(r, { test: true, level: 'discovered', productIds: ['test-1'], products: [{ id: 'test-1', name: 'T', state: 'listed' }] });
    assert.deepEqual(again.j.events, [], 'tests dedupe too');
  } finally { r.restore(); }
});
await test('Dec 9 Quarter-Zip: an unseen id the monitor already knew (prevState set) is NOT a new product; a real discovery (prevState null) still is', async () => {
  const r = await drig();
  try {
    const qz = { id: '21823', name: 'Scotty Bulldog Quarter-Zip', price: '$155.00', category: 'apparel', state: 'unavailable', prevState: 'available' };
    const a = await signal(r, { level: 'unavailable', productIds: ['21823'], products: [qz], path: '/store/apparel/' });
    assert.equal(a.st, 200); assert.deepEqual(a.j.events || [], [], 'known product going sold out: no event'); assert.ok(!outbox(r).some(o => /New product/.test(o.title || '')), 'no "New product" push');
    const b = await signal(r, { level: 'unavailable', productIds: ['23130'], products: [{ id: '23130', name: 'X', state: 'unavailable', prevState: 'listed' }] });
    assert.deepEqual(b.j.events || [], [], 'known listed product: not "new"');
    // later restock of the seeded product is classified as a restock (owner-only discovery event, never "new")
    r.setNow(T0 + 600000); const c = await signal(r, { level: 'available', productIds: ['21823'], products: [{ ...qz, state: 'available', prevState: 'unavailable' }] });
    assert.deepEqual((c.j.events || []).map(e => e.type), ['restock']);
    const d = await signal(r, { level: 'discovered', productIds: ['99001'], products: [{ id: '99001', name: 'Brand new', state: 'listed', prevState: null }] });
    assert.deepEqual((d.j.events || []).map(e => e.type), ['new-product'], 'genuinely new still alerts the owner');
  } finally { r.restore(); }
});
done();
