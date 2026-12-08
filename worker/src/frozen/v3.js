// FROZEN v3 detector (verbatim from production commit 8d642e6, worker/src/index.js lines 11-67). Comparison only.
// ---------- Alert rules ----------
// Built from a year of this channel's history (17 Scotty drops, Dec 2025 – Dec 2026).
// Pattern every time: drops land around 8:32 AM PT (10:32 Central), a few at 9:02–9:34; the site slows ("slow", "loading",
// "signed me out") 0–2 min before, then "live" / "drop" / "go" / order numbers once it's up.
// Backtest on that year: Drop LIVE caught 17/17 (median ~1 min after live), 4 false alarms all year;
// Drop incoming caught 12/17 about 40 s early, ~60% of those alerts were a real drop.
export const LEVELS = {
  slow: { level: 'heads', title: '🟠 Drop incoming', note: 'Site is slowing down' },
  live: { level: 'live', title: '🔴 Drop LIVE', note: 'Drop is live' },
};
const RX_SLOW = /^\W*(s+l+o+w+\w*|slo+w+ing|lag+|loading)\W*$|\b(site|it'?s|getting|super|very|so|holy|still|page|website|scotty) (is )?(s+l+o+w+\w*)\b|\bs+l+o+o+w+\b|\bslow (af|for|here|reload\w*)\b|\bslowing\b|\b(not|still|won'?t|taking forever to|can'?t|cant) ?(load|loading|refresh)\b|\bsigned (me )?out\b|\blogged (me )?out\b|\baccess denied\b|\btaking forever\b/i;
const RX_LIVE = /^\W*(drop+|live|it'?s live|we'?re live|go+|go go go|gooo+|release|boom|lfg|done|got it|it'?s up|it sup|here it is|in|up)\W*$|^\W*drop!+|\bdrop ?drop\b|\b(it'?s|is|went|now|we'?re) live\b|\b(surprise|random|holy) (drop|release)\b|\bnew covers\b|@here|\bgot (it|em|them|both|the (cover|hc|headcover|bag|hat|towel|polo|coin|stein))\b|\brec(ie|ei)pt\b|^\W*#?\d{4}\W*$|\border #?\d{3,5}\b|\b\d{4} (here|for)\b|\bcheck(ed)? ?out\b|\bsold out\b|#\d{4}\b|^\W*let'?s go+\W*$|\bbanger\b/i;
const RX_WEAK = /^\W*(done|got it|in|up|check(ed)? ?out|it'?s up|it sup|lfg|let'?s go+)\W*$|\bgot (it|em|them|both)\b|\bcheck(ed)? ?out\b/i;
const RX_VERY = /^\W*(drop+|live|go+|release|boom)\W*$|^\W*drop!+|\bis live\b/i;
const RX_GIF = /(tenor|klipy|giphy)\.com/i;
// Said by anyone, one message is enough: "drop live", "drop's live", "drop is live", "live drop", "drop drop"
export const RX_DEFINITE = /\bdrop'?s? (is )?live\b|\blive drop\b|\bdrop[ !.,-]*drop\b/i;
const DEFINITE_COOLDOWN = 20 * 60000;
const LIVE_COOLDOWN = 150 * 60000, SLOW_COOLDOWN = 30 * 60000, WIN = 2 * 60000;

// Pacific-time clock for a timestamp: { day: 0=Sun..6, mins: minutes after midnight }
const PT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false });
const DAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
export function ptClock(t) {
  const p = Object.fromEntries(PT.formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return { day: DAYS[p.weekday], mins: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}
const isMorning = t => { const c = ptClock(t); return c.day >= 1 && c.day <= 5 && c.mins >= 390 && c.mins <= 600; };   // Mon–Fri 6:30–10:00
export const isDropWindow = t => { const c = ptClock(t); return c.day >= 1 && c.day <= 4 && c.mins >= 495 && c.mins <= 585; }; // Mon–Thu 8:15–9:45 PT (every drop this year: 8:32–9:34)

// Feed messages in order; returns the alerts they trigger. `st` is saved between checks.
export function detect(st, msg) {
  st.slow = st.slow || []; st.live = st.live || []; st.last = st.last || {};
  const { t, a, c } = msg, out = [];
  if (!c || RX_GIF.test(c)) return out;
  const mo = isMorning(t);
  if (RX_SLOW.test(c)) st.heat = t;
  if (RX_SLOW.test(c)) {
    st.slow = st.slow.filter(x => t - x[0] <= WIN).concat([[t, a]]);
    const people = new Set(st.slow.map(x => x[1])).size;
    if (people >= (mo ? 2 : 3) && t - (st.last.slow || 0) > SLOW_COOLDOWN && t - (st.last.live || 0) > LIVE_COOLDOWN) {
      st.last.slow = t; st.slow = []; out.push('slow');
    }
  }
  if (RX_DEFINITE.test(c)) {
    st.heat = t;
    if (t - (st.last.live || 0) > DEFINITE_COOLDOWN) { st.last.live = t; st.live = []; out.push('live'); return out; }
  }
  if (RX_LIVE.test(c)) {
    st.heat = t;
    const strong = !RX_WEAK.test(c) || /#?\d{4}/.test(c);
    st.live = st.live.filter(x => t - x[0] <= WIN).concat([[t, a, strong]]);
    const people = new Set(st.live.map(x => x[1])).size, anyStrong = st.live.some(x => x[2]);
    const ok = (people >= (mo ? 2 : 3) && anyStrong) || people >= (mo ? 3 : 4) || (RX_VERY.test(c) && t - (st.last.slow || 0) <= 4 * 60000);
    if (ok && t - (st.last.live || 0) > LIVE_COOLDOWN) { st.last.live = t; st.live = []; out.push('live'); }
  }
  return out;
}

