// Direct inventory signal (proof of concept, v2 after GPT review).
// - "available" means a product shows an enabled Add To Cart or Select Size/Weight control on the catalog page (parseTilesV2 on live markup). A new product
//   that is only listed (coming soon, drawing entry, disabled, unknown) raises a 'listed' event, never a LIVE.
// - A product moving from listed to available raises 'available'. That is the drop signal.
// - A product that stops being available (sold out, disabled, removed) raises 'unavailable', which closes it in the
//   merger so a later restock is a new release. Never an alert by itself.
// - Any block opens the breaker: one health event, no further requests until the owner resets it. No identity,
//   address or client changes to get past a denial.
import { parseCatalog, parseTilesAuto as parseTiles, blockSignal } from '../../probe/parse.mjs';

export class InventoryWatch {
  constructor({ pages, fetchPage, now = () => Date.now(), onEvent }) {
    Object.assign(this, { pages, fetchPage, now, onEvent });
    this.snap = {}; this.breaker = null;
  }
  async tick() {
    if (this.breaker) return { skipped: 'breaker open' };
    const events = [];
    for (const path of this.pages) {
      const t = this.now();
      let r;
      try { r = await this.fetchPage(path); } catch (e) { r = { status: 0, html: '', error: String(e) }; }
      const block = blockSignal(r.status, r.html);
      if (block.length) { this.breaker = { at: t, path, block }; events.push({ type: 'health', level: 'stopped', path, block, at: t }); break; }
      if (r.status !== 200) { events.push({ type: 'health', level: 'warn', path, status: r.status, at: t }); continue; }
      const tiles = parseTiles(r.html);
      if (!tiles.length) { events.push({ type: 'health', level: 'warn', path, note: 'page parsed to 0 products; layout change?', at: t }); continue; }
      const now = Object.fromEntries(tiles.map(x => [x.id, x.state]));
      const prev = this.snap[path];
      this.snap[path] = now;
      if (!prev) continue;                                   // first read is the baseline
      const prevIds = Object.keys(prev), ids = Object.keys(now);
      const added = ids.filter(id => !(id in prev)), removed = prevIds.filter(id => !(id in now));
      if (removed.length > 0.5 * prevIds.length && added.length > 0.5 * ids.length) {
        events.push({ type: 'health', level: 'warn', path, note: 'page turned over; held for review', at: t }); continue;
      }
      const becameAvailable = ids.filter(id => now[id] === 'available' && prev[id] !== 'available');
      const newlyListed = added.filter(id => now[id] !== 'available');
      const becameUnavailable = prevIds.filter(id => prev[id] === 'available' && now[id] !== 'available');
      if (becameAvailable.length) events.push({ type: 'inventory', level: 'available', source: 'direct', path, productIds: becameAvailable, at: t });
      if (newlyListed.length) events.push({ type: 'inventory', level: 'listed', source: 'direct', path, productIds: newlyListed,
        states: Object.fromEntries(newlyListed.map(id => [id, now[id]])), at: t });
      if (becameUnavailable.length) events.push({ type: 'inventory', level: 'unavailable', source: 'direct', path, productIds: becameUnavailable,
        states: Object.fromEntries(becameUnavailable.map(id => [id, now[id] || 'removed'])), at: t });
    }
    for (const e of events) await this.onEvent?.(e);
    return { events };
  }
  reset() { this.breaker = null; }                          // owner action only
}
export { parseCatalog };
