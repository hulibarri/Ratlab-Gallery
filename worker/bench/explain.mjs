// Dev-only debugging: print each v4 alert with the evidence messages that produced it.
//   node worker/bench/explain.mjs <messages.ndjson.gz> --from ISO --to ISO
import fs from 'node:fs'; import zlib from 'node:zlib'; import * as V4 from '../src/engine.js';
const [, , f, ...rest] = process.argv; const opt = (k, d) => { const i = rest.indexOf('--' + k); return i >= 0 ? rest[i + 1] : d; };
const lo = Date.parse(opt('from', '2025-12-28T08:00:00Z')), hi = Date.parse(opt('to', '2026-07-01T07:00:00Z'));
if (hi > Date.parse('2026-07-01T07:00:00Z')) { console.error('explain is for the dev period only'); process.exit(2); }
const msgs = zlib.gunzipSync(fs.readFileSync(f)).toString().trim().split('\n').map(JSON.parse).filter(m => m.ts >= lo && m.ts < hi).sort((a, b) => a.ts - b.ts);
const st = V4.newState(); const recent = [];
for (const m of msgs) {
  const r = V4.step(st, { id: m.id, t: m.ts, a: m.a, c: m.c, mode: 'chat', fresh: true });
  if (r.k && ['confirm', 'purchase', 'weak', 'slow'].includes(r.k.cls)) recent.push({ ...m, cls: r.k.cls });
  while (recent.length && m.ts - recent[0].ts > 300000) recent.shift();
  for (const a of r.alerts) { console.log(`\n${a.kind.toUpperCase()} ${m.pt}  ${a.reason}`); for (const e of recent) console.log(`   ${e.pt.slice(15)} ${e.a} [${e.cls}] ${e.c.slice(0, 70)}`); }
}
