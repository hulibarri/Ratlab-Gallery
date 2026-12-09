// GPT round 7: idempotent Discord wakes (eventId / eid), no second slot while awake, accepted vs started vs first beat;
// ledger counts every scheduled minute of a gap as unknown. Run: node sc-orchestrator/test/wake-ledger.test.mjs
import assert from 'node:assert/strict';
import { Core, initState } from '../src/core.js';

const at = s => Date.parse(s);
function rig(start = '2026-12-18T04:45:00Z') {   // Thu Dec 17, 8:45 PM PT: outside the window
  let t = at(start);
  const fly = { state: 'stopped', starts: 0, async get() { return { id: 'm', region: 'lax', state: this.state }; },
    async start() { this.starts++; this.state = 'started'; }, async stop() { this.state = 'stopped'; } };
  const s = initState({ enabled: true });
  const c = new Core({ state: s, fly, now: () => t, env: { CAP_USD: '4.50', RATE_USD_HOUR: '0.02232', IDLE_USD_MONTH: '0.15' }, report: async () => true });
  c.ensureMonth(t);
  return { c, s, fly, adv: m => { t += m * 60000; }, get t() { return t; } };
}
let n = 0;
const ok = async (name, fn) => { await fn(); n++; console.log('ok', name); };

await ok('Drop Watch eid is the idempotency key: a repeat with a new nonce/time changes nothing', async () => {
  const r = rig();
  const a = await r.c.wake({ reason: 'discord-heads', eid: 'X:heads', at: r.t });
  assert.equal(a.woke, true); assert.equal(a.accepted, true);
  r.adv(0.5);
  const b = await r.c.wake({ reason: 'discord-heads', eid: 'X:heads', at: r.t });
  assert.equal(b.duplicate, true); assert.equal(b.woke, false); assert.equal(r.s.wake.count, 1); assert.equal(r.fly.starts, 1);
});
await ok('a duplicate after the wake ended does not wake again', async () => {
  const r = rig();
  await r.c.wake({ reason: 'discord-heads', eventId: 'Y:heads' });
  r.adv(45); await r.c.tick();
  const b = await r.c.wake({ reason: 'discord-heads', eventId: 'Y:heads' });
  assert.equal(b.duplicate, true); assert.equal(r.s.wake.count, 1);
});
await ok('LIVE for the same drop while awake extends the open wake without a second slot, capped at 2x the wake length', async () => {
  const r = rig(); const t0 = r.t;
  await r.c.wake({ reason: 'discord-heads', eid: 'Z:heads' });
  const end0 = r.s.session.endAt;
  r.adv(15);
  const b = await r.c.wake({ reason: 'discord-live', eid: 'Z:live' });
  assert.equal(b.extended, true); assert.equal(b.woke, false); assert.equal(r.s.wake.count, 1);
  assert.ok(r.s.session.endAt > end0, 'session end moved');
  r.adv(15);
  await r.c.wake({ reason: 'discord-live', eid: 'Z:live2' });
  assert.ok(r.s.wake.until <= t0 + 40 * 60000, 'never past 40 min from acceptance');
  assert.equal(r.s.wake.count, 1);
});
await ok('two distinct releases on one day use the two slots; a third is refused', async () => {
  const r = rig();
  assert.equal((await r.c.wake({ reason: 'discord-heads', eid: 'A' })).woke, true);
  r.adv(50); await r.c.tick();
  assert.equal((await r.c.wake({ reason: 'discord-heads', eid: 'B' })).woke, true);
  r.adv(50); await r.c.tick();
  const c3 = await r.c.wake({ reason: 'discord-heads', eid: 'C' });
  assert.equal(c3.woke, false); assert.equal(c3.why, 'daily wake limit reached'); assert.equal(r.s.wake.count, 2);
});
await ok('accepted, machine started and first beat are reported separately', async () => {
  const r = rig();
  r.fly.start = async function () { this.starts++; this.state = 'starting'; };
  const a = await r.c.wake({ reason: 'discord-heads', eid: 'P' });
  assert.equal(a.accepted, true); assert.equal(a.firstBeatAt, null);
  r.adv(1); await r.c.tick();
  assert.equal(r.c.wakeProgress().machineStarted, true);
  await r.c.beat({ session: r.s.session.id, state: 'running', checks: 1 });
  assert.ok(r.c.wakeProgress().firstBeatAt);
  assert.ok(r.c.summary('t').wakeState.acceptedAt);
});
await ok('a wake while blocked by the breaker is not accepted', async () => {
  const r = rig(); r.s.breaker = { at: r.t, reason: 'denial' };
  const a = await r.c.wake({ reason: 'discord-heads', eid: 'Q' });
  assert.equal(a.accepted, false); assert.equal(r.fly.starts, 0);
});
await ok('a 3-hour gap in a window: 180 window minutes, 178 unknown, none counted covered', async () => {
  const r = rig('2026-12-15T15:00:00Z');   // Tue 7:00 PT
  r.c.ledgerTick(r.t); r.adv(180); r.c.ledgerTick(r.t);
  const d = r.c.report14(r.t).find(x => x.date === '2026-12-15');
  assert.equal(d.windowMin, 180); assert.equal(d.unknownMin, 178); assert.equal(d.coveredMin, 0);
});
await ok('a manual session that ends while the schedule is disabled is labelled "schedule disabled", not an access denial', async () => {
  const r = rig(); r.s.enabled = false;
  await r.c.control({ action: 'start', minutes: 3 });
  for (let i = 0; i < 5; i++) { r.adv(1); await r.c.beat({ session: r.s.session?.id, state: 'running', checks: i }); await r.c.tick(); }
  const h = r.s.history.at(-1);
  assert.ok(h, 'session closed'); assert.doesNotMatch(h.stopReason, /denial/); assert.equal(r.s.breaker, null);
});
console.log(`${n} wake and ledger tests passed`);
