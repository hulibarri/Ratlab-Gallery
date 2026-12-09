// RatLab direct inventory monitor (Fly Machine). Owner-authorized monitoring of public catalog pages.
// Unmodified headed Chromium (xvfb), default User-Agent, navigator.webdriver untouched, no stealth, no proxy.
// Cart, checkout, account and /ajax/ requests are blocked in the browser. Stops for good at any denial or challenge.
// MODE=connectivity: one load of /store/accessories/, print the result, exit.  MODE=monitor (default): one session.
import { chromium } from 'playwright';
import os from 'node:os';
import { execSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { runSession, ACC, hardStopIn, isAck } from './runner.mjs';
import { parseTilesAuto, blockSignal } from './lib/parse.mjs';

const BASE = 'https://www.scottycameron.com';
const { MODE = 'monitor', ORCH_URL, SIGNAL_KEY } = process.env;
const EXIT_DENIED = 3;    // Fly records the exit code; the orchestrator treats 3 as a denial (breaker, no restart) even if the beat was lost
const log = (tag, o) => console.log(tag + ' ' + JSON.stringify(o));
// Hard stop: 10 minutes to get a session, then the session deadline plus 10 minutes (moved when the orchestrator extends
// the session). A planned end exits 0, which the orchestrator does not treat as a crash.
let hardStop;
const armHardStop = ms => { clearTimeout(hardStop); hardStop = setTimeout(() => { log('HARD_STOP', { afterMs: ms }); process.exit(0); }, ms); hardStop.unref(); };
armHardStop(10 * 60e3);
process.on('unhandledRejection', e => { log('CRASH', { error: String(e).slice(0, 300) }); process.exit(1); });

// Signature v2 binds method and path: HMAC(key, ts.METHOD.pathname.body). v1 (ts.body) only where the receiver is not on v2 yet.
export function sign(key, body, { method = 'POST', url, v = 2 } = {}, ts = Date.now()) {
  const msg = v === 2 ? `${ts}.${method}.${new URL(url).pathname}.${body}` : `${ts}.${body}`;
  return { 'X-RL-Ts': String(ts), 'X-RL-V': String(v), 'X-RL-Sig': createHmac('sha256', key).update(msg).digest('hex'), 'content-type': 'application/json' };
}
async function post(url, obj, v = 2) {
  const body = JSON.stringify({ nonce: randomUUID(), ...obj });
  try {
    const r = await fetch(url, { method: 'POST', headers: sign(SIGNAL_KEY, body, { url, v }), body, signal: AbortSignal.timeout(10000) });
    const text = (await r.text()).slice(0, 65536);
    if (!r.ok) return { error: `HTTP ${r.status}`, reply: text.slice(0, 200) };
    try { return JSON.parse(text); } catch { return { error: 'reply not JSON' }; }
  } catch (e) { return { error: String(e).slice(0, 200) }; }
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
  if (block.length) { await browser.close().catch(() => {}); process.exit(EXIT_DENIED); }
} else {
  if (!ORCH_URL || !SIGNAL_KEY) { log('CONFIG', { error: 'ORCH_URL and SIGNAL_KEY are required in monitor mode' }); process.exit(0); }
  const session = await post(`${ORCH_URL}/session`, { machine: process.env.FLY_MACHINE_ID, region: process.env.FLY_REGION, mem: mem() });
  // Exit 2 = no session handed out (orchestrator unreachable or said no). The orchestrator may restart after code 2 only
  // while its own session is open and every gate is clear (bounded, two restarts at most).
  if (session.error || !session.sessionId || session.run === false) { log('NO_SESSION', session); await browser.close().catch(() => {}); process.exit(2); }
  else {
    // Owner drills (staging only, ordered through the signed orchestrator): real failure paths without reading the site.
    if (session.drill === 'crash') { log('DRILL', { kind: 'crash', exit: 1 }); await browser.close().catch(() => {}); process.exit(1); }
    if (session.drill === 'denial-exit') { log('DRILL', { kind: 'denial-exit', exit: EXIT_DENIED, note: 'simulated; no page was read' }); await browser.close().catch(() => {}); process.exit(EXIT_DENIED); }
    if (session.drill === 'silent') { log('DRILL', { kind: 'silent', note: 'no beats, no page reads until stopped' }); armHardStop(hardStopIn(session.endAt, Date.now())); setInterval(() => {}, 60000); await new Promise(() => {}); }
    // Budget deadline: never past the moment the remaining monthly budget runs out, even if the orchestrator is unreachable.
    const budgetAt = Number.isFinite(session.budgetEndAt) ? session.budgetEndAt : Infinity;
    const stopIn = endAt => Math.max(60000, Math.min(hardStopIn(endAt, Date.now()), budgetAt - Date.now()));
    armHardStop(stopIn(session.endAt));
    const signalUrl = session.signalUrl;    // Drop Watch /signal; null means log-only
    const sigV = +(session.signalSigV ?? 1);
    const res = await runSession({
      fetchPage, now: Date.now, sleep: ms => new Promise(r => setTimeout(r, ms)), log, session,
      onDeadline: endAt => { armHardStop(stopIn(endAt)); log('DEADLINE', { endAt }); },
      orch: { beat: b => post(`${ORCH_URL}/beat`, { ...b, mem: mem() }) },
      signal: async s => { log('SIGNAL', { eventId: s.eventId, attempt: s.attempt, level: s.level, ids: s.productIds, path: s.path });
        if (!signalUrl) return { ok: true, logOnly: true };
        const r = await post(signalUrl, s, sigV); log('SIGNAL_REPLY', { eventId: s.eventId, ack: isAck(r), r }); return r; },
    });
    if (res.blocked) { await browser.close().catch(() => {}); process.exit(EXIT_DENIED); }
  }
}
await browser.close();
process.exit(0);    // restart policy "no": the Machine stops when the process exits
