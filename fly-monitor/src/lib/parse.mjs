// Parsing and block detection shared by every probe method.
// ---------- parsing (shared by HTTP and browser) ----------
export function parseCatalog(html) {
  const items = new Map();
  // add-to-cart links carry the productId; product links carry the slug
  for (const m of html.matchAll(/addtocartplp\/\?productId=(\d+)/gi)) items.set(m[1], { id: m[1] });
  const tiles = [...html.matchAll(/href="(?:https:\/\/www\.scottycameron\.com)?\/store\/([a-z0-9-]+)\/?"[^>]*?(?:title="([^"]*)")?/gi)]
    .map(m => ({ slug: m[1], title: m[2] || null }))
    .filter(x => !/^(user|cart|checkout|accessories|apparel|gallery-putters|scottyproduct|content)$/.test(x.slug));
  const slugs = [...new Set(tiles.map(t => t.slug))];
  const prices = [...html.matchAll(/\$\s?([0-9][0-9,]*\.\d\d)/g)].map(m => m[1]);
  const count = html.match(/Showing\s+(\d+)\s+results?/i)?.[1];
  const words = {};
  for (const w of ['Add To Cart', 'Enter To Buy', 'Sold Out', 'Out of Stock', 'Coming Soon', 'Select Weight', 'Notify Me'])
    words[w] = (html.match(new RegExp(w.replace(/ /g, '\\s+'), 'gi')) || []).length;
  return { productIds: [...items.keys()].sort(), slugs, showing: count ? Number(count) : null, priceCount: prices.length, words };
}

export function blockSignal(status, html, headers = {}) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const t = (html || '').slice(0, 20000);
  const sigs = [];
  if ([401, 403, 406, 429, 503].includes(status)) sigs.push(`status ${status}`);
  if (/Access Denied|You don't have permission to access/i.test(t)) sigs.push('access-denied page');
  if (/Pardon Our Interruption|px-captcha|captcha|Just a moment\.\.\.|cf-chl|Incapsula incident|Request unsuccessful|challenge-platform|sec-if-cpt/i.test(t)) sigs.push('challenge page');
  if (h['retry-after']) sigs.push('retry-after');
  return sigs;
}

export const vendorHints = (headers, cookieNames) => {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const hints = [];
  if (h['cf-ray'] || /cloudflare/i.test(h.server || '')) hints.push('Cloudflare');
  if (/akamai/i.test(h.server || '') || Object.keys(h).some(k => k.startsWith('x-akamai')) || cookieNames.some(c => /^(_abck|bm_sz|ak_bmsc|bm_sv)$/.test(c))) hints.push('Akamai (Bot Manager cookies: ' + cookieNames.filter(c => /^(_abck|bm_sz|ak_bmsc|bm_sv)$/.test(c)).join(',') + ')');
  if (cookieNames.some(c => /^(incap_ses|visid_incap)/.test(c))) hints.push('Imperva');
  if (cookieNames.some(c => /^_px/.test(c))) hints.push('PerimeterX/HUMAN');
  if (cookieNames.some(c => /^datadome$/i.test(c))) hints.push('DataDome');
  if (h['x-azure-ref'] || /azure/i.test(h['x-cache'] || '')) hints.push('Azure Front Door');
  if (/cloudfront/i.test(h.via || '') || h['x-amz-cf-id']) hints.push('CloudFront');
  return hints;
};


// Compare two catalog snapshots of one page. "Newly available" = a productId that wasn't there before.
// Returns null when there is nothing to report. A page that came back empty or blocked is never a change.
export function diffCatalog(prev, next) {
  if (!prev || !next || !next.productIds.length) return null;
  const before = new Set(prev.productIds), after = new Set(next.productIds);
  const added = next.productIds.filter(id => !before.has(id));
  const removed = prev.productIds.filter(id => !after.has(id));
  if (!added.length && !removed.length) return null;
  return { added, removed, countBefore: prev.productIds.length, countAfter: next.productIds.length };
}

// Per-product purchase state, read from each add-to-cart control as displayed.
// "available" = an enabled control whose text is Add To Cart. Anything else is listed but not buyable as shown.
// This is what the page displays; real stock can only be confirmed by a cart action, which this project never does.
export function parseTiles(html) {
  const tiles = new Map();
  const re = /<(a|button)\b([^>]*?(?:addtocartplp\/\?productId=|data-product-?id=["']?)(\d+)[^>]*)>([\s\S]*?)<\/\1>/gi;
  for (const m of html.matchAll(re)) {
    const attrs = m[2], id = m[3], text = m[4].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const disabled = /\bdisabled\b|aria-disabled=["']?true|class=["'][^"']*\b(disabled|sold-?out|inactive)\b/i.test(attrs);
    let state = 'unknown';
    if (/sold\s*out|out\s+of\s+stock/i.test(text)) state = 'sold-out';
    else if (/coming\s+soon|notify/i.test(text)) state = 'coming-soon';
    else if (/enter\s+to\s+buy/i.test(text)) state = 'drawing';
    else if (/add\s+to\s+cart/i.test(text)) state = disabled ? 'disabled' : 'available';
    const prev = tiles.get(id);
    if (!prev || (prev.state !== 'available' && state === 'available')) tiles.set(id, { id, state, text: text.slice(0, 40) });
  }
  return [...tiles.values()].sort((a, b) => a.id.localeCompare(b.id));
}

// v2, calibrated on the live catalog markup recorded in run 48162426906 (Dec 8, 2026).
// Each product is <article class="product-item"> with id="productTile-N"; the buy control sits in div.tocart:
//   ADD TO CART  -> a[href*="addtocartplp/?productId=N"]                         available (simple product)
//   SELECT SIZE / SELECT WEIGHT -> configurable product, choose an option first   available (option needed)
//   SOLD OUT     -> a.disAddtoCardBtn href="javascript:void(0)"                  sold-out (ID only from the tile)
// The class disAddtoCardBtn is also on SELECT SIZE, so the class alone does not mean disabled.
// v3 (Dec 9, 2026, Wednesday Gallery drawings):
//   ENTER TO BUY (or ENTER DRAWING)            -> 'drawing'         a Gallery drawing is open (entries accepted)
//   DRAWING CLOSED / ENTRIES CLOSED / CLOSED   -> 'drawing-closed'  the drawing ended
//   COMING SOON / NOTIFY ME                    -> 'coming-soon'     upcoming (listed, not enterable yet)
//   A control hidden with an inline display:none is ignored when the tile also has a visible control (the live
//   Gallery tiles carry a hidden SOLD OUT anchor). If every control is hidden, all of them are read, as in v2.
//   Each tile also reports its photo (img src on scottycameron.com) and its visible control text.
export function parseTilesV2(html) {
  const out = [];
  const parts = html.split(/<article\b[^>]*class=["'][^"']*\bproduct-item\b[^"']*["'][^>]*>/i).slice(1);
  for (const raw of parts) {
    const p = raw.split(/<\/article>/i)[0];
    const id = (p.match(/id=["']productTile-(\d+)["']/i) || [])[1];
    if (!id) continue;
    const slug = (p.match(/href=["'][^"']*\/store\/([a-z0-9-]+)["']/i) || [])[1] || null;
    const name = ((p.match(/hdgProductName[\s\S]*?title=["']([^"']+)["']/i) || [])[1] || '').trim() || null;
    const price = (p.match(/price-span[^>]*>\s*([^<]+?)\s*</i) || [])[1] || null;
    const type = (p.match(/data-type=["'](SimpleProduct|ConfigurableProduct|[A-Za-z]+Product)["']/i) || [])[1] || null;
    const strip = s => (s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const membersOnly = strip((p.match(/members-only-tag["'][^>]*>([\s\S]*?)<\/span>/i) || [])[1]) || null;
    const stockMsg = strip((p.match(/dynamic-outofstockmsg-\d+["'][^>]*>([\s\S]*?)<\/div>/i) || [])[1]) || null;
    const toCart = p.slice(p.search(/class=["'][^"']*\btocart\b|sizeWraper-plp/i) >= 0 ? p.search(/class=["'][^"']*\btocart\b|sizeWraper-plp/i) : 0);
    const all = [...toCart.matchAll(/<(a|button)\b([^>]*)>([\s\S]*?)<\/\1>/gi)].map(m => ({ attrs: m[2], text: strip(m[3]) })).filter(b => b.text);
    const hidden = b => /style=["'][^"']*display\s*:\s*none/i.test(b.attrs);
    const buttons = all.some(b => !hidden(b)) ? all.filter(b => !hidden(b)) : all;
    const texts = buttons.map(b => b.text.toUpperCase());
    const img = (p.match(/<img\b[^>]*?\b(?:data-src|src)=["']([^"']+)["']/i) || [])[1] || null;
    let state = 'unknown';
    if (texts.some(t => /SOLD\s*OUT|OUT OF STOCK/.test(t)) || (/sold\s*out|out of stock/i.test(stockMsg || '') && !texts.some(t => /\bENTER\b/.test(t)))) state = 'sold-out';
    else if (texts.some(t => /(DRAWING|ENTRIES|ENTRY)\s+(IS\s+)?CLOSED|^CLOSED$/.test(t))) state = 'drawing-closed';
    else if (texts.some(t => /\bENTER\b/.test(t))) state = 'drawing';
    else if (texts.some(t => /COMING SOON|NOTIFY/.test(t))) state = 'coming-soon';
    else if (texts.some(t => /^ADD TO CART$/.test(t)) && buttons.some(b => /addtocartplp\/?\??productId=\d+/i.test(b.attrs) && !/\bdisabled\b/i.test(b.attrs))) state = 'available';
    else if (texts.some(t => /^SELECT\b/.test(t))) state = 'available';
    out.push({ id, slug, name, price, type, state, button: texts[0] || null, membersOnly, stockMsg, image: absImage(img) });
  }
  return out;
}
// Product photos: only https images on scottycameron.com (or a relative path there). Anything else is dropped.
export function absImage(src) {
  if (!src || /^data:/i.test(src)) return null;
  try { const u = new URL(src, 'https://www.scottycameron.com/'); return u.protocol === 'https:' && /(^|\.)scottycameron\.com$/i.test(u.hostname) ? u.href.slice(0, 300) : null; } catch { return null; }
}

// Drawing deadline, read from text the store itself shows ("Drawing closes 12/9 at 12:30 PM ET", "Entries close at
// 12:30 PM ET today", "Enter by 12:30 PM PT"). Returns { at, text, dateInferred } or null. Never guessed: the text must
// name a drawing/entry close AND a clock time AND a US time zone. Without a date the time is taken as the next such
// time within 24 h of the read (dateInferred: true). A time already in the past, or more than 8 days ahead, is refused.
const TZ = { ET: 'America/New_York', EST: 'America/New_York', EDT: 'America/New_York', EASTERN: 'America/New_York',
  CT: 'America/Chicago', CST: 'America/Chicago', CDT: 'America/Chicago', CENTRAL: 'America/Chicago',
  MT: 'America/Denver', MST: 'America/Denver', MDT: 'America/Denver', MOUNTAIN: 'America/Denver',
  PT: 'America/Los_Angeles', PST: 'America/Los_Angeles', PDT: 'America/Los_Angeles', PACIFIC: 'America/Los_Angeles' };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
function zonedToUtc(y, mo, d, h, mi, tz) {
  let t = Date.UTC(y, mo - 1, d, h, mi);
  for (let i = 0; i < 3; i++) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(t)).map(x => [x.type, x.value]));
    t += Date.UTC(y, mo - 1, d, h, mi) - Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute);
  }
  return t;
}
const ymdIn = (t, tz) => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric' }).formatToParts(new Date(t)).map(x => [x.type, x.value])); return [+p.year, +p.month, +p.day]; };
export function parseDeadline(htmlOrText, now = Date.now()) {
  const text = String(htmlOrText || '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const rx = /\b(?:drawing|entries|entry|enter)\b[^.!?]{0,60}?\b(?:closes?|closing|ends?|ending|until|deadline|by|before)\b[^.!?]{0,60}?\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s?m\.?\s*(ET|EST|EDT|Eastern|CT|CST|CDT|Central|MT|MST|MDT|Mountain|PT|PST|PDT|Pacific)\b/i;
  const m = text.match(rx); if (!m) return null;
  const snippet = m[0].trim().slice(0, 140);
  let h = +m[1] % 12; const mi = +(m[2] || 0); if (/p/i.test(m[3])) h += 12;
  if (+m[1] > 12 || mi > 59) return null;
  const tz = TZ[m[4].toUpperCase()];
  // An explicit date inside the same phrase: 12/9, 12/9/2026, Dec 9, December 9th, Wednesday Dec. 9
  const dm = snippet.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/) || null;
  const mm = snippet.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/i) || null;
  const [ny, nmo, nd] = ymdIn(now, tz);
  let y = ny, mo, d, inferred = false;
  if (dm) { mo = +dm[1]; d = +dm[2]; if (dm[3]) y = +dm[3] < 100 ? 2000 + +dm[3] : +dm[3]; }
  else if (mm) { mo = MONTHS.indexOf(mm[1].toLowerCase()) + 1; d = +mm[2]; }
  else { mo = nmo; d = nd; inferred = true; }
  if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
  let at = zonedToUtc(y, mo, d, h, mi, tz);
  if (!dm?.[3] && !inferred && at < now - 180 * 86400e3) at = zonedToUtc(y + 1, mo, d, h, mi, tz);        // Dec -> Jan
  if (inferred && at <= now) at = zonedToUtc(...ymdIn(now + 86400e3, tz), h, mi, tz);
  if (at <= now || at - now > 8 * 86400e3 || (inferred && at - now > 24 * 3600e3)) return null;
  return { at, text: snippet, dateInferred: inferred };
}

// Live pages use the article markup (v2); the synthetic round-2 fixtures use the older generic pattern (v1).
export const parseTilesAuto = html => (/id=["']productTile-\d+/i.test(html) ? parseTilesV2(html) : parseTiles(html));
