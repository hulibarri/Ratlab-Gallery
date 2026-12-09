// One monitoring session: poll the catalog, send signals, beat to the orchestrator, stop at the deadline or at any denial.
// Pure logic (no browser, no network) so it can be tested offline; monitor.mjs wires in Playwright and HTTP.
//
// Signals to Drop Watch /signal (v1):
//   discovered   a product id seen on a page for the first time (any state). Drop Watch keeps the permanent history and
//                decides new-product / newly-available / restock; it dedupes per product.
//   available    a product became buyable (Add To Cart / Select Size|Weight). Goes through the release merger.
//   unavailable  a product that was buyable is not any more (sold out or gone). Record-only; closes the release.
//   drawing      (v3, Dec 9 2026) Gallery drawing entries opened: products whose control became ENTER TO BUY. Carries
//                drawing.pageCount (products in the drawing state on the page now, verified) and drawing.closes (the
//                deadline as the store shows it, or null when it cannot be verified). Its own category in Drop Watch.
//   drawing-closed  products left the drawing state (closed, sold out or removed). Record-only; closes the drawing.
// Each signal carries products[] with id, name, url, price, category and current state.
// Delivery (GPT round 4): every signal gets a stable eventId and goes through an outbox. It counts as delivered only when
// Drop Watch acknowledges it (2xx and ok !== false). Undelivered signals are retried with the same eventId and the original
// observedAt (5 s, 15 s, 30 s, 60 s, then every 2 min) for at most 15 minutes, then reported as undelivered. Products
// with an undelivered signal are left out of the snapshot sent to the orchestrator, so the stored baseline never moves
// past them: after a crash the next session sees them again and signals again.
import { createHash } from 'node:crypto';
import { InventoryWatch } from './lib/inventory-watch.mjs';
import { parseTilesAuto, parseDeadline, blockSignal } from './lib/parse.mjs';

export const ACC = '/store/accessories/';
// /store/ is the store landing page ("New Releases"); it is where an unexpected product is most likely to show first.
export const OTHERS = ['/store/', '/store/gallery-putters/', '/store/apparel/'];
export const PAGES = [ACC, ...OTHERS];
// Page-load histogram edges (ms); must match HIST_EDGES in sc-orchestrator/src/core.js (daily percentiles from raw loads).
export const HIST_EDGES = [250, 500, 750, 1000, 1250, 1500, 1750, 2000, 2500, 3000, 3500, 4000, 5000, 6000, 8000, 10000, 15000, 20000, 30000, 45000, 60000, 1e9];
const hist = ms => { const h = HIST_EDGES.map(() => 0); for (const x of ms) h[HIST_EDGES.findIndex(e => x <= e)]++; return h; };
export const RETRY_MS = [5000, 15000, 30000, 60000, 120000], RETRY_FOR_MS = 15 * 60000;
// GPT round 5: delivered only on an explicit positive acknowledgement from Drop Watch ({ok:true}, including its
// {ok:true, duplicate:true} and {ok:true, stale:true} replies). Empty, invalid or error replies are not delivery.
// Log-only mode (no signal URL) is separate: monitor.mjs answers {ok:true, logOnly:true} itself.
export const isAck = r => !!r && typeof r === 'object' && r.ok === true && !r.error;
export const eventId = b => createHash('sha256').update([b.monitor?.session, b.path, b.level, [...b.productIds].sort().join(','), b.observedAt].join('|')).digest('hex').slice(0, 32);
// The monitor's own hard stop: the session deadline plus a margin, never more than 12 h away. Replaces the fixed 170 min.
export const HARD_STOP_MARGIN_MS = 10 * 60000;
export const hardStopIn = (endAt, now) => Math.max(60000, Math.min(endAt - now + HARD_STOP_MARGIN_MS, 12 * 3600000));

