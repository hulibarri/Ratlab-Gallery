// Wednesday Gallery lottery putters (Dec 9, 2026). Notifier side of the direct store monitor's drawing signals.
//
// Why: on Dec 9 the weekly Gallery putters opened for drawing entries ("ENTER TO BUY") and nobody was told. The store
// monitor held the page turnover, and even without that, a drawing was never treated as a release. This module gives
// drawings their own category, lifecycle, notification and history, separate from Club Cameron merchandise:
//   - It never goes through the merchandise merger (src/merge.js), so a drawing and a merchandise drop can never mark
//     each other duplicates, whichever arrives first.
//   - One notification per drawing: the first 'drawing' signal of a drawing queues it (id "lottery:<drawing id>"); later
//     signals for the same drawing (staggered putters, retries, a second monitor read, a Discord-woken session) join it.
//     The signal eventId dedupe in combined.js still answers exact retries first.
//   - Lifecycle: upcoming (Coming Soon on the Gallery page) -> open (ENTER TO BUY) -> closed (left the drawing state).
//     Closed drawings stay in the history (newest 104, about two years of Wednesdays).
//   - Only what the store shows is used: the number of putters is the count the monitor read in the drawing state on the
//     page, and the deadline is the one the store states (parsed by the monitor), or none. Nothing is hardcoded.
//   - Test signals use a separate throwaway history (tlotteries) and go to the owner only.
// Members choose with their Vault notification preferences (category "lottery"); the server enforces them per account
// at send time (index.js allowed()). Preferences never stop monitoring and never remove history.
export const LOTTERY_PATHS = new Set(['/store/gallery-putters/']);
export const LOTTERY_TITLE = '🎰 Wednesday Lottery Putters Dropped!';
export const KEEP_LOTTERIES = 104, KEEP_TEST_LOTTERIES = 20, JOIN_MS = 36 * 3600e3, MAX_DEADLINE_MS = 8 * 86400e3;
export const LOTTERY_PAGE = 'https://www.scottycameron.com/store/gallery-putters/';
const WORDS = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve'];

export const isLotteryPath = p => LOTTERY_PATHS.has(String(p || ''));
export const isLotteryLevel = l => l === 'drawing' || l === 'drawing-closed';

// "12:30 PM ET" for a verified deadline (always shown in Eastern time, the store's own zone for Gallery drawings).
export function etTime(at) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }).format(new Date(at)) + ' ET';
}
export function etDay(at) {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric' }).format(new Date(at));
}
export function lotteryBody(count, closesAt) {
  const n = Number.isInteger(count) && count > 0 ? count : null;
  const head = n == null ? 'New Gallery putters are live.' : `${n < WORDS.length ? WORDS[n] : n} new Gallery putter${n === 1 ? ' is' : 's are'} live.`;
  return head + (closesAt ? ` Enter the drawing before ${etTime(closesAt)}.` : ' Enter the drawing now.');
}
// A deadline from the monitor is used only when it is a real time after the drawing opened and within 8 days.
export function cleanDeadline(c, openedAt) {
  if (!c || typeof c !== 'object') return null;
  const at = Number(c.at);
  if (!Number.isFinite(at) || at <= openedAt || at - openedAt > MAX_DEADLINE_MS) return null;
  return { at, text: String(c.text || '').slice(0, 140), source: ['catalog', 'product-page'].includes(c.source) ? c.source : 'store', dateInferred: c.dateInferred === true };
}
const pick = p => ({ id: p.id, name: p.name || null, price: p.price || null, url: p.url || null, image: p.image || null, state: p.state || 'unknown' });

