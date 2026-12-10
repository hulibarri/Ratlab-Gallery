// Runs every Drop Watch suite and checks each against its expected result. Offline; no secrets.
//   node test/run-all.mjs                 all regression suites + workerd (if miniflare is installed) + config policy
//   node test/run-all.mjs --with-load     also the 1 / 10 / 100 / 1,000-subscriber load test
//   node test/run-all.mjs --out <dir>     also write each suite's full output to <dir>/<suite>.txt
// GPT's files (gpt-round2/3/4) run byte-for-byte unchanged; test-env.mjs supplies the V4.3 settings they predate.
// gpt-round2 is expected to be 7/8: its "provider acceptance followed by failed storage write" test asserts the V4 journal
// key, which V4.1 replaced by design (accepted by GPT in round 3). v4.test.mjs (the original V4 suite) is superseded by
// gpt-round2 + v41 and is not run.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url)), root = path.resolve(dir, '..');
const args = process.argv.slice(2), outDir = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
let hasMiniflare = true; try { await import('miniflare'); } catch (_) { hasMiniflare = false; }
const suites = [
  { name: 'gpt-round2', file: 'gpt-round2.test.mjs', expectFail: ['provider acceptance followed by failed storage write is not blindly resent'] },
  { name: 'gpt-round3', file: 'gpt-round3.test.mjs' },
  { name: 'gpt-round4', file: 'gpt-round4.test.mjs' },
  { name: 'gpt-round5', file: 'gpt-round5.test.mjs' },
  { name: 'v431', file: 'v431.test.mjs' },
  { name: 'v432', file: 'v432.test.mjs' },
  { name: 'v41', file: 'v41.test.mjs' },
  { name: 'v42', file: 'v42.test.mjs' },
  { name: 'v43', file: 'v43.test.mjs' },
  { name: 'config-policy', file: 'config-policy.test.mjs' },
  { name: 'combined', file: 'combined.test.mjs' },
  { name: 'discovery', file: 'discovery.test.mjs' },
  { name: 'lottery', file: 'lottery.test.mjs' },   // v4.4 Wednesday Gallery lottery + notification preferences
  { name: 'gpt-lottery', file: 'gpt-lottery-integration.mjs' },   // GPT's lottery review file, unchanged
  { name: 'gpt-lottery-rev2', file: 'gpt-lottery-rev2.mjs' },     // GPT's rev 2 review file, unchanged
  { name: 'routing', file: 'routing.test.mjs' },
  { name: 'gpt-production-final', file: 'gpt-production-final.mjs' },
  { name: 'gpt-rev3-held', file: 'gpt-rev3-held-warning.mjs', exitOnly: true },   // GPT's file, unchanged; prints JSON, passes by exit code
  { name: 'gpt-first-sighting', file: 'gpt-first-sighting.mjs' },   // GPT's file (lottery rev 3 review), unchanged
  { name: 'seed', file: 'seed.test.mjs' },
  { name: 'held-phase', file: 'held-phase.test.mjs' },
  { name: 'onboarding', file: 'onboarding.test.mjs' },
  { name: 'onboarding-ui', file: 'onboarding-ui.test.mjs' },
  { name: 'sc-merger', file: 'sc-merger/merger.test.mjs' },   // the inventory thread's merger tests, verbatim, against src/merge.js
  { name: 'sc-merger-gpt', file: 'sc-merger/gpt-regression.mjs' },
  { name: 'sw-reminders', file: 'sw-reminders.test.mjs' },
  { name: 'gpt-phase2', file: 'gpt-phase2/reminder-regression.mjs', args: ['../sw.js'] },   // GPT's file, unchanged; takes the sw.js path
  ...(hasMiniflare ? [{ name: 'workerd', file: 'workerd.integration.mjs' }] : []),
  ...(args.includes('--with-load') ? [{ name: 'load', file: 'load.v43.mjs' }] : []),
];
if (outDir) fs.mkdirSync(outDir, { recursive: true });
let bad = 0; const summary = [];
for (const s of suites) {
  const r = spawnSync(process.execPath, ['--import', './test/test-env.mjs', 'test/' + s.file, ...(s.args || [])], { cwd: root, encoding: 'utf8', timeout: 20 * 60000 });
  const out = (r.stdout || '') + (r.stderr || '');
  if (outDir) fs.writeFileSync(path.join(outDir, s.name + '.txt'), out);
  const fails = [...out.matchAll(/^FAIL (.+)$/gm)].map(m => m[1].trim()), passes = s.exitOnly ? (r.status === 0 ? 1 : 0) : (out.match(/^PASS /gm) || []).length;
  const unexpected = fails.filter(f => !(s.expectFail || []).includes(f)), missing = (s.expectFail || []).filter(f => !fails.includes(f));
  const ok = unexpected.length === 0 && (r.status === 0 || fails.length > 0) && passes > 0;
  if (!ok) bad++;
  const line = `${ok ? 'OK  ' : 'BAD '} ${s.name.padEnd(14)} ${passes} passed, ${fails.length} failed${s.expectFail ? ` (expected ${s.expectFail.length})` : ''}${missing.length ? ' [an expected failure now passes]' : ''}`;
  summary.push(line); console.log(line);
  for (const f of unexpected) console.log('       unexpected FAIL: ' + f);
  if (!ok && !fails.length) console.log(out.split('\n').slice(-15).join('\n'));
}
if (!hasMiniflare) console.log('NOTE workerd suite skipped: run `npm install` in worker/ to include the real Durable Object runtime tests.');
if (outDir) fs.writeFileSync(path.join(outDir, 'SUMMARY.txt'), summary.join('\n') + '\n');
process.exit(bad ? 1 : 0);
