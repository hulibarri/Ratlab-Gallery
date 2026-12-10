// Drop Watch V4.3 deployment policy (GPT round 4, R4-8 and R4-7). Reads the CHECKED-IN wrangler.toml and GitHub workflows
// and validates every deployment's variables through the same loadConfig() the worker uses. No network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { loadConfig, PROD_API } from '../src/config.js';
import { test, done } from './rig.mjs';

delete globalThis.DROPWATCH_TEST_ENV;                     // policy checks see ONLY what the files set
const root = new URL('../../', import.meta.url);
// Repository layout (.github/workflows) or review-package layout (01-source/workflows)
const WF = fs.existsSync(new URL('.github/workflows/', root)) ? '.github/workflows/' : 'workflows/';
const read = p => fs.readFileSync(new URL(p.replace(/^\.github\/workflows\//, WF), root), 'utf8');
const toml = read('worker/wrangler.toml');

// Minimal TOML reader for this file: [section] / [[array]] headers and `key = "string"` or `key = [...]`/bool lines.
function sections(src) {
  const out = { '': {} }; let cur = '';
  for (const raw of src.split('\n')) {
    const line = raw.replace(/\s+#.*$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const h = line.match(/^\[\[?([^\]]+)\]\]?$/); if (h) { cur = h[1].trim(); out[cur] = out[cur] || {}; continue; }
    const kv = line.match(/^([A-Za-z_][\w]*)\s*=\s*(.+)$/); if (!kv) continue;
    let v = kv[2].trim(); if (/^".*"$/.test(v)) v = v.slice(1, -1); else if (v === 'true' || v === 'false') v = v === 'true';
    out[cur][kv[1]] = v;
  }
  return out;
}
const S = sections(toml);
const vars = { production: S.vars, staging: S['env.staging.vars'], shadow: S['env.shadow.vars'] };

await test('R4-8 production defaults as checked in: candidate A, dispatch disabled, delivery off, history/restore off, ntfy retired', async () => {
  const v = vars.production;
  assert.equal(v.ENGINE_CANDIDATE, 'A'); assert.equal(v.DISPATCH_ENABLED, '0'); assert.equal(v.DELIVERY_MODE, 'off'); assert.equal(v.MEMBER_DELIVERY_APPROVED, '');
  assert.ok(!('NTFY_ENABLED' in v) && !('NTFY_SHARE_WITH_MEMBERS' in v), 'ntfy retired: no settings'); assert.equal(v.HISTORY_ENABLED, '0'); assert.equal(v.ALLOW_RESTORE, '0'); assert.equal(v.DISCORD_AUTH_MODE, 'bot'); assert.equal(v.ALLOW_PERSONAL_TOKEN, '0');
  const c = loadConfig(v); assert.equal(c.ok, true, c.errors.join('; ')); assert.equal(c.deployEnv, 'production'); assert.equal(c.mode, 'off'); assert.equal(c.apiOrigin, PROD_API);
});
await test('R4-7 staging is isolated: own worker name, no production route or origin, owner-only, validated', async () => {
  const v = vars.staging, top = S[''];
  assert.notEqual(S['env.staging'].name, top.name); assert.notEqual(S['env.staging'].name, S['env.shadow'].name);
  assert.ok(!/"api\.ratlabgolf\.com"/.test(S['env.staging'].routes || ''), 'no production route'); assert.match(S['env.staging'].routes, /staging-api\.ratlabgolf\.com/);
  const c = loadConfig(v); assert.equal(c.ok, true, c.errors.join('; ')); assert.equal(c.deployEnv, 'staging'); assert.equal(c.mode, 'owner');
  assert.ok(!/(^|\/\/)(api|gallery)\.ratlabgolf\.com/.test(c.apiOrigin)); assert.ok(c.siteOrigins.every(o => !/gallery\.ratlabgolf|\/\/ratlabgolf|github\.io/.test(o)));
  assert.equal(v.ENGINE_CANDIDATE, 'A'); assert.ok(!('NTFY_ENABLED' in v));
});
await test('shadow cannot send: no routes, dispatch off, mode off', async () => {
  assert.equal(S['env.shadow'].routes, '[]'); assert.equal(vars.shadow.SHADOW, '1'); assert.equal(vars.shadow.DISPATCH_ENABLED, '0');
  assert.equal(loadConfig(vars.shadow).mode, 'off');
});
await test('every [vars] table names only known settings (no secrets in the file)', async () => {
  const known = new Set(['OWNER_REPEATS', 'EMAIL_FROM', 'COMBINED_ALERTS', 'ORCH_URL', 'OWNER_REPEAT_S', 'OWNER_REPEAT_MAX', 'DEPLOY_ENV', 'PUBLIC_API_ORIGIN', 'SITE_ORIGINS', 'DELIVERY_MODE', 'MEMBER_DELIVERY_APPROVED', 'WATCH_CHANNELS', 'DISCORD_AUTH_MODE', 'ALLOW_PERSONAL_TOKEN',
    'AUTHORIZED_SOURCES', 'ENGINE_CANDIDATE', 'INCOMING_ALERTS', 'DISPATCH_ENABLED', 'HISTORY_ENABLED', 'ALLOW_RESTORE', 'MEMBER_DEVICE_CAP', 'DISCORD_SOURCE', 'SHADOW']);
  for (const [n, v] of Object.entries(vars)) for (const k of Object.keys(v)) assert.ok(known.has(k), `${n}: unexpected var ${k}`);
  // Dec 2026: combined alerts in staging and production (Vincent's production readiness request), never in shadow; a
  // production orchestrator URL is never the staging one.
  assert.notEqual((vars.shadow || {}).COMBINED_ALERTS, '1', 'shadow never sends');
  assert.ok(!/staging/.test((vars.production || {}).ORCH_URL || ''), 'production never wakes the staging orchestrator');
  assert.ok(!/^\s*(DISCORD_TOKEN|DISCORD_BOT_TOKEN|OWNER_PASSWORD|BACKUP_KEY|NTFY_TOPIC|SHADOW_READ_TOKEN|DISCORD_CHANNEL_ID)\s*=/m.test(toml), 'no secret assignments');
});
await test('R4-8 production workflow: manual only, exact commit from main, approval environment, tests before deploy', async () => {
  const w = read('.github/workflows/deploy-worker.yml');
  const on = w.slice(w.indexOf('\non:'), w.indexOf('\npermissions:'));
  assert.ok(!/\bpush:|pull_request|schedule:|workflow_run/.test(on), 'no automatic trigger'); assert.match(on, /workflow_dispatch:/);
  assert.match(w, /environment: production/); assert.match(w, /"\$WANT" = "\$GITHUB_SHA"/); assert.match(w, /refs\/heads\/main/); assert.match(w, /deploy production/);
  assert.ok(w.indexOf('node test/run-all.mjs') > 0 && w.indexOf('node test/run-all.mjs') < w.indexOf('wrangler@4 deploy'), 'tests run before the deploy step');
  assert.match(w, /COMMIT: \$\{\{ inputs\.commit \}\}/); assert.match(w, /BUILD_COMMIT:"\$COMMIT"/);
  // Dec 2026: delivery and Discord source are explicit choices; members needs the written approval; the personal-token
  // option keeps the token already stored in the worker and never reads it from GitHub.
  assert.match(w, /options: \[owner, members\]/); assert.match(w, /options: \[personal, followed, none\]/); assert.match(w, /members needs your written approval/);
  assert.match(w, /options: \[held, 'on'\]/, 'first deploy can hold sending; "on" quoted so YAML keeps it a string');
  // Dec 9 08:0x: a bare on in a choice list is YAML boolean true, so GitHub refused sending=on. Every choice must be a plain string.
  for (const m of w.matchAll(/options: \[([^\]]*)\]/g)) for (const o of m[1].split(',').map(x => x.trim())) assert.ok(!/^(on|off|yes|no|true|false|y|n)$/i.test(o), 'unquoted YAML boolean in choices: ' + o); assert.match(w, /is-ancestor "\$WANT" "\$GITHUB_SHA"/, 'rollback only to an earlier commit of main');
  assert.match(w, /is not a V4 build/, 'default rollback never deploys V3');
  const v3 = read('.github/workflows/rollback-v3.yml'); assert.match(v3, /LAST RESORT/); assert.match(v3, /environment: production/); assert.ok(!/\bpush:/.test(v3));
  // Dec 9 2026 (Vincent): ntfy retired. No ntfy input or setting; the deploy deletes the old topic secret, after the
  // secrets step; the V3 last resort does not restore it.
  assert.ok(!/inputs\.ntfy|NTFY_ENABLED/.test(w), 'no ntfy option'); assert.match(w, /secret delete NTFY_TOPIC/);
  assert.ok(w.indexOf('secret delete NTFY_TOPIC') > w.indexOf('secret bulk'), 'retired after secrets are stored');
  assert.match(w, /secret list --format json\)" \|\| \{ echo "secret list FAILED"; exit 1; \}/, 'a failed listing stops the deploy'); assert.match(w, /VERIFIED: NTFY_TOPIC is not stored/, 're-listed after deletion'); assert.ok(!/NTFY_TOPIC:/.test(v3), 'V3 rollback never sets the topic');
  assert.ok(!/secrets\.DISCORD_TOKEN\b/.test(w), 'never the old repo-level DISCORD_TOKEN (the personal token)'); assert.ok(!/--env (staging|shadow)/.test(w));
});
await test('staging and shadow workflows: manual only, own approval environment, own secret names, never production', async () => {
  for (const [file, env] of [['deploy-worker-shadow.yml', 'shadow']]) {
    const w = read('.github/workflows/' + file), on = w.slice(w.indexOf('\non:'), w.indexOf('\npermissions:'));
    assert.ok(!/\bpush:|pull_request|schedule:|workflow_run/.test(on), file); assert.match(w, new RegExp('environment: ' + env));
    assert.match(w, new RegExp('command: deploy --env ' + env)); assert.match(w, /"\$WANT" = "\$GITHUB_SHA"/);
    const secrets = [...w.matchAll(/secrets\.([A-Z_]+)/g)].map(m => m[1]).filter(n => !n.startsWith('CLOUDFLARE_'));
    assert.ok(secrets.every(n => n.startsWith(env.toUpperCase() + '_')), file + ': ' + secrets.join(','));
  }
});
// V4.3.2 (round 7): staging starts by a manual run OR a push to the dedicated staging-deploy branches (never main), so the
// live GitHub Pages site and the production worker are never rebuilt by a staging deploy.
const stagingPushOnly = on => { const m = on.match(/push:\s*\n\s*branches:\s*\[([^\]]*)\]/); return !!m && m[1].split(',').map(x => x.trim()).every(b => /^staging-deploy(-owner-alerts|-discord-observe|-discord-owner-alerts)?$/.test(b)); };
await test('V4.3.2 staging workflow: manual or staging-deploy branch only, staging environment, full tests first, staging targets only, no production Discord token', async () => {
  const w = read('.github/workflows/staging.yml'), on = w.slice(w.indexOf('\non:'), w.indexOf('\npermissions:'));
  assert.ok(!/pull_request|schedule:|workflow_run/.test(on)); assert.ok(stagingPushOnly(on), 'push only to staging-deploy branches'); assert.match(w, /environment: staging/);
  assert.match(w, /Staging never deploys from main/); const send = (w.match(/SENDING: \$\{\{([^\n]+)\}\}/) || [])[1] || '', src = (w.match(/WANT_SOURCE: \$\{\{([^\n]+)\}\}/) || [])[1] || '';
  const obs = (w.match(/OBSERVE: \$\{\{([^\n]+)\}\}/) || [])[1] || '';
  assert.match(obs, /'staging-deploy-discord-observe' && '1'/, 'observe branch: Discord sends nothing (DISCORD_OBSERVE=1)'); assert.match(w, /--var DISCORD_OBSERVE:\$\{\{ steps\.cfg\.outputs\.observe \}\}/); assert.match(send, /'test-only'/);
  assert.match(src, /'synthetic'/); for (const b of src.match(/staging-deploy[a-z-]*/g) || []) assert.match(b, /^staging-deploy-discord-/, 'live Discord only from discord-* branches');
  assert.match(w, /deploy --env staging/); assert.ok(!/deploy --env (production|shadow)|wrangler@4 deploy\s*$/m.test(w));
  assert.ok(w.indexOf('run-all.mjs --with-load') > 0 && w.indexOf('run-all.mjs --with-load') < w.indexOf('wrangler@4 deploy'), 'full suite before deploying');
  assert.match(w, /--project-name=ratlab-gallery-staging /);
  const secrets = [...w.matchAll(/secrets\.([A-Z_]+)/g)].map(m => m[1]).filter(n => !n.startsWith('CLOUDFLARE_'));
  assert.ok(secrets.every(n => n.startsWith('STAGING_') || n === 'OWNER_PASSWORD'), secrets.join(','));   // owner sign-in may reuse the owner password
  assert.ok(!/secrets\.DISCORD_TOKEN\b/.test(w));
});
await test('no workflow deploys the worker automatically', async () => {
  for (const f of fs.readdirSync(new URL(WF, root))) {
    const w = read('.github/workflows/' + f);
    if (!/wrangler-action|wrangler deploy/.test(w) || /pages deploy/.test(w)) continue;
    const on = w.slice(w.indexOf('\non:'), w.indexOf('\npermissions:') > 0 ? w.indexOf('\npermissions:') : w.indexOf('\njobs:'));
    assert.ok(!/\bpush:/.test(on) || (f === 'staging.yml' && stagingPushOnly(on)), f + ' deploys on push');
  }
});

done();
