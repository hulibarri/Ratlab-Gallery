// Strict historical replay (after GPT review round 1). Offline; no network, no notifications.
//   node worker/bench/strict_replay.mjs <messages.ndjson.gz> <drops.csv> --split dev|validation [--seeds 20]
// The holdout split is sealed: it only runs with --unseal-holdout, which should happen once, after the candidate is frozen.
//
// Scoring (one push per poll, same poll schedule for every engine):
//   plausible window = [window_start, window_end] from drops.csv (the drop went live somewhere in it)
//   matched   = first LIVE push at or after window_start and no later than window_end + 60 min, one-to-one
//   premature = a LIVE push in the 15 min before window_start (not a match)
//   timely@N  = matched and pushed no later than window_end + N s   (N = 15, 30, 60, 120)
//   duplicate = an extra LIVE push matched to an already-matched drop's hour
//   unmatched = LIVE pushes that are none of the above (false alerts); reported per day of the split
//   heads     = distinct heads-up pushes in the 15 min before window_start (early warnings), and heads-ups not near any drop
import fs from 'node:fs'; import zlib from 'node:zlib'; import path from 'node:path'; import { pathToFileURL } from 'node:url';
import * as V4 from '../src/engine.js';

const [, , msgFile, dropFile, ...rest] = process.argv;
const opt = (k, d) => { const i = rest.indexOf('--' + k); return i >= 0 ? rest[i + 1] : d; };
const SPLIT = opt('split', 'dev'), SEEDS = Number(opt('seeds', 20));
if (SPLIT === 'holdout' && !rest.includes('--unseal-holdout')) { console.error('holdout is sealed; pass --unseal-holdout only for the final frozen comparison'); process.exit(2); }
const V3PATH = opt('v3', path.join(path.dirname(new URL(import.meta.url).pathname), 'baseline-v3', 'index.js'));
const V3 = await import(pathToFileURL(V3PATH));
const BOUNDS = { dev: ['2025-12-28T08:00:00Z', '2026-07-01T07:00:00Z'], validation: ['2026-07-01T07:00:00Z', '2026-10-01T07:00:00Z'], holdout: ['2026-10-01T07:00:00Z', '2026-12-06T08:00:00Z'] };
const [lo, hi] = BOUNDS[SPLIT].map(Date.parse);

