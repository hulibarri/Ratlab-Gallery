// RatLab Vault checker — headless Chromium pass over the Scotty Cameron Studio Store.
// Runs on GitHub Actions once a minute (see loop.sh). Results are AES-GCM encrypted with the
// Vault password and committed to data/vault.enc.json, so the public repo only
// ever holds ciphertext. The Vault page decrypts it in the browser.

import { chromium } from 'playwright';
import { webcrypto as crypto } from 'node:crypto';
import fs from 'node:fs/promises';

const BASE = (process.env.VAULT_BASE || 'https://www.scottycameron.com').replace(/\/$/, '');
const PAGES = [
  { name: 'New Releases', path: '/store/' },
  { name: 'Gallery Putters', path: '/store/gallery-putters/' },
  { name: 'Accessories', path: '/store/accessories/' },
  { name: 'Apparel', path: '/store/apparel/' },
];
const OUT = new URL(process.env.VAULT_OUT || '../data/vault.enc.json', import.meta.url);
const PW = process.env.VAULT_PASSWORD;
const TOPIC = (process.env.NTFY_TOPIC || '').trim();
const NON_PRODUCT = ['gallery-putters', 'accessories', 'apparel', 'cart', 'studio-store', 'user',
  'scottyproduct', 'content', 'checkout', 'search', 'wishlist', 'account', 'login', 'signup'];
const ITER = 250000;
const HEARTBEAT_MIN = 60;   // rewrite the file at least this often so "last checked" stays fresh
const GONE_AFTER = 2;       // clean checks an item must be missing before it counts as gone
const FEED_MAX = 400;
const FAIL_ALERT_AFTER = 20; // ~20 min of failed checks → one heads-up alert
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

if (!PW) { console.error('VAULT_PASSWORD is not set'); process.exit(1); }

/* ---------- crypto (mirrors the decrypt in index.html) ---------- */
const te = new TextEncoder(), td = new TextDecoder();
const b64 = u8 => Buffer.from(u8).toString('base64');
const unb64 = s => new Uint8Array(Buffer.from(s, 'base64'));
async function deriveKey(pw, salt, iter) {
  const base = await crypto.subtle.importKey('raw', te.encode(pw), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function seal(obj) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(PW, salt, ITER);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, te.encode(JSON.stringify(obj)));
  return { v: 1, kdf: 'PBKDF2-SHA256', iter: ITER, salt: b64(salt), iv: b64(iv), ct: b64(new Uint8Array(ct)) };
}
async function open(box) {
  const key = await deriveKey(PW, unb64(box.salt), box.iter);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, key, unb64(box.ct));
  return JSON.parse(td.decode(pt));
}

/* ---------- state ---------- */
async function loadState() {
  try {
    const box = JSON.parse(await fs.readFile(OUT, 'utf8'));
    return await open(box);
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('Starting fresh: could not read old state (' + e.message + ')');
    return null;
  }
}

/* ---------- scraping ---------- */
function extract(nonProduct) {
  const skip = new Set(nonProduct);
  const slugOf = el => {
    const h = el.getAttribute && el.getAttribute('href');
    if (!h) return null;
    let u; try { u = new URL(h, location.href); } catch { return null; }
    if (u.origin !== location.origin) return null;
    const m = u.pathname.match(/^\/store\/([a-z0-9][a-z0-9-]*)\/?$/i);
    if (!m) return null;
    const s = m[1].toLowerCase();
    return skip.has(s) ? null : s;
  };
  const KEYS = /(sold\s*out|out\s*of\s*stock|unavailable|enter\s*to\s*buy|enter\s*drawing|drawing\s*(?:open|application)|enter\s*now|coming\s*soon|notify\s*me|pre-?order|add\s*to\s*cart|buy\s*now|select\s+[a-z]+)/i;
  const out = new Map();
  for (const a of document.querySelectorAll('a[href]')) {
    const slug = slugOf(a);
    if (!slug) continue;
    if (a.closest('nav, header, footer, [class*="megamenu"], [class*="mega-menu"], [class*="navigation"]')) continue;
    // Grow from the link up to the largest box that only points at this one product.
    let card = a;
    while (card.parentElement && card.parentElement !== document.body) {
      if (/^(LI|ARTICLE)$/.test(card.tagName)) break;
      const p = card.parentElement;
      if (/^(UL|OL|MAIN|SECTION|FORM|TABLE|TBODY)$/.test(p.tagName) || p.querySelector('h1')) break;
      const other = [...p.querySelectorAll('a[href]')].some(x => { const s = slugOf(x); return s && s !== slug; });
      if (other) break;
      card = p;
    }
    const text = (card.innerText || '').replace(/ /g, ' ');
    const head = card.querySelector('h2,h3,h4,h5,h6,[class*="name"],[class*="title"]');
    const img = card.querySelector('img');
    let name = (head && head.innerText.trim()) || (img && img.alt && img.alt.trim()) || a.innerText.trim() || '';
    name = name.split('\n')[0].trim();
    const price = (text.match(/\$\s?[\d,]+(?:\.\d{2})?/) || [''])[0].replace(/\s/g, '');
    const statusMatch = text.match(KEYS);
    const status = statusMatch ? statusMatch[1].replace(/\s+/g, ' ').trim() : '';
    let image = '';
    if (img) {
      const src = img.currentSrc || img.getAttribute('data-src') || img.getAttribute('data-lazy') || img.getAttribute('src') || '';
      try { image = src && !src.startsWith('data:') ? new URL(src, location.href).href : ''; } catch {}
    }
    const pid = ([...card.querySelectorAll('a[href*="productId="]')].map(x => (x.href.match(/productId=(\d+)/) || [])[1]).find(Boolean)) || '';
    const prev = out.get(slug);
    const item = { slug, name, price, status, image, productId: pid };
    if (!prev) out.set(slug, item);
    else for (const k of Object.keys(item)) if (!prev[k] || (k === 'name' && item[k].length > prev[k].length)) prev[k] = item[k];
  }
  const showing = (document.body.innerText.match(/Showing\s+(\d+)\s+results?/i) || [])[1];
  return { items: [...out.values()].filter(i => i.name), showing: showing ? +showing : null };
}

