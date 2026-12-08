// node poc/test.mjs  (offline: synthetic fixtures, no network, no proxies)
import assert from 'node:assert/strict';
import { InventoryWatch } from './inventory-watch.mjs';
import { AlertMerger } from './alert-merge.mjs';
import { catalogPage, BEFORE, DROP, ACCESS_DENIED } from './fixtures/make.mjs';
let n = 0; const t = async (name, fn) => { await fn(); n++; console.log('ok', name); };
const P = '/store/accessories/';
const scripted = pages => { let i = 0; return async () => pages[Math.min(i++, pages.length - 1)]; };
const ok = items => ({ status: 200, html: catalogPage(items) });

await t('first read is a baseline, no alert', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE)]) });
  assert.equal((await w.tick()).events.length, 0);
});
await t('new products = inventory event with their IDs', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), ok([...BEFORE, ...DROP])]) });
  await w.tick(); const { events } = await w.tick();
  assert.equal(events.length, 1); assert.equal(events[0].type, 'inventory'); assert.deepEqual(events[0].added, ['23301', '23302']);
});
await t('sell-out (items removed) is not an alert', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), ok(BEFORE.slice(1))]) });
  await w.tick(); assert.equal((await w.tick()).events.length, 0);
});
await t('Akamai 403 opens the breaker, one health event, no further requests', async () => {
  let calls = 0; const pages = [ok(BEFORE), { status: 403, html: ACCESS_DENIED }, ok([...BEFORE, ...DROP])];
  const w = new InventoryWatch({ pages: [P], fetchPage: async () => pages[Math.min(calls++, 2)] });
  await w.tick(); const r = await w.tick();
  assert.equal(r.events[0].type, 'health'); assert.equal(r.events[0].level, 'stopped');
  assert.equal((await w.tick()).skipped, 'breaker open'); assert.equal(calls, 2, 'no request after the denial');
});
await t('challenge page with 200 status also stops', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), { status: 200, html: '<title>Just a moment...</title>' }]) });
  await w.tick(); assert.equal((await w.tick()).events[0].level, 'stopped');
});
await t('empty parse is a warning, never an alert or a sell-out', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), { status: 200, html: '<html>redesign</html>' }, ok(BEFORE)]) });
  await w.tick(); const r = await w.tick(); assert.equal(r.events[0].level, 'warn'); assert.equal((await w.tick()).events.length, 0);
});
await t('whole-page turnover is held for review', async () => {
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), ok(DROP)]) });
  await w.tick(); assert.equal((await w.tick()).events[0].note, 'page turned over; held for review');
});
await t('merger: first source sends, second source is recorded, not sent', async () => {
  const sent = []; const m = new AlertMerger({ send: async a => { sent.push(a); return 'ok'; } });
  const a = await m.signal({ source: 'direct', at: 1000 }); const b = await m.signal({ source: 'discord', at: 31000 });
  assert.equal(a.sent, true); assert.equal(b.sent, false); assert.equal(b.lagMs, 30000); assert.equal(sent.length, 1);
});
await t('merger: Discord first works the same way', async () => {
  const sent = []; const m = new AlertMerger({ send: async a => { sent.push(a); } });
  await m.signal({ source: 'discord', at: 0 }); const r = await m.signal({ source: 'direct', at: 12000 });
  assert.equal(sent[0].source, 'discord'); assert.equal(r.duplicateOf, 'discord');
});
await t('merger: a later release (after the gap) sends again', async () => {
  const sent = []; const m = new AlertMerger({ send: async a => { sent.push(a); } });
  await m.signal({ source: 'direct', at: 0 }); await m.signal({ source: 'direct', at: 4 * 3600e3 });
  assert.equal(sent.length, 2);
});
await t('end to end: inventory event -> one push, Discord echo suppressed', async () => {
  const sent = []; const m = new AlertMerger({ send: async a => { sent.push(a); } });
  const w = new InventoryWatch({ pages: [P], fetchPage: scripted([ok(BEFORE), ok([...BEFORE, ...DROP])]),
    now: () => 5000, onEvent: e => e.type === 'inventory' && m.signal({ source: 'direct', at: e.at, detail: e.added }) });
  await w.tick(); await w.tick(); await m.signal({ source: 'discord', at: 60000 });
  assert.equal(sent.length, 1); assert.equal(sent[0].source, 'direct');
});
console.log(`\n${n} passed`);
