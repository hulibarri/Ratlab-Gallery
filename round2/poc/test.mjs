// node round2/poc/test.mjs  (offline: synthetic fixtures, no network, no proxies)
import assert from 'node:assert/strict';
import { InventoryWatch } from './inventory-watch.mjs';
import { AlertMerger } from './alert-merge.mjs';
import { catalogPage, BEFORE, DROP, withState, ACCESS_DENIED } from './fixtures/make.mjs';
import { parseTiles } from '../../probe/parse.mjs';
let n = 0; const t = async (name, fn) => { await fn(); n++; console.log('ok', name); };
const P = '/store/accessories/';
const scripted = pages => { let i = 0; return async () => pages[Math.min(i++, pages.length - 1)]; };
const ok = items => ({ status: 200, html: catalogPage(items) });
const M = 60e3;

// ---- detector ----
await t('first read is a baseline, no alert', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE)]) });
  assert.equal((await w.tick()).events.length, 0);
});
await t('new products with enabled Add To Cart = available event', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), ok([...BEFORE, ...DROP])]) });
  await w.tick(); const { events } = await w.tick();
  assert.equal(events.length, 1); assert.equal(events[0].level, 'available'); assert.deepEqual(events[0].productIds, ['23301', '23302']);
});
await t('GPT 3: new ID that is only listed (coming soon) is not "available"', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), ok([...BEFORE, ...withState(DROP, 'coming-soon')])]) });
  await w.tick(); const { events } = await w.tick();
  assert.equal(events.length, 1); assert.equal(events[0].level, 'listed'); assert.equal(events[0].states['23301'], 'coming-soon');
});
await t('GPT 3: sold-out, disabled and drawing-entry tiles are not "available"', async () => {
  for (const s of ['sold-out', 'disabled', 'drawing']) {
    const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), ok([...BEFORE, ...withState(DROP, s)])]) });
    await w.tick(); const { events } = await w.tick();
    assert.equal(events[0].level, 'listed', s);
  }
});
await t('GPT 3: listed -> Add To Cart enabled raises available', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), ok([...BEFORE, ...withState(DROP, 'coming-soon')]), ok([...BEFORE, ...DROP])]) });
  await w.tick(); await w.tick(); const { events } = await w.tick();
  assert.equal(events[0].level, 'available'); assert.deepEqual(events[0].productIds, ['23301', '23302']);
});
await t('parseTiles reads per-product state', () => {
  const tiles = parseTiles(catalogPage([...BEFORE, ...withState(DROP.slice(0, 1), 'sold-out')]));
  assert.equal(tiles.find(x => x.id === '23301').state, 'sold-out'); assert.equal(tiles.find(x => x.id === '23143').state, 'available');
});
await t('sell-out (item removed) raises "unavailable", never "available"', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), ok(BEFORE.slice(1))]) });
  await w.tick(); const { events } = await w.tick();
  assert.equal(events.length, 1); assert.equal(events[0].level, 'unavailable'); assert.deepEqual(events[0].productIds, ['23143']);
});
await t('sold-out label raises "unavailable"', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), ok([...withState(BEFORE.slice(0, 1), 'sold-out'), ...BEFORE.slice(1)])]) });
  await w.tick(); const { events } = await w.tick(); assert.equal(events[0].states['23143'], 'sold-out');
});
await t('Akamai 403 opens the breaker, one health event, no further requests', async () => {
  let calls = 0; const pages = [ok(BEFORE), { status: 403, html: ACCESS_DENIED }, ok([...BEFORE, ...DROP])];
  const w = new InventoryWatch({ pages: [P], fetchPage: async () => pages[Math.min(calls++, 2)] });
  await w.tick(); const r = await w.tick();
  assert.equal(r.events[0].level, 'stopped'); assert.equal((await w.tick()).skipped, 'breaker open'); assert.equal(calls, 2);
});
await t('challenge page with 200 status also stops', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), { status: 200, html: '<title>Just a moment...</title>' }]) });
  await w.tick(); assert.equal((await w.tick()).events[0].level, 'stopped');
});
await t('empty parse is a warning, never an alert or a sell-out', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), { status: 200, html: '<html>redesign</html>' }, ok(BEFORE)]) });
  await w.tick(); assert.equal((await w.tick()).events[0].level, 'warn'); assert.equal((await w.tick()).events.length, 0);
});
await t('whole-page turnover is held for review', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), ok(DROP)]) });
  await w.tick(); assert.equal((await w.tick()).events[0].note, 'page turned over; held for review');
});

