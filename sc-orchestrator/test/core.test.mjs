// Orchestrator tests with a fake Fly API and a fake clock. Run: node sc-orchestrator/test/core.test.mjs
import assert from 'node:assert/strict';
import { Core, initState, DEFAULT_CFG } from '../src/core.js';
import { verify, signedHeaders } from '../src/index.js';

// Most tests pin the original Mon-Thu 8:15-10:15 PT window and a $2 cap to exercise the logic; the last test checks the live defaults.
const T = ['08:15', '10:15'];
const TEST_CFG = { ...structuredClone(DEFAULT_CFG), weekly: { 1: T, 2: T, 3: T, 4: T }, weeklyFrom: [], sweepEveryMin: 0 };   // sweeps tested on their own
const at = s => Date.parse(s);
function rig({ start = '2026-12-15T16:00:00Z', enabled = true, env = {}, cfg = TEST_CFG } = {}) {
  let t = at(start);
  const fly = { state: 'stopped', calls: [], fail: false, exit: null,
    async get() { if (this.fail) throw new Error('down'); return { id: 'm1', region: 'lax', state: this.state, exit: this.exit }; },
    async start() { this.calls.push(['start', t]); this.state = 'started'; },
    async stop() { this.calls.push(['stop', t]); this.state = 'stopped'; } };
  const reports = [];
  const s = initState({ enabled, cfg: structuredClone(cfg) });
  const core = new Core({ state: s, fly, now: () => t, env: { CAP_USD: '2', RATE_USD_HOUR: '0.01834', IDLE_USD_MONTH: '0.30', SIGNAL_URL: 'https://x/signal', ...env }, report: async st => reports.push(st) });
  return { core, fly, s, reports, set: x => { t = at(x); }, adv: ms => { t += ms; }, get t() { return t; },
    // run cron minute by minute; optional per-minute hook (e.g. the monitor beating)
    async run(untilIso, hook) { while (t < at(untilIso)) { await hook?.(t); await core.tick(); t += 60000; } } };
}
const beating = r => async () => { if (r.fly.state === 'started' && r.s.session) await r.core.beat({ session: r.s.session.id, state: 'running', checks: 1 }); };
let n = 0; const ok = async (name, fn) => { await fn(); n++; console.log('ok', name); };

