// RatLab SC inventory probe: measures whether public Scotty Cameron catalog pages can be read from a cloud machine.
// Read-only. Never touches cart, checkout, account, /ajax/ or drawings. Stops a method at the first sign of a block.
// Usage: node probe.mjs <outdir> [--cadence-min N] [--interval-s S] [--no-browser]
import { writeFileSync, mkdirSync } from 'node:fs';

const BASE = 'https://www.scottycameron.com';
const PAGES = ['/store/accessories/', '/store/gallery-putters/', '/store/apparel/'];
const UA = 'RatLabInventoryMonitor/0.1 (+https://gallery.ratlabgolf.com; authorized read-only catalog check)';
const args = process.argv.slice(2), out = args[0] || 'out';
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? Number(args[i + 1]) : d; };
const CADENCE_MIN = opt('--cadence-min', 5), INTERVAL_S = opt('--interval-s', 30), BROWSER = !args.includes('--no-browser');
mkdirSync(out, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

import { parseCatalog, blockSignal, vendorHints } from './parse.mjs';

const KEEP = ['server', 'cache-control', 'age', 'etag', 'last-modified', 'x-cache', 'via', 'cf-ray', 'cf-cache-status', 'x-azure-ref', 'x-powered-by', 'x-aspnet-version', 'content-type', 'retry-after', 'vary'];
const pick = hs => Object.fromEntries(Object.entries(hs).filter(([k]) => KEEP.includes(k.toLowerCase())));

// ---------- method 1: plain HTTP ----------
async function httpGet(path, extra = {}) {
  const t0 = performance.now();
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(BASE + path, { headers: { 'User-Agent': UA, Accept: 'text/html', 'Accept-Language': 'en-US', ...extra }, redirect: 'manual', signal: ctl.signal });
    const html = await r.text();
    const headers = Object.fromEntries(r.headers);
    const cookieNames = (r.headers.getSetCookie?.() || []).map(c => c.split('=')[0]);
    return { path, status: r.status, ms: Math.round(performance.now() - t0), bytes: html.length, headers: pick(headers), location: headers.location || null,
      cookieNames, vendor: vendorHints(headers, cookieNames), block: blockSignal(r.status, html, headers), catalog: parseCatalog(html), html };
  } catch (e) { return { path, error: String(e), ms: Math.round(performance.now() - t0), block: ['network error'] }; }
  finally { clearTimeout(timer); }
}

// ---------- method 2: headless Chromium (Playwright) ----------
async function browserRun() {
  let chromium; try { ({ chromium } = await import('playwright')); } catch { return { skipped: 'playwright not installed' }; }
  const browser = await chromium.launch();
  const ctx = await browser.newContext();       // stock Playwright: no stealth, no UA spoofing
  const page = await ctx.newPage();
  const requests = [];
  page.on('request', q => requests.push({ type: q.resourceType(), host: new URL(q.url()).host, path: new URL(q.url()).pathname.slice(0, 120), method: q.method() }));
  // never let the page itself reach cart/checkout/ajax endpoints
  await page.route(/\/(ajax|store\/cart|store\/checkout|scottyproduct\/addtocart)/i, r => r.abort());
  const results = [];
  for (const path of PAGES) {
    const t0 = performance.now();
    try {
      const resp = await page.goto(BASE + path, { waitUntil: 'networkidle', timeout: 45000 });
      const html = await page.content();
      const headers = resp ? await resp.allHeaders() : {};
      const cookieNames = (await ctx.cookies()).map(c => c.name);
      const block = blockSignal(resp?.status() ?? 0, html, headers);
      const domTiles = await page.$$eval('a[href*="addtocartplp"]', as => as.map(a => (a.href.match(/productId=(\d+)/) || [])[1]));
      results.push({ path, status: resp?.status(), ms: Math.round(performance.now() - t0), vendor: vendorHints(headers, cookieNames), cookieNames,
        headers: pick(headers), block, catalog: parseCatalog(html), domProductIds: [...new Set(domTiles)].sort(), html });
      if (block.length) break;
      await sleep(5000);
    } catch (e) { results.push({ path, error: String(e), ms: Math.round(performance.now() - t0) }); break; }
  }
  const ua = await page.evaluate(() => navigator.userAgent);
  await browser.close();
  const byHost = {}; for (const r of requests) byHost[r.host] = (byHost[r.host] || 0) + 1;
  const firstParty = requests.filter(r => /scottycameron\.com$/.test(r.host) && ['xhr', 'fetch', 'document'].includes(r.type));
  return { userAgent: ua, results, requestCount: requests.length, requestsByHost: byHost, firstPartyDataRequests: firstParty };
}

