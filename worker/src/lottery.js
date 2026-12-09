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

// Inside the /signal transaction. sig: { level, at (observedAt), path, products (cleaned, .detail = monitor state), drawing,
// atStart, sweep, test, stale }. Returns { lottery, notify, item, ignored }.
// v4.4.1 (GPT lottery review, Dec 9):
//  - Stable identity: a putter belongs to ONE drawing record for its life, closed records included, so a delayed or
//    retried observation can never create a second drawing or a second alert. A new drawing = putters never seen in a
//    drawing record, or the same putters again after more than 36 h closed.
//  - Chronological per putter: each putter keeps the observedAt of the state it holds; an observation older than that is
//    ignored (kept as a diagnostic in the drawing's history). The drawing's status, count and deadline are derived from
//    the newest observations only, so an old close can't close a newer open, and an old open can't reopen a newer close.
//  - Closing cancels any queued, unsent alert for the drawing in the same transaction (superseded); the dispatcher also
//    re-checks the drawing at claim time. A known deadline is the alert's absolute expiry (never extended).
export const REOPEN_MS = JOIN_MS;
export async function recordLottery(w, t, sig, now) {
  const key = w.k(sig.test ? 'tlotteries' : 'lotteries'), keep = sig.test ? KEEP_TEST_LOTTERIES : KEEP_LOTTERIES;
  const list = (await t.get(key)) || [];
  const ids = sig.products.map(p => p.id);
  const has = l => l.products.some(p => ids.includes(p.id));
  // 1) The drawing these putters already belong to (any status, newest first) unless it closed long before this observation.
  let lot = list.find(l => has(l) && !(l.status === 'closed' && l.closedAt && sig.at - l.closedAt > REOPEN_MS)) || null;
  // 2) A staggered batch: putters never seen, while a drawing opened within 36 h is still open.
  if (!lot && sig.level === 'drawing') lot = list.filter(l => l.status === 'open' && sig.at >= l.openedAt && sig.at - l.openedAt <= JOIN_MS)[0] || null;
  if (!lot) {
    if (sig.level === 'drawing-closed') return { lottery: null, notify: false, item: null, ignored: 'no drawing to close' };
    lot = { id: 'lot-' + sig.at + '-' + (list.length + 1), category: 'wednesday-lottery', status: 'upcoming', path: sig.path, products: [], detectedAt: sig.at,
      upcomingAt: null, openedAt: null, closesAt: null, closesText: null, closesSource: null, closesObservedAt: null, closedAt: null, pageCount: null, pageCountAt: null, notified: null, history: [], test: sig.test || undefined };
    list.unshift(lot);
  }
  // 3) Per-putter, newest observation wins.
  const applied = [], ignored = [];
  for (const p of sig.products) {
    const st = sig.level === 'drawing' ? 'drawing' : sig.level === 'drawing-closed' ? (p.detail === 'removed' ? 'removed' : p.detail === 'sold-out' ? 'sold-out' : 'closed') : (p.detail || p.state);
    const cur = lot.products.find(x => x.id === p.id);
    if (cur && cur.stateAt != null && sig.at < cur.stateAt) { ignored.push(p.id); continue; }
    if (cur) { for (const f of ['name', 'price', 'url', 'image']) if (p[f]) cur[f] = p[f]; if (st !== cur.state) cur.state = st; cur.stateAt = sig.at; }
    else lot.products.push({ ...pick(p), state: st, stateAt: sig.at });
    if (st === 'drawing') { const c = lot.products.find(x => x.id === p.id); c.openedAt = Math.min(c.openedAt ?? sig.at, sig.at); }
    applied.push(p.id);
  }
  lot.history = [{ at: sig.at, level: sig.level, ids, ...(ignored.length ? { ignoredOutOfOrder: ignored } : {}), atStart: sig.atStart || undefined, sweep: sig.sweep || undefined, stale: sig.stale || undefined }, ...(lot.history || [])].slice(0, 30);
  lot.updatedAt = now;
  // 4) Count and deadline: only from an observation at least as new as the one they came from.
  if (applied.length && sig.level !== 'discovered') {
    const pc = Number(sig.drawing && sig.drawing.pageCount);
    if (Number.isInteger(pc) && pc >= 0 && pc <= 50 && !(lot.pageCountAt > sig.at)) { if (pc > 0) lot.pageCount = pc; lot.pageCountAt = sig.at; }
    const firstOpen = Math.min(...lot.products.map(x => x.openedAt ?? Infinity));
    const dl = sig.level === 'drawing' ? cleanDeadline(sig.drawing && sig.drawing.closes, Number.isFinite(firstOpen) ? firstOpen : sig.at) : null;
    if (dl && !(lot.closesObservedAt > sig.at)) Object.assign(lot, { closesAt: dl.at, closesText: dl.text, closesSource: dl.source, closesObservedAt: sig.at });
  }
  // 5) Status from the newest state of every putter (and the stated deadline).
  const prevStatus = lot.status;
  const opens = lot.products.map(x => x.openedAt).filter(x => x != null);
  if (lot.products.some(x => x.state === 'drawing') && !(lot.closesAt && now >= lot.closesAt + 5 * 60e3)) { lot.status = 'open'; lot.closedAt = null; }
  else if (opens.length) { lot.status = 'closed'; lot.closedAt = lot.closesAt && now >= lot.closesAt + 5 * 60e3 && lot.products.some(x => x.state === 'drawing') ? lot.closesAt
    : Math.max(...lot.products.filter(x => x.state !== 'drawing').map(x => x.stateAt)); }
  else { lot.status = 'upcoming'; if (!lot.upcomingAt) lot.upcomingAt = sig.at; }
  lot.openedAt = opens.length ? Math.min(...opens) : null;
  if (prevStatus === 'closed' && lot.status === 'open') lot.reopenedAt = sig.at;
  // 6) Queued alert: cancel on close; follow the latest verified deadline and count (text and absolute expiry).
  const outbox = (await t.get(w.k('outbox'))) || [];
  const queued = lot.notified ? outbox.find(o => o.id === lot.notified.itemId) : null;
  let outboxChanged = false;
  if (queued && lot.status === 'closed' && !queued.superseded) { queued.superseded = 'drawing-closed'; outboxChanged = true; }
  // v4.4.2 (GPT rev 2 review): the queued alert follows the LATEST verified deadline, text and expiry together, so the
  // notification never shows an old time and never outlives (or dies before) the deadline it states. Expiry is that
  // absolute deadline, earlier or later. Same alert (same id), no second notification; devices it already reached
  // keep the text they got.
  if (queued && !queued.superseded && lot.closesAt && queued.expires !== lot.closesAt) { queued.expires = lot.closesAt; outboxChanged = true; }
  if (queued && !queued.superseded && lot.status === 'open') {
    const count = lot.pageCount ?? lot.products.filter(p => p.state === 'drawing').length;
    const body = lotteryBody(count, lot.closesAt);
    if (queued.body !== body) { queued.body = body; queued.revisedAt = now; lot.notified.count = count; lot.notified.deadline = lot.closesAt || null; outboxChanged = true; }
  }
  let item = null;
  // 7) ONE notification per drawing: an in-order observation that opened it, not stale, deadline at least 1 s away.
  if (sig.level === 'drawing' && applied.length && lot.status === 'open' && !lot.notified && !sig.stale && !(lot.closesAt && lot.closesAt - now < 1000)) {
    const count = lot.pageCount ?? lot.products.filter(p => p.state === 'drawing').length;
    const prefix = sig.test ? '🧪 TEST · ' : '';
    // Members get it even when the monitor found the drawing open on its first read (monitor start or a sweep): the
    // drawing is verified open at that read and entering is still possible. Tests are owner-only, always.
    const audience = sig.test ? 'owner' : 'members';
    const expires = lot.closesAt ? lot.closesAt : now + 60 * 60e3;                    // absolute: never past a known deadline
    item = { id: (sig.test ? 'test:' : '') + 'lottery:' + lot.id, kind: 'live', level: 'live', cat: 'lottery', lottery: lot.id, lotteryKey: sig.test ? 'tlotteries' : 'lotteries',
      del: {}, created: now, at: sig.at, episode: lot.id, release: lot.id, source: 'direct',
      title: prefix + LOTTERY_TITLE, body: lotteryBody(count, lot.closesAt), link: LOTTERY_PAGE, url: '/?lot=' + encodeURIComponent(lot.id) + '#watch', expires, audience };
    lot.notified = { at: now, itemId: item.id, audience, count, deadline: lot.closesAt || null, atStart: sig.atStart || undefined, sweep: sig.sweep || undefined };
    if (!outbox.some(o => o.id === item.id)) { outbox.push(item); outboxChanged = true; }
  }
  // Time-based close: a drawing whose stated deadline passed 5 min ago is closed in the history even if no read saw it.
  for (const l of list) if (l.status === 'open' && l.closesAt && now >= l.closesAt + 5 * 60e3) { l.status = 'closed'; l.closedAt = l.closesAt; l.closedBy = 'deadline'; }
  const puts = { [key]: list.slice(0, keep) };
  if (outboxChanged) puts[w.k('outbox')] = outbox;
  await t.put(puts);
  return { lottery: lot, notify: !!item, item, ignored: ignored.length ? ignored : null };
}
// Claim-time check (index.js attempt): a lottery alert may go out only while its drawing is open and before its deadline.
export async function lotteryStillOpen(w, t, item, now) {
  if (!item || item.cat !== 'lottery' || !item.lottery) return true;
  const l = ((await t.get(w.k(item.lotteryKey === 'tlotteries' ? 'tlotteries' : 'lotteries'))) || []).find(x => x.id === item.lottery);
  if (!l) return true;
  return l.status === 'open' && !(l.closesAt && now >= l.closesAt);
}

// Public history rows (feed and owner dashboard). Product URLs and photos are scottycameron.com only (cleaned on input).
export function lotteryRows(list, now = Date.now()) {
  return (list || []).map(l => ({ id: l.id, category: 'wednesday-lottery', status: l.status === 'open' && l.closesAt && now >= l.closesAt ? 'closed' : l.status,
    detectedAt: l.detectedAt, upcomingAt: l.upcomingAt, openedAt: l.openedAt, closesAt: l.closesAt, closesText: l.closesText, closedAt: l.closedAt,
    count: l.pageCount ?? l.products.filter(p => p.state === 'drawing').length ?? null, notifiedAt: l.notified ? l.notified.at : null,
    products: l.products.map(p => ({ id: p.id, name: p.name, price: p.price, url: p.url, image: p.image, state: p.state })), page: LOTTERY_PAGE }));
}
