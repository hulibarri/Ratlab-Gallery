// v3 turnover confirmation vs ORDINARY merchandise (accessories / apparel / store pages), on the real Dec 8 captures.
// Confirms: normal drops (products added, few removed) never touch the turnover path (no extra read, same signals as v2);
// a whole-page holiday replacement is confirmed and reported instead of swallowed; a glitch page is held, nothing moves.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runSession, ACC } from '../src/runner.mjs';
import { InventoryWatch } from '../src/lib/inventory-watch.mjs';

const LIVE = JSON.parse(readFileSync(new URL('../../round2/poc/fixtures/live-2026-12-08.json', import.meta.url))).pages;
const page = arts => `<html><body><p>Showing ${arts.length} results</p>${arts.join('\n')}</body></html>`;
const avail = a => a.replace(/<a class="disAddtoCardBtn"([^>]*?)href="javascript:void\(0\)" id="AddToCartSimple-(\d+)"([^>]*?) style="display: none;">SOLD OUT<\/a>/,
  (_, x, id, y) => `<a class=""${x}href="/store/scottyproduct/addtocartplp/?productId=${id}" id="AddToCartSimple-${id}"${y}>Add To Cart</a>`).replace('tocart disAddtoCardDiv', 'tocart');
// New holiday products built from real accessory tiles: new ids, names and slugs, Add To Cart.
const holiday = (n, from = 0) => Array.from({ length: n }, (_, i) => { const src = LIVE[ACC][(from + i) % LIVE[ACC].length], oid = src.match(/productTile-(\d+)/)[1], os = src.match(/\/store\/([a-z0-9-]+)"/)[1], on = src.match(/title="([^"]+)"/)[1];
  const id = String(40000 + from + i); return avail(src.replaceAll(oid, id).replaceAll(os, 'holiday-test-' + id).replaceAll(`title="${on}"`, `title="Holiday Test ${id}"`)); });
const scripted = seq => { let i = 0; const calls = []; return { calls, fetchPage: async p => { calls.push(p); return { status: 200, html: seq[Math.min(i++, seq.length - 1)] }; } }; };
let n = 0; const ok = async (name, fn) => { await fn(); n++; console.log('ok', name); };

await ok('Christmas-style drop: 8 new Add To Cart accessories added to the 31 -> available at once, no confirmation read', async () => {
  const f = scripted([page(LIVE[ACC]), page([...holiday(8), ...LIVE[ACC]])]);
  const w = new InventoryWatch({ pages: [ACC], fetchPage: f.fetchPage });
  await w.tick(); const r = await w.tick();
  assert.equal(f.calls.length, 2, 'no extra read');
  const a = r.events.find(e => e.level === 'available'); assert.equal(a.productIds.length, 8);
  assert.ok(!r.events.some(e => e.type === 'health'));
});
await ok('old accessories sell out and drop off while new ones land (40% replaced) -> normal path, available + unavailable as v2', async () => {
  const base = LIVE[ACC].slice(0, 10).map(avail), next = [...base.slice(4), ...holiday(4)];
  const f = scripted([page(base), page(next)]);
  const w = new InventoryWatch({ pages: [ACC], fetchPage: f.fetchPage });
  await w.tick(); const r = await w.tick();
  assert.equal(f.calls.length, 2);
  assert.equal(r.events.find(e => e.level === 'available').productIds.length, 4);
  assert.equal(r.events.find(e => e.level === 'unavailable').productIds.length, 4);
});
await ok('whole accessories page replaced by a holiday collection -> confirmed by ONE extra read, every new product reported available (v2 swallowed this)', async () => {
  const before = LIVE[ACC].slice(0, 6), after = holiday(8);
  const f = scripted([page(before), page(after), page(after)]);
  const w = new InventoryWatch({ pages: [ACC], fetchPage: f.fetchPage });
  await w.tick(); const r = await w.tick();
  assert.equal(f.calls.length, 3, 'exactly one extra read');
  assert.ok(r.events.some(e => e.level === 'info' && /confirmed/.test(e.note)));
  assert.equal(r.events.find(e => e.level === 'available').productIds.length, 8);
});
await ok('live drop churn between the two reads (one product sells out and disappears) -> still confirmed, the newer read is used', async () => {
  const before = LIVE[ACC].slice(0, 6), after = holiday(8), after2 = after.slice(1);
  const f = scripted([page(before), page(after), page(after2)]);
  const w = new InventoryWatch({ pages: [ACC], fetchPage: f.fetchPage });
  await w.tick(); const r = await w.tick();
  assert.equal(r.events.find(e => e.level === 'available').productIds.length, 7);
  assert.equal(Object.keys(w.snap[ACC]).length, 7);
});
await ok('glitch: one wrong page, then the real page again -> held, nothing signalled, stored page unchanged', async () => {
  const before = LIVE[ACC].slice(0, 6), wrong = LIVE['/store/apparel/'].slice(0, 6);
  const f = scripted([page(before), page(wrong), page(before), page(before)]);
  const w = new InventoryWatch({ pages: [ACC], fetchPage: f.fetchPage });
  await w.tick(); const r = await w.tick();
  assert.ok(r.events.some(e => e.level === 'warn' && /did not confirm/.test(e.note)));
  assert.ok(!r.events.some(e => e.type === 'inventory'));
  const r2 = await w.tick(); assert.equal(r2.events.length, 0);
});
await ok('the store serves another monitored page (all already available there) at the accessories address twice -> no merchandise release', async () => {
  const STORE = '/store/', storeTiles = holiday(5, 100);
  const html = { [STORE]: page(storeTiles) }; let accCall = 0, t = Date.parse('2026-12-15T16:15:00Z'); const signals = [];
  await runSession({ session: { sessionId: 'w', endAt: t + 6 * 60e3 }, now: () => t, sleep: async ms => { t += ms; },
    fetchPage: async p => { t += 1500; if (p === ACC) { accCall++; return { status: 200, ms: 1, html: page(accCall < 6 ? LIVE[ACC].slice(0, 6) : storeTiles) }; } return { status: 200, ms: 1, html: html[p] ?? page(LIVE[p] ?? LIVE[ACC].slice(0, 6)) }; },
    orch: { beat: async () => ({}) }, signal: async s => { signals.push(s); return { ok: true }; } });
  assert.equal(signals.filter(s => s.level === 'available' && s.path === ACC).length, 0, JSON.stringify(signals.map(s => [s.level, s.path])));
});
await ok('session: 30 min of an unchanged catalog -> the same number of page reads as v2 (no extra reads, frequency unchanged)', async () => {
  let t = Date.parse('2026-12-15T16:15:00Z'); const calls = {};
  await runSession({ session: { sessionId: 'q', endAt: t + 30 * 60e3 }, now: () => t, sleep: async ms => { t += ms; },
    fetchPage: async p => { calls[p] = (calls[p] ?? 0) + 1; t += 1500; return { status: 200, ms: 1500, html: page(LIVE[p] ?? LIVE[ACC].slice(0, 6)) }; },
    orch: { beat: async () => ({}) }, signal: async () => ({ ok: true }) });
  const total = Object.values(calls).reduce((a, b) => a + b, 0);
  assert.ok(calls[ACC] >= 80 && calls[ACC] <= 92, 'accessories every ~20 s: ' + calls[ACC]);
  assert.ok(total - calls[ACC] >= 27 && total - calls[ACC] <= 31, 'other pages every ~60 s round-robin: ' + (total - calls[ACC]));
});
console.log(`\n${n} merchandise turnover tests passed`);
