// Orchestrator logic, kept free of Cloudflare APIs so it can be tested in Node.
// state is a plain object persisted by the Durable Object after every call. fly = { get(), start(), stop() }.
import { decide, discordWake, proposeWiden, shouldRun, nextWindows, windowEndAt, pt } from './schedule.mjs';

const MT = ['06:00', '15:00'];
export const DEFAULT_CFG = {
  version: 2,                // bump to replace a stored weekly schedule on the next load (owner skip/extra dates are kept)
  // Vincent, Dec 8, 2026: first Mon-Thu 8:15-10:15 PT; then "max it out" within $4.50/month. Fly test showed 2 GB is enough,
  // so: Mon-Fri 6:00 AM-3:00 PM Pacific (9 AM-6 PM Eastern), 5 min lead and grace, Discord wake outside. ~211 h, ~$4.20.
  weekly: { 1: MT, 2: MT, 3: MT, 4: MT, 5: MT },
  skip: [],                 // PT dates with no monitoring (holidays), owner-editable
  extra: {},                // PT date -> [start, end] for special releases (e.g. a weekend drop), owner-editable
  leadMin: 5, graceMin: 5,
  wakeMinutes: 20, maxWakesPerDay: 2,
  sweepEveryMin: 120,       // outside the windows: boot, read every page once, stop (new product discovery)
};
const BEAT_GRACE_MS = 3 * 60000, GIVE_UP_MS = 6 * 60000, MAX_RECOVERIES = 2, HISTORY = 40, ERRORS = 30;

export function initState(s = {}) {
  if (s.cfg && (s.cfg.version ?? 1) < DEFAULT_CFG.version) s = { ...s, cfg: { ...structuredClone(DEFAULT_CFG), skip: s.cfg.skip ?? [], extra: s.cfg.extra ?? {} } };
  return { cfg: structuredClone(DEFAULT_CFG), enabled: false, killed: false, breaker: null, machine: null, session: null,
    month: null, wake: {}, baseline: {}, history: [], errors: [], outOfWindow: [], proposals: [], connectivity: null, ...s };
}

export class Core {
  constructor({ state, fly, now = () => Date.now(), env = {}, report = async () => {} }) {
    Object.assign(this, { s: state, fly, now, env, report });
    this.rate = +(env.RATE_USD_HOUR ?? 0.01834); this.idle = +(env.IDLE_USD_MONTH ?? 0.30); this.cap = +(env.CAP_USD ?? 2);
  }
  monthKey(t) { return pt(t).date.slice(0, 7); }
  cost() { const m = this.s.month; return m ? +(this.idle + (m.runtimeMin / 60) * this.rate).toFixed(3) : this.idle; }
  capHours() { return Math.max(0, (this.cap - this.idle) / this.rate); }
  err(msg, extra = {}) { this.s.errors.push({ at: this.now(), msg, ...extra }); this.s.errors = this.s.errors.slice(-ERRORS); }

