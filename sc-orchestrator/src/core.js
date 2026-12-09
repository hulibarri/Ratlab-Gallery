// Orchestrator logic, kept free of Cloudflare APIs so it can be tested in Node.
// state is a plain object persisted by the Durable Object after every call.
// fly = { get() -> {id, region, state, exit?: {code, oom, requested, at}}, start(), stop() }.
//
// Safety order on every tick (GPT round 4): verify any pending stop first, then kill switch, breaker and spend cap
// (these stop a running machine and close the session, and nothing below them may start the machine), and only then
// recovery, the schedule, manual sessions and sweeps. Every path that starts the machine goes through start(), which
// checks the same gates again.
import { decide, discordWake, proposeWiden, shouldRun, nextWindows, windowEndAt, pt, validWindow, weeklyAt } from './schedule.mjs';

const MT = ['06:00', '15:00'], MJ = ['06:00', '13:00'];
export const DEFAULT_CFG = {
  version: 4,                // bump to replace a stored weekly schedule on the next load (owner skip/extra dates are kept)
  // Vincent, Dec 8, 2026: first Mon-Thu 8:15-10:15 PT; then "max it out" within $4.50/month. Fly test showed 2 GB is enough,
  // so: Mon-Fri 6:00 AM-3:00 PM Pacific (9 AM-6 PM Eastern), 5 min lead and grace, Discord wake outside. ~211 h, ~$4.20.
  weekly: { 1: MT, 2: MT, 3: MT, 4: MT, 5: MT },
  // Vincent, Dec 9, 2026 (cost check): from Jan 1, 2027 Mon-Fri 6:00 AM-1:00 PM PT (9 AM-4 PM ET); December unchanged.
  // Every drop seen (8:32-9:34 PT) stays covered; about $3.70-4.01 a month at the lax price.
  weeklyFrom: [{ from: '2027-01-01', weekly: { 1: MJ, 2: MJ, 3: MJ, 4: MJ, 5: MJ } }],
  skip: [],                 // PT dates with no monitoring (holidays), owner-editable
  extra: {},                // PT date -> [start, end] for special releases (e.g. a weekend drop), owner-editable
  leadMin: 5, graceMin: 5,
  wakeMinutes: 20, maxWakesPerDay: 2,
  sweepEveryMin: 120,       // outside the windows: boot, read every page once, stop (new product discovery)
  // Budget held back for a known release day: until that PT date, other activity in the same month may not use these
  // hours. Christmas Drop, Tue Dec 15, 2026: the 6:00-15:00 window plus lead and grace is 9 h 10 min; 10 h reserved.
  reserves: [{ date: '2026-12-15', hours: 10, why: 'Christmas Drop' }],
};
const BEAT_GRACE_MS = 3 * 60000, GIVE_UP_MS = 6 * 60000, MAX_RECOVERIES = 2, HISTORY = 40, ERRORS = 30, ALERTS = 30;
const CAP_MARGIN_MIN = 2;                 // stop this many minutes before the computed cap (one missed tick of slack)
const MAX_GAP_MS = 12 * 3600000;          // one gap is billed up to 12 h: the monitor's own longest possible lifetime
const STOP_FAST_TRIES = 10, STOP_SLOW_MS = 10 * 60000;
export const EXIT_DENIED = 3;
export const WAKE_REASONS = ['discord-heads', 'discord-incoming', 'discord-live'];
// Page-load histogram bucket upper edges (ms), shared with the monitor; mergeable across beats and sessions.
export const HIST_EDGES = [250, 500, 750, 1000, 1250, 1500, 1750, 2000, 2500, 3000, 3500, 4000, 5000, 6000, 8000, 10000, 15000, 20000, 30000, 45000, 60000, 1e9];
export function histPct(h, q) {
  if (!Array.isArray(h)) return null; const n = h.reduce((a, b) => a + b, 0); if (!n) return null;
  let c = 0; for (let i = 0; i < h.length; i++) { c += h[i]; if (c >= q * n) return HIST_EDGES[i] >= 1e9 ? null : HIST_EDGES[i]; } return null;
}             // monitor exit code for "access denial or challenge seen"
const STOPPED = ['stopped', 'suspended', 'destroyed'];

export function initState(s = {}) {
  if (s.cfg && (s.cfg.version ?? 1) < DEFAULT_CFG.version) s = { ...s, cfg: { ...structuredClone(DEFAULT_CFG), skip: s.cfg.skip ?? [], extra: s.cfg.extra ?? {} } };
  return { cfg: structuredClone(DEFAULT_CFG), enabled: false, killed: false, breaker: null, breakerLog: [], machine: null, session: null,
    pendingStop: null, obs: null, flyFails: 0, month: null, wake: {}, baseline: {}, history: [], errors: [], alerts: [], outOfWindow: [],
    proposals: [], connectivity: null, ...s };
}

