// Offline tests for one monitoring session, using the live catalog markup captured Dec 8, 2026.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runSession, ACC } from '../src/runner.mjs';
import { parseTilesAuto } from '../src/lib/parse.mjs';

const LIVE = JSON.parse(readFileSync(new URL('../../round2/poc/fixtures/live-2026-12-08.json', import.meta.url))).pages;
const page = arts => `<html><body><p>Showing ${arts.length} results</p>${arts.join('\n')}</body></html>`;
const toAvailable = a => a.replace(/<a class="disAddtoCardBtn"([^>]*?)href="javascript:void\(0\)" id="AddToCartSimple-(\d+)"([^>]*?) style="display: none;">SOLD OUT<\/a>/,
  (_, x, id, y) => `<a class=""${x}href="/store/scottyproduct/addtocartplp/?productId=${id}" id="AddToCartSimple-${id}"${y}>Add To Cart</a>`).replace('tocart disAddtoCardDiv', 'tocart');
const STORE = LIVE[ACC].slice(0, 6);   // the /store/ landing page is not captured yet; stand-in tiles
const NEW_ACC = LIVE[ACC][0].replaceAll('23143', '29999').replace(/cookie-cutter-scotty-dog-ornament-scotty-blue/g, 'club-cameron-test-headcover').replace('Cookie Cutter Scotty Dog Ornament', 'Club Cameron Test Headcover');

// A fake clock: sleep advances time. fetch scripts are per path, by call count.
function rig({ scripts = {}, endMin = 10, baseline, beatReply = () => ({}) }) {
  let t = Date.parse('2026-12-15T16:15:00Z');
  const calls = {}, signals = [], beats = [];
  const fetchPage = async path => {
    const i = calls[path] = (calls[path] ?? 0) + 1;
    const s = scripts[path] ?? (() => ({ status: 200, html: page(LIVE[path] ?? STORE) }));
    t += 1500;
    return { ms: 1500, ...s(i) };
  };
  const session = { sessionId: 's1', endAt: t + endMin * 60e3, baseline };
  return { run: () => runSession({ fetchPage, session, now: () => t, sleep: async ms => { t += ms; },
    orch: { beat: async b => { beats.push(b); return beatReply(b); } }, signal: async s => { signals.push(s); return { ok: true }; } }), signals, beats, calls };
}

let n = 0; const ok = async (name, fn) => { await fn(); n++; console.log('ok', name); };

