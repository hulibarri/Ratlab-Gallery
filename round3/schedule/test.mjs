// Run: node round3/schedule/test.mjs
import assert from 'node:assert/strict';
import { pt, shouldRun, decide, discordWake, proposeWiden, monthlyHours } from './schedule.mjs';

const MT = ['08:15', '09:45'];
const cfg = { weekly: { 1: MT, 2: MT, 3: MT, 4: MT }, skip: ['2026-12-24', '2026-12-31'], extra: { '2026-12-26': ['08:00', '10:00'] }, leadMin: 5, graceMin: 5, monthlyCapHours: 40 };
let n = 0; const ok = (name, fn) => { fn(); n++; console.log('ok', name); };

// DST: Pacific 8:10 is 16:10 UTC in winter (PST, UTC-8) and 15:10 UTC in summer (PDT, UTC-7).
ok('winter start at 08:10 PST = 16:10 UTC', () => {
  assert.equal(shouldRun(Date.parse('2027-01-05T16:09:00Z'), cfg), false);
  assert.equal(shouldRun(Date.parse('2027-01-05T16:10:00Z'), cfg), true);
});
ok('summer start at 08:10 PDT = 15:10 UTC', () => {
  assert.equal(shouldRun(Date.parse('2026-07-14T15:09:00Z'), cfg), false);
  assert.equal(shouldRun(Date.parse('2026-07-14T15:10:00Z'), cfg), true);
  assert.equal(shouldRun(Date.parse('2026-07-14T16:10:00Z'), cfg), true); // still inside 8:10-9:50 PDT
  assert.equal(shouldRun(Date.parse('2026-07-14T16:50:00Z'), cfg), false); // 9:50 PDT
});
ok('DST change days (Mon Mar 15 2027 after spring-forward; Mon Nov 2 2026 after fall-back)', () => {
  assert.equal(shouldRun(Date.parse('2027-03-15T15:20:00Z'), cfg), true);  // 8:20 PDT
  assert.equal(shouldRun(Date.parse('2026-11-02T16:20:00Z'), cfg), true);  // 8:20 PST
  assert.equal(shouldRun(Date.parse('2026-11-02T15:20:00Z'), cfg), false); // 7:20 PST
});
ok('weekend and Friday idle', () => {
  assert.equal(shouldRun(Date.parse('2027-01-08T16:30:00Z'), cfg), false); // Fri
  assert.equal(shouldRun(Date.parse('2027-01-09T16:30:00Z'), cfg), false); // Sat
});
ok('holiday skip and extra date', () => {
  assert.equal(shouldRun(Date.parse('2026-12-24T16:30:00Z'), cfg), false); // Thu, skipped
  assert.equal(shouldRun(Date.parse('2026-12-26T16:05:00Z'), cfg), true);  // Sat extra 8:00-10:00 (lead 7:55)
});
ok('decide: start, none, stop, breaker, cap', () => {
  const t = Date.parse('2027-01-05T16:30:00Z');
  assert.equal(decide(t, cfg, { running: false }).action, 'start');
  assert.equal(decide(t, cfg, { running: true }).action, 'none');
  assert.equal(decide(Date.parse('2027-01-05T18:00:00Z'), cfg, { running: true }).action, 'stop');
  assert.equal(decide(t, cfg, { running: true, breaker: true }).action, 'stop');
  assert.equal(decide(t, cfg, { running: false, breaker: true }).action, 'none');
  assert.equal(decide(t, cfg, { running: false, hoursThisMonth: 40 }).action, 'none');
});
ok('discord wake outside window is bounded (20 min, 2 per day)', () => {
  const t = Date.parse('2027-01-08T19:00:00Z'); // Fri 11:00 PT
  let s = discordWake(t, cfg, { running: false });
  assert.equal(decide(t + 60000, cfg, s).action, 'start');
  assert.equal(decide(t + 21 * 60000, cfg, { ...s, running: true }).action, 'stop');
  s = discordWake(t + 3600000, cfg, s); s = discordWake(t + 7200000, cfg, s);
  assert.equal(s.wakesToday, 2);
  assert.ok(s.wakeUntil < t + 7200000 + 60000); // third wake refused
});
ok('widen proposal for an out-of-window drop', () => {
  assert.equal(proposeWiden(Date.parse('2027-01-05T16:32:00Z'), cfg), null); // 8:32 inside
  const p = proposeWiden(Date.parse('2027-01-05T18:40:00Z'), cfg);          // Tue 10:40 PT
  assert.deepEqual(p.to, ['08:15', '10:55']);
  const f = proposeWiden(Date.parse('2027-01-08T16:40:00Z'), cfg);          // Fri 8:40
  assert.deepEqual(f.to, ['08:25', '08:55']);
});
ok('monthly hours: Jan 2027 Mon-Thu window = 16 days x 100 min', () => {
  const c = { weekly: cfg.weekly, leadMin: 5, graceMin: 5 };
  assert.equal(monthlyHours(c, 2027, 1), 16 * 100 / 60);
  assert.equal(pt(Date.parse('2027-01-31T12:00:00Z')).date, '2027-01-31');
});
console.log(`\n${n} schedule tests passed`);