// ---- merger ----
const sender = (fail = 0) => { const sent = []; let f = fail; return { sent, send: async a => { if (f > 0) { f--; return { ok: false }; } sent.push(a); return { ok: true }; } }; };
await t('first source sends, second source within the window is recorded, not sent', async () => {
  const s = sender(); const m = new AlertMerger({ send: s.send });
  assert.equal((await m.signal({ source: 'direct', level: 'available', productIds: ['1'], at: 0 })).sent, true);
  const b = await m.signal({ source: 'discord', level: 'live', at: 30e3 }); assert.equal(b.sent, false); assert.equal(b.lagMs, 30e3); assert.equal(s.sent.length, 1);
});
await t('Discord first works the same way', async () => {
  const s = sender(); const m = new AlertMerger({ send: s.send });
  await m.signal({ source: 'discord', level: 'live', at: 0 }); const r = await m.signal({ source: 'direct', level: 'available', productIds: ['9'], at: 12e3 });
  assert.equal(s.sent.length, 1); assert.equal(r.duplicateOf, 'discord');
});
await t('GPT 1: two separate releases 45 min apart both send', async () => {
  const s = sender(); const m = new AlertMerger({ send: s.send });
  await m.signal({ source: 'direct', level: 'available', productIds: ['1'], at: 0 });
  await m.signal({ source: 'direct', level: 'available', productIds: ['2'], at: 45 * M });
  assert.equal(s.sent.length, 2);
});
await t('GPT 1: Discord LIVE 45 min after a release is a new release', async () => {
  const s = sender(); const m = new AlertMerger({ send: s.send });
  await m.signal({ source: 'discord', level: 'live', at: 0 }); await m.signal({ source: 'discord', level: 'live', at: 45 * M });
  assert.equal(s.sent.length, 2);
});
await t('GPT r2-1: disjoint product batches 2 min apart are separate releases (conservative)', async () => {
  const s = sender(); const m = new AlertMerger({ send: s.send });
  await m.signal({ source: 'direct', level: 'available', productIds: ['1'], at: 0 });
  await m.signal({ source: 'direct', level: 'available', productIds: ['2'], at: 2 * M });
  assert.equal(s.sent.length, 2);
});
await t('same product seen again by direct is the same release (no second push)', async () => {
  const s = sender(); const m = new AlertMerger({ send: s.send });
  await m.signal({ source: 'direct', level: 'available', productIds: ['1', '2'], at: 0 });
  assert.equal((await m.signal({ source: 'direct', level: 'available', productIds: ['2'], at: 3 * M })).sent, false);
  assert.equal(s.sent.length, 1);
});
await t('GPT r2-2: concurrent direct and Discord signals send once', async () => {
  let release; const gate = new Promise(r => (release = r)); let calls = 0;
  const m = new AlertMerger({ send: async () => { calls++; await gate; return true; } });
  const a = m.signal({ source: 'direct', level: 'available', productIds: ['A'], at: 1000 });
  const b = m.signal({ source: 'discord', level: 'live', at: 1001 });
  release(); await Promise.all([a, b]); assert.equal(calls, 1);
});
await t('GPT r2-3: Discord "incoming" is recorded, never a LIVE push', async () => {
  const s = sender(); const m = new AlertMerger({ send: s.send });
  assert.equal((await m.signal({ source: 'discord', level: 'incoming', at: 0 })).recordOnly, true); assert.equal(s.sent.length, 0);
});
await t('invalid level, unknown source, or direct without IDs is rejected', async () => {
  const s = sender(); const m = new AlertMerger({ send: s.send });
  assert.ok((await m.signal({ source: 'discord', at: 0 })).rejected);
  assert.ok((await m.signal({ source: 'direct', level: 'LIVE', productIds: ['1'], at: 0 })).rejected);
  assert.ok((await m.signal({ source: 'email', level: 'live', at: 0 })).rejected);
  assert.ok((await m.signal({ source: 'direct', level: 'available', at: 0 })).rejected);
  assert.equal(s.sent.length, 0);
});
await t('unspecified send return (undefined) is not treated as delivered', async () => {
  let calls = 0; const m = new AlertMerger({ send: async () => { calls++; return calls === 1 ? undefined : true; } });
  assert.equal((await m.signal({ source: 'discord', level: 'live', at: 0 })).sent, false);
  assert.equal((await m.signal({ source: 'discord', level: 'live', at: 1000 })).sent, true);
});
await t('GPT 2: failed delivery is retried by the next signal (other source)', async () => {
  const s = sender(1); const m = new AlertMerger({ send: s.send });
  const a = await m.signal({ source: 'direct', level: 'available', productIds: ['1'], at: 0 });
  const b = await m.signal({ source: 'discord', level: 'live', at: 20e3 });
  assert.equal(a.sent, false); assert.equal(b.sent, true); assert.equal(b.attempt, 2); assert.equal(s.sent.length, 1);
  assert.equal((await m.signal({ source: 'discord', level: 'live', at: 40e3 })).sent, false, 'no duplicate once delivered');
});
await t('GPT 2: a thrown send error also leaves the release undelivered', async () => {
  let n2 = 0; const m = new AlertMerger({ send: async () => { if (n2++ === 0) throw new Error('push down'); return { ok: true }; } });
  assert.equal((await m.signal({ source: 'discord', level: 'live', at: 0 })).sent, false);
  assert.equal((await m.signal({ source: 'direct', level: 'available', productIds: ['3'], at: 5e3 })).sent, true);
});
await t('GPT 3: a listed-only direct event never sends', async () => {
  const s = sender(); const m = new AlertMerger({ send: s.send });
  assert.equal((await m.signal({ source: 'direct', level: 'listed', productIds: ['1'], at: 0 })).recordOnly, true); assert.equal(s.sent.length, 0);
});
await t('GPT r2b-1: same product back in stock 7 days later sends again', async () => {
  const s = sender(); const m = new AlertMerger({ send: s.send });
  await m.signal({ source: 'direct', level: 'available', productIds: ['A'], at: 0 });
  assert.equal((await m.signal({ source: 'direct', level: 'available', productIds: ['A'], at: 7 * 24 * 3600e3 })).sent, true);
  assert.equal(s.sent.length, 2);
});
await t('sold out, then restocked 1 hour later, sends again', async () => {
  const s = sender(); const m = new AlertMerger({ send: s.send });
  await m.signal({ source: 'direct', level: 'available', productIds: ['A'], at: 0 });
  assert.equal((await m.signal({ source: 'direct', level: 'unavailable', productIds: ['A'], at: 20 * M })).recordOnly, true);
  assert.equal((await m.signal({ source: 'direct', level: 'available', productIds: ['A'], at: 80 * M })).sent, true);
  assert.equal(s.sent.length, 2);
});
await t('quick sell-out and restock within 10 min is not swallowed by the first release', async () => {
  const s = sender(); const m = new AlertMerger({ send: s.send });
  await m.signal({ source: 'direct', level: 'available', productIds: ['A'], at: 0 });
  await m.signal({ source: 'direct', level: 'unavailable', productIds: ['A'], at: 2 * M });
  assert.equal((await m.signal({ source: 'direct', level: 'available', productIds: ['A'], at: 5 * M })).sent, true);
});
await t('GPT r2b-2: an unresponsive send times out and does not block later signals', async () => {
  let calls = 0; const m = new AlertMerger({ sendTimeoutMs: 50, send: () => { calls++; return calls === 1 ? new Promise(() => {}) : true; } });
  const a = await m.signal({ source: 'direct', level: 'available', productIds: ['A'], at: 0 });
  const b = await m.signal({ source: 'discord', level: 'live', at: 1000 });
  assert.equal(a.sent, false); assert.equal(b.sent, true); assert.equal(calls, 2);
});
await t('every send carries idempotencyKey = releaseId (late duplicate protection)', async () => {
  const got = []; const m = new AlertMerger({ send: a => { got.push(a); return true; } });
  const r = await m.signal({ source: 'discord', level: 'live', at: 0 });
  assert.equal(got[0].idempotencyKey, r.releaseId);
});
await t('end to end: available -> one push, Discord echo suppressed', async () => {
  const s = sender(); const m = new AlertMerger({ send: s.send });
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), ok([...BEFORE, ...DROP])]), now: () => 5000,
    onEvent: e => e.type === 'inventory' && m.signal({ source: 'direct', level: e.level, productIds: e.productIds, at: e.at }) });
  await w.tick(); await w.tick(); await m.signal({ source: 'discord', level: 'live', at: 60e3 });
  assert.equal(s.sent.length, 1); assert.equal(s.sent[0].source, 'direct');
});
console.log(`\n${n} passed`);
