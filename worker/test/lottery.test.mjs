// Wednesday Gallery lottery putters (v4.4, Dec 9 2026): category, one notification per drawing, lifecycle, history,
// account-level preferences enforced on the server, routing and separation from merchandise.
// Run: node --import ./test/test-env.mjs test/lottery.test.mjs   (offline; production-like members mode, fake push service)
import assert from 'node:assert/strict';
import { T0, K, sha, test, done, rig, addSub, users, msg } from './rig.mjs';
import { signedHeaders } from '../src/combined.js';
import { lotteryBody, LOTTERY_TITLE } from '../src/lottery.js';

const KEY = 'k'.repeat(40);
const PROD = { DEPLOY_ENV: 'production', DELIVERY_MODE: 'members', MEMBER_DELIVERY_APPROVED: 'approved by owner 2026-12-09', PUBLIC_API_ORIGIN: 'https://api.ratlabgolf.com',
  SITE_ORIGINS: 'https://gallery.ratlabgolf.com', DISPATCH_ENABLED: '1', COMBINED_ALERTS: '1', SIGNAL_KEY: KEY, ENGINE_CANDIDATE: 'A' };
const G = '/store/gallery-putters/';
const PUTTERS = [['23301', 'Gallery Test Newport 2', '$1,250.00'], ['23302', 'Gallery Test Fastback', '$1,100.00'], ['23303', 'Gallery Test Squareback', '$1,150.00']]
  .map(([id, name, price]) => ({ id, name, price, url: `https://www.scottycameron.com/store/${name.toLowerCase().replace(/ /g, '-')}`, image: `https://www.scottycameron.com/store/content/images/gallery/${id}.jpg`, category: 'gallery-putters' }));
let nonce = 0;
async function post(r, path, obj) {
  const b = JSON.stringify({ v: 1, nonce: 'l' + String(++nonce).padStart(8, '0'), ...obj });
  const res = await r.w.fetch(new Request('https://api' + path, { method: 'POST', headers: await signedHeaders(KEY, b, Date.now(), { method: 'POST', path }), body: b }));
  return { st: res.status, j: await res.json() };
}
const http = r => (path, body, t, method = 'POST') => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })).then(x => x.json().then(j => ({ st: x.status, j })));
async function lrig(env = {}) {
  const r = rig({ env: { ...PROD, ...env } });
  for (const [tok, u, owner] of [['tok-owner', 'ratlab', true], ['tok-m1', 'm1', false], ['tok-m2', 'm2', false], ['tok-m3', 'm3', false]])
    await r.w.s.put('sess:' + await sha(tok), { u, name: u, owner, exp: T0 + 1e9 });
  // Vincent (owner) + two Vault members with a phone each; m3 has Vault but never activated push (no device).
  await users(r, [['ratlab', true], ['m1', true], ['m2', true], ['m3', true], ['novault', false]]);
  r.dev = {};
  for (const [u, owner] of [['ratlab', true], ['m1', false], ['m2', false], ['novault', false]]) r.dev[(await addSub(r, u, owner)).endpoint] = u;
  r.who = () => { const c = {}; for (const p of r.pushes) { const u = r.dev[p.url]; if (u) c[u] = (c[u] || 0) + 1; } r.pushes.length = 0; return c; };
  r.outbox = () => r.data.get(K('outbox')) || [];
  await r.w.migrate(); r.discord.main = []; await r.w.poll();
  return r;
}
const drawing = (ids, extra = {}) => ({ source: 'direct', level: 'drawing', productIds: ids, path: G, observedAt: Date.now(), monitor: { session: 's-wed' },
  products: PUTTERS.filter(p => ids.includes(p.id)).map(p => ({ ...p, state: 'drawing', prevState: null })), drawing: { pageCount: ids.length, closes: null }, ...extra });
const feed = (r, tok = 'tok-m1') => http(r)('/feed', null, tok, 'GET').then(x => x.j);
const lastItem = r => r.outbox().filter(o => o.cat === 'lottery').at(-1);