// ---------- run ----------
const report = { startedAt: new Date().toISOString(), runner: { node: process.version, platform: process.platform, env: process.env.RUNNER_NAME ? 'github-actions ' + (process.env.RUNNER_OS || '') : 'other' },
  settings: { pages: PAGES, userAgent: UA, cadenceMinutes: CADENCE_MIN, intervalSeconds: INTERVAL_S }, http: {}, browser: null, cadence: [] };
try { const ip = await (await fetch('https://api.ipify.org?format=json')).json(); report.runner.egressIp = ip.ip; } catch {}

const strip = r => { const { html, ...rest } = r; return rest; };
// 1) one pass of each page over HTTP
let httpBlocked = false;
for (const p of PAGES) {
  const r = await httpGet(p);
  if (r.html) writeFileSync(`${out}/http${p.replace(/\//g, '_')}html`, r.html);
  report.http[p] = strip(r);
  console.log('HTTP', p, r.status ?? r.error, r.ms + 'ms', 'products', r.catalog?.productIds.length, 'block', r.block);
  if (r.block?.length) { httpBlocked = true; break; }
  await sleep(3000);
}
// 2) conditional request support (lighter polling)
const first = report.http[PAGES[0]];
if (!httpBlocked && (first?.headers?.etag || first?.headers?.['last-modified'])) {
  const r = await httpGet(PAGES[0], first.headers.etag ? { 'If-None-Match': first.headers.etag } : { 'If-Modified-Since': first.headers['last-modified'] });
  report.conditional = { status: r.status, bytes: r.bytes };
}
// 3) browser pass
if (BROWSER) {
  report.browser = await browserRun();
  for (const r of report.browser.results || []) { if (r.html) writeFileSync(`${out}/browser${r.path.replace(/\//g, '_')}html`, r.html); delete r.html; }
  console.log('BROWSER', JSON.stringify((report.browser.results || []).map(r => [r.path, r.status, r.ms, r.catalog?.productIds.length, r.block])));
}
// 4) cadence: one page every INTERVAL_S seconds (rotating) for CADENCE_MIN minutes; stop on first block
if (!httpBlocked && CADENCE_MIN > 0) {
  const end = Date.now() + CADENCE_MIN * 60000; let i = 0, prev = null;
  while (Date.now() < end) {
    const p = PAGES[i++ % PAGES.length];
    const r = await httpGet(p);
    const ids = r.catalog?.productIds.join(',');
    report.cadence.push({ at: new Date().toISOString(), path: p, status: r.status ?? null, ms: r.ms, products: r.catalog?.productIds.length ?? null,
      age: r.headers?.age ?? null, cache: r.headers?.['x-cache'] || r.headers?.['cf-cache-status'] || null, block: r.block, changed: prev && prev[p] != null ? prev[p] !== ids : null });
    prev = { ...(prev || {}), [p]: ids };
    console.log('CADENCE', p, r.status ?? r.error, r.ms + 'ms', r.block);
    if (r.block?.length) break;
    await sleep(INTERVAL_S * 1000);
  }
}
report.finishedAt = new Date().toISOString();
const okCad = report.cadence.filter(c => c.status === 200 && !c.block.length);
report.summary = {
  httpReadable: Object.values(report.http).every(r => r.status === 200 && !r.block.length && r.catalog.productIds.length > 0),
  httpProducts: Object.fromEntries(Object.entries(report.http).map(([p, r]) => [p, r.catalog?.productIds.length ?? null])),
  browserReadable: (report.browser?.results || []).length > 0 && report.browser.results.every(r => r.status === 200 && !r.block?.length),
  browserProducts: Object.fromEntries((report.browser?.results || []).map(r => [r.path, r.domProductIds?.length ?? null])),
  httpVsBrowserSameIds: (report.browser?.results || []).every(r => !report.http[r.path] || JSON.stringify(report.http[r.path].catalog?.productIds) === JSON.stringify(r.catalog?.productIds)),
  cadence: { requests: report.cadence.length, ok: okCad.length, blocked: report.cadence.some(c => c.block.length),
    medianMs: okCad.length ? okCad.map(c => c.ms).sort((a, b) => a - b)[Math.floor(okCad.length / 2)] : null,
    maxMs: okCad.length ? Math.max(...okCad.map(c => c.ms)) : null },
  vendor: [...new Set([...Object.values(report.http), ...(report.browser?.results || [])].flatMap(r => r.vendor || []))],
};
writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 2));
console.log('SUMMARY', JSON.stringify(report.summary, null, 2));
