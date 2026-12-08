// Strict historical replay, V4.3 edition (GPT round 4 audit notes). Changes from the v4.2 harness:
//   - Expiry matches the worker exactly: an alert is pushed only while poll time < message time + TTL (the worker drops it
//     when expires <= now). v4.2's harness used <=, one millisecond more generous.
//   - Schedule: by default every engine is polled on the SAME schedule, the production one: heat is engine-independent
//     (newest message classified confirm / purchase / slow / hype, exactly as the worker's ingest computes it). The v4.2
//     engine-specific heat is still available with --schedule engine and is reported separately, never mixed.
//   - Timing is also reported against the EARLIEST plausible release time, and as an end-to-end range that adds assumed
//     provider (0.1-3 s) and display (0-2 s) latency, plus the source lag (push time minus the triggering message's time).
//   - The report states that Discord chat is not store verification.
//   The engine code (src/engine.js, src/classify.js) is unchanged from V4.2: no keyword tuning in V4.3.
// Original header follows.
// Strict historical replay, v4.2 edition (copy of the v4.1 harness; scoring unchanged).
// Engines: v3, v4 (frozen), v41A (V4.1 frozen at 81f4ad4, src/frozen/v41), v42A/B/C (src/engine.js + src/classify.js).
// Original header follows.
// Strict historical replay, v4.1 edition. Offline; no network, no notifications.
// Engines: v3 (audited baseline), v4 (frozen at a0e32ef, src/frozen/v4), v4.1 candidates A, B and C (src/engine.js).
// GPT round 2: the v4.1 candidates are compared on the DEV split only. The harness refuses validation/holdout for them
// unless --allow-sealed is given (it should not be, until the owner and the auditor agree a candidate is frozen).
// Differences from the round-1 harness (all parity caveats are listed in 04-results/RESULTS.md):
//   - v4.1 gets fresh = (poll time - message time <= 3 min) and now = poll time, as in the worker; v3/v4 keep fresh = true
//   - a v4.1 alert whose absolute expiry (message time + TTL) has passed at poll time is counted as dropped, not pushed
//   - INCOMING alerts (candidate B) are scored separately and never count as LIVE
//   - every metric is also reported as a per-seed distribution (min / median / max)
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
import * as V4 from '../src/frozen/v4/engine.js';
import * as V41F from '../src/frozen/v41/engine.js';
import * as V42 from '../src/engine.js';
import { classify } from '../src/classify.js';

const [, , msgFile, dropFile, ...rest] = process.argv;
const opt = (k, d) => { const i = rest.indexOf('--' + k); return i >= 0 ? rest[i + 1] : d; };
const SPLIT = opt('split', 'dev'), SEEDS = Number(opt('seeds', 20));
const ONLY = opt('engines', '');
const SCHED = opt('schedule', 'shared');
if (!['shared', 'engine'].includes(SCHED)) { console.error('--schedule shared|engine'); process.exit(2); }
if (SPLIT !== 'dev' && !rest.includes('--allow-sealed') && (!ONLY || /v4[123]/.test(ONLY))) { console.error('v4.1/v4.2 candidates are compared on dev only (GPT rounds 2 and 3). Use --engines v3,v4 for the frozen engines, or --allow-sealed after an agreed freeze.'); process.exit(2); }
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
  ...Object.fromEntries([['v41A', V41F, 'A'], ['v43A', V42, 'A'], ['v43B', V42, 'B'], ['v43C', V42, 'C']].map(([label, M, n]) => [label, { init: () => M.newState(), feed: (st, m, p) => {
    const r = M.step(st, { id: m.id, t: m.ts, a: m.a, c: m.c, ch: 'main', mode: 'chat', trusted: false, fresh: p - m.ts <= 180000, now: p }, M.CANDIDATES[n]);
    if (r.k && ['confirm', 'purchase', 'hype', 'slow'].includes(r.k.cls)) st.heat = m.ts;
    return r.alerts.filter(a => { const ok = p < a.t + (a.kind === 'live' ? 180000 : 120000); if (!ok) st.droppedExpired = (st.droppedExpired || 0) + 1; return ok; });
  }, hot: (st, p) => st.heat && p - st.heat < 600000 }])),
  v4: { init: () => V4.newState(), feed: (st, m) => { const r = V4.step(st, { id: m.id, t: m.ts, a: m.a, c: m.c, ch: 'main', mode: 'chat', trusted: false, fresh: true }); if (r.k && ['confirm', 'purchase', 'weak', 'slow'].includes(r.k.cls)) st.heat = m.ts; return r.alerts; }, hot: (st, p) => st.heat && p - st.heat < 600000 },
};