  // One cron tick (every minute).
  async tick() {
    const t = this.now(), s = this.s;
    this.ensureMonth(t);
    let m;
    try { m = await this.fly.get(); } catch (e) { this.err(`fly get failed: ${e.message || e}`); return this.summary('fly-unreachable'); }
    if (!m) { this.err('no Fly Machine found for the app'); return this.summary('no-machine'); }
    s.machine = { id: m.id, region: m.region, state: m.state, at: t };
    const running = ['started', 'starting'].includes(m.state);
    if (running) s.month.runtimeMin += 1;                 // ticks are one minute apart

    if (s.pausedUntil && t >= s.pausedUntil) s.pausedUntil = null;
    // Machine stopped by itself while a session is open: recovery decides (restart up to twice, or close the session).
    if (!running && s.session && !s.session.endedAt) { await this.recover(t, { ...s.cfg }); return this.summary('recovery'); }
    const blockedReason = s.killed ? 'kill switch' : s.breaker ? 'breaker' : !s.enabled ? 'disabled' : s.pausedUntil ? 'paused by owner' : null;
    const st = { running, breaker: blockedReason, hoursThisMonth: s.month.runtimeMin / 60, wakeUntil: s.wake.until, wakesOn: s.wake.on, wakesToday: s.wake.count };
    const cfg = { ...s.cfg, monthlyCapHours: this.capHours() };
    let d = decide(t, cfg, st);
    // A manual start holds the machine up until its own end, inside or outside the window.
    // The schedule switch (disabled) and an owner pause don't apply to a manual session; the kill switch and breaker do.
    if (s.session?.manual && t < s.session.endAt && !s.killed && !s.breaker) d = running ? { action: 'none', reason: 'manual' } : { action: 'start', reason: 'manual' };
    // A sweep holds the machine until it reports done (or its 5-minute limit).
    if (s.session?.sweep && t < s.session.endAt && !s.killed && !s.breaker && running) d = { action: 'none', reason: 'sweep' };
    if (d.action === 'none' && running && s.session && t >= s.session.endAt && !shouldRun(t, cfg) && !(s.wake.until > t)) d = { action: 'stop', reason: 'session over' };

    // Machine running with no session (orchestrator state lost, or started by hand in the Fly dashboard): adopt it if
    // it should be running, so the watchdog and the cap still apply; otherwise decide() stops it.
    if (running && !s.session && d.action === 'none' && d.reason === 'running') s.session = { id: `ses-${t}`, reason: 'adopted', manual: false, startedAt: t, endAt: windowEndAt(t, cfg) ?? t + 30 * 60000, lastBeat: null, recoveries: 0, restarted: false, checks: 0 };
    // Discovery sweep outside the windows: every sweepEveryMin, not within 20 min of a window, only while nothing runs.
    if (d.action === 'none' && s.cfg.sweepEveryMin > 0 && !running && !s.session && !blockedReason && !shouldRun(t, cfg) && s.month.runtimeMin / 60 < cfg.monthlyCapHours
        && t - (s.lastSweepAt ?? 0) >= s.cfg.sweepEveryMin * 60000 && !shouldRun(t + 20 * 60000, cfg)) {
      s.lastSweepAt = t;
      if (await this.start('sweep')) { s.session.sweep = true; s.session.endAt = t + 5 * 60000; }
      return this.summary('sweep');
    }
    if (d.action === 'start') await this.start(d.reason);
    else if (d.action === 'stop') await this.stop(d.reason);
    else if (running && s.session) await this.watchdog(t);
    else if (!running && s.session && !s.session.endedAt) await this.recover(t, cfg);
    return this.summary(d.reason);
  }

  ensureMonth(t) { if (!this.s.month || this.s.month.key !== this.monthKey(t)) this.s.month = { key: this.monthKey(t), runtimeMin: 0, starts: 0, wakes: 0 }; }
  async start(reason, { manual = false, minutes } = {}) {
    const t = this.now(), s = this.s, cfg = s.cfg;
    this.ensureMonth(t);
    const endAt = manual ? t + (minutes ?? 30) * 60000 : reason === 'discord wake' ? s.wake.until : (windowEndAt(t, cfg) ?? t + 30 * 60000);
    try { await this.fly.start(); } catch (e) { this.err(`fly start failed: ${e.message || e}`); return false; }
    s.session = { id: `ses-${t}`, reason, manual, startedAt: t, endAt, lastBeat: null, recoveries: 0, restarted: false, checks: 0 };
    s.month.starts++;
    await this.report('starting');
    return true;
  }
  async stop(reason) {
    const s = this.s;
    try { await this.fly.stop(); } catch (e) { this.err(`fly stop failed: ${e.message || e}`); }
    if (s.session) { s.session.endedAt = this.now(); s.session.stopReason = reason; s.history.push(s.session); s.history = s.history.slice(-HISTORY); s.session = null; }
    await this.report('stopped');
  }
  // Running but silent: one restart after 3 min, then give up and tell the owner (Discord keeps covering).
  async watchdog(t) {
    const ses = this.s.session;
    const silentFor = t - (ses.lastBeat ?? ses.startedAt);
    if (silentFor > GIVE_UP_MS && ses.restarted && !ses.gaveUp) { ses.gaveUp = true; this.err('monitor not responding after a restart; Discord Drop Watch is still covering'); await this.report('error'); }
    else if (silentFor > BEAT_GRACE_MS && !ses.restarted) {
      ses.restarted = true; this.err('no heartbeat for 3 minutes; restarting the machine');
      try { await this.fly.stop(); await this.fly.start(); ses.lastBeat = t; } catch (e) { this.err(`restart failed: ${e.message || e}`); }
    }
  }
  // The machine stopped on its own (crash, out of memory) while a session should still be running: start it again, twice at most.
  async recover(t, cfg) {
    const ses = this.s.session;
    if (t >= ses.endAt || ses.blocked || ses.ending) { ses.endedAt = t; ses.stopReason = ses.blocked ? 'blocked' : ses.sweep ? 'sweep done' : 'ended'; this.s.history.push(ses); this.s.history = this.s.history.slice(-HISTORY); this.s.session = null; return; }
    if (ses.recoveries >= MAX_RECOVERIES) {
      if (!ses.gaveUp) { ses.gaveUp = true; this.err('monitor keeps stopping; gave up for this session'); await this.report('error'); }
      ses.endedAt = t; ses.stopReason = 'gave up'; this.s.history.push(ses); this.s.history = this.s.history.slice(-HISTORY); this.s.session = null;
      this.s.pausedUntil = windowEndAt(t, cfg) ?? null;          // no new start until this window is over
      return;
    }
    ses.recoveries++; this.err(`machine stopped unexpectedly; recovery start ${ses.recoveries}`);
    try { await this.fly.start(); } catch (e) { this.err(`recovery start failed: ${e.message || e}`); }
  }

