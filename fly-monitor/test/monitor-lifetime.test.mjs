// GPT round 4: durable signal delivery and the session-tied process lifetime. Fake clock, live catalog markup (Dec 8, 2026).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runSession, ACC, hardStopIn, HARD_STOP_MARGIN_MS, RETRY_FOR_MS, isAck } from '../src/runner.mjs';

const LIVE = JSON.parse(readFileSync(new URL('../../round2/poc/fixtures/live-2026-12-08.json', import.meta.url))).pages;
const page = arts => `<html><body><p>Showing ${arts.length} results</p>${arts.join('\n')}</body></html>`;
const STORE = LIVE[ACC].slice(0, 6);
const NEW = LIVE[ACC][0].replaceAll('23143', '29999');
const T0 = Date.parse('2026-12-15T13:55:00Z');     // 5:55 AM PST, window start with lead

// newFrom: accessory read number from which product 29999 is on the page. reply(signal, n): Drop Watch's answer.
function rig({ endMin = 10, newFrom = 3, reply = () => ({ ok: true }), baseline, beatReply = () => ({}) } = {}) {
  let t = T0, n = 0;
  const sends = [], beats = [];
  const fetchPage = async p => { t += 1500; const arts = p === ACC ? (++n >= newFrom ? [NEW, ...LIVE[ACC]] : LIVE[ACC]) : (LIVE[p] ?? STORE); return { status: 200, html: page(arts), ms: 1500 }; };
  const session = { sessionId: 'ses-x', endAt: T0 + endMin * 60e3, baseline };
  const deadlines = [];
  return { sends, beats, deadlines, get t() { return t; },
    run: () => runSession({ fetchPage, session, now: () => t, sleep: async ms => { t += ms; }, onDeadline: e => deadlines.push(e),
      orch: { beat: async b => { beats.push(b); return beatReply(b, t); } },
      signal: async s => { sends.push({ ...s, at: t }); const r = reply(s, sends.length, t); if (r instanceof Error) throw r; return r; } }) };
}
const of = (r, lvl) => r.sends.filter(s => s.level === lvl && s.productIds.includes('29999'));
const inSnap = b => !!b.snapshot[ACC]?.['29999'];
let n = 0; const ok = async (name, fn) => { await fn(); n++; console.log('ok', name); };

