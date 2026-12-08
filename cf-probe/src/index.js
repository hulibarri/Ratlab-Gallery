// ONE-TIME TEST WORKER (not deployed). Answers one question: does Scotty Cameron's edge let Cloudflare's network
// read the public catalog? Five read-only requests, 3 s apart, identified User-Agent, stops at the first block.
// Runs only when called with the PROBE_KEY secret (set with `wrangler secret put PROBE_KEY`). Delete after the test.
import { parseCatalog, blockSignal } from '../../probe/parse.mjs';

const UA = 'RatLabInventoryMonitor/0.1 (+https://gallery.ratlabgolf.com; authorized read-only catalog check)';
const PATHS = ['/robots.txt', '/store/accessories/', '/store/gallery-putters/', '/store/apparel/', '/store/scotty-crew-party-blanket-blue'];

export default {
  async fetch(req, env) {
    if (!env.PROBE_KEY || req.headers.get('x-probe-key') !== env.PROBE_KEY) return new Response('not found', { status: 404 });
    const out = { at: new Date().toISOString(), colo: req.cf?.colo, results: [] };
    for (const p of PATHS) {
      const t0 = Date.now();
      try {
        const r = await fetch('https://www.scottycameron.com' + p, { headers: { 'User-Agent': UA, Accept: 'text/html,*/*' }, redirect: 'manual', signal: AbortSignal.timeout(15000) });
        const html = await r.text();
        const block = p === '/robots.txt' ? [] : blockSignal(r.status, html, Object.fromEntries(r.headers));
        out.results.push({ path: p, status: r.status, ms: Date.now() - t0, server: r.headers.get('server'), block,
          products: p.startsWith('/store/') && !block.length ? parseCatalog(html).productIds.length : null,
          deniedRef: (html.match(/Reference\s*(?:&#32;)?(?:#|&#35;)\s*([0-9a-f.&#;]+)/i) || [])[1] || null });
        if (block.length) break;
      } catch (e) { out.results.push({ path: p, error: String(e), ms: Date.now() - t0 }); break; }
      await new Promise(r => setTimeout(r, 3000));
    }
    return Response.json(out);
  },
};
