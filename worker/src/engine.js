// Drop Watch v4.1: event engine. Pure functions, no I/O: the same code runs in the worker, the tests, the replay and
// the shadow comparison.
//
// One authorized message stream, fed in event-time order. Every message is read into evidence (classify.js). A
// CANDIDATE episode moves through   quiet -> suspected -> confirmed -> closed.
//   suspected  something release-like is happening (any usable evidence). Never pushes on its own.
//   confirmed  enough independent, fresh, present-tense evidence. Gets a separate EVENT id; exactly one LIVE per event.
//   closed     QUIET_MS without evidence, or MAX_EPISODE_MS since it opened.
// Candidate ids (C…) and event/alert ids (R…) are separate, so a suspicion that never confirms leaves no alert id
// behind, and two channels reporting the same release map to the same event (event-level deduplication).
//
// Guarantees (GPT round-2 findings 1–5):
//   - negated or failed purchases, questions, future or past talk, and @mentions are never positive evidence
//   - hype alone can raise suspicion but never confirms
//   - stale messages (catch-up after downtime) update evidence but can never confirm, notify or mark an event alerted
//   - the episode clock is monotonic (late messages never move it back); duplicate message ids are ignored
//   - messages timestamped in the future (beyond clock skew) are rejected
import { classify } from './classify.js';

const BASE = {
  WIN_CONFIRM_MS: 3 * 60000,   // confirmations from different people must fall within this window
  WIN_SLOW_MS: 2 * 60000,      // "site is slow" reports for a heads-up
  SLOW_LOOKBACK_MS: 5 * 60000, // an explicit "live" is corroborated if the store was reported lagging this recently
  QUIET_MS: 20 * 60000,
  MAX_EPISODE_MS: 120 * 60000,
  LATE_MS: 5 * 60000,          // messages this far behind the newest one seen are not used
  KEEP_MS: 10 * 60000,         // evidence memory
  ECHO_MS: 60 * 60000,         // after a release alert, order-number chatter continues for about an hour
  REARM_MS: 10 * 60000,        // a second release inside one episode needs this gap and 3 new people
  SKEW_MS: 60000,              // timestamps further than this in the future are rejected
  SEEN_MAX: 2000,
};
// The three frozen V4.1 candidates (GPT round 2, priority 2). Compared on the dev split only.
export const CANDIDATES = {
  // A: conservative corroboration. Independent people, or "live" after lag. An authorized source counts as one person.
  A: { ...BASE, name: 'A', authorizedFastPath: false, incoming: false },
  // B: A + an optional "drop starting?" INCOMING alert when the store is lagging and the first short hype appears.
  //    Incoming is a heads-up level notice, never a LIVE.
  B: { ...BASE, name: 'B', authorizedFastPath: false, incoming: true },
  // C: A + authorized release-specific fast path: an explicit, present, non-negated "live" from a configured
  //    authorized source (AUTHORIZED_SOURCES) confirms on its own.
  C: { ...BASE, name: 'C', authorizedFastPath: true, incoming: false },
};
export const CFG = CANDIDATES.C;   // default for the worker; ENGINE_CANDIDATE selects another

// Pacific-time clock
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

export function newState() { return { v: 41, ev: [], ep: null, maxT: 0, seen: [], lastLive: 0 }; }

// Evidence kinds the engine keeps
function evidenceOf(k, m) {
  const f = k.f;
  if (f.offtopic || f.question || f.temporal !== 'present') return null;
  if (f.confirm) return { kind: 'confirm', strong: true, explicit: f.explicit };
  if (f.purchase === 'success') return { kind: 'purchase', strong: f.strongPurchase };
  if (f.lag) return { kind: 'lag' };
  if (f.hype) return { kind: 'hype' };
  return null;
}
const within = (ev, t, win, kinds) => ev.filter(e => e.t <= t && t - e.t <= win && kinds.includes(e.kind));
const people = list => new Set(list.map(e => e.a));

