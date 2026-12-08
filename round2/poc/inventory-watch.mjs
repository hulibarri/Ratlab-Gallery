// Direct inventory signal (proof of concept). Transport-agnostic: give it a fetchPage(path) that returns
// { status, html }. It never changes identity, address or client to get past a denial: any block opens the
// breaker, emits one health event and stops all polling until the owner resets it.
import { parseCatalog, blockSignal, diffCatalog } from '../../probe/parse.mjs';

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
      if (block.length) {                       // stop at access denial: no retry, no workaround
        this.breaker = { at: t, path, block };
        events.push({ type: 'health', level: 'stopped', path, block, at: t });
        break;
      }
      if (r.status !== 200) { events.push({ type: 'health', level: 'warn', path, status: r.status, at: t }); continue; }
      const cat = parseCatalog(r.html);
      const prev = this.snap[path];
      if (!cat.productIds.length) { events.push({ type: 'health', level: 'warn', path, note: 'page parsed to 0 products; layout change?', at: t }); continue; }
      this.snap[path] = cat;
      if (!prev) continue;                         // first read is the baseline: never an alert
      const d = diffCatalog(prev, cat);
      if (!d) continue;
      // Sanity: if most of the page turned over at once it's a layout/ID change, not a drop.
      if (d.removed.length > 0.5 * prev.productIds.length && d.added.length > 0.5 * cat.productIds.length) {
        events.push({ type: 'health', level: 'warn', path, note: 'page turned over; held for review', diff: d, at: t }); continue;
      }
      if (d.added.length) events.push({ type: 'inventory', source: 'direct', path, added: d.added, removed: d.removed, at: t });
    }
    for (const e of events) await this.onEvent?.(e);
    return { events };
  }
  reset() { this.breaker = null; }               // owner action only
}
