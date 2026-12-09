// GPT round 5 fixes (denial precedence, session identity, outage at cap, budget deadline) and the daily record.
// Fake Fly API and clock. Run: node sc-orchestrator/test/safety2.test.mjs
import assert from 'node:assert/strict';
import { Core, initState, EXIT_DENIED, HIST_EDGES } from '../src/core.js';
import { HIST_EDGES as MON_EDGES } from '../../fly-monitor/src/runner.mjs';

const at = s => Date.parse(s);
function rig({ start = '2026-12-15T16:00:00Z' } = {}) {
  let t = at(start);
  const fly = { state: 'stopped', exit: null, down: false, calls: [], stopWorks: true,
    async get() { if (this.down) throw new Error('offline'); return { id: 'm', region: 'lax', state: this.state, exit: this.exit }; },
    async start() { this.calls.push(['start', t]); if (this.down) throw new Error('offline'); this.state = 'started'; this.exit = null; },
    async stop() { this.calls.push(['stop', t]); if (this.down || !this.stopWorks) throw new Error('offline'); this.state = 'stopped'; this.exit = { code: 143, requested: true, at: t }; } };
  const reports = [];
  const s = initState({ enabled: true });
  const core = new Core({ state: s, fly, now: () => t, env: { CAP_USD: '4.50', RATE_USD_HOUR: '0.01834', IDLE_USD_MONTH: '0.30' }, report: async (st, a) => { reports.push({ st, a }); return true; } });
  core.ensureMonth(t);
  return { core, fly, s, reports, set: x => { t = at(x); }, get t() { return t; }, adv: m => { t += m * 60000; },
    async run(untilIso, hook) { while (t < at(untilIso)) { await hook?.(t); await core.tick(); t += 60000; } } };
}
const beating = r => async () => { if (r.fly.state === 'started' && r.s.session) await r.core.beat({ session: r.s.session.id, state: 'running', checks: 1 }); };
const starts = r => r.fly.calls.filter(c => c[0] === 'start').length;
let n = 0; const ok = async (name, fn) => { await fn(); n++; console.log('ok', name); };

