// Drop Watch V4.3 load test (GPT round 4, R4-3 and answer 2): 1, 10, 100 and 1,000 simulated subscribers.
// Offline. The REAL Watcher code runs on the shared rig storage with a REAL clock, driven by an alarm scheduler that behaves
// like a Durable Object's (one alarm slot, handlers never overlap, a handler that runs long delays the next one).
// Push providers and Discord are fakes with latency; each send still does the real Web Push encryption and VAPID signing.
//
//   node test/load.v43.mjs [--scale 5] [--json out.json] [--sizes 1,10,100,1000] [--profiles normal,slow]
//
// Time is compressed by --scale (default 5): every latency, deadline, poll interval, delivery slice and alert lifetime is
// divided by it; results are reported back in real-equivalent seconds. Not scaled (so these results are conservative):
// CPU work (encryption, JSON, storage copies), the retry back-off (3/10/30 s) and the owner repeat interval (10 s).
import { performance } from 'node:perf_hooks';
import fs from 'node:fs';
import { rig, addSub, users, K, PUSH_HOST } from './rig.mjs';

const args = process.argv.slice(2), opt = (k, d) => (args.includes('--' + k) ? args[args.indexOf('--' + k) + 1] : d);
const SCALE = Number(opt('scale', 5)), SIZES = opt('sizes', '1,10,100,1000').split(',').map(Number), PROFILES = opt('profiles', 'normal,slow').split(',');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rnd = (a, b) => a + Math.random() * (b - a);
const PROFILE = {
  // Typical: FCM/APNs/Mozilla accept in roughly 80-250 ms
  normal: { lat: () => rnd(80, 250), hang: 0, err500: 0 },
  // Degraded provider: 1-3 s per request, 2% never answer (cut off by the 8 s send deadline), 2% answer 500
  slow: { lat: () => rnd(1000, 3000), hang: 0.02, err500: 0.02 },
};
const CAP = 100;   // MEMBER_DEVICE_CAP default (V4.3.1)
const TTL_MS = 180000, POLL_MS = 10000, DISCORD_MS = () => rnd(100, 300);