export class Core {
  constructor({ state, fly, now = () => Date.now(), env = {}, report = async () => {} }) {
    Object.assign(this, { s: state, fly, now, env, report });
    this.rate = +(env.RATE_USD_HOUR ?? 0.01834); this.idle = +(env.IDLE_USD_MONTH ?? 0.30); this.cap = +(env.CAP_USD ?? 2);
    this.s.alerts ??= []; this.s.breakerLog ??= [];
  }
  monthKey(t) { return pt(t).date.slice(0, 7); }
  accrued(t = this.now()) {
    const p = pt(t), [y, m] = p.date.split('-').map(Number), days = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const frac = Math.min(1, (Number(p.date.slice(8, 10)) - 1 + p.mins / 1440) / days);
    return +(this.idle * frac + ((this.s.month?.runtimeMin ?? 0) / 60) * this.rate).toFixed(3);
  }
  cost() { const m = this.s.month; return m ? +(this.idle + (m.runtimeMin / 60) * this.rate).toFixed(3) : this.idle; }
  capHours() { return Math.max(0, (this.cap - this.idle) / this.rate); }
  // Hours still held back for reserved release days later this month (released on the day itself).
  reservedHours(t) {
    const { date } = pt(t), key = date.slice(0, 7);
    return (this.s.cfg.reserves ?? []).filter(r => r.date.slice(0, 7) === key && r.date > date).reduce((a, r) => a + (+r.hours || 0), 0);
  }
  availableHours(t) { return Math.max(0, this.capHours() - this.reservedHours(t)); }
  drillOn(t = this.now()) { return !!(this.s.drill && t < this.s.drill.until); }
  overCap(t = this.now()) { if (this.drillOn(t) && this.s.drill.kind === 'cap' && this.s.drill.armed) return true; return (this.s.month?.runtimeMin ?? 0) + CAP_MARGIN_MIN >= this.availableHours(t) * 60; }
  // ---- daily record (Vincent, Dec 9): uptime, catalog accuracy, failures, response times, hosting cost; 120 days kept ----
  day(t = this.now()) {
    const d = pt(t).date, L = (this.s.ledger ??= {});
    return (L[d] ??= { date: d, windowMin: 0, coveredMin: 0, runtimeMin: 0, sessions: 0, sweeps: 0, reads: 0, okReads: 0, p50s: [], p95s: [], maxMs: null,
      catalog: {}, signals: { delivered: 0, retries: 0, undelivered: 0 }, errors: 0, warnings: 0, denials: 0, restarts: 0 });
  }
  // Uptime (GPT round 6): every configured window minute counts in windowMin, whatever the switches say. Minutes the
  // monitor was not allowed to run (disabled, owner pause, kill, breaker, cap) are pausedMin; the rest are enabledMin.
  // coveredMin = minutes with a fresh monitor beat. Gaps between ticks are walked minute by minute (up to 10 min), so
  // window and date boundaries inside a gap are attributed correctly.
  ledgerTick(t) {
    const s = this.s, from = s.ledgerAt ?? t;
    s.ledgerAt = t;
    const fresh = !!(s.session?.lastBeat && t - s.session.lastBeat <= 150000);
    const allowed = s.enabled && !s.pausedUntil && !s.killed && !s.breaker && !this.overCap(t);
    // Every scheduled minute counts in windowMin (GPT round 7), however long the gap since the last tick (up to 14 days).
    // Only the last 2 minutes are classified from the current state; older minutes in a gap were not observed and are
    // recorded as unknownMin: never covered, never backfilled from the current heartbeat or switches.
    for (let u = Math.max(from, t - 14 * 86400000); u + 60000 <= t + 1; u += 60000) {
      if (!shouldRun(u, s.cfg)) continue;
      const d = this.day(u); d.windowMin += 1;
      if (u < t - 2 * 60000) { d.unknownMin = (d.unknownMin ?? 0) + 1; continue; }
      if (allowed) d.enabledMin = (d.enabledMin ?? 0) + 1; else d.pausedMin = (d.pausedMin ?? 0) + 1;
      if (fresh) d.coveredMin += 1;
    }
    const keys = Object.keys(s.ledger ?? {}).sort(); for (const k of keys.slice(0, Math.max(0, keys.length - 120))) delete s.ledger[k];
  }
  report14(t = this.now()) {
    const med = a => { const x = [...a].sort((p, q) => p - q); return x.length ? x[Math.floor(x.length / 2)] : null; };
    const pct = (a, b) => (b ? +(100 * a / b).toFixed(1) : null);
    return Object.values(this.s.ledger ?? {}).sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 14).map(d => {
      const cmp = Object.values(d.catalog).reduce((a, c) => [a[0] + c.compared, a[1] + c.matched], [0, 0]);
      const hp = q => histPct(d.hist, q);
      return { date: d.date, uptimePct: pct(d.coveredMin, d.windowMin), enabledUptimePct: pct(d.coveredMin, d.enabledMin ?? 0),
        windowMin: Math.round(d.windowMin), enabledMin: Math.round(d.enabledMin ?? 0), pausedMin: Math.round(d.pausedMin ?? 0), unknownMin: Math.round(d.unknownMin ?? 0), coveredMin: Math.round(d.coveredMin),
        loadMsP50: hp(0.5), loadMsP95: hp(0.95), percentileMethod: d.hist ? 'daily histogram of every page load (bucket upper bound)' : null,
        catalogAccuracyPct: cmp[0] ? +(100 * cmp[1] / cmp[0]).toFixed(1) : null, catalogCompared: cmp[0], reads: d.reads, okReads: d.okReads,
        beatP50MedianMs: med(d.p50s), beatP95MaxMs: d.p95s.length ? Math.max(...d.p95s.slice().sort((a, b) => a - b).slice(0, Math.max(1, Math.ceil(d.p95s.length * 0.95)))) : null, maxMs: d.maxMs,
        runtimeMin: +d.runtimeMin.toFixed(1), costUsd: +((d.runtimeMin / 60) * this.rate).toFixed(4), sessions: d.sessions, sweeps: d.sweeps,
        signals: d.signals, errors: d.errors, warnings: d.warnings, denials: d.denials, restarts: d.restarts };
    });
  }
  err(msg, extra = {}) { this.day().errors++; this.s.errors.push({ at: this.now(), msg, ...extra }); this.s.errors = this.s.errors.slice(-ERRORS); }

  // Private owner warning (through Drop Watch staging). Kept until Drop Watch accepts it; tick() retries unsent ones.
  async warn(kind, msg, extra = {}) {
    const t = this.now();
    // During an owner drill the warning comes from the real failure path but is sent as test:true (a TEST push that Drop
    // Watch keeps out of its warning log), so a drill never suppresses a later real warning of the same kind for 6 h.
    if (this.drillOn(t) && !extra.test) { extra = { ...extra, test: true, drill: this.s.drill.kind }; msg = `DRILL: ${msg}`; }
    const a = { id: `${kind}-${t}`, kind, msg, at: t, sent: false, tries: 0, ...extra };
    this.s.alerts.push(a); this.s.alerts = this.s.alerts.slice(-ALERTS);
    if (!extra.test) { const d = this.day(t); d.warnings++; if (kind === 'denial') d.denials++; }
    this.err(msg);
    await this.sendAlert(a);
    return a;
  }
  async sendAlert(a) {
    a.tries++;
    let ok = false;
    try { ok = (await this.report(a.kind === 'denial' ? 'blocked' : 'error', a)) === true; } catch { ok = false; }
    a.sent = ok; if (ok) { a.sentAt = this.now(); a.pushed = this.s.lastReport?.pushed ?? null; a.duplicate = !!this.s.lastReport?.duplicate; a.held = !!this.s.lastReport?.held; }
    return ok;
  }
  async flushAlerts() { for (const a of this.s.alerts) if (!a.sent && a.tries < 60) await this.sendAlert(a); }

  // Elapsed-time billing estimate. Any interval with the machine seen running at either end counts in full, so a missed
  // cron tick or an API outage over-counts rather than under-counts.
  accrue(t, running) {
    const o = this.s.obs;
    if (o && (o.running || running) && t > o.at) { const m = Math.min(t - o.at, MAX_GAP_MS) / 60000; this.s.month.runtimeMin += m; this.day(t).runtimeMin += m; }
    this.s.obs = { at: t, running };
  }

  // One cron tick (every minute).
  async tick() {
    const t = this.now(), s = this.s;
    this.ensureMonth(t);
    this.ledgerTick(t);
    await this.flushAlerts();
    let m;
    try { m = await this.fly.get(); s.flyFails = 0; }
    catch (e) {
      s.flyFails = (s.flyFails ?? 0) + 1;
      if (s.obs) this.accrue(t, s.obs.running);          // unknown: assume it kept doing what it was last seen doing
      this.err(`fly get failed: ${e.message || e}`);
      if (s.flyFails === 5) await this.warn('fly-unreachable', 'Fly API unreachable for 5 minutes; machine state unknown. Discord Drop Watch is still covering.');
      // GPT round 5: if the machine must not run (kill, breaker, cap) and it may be running, record a pending stop and try a
      // blind stop now; it is retried every tick (paced) and confirmed once Fly answers again. The monitor's own budget
      // deadline (session endAt is capped by the remaining budget) stops it even if Fly never answers.
      if ((s.killed || s.breaker || this.overCap(t)) && (s.obs?.running || s.session || s.pendingStop)) {
        const why = s.killed ? 'kill switch' : s.breaker ? 'breaker' : 'monthly cap reached';
        if (this.overCap(t)) await this.capWarnings(t, true);
        s.pendingStop ??= { reason: why, since: t, attempts: 0, lastTry: 0, blind: true };
        const p = s.pendingStop;
        if (p.attempts < STOP_FAST_TRIES || t - p.lastTry >= STOP_SLOW_MS) {
          p.attempts++; p.lastTry = t;
          try { await this.fly.stop(); p.lastError = 'stop sent; not confirmed (Fly API unreachable)'; } catch (e2) { p.lastError = String(e2.message || e2); }
          if (p.attempts === 3) await this.warn('stop-failed', `Direct monitor stop not confirmed after 3 tries (${p.lastError}). The monitor also stops itself at its budget deadline.`);
        }
        if (s.session) { s.session.ending = true; s.session.stopReason ??= why; }
      }
      return this.summary('fly-unreachable');
    }
    if (!m) { this.err('no Fly Machine found for the app'); return this.summary('no-machine'); }
    const running = ['started', 'starting', 'stopping', 'replacing'].includes(m.state);
    this.accrue(t, running);
    s.machine = { id: m.id, region: m.region, state: m.state, at: t, exit: m.exit ?? null };
    if (s.pausedUntil && t >= s.pausedUntil) s.pausedUntil = null;
    // 0. A denial exit recorded by Fly wins over everything (cap, kill, pending stop, session end): latch the breaker
    //    before any branch can close the session. Each exit is processed once, so an owner reset is not undone by an old exit.
    await this.latchDenialExit(t, m.exit);

    // 1. A stop that was not confirmed yet: confirm or retry; nothing else happens until the machine is seen stopped.
    if (s.pendingStop) {
      if (STOPPED.includes(m.state)) {
        const ses = s.session;
        if (s.pendingStop.restart && ses && !s.killed && !s.breaker && !this.overCap(t) && t < ses.endAt) {
          s.pendingStop = null; ses.ending = false; ses.stopReason = undefined; ses.lastBeat = t;
          this.accrue(t, false);
          await this.start(ses.reason, { manual: ses.manual, sweep: ses.sweep });     // keeps the open session (same id, end, counters)
          return this.summary('watchdog restart');
        }
        this.finishStop(t);
      }
      else { await this.retryStop(t); return this.summary('stopping'); }
    }

    // 2. Hard gates: kill switch, breaker, monthly cap. A running machine is stopped; an open session is closed; never a start.
    const capped = this.overCap(t);
    if (capped) await this.capWarnings(t, true); else await this.capWarnings(t, false);
    if (s.killed || s.breaker || capped) {
      const why = s.killed ? 'kill switch' : s.breaker ? 'breaker' : 'monthly cap reached';
      if (running) await this.stop(why);
      else if (s.session) this.close(s.session, why);
      return this.summary(why);
    }

    // 3. Machine stopped by itself while a session is open: recovery (restart at most twice, only after a known crash).
    if (!running && s.session) { await this.recover(t, m); return this.summary('recovery'); }

    const blockedReason = !s.enabled ? 'disabled' : s.pausedUntil ? 'paused by owner' : null;
    const st = { running, breaker: blockedReason, blockedWhy: blockedReason ? `schedule ${blockedReason}` : undefined, hoursThisMonth: s.month.runtimeMin / 60, wakeUntil: s.wake.until, wakesOn: s.wake.on, wakesToday: s.wake.count };
    const cfg = { ...s.cfg, monthlyCapHours: this.availableHours(t) };
    let d = decide(t, cfg, st);
    // A manual start holds the machine up until its own end, inside or outside the window.
    // The schedule switch (disabled) and an owner pause don't apply to a manual session; kill, breaker and cap do (step 2).
    if (s.session?.manual && t < s.session.endAt) d = running ? { action: 'none', reason: 'manual' } : { action: 'start', reason: 'manual' };
    // A sweep holds the machine until it reports done (or its 5-minute limit).
    if (s.session?.sweep && t < s.session.endAt && running) d = { action: 'none', reason: 'sweep' };
    if (d.action === 'none' && running && s.session && t >= s.session.endAt && !shouldRun(t, cfg) && !(s.wake.until > t)) d = { action: 'stop', reason: 'session over' };
    // A Discord wake that runs into a window: the session continues to the window's end (no stop and restart).
    if (running && s.session && !s.session.manual && !s.session.sweep && shouldRun(t, cfg)) s.session.endAt = Math.max(s.session.endAt, windowEndAt(t, cfg));

    // Machine running with no session (orchestrator state lost, or started by hand in the Fly dashboard): adopt it if
    // it should be running, so the watchdog and the cap still apply; otherwise decide() stops it.
    if (running && !s.session && d.action === 'none' && d.reason === 'running') s.session = this.newSession(t, 'adopted', { endAt: windowEndAt(t, cfg) ?? t + 30 * 60000 });
    // Discovery sweep outside the windows: every sweepEveryMin, not within 20 min of a window, only while nothing runs.
    if (d.action === 'none' && s.cfg.sweepEveryMin > 0 && !running && !s.session && !blockedReason && !shouldRun(t, cfg)
        && t - (s.lastSweepAt ?? 0) >= s.cfg.sweepEveryMin * 60000 && !shouldRun(t + 20 * 60000, cfg)) {
      s.lastSweepAt = t;
      await this.start('sweep', { sweep: true });
      return this.summary('sweep');
    }
    if (d.action === 'start') await this.start(d.reason);
    else if (d.action === 'stop') await this.stop(d.reason);
    else if (running && s.session) await this.watchdog(t);
    return this.summary(d.reason);
  }

  ensureMonth(t) { if (!this.s.month || this.s.month.key !== this.monthKey(t)) this.s.month = { key: this.monthKey(t), runtimeMin: 0, starts: 0, wakes: 0, warned: {} }; }
  async capWarnings(t, capped) {
    const m = this.drillOn(t) ? this.s.drill : this.s.month; m.warned ??= {};
    if (capped && !m.warned.cap) { m.warned.cap = t; await this.warn('cap-reached', `Monthly spend limit reached ($${this.cost()} of $${this.cap}, reserves held back). Direct monitor stays off until next month; Discord Drop Watch is still covering.`); }
    else if (!capped && !m.warned.cap80 && this.s.month.runtimeMin >= 0.8 * this.capHours() * 60) { m.warned.cap80 = t; await this.warn('cap-80', `Direct monitor has used 80% of this month's $${this.cap} limit ($${this.cost()}).`); }
  }
  // Independent budget deadline for the monitor itself: the moment the remaining budget (cap minus reserves, minus the
  // margin) would be used up if the machine kept running. The monitor stops at min(session end, this) even if the
  // orchestrator or the Fly API is unreachable.
  budgetEnd(t) { return t + Math.max(0, this.availableHours(t) * 60 - (this.s.month?.runtimeMin ?? 0) - CAP_MARGIN_MIN) * 60000; }
  sessionEnd(t) { return Math.min(this.s.session?.endAt ?? t, this.budgetEnd(t)); }
  // Why the machine may not start now, or null.
  gate(t = this.now()) {
    const s = this.s;
    return s.killed ? 'kill switch is on' : s.breaker ? 'breaker is open (access denial seen); owner reset needed' : s.pendingStop ? 'a stop is still being confirmed'
      : this.overCap(t) ? 'monthly cap reached' : null;
  }
  newSession(t, reason, { manual = false, sweep = false, endAt }) {
    return { id: `ses-${t}`, reason, manual, sweep, startedAt: t, endAt, lastBeat: null, recoveries: 0, restarted: false, checks: 0 };
  }
  async start(reason, { manual = false, minutes, sweep = false } = {}) {
    const t = this.now(), s = this.s, cfg = s.cfg;
    this.ensureMonth(t);
    const g = this.gate(t);
    if (g) { this.err(`start refused (${reason}): ${g}`); return false; }
    const endAt = sweep ? t + 5 * 60000 : manual ? t + (minutes ?? 30) * 60000 : reason === 'discord wake' ? s.wake.until : (windowEndAt(t, cfg) ?? t + 30 * 60000);
    try { await this.fly.start(); }
    catch (e) { await this.warn('start-failed', `Direct monitor could not start (${reason}): ${e.message || e}. Discord Drop Watch is still covering.`); return false; }
    this.s.obs = { at: t, running: true };
    if (!s.session || s.session.endedAt) s.session = this.newSession(t, reason, { manual, sweep, endAt });
    s.month.starts++;
    await this.report('starting');
    return true;
  }
  close(ses, reason) {
    const s = this.s;
    ses.endedAt = this.now(); ses.stopReason = ses.stopReason ?? reason;
    const d = this.day(ses.startedAt ?? this.now()); ses.sweep ? d.sweeps++ : d.sessions++;
    for (const k of ['delivered', 'retries', 'undelivered']) d.signals[k] += ses.outbox?.[k] ?? 0;
    s.history.push(ses); s.history = s.history.slice(-HISTORY);
    if (s.session === ses) s.session = null;
  }
  // Stop and confirm. Until Fly shows the machine stopped, the session stays open and pendingStop is retried every tick.
  async stop(reason) {
    const s = this.s, t = this.now();
    let e1 = null;
    try { await this.fly.stop(); } catch (e) { e1 = e; this.err(`fly stop failed: ${e.message || e}`); }
    let m = null; try { m = await this.fly.get(); } catch (e) { this.err(`stop not confirmed: ${e.message || e}`); }
    if (m && STOPPED.includes(m.state)) {
      this.accrue(t, false);
      if (s.machine) s.machine.state = m.state;
      if (s.session) { s.session.stopReason = s.session.stopReason ?? reason; this.close(s.session, reason); }
      s.pendingStop = null;
      await this.report('stopped');
      return true;
    }
    s.pendingStop = s.pendingStop ?? { reason, since: t, attempts: 0, lastTry: t };
    s.pendingStop.attempts++; s.pendingStop.lastTry = t; s.pendingStop.lastError = e1 ? String(e1.message || e1) : `state ${m?.state ?? 'unknown'}`;
    if (s.session) { s.session.ending = true; s.session.stopReason = s.session.stopReason ?? reason; }
    return false;
  }
  async retryStop(t) {
    const p = this.s.pendingStop;
    if (p.attempts >= STOP_FAST_TRIES && t - p.lastTry < STOP_SLOW_MS) return;
    await this.stop(p.reason);
    if (this.s.pendingStop && this.s.pendingStop.attempts === 3) await this.warn('stop-failed', `Direct monitor machine did not stop after 3 tries (${this.s.pendingStop.lastError}). Still retrying; the monitor also stops itself at its session deadline.`);
  }
  finishStop(t) {
    const s = this.s;
    if (s.session) this.close(s.session, s.pendingStop.reason);
    s.pendingStop = null;
  }
  // Running but silent: one restart after 3 min, then give up and tell the owner (Discord keeps covering).
  async watchdog(t) {
    const ses = this.s.session;
    const silentFor = t - (ses.lastBeat ?? ses.startedAt);
    if (silentFor > GIVE_UP_MS && ses.restarted && !ses.gaveUp) {
      ses.gaveUp = true;
      await this.warn('monitor-silent', 'Direct monitor not responding after a restart; stopped for the rest of this window. Discord Drop Watch is still covering.');
      this.s.pausedUntil = windowEndAt(t, this.s.cfg) ?? null;
      await this.stop('monitor silent');                       // a silent machine is not left running (cost bound)
    }
    else if (silentFor > BEAT_GRACE_MS && !ses.restarted) {
      ses.restarted = true; this.day(t).restarts++; this.err('no heartbeat for 3 minutes; restarting the machine');
      // Only restart after a confirmed stop. If Fly reports 'stopping', the restart waits for the confirmation on a later
      // tick (live trial Dec 9 found the restart was dropped in that case).
      if (!(await this.stop('watchdog restart'))) { if (this.s.pendingStop) this.s.pendingStop.restart = true; return; }
      const again = await this.start(ses.reason, { manual: ses.manual, minutes: Math.max(1, Math.round((ses.endAt - t) / 60000)), sweep: ses.sweep });
      if (again) { const n = this.s.session; Object.assign(n, { id: ses.id, startedAt: ses.startedAt, endAt: ses.endAt, restarted: true, lastBeat: t, recoveries: ses.recoveries, checks: ses.checks }); this.s.history = this.s.history.filter(h => h !== ses); }
    }
  }
  exitKey(ex) { return ex ? `${ex.code}|${ex.at ?? ''}|${ex.requested ? 1 : 0}` : null; }
  async latchDenialExit(t, ex) {
    const s = this.s;
    if (!ex || ex.code !== EXIT_DENIED || ex.requested) return false;
    const key = this.exitKey(ex);
    if (s.processedExit === key) return false;
    s.processedExit = key;
    if (!s.breaker) {
      s.breaker = { at: t, reason: 'monitor exited with the denial code', path: null, exit: key };
      if (s.session) s.session.blocked = true;
      await this.warn('denial', 'Direct monitor saw an access denial or challenge and stopped. Monitoring stays off until you reset it.');
    }
    return true;
  }
  // The machine stopped on its own while a session is open. Restart only when Fly reports a crash exit (non-zero, not the
  // denial code) or an out-of-memory kill. A clean exit, a denial exit, or an unknown exit closes the session (fail closed).
  async recover(t, m) {
    const s = this.s, ses = s.session, ex = m?.exit;
    if (ex?.code === EXIT_DENIED && !ex.requested) {
      await this.latchDenialExit(t, ex);
      ses.blocked = true; this.close(ses, 'blocked');
      return;
    }
    if (t >= ses.endAt || ses.blocked || ses.ending) { this.close(ses, ses.blocked ? 'blocked' : ses.sweep ? 'sweep done' : 'ended'); return; }
    if (!s.enabled && !ses.manual) { this.close(ses, 'disabled'); return; }
    const crashed = ex && (ex.oom || (Number.isFinite(ex.code) && ex.code !== 0)) && !ex.requested;
    if (!crashed) {
      // GPT round 6: by here the session is open, before its end, not ending (no planned end, sweep done or owner stop,
      // which close the session elsewhere), not blocked and under the cap. A clean exit, a stop requested from outside the
      // orchestrator, or an unknown exit is a premature loss of coverage: warn the owner, do not restart (ambiguous), and
      // hold until the window ends. Discord keeps covering.
      const why = !ex ? 'exit status unknown' : ex.requested ? `stopped from outside the orchestrator (exit ${ex.code})` : `exited cleanly before its end (exit ${ex.code})`;
      this.close(ses, ex ? (ex.requested ? 'stopped externally' : 'exited early') : 'stopped (exit unknown)');
      if (!ex) this.err('machine stopped without a readable exit status; not restarting (fail closed)');
      s.pausedUntil = windowEndAt(t, s.cfg) ?? null;
      const left = Math.max(0, Math.round((ses.endAt - t) / 60000));
      await this.warn('monitor-exited', `Direct monitor stopped early: ${why}; ${left} min of its session lost. Not restarting automatically; Discord Drop Watch is still covering.`);
      return;
    }
    if (ses.recoveries >= MAX_RECOVERIES) {
      if (!ses.gaveUp) { ses.gaveUp = true; await this.warn('monitor-crashing', 'Direct monitor keeps stopping; gave up for this session. Discord Drop Watch is still covering.'); }
      this.close(ses, 'gave up');
      s.pausedUntil = windowEndAt(t, s.cfg) ?? null;          // no new start until this window is over
      return;
    }
    ses.recoveries++; this.day(t).restarts++; this.err(`machine stopped unexpectedly (exit ${ex.code}${ex.oom ? ', out of memory' : ''}); recovery start ${ses.recoveries}`);
    await this.start(ses.reason, { manual: ses.manual, sweep: ses.sweep });
  }

  // ---- calls from the monitor (signed with SIGNAL_KEY) ----
  session() {
    const s = this.s, t = this.now();
    const g = this.gate(t);
    if (g || !s.session || s.session.ending) return { run: false, reason: g || (s.session ? 'session ending' : 'no session') };
    let drill = null;
    if (this.drillOn(t) && s.drill.handouts > 0 && ['crash', 'silent', 'denial-exit', 'signal'].includes(s.drill.kind)) { drill = s.drill.kind; s.drill.handouts--; s.drill.log.push({ at: t, handout: drill }); }
    return { run: true, sessionId: s.session.id, endAt: this.sessionEnd(t), budgetEndAt: this.budgetEnd(t), drill, sweep: !!s.session.sweep, baseline: s.baseline, signalUrl: this.env.SIGNAL_URL || null,
      pollMs: 20000, otherMs: 60000, beatMs: 60000, now: t };
  }
  async beat(b) {
    const s = this.s, t = this.now();
    // The monitor sends only delivered state in snapshot (products with undelivered signals are left out).
    // GPT round 5: baseline and telemetry only from the current session. A denial report is acted on from any authenticated
    // sender (fail safe), but never changes the baseline.
    const current = !!(s.session && b.session && b.session === s.session.id && !s.session.endedAt);
    if (current && b.snapshot && Object.keys(b.snapshot).length) { s.baseline = { ...s.baseline, ...b.snapshot }; s.baselineAt = this.now(); }
    if (current && b.metrics && typeof b.metrics === 'object') {
      const m = b.metrics, d = this.day(t);
      d.reads += +m.reads || 0; d.okReads += +m.ok || 0;
      if (Number.isFinite(m.p50)) { d.p50s.push(m.p50); d.p50s = d.p50s.slice(-1500); }
      if (Number.isFinite(m.p95)) { d.p95s.push(m.p95); d.p95s = d.p95s.slice(-1500); }
      if (Number.isFinite(m.max)) d.maxMs = Math.max(d.maxMs ?? 0, m.max);
      if (Array.isArray(m.hist) && m.hist.length === HIST_EDGES.length) { d.hist ??= HIST_EDGES.map(() => 0); m.hist.forEach((c, i) => { d.hist[i] += Math.max(0, +c || 0); }); }
      for (const [p, c] of Object.entries(m.catalog ?? {}).slice(0, 10)) {
        const x = (d.catalog[p] ??= { reads: 0, compared: 0, matched: 0, tiles: null, showing: null });
        x.reads += +c.reads || 0; x.compared += +c.compared || 0; x.matched += +c.matched || 0; x.tiles = c.tiles ?? x.tiles; x.showing = c.showing ?? x.showing;
      }
    }
    if (b.state === 'blocked') {
      s.breaker = s.breaker ?? { at: t, reason: b.breaker?.reason || 'denial', path: b.breaker?.path };
      if (s.session) s.session.blocked = true;
      await this.warn('denial', `Direct monitor saw an access denial or challenge (${s.breaker.reason}). Monitoring stopped until you reset it.`);
      return { stop: true };
    }
    if (current) {
      if (s.session.reason === 'discord wake' && s.wake?.acceptedAt && !s.wake.firstBeatAt) s.wake.firstBeatAt = t;
      s.session.lastBeat = t; s.session.checks = b.checks ?? s.session.checks; s.session.loadMsP50 = b.loadMsP50 ?? s.session.loadMsP50 ?? null;
      s.session.mem = b.mem ?? s.session.mem ?? null; s.session.outbox = b.outbox ?? s.session.outbox ?? null;
      if (b.state === 'stopping') s.session.ending = true;
      if (b.discovered) s.session.discovered = b.discovered;
      if (b.drill && s.drill) s.drill.result = b.drill;
      for (const e of b.errors ?? []) if (!s.errors.some(x => x.at === e.at && x.msg === e.msg)) this.err(e.msg, { path: e.path, at: e.at });
    }
    const stop = !!this.gate(t) || !current;
    if (b.state === 'running' && current) await this.report('running');
    return { stop, endAt: current ? this.sessionEnd(t) : null };
  }
  async connectivity(r) {
    this.s.connectivity = { at: this.now(), ...r };
    if (r.denied) { this.s.breaker = this.s.breaker ?? { at: this.now(), reason: 'connectivity test denied' }; await this.warn('denial', 'Connectivity test was denied; monitoring stays off until you reset it.'); }
    return { ok: true };
  }

  // ---- calls from Drop Watch (signed with ORCH_KEY) ----
  // Discord early wake from Drop Watch. Candidate A (the default engine) never emits "incoming"; its earliest signal is the
  // store-lag heads-up, so heads, incoming and LIVE all wake the browser outside the window (20 min, 2 a day, every gate
  // applies). LIVE outside the window also records a widening proposal for the owner. Unknown reasons are refused (400).
  async wake({ reason, at, eventId, eid }) {
    const t = this.now(), s = this.s, cfg = s.cfg;
    if (!WAKE_REASONS.includes(reason)) { s.wakeLog = [...(s.wakeLog ?? []), { at: t, reason: String(reason).slice(0, 40), refused: true }].slice(-20); return { ok: false, error: 'unknown reason', status: 400 }; }
    // Idempotent per logical event (GPT round 7): the same eventId (Drop Watch sends eid) within 24 h is answered from
    // the first result and changes nothing, whatever its nonce or timestamp.
    const key = typeof (eventId ?? eid) === 'string' ? String(eventId ?? eid).slice(0, 120) : null;
    s.wakeEvents = Object.fromEntries(Object.entries(s.wakeEvents ?? {}).filter(([, v]) => t - v.at < 24 * 3600000));
    if (key && s.wakeEvents[key]) {
      const first = s.wakeEvents[key];
      s.wakeLog = [...(s.wakeLog ?? []), { at: t, reason, eventId: key, duplicate: true, woke: false }].slice(-20);
      return { ok: true, duplicate: true, woke: false, firstWoke: first.woke, why: 'duplicate event', ...this.wakeProgress() };
    }
    let proposal = null;
    if (reason === 'discord-live') {
      proposal = proposeWiden(at ?? t, cfg);
      if (proposal) { s.outOfWindow.push({ at: at ?? t }); s.outOfWindow = s.outOfWindow.slice(-20); s.proposals.push({ at: t, ...proposal }); s.proposals = s.proposals.slice(-10); }
    }
    this.ensureMonth(t);
    const prev = s.wake ?? {};
    const st = discordWake(t, cfg, { breaker: !!this.gate(t) || !s.enabled, wakeUntil: prev.until, wakesOn: prev.on, wakesToday: prev.count, wakeAcceptedAt: prev.acceptedAt });
    const awake = !!(prev.until && t < prev.until);
    const woke = !awake && st.wakeUntil && st.wakeUntil !== prev.until;
    const extended = awake && st.wakeUntil > prev.until;
    s.wake = { ...prev, until: st.wakeUntil, on: st.wakesOn, count: st.wakesToday };
    if (extended && s.session && !s.session.endedAt && s.session.reason === 'discord wake') s.session.endAt = Math.max(s.session.endAt, st.wakeUntil);
    const why = woke ? null : shouldRun(t, cfg) ? 'in window (already monitoring)' : this.gate(t) || (!s.enabled ? 'schedule disabled' : extended ? 'already awake: extended' : awake ? 'already awake' : 'daily wake limit reached');
    if (key) { s.wakeEvents[key] = { at: t, woke: !!woke }; const ks = Object.keys(s.wakeEvents); for (const k of ks.slice(0, Math.max(0, ks.length - 200))) delete s.wakeEvents[k]; }
    s.wakeLog = [...(s.wakeLog ?? []), { at: t, reason, eventId: key, sentAt: at ?? null, woke: !!woke, extended: !!extended, why, enabled: s.enabled, inWindow: shouldRun(t, cfg) }].slice(-20);
    if (woke) { s.month.wakes = (s.month?.wakes ?? 0) + 1; s.wake.acceptedAt = t; s.wake.startedAt = null; s.wake.firstBeatAt = null; await this.tick(); }
    // accepted = the trigger was taken; machineStarted = Fly confirmed the start; firstBeatAt = the browser is monitoring.
    return { ok: true, woke: !!woke, extended: !!extended, accepted: !!(woke || extended), why, inWindow: shouldRun(t, cfg), proposal, ...this.wakeProgress() };
  }
  wakeProgress() {
    const w = this.s.wake ?? {}, ses = this.s.session;
    const wakeSes = ses && !ses.endedAt && ses.reason === 'discord wake';
    if (wakeSes && w.acceptedAt && !w.startedAt && ['started', 'starting'].includes(this.s.machine?.state)) w.startedAt = this.now();
    return { machineStarted: !!(wakeSes && w.startedAt), firstBeatAt: w.firstBeatAt ?? null };
  }
  async control({ action, minutes, skip, extra, reserves, proposal, kind, by, confirm }) {
    const s = this.s, t = this.now();
    this.ensureMonth(t);
    switch (action) {
      case 'start': {
        const g = this.gate(t); if (g) return { ok: false, error: g };
        s.pausedUntil = null;
        if (s.session) return { ok: true, note: 'already running' };
        return { ok: await this.start('manual', { manual: true, minutes: Math.min(+minutes || 30, 180) }) };
      }
      case 'sweep-now': {
        const g = this.gate(t); if (g) return { ok: false, error: g };
        if (s.session) return { ok: false, error: 'a session is running' };
        s.lastSweepAt = t;
        return { ok: await this.start('sweep', { sweep: true }) };
      }
      case 'stop': { s.pausedUntil = windowEndAt(t, s.cfg) ?? null; const stopped = await this.stop('manual stop'); return { ok: true, stopped, pending: !stopped, pausedUntil: s.pausedUntil }; }
      case 'kill': { s.killed = { at: t, by: by ?? null }; const stopped = await this.stop('kill switch'); return { ok: true, stopped, pending: !stopped }; }
      case 'unkill': s.killed = false; return { ok: true };
      case 'reset-breaker':
        // Explicit owner action only: the dashboard sends confirm 'reset' after showing the denial. Logged.
        if (!s.breaker) return { ok: true, note: 'breaker was not open' };
        if (confirm !== 'reset') return { ok: false, error: "confirm: 'reset' required" };
        s.breakerLog.push({ ...s.breaker, resetAt: t, by: by ?? null }); s.breakerLog = s.breakerLog.slice(-20);
        if (s.machine?.exit) s.processedExit = this.exitKey(s.machine.exit);
        s.breaker = null; return { ok: true };
      case 'enable': s.enabled = true; return { ok: true };
      case 'disable': { s.enabled = false; let stopped = true; if (s.session && !s.session.manual) stopped = await this.stop('disabled'); return { ok: true, stopped, pending: !stopped }; }
      case 'set-schedule': {
        const D = /^\d{4}-\d{2}-\d{2}$/;
        if (skip !== undefined && !(Array.isArray(skip) && skip.every(d => D.test(d)))) return { ok: false, error: 'skip must be a list of YYYY-MM-DD dates' };
        if (extra !== undefined && !(extra && typeof extra === 'object' && Object.entries(extra).every(([d, w]) => D.test(d) && validWindow(w)))) return { ok: false, error: "extra must map YYYY-MM-DD to ['HH:MM','HH:MM'] (start before end)" };
        if (reserves !== undefined && !(Array.isArray(reserves) && reserves.every(r => D.test(r?.date) && +r.hours > 0 && +r.hours <= 24))) return { ok: false, error: 'reserves must be [{date, hours}] with 0 < hours <= 24' };
        if (skip) s.cfg.skip = skip; if (extra) s.cfg.extra = extra; if (reserves) s.cfg.reserves = reserves;
        return { ok: true, cfg: s.cfg };
      }
      case 'approve-widen': {
        const p = s.proposals.find(x => x.at === proposal); if (!p) return { ok: false, error: 'no such proposal' };
        if (!validWindow(p.to)) return { ok: false, error: 'proposal has an invalid window' };
        { const d = pt(p.at).date, e = [...(s.cfg.weeklyFrom ?? [])].filter(x => x.from <= d).sort((a, b) => a.from < b.from ? 1 : -1)[0]; (e ? e.weekly : s.cfg.weekly)[p.dow] = p.to; } s.proposals = s.proposals.filter(x => x !== p); return { ok: true, cfg: s.cfg };
      }
      case 'drill': {
        // Owner drill on staging: exercise a REAL failure path end to end, without touching the website's access controls.
        //  crash        the monitor exits with code 1 on its next 3 starts -> recovery twice, then 'monitor-crashing'
        //  silent       the monitor stays up but never beats on its next 2 starts -> watchdog restart, then 'monitor-silent'
        //  denial-exit  the monitor exits with the denial code 3 at once (no page is read) -> breaker, 'denial', owner reset
        //  signal       one test:true signal through the real outbox, then the same eventId again (duplicate check)
        //  cap          the spend cap counts as reached -> running machine stopped and verified, 'cap-reached'
        // A drill lasts at most 20 minutes; its warnings go out as TEST pushes.
        const kinds = { crash: 3, silent: 2, 'denial-exit': 1, signal: 1, cap: 0 };
        if (!(kind in kinds)) return { ok: false, error: `kind must be one of ${Object.keys(kinds).join(', ')}` };
        if (this.drillOn(t)) return { ok: false, error: `drill ${s.drill.kind} still running` };
        s.drill = { kind, at: t, until: t + Math.min(+minutes || 15, 20) * 60000, handouts: kinds[kind], armed: kind === 'cap', log: [], warned: {}, result: null };
        return { ok: true, drill: s.drill };
      }
      case 'drill-end': { if (s.drill) { s.drill.until = t; s.drillLog = [...(s.drillLog ?? []), s.drill].slice(-20); } return { ok: true }; }
      case 'test-warning': {
        // Simulated failure for the owner's phone. Changes nothing else; marked test so Drop Watch keeps it out of real history.
        const kinds = ['denial', 'start-failed', 'stop-failed', 'monitor-silent', 'cap-80', 'cap-reached', 'fly-unreachable', 'monitor-crashing', 'monitor-exited'];
        if (!kinds.includes(kind)) return { ok: false, error: `kind must be one of ${kinds.join(', ')}` };
        const a = await this.warn(kind, `TEST: simulated ${kind} warning (nothing is wrong)`, { test: true });
        return { ok: a.sent, alert: a };
      }
      default: return { ok: false, error: 'unknown action' };
    }
  }
  summary(note) {
    const s = this.s, t = this.now();
    const state = s.killed ? 'killed' : s.breaker ? 'blocked' : s.pendingStop ? 'stopping' : this.overCap(t) ? 'capped' : !s.enabled ? 'disabled' : s.session ? (s.session.lastBeat ? 'running' : 'starting') : 'idle';
    return { v: 1, state, note, at: t, enabled: s.enabled, killed: !!s.killed, breaker: s.breaker, machine: s.machine, pendingStop: s.pendingStop ?? null,
      session: s.session && { id: s.session.id, reason: s.session.reason, startedAt: s.session.startedAt, endAt: s.session.endAt, lastBeat: s.session.lastBeat, checks: s.session.checks, loadMsP50: s.session.loadMsP50, mem: s.session.mem, outbox: s.session.outbox ?? null },
      runtimeMonthMin: +(s.month?.runtimeMin ?? 0).toFixed(1), costMonthUsd: this.cost(), costBasis: 'estimate from metered run time at the Fly list price; costMonthUsd books the whole month of stopped disk, costAccruedUsd only the days so far; not an invoice', costAccruedUsd: this.accrued(t), capUsd: this.cap, availableHours: +this.availableHours(t).toFixed(2), reservedHours: this.reservedHours(t),
      starts: s.month?.starts ?? 0, wakesToday: s.wake.on === pt(t).date ? s.wake.count : 0,
      nextWindows: nextWindows(t, s.cfg, 5).map(w => ({ ...w, reason: s.cfg.extra[w.date] ? 'special' : 'weekly' })),
      errors: s.errors.slice(-10), alerts: s.alerts.slice(-10).map(a => ({ id: a.id, kind: a.kind, at: a.at, sent: a.sent, pushed: a.pushed ?? null, held: !!a.held, tries: a.tries, test: !!a.test })),
      lastSweepAt: s.lastSweepAt ?? null, history: s.history.slice(-10).map(h => ({ id: h.id, reason: h.reason, discovered: h.discovered ?? 0, startedAt: h.startedAt, endedAt: h.endedAt, stopReason: h.stopReason, checks: h.checks })),
      daily: this.report14(t), wakeLog: (s.wakeLog ?? []).slice(-5), wakeState: { until: s.wake?.until ?? null, count: s.wake?.count ?? 0, acceptedAt: s.wake?.acceptedAt ?? null, startedAt: s.wake?.startedAt ?? null, firstBeatAt: s.wake?.firstBeatAt ?? null }, drill: s.drill ? { kind: s.drill.kind, on: this.drillOn(t), until: s.drill.until, handouts: s.drill.handouts, log: s.drill.log, result: s.drill.result } : null, proposals: s.proposals, connectivity: s.connectivity, lastReport: s.lastReport ?? null, breakerLog: s.breakerLog.slice(-5),
      schedule: { weekly: s.cfg.weekly, weeklyFrom: s.cfg.weeklyFrom ?? [], weeklyNow: weeklyAt(pt(t).date, s.cfg), skip: s.cfg.skip, extra: s.cfg.extra, reserves: s.cfg.reserves } };
  }
}
