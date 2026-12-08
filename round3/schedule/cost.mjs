// Monthly runtime and cost per schedule and host. Prices are list prices gathered Dec 8, 2026 (see
// round3/03-HOSTING-BILLING.md for sources); re-check before buying. Run: node round3/schedule/cost.mjs
import { monthlyHours } from './schedule.mjs';

const MT = ['08:15', '09:45'];
export const SCHEDULES = {
  'A  Tue 8:15-9:45':            { weekly: { 2: MT } },
  'B  Mon+Tue 8:15-9:45':        { weekly: { 1: MT, 2: MT } },
  'C  Mon-Thu 8:15-9:45':        { weekly: { 1: MT, 2: MT, 3: MT, 4: MT } },
  'D  Mon-Fri 7:00-11:00':       { weekly: Object.fromEntries([1, 2, 3, 4, 5].map(d => [d, ['07:00', '11:00']])) },
  'E  Mon-Fri 6:00-18:00':       { weekly: Object.fromEntries([1, 2, 3, 4, 5].map(d => [d, ['06:00', '18:00']])) },
  'F  24/7':                     { weekly: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map(d => [d, ['00:00', '24:00']])), leadMin: 0, graceMin: 0 },
};

// perHour: compute while running (USD; EUR converted at 1.08). idle: monthly cost while not running
// (stopped disk / snapshot / rootfs). roundUpHour: partial hours billed as full hours per session.
// cap: monthly price cap (Hetzner). sessionsPerMonth is computed from the schedule.
const EUR = 1.08;
export const HOSTS = {
  'Fly.io shared-cpu-2x 2GB (stop/start)':   { perHour: 13.39 / 730, idle: 2 * 0.15, startSec: 1 },
  'Fly.io shared-cpu-2x 4GB (stop/start)':   { perHour: (13.39 + 2 * 6) / 730, idle: 2 * 0.15, startSec: 1 },
  'AWS t4g.small + 8GB gp3 (stop/start)':    { perHour: 0.0168 + 0.005, idle: 8 * 0.08, startSec: 45 },
  'AWS t4g.medium 4GB + 8GB gp3 (stop/start)': { perHour: 0.0336 + 0.005, idle: 8 * 0.08, startSec: 45 },
  'DigitalOcean 2GB (destroy/recreate)':     { perHour: 12 / 672, idle: 3 * 0.06, startSec: 60, minSec: 60 },
  'Hetzner CPX11 US (destroy/recreate)':     { perHour: 0.0288 * EUR, idle: 3 * 0.011 * EUR, startSec: 60, roundUpHour: true, cap: 17.99 * EUR },
  'Hetzner CX23 EU (destroy/recreate)':      { perHour: 0.0096 * EUR, idle: 3 * 0.011 * EUR, startSec: 60, roundUpHour: true, cap: 5.99 * EUR },
};

export function sessionsAndHours(cfg, y, m) {
  const hours = monthlyHours(cfg, y, m);
  const days = Object.keys(cfg.weekly).length;
  const is247 = days === 7 && cfg.weekly[0][0] === '00:00';
  const sessions = is247 ? 1 : Math.round(days * 4.35);
  return { hours, sessions, perSession: hours / sessions };
}

export function monthlyCost(host, { hours, sessions, perSession }) {
  const billedHours = host.roundUpHour ? sessions * Math.ceil(perSession - 1e-9) : hours;
  let c = billedHours * host.perHour;
  if (host.cap) c = Math.min(c, host.cap);
  const alwaysOn = hours > 700;
  return c + (alwaysOn ? 0 : host.idle);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [y, m] = [2027, 1];
  const rows = [];
  for (const [name, cfg] of Object.entries(SCHEDULES)) {
    const s = sessionsAndHours(cfg, y, m);
    const costs = Object.fromEntries(Object.entries(HOSTS).map(([h, p]) => [h, monthlyCost(p, s)]));
    rows.push({ name, ...s, costs });
  }
  console.log(`Month: ${y}-${m} (PT).  Hours include 5 min boot lead + 5 min grace per session.\n`);
  const hosts = Object.keys(HOSTS);
  console.log(['Schedule', 'h/mo', ...hosts.map(h => h.split(' (')[0])].join(' | '));
  for (const r of rows) console.log([r.name, r.hours.toFixed(1), ...hosts.map(h => '$' + r.costs[h].toFixed(2))].join(' | '));
}
