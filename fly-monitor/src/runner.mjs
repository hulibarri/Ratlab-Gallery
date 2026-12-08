// One monitoring session: poll the catalog, send signals, beat to the orchestrator, stop at the deadline or at any denial.
// Pure logic (no browser, no network) so it can be tested offline; monitor.mjs wires in Playwright and HTTP.
import { InventoryWatch } from './lib/inventory-watch.mjs';
import { parseTilesAuto } from './lib/parse.mjs';

export const ACC = '/store/accessories/';
export const OTHERS = ['/store/gallery-putters/', '/store/apparel/'];

// fetchPage(path) -> {status, html, ms}; orch.beat(body) -> {stop?:bool}; signal(body) -> any; sleep(ms); now()
export async function runSession({ fetchPage, orch, signal, sleep, now = () => Date.now(), session, log = () => {} }) {
  const { sessionId, endAt, baseline = {}, pollMs = 20000, otherMs = 60000, beatMs = 60000 } = session;
  const stats = { checks: 0, errors: [], loadMs: [], signals: 0, lastCheckAt: null };
  const snapshot = {}, details = {};
  let blocked = null, stopReason = null;
  const watchers = {};
  for (const p of [ACC, ...OTHERS]) {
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
          snapshot[path] = Object.fromEntries(tiles.map(x => [x.id, x.state]));
          for (const x of tiles) details[x.id] = { id: String(x.id), name: x.name ?? null, url: x.slug ? `https://www.scottycameron.com/store/${x.slug}` : null, price: x.price ?? null, category: path.split('/')[2] };
        }
        return r;
      },
    });
    if (baseline[p]) w.snap[p] = baseline[p];       // start from the stored catalog, so a drop already live at start is not missed
    watchers[p] = { w, first: true };
  }

  const handle = async (p, events) => {
    const first = watchers[p].first; watchers[p].first = false;
    for (const e of events) {
      if (e.type === 'health' && e.level === 'stopped') { blocked = { at: e.at, path: e.path, reason: e.block.join(', ') }; continue; }
      if (e.type === 'health') { stats.errors.push({ at: e.at, msg: e.note || `status ${e.status}`, path: e.path }); continue; }
      if (e.type === 'inventory') {
        stats.signals++;
        await signal({ v: 1, source: 'direct', level: e.level, productIds: e.productIds.map(String), products: e.productIds.map(id => details[id] ?? { id: String(id) }), path: e.path,
          observedAt: e.at, atStart: first && !!baseline[p], monitor: { session: sessionId } });
      }
    }
  };

  const tick = async p => {
    const r = await watchers[p].w.tick();
    if (r.events) await handle(p, r.events);
    else if (!r.skipped) watchers[p].first = false;
  };

  let lastOther = -Infinity, otherIdx = 0, lastBeat = -Infinity;
  while (true) {
    const t = now();
    if (t >= endAt) { stopReason = 'window end'; break; }
    await tick(ACC);
    if (!blocked && t - lastOther >= otherMs) { await tick(OTHERS[otherIdx++ % OTHERS.length]); lastOther = t; }
    if (blocked) { stopReason = 'blocked'; break; }
    if (now() - lastBeat >= beatMs) {
      lastBeat = now();
      const ms = [...stats.loadMs].sort((a, b) => a - b);
      const reply = await orch.beat({ session: sessionId, state: 'running', lastCheckAt: stats.lastCheckAt, checks: stats.checks,
        errors: stats.errors.slice(-10), loadMsP50: ms[Math.floor(ms.length / 2)] ?? null, snapshot }).catch(e => ({ error: String(e) }));
      if (reply?.stop) { stopReason = 'orchestrator stop'; break; }
    }
    await sleep(Math.max(0, pollMs - (now() - t)));
  }
  await orch.beat({ session: sessionId, state: blocked ? 'blocked' : 'stopping', breaker: blocked, checks: stats.checks,
    errors: stats.errors.slice(-10), snapshot }).catch(() => {});
  log('END', { stopReason, blocked, checks: stats.checks, signals: stats.signals, errors: stats.errors.length });
  return { stopReason, blocked, stats, snapshot };
}