async function scenario(n, profileName) {
  const P = PROFILE[profileName];
  const r = rig({ env: { SEND_DEADLINE_MS: String(8000 / SCALE), DISCORD_DEADLINE_MS: String(10000 / SCALE), POLL_BUDGET_MS: String(25000 / SCALE),
    DELIVERY_SLICE_MS: String(5000 / SCALE), POLL_INTERVAL_MS: String(POLL_MS / SCALE) } });
  r.restore();                                                                  // real clock from here on
  const w = r.w, s = w.s;
  // Storage instrumentation: bytes written per key and the largest value
  const stat = { puts: 0, bytes: 0, maxValue: 0, maxKey: '' };
  const put0 = s.put;
  s.put = async (k, v) => {
    const entries = typeof k === 'object' ? Object.entries(k) : [[k, v]];
    for (const [kk, vv] of entries) { const b = JSON.stringify(vv ?? null).length; stat.puts++; stat.bytes += b; if (b > stat.maxValue) { stat.maxValue = b; stat.maxKey = kk; } }
    return put0(k, v);
  };
  // Durable-Object-like alarm: one slot; handlers never overlap.
  let alarmAt = null; s.getAlarm = async () => alarmAt; s.setAlarm = async t => { alarmAt = t; };
  // Fake Discord with latency (a quiet channel, so every poll is a real round trip)
  const d0 = w.discord; let discordCalls = 0; const pollStarts = [];
  w.discord = async (p, b) => { discordCalls++; await sleep(DISCORD_MS() / SCALE); return d0(p, b); };
  const fn0 = w.fetchNew.bind(w); w.fetchNew = async (...a) => { pollStarts.push(performance.now()); return fn0(...a); };
  // Fake providers with latency, hangs and errors; at most 6 requests wait for headers at once (Workers limit)
  const accepted = new Map(), sends = []; let open = 0, maxOpen = 0;
  w.fetchImpl = async (url, init = {}) => {
    const host = String(url).split('/')[2];
    if (!PUSH_HOST(host)) throw new Error('unexpected egress ' + host);
    open++; maxOpen = Math.max(maxOpen, open);
    try {
      const t = performance.now(); sends.push({ url, t });
      if (Math.random() < P.hang) await new Promise((_, rej) => init.signal && init.signal.addEventListener('abort', () => rej(new Error('aborted'))));
      await sleep(P.lat() / SCALE);
      if (Math.random() < P.err500) return { status: 500, ok: false, headers: { get: () => null } };
      accepted.set(url, (accepted.get(url) || 0) + 1); if (!accepted.firstAt) accepted.firstAt = performance.now();
      if (!accepted.times) accepted.times = []; accepted.times.push(performance.now());
      return { status: 201, ok: true, headers: { get: () => null } };
    } finally { open--; }
  };
  // Subscribers: 1 owner + (n - 1) approved members
  await s.put(K('schema'), { v: 42 }); await s.put(K('cursors'), { main: '1' });
  const list = Array.from({ length: Math.max(0, n - 1) }, (_, i) => ['m' + i, true]); await users(r, list);
  await addSub(r, 'ratlab', true); for (const [u] of list) await addSub(r, u);
  // Warm up: two polls so the cadence is established
  await s.put(K('nextPoll'), 0); alarmAt = Date.now();
  const handlers = [];
  const runAlarm = async () => { const t = performance.now(); const late = Date.now() - alarmAt; alarmAt = null; await w.alarm(); handlers.push({ ms: performance.now() - t, late }); };
  for (let i = 0; i < 2; i++) { while (alarmAt == null || Date.now() < alarmAt) await sleep(2); await runAlarm(); }
  // The alert
  const created = Date.now(), t0 = performance.now(), ttl = TTL_MS / SCALE;
  await w.enqueue({ id: 'load:live', kind: 'live', level: 'live', title: 'Live', body: 'load', episode: 'e', audience: 'members', created, at: created, expires: created + ttl });
  await w.wake(Date.now());
  const cpu0 = process.cpuUsage(), pollsBefore = pollStarts.length, h0 = handlers.length;
  const until = t0 + ttl + 20000 / SCALE;
  while (performance.now() < until) {
    if (alarmAt != null && Date.now() >= alarmAt) await runAlarm(); else await sleep(2);
    const j = (await s.get(K('journal'))) || [];
    if (j.some(x => x.id === 'load:live') && performance.now() > t0 + 2 * POLL_MS / SCALE) break;
  }
  const cpu = process.cpuUsage(cpu0);
  const j = ((await s.get(K('journal'))) || []).find(x => x.id === 'load:live');
  const ob = ((await s.get(K('outbox'))) || []).find(x => x.id === 'load:live');
  const counts = j ? j.counts : ob ? Object.values(ob.del).reduce((c, d) => (c[d.state] = (c[d.state] || 0) + 1, c), {}) : {};
  const times = (accepted.times || []).map(t => (t - t0) * SCALE / 1000).sort((a, b) => a - b);
  const q = f => (times.length ? +times[Math.min(times.length - 1, Math.floor(times.length * f))].toFixed(1) : null);
  const starts = pollStarts.slice(pollsBefore - 1), gaps = starts.slice(1).map((t, i) => (t - starts[i]) * SCALE / 1000);
  const hs = handlers.slice(h0);
  const ownerSub = ((await s.get('subs')) || []).find(x => x.owner);
  const ownerAt = sends.find(x => x.url === (ownerSub && ownerSub.endpoint));
  return {
    subscribers: n, profile: profileName,
    devicesAccepted: [...accepted.keys()].length, acceptedOfDevices: `${[...accepted.keys()].length}/${n}`,
    providerRequests: sends.length, duplicateAcceptances: [...accepted.values()].filter(x => x > 1).length,
    outcome: counts, expiryLosses: counts.expired || 0,
    ownerFirstSendS: ownerAt ? +((ownerAt.t - t0) * SCALE / 1000).toFixed(2) : null,
    deliveredS: { p50: q(0.5), p95: q(0.95), max: q(1) }, alertLifetimeS: TTL_MS / 1000,
    pollCadence: { configuredS: POLL_MS / 1000, pollsDuringDelivery: Math.max(0, starts.length - 1), maxGapS: gaps.length ? +Math.max(...gaps).toFixed(1) : null, medianGapS: gaps.length ? +gaps.sort((a, b) => a - b)[gaps.length >> 1].toFixed(1) : null },
    alarm: { handlers: hs.length, maxHandlerS: hs.length ? +(Math.max(...hs.map(h => h.ms)) * SCALE / 1000).toFixed(1) : null, maxLateS: hs.length ? +(Math.max(...hs.map(h => h.late)) * SCALE / 1000).toFixed(1) : null },
    maxConcurrentProviderRequests: maxOpen,
    storage: { writes: stat.puts, mbWritten: +(stat.bytes / 1e6).toFixed(1), largestValueKB: +(stat.maxValue / 1024).toFixed(1), largestKey: stat.maxKey },
    cpuSeconds: +((cpu.user + cpu.system) / 1e6).toFixed(2),
  };
}

