// GPT round 4 safety fixes: spend cap on every path, Christmas reserve, breaker before recovery, verified stop,
// owner warnings. Fake Fly API and fake clock. Run: node --experimental-default-type=module sc-orchestrator/test/safety.test.mjs
import assert from 'node:assert/strict';
import { Core, initState, DEFAULT_CFG, EXIT_DENIED } from '../src/core.js';
import { proposeWiden } from '../src/schedule.mjs';

const at = s => Date.parse(s);
function rig({ start = '2026-12-15T16:00:00Z', enabled = true, cap = '4.50', reportOk = true } = {}) {
  let t = at(start);
  const fly = { state: 'stopped', calls: [], exit: null, stopWorks: true, startWorks: true, getFails: false,
    async get() { if (this.getFails) throw new Error('down'); return { id: 'm1', region: 'lax', state: this.state, exit: this.exit }; },
    async start() { this.calls.push(['start', t]); if (!this.startWorks) throw new Error('Fly 500'); this.state = 'started'; this.exit = null; },
    async stop() { this.calls.push(['stop', t]); if (!this.stopWorks) throw new Error('Fly 503'); this.state = 'stopped'; this.exit = { code: 0, requested: true }; } };
  const reports = [];
  const s = initState({ enabled });
  const rep = { ok: reportOk };
  const core = new Core({ state: s, fly, now: () => t, env: { CAP_USD: cap, RATE_USD_HOUR: '0.01834', IDLE_USD_MONTH: '0.30' },
    report: async (st, alert) => { reports.push({ st, alert }); return rep.ok; } });
  core.ensureMonth(t);
  return { core, fly, s, reports, rep, set: x => { t = at(x); }, adv: ms => { t += ms; }, get t() { return t; },
    async run(untilIso, hook) { while (t < at(untilIso)) { await hook?.(t); await core.tick(); t += 60000; } } };
}
const beating = r => async () => { if (r.fly.state === 'started' && r.s.session) await r.core.beat({ session: r.s.session.id, state: 'running', checks: 1 }); };
const starts = r => r.fly.calls.filter(c => c[0] === 'start').length;
const capMin = r => r.core.capHours() * 60;
let n = 0; const ok = async (name, fn) => { await fn(); n++; console.log('ok', name); };

// ---- spend cap ----
await ok('cap: manual start, sweep-now, schedule, Discord wake and recovery all refuse once the cap is used', async () => {
  const r = rig({ start: '2026-12-18T20:00:00Z' }); r.s.month.runtimeMin = capMin(r);
  assert.equal((await r.core.control({ action: 'start', minutes: 30 })).error, 'monthly cap reached');
  assert.equal((await r.core.control({ action: 'sweep-now' })).ok, false);
  assert.equal((await r.core.wake({ reason: 'discord-incoming', at: r.t })).woke, false);
  r.set('2026-12-21T13:50:00Z'); await r.run('2026-12-21T16:00:00Z');        // Monday window
  assert.equal(starts(r), 0); assert.equal(r.core.summary().state, 'capped');
  assert.equal(r.core.session().run, false);
});
await ok('cap: a running manual session, sweep or wake is stopped when the cap is reached, and the owner is warned once', async () => {
  const r = rig({ start: '2026-12-18T20:00:00Z' });
  await r.core.control({ action: 'start', minutes: 60 });
  r.s.month.runtimeMin = capMin(r) - 5;
  await r.run('2026-12-18T20:10:00Z', beating(r));
  assert.equal(r.fly.state, 'stopped'); assert.equal(r.s.session, null);
  assert.equal(r.reports.filter(x => x.alert?.kind === 'cap-reached').length, 1);
  assert.ok(r.core.cost() <= 4.50, `cost ${r.core.cost()}`);
});
await ok('cap: 80% warning once a month', async () => {
  const r = rig({ start: '2026-12-18T20:00:00Z' }); r.s.month.runtimeMin = 0.81 * capMin(r);
  await r.run('2026-12-18T20:05:00Z');
  assert.equal(r.reports.filter(x => x.alert?.kind === 'cap-80').length, 1);
});
await ok('elapsed time, not ticks: a 20-minute cron gap while running is billed 20 minutes', async () => {
  const r = rig({ start: '2026-12-15T16:00:00Z' });
  await r.run('2026-12-15T16:05:00Z', beating(r)); const before = r.s.month.runtimeMin;
  r.adv(20 * 60000); await r.core.tick();
  assert.ok(r.s.month.runtimeMin - before >= 20, `billed ${r.s.month.runtimeMin - before}`);
});
await ok('Fly API outage while running: time keeps counting (conservative) and the owner is warned after 5 minutes', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r)); const before = r.s.month.runtimeMin;
  r.fly.getFails = true; await r.run('2026-12-15T16:12:00Z');
  assert.ok(r.s.month.runtimeMin - before >= 7);
  assert.equal(r.reports.filter(x => x.alert?.kind === 'fly-unreachable').length, 1);
});
await ok('month rollover resets the meter and the warnings', async () => {
  const r = rig({ start: '2026-12-31T23:00:00Z' }); r.s.month.runtimeMin = capMin(r); r.s.month.warned = { cap: 1 };
  r.set('2027-01-04T14:00:00Z'); await r.run('2027-01-04T14:10:00Z', beating(r));   // Mon Jan 4, 6:00 PT
  assert.equal(r.s.month.key, '2027-01'); assert.equal(starts(r), 1);
});
await ok('Christmas reserve: before Dec 15 other activity stops 10 h short of the cap; on Dec 15 the full cap is available', async () => {
  const r = rig({ start: '2026-12-14T15:00:00Z' });               // Mon Dec 14, 7:00 PT
  r.s.month.runtimeMin = capMin(r) - 9 * 60;                       // 9 h left in total: less than the 10 h reserve
  await r.run('2026-12-14T15:10:00Z', beating(r));
  assert.equal(starts(r), 0, 'Dec 14 used the Christmas reserve');
  assert.equal(r.core.summary().reservedHours, 10);
  r.set('2026-12-15T13:50:00Z'); await r.run('2026-12-15T14:10:00Z', beating(r));
  assert.equal(starts(r), 1, 'Christmas window did not start');
});

