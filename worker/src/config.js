// Drop Watch V4.3 deployment configuration (GPT round 4: R4-5, R4-7, R4-8).
//
// Every deployment-sensitive setting is read and validated here, once, from the Worker's vars. The rules fail CLOSED:
// a missing or contradictory setting blocks ALL delivery (the health dashboard turns red and says why) instead of
// falling back to a production default.
//
//   DEPLOY_ENV            production | staging | test        (shadow is implied by SHADOW = "1")
//   DELIVERY_MODE         off | owner | members              unset = off. Server-enforced at plan, claim and repeat time.
//   DELIVERY_AUDIENCE     same values; accepted as an alias (GPT's R4-5 test name). If both are set, the STRICTER wins.
//   MEMBER_DELIVERY_APPROVED  must be non-empty (the owner's written approval, e.g. "approved by owner 2027-01-20")
//                         before members mode takes effect; otherwise members mode is held at owner-only.
//   PUBLIC_API_ORIGIN     the origin phones call back for receipts and acks. production: must be the production API.
//                         staging: must NOT be a production origin. Never hard-coded in the delivery code.
//   SITE_ORIGINS          comma-separated site origins allowed by CORS. staging must not list a production site.
//   ENGINE_CANDIDATE      A (default) | B | C
//   DISPATCH_ENABLED      "1" = ordinary sending allowed. "0" or unset = stopped (scoped owner tests still work).
//                         Any other value is a configuration error (V4.3.1, R5-1: only an exact "1" opts in).
//   MEMBER_DEVICE_CAP     member devices admitted for delivery, 1-100 (default 100). Above it, members mode is held at
//                         owner-only with a red warning, and new member devices are refused at /subscribe.
//   ALLOW_RESTORE         "1" is required in EVERY environment for /admin/restore (R5-3).
export const PROD_API = 'https://api.ratlabgolf.com';
// V4.3.1 (R5-4): staging may call back ONLY to the approved staging API, and serve ONLY the approved staging sites.
export const STAGING_API = 'https://staging-api.ratlabgolf.com';
export const STAGING_SITES = ['https://staging.ratlabgolf.com', 'https://ratlab-gallery-staging.pages.dev'];
// V4.3.1 capacity gate: member delivery is admitted only up to this many member devices until per-device delivery rows
// and wider fan-out exist (load test: 1,000 devices on a slow push service lost 654 alerts to expiry).
export const MEMBER_DEVICE_HARD_CAP = 100;
export const PROD_SITES = ['https://gallery.ratlabgolf.com', 'https://ratlabgolf.com', 'https://hulibarri.github.io'];
const PROD_HOSTS = new Set([PROD_API, ...PROD_SITES].map(o => new URL(o).hostname));
const RANK = { off: 0, owner: 1, members: 2 };
const ENVS = new Set(['production', 'staging', 'test']);

function origin(s) {
  try { const u = new URL(String(s).trim()); return u.protocol === 'https:' && (u.pathname === '/' || u.pathname === '') && !u.search && !u.hash && !u.username ? u.origin : null; }
  catch (_) { return null; }
}
const isProd = o => { try { return PROD_HOSTS.has(new URL(o).hostname); } catch (_) { return false; } };