// Feed one message. m = { id, t, a, c, ch, mode: 'chat'|'announce', trusted (authorized source), fresh, now? }
// Returns { k, alerts: [{ kind: 'live'|'heads'|'incoming', id, reason, episode, event, t, msg }], decisions: [] }
export function step(st, m, cfg = CFG) {
  const out = { k: null, alerts: [], decisions: [] };
  const k = out.k = classify(m.c);
  if (m.id != null) {
    if (st.seen.includes(m.id)) { out.decisions.push('ignored: message already processed'); return out; }
    st.seen.push(m.id); if (st.seen.length > cfg.SEEN_MAX) st.seen.splice(0, st.seen.length - cfg.SEEN_MAX);
  }
  if (m.now != null && m.t > m.now + cfg.SKEW_MS) { out.decisions.push('rejected: timestamp is in the future'); return out; }
  if (m.t < st.maxT - cfg.LATE_MS) { out.decisions.push('ignored: arrived too late to use'); return out; }
  st.maxT = Math.max(st.maxT, m.t);
  st.ev = st.ev.filter(e => st.maxT - e.t <= cfg.KEEP_MS);
  if (st.ep && (st.maxT - st.ep.last > cfg.QUIET_MS || st.maxT - st.ep.open > cfg.MAX_EPISODE_MS)) {
    out.decisions.push(`episode ${st.ep.cid} closed (${st.ep.state})`); st.ep = null;
  }

  const e = evidenceOf(k, m);
  // Announcement channel: only an explicit present-tense confirmation is evidence there.
  if (m.mode === 'announce' && !(e && e.kind === 'confirm' && e.explicit)) { out.decisions.push(`announcement ignored (${k.cls}: ${k.why})`); return out; }
  if (!e) { out.decisions.push(`${k.cls}: ${k.why}`); return out; }

  st.ev.push({ t: m.t, a: m.a, id: m.id, fresh: !!m.fresh, ...e });
  if (!st.ep) { st.ep = { cid: 'C' + m.t.toString(36), state: 'suspected', open: m.t, last: m.t, heads: 0, incoming: 0, live: 0, event: null, liveAuthors: [] }; out.decisions.push(`candidate ${st.ep.cid} opened (suspected)`); }
  st.ep.last = Math.max(st.ep.last, m.t);                                   // monotonic

  const ep = st.ep, t = m.t, morning = isMorning(t);
  // Only fresh evidence may confirm: a stale message can neither trigger nor be counted toward a new event.
  const fresh = st.ev.filter(x => x.fresh);
  const conf = within(fresh, t, cfg.WIN_CONFIRM_MS, ['confirm', 'purchase']);
  const confA = people(conf), strong = conf.some(x => x.strong);
  const lagA = people(within(fresh, t, cfg.SLOW_LOOKBACK_MS, ['lag']));
  const echo = st.lastLive && t - st.lastLive < cfg.ECHO_MS;
  const saysLive = conf.some(x => x.kind === 'confirm');

  let live = null;
  if (cfg.authorizedFastPath && m.trusted && e.kind === 'confirm' && e.explicit) live = 'authorized source confirms the release';
  // Lag reported by at least two people (someone other than the confirmers) corroborates short reports like "done".
  const lagOthers = lagA.size >= 2 && [...lagA].some(a => !confA.has(a));
  if (live) { /* fast path already decided */ }
  else if (confA.size >= (morning && !echo ? 2 : 3) && (strong || lagOthers) && (!echo || saysLive)) live = `${confA.size} people confirm or report buying` + (strong ? '' : ' after the store lagged');
  else if (e.kind === 'confirm' && lagA.size >= 2 && [...lagA].some(a => a !== m.a) && !echo) live = `release call after ${lagA.size} people reported the store lagging`;

  if (live && ep.live && t - ep.live >= cfg.REARM_MS) {
    const others = people(conf.filter(x => !ep.liveAuthors.includes(x.a)));
    if (others.size >= 3) {
      out.decisions.push(`episode ${ep.cid} closed: new release corroborated by ${others.size} other people`);
      st.ep = { cid: 'C' + t.toString(36), state: 'suspected', open: t, last: t, heads: 0, incoming: 0, live: 0, event: null, liveAuthors: [] };
    }
  }
  const cur = st.ep;
  const emit = (kind, reason, id) => out.alerts.push({ kind, id, reason, episode: cur.cid, event: cur.event, t, msg: m.id });
  if (live) {
    if (cur.live) out.decisions.push(`suppressed LIVE (${live}): event ${cur.event} already alerted`);
    else if (!m.fresh) out.decisions.push(`not confirmed (${live}): triggering message is stale`);
    else {
      cur.state = 'confirmed'; cur.live = t; cur.event = 'R' + t.toString(36); st.lastLive = t;
      cur.liveAuthors = [...people(within(fresh, t, cfg.WIN_CONFIRM_MS, ['confirm', 'purchase', 'hype']))];
      emit('live', live, cur.event + ':live');
    }
  } else if (!cur.live && m.fresh) {
    if (e.kind === 'lag' && !cur.heads) {
      const sa = people(within(fresh, t, cfg.WIN_SLOW_MS, ['lag']));
      if (sa.size >= (morning ? 2 : 3)) { cur.heads = t; emit('heads', `${sa.size} people report the store lagging`, cur.cid + ':heads'); }
    } else if (cfg.incoming && e.kind === 'hype' && !cur.incoming && lagA.size >= 2 && [...lagA].some(a => a !== m.a)) {
      cur.incoming = t; emit('incoming', `store lagging (${lagA.size} people) and the first "go" posted`, cur.cid + ':incoming');
    }
  }
  if (!m.fresh && (e.kind === 'lag' || e.kind === 'hype')) out.decisions.push(`${e.kind}: stale, no heads-up`);
  for (const a of out.alerts) out.decisions.push(`${a.kind.toUpperCase()}: ${a.reason}`);
  return out;
}