await ok('ack rules (GPT round 5): only an explicit ok:true counts, including duplicate and stale replies; empty or invalid does not', () => {
  assert.equal(isAck({ ok: true }), true); assert.equal(isAck({ ok: true, duplicate: true }), true); assert.equal(isAck({ ok: true, stale: true, sent: false }), true);
  assert.equal(isAck({}), false); assert.equal(isAck(undefined), false); assert.equal(isAck('ok'), false); assert.equal(isAck({ ok: 'true' }), false);
  assert.equal(isAck({ ok: true, logOnly: true }), true);
  assert.equal(isAck({ error: 'HTTP 503' }), false); assert.equal(isAck({ ok: false }), false); assert.equal(isAck(null), false);
});
await ok('503 then recovery: same eventId and original observedAt on the retry; baseline moves only after the ack', async () => {
  let fails = 2;
  const r = rig({ reply: s => (s.productIds.includes('29999') && fails-- > 0 ? { error: 'HTTP 503' } : { ok: true }) });
  await r.run();
  const d = of(r, 'discovered');
  assert.ok(d.length >= 2, `discovered sends ${d.length}`);
  assert.equal(new Set(d.map(s => s.eventId)).size, 1, 'eventId changed between retries');
  assert.equal(new Set(d.map(s => s.observedAt)).size, 1, 'observedAt changed between retries');
  assert.deepEqual(d.map(s => s.attempt), d.map((_, i) => i + 1));
  const firstAck = r.sends.findIndex(s => s.productIds.includes('29999') && s.attempt > 1 && s.level === 'available');
  assert.ok(firstAck >= 0 || of(r, 'available').length >= 1);
  assert.ok(inSnap(r.beats.at(-1)), 'acknowledged product not in the final baseline');
});
await ok('timeout (throws) is retried like a 503', async () => {
  let fails = 1;
  const r = rig({ reply: s => (s.productIds.includes('29999') && fails-- > 0 ? new Error('The operation was aborted due to timeout') : { ok: true }) });
  await r.run();
  assert.ok(of(r, 'discovered').length >= 2); assert.ok(inSnap(r.beats.at(-1)));
});
await ok('non-ack (200 with ok:false) is not delivery', async () => {
  const r = rig({ reply: s => (s.productIds.includes('29999') ? { ok: false, error: 'rejected' } : { ok: true }) });
  await r.run();
  assert.ok(of(r, 'available').length > 1, 'no retry after ok:false');
  assert.ok(!r.beats.some(inSnap), 'unacknowledged product reached the baseline');
});
await ok('retries stop after 15 minutes and are reported as undelivered; product stays out of the baseline', async () => {
  const r = rig({ endMin: 30, reply: s => (s.productIds.includes('29999') ? { error: 'HTTP 503' } : { ok: true }) });
  await r.run();
  const d = of(r, 'discovered');
  assert.ok(d.at(-1).at - d[0].at <= RETRY_FOR_MS + 30000, 'retried past 15 minutes');
  assert.ok(d.length <= 12, `too many retries ${d.length}`);
  const last = r.beats.at(-1);
  assert.ok(!inSnap(last)); assert.ok(last.outbox.undelivered >= 1);
  assert.ok(last.errors.some(e => /undelivered/.test(e.msg)));
});
await ok('crash before delivery: next session starts from the old baseline and signals the product again (new eventId)', async () => {
  const a = rig({ endMin: 2, reply: s => (s.productIds.includes('29999') ? { error: 'HTTP 503' } : { ok: true }) });
  await a.run();
  const baseline = a.beats.at(-1).snapshot;           // what the orchestrator stored
  assert.ok(!baseline[ACC]['29999']);
  const b = rig({ baseline, newFrom: 1 });             // "restart": product already on the page
  await b.run();
  const d = of(b, 'discovered');
  assert.equal(d.length, 1); assert.equal(d[0].atStart, true);
  assert.notEqual(d[0].eventId, of(a, 'discovered')[0].eventId);
  assert.ok(inSnap(b.beats.at(-1)));
});
await ok('late duplicate: Drop Watch answers duplicate for an eventId it already has -> treated as delivered, no further retry', async () => {
  const seen = new Set(); let lost = true;
  // first attempt reaches Drop Watch but the reply is lost (timeout); the retry gets {ok:true, duplicate:true}
  const r = rig({ reply: s => { const dup = seen.has(s.eventId); seen.add(s.eventId); if (s.productIds.includes('29999') && s.level === 'discovered' && lost) { lost = false; return new Error('timeout'); } return dup ? { ok: true, duplicate: true } : { ok: true }; } });
  await r.run();
  assert.equal(of(r, 'discovered').length, 2); assert.ok(inSnap(r.beats.at(-1)));
});
await ok('end of session: pending signals get a last try before the final beat', async () => {
  let fails = 1;
  const r = rig({ endMin: 1, newFrom: 3, reply: s => (s.productIds.includes('29999') && s.level === 'available' && fails-- > 0 ? { error: 'HTTP 503' } : { ok: true }) });
  await r.run();
  assert.ok(of(r, 'available').length >= 2); assert.equal(r.beats.at(-1).outbox.pending, 0);
});
await ok('full weekday window (6:00-15:00 PT + lead/grace = 550 min) in one process: runs to the end, no early hard stop', async () => {
  const r = rig({ endMin: 550, newFrom: 1e9 });
  const res = await r.run();
  assert.equal(res.stopReason, 'window end');
  assert.ok(r.t - T0 >= 550 * 60e3 && r.t - T0 <= 551 * 60e3, `ran ${(r.t - T0) / 60e3} min`);
  assert.ok(r.beats.length >= 540, `beats ${r.beats.length}`);
  // the process hard stop armed for this session is past its end: 550 + 10 min, not 170
  assert.equal(hardStopIn(T0 + 550 * 60e3, T0), 560 * 60e3);
  assert.ok(hardStopIn(T0 + 550 * 60e3, T0) > 170 * 60e3);
});
await ok('a Discord-wake session that runs into the window is extended by the orchestrator; the deadline moves with it', async () => {
  const winEnd = T0 + 120 * 60e3;
  const r = rig({ endMin: 20, newFrom: 1e9, beatReply: () => ({ endAt: winEnd }) });
  const res = await r.run();
  assert.equal(res.stopReason, 'window end'); assert.ok(r.t >= winEnd);
  assert.deepEqual(r.deadlines, [winEnd]);
  assert.equal(hardStopIn(winEnd, T0), 120 * 60e3 + HARD_STOP_MARGIN_MS);
});
await ok('hard stop is never more than 12 h away and never under a minute', () => {
  assert.equal(hardStopIn(T0 + 30 * 3600e3, T0), 12 * 3600e3);
  assert.equal(hardStopIn(T0 - 3600e3, T0), 60000);
});
await ok('denial: final blocked beat retried until the orchestrator answers', async () => {
  let t = T0, beatTries = 0;
  const res = await runSession({ session: { sessionId: 'b', endAt: T0 + 600e3 }, now: () => t, sleep: async ms => { t += ms; },
    fetchPage: async () => ({ status: 403, html: '<html>Access Denied</html>', ms: 100 }), signal: async () => ({ ok: true }),
    orch: { beat: async b => { if (b.state === 'blocked') { beatTries++; return beatTries < 3 ? { error: 'HTTP 503' } : { stop: true }; } return {}; } } });
  assert.ok(res.blocked); assert.equal(beatTries, 3);
});
await ok('drill signal: one test:true signal through the outbox, then the same eventId again answered as duplicate', async () => {
  let t = T0; const seen = new Set(), sends = [], beats = [];
  await runSession({ session: { sessionId: 'd1', endAt: T0 + 60e3, drill: 'signal' }, now: () => t, sleep: async ms => { t += ms; },
    fetchPage: async p => { t += 1500; return { status: 200, html: page(p === ACC ? LIVE[ACC] : (LIVE[p] ?? STORE)), ms: 1500 }; },
    signal: async s => { sends.push(s); const dup = seen.has(s.eventId); seen.add(s.eventId); return dup ? { ok: true, duplicate: true } : { ok: true }; },
    orch: { beat: async b => { beats.push(b); return {}; } } });
  const d = sends.filter(s => s.path === '/drill');
  assert.equal(d.length, 2); assert.equal(d[0].test, true); assert.equal(d[0].eventId, d[1].eventId);
  const res = beats.at(-1).drill; assert.equal(res.delivered, true); assert.equal(res.duplicateAck, true);
  assert.ok(!Object.keys(beats.at(-1).snapshot).includes('/drill'));
});
console.log(`\n${n} delivery and lifetime tests passed`);
