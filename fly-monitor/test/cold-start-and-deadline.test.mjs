// v3.2 (GPT rev 2 review, Dec 9 2026): drawing already open at a cold start, and a revised deadline reaching Drop Watch.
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

function rig({ scripts = {}, endMin = 12, baseline, extraPages = {}, sweep = false }) {
  let t = Date.parse('2026-12-09T16:28:00Z');
  const calls = {}, signals = [], beats = [], logs = [];
  const fetchPage = async path => {
    const i = calls[path] = (calls[path] ?? 0) + 1; t += 1500;
    if (extraPages[path]) return { ms: 1500, ...extraPages[path](i) };
    const s = scripts[path] ?? (() => ({ status: 200, html: page(LIVE[path] ?? LIVE['/store/accessories/'].slice(0, 6)) }));
    return { ms: 1500, ...s(i) };
  };
  const session = { sessionId: "s-wed", endAt: t + endMin * 60e3, baseline, sweep };
  return { run: () => runSession({ fetchPage, session, now: () => t, sleep: async ms => { t += ms; }, log: (k, o) => logs.push([k, o]),
    orch: { beat: async b => { beats.push(b); return {}; } }, signal: async s => { signals.push(s); return { ok: true }; } }), signals, beats, calls, logs, now: () => t };
}
const base = () => ({ [G]: Object.fromEntries(parseTilesAuto(page(DEC8)).map(x => [x.id, x.state])) });
let n = 0; const ok = async (name, fn) => { await fn(); n++; console.log('ok', name); };
const drawings = r => r.signals.filter(s => s.level === 'drawing');
const reads = r => Object.values(r.calls).reduce((a, b) => a + b, 0);
const banner = at => `<div class="banner">Gallery Drawing closes Wednesday 12/9 at ${at} PM ET.</div>`;

await ok('restart with no stored Gallery page while a drawing is open -> ONE drawing signal from the first read, verified count, prevState null', async () => {
  const r = rig({ baseline: {}, endMin: 20, scripts: { [G]: () => ({ status: 200, html: page(after()) }) } });
  await r.run();
  const d = drawings(r);
  assert.equal(d.length, 1);
  assert.deepEqual(d[0].productIds, ['23301', '23302', '23303']); assert.equal(d[0].drawing.pageCount, 3);
  assert.ok(d[0].products.every(p => p.prevState === null && p.state === 'drawing')); assert.equal(d[0].atStart, false);
  assert.equal(r.signals.filter(s => s.level === 'available').length, 0);
});
await ok('repeated 2-hourly sweeps without a baseline -> one signal per sweep, same putter ids (Drop Watch keeps one drawing and one alert)', async () => {
  const ids = [];
  for (let k = 0; k < 3; k++) {
    const r = rig({ baseline: {}, sweep: true, scripts: { [G]: () => ({ status: 200, html: page(after()) }) } });
    await r.run();
    assert.equal(drawings(r).length, 1); ids.push(drawings(r)[0].productIds.join(','));
  }
  assert.equal(new Set(ids).size, 1);
});
await ok('the next session with the stored page (drawing already reported) sends nothing again', async () => {
  const r1 = rig({ baseline: {}, endMin: 5, scripts: { [G]: () => ({ status: 200, html: page(after()) }) } });
  const out = await r1.run();
  const r2 = rig({ baseline: out.snapshot, endMin: 10, scripts: { [G]: () => ({ status: 200, html: page(after()) }) } });
  await r2.run();
  assert.equal(drawings(r1).length, 1); assert.equal(drawings(r2).length, 0);
});
await ok('cold start controls: Coming Soon, Drawing Closed and Sold Out pages give no drawing signal (nothing invented)', async () => {
  for (const st of ['soon', 'closed', 'sold']) {
    const r = rig({ baseline: {}, endMin: 5, scripts: { [G]: () => ({ status: 200, html: page(after(st)) }) } });
    await r.run();
    assert.equal(drawings(r).length, 0, st);
  }
});
await ok('cold start on a malformed page (store count disagrees) -> no drawing signal', async () => {
  const bad = () => page(after()).replace('Showing 3 results', 'Showing 9 results');
  const r = rig({ baseline: {}, endMin: 5, scripts: { [G]: () => ({ status: 200, html: bad() }) } });
  await r.run();
  assert.equal(drawings(r).length, 0);
});
await ok('cold start merchandise safety unchanged: available products on a first read are baseline only', async () => {
  const r = rig({ baseline: {}, endMin: 5 });
  await r.run();
  assert.equal(r.signals.filter(s => s.level === 'available').length, 0);
  assert.equal(drawings(r).length, 0);
});
await ok('revised catalog deadline (12:30 -> 12:00 PM ET) is re-signalled once, same putters, no extra reads', async () => {
  const script = i => ({ status: 200, html: page(i < 2 ? DEC8 : after(), i < 2 ? '' : banner(i < 5 ? '12:30' : '12:00')) });
  const r = rig({ baseline: base(), endMin: 20, scripts: { [G]: script } });
  await r.run();
  const d = drawings(r);
  assert.equal(d.length, 2);
  assert.equal(new Date(d[0].drawing.closes.at).toISOString(), '2026-12-09T17:30:00.000Z');
  assert.equal(new Date(d[1].drawing.closes.at).toISOString(), '2026-12-09T17:00:00.000Z');
  assert.equal(d[1].drawing.revision, true); assert.deepEqual(d[1].productIds, d[0].productIds);
  assert.ok(d[1].products.every(p => p.prevState === 'drawing'));
  const same = rig({ baseline: base(), endMin: 20, scripts: { [G]: i => ({ status: 200, html: page(i < 2 ? DEC8 : after(), i < 2 ? '' : banner('12:30')) }) } });
  await same.run();
  assert.equal(drawings(same).length, 1);                 // unchanged deadline: nothing re-sent
  assert.equal(reads(same), reads(r));                     // same number of page reads either way
});
await ok('a deadline first stated on the catalog after opening (none before) is passed on; none stated -> nothing sent', async () => {
  const r = rig({ baseline: base(), endMin: 20, scripts: { [G]: i => ({ status: 200, html: page(i < 2 ? DEC8 : after(), i < 5 ? '' : banner('12:30')) }) } });
  await r.run();
  const d = drawings(r);
  assert.equal(d.length, 2); assert.equal(d[0].drawing.closes, null); assert.equal(new Date(d[1].drawing.closes.at).toISOString(), '2026-12-09T17:30:00.000Z');
  const none = rig({ baseline: base(), endMin: 20, scripts: { [G]: i => ({ status: 200, html: page(i < 2 ? DEC8 : after()) }) } });
  await none.run();
  assert.equal(drawings(none).length, 1);
});
await ok('after the drawing closes, a deadline banner no longer triggers anything', async () => {
  const r = rig({ baseline: base(), endMin: 20, scripts: { [G]: i => ({ status: 200, html: page(i < 2 ? DEC8 : i < 4 ? after() : after('closed'), i < 4 ? '' : banner('12:00')) }) } });
  await r.run();
  assert.deepEqual(r.signals.filter(s => s.level.startsWith('drawing')).map(s => s.level), ['drawing', 'drawing-closed']);
});
console.log(`\n${n} cold start and deadline revision tests passed`);
