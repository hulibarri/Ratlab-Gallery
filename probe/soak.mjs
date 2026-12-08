// Owner-approved (Dec 8, 2026): calibration + bounded 30-minute soak with an UNMODIFIED headed Chromium on a hosted runner.
// Default User-Agent, navigator.webdriver untouched, no stealth, no proxy. Cart/checkout/account/ajax blocked.
// Stops everything at the first denial or challenge. Accessories every 20 s (priority), other two pages every 60 s.
import { chromium } from 'playwright';
import { execSync } from 'node:child_process';
import os from 'node:os';
const BASE = 'https://www.scottycameron.com';
const ACC = '/store/accessories/', OTHERS = ['/store/gallery-putters/', '/store/apparel/'];
const SOAK_MS = 30 * 60e3, TICK_MS = 20e3;
const log = (tag, o) => console.log(tag + ' ' + JSON.stringify(o));
const DENY = /Access Denied|Pardon Our Interruption|captcha|sec-if-cpt|Just a moment|challenge-platform/i;

const browser = await chromium.launch({ headless: false });
const ctx = await browser.newContext(); const page = await ctx.newPage();
await page.route(/\/(ajax|store\/cart|store\/checkout|scottyproduct\/addtocart|store\/user)/i, r => r.abort());
log('ENV', { cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, memGB: Math.round(os.totalmem() / 1e9), ua: await page.evaluate(() => navigator.userAgent), webdriver: await page.evaluate(() => navigator.webdriver) });

// Read tiles from the live DOM: each product link's closest tile container, its controls and their text.
const readTiles = () => page.evaluate(() => {
  const heads = [...document.querySelectorAll('a[href*="/store/"]')].filter(a => {
    const p = new URL(a.href, location.href).pathname.split('/').filter(Boolean);
    return p.length === 2 && p[0] === 'store' && !['accessories', 'apparel', 'gallery-putters', 'cart', 'checkout', 'user', 'scottyproduct', 'content'].includes(p[1]);
  });
  const seen = new Map();
  for (const a of heads) {
    let el = a; for (let i = 0; i < 6 && el.parentElement; i++) { el = el.parentElement; if (/\$\s?\d/.test(el.innerText || '') && el.querySelectorAll('a,button').length >= 2) break; }
    const slug = new URL(a.href, location.href).pathname.split('/')[2];
    if (seen.has(slug)) continue;
    const controls = [...el.querySelectorAll('a,button,input[type=submit]')].filter(c => c !== a && !c.contains(a))
      .map(c => ({ tag: c.tagName.toLowerCase(), text: (c.innerText || c.value || '').trim().slice(0, 30), path: c.href ? new URL(c.href, location.href).pathname + (new URL(c.href, location.href).search.match(/productId=\d+/) || [''])[0] : null,
        cls: (c.className || '').toString().slice(0, 60), disabled: !!(c.disabled || c.getAttribute('aria-disabled') === 'true') }))
      .filter(c => c.text || c.path);
    seen.set(slug, { slug, name: (a.title || a.innerText || '').trim().slice(0, 60), price: ((el.innerText || '').match(/\$\s?[\d,]+\.\d\d/) || [null])[0], controls });
  }
  return { showing: (document.body.innerText.match(/Showing\s+(\d+)\s+results?/i) || [])[1] || null, tiles: [...seen.values()] };
});

async function load(path, phase) {
  const t = Date.now();
  try {
    const resp = await page.goto(BASE + path, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
    const html = await page.content(); const st = resp ? resp.status() : 0;
    const denied = DENY.test(html.slice(0, 30000)) || [401, 403, 406, 429, 503].includes(st);
    const r = { phase, path, at: new Date().toISOString(), status: st, ms: Date.now() - t, denied };
    if (!denied) {
      const d = await readTiles();
      r.showing = d.showing; r.tiles = d.tiles.length;
      r.addToCart = d.tiles.filter(x => x.controls.some(c => /add\s+to\s+cart/i.test(c.text))).length;
      r.productIdLinks = d.tiles.filter(x => x.controls.some(c => /productId=/.test(c.path || ''))).length;
      r.slugs = d.tiles.map(x => x.slug).join('|').length;  // size only; full list in calibration
      r._tiles = d.tiles;
    }
    return r;
  } catch (e) { return { phase, path, at: new Date().toISOString(), error: String(e).slice(0, 200), ms: Date.now() - t, denied: false }; }
}
const resources = () => { try { const out = execSync("ps -eo rss,pcpu,comm | grep -Ei 'chrom|node' | awk '{r+=$1; c+=$2} END {print r, c}'").toString().trim().split(' '); return { rssMB: Math.round(+out[0] / 1024), cpuPct: +out[1], load1: os.loadavg()[0].toFixed(2) }; } catch { return {}; } };

// ---------- calibration ----------
let stopped = null;
for (const p of [ACC, ...OTHERS]) {
  const r = await load(p, 'calibration');
  const tiles = r._tiles; delete r._tiles;
  log('CAL', r);
  if (r.denied) { stopped = r; break; }
  for (const x of tiles || []) log('TILE', { page: p, ...x });
  const sample = await page.evaluate(() => { const a = document.querySelector('a[href*="productId="]') || document.querySelector('a[href*="/store/"][title]'); let el = a; for (let i = 0; i < 4 && el?.parentElement; i++) el = el.parentElement; return el ? el.outerHTML.replace(/\s+/g, ' ').slice(0, 1500) : null; });
  log('SAMPLE', { page: p, html: sample });
  await page.waitForTimeout(5000);
}

// ---------- soak ----------
const start = Date.now(); let i = 0; const prev = {};
const stats = { loads: 0, ok: 0, errors: 0, parseMismatch: 0, changes: 0, ms: [] };
while (!stopped && Date.now() - start < SOAK_MS) {
  const tickAt = Date.now();
  const paths = [ACC, ...(i % 3 === 0 ? [OTHERS[(i / 3) % 2]] : [])];
  for (const p of paths) {
    const r = await load(p, 'soak'); stats.loads++;
    const tiles = r._tiles; delete r._tiles;
    if (r.denied) { stopped = r; log('STOP', r); break; }
    if (r.error) { stats.errors++; log('SOAK', r); continue; }
    stats.ok++; stats.ms.push(r.ms);
    if (r.showing && +r.showing !== r.tiles) { stats.parseMismatch++; r.mismatch = true; }
    const key = (tiles || []).map(x => x.slug + ':' + x.controls.map(c => c.text).join('/')).sort().join(',');
    if (prev[p] && prev[p] !== key) { stats.changes++; r.changed = true; }
    prev[p] = key;
    log('SOAK', { ...r, res: resources() });
  }
  i++;
  const wait = TICK_MS - (Date.now() - tickAt); if (wait > 0) await page.waitForTimeout(wait);
}
const ms = stats.ms.sort((a, b) => a - b);
log('SUMMARY', { stoppedAt: stopped, minutes: ((Date.now() - start) / 60e3).toFixed(1), loads: stats.loads, ok: stats.ok, errors: stats.errors,
  parseMismatch: stats.parseMismatch, catalogChanges: stats.changes, p50ms: ms[Math.floor(ms.length / 2)], p95ms: ms[Math.floor(ms.length * 0.95)], maxms: ms.at(-1), res: resources() });
await browser.close();
