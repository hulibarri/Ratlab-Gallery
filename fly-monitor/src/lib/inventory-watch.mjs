// Direct inventory signal (v3.2, Dec 9, 2026: Wednesday Gallery drawings and confirmed catalog turnover).
// - "available" means a product shows an enabled Add To Cart or Select Size/Weight control on the catalog page (parseTilesV2 on live markup). A new product
//   that is only listed (coming soon, disabled, unknown) raises a 'listed' event, never a LIVE.
// - A product moving from listed to available raises 'available'. That is the merchandise drop signal.
// - A product that stops being available (sold out, disabled, removed) raises 'unavailable', which closes it in the
//   merger so a later restock is a new release. Never an alert by itself.
// - Drawings (Gallery putters): a product whose control becomes ENTER TO BUY (state 'drawing'), whether it was Coming
//   Soon, sold out, or not on the page before, raises 'drawing-open'. A product that leaves the drawing state (closed,
//   sold out, removed) raises 'drawing-closed'. Drawings never count as 'available' merchandise.
// - Whole-page turnover (more than half the products removed AND more than half of the page new) is the normal weekly
//   Gallery replacement, but it is also what a wrong or broken page looks like. v3: it is re-read once at once. When the
//   second read shows the same products (or is still the same turnover, sharing most products) and is well formed (names, known states, the store's own "Showing N"
//   count agrees), the turnover is ACCEPTED and its changes are reported like any other. Otherwise it is held: a warning,
//   and the stored snapshot is NOT moved (v2 moved it, which silently swallowed the Dec 9 Gallery release for good).
// - Any block opens the breaker: one health event, no further requests until the owner resets it. No identity,
//   address or client changes to get past a denial.
import { parseCatalog, parseTilesAuto as parseTiles, blockSignal } from './parse.mjs';

// A page we can trust enough to accept a turnover: every product named, at least 80% in a known state, and the store's
// own result count (when it prints one) equal to the products parsed.
export function wellFormed(tiles, html) {
  if (!tiles.length || tiles.length > 200) return false;
  const named = tiles.filter(x => x.name || x.slug).length, known = tiles.filter(x => x.state && x.state !== 'unknown').length;
  const showing = Number((String(html || '').match(/Showing\s+(\d+)\s+results?/i) || [])[1]);
  if (named < tiles.length || known < 0.8 * tiles.length) return false;
  if (Number.isFinite(showing) && showing > 0 && showing !== tiles.length) return false;
  return true;
}
const idSet = tiles => tiles.map(x => x.id).sort().join(',');