async function scrapePage(ctx, pg) {
  const page = await ctx.newPage();
  const url = BASE + pg.path;
  const res = { name: pg.name, path: pg.path, ok: false, http: 0, count: 0, showing: null, error: '', items: [] };
  try {
    const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    res.http = resp ? resp.status() : 0;
    try { await page.waitForLoadState('networkidle', { timeout: 15000 }); } catch {}
    for (let i = 0; i < 10; i++) {
      const h = await page.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); return document.body.scrollHeight; });
      await page.waitForTimeout(700);
      if (await page.evaluate(() => document.body.scrollHeight) === h) break;
    }
    const title = (await page.title()) || '';
    if (/access denied|just a moment|attention required|forbidden|captcha/i.test(title)) {
      res.error = 'Blocked by site (' + title.slice(0, 60) + ')';
    } else {
      const d = await page.evaluate(extract, NON_PRODUCT);
      res.items = d.items; res.count = d.items.length; res.showing = d.showing;
      if (res.http >= 400) res.error = 'HTTP ' + res.http;
      else if (!res.count) res.error = 'No products found on page';
      else res.ok = true;
    }
  } catch (e) {
    res.error = (e.message || String(e)).split('\n')[0].slice(0, 160);
  } finally {
    await page.close().catch(() => {});
  }
  return res;
}

/* ---------- alerts ---------- */
async function ntfy(msg) {
  if (!TOPIC) return;
  try {
    const r = await fetch('https://ntfy.sh/', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: TOPIC, ...msg }) });
    if (!r.ok) console.warn('ntfy', r.status, await r.text());
  } catch (e) { console.warn('ntfy failed', e.message); }
}

const bucket = s => {
  s = (s || '').toLowerCase();
  if (!s) return 'unknown';
  if (/sold|out of stock|unavailable/.test(s)) return 'soldout';
  if (/enter|drawing/.test(s)) return 'drawing';
  if (/coming|notify/.test(s)) return 'soon';
  if (/add|buy|select|order/.test(s)) return 'available';
  return 'unknown';
};

/* ---------- main ---------- */
const now = new Date().toISOString();
const prev = await loadState();
const state = prev || { v: 1, createdAt: now, checkedAt: null, changedAt: null, items: {}, feed: [], health: {} };
state.topic = TOPIC;
const firstRun = !prev || !Object.keys(state.items).length;

const browser = await chromium.launch({ headless: true, executablePath: process.env.VAULT_CHROME || undefined });
const ctx = await browser.newContext({ userAgent: UA, viewport: { width: 1366, height: 900 }, locale: 'en-US', timezoneId: 'America/Los_Angeles' });
const results = await Promise.all(PAGES.map(pg => scrapePage(ctx, pg)));
await browser.close();

for (const r of results) console.log(`${r.ok ? 'OK ' : 'ERR'} ${r.name.padEnd(16)} http=${r.http} items=${r.count}${r.showing != null ? ' showing=' + r.showing : ''} ${r.error}`);

const okPaths = new Set(results.filter(r => r.ok).map(r => r.path));
const anyOk = okPaths.size > 0;
let changed = false;
const events = [], alerts = [];
const ev = e => { events.push({ t: now, ...e }); changed = true; };

// Merge everything seen this run.
const seen = new Map();
for (const r of results) for (const it of r.items) {
  const m = seen.get(it.slug) || { ...it, pages: [] };
  for (const k of ['name', 'price', 'status', 'image', 'productId']) if (!m[k] && it[k]) m[k] = it[k];
  if (!m.pages.includes(r.path)) m.pages.push(r.path);
  seen.set(it.slug, m);
}

