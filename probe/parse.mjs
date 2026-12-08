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