let raw = fs.readFileSync(msgFile); if (msgFile.endsWith('.gz')) raw = zlib.gunzipSync(raw);
const msgs = raw.toString('utf8').trim().split('\n').map(l => JSON.parse(l)).filter(m => m.ts >= lo && m.ts < hi)
  .sort((a, b) => a.ts - b.ts || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
const drops = fs.readFileSync(dropFile, 'utf8').trim().split('\n').slice(1).map(l => l.split(','))
  .filter(c => c[4] === SPLIT).map(c => ({ id: c[0], t: Date.parse(c[1]), start: Date.parse(c[6]), end: Date.parse(c[7]) }));
const days = (hi - lo) / 86400000;

const winCache = new Map(); const inWin = t => { const k = Math.floor(t / 60000); if (!winCache.has(k)) winCache.set(k, V3.isDropWindow(t)); return winCache.get(k); };
function rng(seed) { let x = seed >>> 0 || 1; return () => ((x ^= x << 13, x ^= x >>> 17, x ^= x << 5) >>> 0) / 4294967296; }

const ENGINES = {
  v3: { init: () => ({}), feed: (st, m) => V3.detect(st, { t: m.ts, a: m.a, c: m.c }).map(kind => ({ kind: kind === 'slow' ? 'heads' : 'live' })), hot: (st, p) => st.heat && p - st.heat < 600000 },
  v4: { init: () => V4.newState(), feed: (st, m) => { const r = V4.step(st, { id: m.id, t: m.ts, a: m.a, c: m.c, ch: 'main', mode: 'chat', trusted: false, fresh: true }); if (r.k && ['confirm', 'purchase', 'weak', 'slow'].includes(r.k.cls)) st.heat = m.ts; return r.alerts; }, hot: (st, p) => st.heat && p - st.heat < 600000 },
};

function sim(E, seed) {
  const r = rng(seed), st = E.init(), pushes = []; let i = 0, p = lo;
  while (i < msgs.length) {
    const q = r(); p += inWin(p) ? (E.hot(st, p) ? 8000 + q * 4000 : 20000 + q * 10000) : 40000 + q * 20000;
    const batch = [];
    while (i < msgs.length && msgs[i].ts <= p) { const m = msgs[i++]; if (!m.c) continue; for (const a of E.feed(st, m)) batch.push({ kind: a.kind, t: p }); }
    if (batch.length) pushes.push(batch.find(a => a.kind === 'live') || batch[0]);   // one push per poll
  }
  return pushes;
}
function score(pushes) {
  const lives = pushes.filter(x => x.kind === 'live'), heads = pushes.filter(x => x.kind === 'heads');
  const used = new Set(), dup = new Set(), early = new Set();
  const per = drops.map(d => {
    const cand = lives.filter(x => x.t >= d.start && x.t <= d.end + 3600000);
    const hit = cand.find(x => !used.has(x)); if (hit) used.add(hit);
    for (const x of cand) if (x !== hit && !used.has(x)) { dup.add(x); used.add(x); }
    const pre = lives.filter(x => x.t >= d.start - 900000 && x.t < d.start); pre.forEach(x => early.add(x));
    const t = hit ? hit.t : null;
    return { id: d.id, matched: !!hit, premature: pre.length > 0, sinceEnd: t == null ? null : (t - d.end) / 1000, sinceEstimate: t == null ? null : (t - d.t) / 1000,
      t15: t != null && t <= d.end + 15000, t30: t != null && t <= d.end + 30000, t60: t != null && t <= d.end + 60000, t120: t != null && t <= d.end + 120000,
      headsEarly: heads.some(x => x.t >= d.start - 900000 && x.t < d.start) };
  });
  const near = x => drops.some(d => x.t >= d.start - 900000 && x.t <= d.end + 3600000);
  const unmatched = lives.filter(x => !used.has(x) && !early.has(x));
  return { per, unmatched: unmatched.length, premature: early.size, duplicate: dup.size, headsNotNearDrop: heads.filter(x => !near(x)).length,
    unmatchedAt: unmatched.map(x => new Date(x.t).toISOString()) };
}
const med = v => { const s = v.filter(x => x != null).sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };
const pct = (v, q) => { const s = v.filter(x => x != null).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * q))] : null; };
const report = { split: SPLIT, messages: msgs.length, drops: drops.length, days: Math.round(days), seeds: SEEDS, engines: {} };
for (const [name, E] of Object.entries(ENGINES)) {
  const runs = Array.from({ length: SEEDS }, (_, k) => score(sim(E, 1000 + k)));
  const c = key => med(runs.map(r => r.per.filter(x => x[key]).length));
  const delays = runs.flatMap(r => r.per.map(x => x.sinceEnd)), est = runs.flatMap(r => r.per.map(x => x.sinceEstimate));
  report.engines[name] = {
    matched: c('matched'), timely15: c('t15'), timely30: c('t30'), timely60: c('t60'), timely120: c('t120'),
    premature: med(runs.map(r => r.premature)), duplicate: med(runs.map(r => r.duplicate)), unmatchedLive: med(runs.map(r => r.unmatched)),
    falseLivePer100Days: +(100 * med(runs.map(r => r.unmatched)) / days).toFixed(2),
    precision: (() => { const m = c('matched'), u = med(runs.map(r => r.unmatched + r.premature + r.duplicate)); return m + u ? +(m / (m + u)).toFixed(3) : null; })(),
    delayAfterLatestPlausibleS: { median: med(delays), p90: pct(delays, .9) }, delayAfterEstimateS: { median: med(est), p90: pct(est, .9) },
    earlyWarnings: c('headsEarly'), headsNotNearDrop: med(runs.map(r => r.headsNotNearDrop)),
    perDropSeed1000: runs[0].per, unmatchedSeed1000: runs[0].unmatchedAt,
  };
}
console.log(JSON.stringify(report, null, 1));