await test('Dec 9 replay: 3 Gallery putters open for entries -> ONE notification to every eligible member, exact title, verified count, no invented deadline', async () => {
  const r = await lrig();
  try {
    const a = await post(r, '/signal', drawing(['23301', '23302', '23303']));
    assert.equal(a.st, 200, JSON.stringify(a.j)); assert.equal(a.j.sent, true); assert.equal(a.j.lotteryStatus, 'open');
    const it = lastItem(r);
    assert.equal(it.title, '🎰 Wednesday Lottery Putters Dropped!'); assert.equal(it.title, LOTTERY_TITLE);
    assert.equal(it.body, 'Three new Gallery putters are live. Enter the drawing now.');
    assert.equal(it.audience, 'members'); assert.equal(it.cat, 'lottery'); assert.match(it.url, /^\/\?lot=lot-.+#watch$/);
    await r.w.dispatch();
    assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 }, 'owner + both members with devices; never the account without Vault; m3 has no device');
    const pl = r.payloads.at(-1); assert.equal(pl.title, LOTTERY_TITLE); assert.match(pl.url, /^\/\?lot=/, 'tap opens the drawing in the Vault release history');
    const f = await feed(r);
    const L = f.releases.find(x => x.category === 'wednesday-lottery');
    assert.equal(L.status, 'open'); assert.equal(L.count, 3); assert.equal(L.closesAt, null);
    assert.deepEqual(L.products.map(x => [x.name, x.price, x.state]), PUTTERS.map(x => [x.name, x.price, 'drawing']));
    assert.equal(L.products[0].image, PUTTERS[0].image); assert.equal(L.products[0].url, PUTTERS[0].url);
  } finally { r.restore(); }
});
await test('verified deadline from the store -> "Enter the drawing before 12:30 PM ET."; an impossible deadline is ignored', async () => {
  const r = await lrig();
  try {
    await post(r, '/signal', drawing(['23301', '23302', '23303'], { drawing: { pageCount: 3, closes: { at: Date.now() + 3600e3 - ((Date.now()) % 60000), text: 'Drawing closes 12/9 at 12:30 PM ET', source: 'catalog' } } }));
    assert.match(lastItem(r).body, /^Three new Gallery putters are live\. Enter the drawing before \d{1,2}:\d{2} (AM|PM) ET\.$/);
    assert.equal(lotteryBody(3, Date.parse('2026-12-09T17:30:00Z')), 'Three new Gallery putters are live. Enter the drawing before 12:30 PM ET.');
    assert.equal(lotteryBody(1, null), 'One new Gallery putter is live. Enter the drawing now.');
    assert.equal(lotteryBody(null, null), 'New Gallery putters are live. Enter the drawing now.');
    const r2 = await lrig();
    try { await post(r2, '/signal', drawing(['23301'], { drawing: { pageCount: 1, closes: { at: Date.now() - 60000, text: 'x', source: 'catalog' } } })); assert.equal(lastItem(r2).body, 'One new Gallery putter is live. Enter the drawing now.'); }
    finally { r2.restore(); }
  } finally { r.restore(); }
});
await test('one notification per drawing: exact retry = duplicate; staggered putters and a second read join the same drawing', async () => {
  const r = await lrig();
  try {
    const s1 = drawing(['23301'], { eventId: 'evt-lot-000001' });
    await post(r, '/signal', s1); await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 });
    assert.equal((await post(r, '/signal', s1)).j.duplicate, true);
    r.setNow(T0 + 180e3);
    const b = await post(r, '/signal', drawing(['23302', '23303'], { drawing: { pageCount: 3, closes: null } }));
    assert.equal(b.j.sent, false); await r.w.dispatch(); assert.deepEqual(r.who(), {});
    r.setNow(T0 + 360e3);
    await post(r, '/signal', drawing(['23301', '23302', '23303'])); await r.w.dispatch(); assert.deepEqual(r.who(), {});
    const L = (await feed(r)).releases.filter(x => x.category === 'wednesday-lottery');
    assert.equal(L.length, 1); assert.equal(L[0].count, 3); assert.equal(L[0].products.length, 3);
  } finally { r.restore(); }
});
await test('lifecycle: Coming Soon (upcoming, record-only, owner discovery notice) -> Enter to Buy (members) -> closed; history kept; next Wednesday is a new drawing', async () => {
  const r = await lrig();
  try {
    const up = await post(r, '/signal', { source: 'direct', level: 'discovered', path: G, observedAt: Date.now(), productIds: ['23301', '23302', '23303'],
      products: PUTTERS.map(p => ({ ...p, state: 'coming-soon', prevState: null })) });
    assert.equal(up.j.lotteryStatus, 'upcoming'); assert.equal(up.j.sent, false);
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1 }, 'owner discovery notice only');
    r.setNow(T0 + 30 * 60e3);
    await post(r, '/signal', drawing(['23301', '23302', '23303'], { products: PUTTERS.map(p => ({ ...p, state: 'drawing', prevState: 'coming-soon' })) }));
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 });
    r.setNow(T0 + 90 * 60e3);
    const c = await post(r, '/signal', { source: 'direct', level: 'drawing-closed', path: G, observedAt: Date.now(), productIds: ['23301', '23302', '23303'],
      products: PUTTERS.map(p => ({ ...p, state: 'drawing-closed' })), drawing: { pageCount: 0 } });
    assert.equal(c.j.lotteryStatus, 'closed'); await r.w.dispatch(); assert.deepEqual(r.who(), {});
    let L = (await feed(r)).releases.filter(x => x.category === 'wednesday-lottery');
    assert.equal(L.length, 1); assert.equal(L[0].status, 'closed'); assert.ok(L[0].upcomingAt && L[0].openedAt && L[0].closedAt);
    assert.ok(L[0].upcomingAt < L[0].openedAt && L[0].openedAt < L[0].closedAt);
    r.setNow(T0 + 7 * 86400e3);
    const next = PUTTERS.map(p => ({ ...p, id: String(+p.id + 100), name: p.name + ' II' }));
    await post(r, '/signal', { ...drawing([]), productIds: next.map(p => p.id), products: next.map(p => ({ ...p, state: 'drawing' })), drawing: { pageCount: 3, closes: null } });
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 });
    L = (await feed(r)).releases.filter(x => x.category === 'wednesday-lottery');
    assert.deepEqual(L.map(x => x.status), ['open', 'closed'], 'closed drawing retained');
  } finally { r.restore(); }
});
await test('merchandise and lottery at the same time are separate: each member gets one of each; Discord still deduplicates the merchandise', async () => {
  const r = await lrig();
  try {
    const cover = { id: '29999', name: 'Holiday Test Headcover', price: '$95.00', url: 'https://www.scottycameron.com/store/holiday-test-headcover', category: 'accessories', state: 'available' };
    await post(r, '/signal', { source: 'direct', level: 'available', path: '/store/accessories/', observedAt: Date.now(), productIds: [cover.id], products: [cover] });
    await post(r, '/signal', drawing(['23301', '23302', '23303']));
    await r.w.dispatch();
    assert.deepEqual(r.who(), { ratlab: 2, m1: 2, m2: 2 });
    r.setNow(T0 + 40e3);
    r.discord.main = [['drop live', 'a'], ['got it 8444', 'b'], ['drop is live', 'c'], ['got the cover', 'd']].map(([c, a], i) => msg(5001 + i, Date.now() - 8000 + i * 2000, c, a));
    await r.w.poll(); await r.w.dispatch();
    assert.deepEqual(r.who(), {}, 'Discord LIVE for the same merchandise release is a duplicate');
    const titles = r.payloads.map(o => o.title);
    assert.equal(titles.filter(x => x === LOTTERY_TITLE).length, 3, 'one lottery payload per device (3 devices)');
    assert.equal(new Set(r.payloads.filter(x => x.title === LOTTERY_TITLE).map(x => x.eid)).size, 1, 'one lottery event');
  } finally { r.restore(); }
});
await test('lottery first never suppresses a merchandise drop (Discord LIVE a minute later still alerts)', async () => {
  const r = await lrig();
  try {
    await post(r, '/signal', drawing(['23301', '23302', '23303'])); await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 });
    r.setNow(T0 + 60e3);
    r.discord.main = [['drop live', 'a'], ['got it 8444', 'b'], ['drop is live', 'c'], ['got the cover', 'd']].map(([c, a], i) => msg(6001 + i, Date.now() - 8000 + i * 2000, c, a));
    await r.w.poll(); await r.w.dispatch();
    assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 });
    const m = r.payloads.filter(o => o.title !== LOTTERY_TITLE); assert.equal(m.length, 3, 'merchandise keeps its own title'); assert.match(m[0].title, /LIVE/i);
  } finally { r.restore(); }
});
await test('preferences: m1 turns lottery off -> only m1 stops getting lottery; m1 still gets merchandise; history unchanged for m1', async () => {
  const r = await lrig();
  try {
    assert.deepEqual((await feed(r)).prefs, { merch: true, lottery: true }, 'both on by default');
    const s = await http(r)('/prefs', { lottery: false }, 'tok-m1'); assert.deepEqual(s.j.prefs, { merch: true, lottery: false });
    await post(r, '/signal', drawing(['23301', '23302', '23303'])); await r.w.dispatch();
    assert.deepEqual(r.who(), { ratlab: 1, m2: 1 });
    r.setNow(T0 + 30e3);
    r.discord.main = [['drop live', 'a'], ['got it 8444', 'b'], ['drop is live', 'c'], ['got the cover', 'd']].map(([c, a], i) => msg(7001 + i, Date.now() - 8000 + i * 2000, c, a));
    await r.w.poll(); await r.w.dispatch();
    assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 }, 'merchandise unaffected');
    const L = (await feed(r, 'tok-m1')).releases.filter(x => x.category === 'wednesday-lottery'); assert.equal(L.length, 1, 'history still shows the drawing');
    assert.deepEqual((await feed(r, 'tok-m2')).prefs, { merch: true, lottery: true }, 'm2 unaffected');
  } finally { r.restore(); }
});
await test('preferences: merchandise off for m2 only; the owner can turn lottery off for his own devices; monitoring continues', async () => {
  const r = await lrig();
  try {
    await http(r)('/prefs', { merch: false }, 'tok-m2'); await http(r)('/prefs', { lottery: false }, 'tok-owner');
    const cover = { id: '29998', name: 'Holiday Test Towel', price: '$40.00', url: 'https://www.scottycameron.com/store/holiday-test-towel', category: 'accessories', state: 'available' };
    await post(r, '/signal', { source: 'direct', level: 'available', path: '/store/accessories/', observedAt: Date.now(), productIds: [cover.id], products: [cover] });
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1 });
    const d = await post(r, '/signal', drawing(['23301'])); assert.equal(d.j.sent, true, 'still detected and queued');
    await r.w.dispatch(); assert.deepEqual(r.who(), { m1: 1, m2: 1 });
    const f = await feed(r, 'tok-owner'); assert.equal(f.releases.length, 2, 'both releases in history');
  } finally { r.restore(); }
});
await test('preferences never subscribe: a Vault member with no device gets nothing; bad input refused; no Vault -> 403', async () => {
  const r = await lrig();
  try {
    assert.equal((await http(r)('/prefs', { lottery: true, merch: true }, 'tok-m3')).j.ok, true);
    assert.equal(((await r.w.s.get('subs')) || []).filter(x => x.user === 'm3').length, 0);
    await post(r, '/signal', drawing(['23301'])); await r.w.dispatch(); assert.equal(r.who().m3, undefined);
    assert.equal((await http(r)('/prefs', { lottery: 'no' }, 'tok-m1')).st, 400);
    assert.equal((await http(r)('/prefs', {}, 'tok-m1')).st, 400);
    await r.w.s.put('sess:' + await sha('tok-nv'), { u: 'novault', name: 'novault', exp: T0 + 1e9 });
    assert.equal((await http(r)('/prefs', { lottery: false }, 'tok-nv')).st, 403);
  } finally { r.restore(); }
});
await test('member self-test still reaches only that device whatever the preferences', async () => {
  const r = await lrig();
  try {
    await http(r)('/prefs', { lottery: false, merch: false }, 'tok-m1');
    const ep = Object.keys(r.dev).find(k => r.dev[k] === 'm1');
    const t = await http(r)('/device-test', { endpoint: ep }, 'tok-m1'); assert.equal(t.j.ok, true, JSON.stringify(t.j));
    assert.deepEqual(r.who(), { m1: 1 });
  } finally { r.restore(); }
});
await test('test drawing signal (drill): owner only, marked TEST, never in the real history', async () => {
  const r = await lrig();
  try {
    await post(r, '/signal', drawing(['23301'], { test: true })); assert.match(lastItem(r).title, /^🧪 TEST · 🎰 Wednesday Lottery Putters Dropped!$/); assert.equal(lastItem(r).audience, 'owner');
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1 });
    assert.equal((await feed(r)).releases.length, 0);
  } finally { r.restore(); }
});
await test('kill switch holds lottery alerts like any other; owner-only delivery mode sends to the owner only', async () => {
  const r = await lrig();
  try {
    await http(r)('/admin/kill', { on: true }, 'tok-owner');
    await post(r, '/signal', drawing(['23301'])); await r.w.dispatch(); assert.deepEqual(r.who(), {});
  } finally { r.restore(); }
  const o = await lrig({ DELIVERY_MODE: 'owner', MEMBER_DELIVERY_APPROVED: '' });
  try { await post(o, '/signal', drawing(['23301'])); await o.w.dispatch(); assert.deepEqual(o.who(), { ratlab: 1 }); } finally { o.restore(); }
});
await test('stale signal (retried after 15 min) = history only; drawing found at monitor start still goes to members (open drawing verified at that read)', async () => {
  const r = await lrig();
  try {
    const s = await post(r, '/signal', drawing(['23301'], { observedAt: Date.now() - 16 * 60e3 })); assert.equal(s.j.sent, false); assert.equal(s.j.stale, true);
    await r.w.dispatch(); assert.deepEqual(r.who(), {});
  } finally { r.restore(); }
  const a = await lrig();
  try { await post(a, '/signal', drawing(['23301'], { atStart: true })); await a.w.dispatch(); assert.deepEqual(a.who(), { ratlab: 1, m1: 1, m2: 1 }); } finally { a.restore(); }
});
await test('monitor states are kept (no more "unknown"): coming-soon -> listed, sold-out -> unavailable, drawing -> drawing in the product history', async () => {
  const r = await lrig();
  try {
    await post(r, '/signal', { source: 'direct', level: 'discovered', path: '/store/apparel/', observedAt: Date.now(), productIds: ['5001', '5002'],
      products: [{ id: '5001', name: 'A', state: 'sold-out' }, { id: '5002', name: 'B', state: 'coming-soon' }] });
    await post(r, '/signal', drawing(['23301']));
    const ps = (await http(r)('/admin/products', null, 'tok-owner', 'GET')).j.products;
    assert.deepEqual(Object.fromEntries(ps.map(p => [p.id, p.state])), { 5001: 'unavailable', 5002: 'listed', 23301: 'drawing' });
    assert.equal(ps.find(p => p.id === '23301').image, PUTTERS[0].image);
  } finally { r.restore(); }
});
await test('photos and links from anywhere but scottycameron.com are dropped', async () => {
  const r = await lrig();
  try {
    await post(r, '/signal', { ...drawing(['23301']), products: [{ ...PUTTERS[0], image: 'https://evil.example/x.jpg', url: 'https://evil.example/p', state: 'drawing' }] });
    const L = (await feed(r)).releases[0]; assert.equal(L.products[0].image, null); assert.equal(L.products[0].url, null);
  } finally { r.restore(); }
});
await test('owner dashboard lists drawings separately from merchandise releases', async () => {
  const r = await lrig();
  try {
    await post(r, '/signal', drawing(['23301', '23302']));
    const m = (await http(r)('/admin/monitor', null, 'tok-owner', 'GET')).j;
    assert.equal(m.lotteries.length, 1); assert.equal(m.lotteries[0].category, 'wednesday-lottery'); assert.equal(m.releases.length, 0, 'not in the merchandise merger');
  } finally { r.restore(); }
});
await test('Discord: Wednesday drawing chatter stays off-topic for engine A (unchanged), so Discord never sends a merchandise alert for a drawing', async () => {
  const r = await lrig();
  try {
    r.discord.main = [['gallery drawing is live, enter now', 'a'], ['entered the lottery', 'b'], ['gallery putters are up, enter to buy', 'c'], ['good luck in the drawing everyone', 'd'], ['entered all three', 'e']]
      .map(([c, a], i) => msg(8001 + i, Date.now() - 10000 + i * 2000, c, a));
    await r.w.poll(); await r.w.dispatch();
    assert.deepEqual(r.who(), {});
    const d = (r.data.get(K('decisions')) || []).map(x => x.cls);
    assert.ok(d.includes('lottery'), 'classified as lottery talk: ' + d.join());
  } finally { r.restore(); }
});

