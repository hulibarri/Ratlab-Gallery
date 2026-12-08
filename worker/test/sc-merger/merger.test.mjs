// Merger section of the inventory thread's round2/poc/test.mjs (branch sc-monitor-tests), copied verbatim (lines 72-177),
// run against worker/src/merge.js. Its detector and live-markup tests stay in that thread.
import assert from 'node:assert/strict';
import { AlertMerger } from '../../src/merge.js';
let n = 0; const t = async (name, fn) => { try { await fn(); n++; console.log('PASS', name); } catch (e) { console.log('FAIL', name); console.log('     ' + e.message); process.exitCode = 1; } };
const M = 60e3;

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