for (const [slug, it] of seen) {
  const url = BASE + '/store/' + slug;
  const old = state.items[slug];
  const b = bucket(it.status);
  if (!old) {
    state.items[slug] = { slug, url, name: it.name, price: it.price, status: it.status, bucket: b, image: it.image,
      productId: it.productId, pages: it.pages, firstSeen: now, lastSeen: now, missing: 0, gone: false };
    changed = true;
    if (!firstRun) {
      ev({ type: 'new', slug, name: it.name, price: it.price, status: it.status, url, image: it.image });
      alerts.push({ title: 'New: ' + it.name, message: [it.price, it.status].filter(Boolean).join(' · ') || 'Just showed up on scottycameron.com',
        priority: 5, tags: ['rotating_light'], click: url, attach: it.image || undefined });
    }
    continue;
  }
  if (old.gone) {
    ev({ type: 'back', slug, name: it.name, price: it.price, status: it.status, url, image: it.image });
    alerts.push({ title: 'Back: ' + it.name, message: [it.price, it.status].filter(Boolean).join(' · ') || 'Back on the site',
      priority: 5, tags: ['leftwards_arrow_with_hook'], click: url, attach: it.image || undefined });
    old.gone = false;
  }
  if (it.status && b !== old.bucket) {
    ev({ type: 'status', slug, name: it.name, from: old.status, to: it.status, url, image: it.image });
    if (b === 'available' || b === 'drawing')
      alerts.push({ title: it.name + ': ' + it.status, message: 'Was ' + (old.status || 'unknown') + (it.price ? ' · ' + it.price : ''),
        priority: 5, tags: ['bell'], click: url, attach: it.image || undefined });
    old.status = it.status; old.bucket = b;
  } else if (it.status && it.status !== old.status) { old.status = it.status; changed = true; }
  if (it.price && old.price && it.price !== old.price) {
    ev({ type: 'price', slug, name: it.name, from: old.price, to: it.price, url, image: it.image });
  }
  for (const k of ['name', 'price', 'image', 'productId']) if (it[k] && it[k] !== old[k]) { old[k] = it[k]; changed = true; }
  const pages = [...new Set([...(old.pages || []), ...it.pages])];
  if (pages.length !== (old.pages || []).length) { old.pages = pages; changed = true; }
  if (old.missing) { old.missing = 0; changed = true; }
  old.lastSeen = now;
}

// Missing items — only count against pages that loaded cleanly this run.
for (const [slug, old] of Object.entries(state.items)) {
  if (seen.has(slug) || old.gone) continue;
  const pages = old.pages && old.pages.length ? old.pages : [];
  if (!pages.length || !pages.every(p => okPaths.has(p))) continue;
  old.missing = (old.missing || 0) + 1; changed = true;
  if (old.missing >= GONE_AFTER) {
    old.gone = true; old.goneAt = now;
    ev({ type: 'gone', slug, name: old.name, price: old.price, url: old.url, image: old.image });
  }
}

if (firstRun && anyOk) ev({ type: 'baseline', name: `Started watching ${seen.size} items` });

// Health
const h = state.health || {};
const health = {
  ok: results.every(r => r.ok), anyOk,
  pages: results.map(({ items, ...r }) => r),
  failStreak: anyOk ? 0 : (h.failStreak || 0) + 1,
  failAlerted: anyOk ? false : !!h.failAlerted,
  lastOk: anyOk ? now : (h.lastOk || null),
};
if (!health.anyOk && health.failStreak >= FAIL_ALERT_AFTER && !health.failAlerted) {
  alerts.push({ title: 'RatLab Vault checker is failing', message: results.map(r => `${r.name}: ${r.error}`).join('\n'), priority: 3, tags: ['warning'] });
  health.failAlerted = true;
}
if (h.failAlerted && anyOk) alerts.push({ title: 'RatLab Vault checker is back', message: `Watching ${seen.size} items again.`, priority: 2, tags: ['white_check_mark'] });
const healthKey = x => JSON.stringify([x.ok, x.anyOk, x.failAlerted, (x.pages || []).map(p => [p.ok, p.count, p.error])]);
if (healthKey(health) !== healthKey(h)) changed = true;
state.health = health;

if (events.length) { state.feed = [...events.reverse(), ...(state.feed || [])].slice(0, FEED_MAX); state.changedAt = now; }

const stale = !state.checkedAt || (Date.parse(now) - Date.parse(state.checkedAt)) > HEARTBEAT_MIN * 60000;
if (changed || stale || !prev) {
  state.checkedAt = now;
  await fs.writeFile(OUT, JSON.stringify(await seal(state)) + '\n');
  console.log(`Wrote state: ${Object.keys(state.items).length} items, ${events.length} new events`);
} else {
  console.log('No changes');
}

// Send alerts last so a crash above never alerts without saving.
if (alerts.length > 6) {
  await ntfy({ title: `${alerts.length} Vault updates`, message: alerts.slice(0, 12).map(a => '• ' + a.title).join('\n'),
    priority: 5, tags: ['rotating_light'], click: 'https://gallery.ratlabgolf.com/#watch' });
} else {
  for (const a of alerts) await ntfy(a);
}
