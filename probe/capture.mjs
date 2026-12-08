// Owner-approved calibration (Dec 8, 2026), follow-up to run 48162426906: the soak's tile samples were cut at
// 1,500 characters, before the buy button. This loads each catalog page ONCE (3 requests total) with the same
// unmodified headed Chromium, prints every product tile in full and checks parseTilesV2 against the page's own
// "Showing N results". Cart/checkout/account/ajax blocked. Stops at the first denial or challenge.
import { chromium } from 'playwright';
import { parseTilesV2 } from './parse.mjs';
const BASE = 'https://www.scottycameron.com';
const PAGES = ['/store/accessories/', '/store/gallery-putters/', '/store/apparel/'];
const DENY = /Access Denied|Pardon Our Interruption|captcha|sec-if-cpt|Just a moment|challenge-platform/i;
const log = (tag, o) => console.log(tag + ' ' + JSON.stringify(o));
const browser = await chromium.launch({ headless: false });
const page = await (await browser.newContext()).newPage();
await page.route(/\/(ajax|store\/cart|store\/checkout|scottyproduct\/addtocart|store\/user)/i, r => r.abort());
for (const p of PAGES) {
  const t = Date.now();
  const resp = await page.goto(BASE + p, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {});
  const html = await page.content(); const st = resp ? resp.status() : 0;
  if (DENY.test(html.slice(0, 30000)) || [401, 403, 406, 429, 503].includes(st)) { log('STOP', { path: p, status: st }); break; }
  const showing = +((await page.evaluate(() => document.body.innerText)).match(/Showing\s+(\d+)\s+results?/i) || [])[1] || null;
  const arts = await page.$$eval('article.product-item', a => a.map(x => x.outerHTML.replace(/<img\b[^>]*>/g, '<img>').replace(/\s+/g, ' ')));
  for (const a of arts) log('ARTICLE', { page: p, html: a });
  const parsed = parseTilesV2(html);
  const byState = parsed.reduce((o, x) => (o[x.state] = (o[x.state] || 0) + 1, o), {});
  log('PARSED', { page: p, status: st, ms: Date.now() - t, showing, articles: arts.length, parsed: parsed.length, byState,
    unknown: parsed.filter(x => x.state === 'unknown').map(x => x.id), membersOnly: parsed.filter(x => x.membersOnly).map(x => [x.id, x.membersOnly]) });
  for (const x of parsed) log('ITEM', { page: p, ...x });
  await page.waitForTimeout(5000);
}
await browser.close();