await ok('denial exit wins when it coincides with the kill switch and a pending stop', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  r.fly.stopWorks = false; await r.core.control({ action: 'kill' }); assert.ok(r.s.pendingStop);
  r.fly.state = 'stopped'; r.fly.exit = { code: EXIT_DENIED, requested: false, at: r.t };
  await r.core.tick();
  assert.ok(r.s.breaker, 'denial lost behind the pending stop'); assert.equal(r.s.pendingStop, null);
  assert.equal(r.reports.filter(x => x.a?.kind === 'denial').length, 1);
});
await ok('denial exit wins at the cap; later windows and Discord wakes never start until the owner resets', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  r.s.month.runtimeMin = r.core.capHours() * 60; r.fly.state = 'stopped'; r.fly.exit = { code: EXIT_DENIED, at: r.t };
  await r.core.tick(); assert.ok(r.s.breaker);
  r.s.month.runtimeMin = 0;                                   // even with budget back (new month)
  await r.run('2026-12-16T19:00:00Z');
  assert.equal((await r.core.wake({ reason: 'discord-incoming', at: r.t })).woke, false);
  assert.equal(starts(r), 1);
});
await ok('an owner reset is not undone by the old denial exit still on the machine record', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  r.fly.state = 'stopped'; r.fly.exit = { code: EXIT_DENIED, at: r.t }; await r.core.tick(); assert.ok(r.s.breaker);
  await r.core.control({ action: 'reset-breaker', confirm: 'reset' });
  await r.run('2026-12-15T16:20:00Z', beating(r));
  assert.equal(r.s.breaker, null); assert.equal(starts(r), 2, 'did not restart after the reset');
  // a NEW denial exit later is latched again
  r.fly.state = 'stopped'; r.fly.exit = { code: EXIT_DENIED, at: r.t + 1 }; await r.core.tick(); assert.ok(r.s.breaker);
});
await ok('a requested stop (exit 143) or a planned end (exit 0) never latches the breaker', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  r.fly.state = 'stopped'; r.fly.exit = { code: EXIT_DENIED, requested: true, at: r.t }; await r.core.tick();
  assert.equal(r.s.breaker, null);
});
await ok('stale or missing session id: no baseline or telemetry change, told to stop', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  r.s.baseline = { '/store/accessories/': { cur: 'available' } };
  const lb = r.s.session.lastBeat;
  for (const b of [{ session: 'old', state: 'running', snapshot: { '/store/accessories/': { x: 'available' } } }, { state: 'running', snapshot: { '/store/accessories/': { y: 'available' } } }]) {
    const rep = await r.core.beat(b); assert.equal(rep.stop, true);
  }
  assert.deepEqual(r.s.baseline, { '/store/accessories/': { cur: 'available' } }); assert.equal(r.s.session.lastBeat, lb);
});
await ok('a denial reported by a stale session still opens the breaker (fail safe), without touching the baseline', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  r.s.baseline = { a: { 1: 'available' } };
  await r.core.beat({ session: 'old', state: 'blocked', breaker: { reason: '403' }, snapshot: { a: { 2: 'available' } } });
  assert.ok(r.s.breaker); assert.deepEqual(r.s.baseline, { a: { 1: 'available' } });
});
await ok('Fly outage at the cap: blind stop sent, pending stop kept and paced, confirmed when Fly answers; no start', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  r.s.month.runtimeMin = r.core.capHours() * 60; r.fly.down = true;
  await r.run('2026-12-15T16:40:00Z');
  const stops = r.fly.calls.filter(c => c[0] === 'stop').length;
  assert.ok(r.s.pendingStop?.blind); assert.ok(stops >= 10 && stops <= 13, `stops ${stops}`);
  assert.equal(r.reports.filter(x => x.a?.kind === 'stop-failed').length, 1);
  assert.equal(r.reports.filter(x => x.a?.kind === 'fly-unreachable').length, 1);
  r.fly.down = false; r.fly.state = 'stopped'; await r.core.tick();
  assert.equal(r.s.pendingStop, null); assert.equal(r.s.session, null); assert.equal(starts(r), 1);
});
await ok('outage while killed: blind stop too', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  r.fly.down = true; r.s.killed = { at: r.t }; await r.core.tick();
  assert.ok(r.fly.calls.some(c => c[0] === 'stop')); assert.ok(r.s.pendingStop);
});
await ok('budget deadline: the monitor is handed an end no later than the remaining budget allows', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  const full = r.core.session(); assert.equal(full.endAt, r.s.session.endAt); assert.ok(full.budgetEndAt > full.endAt);
  r.s.month.runtimeMin = r.core.availableHours(r.t) * 60 - 2 - 30;        // 30 min of budget left
  const s2 = r.core.session();
  assert.equal(s2.endAt, r.t + 30 * 60000); assert.equal(s2.budgetEndAt, r.t + 30 * 60000);
  const rep = await r.core.beat({ session: r.s.session.id, state: 'running' }); assert.equal(rep.endAt, r.t + 30 * 60000);
});
await ok('daily record: uptime, catalog accuracy, response times, failures, cost per PT day', async () => {
  const r = rig({ start: '2026-12-15T13:50:00Z' });
  const hook = async () => { if (r.fly.state === 'started' && r.s.session) await r.core.beat({ session: r.s.session.id, state: 'running',
    metrics: { reads: 4, ok: 4, p50: 1800, p95: 3200, max: 4100, hist: HIST_EDGES.map(e => (e === 1750 ? 3 : e === 4000 ? 1 : 0)), catalog: { '/store/accessories/': { reads: 3, compared: 3, matched: 3, tiles: 77, showing: 77 }, '/store/': { reads: 1, compared: 1, matched: 0, tiles: 30, showing: 31 } } } }); };
  await r.run('2026-12-15T15:00:00Z', hook);
  r.fly.state = 'stopped'; r.fly.exit = { code: 1, at: r.t };      // one crash: recovery restart counted
  await r.run('2026-12-15T15:10:00Z', hook);
  const d = r.core.summary().daily[0];
  assert.equal(d.date, '2026-12-15');
  assert.ok(d.uptimePct >= 90 && d.uptimePct <= 100, `uptime ${d.uptimePct}`);
  assert.equal(d.catalogAccuracyPct, 75); assert.equal(d.loadMsP50, 1750); assert.equal(d.loadMsP95, 4000); assert.equal(d.beatP50MedianMs, 1800); assert.equal(d.maxMs, 4100);
  assert.equal(d.pausedMin, 0); assert.equal(d.enabledMin, d.windowMin);
  assert.ok(d.restarts >= 1); assert.ok(d.errors >= 1); assert.ok(d.runtimeMin > 60); assert.ok(d.costUsd > 0.018 && d.costUsd < 0.03, `cost ${d.costUsd}`);
});
await ok('GPT round 6: paused, disabled and capped window minutes stay in the denominator, reported separately', async () => {
  const r = rig({ start: '2026-12-15T13:55:00Z' }); r.s.enabled = false;
  await r.run('2026-12-15T14:25:00Z');                         // 30 configured window minutes while disabled
  r.s.enabled = true; await r.run('2026-12-15T14:55:00Z', beating(r));
  const d = r.core.summary().daily[0];
  assert.equal(d.windowMin, d.pausedMin + d.enabledMin); assert.ok(Math.abs(d.pausedMin - 30) <= 1 && Math.abs(d.enabledMin - 30) <= 1, `paused ${d.pausedMin} enabled ${d.enabledMin}`);  // a minute is closed by the next tick
  assert.ok(d.uptimePct <= 50, `configured uptime ${d.uptimePct}`); assert.ok(d.enabledUptimePct >= 90, `enabled uptime ${d.enabledUptimePct}`);
});
await ok('GPT round 6: a 10-minute cron gap across midnight PT is split between the two dates', async () => {
  const r = rig({ start: '2026-12-16T07:55:00Z' });              // Tue 23:55 PT
  r.s.cfg.extra = { '2026-12-15': ['23:00', '23:59'], '2026-12-16': ['00:00', '01:00'] }; r.s.cfg.graceMin = 0; r.s.cfg.leadMin = 0;
  r.s.enabled = false; r.core.ledgerTick(r.t); r.core.ledgerTick(r.t + 10 * 60000);
  const L = r.s.ledger; assert.equal(L['2026-12-15'].windowMin, 4); assert.equal(L['2026-12-16'].windowMin, 5);
});
await ok('monitor and orchestrator use the same histogram edges', () => { assert.deepEqual(MON_EDGES, HIST_EDGES); });
await ok('GPT round 6: early clean exit, external stop and unknown exit each warn the owner (monitor-exited); no restart', async () => {
  for (const exit of [{ code: 0 }, { code: 143, requested: true }, null]) {
    const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
    r.fly.state = 'stopped'; r.fly.exit = exit && { ...exit, at: r.t }; await r.run('2026-12-15T16:20:00Z');
    assert.equal(starts(r), 1, JSON.stringify(exit)); assert.equal(r.reports.filter(x => x.a?.kind === 'monitor-exited').length, 1, JSON.stringify(exit));
  }
  // planned end (monitor said it is stopping) does not warn
  const p = rig(); await p.run('2026-12-15T16:05:00Z', beating(p));
  await p.core.beat({ session: p.s.session.id, state: 'stopping' }); p.fly.state = 'stopped'; p.fly.exit = { code: 0, at: p.t };
  await p.run('2026-12-15T16:10:00Z'); assert.equal(p.reports.filter(x => x.a?.kind === 'monitor-exited').length, 0);
});
await ok('Discord heads-up, incoming and LIVE each wake the browser outside the window (candidate A only sends heads); unknown refused', async () => {
  for (const reason of ['discord-heads', 'discord-incoming', 'discord-live']) {
    const r = rig({ start: '2026-12-18T04:45:00Z' });            // Thu 20:45 PT, outside the window
    const w = await r.core.wake({ reason, at: r.t });
    assert.equal(w.woke, true, reason); assert.equal(r.fly.state, 'started', reason); assert.equal(r.s.session.reason, 'discord wake');
  }
  const r = rig({ start: '2026-12-18T04:45:00Z' });
  assert.equal((await r.core.wake({ reason: 'discord-whatever' })).status, 400); assert.equal(r.fly.state, 'stopped');
  const live = await rig({ start: '2026-12-18T04:45:00Z' }).core.wake({ reason: 'discord-live', at: Date.parse('2026-12-18T04:45:00Z') });
  assert.ok(live.proposal);
});
// ---- owner drills: real failure paths, warnings sent as TEST ----
const monitorSim = r => async () => {          // a fake Fly monitor that obeys the drill handed out with its session
  if (r.fly.state !== 'started' || !r.s.session) return;
  if (r._booted !== r.s.session.id + r.fly.calls.length) {
    r._booted = r.s.session.id + r.fly.calls.length;
    const ses = r.core.session(); r._drill = ses.drill;
    if (ses.drill === 'crash') { r.fly.state = 'stopped'; r.fly.exit = { code: 1, at: r.t }; return; }
    if (ses.drill === 'denial-exit') { r.fly.state = 'stopped'; r.fly.exit = { code: EXIT_DENIED, at: r.t }; return; }
  }
  if (r._drill === 'silent') return;
  await r.core.beat({ session: r.s.session.id, state: 'running', checks: 1 });
};
await ok('drill crash: two recoveries, then monitor-crashing as a TEST push; machine left stopped', async () => {
  const r = rig({ start: '2026-12-18T20:00:00Z' }); r.s.enabled = false;
  await r.core.control({ action: 'drill', kind: 'crash' }); await r.core.control({ action: 'start', minutes: 10 });
  await r.run('2026-12-18T20:12:00Z', monitorSim(r));
  assert.equal(starts(r), 3); const w = r.reports.find(x => x.a?.kind === 'monitor-crashing');
  assert.ok(w && w.a.test === true && /^DRILL/.test(w.a.msg)); assert.equal(r.fly.state, 'stopped');
});
await ok('drill silent: watchdog restart, then monitor-silent (TEST) and the machine is stopped', async () => {
  const r = rig({ start: '2026-12-18T20:00:00Z' }); r.s.enabled = false;
  await r.core.control({ action: 'drill', kind: 'silent' }); await r.core.control({ action: 'start', minutes: 15 });
  await r.run('2026-12-18T20:14:00Z', monitorSim(r));
  const w = r.reports.find(x => x.a?.kind === 'monitor-silent'); assert.ok(w?.a.test);
  assert.equal(r.fly.state, 'stopped'); assert.equal(starts(r), 2);
});
await ok('watchdog restart when Fly first reports "stopping": restart happens once the stop is confirmed (live trial finding)', async () => {
  const r = rig({ start: '2026-12-18T20:00:00Z' }); r.s.enabled = false;
  const realStop = r.fly.stop; let slow = true;
  r.fly.stop = async function () { this.calls.push(['stop', r.t]); if (slow) { this.state = 'stopping'; slow = false; return; } this.state = 'stopped'; };
  await r.core.control({ action: 'drill', kind: 'silent' }); await r.core.control({ action: 'start', minutes: 15 });
  await r.run('2026-12-18T20:05:00Z', monitorSim(r));
  assert.ok(r.s.pendingStop?.restart, 'restart not remembered');
  r.fly.state = 'stopped'; r.fly.stop = realStop;
  await r.run('2026-12-18T20:14:00Z', monitorSim(r));
  assert.equal(starts(r), 2, 'restart dropped'); assert.ok(r.reports.find(x => x.a?.kind === 'monitor-silent')?.a.test);
  assert.equal(r.fly.state, 'stopped');
});
await ok('drill denial-exit: breaker latched by the exit code, denial TEST push, no restart until reset', async () => {
  const r = rig({ start: '2026-12-18T20:00:00Z' }); r.s.enabled = false;
  await r.core.control({ action: 'drill', kind: 'denial-exit' }); await r.core.control({ action: 'start', minutes: 10 });
  await r.run('2026-12-18T20:10:00Z', monitorSim(r));
  assert.ok(r.s.breaker); assert.equal(starts(r), 1); assert.ok(r.reports.find(x => x.a?.kind === 'denial')?.a.test);
  assert.equal((await r.core.control({ action: 'start', minutes: 3 })).ok, false);
  await r.core.control({ action: 'reset-breaker', confirm: 'reset' }); assert.equal(r.s.breaker, null);
});
await ok('drill cap: a running session is stopped and verified, cap-reached TEST push; the real month flag is untouched', async () => {
  const r = rig({ start: '2026-12-18T20:00:00Z' }); r.s.enabled = false;
  await r.core.control({ action: 'start', minutes: 10 }); await r.run('2026-12-18T20:03:00Z', monitorSim(r));
  await r.core.control({ action: 'drill', kind: 'cap', minutes: 3 });
  await r.run('2026-12-18T20:05:00Z', monitorSim(r));
  assert.equal(r.fly.state, 'stopped'); assert.equal(r.s.session, null);
  assert.ok(r.reports.find(x => x.a?.kind === 'cap-reached')?.a.test); assert.equal(r.s.month.warned?.cap, undefined);
  r.set('2026-12-18T20:10:00Z'); assert.equal(r.core.overCap(), false);
});
await ok('drills: one at a time, unknown kinds refused', async () => {
  const r = rig();
  assert.equal((await r.core.control({ action: 'drill', kind: 'nope' })).ok, false);
  await r.core.control({ action: 'drill', kind: 'cap' }); assert.equal((await r.core.control({ action: 'drill', kind: 'crash' })).ok, false);
});
console.log(`\n${n} round-5 safety, record and drill tests passed`);