// ---- v4.4.1: GPT lottery review (ordering, absolute deadlines, closed drawings never send) ----
const closeSig = (ids, extra = {}) => ({ source: 'direct', level: 'drawing-closed', path: G, observedAt: Date.now(), productIds: ids,
  products: PUTTERS.filter(p => ids.includes(p.id)).map(p => ({ ...p, state: 'drawing-closed' })), drawing: { pageCount: 0 }, ...extra });
await test('deadline revised while queued -> the queued alert expires at the newest verified deadline (earlier or later); older observations never revise it', async () => {
  const r = await lrig();
  try {
    const t = Date.now();
    await post(r, '/signal', drawing(['23301'], { observedAt: t, drawing: { pageCount: 1, closes: { at: t + 3600e3, source: 'catalog' } } }));
    assert.equal(lastItem(r).expires, t + 3600e3);
    await post(r, '/signal', drawing(['23301'], { observedAt: t + 1000, drawing: { pageCount: 1, closes: { at: t + 1800e3, source: 'catalog' } } }));
    assert.equal(lastItem(r).expires, t + 1800e3);
    await post(r, '/signal', drawing(['23301'], { observedAt: t + 500, drawing: { pageCount: 1, closes: { at: t + 900e3, source: 'catalog' } } }));
    assert.equal((await feed(r)).releases[0].closesAt, t + 1800e3, 'older observation does not revise the deadline');
    await post(r, '/signal', drawing(['23301'], { observedAt: t + 2000, drawing: { pageCount: 1, closes: { at: t + 7200e3, source: 'catalog' } } }));
    assert.equal(lastItem(r).expires, t + 7200e3, 'v4.4.2: expiry is the latest verified deadline, the one the text states');
    assert.equal(lastItem(r).body, lotteryBody(1, t + 7200e3));
  } finally { r.restore(); }
});
await test('a closure retried after 15 min (stale) still closes the drawing and cancels a queued alert', async () => {
  const r = await lrig();
  try {
    await post(r, '/signal', drawing(['23301'], { observedAt: Date.now() - 20 * 60e3 + 1000 }));      // stale itself: history only
    r.setNow(T0 + 1000);
    await post(r, '/signal', drawing(['23301'], { observedAt: Date.now() }));                       // fresh: queued
    r.setNow(T0 + 17 * 60e3);
    const c = await post(r, '/signal', closeSig(['23301'], { observedAt: T0 + 60e3 }));            // observed 1 min after, delivered 16 min late
    assert.equal(c.j.stale, true); assert.equal(c.j.lotteryStatus, 'closed');
    await r.w.dispatch(); assert.deepEqual(r.who(), {});
  } finally { r.restore(); }
});
await test('genuine reopening with later evidence: same drawing reopens, history kept, no second alert', async () => {
  const r = await lrig();
  try {
    const t = Date.now();
    await post(r, '/signal', drawing(['23301'], { observedAt: t })); await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 });
    r.setNow(T0 + 120e3); await post(r, '/signal', closeSig(['23301'], { observedAt: T0 + 120e3 }));
    r.setNow(T0 + 240e3); const o = await post(r, '/signal', drawing(['23301'], { observedAt: T0 + 240e3 }));
    assert.equal(o.j.lotteryStatus, 'open'); await r.w.dispatch(); assert.deepEqual(r.who(), {});
    const L = (await feed(r)).releases.filter(x => x.category === 'wednesday-lottery'); assert.equal(L.length, 1); assert.equal(L[0].status, 'open');
  } finally { r.restore(); }
});
await test('staggered putters: an old close for ONE putter cannot close the drawing while another is newer-open', async () => {
  const r = await lrig();
  try {
    const t = Date.now();
    await post(r, '/signal', drawing(['23301', '23302'], { observedAt: t }));
    await post(r, '/signal', closeSig(['23301'], { observedAt: t + 1000, drawing: { pageCount: 1 } }));
    assert.equal((await feed(r)).releases[0].status, 'open', '23302 still in the drawing');
    await post(r, '/signal', closeSig(['23302'], { observedAt: t + 2000 }));
    assert.equal((await feed(r)).releases[0].status, 'closed');
  } finally { r.restore(); }
});
await test('closing the drawing cancels only the lottery alert; a simultaneous merchandise alert still sends', async () => {
  const r = await lrig();
  try {
    const cover = { id: '29997', name: 'Holiday Test Divot Tool', price: '$60.00', url: 'https://www.scottycameron.com/store/holiday-test-divot-tool', category: 'accessories', state: 'available' };
    await post(r, '/signal', drawing(['23301'], { observedAt: Date.now() - 1000 }));
    await post(r, '/signal', { source: 'direct', level: 'available', path: '/store/accessories/', observedAt: Date.now(), productIds: [cover.id], products: [cover] });
    await post(r, '/signal', closeSig(['23301']));
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 });
    assert.ok(r.payloads.every(x => x.title !== LOTTERY_TITLE));
  } finally { r.restore(); }
});
await test('preference turned off after the alert was queued is honoured at send time', async () => {
  const r = await lrig();
  try {
    await post(r, '/signal', drawing(['23301'])); await http(r)('/prefs', { lottery: false }, 'tok-m2');
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1 });
  } finally { r.restore(); }
});
await test('kill switch on, drawing closes, kill switch off -> the closed drawing still never sends', async () => {
  const r = await lrig();
  try {
    await http(r)('/admin/kill', { on: true }, 'tok-owner');
    await post(r, '/signal', drawing(['23301'], { observedAt: Date.now() - 1000 })); await r.w.dispatch(); assert.deepEqual(r.who(), {});
    await post(r, '/signal', closeSig(['23301']));
    await http(r)('/admin/kill', { on: false }, 'tok-owner'); await r.w.dispatch(); assert.deepEqual(r.who(), {});
  } finally { r.restore(); }
});
await test('claim-time check: a drawing closed by its deadline (no close read) never sends a queued alert', async () => {
  const r = await lrig();
  try {
    const t = Date.now();
    await post(r, '/signal', drawing(['23301'], { observedAt: t, drawing: { pageCount: 1, closes: { at: t + 120e3, source: 'catalog' } } }));
    r.setNow(T0 + 121e3); await r.w.dispatch(); assert.deepEqual(r.who(), {});
  } finally { r.restore(); }
});
await test('week rollover: last week closed, this week new putters -> new drawing and one new alert; old record untouched', async () => {
  const r = await lrig();
  try {
    await post(r, '/signal', drawing(['23301'])); await r.w.dispatch(); r.who();
    r.setNow(T0 + 3600e3); await post(r, '/signal', closeSig(['23301']));
    r.setNow(T0 + 7 * 86400e3);
    const nx = { ...PUTTERS[1], id: '23401', name: 'Next Week Putter' };
    await post(r, '/signal', { ...drawing([]), productIds: [nx.id], products: [{ ...nx, state: 'drawing' }], drawing: { pageCount: 1, closes: null } });
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 });
    const L = (await feed(r)).releases.filter(x => x.category === 'wednesday-lottery'); assert.deepEqual(L.map(x => x.status), ['open', 'closed']);
  } finally { r.restore(); }
});
// ---- v4.4.2: GPT rev 2 review (queued text follows the deadline; cold-start drawings) ----
const revision = (ids, at, closes, pageCount = ids.length) => drawing(ids, { observedAt: at, products: PUTTERS.filter(p => ids.includes(p.id)).map(p => ({ ...p, state: 'drawing', prevState: 'drawing' })),
  drawing: { pageCount, pageIds: ids, closes, revision: true } });