// Inside the /signal transaction. sig: { level, at, path, products (cleaned, with .detail = monitor state), drawing, atStart,
// sweep, test, stale }. Returns { lottery, notify, item } where item is the outbox item to queue (or null).
export async function recordLottery(w, t, sig, now) {
  const key = w.k(sig.test ? 'tlotteries' : 'lotteries'), keep = sig.test ? KEEP_TEST_LOTTERIES : KEEP_LOTTERIES;
  const list = (await t.get(key)) || [];
  const ids = sig.products.map(p => p.id);
  const live = list.filter(l => l.status !== 'closed');
  // Same drawing: an open or upcoming drawing that shares a putter; otherwise (drawing signals only) the newest drawing
  // that opened within 36 h (a staggered second batch). An upcoming drawing is joined only by its own putters.
  let lot = live.find(l => l.products.some(p => ids.includes(p.id)))
    || (sig.level === 'drawing' ? live.filter(l => l.status === 'open' && sig.at - l.openedAt <= JOIN_MS).at(-1) : null) || null;
  if (!lot) {
    if (sig.level === 'drawing-closed') return { lottery: null, notify: false, item: null };       // nothing open to close
    lot = { id: 'lot-' + sig.at + '-' + (list.length + 1), category: 'wednesday-lottery', status: 'upcoming', path: sig.path, products: [], detectedAt: sig.at,
      upcomingAt: null, openedAt: null, closesAt: null, closesText: null, closesSource: null, closedAt: null, pageCount: null, notified: null, history: [], test: sig.test || undefined };
    list.unshift(lot);
  }
  for (const p of sig.products) {
    const cur = lot.products.find(x => x.id === p.id);
    const st = sig.level === 'drawing' ? 'drawing' : sig.level === 'drawing-closed' ? (p.detail === 'removed' ? 'removed' : p.detail === 'sold-out' ? 'sold-out' : 'closed') : (p.detail || p.state);
    if (cur) { for (const f of ['name', 'price', 'url', 'image']) if (p[f]) cur[f] = p[f]; cur.state = st; cur.stateAt = sig.at; }
    else lot.products.push({ ...pick(p), state: st, stateAt: sig.at });
  }
  lot.history = [{ at: sig.at, level: sig.level, ids, atStart: sig.atStart || undefined, sweep: sig.sweep || undefined, stale: sig.stale || undefined }, ...(lot.history || [])].slice(0, 20);
  lot.updatedAt = now;
  let item = null;
  if (sig.level === 'discovered') {                         // Coming Soon on the Gallery page: an upcoming drawing, record only
    if (lot.status === 'upcoming' && !lot.upcomingAt) lot.upcomingAt = sig.at;
  } else if (sig.level === 'drawing') {
    if (lot.status !== 'open') { lot.status = 'open'; lot.openedAt = lot.openedAt ?? sig.at; }
    if (sig.at < lot.openedAt) lot.openedAt = sig.at;
    const pc = Number(sig.drawing && sig.drawing.pageCount);
    if (Number.isInteger(pc) && pc > 0 && pc <= 50) lot.pageCount = pc;
    const dl = cleanDeadline(sig.drawing && sig.drawing.closes, lot.openedAt);
    if (dl && !lot.closesAt) Object.assign(lot, { closesAt: dl.at, closesText: dl.text, closesSource: dl.source });
    // ONE notification per drawing. A stale (older than 15 min) signal is history only, like merchandise.
    if (!lot.notified && !sig.stale && !(lot.closesAt && now >= lot.closesAt)) {
      const count = lot.pageCount ?? lot.products.filter(p => p.state === 'drawing').length;
      const prefix = sig.test ? '🧪 TEST · ' : '';
      // Members get it even when the monitor found the drawing open on its first read (monitor start or a sweep): the
      // drawing is verified open at that read, and entering is still possible until it closes. (Merchandise found at
      // start stays owner-only, because "in stock" can be gone by then.) Tests are owner-only, always.
      const audience = sig.test ? 'owner' : 'members';
      const exp = Math.min(lot.closesAt || Infinity, now + 60 * 60e3);
      item = { id: (sig.test ? 'test:' : '') + 'lottery:' + lot.id, kind: 'live', level: 'live', cat: 'lottery', del: {}, created: now, at: sig.at, episode: lot.id, release: lot.id, source: 'direct',
        title: prefix + LOTTERY_TITLE, body: lotteryBody(count, lot.closesAt), link: LOTTERY_PAGE, url: '/?lot=' + encodeURIComponent(lot.id) + '#watch',
        expires: Math.max(exp, now + 60e3), audience };
      lot.notified = { at: now, itemId: item.id, audience, count, deadline: lot.closesAt || null, atStart: sig.atStart || undefined, sweep: sig.sweep || undefined };
    }
  } else if (sig.level === 'drawing-closed') {
    const pc = Number(sig.drawing && sig.drawing.pageCount);
    const stillOpen = lot.products.some(p => p.state === 'drawing');
    if (!stillOpen || pc === 0) { lot.status = 'closed'; lot.closedAt = sig.at; }
  }
  // Time-based close: a drawing whose stated deadline has passed is closed in the history even if no read saw it.
  for (const l of list) if (l.status === 'open' && l.closesAt && now >= l.closesAt + 5 * 60e3) { l.status = 'closed'; l.closedAt = l.closedAt || l.closesAt; l.closedBy = 'deadline'; }
  await t.put(key, list.slice(0, keep));
  return { lottery: lot, notify: !!item, item };
}

// Public history rows (feed and owner dashboard). Product URLs and photos are scottycameron.com only (cleaned on input).
export function lotteryRows(list, now = Date.now()) {
  return (list || []).map(l => ({ id: l.id, category: 'wednesday-lottery', status: l.status === 'open' && l.closesAt && now >= l.closesAt ? 'closed' : l.status,
    detectedAt: l.detectedAt, upcomingAt: l.upcomingAt, openedAt: l.openedAt, closesAt: l.closesAt, closesText: l.closesText, closedAt: l.closedAt,
    count: l.pageCount ?? l.products.filter(p => p.state === 'drawing').length ?? null, notifiedAt: l.notified ? l.notified.at : null,
    products: l.products.map(p => ({ id: p.id, name: p.name, price: p.price, url: p.url, image: p.image, state: p.state })), page: LOTTERY_PAGE }));
}
