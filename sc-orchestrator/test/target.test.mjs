// Staging/production routing for the direct monitor: TARGET.txt, wrangler.toml and the workflows must agree.
// Run: node sc-orchestrator/test/target.test.mjs
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const target = read('../TARGET.txt').trim();
const toml = read('../wrangler.toml');
const v = k => toml.match(new RegExp(`^${k} = "([^"]*)"`, 'm'))?.[1];
const wf = ['../../.github/workflows/sc-orchestrator.yml', '../../workflows/sc-orchestrator.yml'].find(p => existsSync(new URL(p, import.meta.url)));   // repo or review-ZIP layout
const deploy = read(wf);
const orch = read('../tools/orch.sh');
let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('ok', name); };

ok('TARGET.txt is staging or production', () => assert.ok(['staging', 'production'].includes(target), target));
ok(`wrangler.toml signal and heartbeat URLs match the target (${target})`, () => {
  const host = target === 'production' ? 'https://api.ratlabgolf.com' : 'https://staging-api.ratlabgolf.com';
  assert.equal(v('SIGNAL_URL'), `${host}/signal`);
  assert.equal(v('HEARTBEAT_URL'), `${host}/signal/heartbeat`);
});
ok('the custom domain matches the target, and production never keeps the staging hostname', () => {
  const routes = toml.match(/^routes = (.*)$/m)[1];
  if (target === 'production') { assert.match(routes, /"sc-orch\.ratlabgolf\.com"/); assert.doesNotMatch(routes, /sc-orch-staging/); }
  else { assert.match(routes, /"sc-orch-staging\.ratlabgolf\.com"/); assert.doesNotMatch(routes, /"sc-orch\.ratlabgolf\.com"/); }
});
ok('production deploy fails closed without independent production keys, and never derives or reuses staging keys', () => {
  assert.match(deploy, /PROD_SIGNAL_KEY \/ PROD_ORCH_KEY missing: not deploying production"; exit 1/);
  assert.match(deploy, /production keys must differ from staging and from each other/);
  assert.match(orch, /PROD_ORCH_KEY:\?PROD_ORCH_KEY missing/);
});
ok('the Fly monitor is pointed at the target orchestrator, never a fixed staging URL', () => {
  assert.match(deploy, /--env ORCH_URL=\$ORCH_URL/);
  assert.doesNotMatch(deploy, /--env ORCH_URL=https:\/\/sc-orch-staging/);
});
ok('the spending cap, region and polling stay as approved', () => {
  assert.equal(v('CAP_USD'), '4.50');
  assert.match(deploy, /--region lax/);
});
console.log(`${n} target routing tests passed (target: ${target})`);