await ok('quiet session: no signals, beats every minute, ends at the window end', async () => {
  const r = rig({}); const res = await r.run();
  assert.equal(res.stopReason, 'window end'); assert.equal(r.signals.length, 0);
  assert.ok(r.beats.length >= 9 && r.beats.length <= 12, `beats ${r.beats.length}`);
  assert.equal(r.beats.at(-1).state, 'stopping');
  assert.ok(r.calls[ACC] >= 25, `accessory reads ${r.calls[ACC]}`);   // about every 20 s
});
await ok('new accessory with Add To Cart mid-session -> discovered, then available, with product details and state', async () => {
  const r = rig({ scripts: { [ACC]: i => ({ status: 200, html: page(i < 5 ? LIVE[ACC] : [NEW_ACC, ...LIVE[ACC]]) }) } });
  await r.run();
  assert.deepEqual(r.signals.map(x => x.level), ['discovered', 'available']);
  assert.equal(r.signals[0].products[0].state, 'available');
  const s = r.signals[1];
  assert.equal(s.level, 'available'); assert.deepEqual(s.productIds, ['29999']); assert.equal(s.atStart, false);
  assert.equal(s.products[0].name, 'Club Cameron Test Headcover'); assert.equal(s.products[0].category, 'accessories');
  assert.equal(s.products[0].url, 'https://www.scottycameron.com/store/club-cameron-test-headcover');
});
await ok('stored baseline: a drop already live when the machine starts is caught (atStart)', async () => {
  const P = '/store/gallery-putters/';
  const baseline = { [P]: { 23220: 'sold-out', 23221: 'sold-out', 23222: 'sold-out' } };
  const ids = LIVE[P].map(a => a.match(/productTile-(\d+)/)[1]); baseline[P] = Object.fromEntries(ids.map(i => [i, 'sold-out']));
  const r = rig({ baseline, scripts: { [P]: () => ({ status: 200, html: page([toAvailable(LIVE[P][0]), ...LIVE[P].slice(1)]) }) } });
  await r.run();
  const s = r.signals.find(x => x.level === 'available');
  assert.ok(s); assert.equal(s.atStart, true); assert.deepEqual(s.productIds, [ids[0]]);
  assert.equal(s.products[0].id, ids[0]); assert.equal(s.products[0].state, 'available'); assert.equal(s.products[0].prevState, 'sold-out');   // a verifiable transition
  assert.ok(!r.signals.some(x => x.level === 'discovered'));     // a known product becoming available is not a discovery
});
await ok('denial (403 Access Denied) stops at once: no more requests, blocked beat', async () => {
  const r = rig({ scripts: { [ACC]: i => (i < 3 ? { status: 200, html: page(LIVE[ACC]) } : { status: 403, html: '<h1>Access Denied</h1>' }) } });
  const res = await r.run();
  assert.equal(res.stopReason, 'blocked'); assert.equal(r.calls[ACC], 3);
  assert.equal(r.beats.at(-1).state, 'blocked'); assert.match(r.beats.at(-1).breaker.reason, /403|access-denied/);
});
await ok('challenge page with 200 also stops', async () => {
  const r = rig({ scripts: { [ACC]: i => (i < 2 ? { status: 200, html: page(LIVE[ACC]) } : { status: 200, html: '<title>Pardon Our Interruption</title>' }) } });
  assert.equal((await r.run()).stopReason, 'blocked');
});
await ok('429 rate limit counts as a denial and stops', async () => {
  const r = rig({ scripts: { [ACC]: i => (i < 2 ? { status: 200, html: page(LIVE[ACC]) } : { status: 429, html: '' }) } });
  assert.equal((await r.run()).stopReason, 'blocked');
});
await ok('bare 503 at drop time is transient: keeps polling, then catches the drop', async () => {
  const r = rig({ scripts: { [ACC]: i => (i < 3 ? { status: 200, html: page(LIVE[ACC]) } : i < 6 ? { status: 503, html: '<h1>Service Unavailable</h1>' } : { status: 200, html: page([NEW_ACC, ...LIVE[ACC]]) }) } });
  const res = await r.run();
  assert.equal(res.stopReason, 'window end'); assert.deepEqual(r.signals.map(x => x.level), ['discovered', 'available']); assert.ok(res.stats.errors.length >= 3);
});
await ok('orchestrator can stop the session (kill or manual stop)', async () => {
  const r = rig({ beatReply: b => (b.checks > 10 ? { stop: true } : {}) });
  assert.equal((await r.run()).stopReason, 'orchestrator stop');
});
await ok('sold out after available -> unavailable signal (closes the release)', async () => {
  const r = rig({ scripts: { [ACC]: i => ({ status: 200, html: page(i < 3 ? LIVE[ACC] : i < 6 ? [NEW_ACC, ...LIVE[ACC]] : LIVE[ACC]) }) } });
  await r.run();
  assert.deepEqual(r.signals.map(s => s.level), ['discovered', 'available', 'unavailable']);
});
await ok('beats carry the catalog snapshot for the next session baseline', async () => {
  const r = rig({ endMin: 2 }); await r.run();
  const snap = r.beats.at(-1).snapshot;
  assert.equal(Object.keys(snap[ACC]).length, 31); assert.equal(Object.keys(snap['/store/apparel/'] ?? snap['/store/gallery-putters/']).length > 0, true);
});
const comingSoon = a => a.replace(/<a class=""([^>]*?)href="\/store\/scottyproduct\/addtocartplp\/\?productId=(\d+)"([^>]*)>Add To Cart<\/a>/, '<a class="disAddtoCardBtn"$1href="javascript:void(0)"$3>COMING SOON</a>');
await ok('unexpected product on the /store/ landing page in a "coming soon" state -> discovered (not available)', async () => {
  const neu = comingSoon(NEW_ACC);
  const r = rig({ scripts: { '/store/': i => ({ status: 200, html: page(i < 2 ? STORE : [neu, ...STORE]) }) } });
  await r.run();
  assert.deepEqual(r.signals.map(x => x.level), ['discovered']);
  assert.equal(r.signals[0].path, '/store/'); assert.equal(r.signals[0].products[0].state, 'coming-soon');
  assert.equal(r.signals[0].products[0].url, 'https://www.scottycameron.com/store/club-cameron-test-headcover');
});
await ok('sweep (outside the window): each of the 4 pages read once against the stored baseline, then ends', async () => {
  const baseline = { [ACC]: Object.fromEntries(parseTilesAuto(LIVE[ACC].join('')).map(x => [x.id, x.state])) };
  const r = rig({ baseline, scripts: { [ACC]: () => ({ status: 200, html: page([NEW_ACC, ...LIVE[ACC]]) }) } });
  r.session = null;
  const res = await runSession({ fetchPage: async p => ({ status: 200, ms: 1000, html: page(p === ACC ? [NEW_ACC, ...LIVE[ACC]] : (LIVE[p] ?? STORE)) }),
    session: { sessionId: 'sw', endAt: Date.now() + 600000, baseline, sweep: true }, now: Date.now, sleep: async () => {},
    orch: { beat: async b => { r.beats.push(b); return {}; } }, signal: async x => { r.signals.push(x); return { ok: true }; } });
  assert.equal(res.stopReason, 'sweep done'); assert.equal(res.stats.checks, 4);
  assert.deepEqual(r.signals.map(x => [x.level, x.sweep, x.atStart]), [['discovered', true, true], ['available', true, true]]);
  assert.equal(r.beats.at(-1).sweep, true); assert.equal(Object.keys(r.beats.at(-1).snapshot).length, 4);
});
await ok('a page that parses to zero products raises a health warning, not a signal or a stop', async () => {
  const r = rig({ scripts: { '/store/': () => ({ status: 200, html: '<html><body>redesigned page</body></html>' }) } });
  const res = await r.run();
  assert.equal(res.stopReason, 'window end'); assert.equal(r.signals.length, 0);
  assert.ok(res.stats.errors.some(e => /0 products/.test(e.msg)));
});
await ok('prevState is found in another page\'s baseline (a known product featured on /store/ is not new)', async () => {
  const P = '/store/gallery-putters/';
  const ids = LIVE[P].map(a => a.match(/productTile-(\d+)/)[1]);
  const baseline = { '/store/apparel/': { [ids[0]]: 'sold-out' }, [P]: Object.fromEntries(ids.slice(1).map(i => [i, 'sold-out'])) };
  const r = rig({ baseline, scripts: { [P]: () => ({ status: 200, html: page([toAvailable(LIVE[P][0]), ...LIVE[P].slice(1)]) }) } });
  await r.run();
  const s = r.signals.find(x => x.productIds.includes(ids[0]));
  assert.ok(s); assert.equal(s.products[0].prevState, 'sold-out');
});
console.log(`\n${n} runner tests passed`);