await ok('disabled by default: nothing starts until enabled', async () => {
  const r = rig({ enabled: false }); await r.run('2026-12-15T17:00:00Z'); assert.equal(r.fly.calls.length, 0);
});
await ok('Tue Dec 15 (PST): starts 8:10 PT (16:10 UTC), stops 10:20 PT (18:20 UTC), ~130 min billed', async () => {
  const r = rig(); await r.run('2026-12-15T19:00:00Z', beating(r));
  assert.deepEqual(r.fly.calls.map(c => [c[0], new Date(c[1]).toISOString().slice(11, 16)]), [['start', '16:10'], ['stop', '18:20']]);
  assert.equal(r.s.month.runtimeMin, 130); assert.equal(r.s.history.at(-1).stopReason, 'window closed');
});
await ok('summer (PDT): starts 8:10 PT = 15:10 UTC', async () => {
  const r = rig({ start: '2027-06-15T14:00:00Z' }); await r.run('2027-06-15T16:00:00Z', beating(r));
  assert.equal(new Date(r.fly.calls[0][1]).toISOString().slice(11, 16), '15:10');
});
await ok('Fri, Sat, Sun: no start', async () => {
  const r = rig({ start: '2026-12-18T15:00:00Z' }); await r.run('2026-12-21T07:00:00Z'); assert.equal(r.fly.calls.length, 0);
});
await ok('session handed to the monitor: end time, stored baseline, signal URL', async () => {
  const r = rig(); await r.run('2026-12-15T16:11:00Z');
  r.s.baseline = { '/store/accessories/': { 1: 'available' } };
  const ses = r.core.session();
  assert.equal(ses.run, true); assert.equal(new Date(ses.endAt).toISOString().slice(11, 16), '18:20');
  assert.deepEqual(ses.baseline, r.s.baseline); assert.equal(ses.signalUrl, 'https://x/signal');
});
await ok('watchdog: no heartbeat for 3 min -> one restart; still silent at 6 min -> owner error, machine stopped for the window (round 5)', async () => {
  const r = rig(); await r.run('2026-12-15T16:30:00Z');   // never beats
  const kinds = r.fly.calls.map(c => c[0]);
  assert.deepEqual(kinds, ['start', 'stop', 'start', 'stop']); assert.equal(r.fly.state, 'stopped');
  assert.ok(r.s.errors.some(e => /not responding/.test(e.msg))); assert.ok(r.reports.includes('error'));
});
await ok('recovery: machine dies mid-window -> restarted, at most twice per session', async () => {
  const r = rig();
  await r.run('2026-12-15T16:30:00Z', beating(r));
  for (let i = 0; i < 4; i++) { r.fly.state = 'stopped'; r.fly.exit = { code: 1 }; await r.run(new Date(r.t + 5 * 60000).toISOString(), beating(r)); }
  const starts = r.fly.calls.filter(c => c[0] === 'start').length;
  assert.equal(starts, 3); assert.ok(r.s.errors.some(e => /gave up/.test(e.msg)));
});
await ok('denial: blocked beat opens breaker, monitor told to stop, no starts on later days until reset', async () => {
  const r = rig(); await r.run('2026-12-15T16:20:00Z', beating(r));
  const reply = await r.core.beat({ session: r.s.session.id, state: 'blocked', breaker: { reason: 'status 403, access-denied page' } });
  assert.equal(reply.stop, true); assert.ok(r.s.breaker);
  r.fly.state = 'stopped';                                // the monitor exits on its own
  await r.run('2026-12-17T19:00:00Z');                    // Wed and Thu windows pass
  assert.equal(r.fly.calls.filter(c => c[0] === 'start').length, 1);
  assert.equal(r.core.summary().state, 'blocked');
  await r.core.control({ action: 'reset-breaker', confirm: 'reset' });
  r.set('2026-12-21T16:00:00Z'); await r.run('2026-12-21T16:15:00Z', beating(r));   // Monday
  assert.equal(r.fly.calls.filter(c => c[0] === 'start').length, 2);
});
await ok('kill switch: stops now, never starts until unkill', async () => {
  const r = rig(); await r.run('2026-12-15T16:20:00Z', beating(r));
  await r.core.control({ action: 'kill' }); assert.equal(r.fly.state, 'stopped');
  await r.run('2026-12-16T19:00:00Z'); assert.equal(r.fly.calls.filter(c => c[0] === 'start').length, 1);
  assert.equal(r.core.summary().state, 'killed');
  assert.equal((await r.core.control({ action: 'start' })).ok, false);
  await r.core.control({ action: 'unkill' }); r.set('2026-12-17T16:00:00Z'); await r.run('2026-12-17T16:15:00Z', beating(r));
  assert.equal(r.fly.calls.filter(c => c[0] === 'start').length, 2);
});
await ok('manual start from the dashboard outside the window runs its minutes, then stops', async () => {
  const r = rig({ start: '2026-12-18T20:00:00Z' });       // Friday noon PT
  assert.equal((await r.core.control({ action: 'start', minutes: 15 })).ok, true);
  await r.run('2026-12-18T20:30:00Z', beating(r));
  const stop = r.fly.calls.find(c => c[0] === 'stop'); assert.ok(stop);
  assert.ok(stop[1] - at('2026-12-18T20:00:00Z') <= 16 * 60000);
});
await ok('manual start works while the schedule is disabled (owner test), and still stops at its end', async () => {
  const r = rig({ start: '2026-12-15T22:00:00Z', enabled: false });
  assert.equal((await r.core.control({ action: 'start', minutes: 5 })).ok, true);
  await r.run('2026-12-15T22:12:00Z', beating(r));
  assert.deepEqual(r.fly.calls.map(c => c[0]), ['start', 'stop']);
  assert.ok(r.fly.calls[1][1] - at('2026-12-15T22:00:00Z') <= 6 * 60000);
});
await ok('manual stop inside the window holds until the next window (no instant restart)', async () => {
  const r = rig(); await r.run('2026-12-15T16:20:00Z', beating(r));
  await r.core.control({ action: 'stop' });
  await r.run('2026-12-15T16:25:00Z', beating(r));
  // decide() would start it again in the window; manual stop is a pause for this window only
  assert.equal(r.fly.calls.filter(c => c[0] === 'start').length, 1, 'restarted after manual stop');
});
await ok('Discord incoming outside the window wakes the browser at once for 20 min, 2 per day', async () => {
  const r = rig({ start: '2026-12-18T19:00:00Z' });       // Friday 11:00 PT
  await r.core.tick();
  const w = await r.core.wake({ reason: 'discord-incoming', at: r.t });
  assert.equal(w.woke, true); assert.equal(r.fly.state, 'started');
  await r.run('2026-12-18T19:30:00Z', beating(r)); assert.equal(r.fly.state, 'stopped');
  assert.equal((await r.core.wake({ reason: 'discord-incoming', at: r.t })).woke, true);
  await r.run('2026-12-18T20:00:00Z', beating(r));
  assert.equal((await r.core.wake({ reason: 'discord-incoming', at: r.t })).woke, false);
});
await ok('Discord incoming inside the window: no extra start (already running)', async () => {
  const r = rig(); await r.run('2026-12-15T16:30:00Z', beating(r));
  const w = await r.core.wake({ reason: 'discord-incoming', at: r.t });
  assert.equal(w.woke, false); assert.equal(w.inWindow, true);
});
await ok('Discord LIVE outside the window -> widening proposal; owner approves it', async () => {
  const r = rig({ start: '2026-12-15T19:40:00Z' });       // Tue 11:40 PT, after the window
  const w = await r.core.wake({ reason: 'discord-live', at: r.t });
  assert.deepEqual(w.proposal.to, ['08:15', '11:55']);
  assert.equal((await r.core.control({ action: 'approve-widen', proposal: r.s.proposals[0].at })).ok, true);
  assert.deepEqual(r.s.cfg.weekly[2], ['08:15', '11:55']);
});
await ok('holiday skip and special-release extra dates', async () => {
  const r = rig({ start: '2026-12-24T15:00:00Z' });
  await r.core.control({ action: 'set-schedule', skip: ['2026-12-24'], extra: { '2026-12-26': ['08:00', '09:30'] } });
  await r.run('2026-12-24T19:00:00Z'); assert.equal(r.fly.calls.length, 0);        // Thu, skipped
  r.set('2026-12-26T15:30:00Z'); await r.run('2026-12-26T18:30:00Z', beating(r)); // Sat, special
  assert.equal(new Date(r.fly.calls[0][1]).toISOString().slice(11, 16), '15:55');
});
await ok('spend cap: no start once the month would exceed $2', async () => {
  const r = rig(); r.s.month = { key: '2026-12', runtimeMin: Math.ceil(r.core.capHours() * 60), starts: 0, wakes: 0 };
  await r.run('2026-12-15T17:00:00Z'); assert.equal(r.fly.calls.length, 0);
  assert.ok(r.core.cost() <= 2.0 + 0.02);
});
await ok('Fly API down: tick logs an error and does nothing else', async () => {
  const r = rig(); r.fly.fail = true; await r.run('2026-12-15T16:15:00Z');
  assert.equal(r.fly.calls.length, 0); assert.ok(r.s.errors.some(e => /fly get failed/.test(e.msg)));
});
await ok('machine started by hand in Fly during the window is adopted (watchdog and cap apply)', async () => {
  const r = rig({ start: '2026-12-15T16:30:00Z' }); r.fly.state = 'started';
  await r.core.tick(); assert.equal(r.s.session.reason, 'adopted');
});
await ok('status: next windows, cost, schedule for the dashboard', async () => {
  const r = rig({ start: '2026-12-14T12:00:00Z' });
  const st = r.core.summary();
  assert.equal(st.nextWindows.length, 5);
  assert.equal(new Date(st.nextWindows[0].start).toISOString(), '2026-12-14T16:10:00.000Z');
  assert.equal(new Date(st.nextWindows[0].end).toISOString(), '2026-12-14T18:20:00.000Z');
  assert.equal(st.nextWindows[4].date, '2026-12-21');     // Mon-Thu, then next Monday
  assert.equal(st.capUsd, 2);
});
await ok('full month (Jan 2027, minute ticks): runtime and cost under the $2 cap at 2 GB and 4 GB rates', async () => {
  for (const [rate, max] of [['0.01834', 1.10], ['0.03478', 1.70]]) {
    const r = rig({ start: '2027-01-01T08:00:00Z', env: { RATE_USD_HOUR: rate } });
    await r.run('2027-02-01T08:00:00Z', beating(r));
    assert.equal(r.s.month.runtimeMin, 16 * 130, `rate ${rate}`);   // 16 Mon-Thu days x 130 min
    assert.ok(r.core.cost() <= max, `cost ${r.core.cost()} at ${rate}`);
    console.log(`   Jan 2027 at $${rate}/h: ${(r.s.month.runtimeMin / 60).toFixed(1)} h, $${r.core.cost()}`);
  }
});
await ok('HMAC: valid signature accepted; tampered body, wrong key, stale timestamp rejected', async () => {
  const body = JSON.stringify({ a: 1 }), ts = Date.now(), h = await signedHeaders('k1', body, ts);
  assert.equal(await verify('k1', h['X-RL-Ts'], h['X-RL-Sig'], body, ts), true);
  assert.equal(await verify('k1', h['X-RL-Ts'], h['X-RL-Sig'], body + ' ', ts), false);
  assert.equal(await verify('k2', h['X-RL-Ts'], h['X-RL-Sig'], body, ts), false);
  assert.equal(await verify('k1', h['X-RL-Ts'], h['X-RL-Sig'], body, ts + 121000), false);
});
await ok('discovery sweeps: every 2 h outside the window, each ends when the monitor reports done', async () => {
  const r = rig({ start: '2026-12-19T08:00:00Z', cfg: DEFAULT_CFG, env: { CAP_USD: '4.50' } });   // Sat midnight PT
  const sweepBeat = async () => { const ses = r.s.session; if (ses?.sweep && r.fly.state === 'started' && r.t - ses.startedAt >= 2 * 60000) { await r.core.beat({ session: ses.id, state: 'stopping', checks: 4, discovered: 0 }); r.fly.state = 'stopped'; } };
  await r.run('2026-12-20T08:00:00Z', sweepBeat);
  const starts = r.fly.calls.filter(c => c[0] === 'start').length;
  assert.equal(starts, 12, `sweeps ${starts}`);
  assert.equal(r.s.history.filter(h => h.stopReason === 'sweep done').length, 12);
  assert.ok(r.s.month.runtimeMin <= 12 * 3, `runtime ${r.s.month.runtimeMin}`);
  assert.equal(r.core.session().run, false);
});
await ok('sweeps pause near a window; none while disabled, killed or blocked', async () => {
  const r = rig({ start: '2026-12-21T13:45:00Z', cfg: DEFAULT_CFG, env: { CAP_USD: '4.50' } });   // Mon 5:45 PT, window starts 5:55 with lead
  await r.core.tick();
  assert.equal(r.fly.calls.length, 0, 'sweep right before a window');
  const off = rig({ start: '2026-12-19T08:00:00Z', cfg: DEFAULT_CFG, enabled: false }); await off.run('2026-12-19T12:00:00Z'); assert.equal(off.fly.calls.length, 0);
  const k = rig({ start: '2026-12-19T08:00:00Z', cfg: DEFAULT_CFG }); k.s.killed = { at: 1 }; await k.run('2026-12-19T12:00:00Z'); assert.equal(k.fly.calls.length, 0);
  const b = rig({ start: '2026-12-19T08:00:00Z', cfg: DEFAULT_CFG }); b.s.breaker = { at: 1 }; await b.run('2026-12-19T12:00:00Z'); assert.equal(b.fly.calls.length, 0);
});
await ok('live defaults (Vincent, $4.50): from Jan 1, 2027 Mon-Fri 6:00-13:00 PT, Friday runs, a long month stays under the cap at the lax 2 GB rate', async () => {
  const r = rig({ start: '2027-01-01T08:00:00Z', cfg: DEFAULT_CFG, env: { CAP_USD: '4.50', RATE_USD_HOUR: '0.02232', IDLE_USD_MONTH: '0.15' } });
  await r.run('2027-01-02T08:00:00Z', beating(r));      // Fri Jan 1, PST
  const hm = r.fly.calls.map(c => c[0] + ' ' + new Date(c[1]).toISOString().slice(11, 16));
  assert.ok(hm.includes('start 13:55') && hm.includes('stop 21:05'), hm.join(', '));   // window 5:55 AM-1:05 PM PST; the rest are sweeps
  const m = rig({ start: '2027-03-01T08:00:00Z', cfg: DEFAULT_CFG, env: { CAP_USD: '4.50', RATE_USD_HOUR: '0.02232', IDLE_USD_MONTH: '0.15' } });   // 23 weekdays, DST change, with sweeps
  const both = async () => { await beating(m)(); const ses = m.s.session; if (ses?.sweep && m.fly.state === 'started' && m.t - ses.startedAt >= 2 * 60000) { await m.core.beat({ session: ses.id, state: 'stopping' }); m.fly.state = 'stopped'; } };
  await m.run('2027-04-01T07:00:00Z', both);
  console.log(`   Mar 2027 defaults incl. sweeps: ${(m.s.month.runtimeMin / 60).toFixed(1)} h, ${m.s.month.starts} starts, $${m.core.cost()}`);
  assert.ok(m.core.cost() <= 4.50);
});
console.log(`\n${n} orchestrator tests passed`);