export class InventoryWatch {
  constructor({ pages, fetchPage, now = () => Date.now(), onEvent, confirmTurnover = true }) {
    Object.assign(this, { pages, fetchPage, now, onEvent, confirmTurnover });
    this.snap = {}; this.breaker = null; this.lastTiles = {}; this.lastHtml = {};
  }
  async read(path) {
    let r;
    try { r = await this.fetchPage(path); } catch (e) { r = { status: 0, html: '', error: String(e) }; }
    return r;
  }
  async tick() {
    if (this.breaker) return { skipped: 'breaker open' };
    const events = [];
    for (const path of this.pages) {
      const t = this.now();
      const r = await this.read(path);
      const block = blockSignal(r.status, r.html);
      if (block.length) { this.breaker = { at: t, path, block }; events.push({ type: 'health', level: 'stopped', path, block, at: t }); break; }
      if (r.status !== 200) { events.push({ type: 'health', level: 'warn', path, status: r.status, at: t }); continue; }
      let tiles = parseTiles(r.html), html = r.html, turnover = false;
      if (!tiles.length) { events.push({ type: 'health', level: 'warn', path, note: 'page parsed to 0 products; layout change?', at: t }); continue; }
      let now = Object.fromEntries(tiles.map(x => [x.id, x.state]));
      const prev = this.snap[path];
      if (!prev) {                                        // first read is the baseline (merchandise is never reported from it)
        this.snap[path] = now; this.lastTiles[path] = tiles; this.lastHtml[path] = html;
        // v3.2 (GPT rev 2 review): a drawing already OPEN at a cold start (no stored page) is reported, so a restart or a
        // sweep without a baseline can't miss it. Only from a well-formed page and only products whose visible control
        // is ENTER TO BUY; Coming Soon, closed and sold-out tiles stay baseline. Drop Watch keeps one drawing per putter
        // and one alert per drawing, so repeated cold reads of the same drawing never alert twice.
        const open = tiles.filter(x => x.state === 'drawing').map(x => x.id);
        if (open.length && wellFormed(tiles, html)) events.push({ type: 'inventory', level: 'drawing-open', source: 'direct', path, productIds: open, cold: true,
          states: Object.fromEntries(open.map(id => [id, 'drawing'])), prevStates: Object.fromEntries(open.map(id => [id, null])), pageDrawing: open, html, at: t });
        continue;
      }
      const prevIds = Object.keys(prev);
      let ids = Object.keys(now);
      let added = ids.filter(id => !(id in prev)), removed = prevIds.filter(id => !(id in now));
      if (removed.length > 0.5 * prevIds.length && added.length > 0.5 * ids.length) {
        // Turnover: confirm with a second read before believing it.
        const detail = { removed: removed.length, added: added.length, before: prevIds.length, after: ids.length };
        if (!this.confirmTurnover) { events.push({ type: 'health', level: 'warn', path, note: 'page turned over; held for review', detail, at: t }); continue; }
        const r2 = await this.read(path);
        const block2 = blockSignal(r2.status, r2.html);
        if (block2.length) { this.breaker = { at: this.now(), path, block: block2 }; events.push({ type: 'health', level: 'stopped', path, block: block2, at: this.now() }); break; }
        const tiles2 = r2.status === 200 ? parseTiles(r2.html) : [];
        // Confirmed when the second read is well formed AND either shows the same products, or is itself still a turnover
        // against the stored page and shares most products with the first read (a live drop where a product sold out or
        // appeared between the two reads). The newer (second) read is the one used.
        const ids1 = new Set(tiles.map(x => x.id)), ids2 = tiles2.map(x => x.id);
        const rem2 = prevIds.filter(id => !ids2.includes(id)).length, add2 = ids2.filter(id => !(id in prev)).length;
        const shared = ids2.filter(id => ids1.has(id)).length;
        const confirmed = tiles2.length && wellFormed(tiles2, r2.html) && (idSet(tiles2) === idSet(tiles)
          || (rem2 > 0.5 * prevIds.length && add2 > 0.5 * ids2.length && shared >= 0.5 * Math.max(ids1.size, ids2.length)));
        if (!confirmed) {
          events.push({ type: 'health', level: 'warn', path, note: 'page turned over; second read did not confirm it, held (snapshot kept)', detail: { ...detail, confirmStatus: r2.status, confirmTiles: tiles2.length }, at: t });
          continue;                                         // snapshot NOT moved: the next read compares against the old page again
        }
        tiles = tiles2; html = r2.html; now = Object.fromEntries(tiles.map(x => [x.id, x.state])); ids = Object.keys(now);
        added = ids.filter(id => !(id in prev)); removed = prevIds.filter(id => !(id in now));
        events.push({ type: 'health', level: 'info', path, note: 'page turned over; confirmed by a second read', detail, at: t });
        turnover = true;
      }
      this.snap[path] = now; this.lastTiles[path] = tiles; this.lastHtml[path] = html;
      const becameAvailable = ids.filter(id => now[id] === 'available' && prev[id] !== 'available');
      const drawingOpen = ids.filter(id => now[id] === 'drawing' && prev[id] !== 'drawing');
      const drawingClosed = prevIds.filter(id => prev[id] === 'drawing' && now[id] !== 'drawing');
      const newlyListed = added.filter(id => now[id] !== 'available' && now[id] !== 'drawing');
      // An existing product turning Coming Soon (an upcoming drawing announced on last week's tile) is listed too.
      const nowUpcoming = ids.filter(id => id in prev && now[id] === 'coming-soon' && prev[id] !== 'coming-soon');
      const becameUnavailable = prevIds.filter(id => prev[id] === 'available' && now[id] !== 'available');
      if (becameAvailable.length) events.push({ type: 'inventory', level: 'available', source: 'direct', path, productIds: becameAvailable, turnover, at: t });
      if (drawingOpen.length) events.push({ type: 'inventory', level: 'drawing-open', source: 'direct', path, productIds: drawingOpen,
        states: Object.fromEntries(drawingOpen.map(id => [id, 'drawing'])), prevStates: Object.fromEntries(drawingOpen.map(id => [id, prev[id] ?? null])),
        pageDrawing: ids.filter(id => now[id] === 'drawing'), html, at: t });
      if (newlyListed.length || nowUpcoming.length) events.push({ type: 'inventory', level: 'listed', source: 'direct', path, productIds: [...newlyListed, ...nowUpcoming],
        states: Object.fromEntries([...newlyListed, ...nowUpcoming].map(id => [id, now[id]])), at: t });
      if (drawingClosed.length) events.push({ type: 'inventory', level: 'drawing-closed', source: 'direct', path, productIds: drawingClosed,
        states: Object.fromEntries(drawingClosed.map(id => [id, now[id] || 'removed'])), pageDrawing: ids.filter(id => now[id] === 'drawing'), at: t });
      if (becameUnavailable.length) events.push({ type: 'inventory', level: 'unavailable', source: 'direct', path, productIds: becameUnavailable,
        states: Object.fromEntries(becameUnavailable.map(id => [id, now[id] || 'removed'])), at: t });
    }
    for (const e of events) await this.onEvent?.(e);
    return { events };
  }
  reset() { this.breaker = null; }                          // owner action only
}
export { parseCatalog };
