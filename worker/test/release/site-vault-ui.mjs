// Site checks for the v4.4 Vault UI (local, mocked API). Prints one line per check.
import { chromium } from 'playwright-core';
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
const ROOT = process.argv[2];
const srv = http.createServer((q, r) => { let p = decodeURIComponent(q.url.split('?')[0]); if (p.endsWith('/')) p += 'index.html'; fs.readFile(path.join(ROOT, p), (e, b) => { if (e) { r.writeHead(404); r.end(); } else { r.writeHead(200, { 'content-type': p.endsWith('.html') ? 'text/html' : p.endsWith('.svg') ? 'image/svg+xml' : 'application/octet-stream' }); r.end(b); } }); }).listen(8766);
const EP = 'https://web.push.apple.com/QFAKEPREVIEWENDPOINT0123456789abcdef';
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + n); };
async function open({ subscribed = true, prefsFail = false, url = '/?nomotion#watch' } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } }), page = await ctx.newPage(), posts = [];
  await page.addInitScript(([ep, sub]) => {
    localStorage.setItem('rlg_sess', 't'); localStorage.setItem('rlg_watch_until', String(Date.now() + 9e8));
    Object.defineProperty(window.Notification, 'permission', { get: () => sub ? 'granted' : 'default' });
    const reg = { pushManager: { getSubscription: async () => sub ? { endpoint: ep, unsubscribe: async () => true } : null }, getNotifications: async () => [] };
    Object.defineProperty(navigator, 'serviceWorker', { value: { getRegistration: async () => reg, register: async () => reg, ready: Promise.resolve(reg), addEventListener() {}, postMessage() {} } });
  }, [EP, subscribed]);
  let prefs = { merch: true, lottery: true };
  await page.route(/ratlabgolf\.com/, async route => { const u = new URL(route.request().url());
    if (u.pathname === '/auth/me') return route.fulfill({ json: { user: 'm1', vault: true } });
    if (u.pathname === '/feed') return route.fulfill({ json: { status: { state: 'ok', checked: Date.now() }, endpoints: subscribed ? [EP.slice(-24)] : [], delivery: { mode: 'members', live: true }, onboarding: { state: 'done' }, migration: {}, prefs,
      releases: [{ id: 'lot-9', category: 'wednesday-lottery', status: 'closed', at: 1, openedAt: 1, count: 3, products: [{ id: '1', name: 'P', price: '$1', url: 'https://www.scottycameron.com/store/x', image: null }] }] } });
    if (u.pathname === '/prefs') { posts.push(JSON.parse(route.request().postData())); if (prefsFail) return route.fulfill({ status: 500, json: {} }); prefs = { ...prefs, ...posts.at(-1) }; return route.fulfill({ json: { ok: true, prefs } }); }
    return route.fulfill({ json: { ok: true } }); });
  await page.route(/fonts\./, r => r.abort());
  await page.goto('http://localhost:8766' + url);
  await page.waitForSelector('.dw-card', { timeout: 15000 });
  await page.evaluate(() => { const o = document.querySelector('.onb'); if (o) o.hidden = true; });
  return { page, ctx, posts };
}
{ const { page, ctx, posts } = await open();
  ok(await page.$$eval('.dw-pref', e => e.map(x => x.getAttribute('aria-checked')).join()) === 'true,true', 'both categories on by default');
  ok(await page.$$eval('.dw-pref', e => e.map(x => x.getAttribute('role')).join()) === 'switch,switch', 'toggles are accessible switches');
  ok((await page.$$eval('.dw-pref', e => e.map(x => x.getBoundingClientRect().height))).every(h => h >= 44), 'tap targets at least 44 px');
  await page.click('.dw-pref:nth-of-type(2)'); await page.waitForTimeout(300);
  ok(JSON.stringify(posts) === '[{"lottery":false}]', 'turning lottery off sends only that category to the server');
  ok(await page.$$eval('.dw-pref', e => e.map(x => x.getAttribute('aria-checked')).join()) === 'true,false', 'lottery off, merchandise still on');
  ok(await page.$$eval('.dw-rel', e => e.length) === 1, 'release history still shows the drawing');
  await ctx.close(); }
{ const { page, ctx } = await open({ prefsFail: true });
  await page.click('.dw-pref:nth-of-type(1)'); await page.waitForTimeout(400);
  ok(await page.$eval('.dw-pref', x => x.getAttribute('aria-checked')) === 'true', 'a failed save reverts the switch'); await ctx.close(); }
{ const { page, ctx } = await open({ subscribed: false });
  ok(!(await page.$('.dw-pref')), 'no preferences shown until alerts are activated on this device (nothing auto-subscribed)');
  ok(!!(await page.$('.dw-rel')), 'history visible without alerts'); await ctx.close(); }
{ const { page, ctx } = await open({ url: '/?nomotion&lot=lot-9#watch' }); await page.waitForTimeout(300);
  ok(await page.$eval('#rel-lot-9', d => d.open), 'tapping the lottery alert opens that drawing in the history');
  ok(!/lot=/.test(await page.evaluate(() => location.search)), 'address tidied after opening'); await ctx.close(); }
{ const ctx = await browser.newContext(), page = await ctx.newPage(); await page.route(/fonts\./, r => r.abort()); await page.goto('http://localhost:8766/?nomotion');
  ok(await page.evaluate(() => APP_VERSION) === '6.7', 'site version 6.7'); ok(await page.evaluate(() => (() => { const t = document.getElementById('wnTitle'); const m = t && t.closest('[hidden],dialog,.modal,div'); return !t.textContent && (!m || m.hidden || getComputedStyle(m).display === 'none' || !m.offsetParent); })()), "no what's-new pop-up"); await ctx.close(); }
console.log(`\n${pass} passed, ${fail} failed`); await browser.close(); srv.close(); process.exit(fail ? 1 : 0);