// Engine-independent heat, as the worker computes it in ingest() (shared polling schedule)
const EVID = new Set(['confirm', 'purchase', 'slow', 'hype']), evid = msgs.map(m => !!m.c && EVID.has(classify(m.c).cls));
function sim(E, seed) {
  const r = rng(seed), st = E.init(), pushes = []; let i = 0, p = lo, heat = 0;
  while (i < msgs.length) {
    const q = r(), hot = SCHED === 'shared' ? !!heat && p - heat < 600000 : E.hot(st, p);
    p += inWin(p) ? (hot ? 8000 + q * 4000 : 20000 + q * 10000) : 40000 + q * 20000;
    const batch = [];
    while (i < msgs.length && msgs[i].ts <= p) { const k = i, m = msgs[i++]; if (evid[k]) heat = Math.max(heat, m.ts); if (!m.c) continue; for (const a of E.feed(st, m, p)) batch.push({ kind: a.kind, t: p, src: m.ts }); }
    if (batch.length) pushes.push(batch.find(a => a.kind === 'live') || batch[0]);   // one push per poll
  }
  return pushes;
}
function score(pushes) {
  const lives = pushes.filter(x => x.kind === 'live'), heads = pushes.filter(x => x.kind === 'heads'), inc = pushes.filter(x => x.kind === 'incoming');
  const used = new Set(), dup = new Set(), early = new Set();
  const per = drops.map(d => {
    const cand = lives.filter(x => x.t >= d.start && x.t <= d.end + 3600000);
    const hit = cand.find(x => !used.has(x)); if (hit) used.add(hit);
    for (const x of cand) if (x !== hit && !used.has(x)) { dup.add(x); used.add(x); }
    const pre = lives.filter(x => x.t >= d.start - 900000 && x.t < d.start); pre.forEach(x => early.add(x));
    const t = hit ? hit.t : null;
    return { id: d.id, matched: !!hit, premature: pre.length > 0, sinceEnd: t == null ? null : (t - d.end) / 1000, sinceEstimate: t == null ? null : (t - d.t) / 1000,
      sinceStart: t == null ? null : (t - d.start) / 1000, sourceLag: hit && hit.src != null ? (hit.t - hit.src) / 1000 : null,
      t15: t != null && t <= d.end + 15000, t30: t != null && t <= d.end + 30000, t60: t != null && t <= d.end + 60000, t120: t != null && t <= d.end + 120000,
      headsEarly: heads.some(x => x.t >= d.start - 900000 && x.t < d.start),
      incomingNear: inc.some(x => x.t >= d.start - 900000 && x.t <= d.end + 120000), firstAnyAlertSinceEnd: (() => { const a = pushes.filter(x => x.t >= d.start - 900000 && x.t <= d.end + 3600000)[0]; return a ? (a.t - d.end) / 1000 : null; })() };
  });
  const near = x => drops.some(d => x.t >= d.start - 900000 && x.t <= d.end + 3600000);
  const unmatched = lives.filter(x => !used.has(x) && !early.has(x));
  return { per, incomingNotNearDrop: inc.filter(x => !near(x)).length, unmatched: unmatched.length, premature: early.size, duplicate: dup.size, headsNotNearDrop: heads.filter(x => !near(x)).length,
    unmatchedAt: unmatched.map(x => new Date(x.t).toISOString()) };
}
const med = v => { const s = v.filter(x => x != null).sort((a, b) => a - b); return s.length ? s[s.length >> 1] : null; };
const pct = (v, q) => { const s = v.filter(x => x != null).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * q))] : null; };
const report = { split: SPLIT, schedule: SCHED === 'shared' ? 'shared (identical for every engine; the production schedule)' : 'engine-specific heat (v4.2 harness; reported separately)',
  expiry: 'pushed only while poll time < message time + TTL (matches the worker)', messages: msgs.length, drops: drops.length, days: Math.round(days), seeds: SEEDS,
  notes: ['Every labelled release in the split is counted; the historical data has no record of Watcher outages, so outage coverage is not modelled here (the shadow run reports real coverage gaps).',
    'Discord chat evidence is not store verification: a matched LIVE means the chat said so, not that the store page was checked.',
    'End-to-end delay = push time after the latest plausible release time + assumed provider latency 0.1-3 s + display 0-2 s (a range, not a measurement).'],
  engines: {} };