// ---- breaker / denial: fail closed ----
await ok('breaker is checked before recovery: machine stopped after a denial is never restarted', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  r.s.breaker = { reason: 'denied' }; r.fly.state = 'stopped'; r.fly.exit = { code: 1 };
  await r.run('2026-12-15T17:00:00Z');
  assert.equal(starts(r), 1); assert.equal(r.s.session, null);
});
await ok('exit code 3 (denial) opens the breaker even when the blocked beat never arrived; no restart; owner warned', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  r.fly.state = 'stopped'; r.fly.exit = { code: EXIT_DENIED };
  await r.run('2026-12-17T19:00:00Z');
  assert.equal(starts(r), 1); assert.ok(r.s.breaker);
  assert.equal(r.reports.filter(x => x.alert?.kind === 'denial').length, 1);
  assert.equal(r.reports.find(x => x.alert?.kind === 'denial').st, 'blocked');
});
await ok('unknown exit status: no restart (fail closed), paused for the rest of the window', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  r.fly.state = 'stopped'; r.fly.exit = null;
  await r.run('2026-12-15T17:00:00Z');
  assert.equal(starts(r), 1); assert.ok(r.s.errors.some(e => /fail closed/.test(e.msg)));
});
await ok('a crash exit (code 1 or out of memory) is restarted, at most twice', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  for (let i = 0; i < 3; i++) { r.fly.state = 'stopped'; r.fly.exit = i === 1 ? { code: 137, oom: true } : { code: 1 }; await r.run(new Date(r.t + 5 * 60000).toISOString(), beating(r)); }
  assert.equal(starts(r), 3); assert.equal(r.reports.filter(x => x.alert?.kind === 'monitor-crashing').length, 1);
});
await ok('breaker reset needs the explicit confirm and is logged', async () => {
  const r = rig(); r.s.breaker = { at: 1, reason: 'status 403' };
  assert.equal((await r.core.control({ action: 'reset-breaker' })).ok, false); assert.ok(r.s.breaker);
  assert.equal((await r.core.control({ action: 'reset-breaker', confirm: 'reset', by: 'owner' })).ok, true);
  assert.equal(r.s.breaker, null); assert.equal(r.s.breakerLog[0].reason, 'status 403');
});
await ok('denial warning that fails to send is kept and retried every tick until Drop Watch accepts it; restarts stay blocked', async () => {
  const r = rig({ reportOk: false }); await r.run('2026-12-15T16:05:00Z', beating(r));
  await r.core.beat({ session: r.s.session.id, state: 'blocked', breaker: { reason: '403' } });
  r.fly.state = 'stopped';
  await r.run('2026-12-15T16:10:00Z');
  const a = r.s.alerts.find(x => x.kind === 'denial'); assert.equal(a.sent, false); assert.ok(a.tries >= 5);
  r.rep.ok = true; await r.run('2026-12-15T16:12:00Z');
  assert.equal(a.sent, true); assert.equal(starts(r), 1);
});
await ok('watchdog restart obeys the breaker (no restart once a denial is recorded)', async () => {
  const r = rig(); await r.core.tick();          // starts in the window, never beats
  r.s.breaker = { reason: 'denied' };
  await r.run('2026-12-15T16:20:00Z');
  assert.equal(starts(r), 1); assert.equal(r.fly.state, 'stopped');
});

