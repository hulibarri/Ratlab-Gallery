// Wednesday Gallery drawing detection (v3, Dec 9, 2026). Offline replay of the Dec 9 miss.
// BEFORE = the real Gallery catalog captured Dec 8, 2026 21:55 UTC (run 48169736289): 3 putters, all SOLD OUT.
// AFTER  = Dec 9's page was NOT captured (the monitor keeps no HTML). It is built from the real Dec 8 tile markup with
//          new ids, names and slugs and a visible ENTER TO BUY control. Clearly synthetic; the structure is the real one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runSession } from '../src/runner.mjs';
import { parseTilesAuto, parseDeadline } from '../src/lib/parse.mjs';
import { InventoryWatch, wellFormed } from '../src/lib/inventory-watch.mjs';

const LIVE = JSON.parse(readFileSync(new URL('../../round2/poc/fixtures/live-2026-12-08.json', import.meta.url))).pages;
const G = '/store/gallery-putters/';
const page = (arts, banner = '') => `<html><body>${banner}<p>Showing ${arts.length} results</p>${arts.join('\n')}</body></html>`;
const DEC8 = LIVE[G];
const NEW = [['23301', 'gallery-test-newport-2-a', 'Gallery Test Newport 2', '$1,250.00'], ['23302', 'gallery-test-fastback-b', 'Gallery Test Fastback', '$1,100.00'], ['23303', 'gallery-test-squareback-c', 'Gallery Test Squareback', '$1,150.00']];
const BTN = { drawing: 'ENTER TO BUY', soon: 'COMING SOON', closed: 'DRAWING CLOSED', sold: 'SOLD OUT' };
function tile(i, state) {
  const [id, slug, name, price] = NEW[i], src = DEC8[i % 3];
  const oldId = src.match(/productTile-(\d+)/)[1], oldSlug = src.match(/\/store\/([a-z0-9-]+)"/)[1], oldName = src.match(/title="([^"]+)"/)[1];
  let a = src.replaceAll(oldId, id).replaceAll(oldSlug, slug).replaceAll(`title="${oldName}"`, `title="${name}"`).replace(`>${oldName}<`, `>${name}<`)
    .replace(/(price-span"[^>]*>)\s*[^<]+/, (_, a) => `${a} ${price} `).replace('<img>', `<img src="https://www.scottycameron.com/store/content/images/gallery/${id}.jpg">`);
  if (state !== 'sold') a = a.replace(/ style="display: none;">SOLD OUT<\/a>/, `>${BTN[state]}</a>`);
  return a;
}
const after = (state = 'drawing', n = 3) => [0, 1, 2].slice(0, n).map(i => tile(i, state));

function rig({ scripts = {}, endMin = 12, baseline, extraPages = {} }) {
  let t = Date.parse('2026-12-09T16:28:00Z');
  const calls = {}, signals = [], beats = [], logs = [];
  const fetchPage = async path => {
    const i = calls[path] = (calls[path] ?? 0) + 1; t += 1500;
    if (extraPages[path]) return { ms: 1500, ...extraPages[path](i) };
    const s = scripts[path] ?? (() => ({ status: 200, html: page(LIVE[path] ?? LIVE['/store/accessories/'].slice(0, 6)) }));
    return { ms: 1500, ...s(i) };
  };
  const session = { sessionId: 's-wed', endAt: t + endMin * 60e3, baseline };
  return { run: () => runSession({ fetchPage, session, now: () => t, sleep: async ms => { t += ms; }, log: (k, o) => logs.push([k, o]),
    orch: { beat: async b => { beats.push(b); return {}; } }, signal: async s => { signals.push(s); return { ok: true }; } }), signals, beats, calls, logs, now: () => t };
}
const base = () => ({ [G]: Object.fromEntries(parseTilesAuto(page(DEC8)).map(x => [x.id, x.state])) });
let n = 0; const ok = async (name, fn) => { await fn(); n++; console.log('ok', name); };

await ok('real Dec 8 Gallery tiles (hidden SOLD OUT anchors only) still parse as sold-out, with names and prices', async () => {
  const t = parseTilesAuto(page(DEC8));
  assert.deepEqual(t.map(x => x.state), ['sold-out', 'sold-out', 'sold-out']);
  assert.deepEqual(t.map(x => x.name), ['Studio Style Catalina MOTO', 'Phantom 5 MOTO', 'Super Select Newport 2 MOTO']);
  assert.equal(t[0].price, '$710.00'); assert.equal(t[0].image, null);
});
await ok('ENTER TO BUY = drawing, COMING SOON = coming-soon, DRAWING CLOSED = drawing-closed; photo kept on scottycameron.com only', async () => {
  assert.deepEqual(parseTilesAuto(page(after('drawing'))).map(x => x.state), ['drawing', 'drawing', 'drawing']);
  assert.deepEqual(parseTilesAuto(page(after('soon'))).map(x => x.state), ['coming-soon', 'coming-soon', 'coming-soon']);
  assert.deepEqual(parseTilesAuto(page(after('closed'))).map(x => x.state), ['drawing-closed', 'drawing-closed', 'drawing-closed']);
  assert.equal(parseTilesAuto(page(after('drawing')))[0].image, 'https://www.scottycameron.com/store/content/images/gallery/23301.jpg');
  assert.equal(parseTilesAuto(page([after('drawing')[0].replace(/src="[^"]+"/, 'src="https://evil.example/x.jpg"')]))[0].image, null);
});
await ok('Dec 9 miss reproduced with the turnover filter alone (no confirmation read): held; v3 no longer moves the snapshot when it holds', async () => {
  let i = 0; const pages = [page(DEC8), page(after()), page(after())];
  const w = new InventoryWatch({ pages: [G], fetchPage: async () => ({ status: 200, html: pages[Math.min(i++, 2)] }), confirmTurnover: false });
  await w.tick(); const r = await w.tick();
  assert.equal(r.events[0].note, 'page turned over; held for review');
  // v3 keeps the old snapshot when held (v2 overwrote it); the next read sees the same turnover again.
  assert.deepEqual(Object.keys(w.snap[G]).sort(), ['23219', '23220', '23221']);
});
await ok('Dec 9 replay: Dec 8 sold-out catalog replaced by 3 new putters with ENTER TO BUY -> confirmed turnover, ONE drawing signal with all 3', async () => {
  const r = rig({ baseline: base(), scripts: { [G]: i => ({ status: 200, html: page(i < 2 ? DEC8 : after()) }) } });
  await r.run();
  const d = r.signals.filter(s => s.level === 'drawing');
  assert.equal(d.length, 1); assert.deepEqual(d[0].productIds.sort(), ['23301', '23302', '23303']);
  assert.equal(d[0].drawing.pageCount, 3); assert.equal(d[0].drawing.closes, null);
  assert.equal(d[0].products[0].name, 'Gallery Test Newport 2'); assert.equal(d[0].products[0].price, '$1,250.00');
  assert.equal(d[0].products[0].url, 'https://www.scottycameron.com/store/gallery-test-newport-2-a');
  assert.equal(d[0].products[0].image, 'https://www.scottycameron.com/store/content/images/gallery/23301.jpg');
  assert.equal(d[0].products[0].prevState, null);                       // not on the page before: new this week
  assert.equal(r.signals.filter(s => s.level === 'available').length, 0);  // a drawing is never merchandise
  assert.equal(r.signals.filter(s => s.level === 'discovered').length, 0); // no separate listed signal for the same putters
  assert.ok(r.logs.some(([k, o]) => k === 'TURNOVER' && /confirmed/.test(o.note)));
  assert.equal(r.calls[G] >= 3, true);
  assert.deepEqual(Object.keys(r.beats.at(-1).snapshot[G]).sort(), ['23301', '23302', '23303']);
});
await ok('Coming Soon first (turnover -> discovered as coming-soon), then ENTER TO BUY -> drawing signal with prevState coming-soon', async () => {
  const r = rig({ baseline: base(), endMin: 20, scripts: { [G]: i => ({ status: 200, html: page(i < 2 ? DEC8 : i < 5 ? after('soon') : after('drawing')) }) } });
  await r.run();
  assert.deepEqual(r.signals.map(s => s.level), ['discovered', 'drawing']);
  assert.deepEqual(r.signals[0].products.map(p => p.state), ['coming-soon', 'coming-soon', 'coming-soon']);
  assert.deepEqual(r.signals[1].products.map(p => p.prevState), ['coming-soon', 'coming-soon', 'coming-soon']);
});
await ok('deadline stated on the catalog page is read and passed on (no extra read)', async () => {
  const banner = '<div class="banner">Gallery Drawing closes Wednesday 12/9 at 12:30 PM ET. Winners are notified by email.</div>';
  const r = rig({ baseline: base(), scripts: { [G]: i => ({ status: 200, html: page(i < 2 ? DEC8 : after(), i < 2 ? '' : banner) }) } });
  await r.run();
  const d = r.signals.find(s => s.level === 'drawing');
  assert.equal(new Date(d.drawing.closes.at).toISOString(), '2026-12-09T17:30:00.000Z'); assert.equal(d.drawing.closes.source, 'catalog');
  assert.equal(r.calls['/store/gallery-test-newport-2-a'] ?? 0, 0);
});
await ok('deadline only on the product page: ONE read of that page, then passed on', async () => {
  const r = rig({ baseline: base(), scripts: { [G]: i => ({ status: 200, html: page(i < 2 ? DEC8 : after()) }) },
    extraPages: { '/store/gallery-test-newport-2-a': () => ({ status: 200, html: '<p>Entries close at 12:30 p.m. ET.</p>' }) } });
  await r.run();
  const d = r.signals.find(s => s.level === 'drawing');
  assert.equal(new Date(d.drawing.closes.at).toISOString(), '2026-12-09T17:30:00.000Z'); assert.equal(d.drawing.closes.source, 'product-page');
  assert.equal(r.calls['/store/gallery-test-newport-2-a'], 1);
});
await ok('deadline never guessed: vague or past times give null', async () => {
  const now = Date.parse('2026-12-09T16:31:00Z');
  for (const t of ['Enter the drawing now', 'Closes 12:30 PM ET', 'Drawing closes at 12:30', 'Drawing closed 12/8 at 12:30 PM ET']) assert.equal(parseDeadline(t, now), null, t);
});
await ok('drawing closes (DRAWING CLOSED) -> drawing-closed signal (record-only on the Drop Watch side)', async () => {
  const r = rig({ baseline: base(), endMin: 20, scripts: { [G]: i => ({ status: 200, html: page(i < 2 ? DEC8 : i < 5 ? after() : after('closed')) }) } });
  await r.run();
  assert.deepEqual(r.signals.map(s => s.level), ['drawing', 'drawing-closed']);
  assert.equal(r.signals[1].drawing.pageCount, 0);
});
await ok('staggered opening: 1 putter first, the other 2 a few minutes later -> two drawing signals (Drop Watch sends one alert)', async () => {
  const one = [tile(0, 'drawing'), tile(1, 'soon'), tile(2, 'soon')];
  const r = rig({ baseline: { [G]: { 23301: 'coming-soon', 23302: 'coming-soon', 23303: 'coming-soon' } }, endMin: 20, scripts: { [G]: i => ({ status: 200, html: page(i < 3 ? after('soon') : i < 5 ? one : after()) }) } });
  await r.run();
  const d = r.signals.filter(s => s.level === 'drawing');
  assert.equal(d.length, 2); assert.deepEqual(d[0].productIds, ['23301']); assert.deepEqual(d[1].productIds.sort(), ['23302', '23303']); assert.equal(d[1].drawing.pageCount, 3);
});
await ok('unconfirmed turnover (second read is a broken page) is held, baseline not moved, and accepted on a later good read', async () => {
  const broken = page([...after()].slice(0, 2)).replace('Showing 2 results', 'Showing 40 results');
  const seq = [page(DEC8), page(after()), broken, page(after()), page(after())];
  const r = rig({ baseline: base(), endMin: 12, scripts: { [G]: i => ({ status: 200, html: seq[Math.min(i - 1, seq.length - 1)] }) } });
  await r.run();
  assert.ok(r.beats.some(b => (b.errors || []).some(e => /second read did not confirm/.test(e.msg))));
  assert.equal(r.signals.filter(s => s.level === 'drawing').length, 1);
});
await ok('a page that is malformed on both reads is never accepted (safety filter kept)', async () => {
  const junk = page(after().map(a => a.replace(/title="[^"]+"/g, '').replace(/\/store\/gallery-test[a-z0-9-]+/g, '/x'))).replace(/ENTER TO BUY/g, 'XYZ');
  assert.equal(wellFormed(parseTilesAuto(junk), junk), false);
  const r = rig({ baseline: base(), scripts: { [G]: i => ({ status: 200, html: i < 2 ? page(DEC8) : junk }) } });
  await r.run();
  assert.equal(r.signals.length, 0);
  assert.deepEqual(Object.keys(r.beats.at(-1).snapshot[G] ?? base()[G]).sort(), ['23219', '23220', '23221']);
});
await ok('a denial on the confirmation read stops the session (breaker), nothing sent', async () => {
  const r = rig({ baseline: base(), scripts: { [G]: i => (i === 3 ? { status: 403, html: '<title>Access Denied</title>' } : { status: 200, html: page(i < 2 ? DEC8 : after()) }) } });
  const res = await r.run();
  assert.equal(res.stopReason, 'blocked'); assert.equal(r.signals.length, 0);
});
await ok('merchandise and a drawing in the same session are both signalled, separately', async () => {
  const ACC = '/store/accessories/';
  const NEW_ACC = LIVE[ACC][0].replaceAll('23143', '29999').replace(/cookie-cutter-scotty-dog-ornament-scotty-blue/g, 'holiday-test-headcover').replace('Cookie Cutter Scotty Dog Ornament', 'Holiday Test Headcover')
    .replace(/<a class="disAddtoCardBtn"([^>]*?)href="javascript:void\(0\)" id="AddToCartSimple-(\d+)"([^>]*?) style="display: none;">SOLD OUT<\/a>/, (_, x, id, y) => `<a class=""${x}href="/store/scottyproduct/addtocartplp/?productId=${id}" id="AddToCartSimple-${id}"${y}>Add To Cart</a>`).replace('tocart disAddtoCardDiv', 'tocart');
  const r = rig({ baseline: base(), scripts: { [G]: i => ({ status: 200, html: page(i < 2 ? DEC8 : after()) }), [ACC]: i => ({ status: 200, html: page(i < 10 ? LIVE[ACC] : [NEW_ACC, ...LIVE[ACC]]) }) } });
  await r.run();
  const lv = r.signals.map(s => s.level);
  assert.ok(lv.includes('drawing') && lv.includes('available'), lv.join());
});
console.log(`\n${n} Wednesday drawing tests passed`);
