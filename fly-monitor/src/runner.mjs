// One monitoring session: poll the catalog, send signals, beat to the orchestrator, stop at the deadline or at any denial.
// Pure logic (no browser, no network) so it can be tested offline; monitor.mjs wires in Playwright and HTTP.
//
// Signals to Drop Watch /signal (v1):
//   discovered   a product id seen on a page for the first time (any state). Drop Watch keeps the permanent history and
//                decides new-product / newly-available / restock; it dedupes per product.
//   available    a product became buyable (Add To Cart / Select Size|Weight). Goes through the release merger.
//   unavailable  a product that was buyable is not any more (sold out or gone). Record-only; closes the release.
// Each signal carries products[] with id, name, url, price, category and current state.
import { InventoryWatch } from './lib/inventory-watch.mjs';
import { parseTilesAuto } from './lib/parse.mjs';

export const ACC = '/store/accessories/';
// /store/ is the store landing page ("New Releases"); it is where an unexpected product is most likely to show first.
export const OTHERS = ['/store/', '/store/gallery-putters/', '/store/apparel/'];
export const PAGES = [ACC, ...OTHERS];

// fetchPage(path) -> {status, html, ms}; orch.beat(body) -> {stop?:bool}; signal(body) -> any; sleep(ms); now()
export async function runSession({ fetchPage, orch, signal, sleep, now = () => Date.now(), session, log = () => {} }) {
  const { sessionId, endAt, baseline = {}, pollMs = 20000, otherMs = 60000, beatMs = 60000, sweep = false } = session;
  const stats = { checks: 0, errors: [], loadMs: [], signals: 0, lastCheckAt: null, discovered: 0 };
  const snapshot = {}, details = {};
  let blocked = null, stopReason = null;
  const watchers = {};
  for (const p of PAGES) {
    const w = new InventoryWatch({
      pages: [p], now,
      fetchPage: async path => {
        const r = await fetchPage(path);
        stats.loadMs.push(r.ms ?? 0); stats.checks++; stats.lastCheckAt = now();
        // A bare 502/503/504 with no denial or challenge page is the shop being overloaded (expected at drop time),
        // not an access control: report it as a transient error and keep going. 401/403/406/429 and any denial or
        // challenge page still open the breaker inside InventoryWatch.
        if ([502, 503, 504].includes(r.status) && !/Access Denied|captcha|challenge|Pardon Our Interruption/i.test((r.html || '').slice(0, 20000)))
          return { status: 0, html: '', error: `overloaded ${r.status}` };
        if (r.status === 200) {
          const tiles = parseTilesAuto(r.html);
          if (tiles.length) snapshot[path] = Object.fromEntries(tiles.map(x => [x.id, x.state]));
          for (const x of tiles) details[x.id] = { id: String(x.id), name: x.name ?? null, url: x.slug ? `https://www.scottycameron.com/store/${x.slug}` : null,
            price: x.price ?? null, category: path.split('/')[2] || 'store', state: x.state };
        }
        return r;
      },
    });
    if (baseline[p]) w.snap[p] = baseline[p];       // start from the stored catalog, so a drop already live at start is not missed
    watchers[p] = { w, first: true };
  }

  const product = (id, state) => ({ ...(details[id] ?? { id: String(id) }), state: state ?? details[id]?.state ?? 'unknown' });
  const send = async (p, level, ids, first, states = {}) => {
    stats.signals++; if (level === 'discovered') stats.discovered += ids.length;
    await signal({ v: 1, source: 'direct', level, productIds: ids.map(String), products: ids.map(id => product(id, states[id])),
      path: p, observedAt: now(), atStart: first && !!baseline[p], sweep, monitor: { session: sessionId } });
  };

  const tick = async p => {
    const prevIds = new Set(Object.keys(watchers[p].w.snap[p] ?? {}));
    const r = await watchers[p].w.tick();
    const first = watchers[p].first; watchers[p].first = false;
    for (const e of r.events ?? []) {
      if (e.type === 'health' && e.level === 'stopped') { blocked = { at: e.at, path: e.path, reason: e.block.join(', ') }; continue; }
      if (e.type === 'health') { stats.errors.push({ at: e.at, msg: e.note || `status ${e.status}`, path: e.path }); continue; }
      if (e.type !== 'inventory') continue;
      if (e.level === 'listed') { await send(p, 'discovered', e.productIds, first, e.states); continue; }
      if (e.level === 'available') {
        const fresh = e.productIds.filter(id => !prevIds.has(String(id)));
        if (fresh.length) await send(p, 'discovered', fresh, first);
        await send(p, 'available', e.productIds, first);
        continue;
      }
      await send(p, e.level, e.productIds, first, e.states);
    }
  };

  const beat = async state => {
    const ms = [...stats.loadMs].sort((a, b) => a - b);
    return orch.beat({ session: sessionId, state, sweep, lastCheckAt: stats.lastCheckAt, checks: stats.checks, discovered: stats.discovered,
      errors: stats.errors.slice(-10), loadMsP50: ms[Math.floor(ms.length / 2)] ?? null, snapshot, breaker: blocked }).catch(e => ({ error: String(e) }));
  };

  if (sweep) {
    // Outside the windows: read every page once, report, and end. Pages 5 s apart.
    for (const p of PAGES) { await tick(p); if (blocked) break; await sleep(5000); }
    stopReason = blocked ? 'blocked' : 'sweep done';
  } else {
    let lastOther = -Infinity, otherIdx = 0, lastBeat = -Infinity;
    while (true) {
      const t = now();
      if (t >= endAt) { stopReason = 'window end'; break; }
      await tick(ACC);
      if (!blocked && t - lastOther >= otherMs) { await tick(OTHERS[otherIdx++ % OTHERS.length]); lastOther = t; }
      if (blocked) { stopReason = 'blocked'; break; }
      if (now() - lastBeat >= beatMs) {
        lastBeat = now();
        const reply = await beat('running');
        if (reply?.stop) { stopReason = 'orchestrator stop'; break; }
      }
      await sleep(Math.max(0, pollMs - (now() - t)));
    }
  }
  await beat(blocked ? 'blocked' : 'stopping');
  log('END', { stopReason, blocked, checks: stats.checks, signals: stats.signals, discovered: stats.discovered, errors: stats.errors.length });
  return { stopReason, blocked, stats, snapshot };
}