  // ---- calls from the monitor (signed with SIGNAL_KEY) ----
  session() {
    const s = this.s, t = this.now();
    if (s.killed || s.breaker || !s.session) return { run: false, reason: s.killed ? 'kill switch' : s.breaker ? 'breaker' : 'no session' };
    return { run: true, sessionId: s.session.id, endAt: s.session.endAt, sweep: !!s.session.sweep, baseline: s.baseline, signalUrl: this.env.SIGNAL_URL || null,
      pollMs: 20000, otherMs: 60000, beatMs: 60000, now: t };
  }
  async beat(b) {
    const s = this.s, t = this.now();
    if (b.snapshot && Object.keys(b.snapshot).length) s.baseline = { ...s.baseline, ...b.snapshot };
    if (b.state === 'blocked') {
      s.breaker = { at: t, reason: b.breaker?.reason || 'denial', path: b.breaker?.path };
      if (s.session) s.session.blocked = true;
      this.err(`site denial or challenge: ${s.breaker.reason}; monitoring stopped until the owner resets it`);
      await this.report('blocked');
      return { stop: true };
    }
    if (s.session && (!b.session || b.session === s.session.id)) {
      s.session.lastBeat = t; s.session.checks = b.checks ?? s.session.checks; s.session.loadMsP50 = b.loadMsP50 ?? s.session.loadMsP50 ?? null;
      s.session.mem = b.mem ?? s.session.mem ?? null;
      if (b.state === 'stopping') s.session.ending = true;
      if (b.discovered) s.session.discovered = b.discovered;
      for (const e of b.errors ?? []) if (!s.errors.some(x => x.at === e.at && x.msg === e.msg)) this.err(e.msg, { path: e.path, at: e.at });
    }
    const stop = s.killed || !s.session || (b.session && s.session && b.session !== s.session.id);
    if (b.state === 'running') await this.report('running');
    return { stop };
  }
  connectivity(r) { this.s.connectivity = { at: this.now(), ...r }; if (r.denied) this.s.breaker = { at: this.now(), reason: 'connectivity test denied' }; return { ok: true }; }

