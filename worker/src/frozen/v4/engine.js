// Drop Watch v4: event engine. Pure functions, no I/O, so the same code runs in the worker, the tests and the replay.
//
// Messages from all channels are fed in event-time order. Each one is classified (classify.js), kept as evidence for
// a few minutes, and an "episode" (one release event) moves through: quiet -> activity -> heads-up -> confirmed -> closed.
// One LIVE per episode. An episode closes after QUIET_MS without drop signals (or MAX_EPISODE_MS), so a false alarm
// can no longer mask a real drop for hours (v3 used a global 150-min cooldown). Every decision is recorded with a reason.
import { classify, SUPPORTS } from './classify.js';

export const CFG = {
  WIN_CONFIRM_MS: 3 * 60000,   // confirmations from different people must fall within this window
  WIN_CROWD_MS: 2 * 60000,     // short hype from a crowd
  WIN_SLOW_MS: 2 * 60000,      // "site is slow" reports
  SLOW_LOOKBACK_MS: 5 * 60000, // an explicit "live" counts as corroborated if the site was reported slow this recently
  QUIET_MS: 20 * 60000,        // an episode ends after this long without drop signals
  MAX_EPISODE_MS: 120 * 60000,
  LATE_MS: 5 * 60000,          // messages more than this far behind the newest one seen are not used for alerts
  KEEP_MS: 10 * 60000,         // evidence memory
  ECHO_MS: 60 * 60000,         // after a release alert, order-number chatter keeps going for about an hour
  REARM_MS: 10 * 60000,        // a second release inside one episode needs this gap and 3 new people
};

// Pacific-time clock (drops land Mon–Thu ~8:30–9:35 PT; mornings have more watchers, so lower thresholds apply)
const PTF = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false });
const DAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const clockCache = new Map();
export function ptClock(t) {
  const k = Math.floor(t / 60000); let v = clockCache.get(k);
  if (!v) {
    const p = Object.fromEntries(PTF.formatToParts(new Date(t)).map(x => [x.type, x.value]));
    v = { day: DAYS[p.weekday], mins: (Number(p.hour) % 24) * 60 + Number(p.minute) };
    if (clockCache.size > 50000) clockCache.clear(); clockCache.set(k, v);
  }
  return v;
}
export const isMorning = t => { const c = ptClock(t); return c.day >= 1 && c.day <= 5 && c.mins >= 390 && c.mins <= 600; };   // Mon–Fri 6:30–10:00 PT
export const isDropWindow = t => { const c = ptClock(t); return c.day >= 1 && c.day <= 4 && c.mins >= 495 && c.mins <= 585; }; // Mon–Thu 8:15–9:45 PT

export function newState() { return { ev: [], ep: null, maxT: 0, n: 0 }; }

const authors = (ev, t, win, classes) => new Set(ev.filter(e => e.t <= t && t - e.t <= win && classes.includes(e.cls)).map(e => e.a));