const dist = v => { const s = v.filter(x => x != null).sort((a, b) => a - b); return s.length ? { min: s[0], median: s[s.length >> 1], max: s[s.length - 1] } : null; };
for (const [name, E] of Object.entries(ENGINES).filter(([n]) => !ONLY || ONLY.split(',').includes(n))) {
  const runs = Array.from({ length: SEEDS }, (_, k) => score(sim(E, 1000 + k)));
  const c = key => med(runs.map(r => r.per.filter(x => x[key]).length));
  const delays = runs.flatMap(r => r.per.map(x => x.sinceEnd)), est = runs.flatMap(r => r.per.map(x => x.sinceEstimate));
  report.engines[name] = {
    matched: c('matched'), timely15: c('t15'), timely30: c('t30'), timely60: c('t60'), timely120: c('t120'),
    premature: med(runs.map(r => r.premature)), duplicate: med(runs.map(r => r.duplicate)), unmatchedLive: med(runs.map(r => r.unmatched)),
    falseLivePer100Days: +(100 * med(runs.map(r => r.unmatched)) / days).toFixed(2),
    precision: (() => { const m = c('matched'), u = med(runs.map(r => r.unmatched + r.premature + r.duplicate)); return m + u ? +(m / (m + u)).toFixed(3) : null; })(),
    delayAfterLatestPlausibleS: { median: med(delays), p90: pct(delays, .9), max: pct(delays, 1) }, delayAfterEstimateS: { median: med(est), p90: pct(est, .9) },
    delayAfterEarliestPlausibleS: (() => { const v = runs.flatMap(r => r.per.map(x => x.sinceStart)); return { median: med(v), p90: pct(v, .9), max: pct(v, 1) }; })(),
    sourceLagS: (() => { const v = runs.flatMap(r => r.per.map(x => x.sourceLag)); return { median: med(v), p90: pct(v, .9), max: pct(v, 1) }; })(),
    endToEndAfterLatestPlausibleS: { median: med(delays) == null ? null : [+(med(delays) + 0.1).toFixed(1), +(med(delays) + 5).toFixed(1)], p90: pct(delays, .9) == null ? null : [+(pct(delays, .9) + 0.1).toFixed(1), +(pct(delays, .9) + 5).toFixed(1)] },
    within60sOfLatestPlausible: c('t60') + '/' + drops.length,
    earlyWarnings: c('headsEarly'), headsNotNearDrop: med(runs.map(r => r.headsNotNearDrop)),
    incomingNearDrop: c('incomingNear'), incomingNotNearDrop: med(runs.map(r => r.incomingNotNearDrop)),
    firstAlertOfAnyKindAfterLatestPlausibleS: { median: med(runs.flatMap(r => r.per.map(x => x.firstAnyAlertSinceEnd))) },
    perSeed: { matched: dist(runs.map(r => r.per.filter(x => x.matched).length)), timely60: dist(runs.map(r => r.per.filter(x => x.t60).length)), timely120: dist(runs.map(r => r.per.filter(x => x.t120).length)),
      unmatchedLive: dist(runs.map(r => r.unmatched)), premature: dist(runs.map(r => r.premature)), duplicate: dist(runs.map(r => r.duplicate)),
      medianDelayS: dist(runs.map(r => med(r.per.map(x => x.sinceEnd)))) },
    perDropAcrossSeeds: drops.map((d, i) => ({ id: d.id, matchedSeeds: runs.filter(r => r.per[i].matched).length, timely60Seeds: runs.filter(r => r.per[i].t60).length, delayS: dist(runs.map(r => r.per[i].sinceEnd)) })),
    perDropSeed1000: runs[0].per, unmatchedSeed1000: runs[0].unmatchedAt,
  };
}
console.log(JSON.stringify(report, null, 1));