  // ---- calls from Drop Watch (signed with ORCH_KEY) ----
  async wake({ reason, at }) {
    const t = this.now(), s = this.s, cfg = s.cfg;
    if (reason === 'discord-live') {
      const p = proposeWiden(at ?? t, cfg);
      if (p) { s.outOfWindow.push({ at: at ?? t }); s.outOfWindow = s.outOfWindow.slice(-20); s.proposals.push({ at: t, ...p }); s.proposals = s.proposals.slice(-10); }
      return { ok: true, proposal: p };
    }
    if (reason !== 'discord-incoming') return { ok: false, error: 'unknown reason' };
    const st = discordWake(t, cfg, { breaker: s.breaker || s.killed || !s.enabled, wakeUntil: s.wake.until, wakesOn: s.wake.on, wakesToday: s.wake.count });
    const woke = st.wakeUntil && st.wakeUntil !== s.wake.until;
    s.wake = { until: st.wakeUntil, on: st.wakesOn, count: st.wakesToday };
    if (woke) { this.ensureMonth(t); s.month.wakes = (s.month?.wakes ?? 0) + 1; await this.tick(); }
    return { ok: true, woke: !!woke, inWindow: shouldRun(t, cfg) };
  }
  async control({ action, minutes, skip, extra, proposal }) {
    const s = this.s;
    switch (action) {
      case 'start': s.pausedUntil = null; if (s.killed || s.breaker) return { ok: false, error: s.killed ? 'kill switch is on' : 'breaker is open' };
        if (s.session) return { ok: true, note: 'already running' };
        return { ok: await this.start('manual', { manual: true, minutes: Math.min(+minutes || 30, 180) }) };
      case 'sweep-now': {
        if (s.killed || s.breaker) return { ok: false, error: s.killed ? 'kill switch is on' : 'breaker is open' };
        if (s.session) return { ok: false, error: 'a session is running' };
        const t = this.now(); s.lastSweepAt = t;
        const ok = await this.start('sweep'); if (ok) { s.session.sweep = true; s.session.endAt = t + 5 * 60000; }
        return { ok };
      }
      case 'stop': s.pausedUntil = windowEndAt(this.now(), s.cfg) ?? null; await this.stop('manual stop'); return { ok: true, pausedUntil: s.pausedUntil };
      case 'kill': s.killed = { at: this.now() }; await this.stop('kill switch'); return { ok: true };
      case 'unkill': s.killed = false; return { ok: true };
      case 'reset-breaker': s.breaker = null; return { ok: true };
      case 'enable': s.enabled = true; return { ok: true };
      case 'disable': s.enabled = false; if (s.session) await this.stop('disabled'); return { ok: true };
      case 'set-schedule':
        if (skip) s.cfg.skip = skip.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d));
        if (extra) s.cfg.extra = Object.fromEntries(Object.entries(extra).filter(([d, w]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Array.isArray(w) && w.length === 2));
        return { ok: true, cfg: s.cfg };
      case 'approve-widen': {
        const p = s.proposals.find(x => x.at === proposal); if (!p) return { ok: false, error: 'no such proposal' };
        s.cfg.weekly[p.dow] = p.to; s.proposals = s.proposals.filter(x => x !== p); return { ok: true, cfg: s.cfg };
      }
      default: return { ok: false, error: 'unknown action' };
    }
  }
  summary(note) {
    const s = this.s, t = this.now();
    const state = s.killed ? 'killed' : s.breaker ? 'blocked' : !s.enabled ? 'disabled' : s.session ? (s.session.lastBeat ? 'running' : 'starting') : 'idle';
    return { v: 1, state, note, at: t, enabled: s.enabled, killed: !!s.killed, breaker: s.breaker, machine: s.machine,
      session: s.session && { id: s.session.id, reason: s.session.reason, startedAt: s.session.startedAt, endAt: s.session.endAt, lastBeat: s.session.lastBeat, checks: s.session.checks, loadMsP50: s.session.loadMsP50, mem: s.session.mem },
      runtimeMonthMin: s.month?.runtimeMin ?? 0, costMonthUsd: this.cost(), capUsd: this.cap, starts: s.month?.starts ?? 0,
      wakesToday: s.wake.on === pt(t).date ? s.wake.count : 0, nextWindows: nextWindows(t, s.cfg, 5).map(w => ({ ...w, reason: s.cfg.extra[w.date] ? 'special' : 'weekly' })),
      errors: s.errors.slice(-10), lastSweepAt: s.lastSweepAt ?? null, history: s.history.slice(-10).map(h => ({ id: h.id, reason: h.reason, discovered: h.discovered ?? 0, startedAt: h.startedAt, endedAt: h.endedAt, stopReason: h.stopReason, checks: h.checks })),
      proposals: s.proposals, connectivity: s.connectivity, lastReport: s.lastReport ?? null, schedule: { weekly: s.cfg.weekly, skip: s.cfg.skip, extra: s.cfg.extra } };
  }
}