// fetchPage(path) -> {status, html, ms}; orch.beat(body) -> {stop?:bool}; signal(body) -> any; sleep(ms); now()
export async function runSession({ fetchPage, orch, signal, sleep, now = () => Date.now(), session, log = () => {}, onDeadline = () => {} }) {
  const { sessionId, baseline = {}, pollMs = 20000, otherMs = 60000, beatMs = 60000, sweep = false } = session;
  let { endAt } = session;
  const stats = { checks: 0, errors: [], loadMs: [], signals: 0, lastCheckAt: null, discovered: 0, delivered: 0, retries: 0, undelivered: 0 };
  const outbox = new Map();                 // eventId -> { body, attempts, firstAt, nextAt, keys }
  const held = new Map();                   // 'path|id' -> number of undelivered signals about it (expired ones stay held)
  // Per-beat metrics for the owner's daily record: reads, response times, and catalog accuracy (parsed tiles vs the
  // page's own "Showing N results" count). Cleared once a beat is acknowledged.
  let win = { reads: 0, ok: 0, ms: [], catalog: {} };
  const committed = Object.fromEntries(PAGES.map(p => [p, { ...(baseline[p] ?? {}) }]));
  const snapshot = {}, details = {};
  let blocked = null, stopReason = null;
  const watchers = {};
  for (const p of PAGES) {
    const w = new InventoryWatch({
      pages: [p], now,
      fetchPage: async path => {
        const r = await fetchPage(path);
        stats.loadMs.push(r.ms ?? 0); stats.checks++; stats.lastCheckAt = now();
        win.reads++; win.ms.push(r.ms ?? 0); if (r.status === 200) win.ok++;
        // A bare 502/503/504 with no denial or challenge page is the shop being overloaded (expected at drop time),
        // not an access control: report it as a transient error and keep going. 401/403/406/429 and any denial or
        // challenge page still open the breaker inside InventoryWatch.
        if ([502, 503, 504].includes(r.status) && !/Access Denied|captcha|challenge|Pardon Our Interruption/i.test((r.html || '').slice(0, 20000)))
          return { status: 0, html: '', error: `overloaded ${r.status}` };
        if (r.status === 200) {
          const tiles = parseTilesAuto(r.html);
          const showing = Number((r.html.match(/Showing\s+(\d+)\s+results?/i) || [])[1]) || null;
          const c = win.catalog[path] ??= { reads: 0, compared: 0, matched: 0, tiles: 0, showing: null };
          c.reads++; c.tiles = tiles.length; c.showing = showing;
          if (showing != null) { c.compared++; if (tiles.length === showing) c.matched++; }
          // v3: the orchestrator's baseline follows the watcher's ACCEPTED snapshot (set after each tick), never a raw read,
          // so a held turnover can't move the stored baseline past an unreported change.
          for (const x of tiles) details[x.id] = { id: String(x.id), name: x.name ?? null, url: x.slug ? `https://www.scottycameron.com/store/${x.slug}` : null,
            price: x.price ?? null, category: path.split('/')[2] || 'store', state: x.state, image: x.image ?? null, button: x.button ?? null };
        }
        return r;
      },
    });
    if (baseline[p]) w.snap[p] = baseline[p];       // start from the stored catalog, so a drop already live at start is not missed
    watchers[p] = { w, first: true };
  }

  const product = (id, state) => ({ ...(details[id] ?? { id: String(id) }), state: state ?? details[id]?.state ?? 'unknown' });
  const deliver = async ev => {
    if (ev.attempts > 0 && now() - ev.firstAt >= RETRY_FOR_MS) {        // retry window over: give up, report, keep it held
      outbox.delete(ev.body.eventId); stats.undelivered++;
      stats.errors.push({ at: now(), msg: `signal ${ev.body.level} ${ev.body.productIds.join(',')} undelivered after ${ev.attempts} tries (${ev.lastError})`, path: ev.body.path });
      return;
    }
    ev.attempts++; if (ev.attempts > 1) stats.retries++;
    let r; try { r = await signal({ ...ev.body, attempt: ev.attempts }); } catch (e) { r = { error: String(e) }; }
    if (isAck(r)) { outbox.delete(ev.body.eventId); stats.delivered++; for (const k of ev.keys) { const n = held.get(k) - 1; n > 0 ? held.set(k, n) : held.delete(k); } return; }
    ev.lastError = r?.error ?? 'not acknowledged';
    ev.nextAt = now() + RETRY_MS[Math.min(ev.attempts - 1, RETRY_MS.length - 1)];
  };
  const flush = async () => { for (const ev of [...outbox.values()]) if (now() >= ev.nextAt) await deliver(ev); };
  // prevState (GPT rev 3): the immediately preceding accepted state of the product. On its page that is the watcher's
  // state just before this read; a product not on this page before falls back to its last state on any page (seen, which
  // starts from every page's stored baseline). Never seen anywhere -> null.
  const seen = {};
  for (const q of PAGES) for (const [id, st] of Object.entries(baseline[q] ?? {})) seen[String(id)] = st;
  let before = null;
  const knownState = (p, id) => { const k = String(id); if (before && k in before) return before[k]; return seen[k] ?? null; };
  const send = async (p, level, ids, first, states = {}, extra = null) => {
    stats.signals++; if (level === 'discovered' && !extra) stats.discovered += ids.length;
    const body = { v: 1, source: 'direct', level, productIds: ids.map(String), products: extra?.products ?? ids.map(id => ({ ...product(id, states[id]), prevState: extra?.prevStates?.[id] ?? knownState(p, id) })),   // prevState: the immediately preceding state (an explicit one from the watcher wins)
      path: p, observedAt: now(), atStart: first && !!baseline[p], sweep, monitor: { session: sessionId }, ...(extra?.test ? { test: true } : {}), ...(extra?.fields ?? {}) };
    body.eventId = eventId(body);
    const keys = body.productIds.map(id => `${p}|${id}`); for (const k of keys) held.set(k, (held.get(k) ?? 0) + 1);
    const ev = { body, attempts: 0, firstAt: now(), nextAt: 0, keys };
    outbox.set(body.eventId, ev);
    await deliver(ev);
  };
  // Snapshot for the orchestrator's baseline: what was read, except products with undelivered signals keep their last
  // committed state (or stay absent).
  const committedSnapshot = () => {
    const out = {};
    for (const [p, snap] of Object.entries(snapshot)) {
      const prev = committed[p] ?? {}, o = {};
      for (const [id, st] of Object.entries(snap)) { if (held.has(`${p}|${id}`)) { if (id in prev) o[id] = prev[id]; } else o[id] = st; }
      for (const id of Object.keys(prev)) if (!(id in snap) && held.has(`${p}|${id}`)) o[id] = prev[id];
      committed[p] = o; out[p] = o;
    }
    return out;
  };

  // Drawing deadline (v3): first from the catalog page itself; if it isn't there, ONE read of the first drawing
  // product's own page per drawing (cached by product set). Never guessed: null when the store doesn't state it.
  const deadlines = new Map();
  const drawingDeadline = async (e) => {
    const key = [...e.productIds].sort().join(',');
    if (deadlines.has(key)) return deadlines.get(key);
    let d = parseDeadline(e.html, now()), src = d ? 'catalog' : null;
    if (!d) {
      const u = details[e.productIds[0]]?.url;
      let path = null; try { path = u ? new URL(u).pathname : null; } catch { path = null; }
      if (path && /^\/store\/[a-z0-9-]+\/?$/.test(path)) {
        const r = await fetchPage(path);
        stats.checks++; stats.loadMs.push(r.ms ?? 0);
        const block = blockSignal(r.status, r.html);
        if (block.length) { blocked = { at: now(), path, reason: block.join(', ') }; deadlines.set(key, null); return null; }
        if (r.status === 200) { d = parseDeadline(r.html, now()); src = d ? 'product-page' : null; }
      }
    }
    const out = d ? { at: d.at, text: d.text, dateInferred: d.dateInferred, source: src } : null;
    deadlines.set(key, out);
    return out;
  };
  const tick = async p => {
    const prevIds = new Set(Object.keys(watchers[p].w.snap[p] ?? {}));
    before = Object.fromEntries(Object.entries(watchers[p].w.snap[p] ?? {}).map(([k, v]) => [String(k), v]));
    const r = await watchers[p].w.tick();
    if (watchers[p].w.snap[p]) snapshot[p] = { ...watchers[p].w.snap[p] };
    const first = watchers[p].first; watchers[p].first = false;
    for (const e of r.events ?? []) {
      if (e.type === 'health' && e.level === 'stopped') { blocked = { at: e.at, path: e.path, reason: e.block.join(', ') }; continue; }
      if (e.type === 'health' && e.level === 'info') { log('TURNOVER', { path: e.path, note: e.note, detail: e.detail }); continue; }
      if (e.type === 'health') { stats.errors.push({ at: e.at, msg: (e.note || `status ${e.status}`) + (e.detail ? ` (${e.detail.removed} removed, ${e.detail.added} new)` : ''), path: e.path }); continue; }
      if (e.type !== 'inventory') continue;
      if (e.level === 'drawing-open') {
        const closes = await drawingDeadline(e);
        if (blocked) break;
        await send(p, 'drawing', e.productIds, first, e.states, { prevStates: e.prevStates, fields: { drawing: { pageCount: e.pageDrawing.length, pageIds: e.pageDrawing.map(String), closes } } });
        sentDeadline[p] = closes;
        continue;
      }
      if (e.level === 'drawing-closed') { await send(p, 'drawing-closed', e.productIds, first, e.states, { fields: { drawing: { pageCount: e.pageDrawing.length, pageIds: e.pageDrawing.map(String) } } }); continue; }
      if (e.level === 'listed') { await send(p, 'discovered', e.productIds, first, e.states); continue; }
      if (e.level === 'available' && e.turnover) {
        // A confirmed whole-page turnover: products already showing as available on another monitored page are not a new
        // release here (e.g. the store served a different catalog for this address twice). Reported only by that page.
        const elsewhere = new Set(PAGES.filter(q => q !== p).flatMap(q => Object.entries(watchers[q].w.snap[q] ?? {}).filter(([, st]) => st === 'available').map(([id]) => id)));
        e.productIds = e.productIds.filter(id => !elsewhere.has(String(id)));
        if (!e.productIds.length) { stats.errors.push({ at: e.at, msg: 'page turned over to products already available on another page; not a new release', path: p }); continue; }
      }
      if (e.level === 'available') {
        const fresh = e.productIds.filter(id => !prevIds.has(String(id)));
        if (fresh.length) await send(p, 'discovered', fresh, first);
        await send(p, 'available', e.productIds, first);
        continue;
      }
      await send(p, e.level, e.productIds, first, e.states);
    }
    if (!blocked) await deadlineRevision(p, r.events ?? []);
    for (const [id, st] of Object.entries(watchers[p].w.snap[p] ?? {})) seen[String(id)] = st;
    before = null;
  };
  // v3.2 (GPT rev 2 review): a revised deadline reaches Drop Watch without any extra request. While products on a page
  // are in the drawing state, every ordinary read of that catalog page is checked for a stated deadline; when the store
  // states one that differs from the one last sent (by a minute or more), the open drawing is re-signalled with the
  // new deadline (same putters, still 'drawing'). Drop Watch updates the queued alert's text and expiry and never sends
  // a second alert. Deadlines read from a product page are not re-read (that would be an extra request).
  const sentDeadline = {};
  const deadlineRevision = async (p, events) => {
    if (events.some(e => e.type === 'inventory' && e.level === 'drawing-open')) return;
    const snap = watchers[p].w.snap[p] ?? {}, open = Object.keys(snap).filter(id => snap[id] === 'drawing');
    if (!open.length) { delete sentDeadline[p]; return; }
    const d = parseDeadline(watchers[p].w.lastHtml[p], now());
    if (!d) return;                                              // never invented: only a deadline the page states
    const prev = sentDeadline[p];
    if (prev && Math.abs(prev.at - d.at) < 60000) return;
    const closes = { at: d.at, text: d.text, dateInferred: d.dateInferred, source: 'catalog' };
    sentDeadline[p] = closes;
    log('DEADLINE', { path: p, ids: open, at: d.at, previous: prev?.at ?? null });
    await send(p, 'drawing', open, false, Object.fromEntries(open.map(id => [id, 'drawing'])),
      { prevStates: Object.fromEntries(open.map(id => [id, 'drawing'])), fields: { drawing: { pageCount: open.length, pageIds: open.map(String), closes, revision: true } } });
  };

  const beat = async state => {
    const ms = [...stats.loadMs].sort((a, b) => a - b);
    const w = win, wms = [...w.ms].sort((a, b) => a - b);
    const metrics = { reads: w.reads, ok: w.ok, p50: wms[Math.floor(wms.length / 2)] ?? null, p95: wms[Math.min(wms.length - 1, Math.floor(wms.length * 0.95))] ?? null,
      max: wms.at(-1) ?? null, hist: hist(w.ms), catalog: w.catalog };
    const reply = await orch.beat({ metrics, drill: stats.drill ?? null, session: sessionId, state, sweep, lastCheckAt: stats.lastCheckAt, checks: stats.checks, discovered: stats.discovered,
      errors: stats.errors.slice(-10), loadMsP50: ms[Math.floor(ms.length / 2)] ?? null, snapshot: committedSnapshot(), breaker: blocked,
      outbox: { pending: outbox.size, delivered: stats.delivered, retries: stats.retries, undelivered: stats.undelivered } }).catch(e => ({ error: String(e) }));
    if (reply && !reply.error && win === w) win = { reads: 0, ok: 0, ms: [], catalog: {} };
    return reply;
  };
  // The orchestrator may move the end later (a wake running into a window) or earlier (the budget deadline).
  const extend = reply => { if (Number.isFinite(reply?.endAt) && reply.endAt !== endAt) { endAt = reply.endAt; onDeadline(endAt); } };

  // Owner drill (staging): one test signal for a fake product through the real outbox, then the same eventId again to
  // check Drop Watch's duplicate answer. Marked test:true, so Drop Watch keeps it out of the real history.
  if (session.drill === 'signal') {
    const id = `drill-${sessionId}`, products = [{ id, name: 'RatLab DRILL signal (not a real product)', url: null, price: null, category: 'test', state: 'listed' }];
    let firstSent = null, firstReply = null, dupReply = null;
    const real = signal; signal = async b => { firstSent = b; return (firstReply = await real(b)); };
    await send('/drill', 'discovered', [id], false, {}, { test: true, products });
    signal = real;
    const delivered = ![...outbox.values()].some(e => e.body.productIds[0] === id);
    if (delivered && firstSent) { try { dupReply = await signal({ ...firstSent, attempt: 2 }); } catch (e) { dupReply = { error: String(e) }; } }
    stats.drill = { kind: 'signal', eventId: firstSent?.eventId ?? null, delivered, firstReply, duplicateReply: dupReply, duplicateAck: isAck(dupReply) && dupReply?.duplicate === true };
    log('DRILL', stats.drill);
  }
  if (sweep) {
    // Outside the windows: read every page once, report, and end. Pages 5 s apart.
    for (const p of PAGES) { await tick(p); if (blocked) break; await flush(); await sleep(5000); }
    stopReason = blocked ? 'blocked' : 'sweep done';
  } else {
    let lastOther = -Infinity, otherIdx = 0, lastBeat = -Infinity;
    while (true) {
      const t = now();
      if (t >= endAt) { stopReason = 'window end'; break; }
      await tick(ACC);
      if (!blocked && t - lastOther >= otherMs) { await tick(OTHERS[otherIdx++ % OTHERS.length]); lastOther = t; }
      if (blocked) { stopReason = 'blocked'; break; }
      await flush();
      if (now() - lastBeat >= beatMs) {
        lastBeat = now();
        const reply = await beat('running');
        extend(reply);
        if (reply?.stop) { stopReason = 'orchestrator stop'; break; }
      }
      await sleep(Math.max(0, pollMs - (now() - t)));
    }
  }
  // Last chance for pending signals (no page reads here), then the final beat. A blocked report is retried: the
  // orchestrator must learn about a denial (the process also exits with the denial code, which Fly records).
  if (!blocked) for (let i = 0; i < 3 && outbox.size; i++) { for (const ev of [...outbox.values()]) await deliver(ev); if (outbox.size) await sleep(5000); }
  stats.pendingAtEnd = outbox.size;
  for (let i = 0; i < (blocked ? 5 : 2); i++) { const r = await beat(blocked ? 'blocked' : 'stopping'); if (r && !r.error) break; await sleep(5000); }
  log('END', { stopReason, blocked, checks: stats.checks, signals: stats.signals, discovered: stats.discovered, errors: stats.errors.length,
    delivered: stats.delivered, retries: stats.retries, pending: outbox.size, undelivered: stats.undelivered });
  return { stopReason, blocked, stats, snapshot };
}
