// Window scheduler for the direct inventory monitor (round 3 proof of concept; nothing here is deployed).
// All decisions are made on the Pacific wall clock (America/Los_Angeles), so DST needs no special casing:
// the orchestrator runs every minute (or on both UTC candidates of each start time) and asks "what should
// the machine be doing right now?" for the current PT time.

const FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
  weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
});
const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function pt(t) {
  const p = Object.fromEntries(FMT.formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, dow: DOW[p.weekday], mins: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

// Owner-entered window ['HH:MM','HH:MM'], start before end, same day.
export const validWindow = w => Array.isArray(w) && w.length === 2 && w.every(x => typeof x === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(x)) && w[0] < w[1];
const hm = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };

// cfg = {
//   weekly: { 1: ['08:15','09:45'], 2: [...], ... }   // PT day-of-week -> [start, end]
//   skip:   ['2026-12-24', ...]                         // PT dates with no monitoring (holidays, owner choice)
//   extra:  { '2026-12-15': ['08:00','10:00'] }         // PT dates with their own window (announced releases)
//   leadMin: 5, graceMin: 5                             // boot early, stay a little after the window
//   monthlyCapHours: 40                                 // hard spend fuse
// }
// cfg.weeklyFrom: [{ from: 'YYYY-MM-DD', weekly: {...} }] replaces cfg.weekly from that PT date on (latest from wins).
export function weeklyAt(date, cfg) {
  let w = cfg.weekly, at = '';
  for (const e of cfg.weeklyFrom ?? []) if (e?.from && e.from <= date && e.from >= at && e.weekly) { w = e.weekly; at = e.from; }
  return w;
}
export function windowFor(date, dow, cfg) {
  if (cfg.extra?.[date]) return cfg.extra[date].map(hm);
  if (cfg.skip?.includes(date)) return null;
  const w = weeklyAt(date, cfg)?.[dow];
  return w ? w.map(hm) : null;
}

// Should the machine be running at time t? Includes the boot lead and the grace period.
export function shouldRun(t, cfg) {
  const { date, dow, mins } = pt(t);
  const w = windowFor(date, dow, cfg);
  if (!w) return false;
  return mins >= w[0] - (cfg.leadMin ?? 5) && mins < w[1] + (cfg.graceMin ?? 5);
}

// Decide one orchestrator step. state = { running, breaker, hoursThisMonth, wakeUntil }
// Returns { action: 'start'|'stop'|'none', reason }.
export function decide(t, cfg, state) {
  if (state.breaker) return state.running ? { action: 'stop', reason: state.blockedWhy ?? 'breaker: access denial seen, owner reset needed' } : { action: 'none', reason: 'breaker' };
  const overCap = (state.hoursThisMonth ?? 0) >= (cfg.monthlyCapHours ?? Infinity);
  const want = (shouldRun(t, cfg) || (state.wakeUntil && t < state.wakeUntil)) && !overCap;
  if (want && !state.running) return { action: 'start', reason: state.wakeUntil && t < state.wakeUntil && !shouldRun(t, cfg) ? 'discord wake' : 'window' };
  if (!want && state.running) return { action: 'stop', reason: overCap ? 'monthly cap reached' : 'window closed' };
  return { action: 'none', reason: want ? 'running' : 'idle' };
}

// A Discord "incoming" outside the window may wake the monitor for a short, bounded time.
export function discordWake(t, cfg, state) {
  if (shouldRun(t, cfg) || state.breaker) return state;
  // Already awake: a new event (e.g. LIVE after a heads-up) extends the open wake without using a second daily slot,
  // never past twice the wake length from when it was first accepted.
  if (state.wakeUntil && t < state.wakeUntil) {
    const limit = (state.wakeAcceptedAt ?? t) + 2 * (cfg.wakeMinutes ?? 20) * 60000;
    return { ...state, wakeUntil: Math.max(state.wakeUntil, Math.min(t + (cfg.wakeMinutes ?? 20) * 60000, limit)) };
  }
  const today = pt(t).date;
  const used = state.wakesOn === today ? state.wakesToday : 0;
  if (used >= (cfg.maxWakesPerDay ?? 2)) return state;
  return { ...state, wakeUntil: t + (cfg.wakeMinutes ?? 20) * 60000, wakesOn: today, wakesToday: used + 1 };
}

// A confirmed drop (Discord LIVE or direct) outside the window: propose a widened window for that weekday.
// Never applied silently: returns a proposal the owner approves (or the orchestrator applies within maxWidenMin).
export function proposeWiden(t, cfg) {
  const { dow, mins } = pt(t);
  const cur = weeklyAt(pt(t).date, cfg)?.[dow]?.map(hm);
  const pad = 15;
  // Clamp to the same PT day (00:00-23:59): a drop just after midnight never yields a negative or 24:xx time.
  const start = Math.max(0, cur ? Math.min(cur[0], mins - pad) : mins - pad);
  const end = Math.min(1439, cur ? Math.max(cur[1], mins + pad) : mins + pad);
  const f = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  if (cur && mins >= cur[0] && mins < cur[1]) return null;
  return { dow, from: cur ? cur.map(f) : null, to: [f(start), f(end)], addedMinutesPerWeek: (end - start) - (cur ? cur[1] - cur[0] : 0) };
}

// Running hours in a PT calendar month (window + lead + grace), walking real minutes.
export function monthlyHours(cfg, year, month) {
  let t = Date.UTC(year, month - 1, 1, 8); // 00:00 PT is 07:00 or 08:00 UTC; start a bit later, end-of-month handled below
  const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
  while (pt(t).date >= startDate) t -= 3600000;
  t += 3600000; while (pt(t).date < startDate) t += 60000;
  let mins = 0;
  for (; pt(t).date.slice(0, 7) === startDate.slice(0, 7); t += 60000) if (shouldRun(t, cfg)) mins++;
  return mins / 60;
}

// Pacific wall time (date 'YYYY-MM-DD', minutes after midnight) -> UTC ms. PST is UTC-8, PDT is UTC-7.
export function ptToUtc(date, mins) {
  const [y, m, d] = date.split('-').map(Number);
  for (const off of [8, 7]) {
    const c = Date.UTC(y, m - 1, d, 0, mins + off * 60);
    const p = pt(c);
    if (p.date === date && p.mins === mins % 1440) return c;
  }
  return Date.UTC(y, m - 1, d, 0, mins + 8 * 60);   // inside the spring-forward gap (2-3 AM); never used by the schedule
}
const addDays = (date, n) => new Date(Date.UTC(...date.split('-').map((v, i) => +v - (i === 1 ? 1 : 0))) + n * 86400000).toISOString().slice(0, 10);
const hmm = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };

// Upcoming windows as UTC instants: [{start, end, date}] with the boot lead and the grace included. One step per day.
export function nextWindows(t, cfg, n = 5, days = 21) {
  const out = []; const today = pt(t).date;
  for (let i = 0; i < days && out.length < n; i++) {
    const date = addDays(today, i);
    const dow = new Date(date + 'T12:00:00Z').getUTCDay();
    const w = windowFor(date, dow, cfg);
    if (!w) continue;
    const start = ptToUtc(date, w[0] - (cfg.leadMin ?? 5)), end = ptToUtc(date, w[1] + (cfg.graceMin ?? 5));
    if (end > t) out.push({ start, end, date });
  }
  return out;
}

// When the current window (with grace) ends; null if t is outside every window.
export function windowEndAt(t, cfg) {
  if (!shouldRun(t, cfg)) return null;
  const { date, dow } = pt(t);
  const w = windowFor(date, dow, cfg);
  return ptToUtc(date, w[1] + (cfg.graceMin ?? 5));
}
