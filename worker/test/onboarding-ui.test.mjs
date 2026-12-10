// Vault onboarding, site side (Dec 2026): which setup step a device is shown, and the owner's per-member status line.
// The two pure functions are lifted from ../index.html so the shipped code is what's tested.
// Run: node test/onboarding-ui.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const grab = name => { const i = html.indexOf('function ' + name + '('); assert.ok(i > 0, name);
  let d = 0, j = html.indexOf('{', i); for (; j < html.length; j++){ if (html[j] === '{') d++; else if (html[j] === '}' && --d === 0) break; } return html.slice(i, j + 1); };
const dwAgo = () => 'Dec 9';
const dwOnbStep = new Function(grab('dwOnbStep') + '; return dwOnbStep;')();
const onbOwnerStatus = new Function('dwAgo', grab('onbOwnerStatus') + '; return onbOwnerStatus;')(dwAgo);
let n = 0, bad = 0; const test = (t, f) => { try { f(); n++; console.log('PASS ' + t); } catch (e) { bad++; console.log('FAIL ' + t + '\n     ' + e.message); } };
const S = o => ({ platform: 'ios', ios: 26, safari: 26, inApp: false, installed: true, supported: true, permission: 'default', subscribed: false, registered: false, ...o });

test('iPhone in Safari tab (not installed) -> install', () => assert.equal(dwOnbStep(S({ installed: false, supported: false })), 'install'));
test('iPhone inside Instagram/Discord -> open in Safari first', () => assert.equal(dwOnbStep(S({ inApp: true, installed: false })), 'inapp'));
test('iOS 16.3 -> update', () => assert.equal(dwOnbStep(S({ ios: 16.03, installed: false })), 'update'));
test('iOS 16.4 tab -> install (supported)', () => assert.equal(dwOnbStep(S({ ios: 16.04 + 0.36, installed: false })), 'install'));
test('installed, never asked -> activate (install not repeated)', () => assert.equal(dwOnbStep(S()), 'activate'));
test('installed, denied -> denied help', () => assert.equal(dwOnbStep(S({ permission: 'denied' })), 'denied'));
test('installed, granted, subscribed but server lacks it -> activate (re-register)', () => assert.equal(dwOnbStep(S({ permission: 'granted', subscribed: true })), 'activate'));
test('granted + server registered -> done', () => assert.equal(dwOnbStep(S({ permission: 'granted', subscribed: true, registered: true })), 'done'));
test('registered but permission revoked in Settings -> not done', () => assert.notEqual(dwOnbStep(S({ permission: 'denied', registered: true })), 'done'));
test('Android Chrome default -> activate (no Home Screen step)', () => assert.equal(dwOnbStep(S({ platform: 'android', ios: null, installed: false })), 'activate'));
test('desktop without push -> unsupported', () => assert.equal(dwOnbStep(S({ platform: 'desktop', ios: null, supported: false })), 'unsupported'));
test('desktop denied -> denied', () => assert.equal(dwOnbStep(S({ platform: 'desktop', ios: null, installed: false, permission: 'denied' })), 'denied'));

const U = o => ({ vault: true, devices: [], reports: [], onboarding: null, ...o });
test('owner: no device reported -> unknown (nothing inferred)', () => assert.match(onbOwnerStatus(U()).t, /^Unknown/));
test('owner: receiving device -> connected + confirmed date', () => { const o = onbOwnerStatus(U({ devices: [{ receives: true }], onboarding: { confirmedAt: 1 } })); assert.equal(o.c, 'good'); assert.match(o.t, /Connected · 1 device · test confirmed/); });
test('owner: registered only -> not "connected"', () => assert.match(onbOwnerStatus(U({ devices: [{ receives: false }] })).t, /^Registered, not receiving/));
test('owner: reported denied -> blocked', () => assert.match(onbOwnerStatus(U({ reports: [{ permission: 'denied' }] })).t, /blocked/));
test('owner: opted out, no devices -> opted out', () => assert.equal(onbOwnerStatus(U({ onboarding: { state: 'opted-out' } })).t, 'Opted out'));
test('owner: skipped -> skipped', () => assert.equal(onbOwnerStatus(U({ onboarding: { state: 'skipped' } })).t, 'Skipped setup'));
test('owner: iPhone report not installed -> setup incomplete (Home Screen)', () => assert.match(onbOwnerStatus(U({ reports: [{ platform: 'ios', installed: false, permission: 'default' }] })).t, /Setup incomplete \(not on Home Screen/));
test('owner: no Vault -> no alert status', () => assert.equal(onbOwnerStatus(U({ vault: false })).t, 'No Vault access'));
console.log(`\n${n} passed, ${bad} failed`); if (bad) process.exit(1);
