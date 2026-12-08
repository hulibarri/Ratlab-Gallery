// RatLab direct inventory monitor (Fly Machine). Owner-authorized monitoring of public catalog pages.
// Unmodified headed Chromium (xvfb), default User-Agent, navigator.webdriver untouched, no stealth, no proxy.
// Cart, checkout, account and /ajax/ requests are blocked in the browser. Stops for good at any denial or challenge.
// MODE=connectivity: one load of /store/accessories/, print the result, exit.  MODE=monitor (default): one session.
import { chromium } from 'playwright';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { runSession, ACC } from './runner.mjs';
import { parseTilesAuto, blockSignal } from './lib/parse.mjs';

const BASE = 'https://www.scottycameron.com';
const { MODE = 'monitor', ORCH_URL, SIGNAL_KEY, MAX_RUNTIME_MIN = '170' } = process.env;
const log = (tag, o) => console.log(tag + ' ' + JSON.stringify(o));
const hardStop = setTimeout(() => { log('HARD_STOP', { minutes: +MAX_RUNTIME_MIN }); process.exit(0); }, +MAX_RUNTIME_MIN * 60e3);
hardStop.unref();

export function sign(key, body, ts = Date.now()) {
  return { 'X-RL-Ts': String(ts), 'X-RL-Sig': createHmac('sha256', key).update(`${ts}.${body}`).digest('hex'), 'content-type': 'application/json' };
}
async function post(url, obj) {
  const body = JSON.stringify({ nonce: randomUUID(), ...obj });
  const r = await fetch(url, { method: 'POST', headers: sign(SIGNAL_KEY, body), body, signal: AbortSignal.timeout(10000) });
  return r.ok ? r.json().catch(() => ({})) : { error: `HTTP ${r.status}` };
}
const mem = () => { try { const [r, c] = execSync("ps -eo rss,pcpu,comm | grep -Ei 'chrom|node' | awk '{r+=$1; c+=$2} END {print r, c}'").toString().trim().split(' '); return { rssMB: Math.round(+r / 1024), cpuPct: +c, totalMB: Math.round(os.totalmem() / 1048576), freeMB: Math.round(os.freemem() / 1048576) }; } catch { return {}; } };

const browser = await chromium.launch({ headless: false });
const ctx = await browser.newContext();
const page = await ctx.newPage();
await page.route(/\/(ajax|store\/cart|store\/checkout|scottyproduct\/addtocart|store\/user)/i, r => r.abort());

async function fetchPage(path) {
  const t = Date.now();
  try {
    const resp = await page.goto(BASE + path, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    return { status: resp ? resp.status() : 0, html: await page.content(), ms: Date.now() - t };
  } catch (e) { return { status: 0, html: '', ms: Date.now() - t, error: String(e).slice(0, 200) }; }
}

log('ENV', { mode: MODE, region: process.env.FLY_REGION, machine: process.env.FLY_MACHINE_ID, cpus: os.cpus().length,
  ua: await page.evaluate(() => navigator.userAgent), webdriver: await page.evaluate(() => navigator.webdriver), mem: mem() });

if (MODE === 'connectivity') {
  const r = await fetchPage(ACC);
  const block = blockSignal(r.status, r.html);
  const tiles = block.length ? [] : parseTilesAuto(r.html);
  const byState = tiles.reduce((o, x) => (o[x.state] = (o[x.state] || 0) + 1, o), {});
  log('CONNECTIVITY', { status: r.status, ms: r.ms, denied: block.length > 0, block, showing: (r.html.match(/Showing\s+(\d+)\s+results?/i) || [])[1] || null,
    tiles: tiles.length, byState, mem: mem(), error: r.error });
  if (ORCH_URL && SIGNAL_KEY) await post(`${ORCH_URL}/connectivity`, { status: r.status, ms: r.ms, denied: block.length > 0, block, tiles: tiles.length, mem: mem() }).catch(() => {});
} else {
  if (!ORCH_URL || !SIGNAL_KEY) { log('CONFIG', { error: 'ORCH_URL and SIGNAL_KEY are required in monitor mode' }); process.exit(0); }
  const session = await post(`${ORCH_URL}/session`, { machine: process.env.FLY_MACHINE_ID, region: process.env.FLY_REGION, mem: mem() })
    .catch(e => ({ error: String(e) }));
  if (session.error || !session.sessionId || session.run === false) { log('NO_SESSION', session); }
  else {
    const signalUrl = session.signalUrl;    // Drop Watch /signal; null means log-only
    await runSession({
      fetchPage, now: Date.now, sleep: ms => new Promise(r => setTimeout(r, ms)), log, session,
      orch: { beat: b => post(`${ORCH_URL}/beat`, { ...b, mem: mem() }) },
      signal: async s => { log('SIGNAL', s); if (signalUrl) { const r = await post(signalUrl, s).catch(e => ({ error: String(e) })); log('SIGNAL_REPLY', r); return r; } },
    });
  }
}
await browser.close();
process.exit(0);    // restart policy "no": the Machine stops when the process exits