const results = [];
for (const prof of PROFILES) for (const n of SIZES) {
  const t = performance.now(); const res = await scenario(n, prof); res.wallS = +((performance.now() - t) / 1000).toFixed(1); results.push(res);
  console.log(`${prof.padEnd(6)} n=${String(n).padStart(4)}  accepted ${res.acceptedOfDevices.padStart(9)}  expired ${String(res.expiryLosses).padStart(4)}  owner first ${res.ownerFirstSendS}s  delivered p50/p95/max ${res.deliveredS.p50}/${res.deliveredS.p95}/${res.deliveredS.max}s  polls ${res.pollCadence.pollsDuringDelivery} (max gap ${res.pollCadence.maxGapS}s / ${res.pollCadence.configuredS}s)  alarm max ${res.alarm.maxHandlerS}s  largest value ${res.storage.largestValueKB} KB  writes ${res.storage.mbWritten} MB  cpu ${res.cpuSeconds}s`);
}
// Pass criteria (printed as PASS/FAIL lines so run-all can gate on them)
const pass = (name, ok, why) => console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '\n     ' + why));
for (const x of results) {
  const tag = `${x.profile} n=${x.subscribers}`;
  pass(`${tag}: polling cadence held during delivery (max gap <= 2x interval + one poll budget)`, x.pollCadence.maxGapS == null || x.pollCadence.maxGapS <= 2 * x.pollCadence.configuredS + 25, JSON.stringify(x.pollCadence));
  pass(`${tag}: alarm handler bounded (<= poll budget 25 s + send deadline 8 s + 5 s)`, x.alarm.maxHandlerS == null || x.alarm.maxHandlerS <= 38, JSON.stringify(x.alarm));
  pass(`${tag}: owner device served first (within 5 s)`, x.ownerFirstSendS != null && x.ownerFirstSendS <= 5, String(x.ownerFirstSendS));
  pass(`${tag}: never more than 6 provider requests open at once`, x.maxConcurrentProviderRequests <= 6, String(x.maxConcurrentProviderRequests));
  // V4.3.1 capacity gate (default MEMBER_DEVICE_CAP 100 member devices = 101 with the owner):
  //  within the cap: every device, both profiles, before expiry, p95 under half the alert's 3-minute life;
  //  over the cap: members mode is held at owner-only, so exactly the owner device is served and nobody expires.
  if (x.subscribers - 1 <= CAP) {
    pass(`${tag}: within the cap, every device accepted before expiry, none lost`, x.devicesAccepted === x.subscribers && x.expiryLosses === 0, JSON.stringify(x.outcome));
    pass(`${tag}: within the cap, p95 delivery <= 90 s`, x.deliveredS.p95 != null && x.deliveredS.p95 <= 90, JSON.stringify(x.deliveredS));
  } else {
    pass(`${tag}: over the cap, members are held (owner device only, no partial member fan-out)`, x.devicesAccepted === 1 && x.expiryLosses === 0, JSON.stringify({ accepted: x.devicesAccepted, outcome: x.outcome }));
  }
}
if (opt('json', null)) fs.writeFileSync(opt('json'), JSON.stringify({ scale: SCALE, note: 'times are real-equivalent seconds; CPU, retry back-off and owner repeat interval are not scaled', results }, null, 1));
console.log(`\nload test done`);
