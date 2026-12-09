// Vincent's Dec 9 cost decision: meter at the lax price, Mon-Fri 6:00-13:00 PT from Jan 1, 2027, December unchanged.
// Run: node sc-orchestrator/test/cost-schedule.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Core, initState, DEFAULT_CFG } from '../src/core.js';
import { shouldRun, monthlyHours, weeklyAt } from '../src/schedule.mjs';

const toml = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
const v = k => toml.match(new RegExp(`^${k} = "([^"]+)"`, 'm'))[1];
const ENV = { CAP_USD: v('CAP_USD'), RATE_USD_HOUR: v('RATE_USD_HOUR'), IDLE_USD_MONTH: v('IDLE_USD_MONTH') };
const at = s => Date.parse(s);
let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('ok', name); };

ok('deployed meter uses the lax price and the real disk size, cap stays $4.50', () => {
  assert.equal(ENV.CAP_USD, '4.50');
  const lax = 0.000005167 * 1.199519231 * 3600;
  assert.ok(Math.abs(+ENV.RATE_USD_HOUR - lax) < 0.0001, `rate ${ENV.RATE_USD_HOUR} vs lax ${lax.toFixed(5)}`);
  assert.ok(+ENV.IDLE_USD_MONTH >= 0.9 * 0.15, 'idle covers about 0.9 GB of stopped rootfs');
});

ok('December schedule unchanged: Thu Dec 31 2:30 PM PT, Mon Dec 14 2:59 PM PT and the Christmas Drop still run', () => {
  assert.equal(shouldRun(at('2026-12-31T22:30:00Z'), DEFAULT_CFG), true);
  assert.equal(shouldRun(at('2026-12-14T22:59:00Z'), DEFAULT_CFG), true);
  assert.equal(shouldRun(at('2026-12-15T16:32:00Z'), DEFAULT_CFG), true);
});

ok('from Jan 1, 2027: Mon-Fri 6:00-13:00 PT with 5 min lead and grace', () => {
  const c = DEFAULT_CFG;
  assert.equal(shouldRun(at('2027-01-04T13:55:00Z'), c), true);   // Mon 5:55 PT (lead)
  assert.equal(shouldRun(at('2027-01-04T13:54:00Z'), c), false);
  assert.equal(shouldRun(at('2027-01-04T16:32:00Z'), c), true);   // 8:32 PT
  assert.equal(shouldRun(at('2027-01-04T17:34:00Z'), c), true);   // 9:34 PT, latest drop seen
  assert.equal(shouldRun(at('2027-01-04T21:04:00Z'), c), true);   // 13:04 PT (grace)
  assert.equal(shouldRun(at('2027-01-04T21:05:00Z'), c), false);  // 13:05 PT
  assert.equal(shouldRun(at('2027-01-04T22:30:00Z'), c), false);  // 14:30 PT
  assert.equal(shouldRun(at('2027-01-02T17:00:00Z'), c), false);  // Saturday
  assert.deepEqual(weeklyAt('2026-12-31', c)[4], ['06:00', '15:00']);
  assert.deepEqual(weeklyAt('2027-01-01', c)[5], ['06:00', '13:00']);
});

ok('a stored version 3 schedule is replaced by the new one; owner skip and extra dates are kept', () => {
  const s = initState({ cfg: { version: 3, weekly: { 1: ['06:00', '15:00'] }, skip: ['2026-12-24'], extra: { '2027-01-09': ['08:00', '10:00'] } } });
  assert.equal(s.cfg.version, DEFAULT_CFG.version);
  assert.equal(s.cfg.weeklyFrom[0].from, '2027-01-01');
  assert.deepEqual(s.cfg.skip, ['2026-12-24']);
  assert.ok(s.cfg.extra['2027-01-09']);
});

ok('cap hours at the real price: (4.50 - idle) / rate, 10 h held for Dec 15', () => {
  const s = initState({ enabled: true });
  const t = at('2026-12-09T07:00:00Z');
  const c = new Core({ state: s, fly: {}, now: () => t, env: ENV, report: async () => true });
  c.ensureMonth(t);
  const cap = (4.50 - +ENV.IDLE_USD_MONTH) / +ENV.RATE_USD_HOUR;
  assert.ok(Math.abs(c.capHours() - cap) < 1e-9);
  assert.equal(c.reservedHours(t), 10);
  assert.ok(cap > 190 && cap < 200, `cap ${cap.toFixed(1)} h`);
});

ok('December fits under the corrected cap; full months on the new schedule stay under $4.50 at the lax price', () => {
  const rate = +ENV.RATE_USD_HOUR, idle = +ENV.IDLE_USD_MONTH, capH = (4.50 - idle) / rate;
  const sweepsH = 300 * 2 / 60; // about 280-310 two-minute sweeps a month
  // December: the monitor went live Dec 8; 1.0 h used by Dec 9 05:30 UTC, then the scheduled windows to Dec 31.
  let decMin = 60; for (let t = at('2026-12-09T05:30:00Z'); t < at('2027-01-01T08:00:00Z'); t += 60000) if (shouldRun(t, DEFAULT_CFG)) decMin++;
  const dec = decMin / 60, jan = monthlyHours(DEFAULT_CFG, 2027, 1), mar = monthlyHours(DEFAULT_CFG, 2027, 3);
  assert.ok(dec + sweepsH < capH, `Dec ${dec.toFixed(1)} h`);
  for (const [m, h] of [['Jan', jan], ['Mar', mar]]) assert.ok(idle + (h + sweepsH) * rate < 4.50, `${m} ${h.toFixed(1)} h -> $${(idle + (h + sweepsH) * rate).toFixed(2)}`);
  assert.ok(jan < monthlyHours(DEFAULT_CFG, 2026, 12), 'January window hours are lower than a full December');
});

ok('status separates accrued cost (days so far) from the conservative month figure (whole month of disk)', () => {
  const t = at('2026-12-16T08:00:00Z');   // Dec 16, 00:00 PT
  const s = initState(); const c = new Core({ state: s, fly: {}, now: () => t, env: ENV }); c.ensureMonth(t); s.month.runtimeMin = 60;
  const run = +ENV.RATE_USD_HOUR, idle = +ENV.IDLE_USD_MONTH, sum = c.summary('x');
  assert.ok(Math.abs(sum.costMonthUsd - (idle + run)) < 0.001);
  assert.ok(Math.abs(sum.costAccruedUsd - (idle * 15 / 31 + run)) < 0.001);
  assert.match(sum.costBasis, /not an invoice/);
});
console.log(`${n} cost and schedule tests passed`);