export function loadConfig(env0 = {}) {
  // Offline test harnesses (Node only) may supply defaults for settings a test does not name, through
  // globalThis.DROPWATCH_TEST_ENV (test/test-env.mjs). Nothing in a deployed Worker defines it, so deployments are unaffected
  // and must set every value themselves. Values the environment does set always win.
  const t = globalThis.DROPWATCH_TEST_ENV, env = t && typeof t === 'object' ? { ...t, ...env0 } : env0;
  const errors = [], warnings = [];
  const shadow = env.SHADOW === '1';
  const deployEnv = shadow ? 'shadow' : String(env.DEPLOY_ENV || '').trim().toLowerCase();
  if (!shadow && !ENVS.has(deployEnv)) errors.push(`DEPLOY_ENV must be production, staging or test (got "${env.DEPLOY_ENV || ''}")`);

  // Delivery mode: the stricter of DELIVERY_MODE and DELIVERY_AUDIENCE; unset = off.
  const asked = ['DELIVERY_MODE', 'DELIVERY_AUDIENCE'].filter(k => env[k] != null && String(env[k]).trim() !== '').map(k => [k, String(env[k]).trim().toLowerCase()]);
  for (const [k, v] of asked) if (!(v in RANK)) errors.push(`${k} must be off, owner or members (got "${v}")`);
  const valid = asked.filter(([, v]) => v in RANK).map(([, v]) => v);
  let mode = valid.length ? valid.reduce((a, b) => (RANK[a] <= RANK[b] ? a : b)) : 'off';
  const requested = mode;
  if (mode === 'members' && !String(env.MEMBER_DELIVERY_APPROVED || '').trim()) { mode = 'owner'; warnings.push('Members mode is requested but MEMBER_DELIVERY_APPROVED is empty: holding at owner-only.'); }
  if (deployEnv === 'staging' && mode === 'members') { mode = 'owner'; warnings.push('Staging is owner-only: members mode ignored.'); }
  if (shadow) mode = 'off';

  // Callback origin (receipts, acks) and site origins (CORS)
  const apiOrigin = origin(env.PUBLIC_API_ORIGIN || '');
  if (!shadow) {
    if (!apiOrigin) errors.push('PUBLIC_API_ORIGIN must be an https origin with no path');
    else if (deployEnv === 'production' && apiOrigin !== PROD_API) errors.push(`production PUBLIC_API_ORIGIN must be ${PROD_API}`);
    else if (deployEnv === 'staging' && apiOrigin !== STAGING_API) errors.push(`staging PUBLIC_API_ORIGIN must be exactly ${STAGING_API}`);
  }
  const listed = String(env.SITE_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean);
  let siteOrigins = listed.map(origin).filter(Boolean);
  if (listed.length !== siteOrigins.length) errors.push('SITE_ORIGINS has an entry that is not an https origin');
  if (!siteOrigins.length && (deployEnv === 'production' || deployEnv === 'test' || shadow)) siteOrigins = PROD_SITES.slice();
  if (deployEnv === 'staging') {
    if (!siteOrigins.length) errors.push('staging needs SITE_ORIGINS (the staging site)');
    if (siteOrigins.some(isProd)) errors.push('staging SITE_ORIGINS lists a production site');
    else if (siteOrigins.some(o => !STAGING_SITES.includes(o))) errors.push('staging SITE_ORIGINS may only list ' + STAGING_SITES.join(', '));
  }

  // Dispatch switch (R5-1): exact opt-in
  const dv = env.DISPATCH_ENABLED;   // exact STRING "1": " 1", "true", 1 (a TOML number) are not consent
  const dispatch = dv === '1' ? 'on' : dv === '0' ? 'off' : (dv == null || dv === '') ? 'unset' : 'invalid';
  if (dispatch === 'invalid') errors.push(`DISPATCH_ENABLED must be "0" or "1" (got "${dv}")`);
  if (dispatch === 'unset' && !shadow) warnings.push('DISPATCH_ENABLED is not set: ordinary sending is off (scoped owner tests still work).');
  // Capacity gate
  const cv = env.MEMBER_DEVICE_CAP == null || String(env.MEMBER_DEVICE_CAP).trim() === '' ? MEMBER_DEVICE_HARD_CAP : Number(env.MEMBER_DEVICE_CAP);
  let memberCap = MEMBER_DEVICE_HARD_CAP;
  if (!Number.isInteger(cv) || cv < 1) errors.push('MEMBER_DEVICE_CAP must be a whole number from 1 to ' + MEMBER_DEVICE_HARD_CAP);
  else if (cv > MEMBER_DEVICE_HARD_CAP) { warnings.push(`MEMBER_DEVICE_CAP ${cv} is above the supported ${MEMBER_DEVICE_HARD_CAP}: using ${MEMBER_DEVICE_HARD_CAP} until scalable delivery exists.`); memberCap = MEMBER_DEVICE_HARD_CAP; }
  else memberCap = cv;
  const cand = String(env.ENGINE_CANDIDATE || 'A').trim().toUpperCase();
  if (!['A', 'B', 'C'].includes(cand)) errors.push(`ENGINE_CANDIDATE must be A, B or C (got "${cand}")`);
  if (cand === 'C' && !String(env.AUTHORIZED_SOURCES || '').trim()) warnings.push('Candidate C without AUTHORIZED_SOURCES behaves like A.');
  if (env.NTFY_ENABLED === '1') warnings.push('NTFY_ENABLED is ignored: ntfy was retired (web push only).');

  // Discord source (V4.3.2): "discord" (default, the authorized bot) or "synthetic", a staging-only test fixture that
  // feeds scripted release messages through the real ingest -> engine -> delivery path without any Discord access.
  const sv = env.DISCORD_SOURCE == null || env.DISCORD_SOURCE === '' ? 'discord' : String(env.DISCORD_SOURCE);
  // "none" (Dec 2026): no Discord reading at all; releases come only from the direct store monitor (/signal), so it
  // needs COMBINED_ALERTS="1".
  const source = sv === 'synthetic' ? 'synthetic' : sv === 'none' ? 'none' : 'discord';
  if (!['discord', 'synthetic', 'none'].includes(sv)) errors.push(`DISCORD_SOURCE must be "discord", "synthetic" or "none" (got "${sv}")`);
  if (source === 'none' && env.COMBINED_ALERTS !== '1') errors.push('DISCORD_SOURCE "none" leaves no release source: it needs COMBINED_ALERTS="1" (direct store monitor)');
  if (source === 'synthetic' && !['staging', 'test'].includes(deployEnv)) errors.push('DISCORD_SOURCE "synthetic" is allowed only in staging');
  return { deployEnv, shadow, mode, requested, dispatch, memberCap, source, allowRestore: env.ALLOW_RESTORE === '1', apiOrigin, siteOrigins, candidate: ['A', 'B', 'C'].includes(cand) ? cand : 'A', errors, warnings, ok: errors.length === 0,
    ackUrl: apiOrigin ? apiOrigin + '/ack' : null, receiptUrl: apiOrigin ? apiOrigin + '/receipt' : null };
}

// May an item of this audience reach this device under the configured mode? (the server-side ceiling)
export function modeAllows(mode, sub, audience, killExempt) {
  if (killExempt === 'owner-test') return !!sub.owner;                 // a scoped owner test reaches owner devices in every mode
  if (mode === 'off') return false;
  if (mode === 'owner') return !!sub.owner;
  return true;                                                          // members: the per-account checks still apply
}