// Feed one message. m = { id, t, a, c, ch, mode: 'chat'|'announce', trusted: bool, fresh: bool }
// Returns { k (classification), alerts: [{kind:'live'|'heads', reason, episode}], decisions: [strings] }
export function step(st, m, cfg = CFG) {
  const out = { k: null, alerts: [], decisions: [] };
  const k = out.k = classify(m.c);
  if (m.t < st.maxT - cfg.LATE_MS) { out.decisions.push('ignored: arrived too late to use'); return out; }
  st.maxT = Math.max(st.maxT, m.t);
  st.ev = st.ev.filter(e => st.maxT - e.t <= cfg.KEEP_MS);
  if (st.ep && (m.t - st.ep.last > cfg.QUIET_MS || m.t - st.ep.open > cfg.MAX_EPISODE_MS)) {
    out.decisions.push(`episode ${st.ep.id} closed`); st.ep = null;
  }

  // Announcement channel: only an explicit present-tense confirmation counts; anything else there is ignored.
  if (m.mode === 'announce') {
    if (k.cls !== 'confirm') { out.decisions.push(`announcement ignored (${k.cls}: ${k.why})`); return out; }
  }
  if (!SUPPORTS.has(k.cls)) { out.decisions.push(`${k.cls}: ${k.why}`); return out; }

  st.ev.push({ t: m.t, a: m.a, cls: k.cls, strong: !!k.strong, id: m.id });
  if (!st.ep) { st.ep = { id: 'E' + m.t.toString(36), open: m.t, last: m.t, heads: 0, live: 0 }; out.decisions.push(`episode ${st.ep.id} opened`); }
  st.ep.last = m.t;

  const morning = isMorning(m.t), ep = st.ep;
  let live = null;
  if (m.mode === 'announce' || (m.trusted && k.cls === 'confirm')) live = m.mode === 'announce' ? 'announcement channel confirms release' : 'trusted member confirms release';
  if (!live) {
    const conf = st.ev.filter(e => e.t <= m.t && m.t - e.t <= cfg.WIN_CONFIRM_MS && (e.cls === 'confirm' || e.cls === 'purchase'));
    const confA = new Set(conf.map(e => e.a)), strong = conf.some(e => e.strong);
    const crowd = authors(st.ev, m.t, cfg.WIN_CROWD_MS, ['confirm', 'purchase', 'weak']);
    const slowA = authors(st.ev, m.t, cfg.SLOW_LOOKBACK_MS, ['slow']);
    // Within an hour after an alerted release, people keep posting order numbers: a new alert then needs 3 people.
    const echo = st.lastLive && m.t - st.lastLive < cfg.ECHO_MS;
    const saysLive = conf.some(e => e.cls === 'confirm');
    if (confA.size >= (morning && !echo ? 2 : 3) && strong && (!echo || saysLive)) live = `${confA.size} people confirm or report buying`;
    else if (crowd.size >= (morning ? 3 : 4)) live = `${crowd.size} people posting drop hype`;
    else if (k.cls === 'confirm' && slowA.size >= 2 && [...slowA].some(a => a !== m.a)) live = `explicit "live" after ${slowA.size} people reported the store lagging`;
  }
  if (live && ep.live && m.t - ep.live >= cfg.REARM_MS) {
    // A separately corroborated new release inside a long episode: 3+ people who weren't part of the first alert.
    const fresh = new Set(st.ev.filter(e => e.t <= m.t && m.t - e.t <= cfg.WIN_CONFIRM_MS && (e.cls === 'confirm' || e.cls === 'purchase') && !ep.liveAuthors.includes(e.a)).map(e => e.a));
    if (fresh.size >= 3) { out.decisions.push(`episode ${ep.id} closed: new release corroborated by ${fresh.size} other people`); st.ep = { id: 'E' + m.t.toString(36), open: m.t, last: m.t, heads: 0, live: 0 }; }
  }
  if (live) {
    const ep = st.ep;
    if (ep.live) out.decisions.push(`suppressed LIVE (${live}): already alerted for episode ${ep.id}`);
    else {
      ep.live = m.t; st.lastLive = m.t;
      ep.liveAuthors = [...new Set(st.ev.filter(e => e.t <= m.t && m.t - e.t <= cfg.WIN_CONFIRM_MS && e.cls !== 'slow').map(e => e.a))];
      out.alerts.push({ kind: 'live', reason: live, episode: ep.id });
    }
  } else if (k.cls === 'slow' && !st.ep.heads && !st.ep.live) {
    const ep = st.ep;
    const sa = authors(st.ev, m.t, cfg.WIN_SLOW_MS, ['slow']);
    if (sa.size >= (morning ? 2 : 3)) { ep.heads = m.t; out.alerts.push({ kind: 'heads', reason: `${sa.size} people report the store lagging`, episode: ep.id }); }
  }
  if (!m.fresh && out.alerts.length) {        // catch-up after downtime: update state, never push old news
    for (const a of out.alerts) out.decisions.push(`suppressed ${a.kind.toUpperCase()} (${a.reason}): message is stale`);
    out.alerts = [];
  }
  for (const a of out.alerts) out.decisions.push(`${a.kind.toUpperCase()}: ${a.reason}`);
  return out;
}