await test('revised deadline (earlier, then later) rewrites the queued text and absolute expiry; still ONE alert, sent with the newest text', async () => {
  const r = await lrig();
  try {
    const t = Date.now(), a = t + 3600e3, b = t + 1800e3, c = t + 2400e3;
    await post(r, '/signal', drawing(['23301', '23302'], { observedAt: t, drawing: { pageCount: 2, closes: { at: a, source: 'catalog' } } }));
    assert.equal(lastItem(r).body, lotteryBody(2, a));
    await post(r, '/signal', revision(['23301', '23302'], t + 1000, { at: b, source: 'catalog' }));
    assert.equal(lastItem(r).body, lotteryBody(2, b)); assert.equal(lastItem(r).expires, b);
    await post(r, '/signal', revision(['23301', '23302'], t + 2000, { at: c, source: 'catalog' }));
    assert.equal(lastItem(r).body, lotteryBody(2, c)); assert.equal(lastItem(r).expires, c);
    assert.equal(r.outbox().filter(o => o.cat === 'lottery').length, 1);
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 });
    for (const p of r.payloads.slice(-3)) { assert.equal(p.title, LOTTERY_TITLE); assert.ok(p.body.startsWith(lotteryBody(2, c)), p.body); }
    assert.equal((await feed(r)).releases.find(x => x.category === 'wednesday-lottery').closesAt, c);
  } finally { r.restore(); }
});
await test('an older deadline observation arriving late never rewrites the text; a count revision does', async () => {
  const r = await lrig();
  try {
    const t = Date.now() - 10000, a = t + 3600e3, b = t + 1800e3;
    await post(r, '/signal', drawing(['23301'], { observedAt: t + 5000, drawing: { pageCount: 1, closes: { at: a, source: 'catalog' } } }));
    await post(r, '/signal', revision(['23301'], t + 1000, { at: b, source: 'catalog' }));
    assert.equal(lastItem(r).body, lotteryBody(1, a)); assert.equal(lastItem(r).expires, a);
    await post(r, '/signal', drawing(['23302'], { observedAt: t + 6000, drawing: { pageCount: 2, closes: { at: a, source: 'catalog' } } }));
    assert.equal(lastItem(r).body, lotteryBody(2, a)); assert.equal(r.outbox().filter(o => o.cat === 'lottery').length, 1);
  } finally { r.restore(); }
});
await test('a deadline revision after the alert was sent: no second alert, history shows the new deadline', async () => {
  const r = await lrig();
  try {
    const t = Date.now();
    await post(r, '/signal', drawing(['23301'], { observedAt: t, drawing: { pageCount: 1, closes: { at: t + 3600e3, source: 'catalog' } } }));
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 });
    await post(r, '/signal', revision(['23301'], t + 1000, { at: t + 1800e3, source: 'catalog' }));
    await r.w.dispatch(); assert.deepEqual(r.who(), {});
    assert.equal((await feed(r)).releases.find(x => x.category === 'wednesday-lottery').closesAt, t + 1800e3);
  } finally { r.restore(); }
});
await test('a revision for a closed drawing never revives or rewrites its cancelled alert', async () => {
  const r = await lrig();
  try {
    const t = Date.now();
    await post(r, '/signal', drawing(['23301'], { observedAt: t, drawing: { pageCount: 1, closes: { at: t + 3600e3, source: 'catalog' } } }));
    const body = lastItem(r).body;
    await post(r, '/signal', closeSig(['23301'], { observedAt: t + 2000 }));
    await post(r, '/signal', revision(['23301'], t + 1000, { at: t + 1800e3, source: 'catalog' }));
    assert.equal(lastItem(r).superseded, 'drawing-closed'); assert.equal(lastItem(r).body, body);
    await r.w.dispatch(); assert.deepEqual(r.who(), {});
  } finally { r.restore(); }
});
await test('cold start: a drawing first seen open with no stored page (prevState null, not atStart) alerts members once; repeated sweeps never alert again', async () => {
  const r = await lrig();
  try {
    const cold = (at, sweep) => drawing(['23301', '23302', '23303'], { observedAt: at, sweep, drawing: { pageCount: 3, closes: null } });
    const a = await post(r, '/signal', cold(Date.now(), false)); assert.equal(a.st, 200);
    await r.w.dispatch(); assert.deepEqual(r.who(), { ratlab: 1, m1: 1, m2: 1 });
    for (let k = 1; k <= 3; k++) { r.setNow(T0 + k * 2 * 3600e3); await post(r, '/signal', cold(Date.now(), true)); await r.w.dispatch(); }
    assert.deepEqual(r.who(), {});
    const L = (await feed(r)).releases.filter(x => x.category === 'wednesday-lottery'); assert.equal(L.length, 1); assert.equal(L[0].count, 3);
  } finally { r.restore(); }
});
done();