// ---- verified stop ----
await ok('kill with Fly stop failing: session kept, pendingStop retried, owner warned after 3 tries, closed only when Fly shows stopped', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  r.fly.stopWorks = false;
  const k = await r.core.control({ action: 'kill' });
  assert.equal(k.stopped, false); assert.ok(r.s.session); assert.ok(r.s.pendingStop);
  assert.equal(r.core.summary().state, 'killed');
  await r.run('2026-12-15T16:10:00Z');
  assert.ok(r.s.pendingStop.attempts >= 3); assert.equal(r.reports.filter(x => x.alert?.kind === 'stop-failed').length, 1);
  assert.ok((await r.core.beat({ session: r.s.session.id, state: 'running' })).stop, 'monitor not told to stop');
  r.fly.stopWorks = true; await r.run('2026-12-15T16:12:00Z');
  assert.equal(r.s.pendingStop, null); assert.equal(r.s.session, null); assert.equal(r.fly.state, 'stopped');
  assert.equal(starts(r), 1);
});
await ok('stop retries slow down after 10 fast tries (every 10 min), and no start happens while a stop is pending', async () => {
  const r = rig(); await r.run('2026-12-15T16:05:00Z', beating(r));
  r.fly.stopWorks = false; await r.core.control({ action: 'stop' });
  await r.run('2026-12-15T16:45:00Z');
  const stops = r.fly.calls.filter(c => c[0] === 'stop').length;
  assert.ok(stops <= 10 + 4, `stop calls ${stops}`);
  assert.equal(starts(r), 1);
  assert.equal((await r.core.control({ action: 'start' })).error, 'a stop is still being confirmed');
});
await ok('window close with stop failing does not report the session ended', async () => {
  const r = rig({ start: '2026-12-15T22:55:00Z' }); await r.run('2026-12-15T23:00:00Z', beating(r));
  r.fly.stopWorks = false; await r.run('2026-12-15T23:10:00Z', beating(r));
  assert.ok(r.s.session && r.s.pendingStop); assert.equal(r.s.history.length, 0);
});

// ---- start failures, schedule inputs ----
await ok('start failure warns the owner (start-failed)', async () => {
  const r = rig(); r.fly.startWorks = false; await r.core.tick();
  assert.equal(r.reports.filter(x => x.alert?.kind === 'start-failed').length, 1); assert.equal(r.s.session, null);
});
await ok('owner inputs validated: bad times, reversed windows and bad dates are refused', async () => {
  const r = rig();
  assert.equal((await r.core.control({ action: 'set-schedule', extra: { '2026-12-26': ['25:00', '26:00'] } })).ok, false);
  assert.equal((await r.core.control({ action: 'set-schedule', extra: { '2026-12-26': ['10:00', '09:00'] } })).ok, false);
  assert.equal((await r.core.control({ action: 'set-schedule', skip: ['12/24'] })).ok, false);
  assert.equal((await r.core.control({ action: 'set-schedule', reserves: [{ date: '2026-12-15', hours: 99 }] })).ok, false);
  assert.equal((await r.core.control({ action: 'set-schedule', extra: { '2026-12-26': ['08:00', '09:30'] } })).ok, true);
});
await ok('midnight and late-night widening stay inside 00:00-23:59', () => {
  for (const iso of ['2026-12-15T08:05:00Z', '2026-12-16T07:50:00Z', '2026-12-15T08:00:00Z']) {
    const p = proposeWiden(at(iso), DEFAULT_CFG);
    assert.ok(p.to.every(x => /^([01]\d|2[0-3]):[0-5]\d$/.test(x)), JSON.stringify(p));
  }
});
await ok('test-warning: simulated kinds only, marked test, nothing else changes', async () => {
  const r = rig();
  const w = await r.core.control({ action: 'test-warning', kind: 'denial' });
  assert.equal(w.ok, true); assert.equal(w.alert.test, true); assert.equal(r.s.breaker, null);
  assert.equal(r.reports.at(-1).st, 'blocked'); assert.equal(r.reports.at(-1).alert.test, true);
  assert.equal((await r.core.control({ action: 'test-warning', kind: 'nope' })).ok, false);
});
console.log(`\n${n} safety tests passed`);
