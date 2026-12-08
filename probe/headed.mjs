// Owner-approved one-time test: stock Playwright Chromium in VISIBLE (headed) mode on a cloud runner (virtual display).
// Nothing altered: default User-Agent, navigator.webdriver left as Playwright sets it, no stealth, no proxy.
// Up to 3 catalog pages, stops at the first denial or challenge. Never touches cart, checkout, account or /ajax/.
import { chromium } from 'playwright';
const PAGES = ['/store/accessories/', '/store/gallery-putters/', '/store/apparel/'];
const browser = await chromium.launch({ headless: false });
const ctx = await browser.newContext(); const page = await ctx.newPage();
await page.route(/\/(ajax|store\/cart|store\/checkout|scottyproduct\/addtocart|store\/user)/i, r => r.abort());
const out = { at: new Date().toISOString(), results: [] };
try { out.egress = await (await fetch('https://ipinfo.io/json')).json(); out.egress = { org: out.egress.org, city: out.egress.city, region: out.egress.region }; } catch {}
for (const p of PAGES) {
  const t = Date.now();
  try {
    const resp = await page.goto('https://www.scottycameron.com' + p, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(3000);
    const html = await page.content(), st = resp ? resp.status() : 0;
    const ids = [...new Set([...html.matchAll(/addtocartplp\/\?productId=(\d+)/gi)].map(m => m[1]))];
    const denied = /Access Denied|Pardon Our Interruption|captcha|sec-if-cpt|Just a moment/i.test(html.slice(0, 30000));
    out.results.push({ path: p, status: st, ms: Date.now() - t, products: ids.length, showing: (html.match(/Showing\s+(\d+)\s+results?/i) || [])[1] || null,
      deniedOrChallenge: denied, akamaiRef: (html.match(/edgesuite\.net\/([0-9a-f.]+)/i) || [])[1] || null,
      cookieNames: (await ctx.cookies()).map(c => c.name), title: await page.title() });
    if (denied || [401, 403, 406, 429, 503].includes(st)) break;
    await page.waitForTimeout(5000);
  } catch (e) { out.results.push({ path: p, error: String(e) }); break; }
}
out.userAgent = await page.evaluate(() => navigator.userAgent);
out.webdriver = await page.evaluate(() => navigator.webdriver);
await browser.close();
console.log('HEADED ' + JSON.stringify(out));
