// node test/run.mjs   (no dependencies, no network)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { zonedToUtc, dueAlerts } from '../src/schedule.js';
import { decodeWords, classify, inspect, dkimPassFor } from '../src/mail.js';
import { runSchedule, handleEmail, send } from '../src/core.js';

const schedule = JSON.parse(readFileSync(new URL('../schedule.json', import.meta.url)));
let n = 0; const t = (name, fn) => Promise.resolve().then(fn).then(() => { n++; console.log('ok', name); });
const H = o => ({ get: k => o[k.toLowerCase()] ?? null });
const kv = () => { const m = new Map(); return { m, get: async k => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); } }; };

await t('PST conversion (Dec 15 08:30 PT = 16:30Z)', () => assert.equal(new Date(zonedToUtc('2026-12-15T08:30')).toISOString(), '2026-12-15T16:30:00.000Z'));
await t('PDT conversion (Jul 1 08:30 PT = 15:30Z)', () => assert.equal(new Date(zonedToUtc('2026-07-01T08:30')).toISOString(), '2026-07-01T15:30:00.000Z'));
await t('DST day (Mar 8 2026 08:30 PT = 15:30Z)', () => assert.equal(new Date(zonedToUtc('2026-03-08T08:30')).toISOString(), '2026-03-08T15:30:00.000Z'));

const xmas = Date.parse('2026-12-15T16:30:00Z');
await t('T-2 alert fires in its minute only', () => {
  assert.deepEqual(dueAlerts(schedule, xmas - 120_000 + 5_000).map(a => a.key), ['christmas-drop-2026:2']);
  assert.equal(dueAlerts(schedule, xmas - 180_000).length, 0);
  assert.equal(dueAlerts(schedule, xmas - 60_000).length, 0);
});
await t('T-0 alert', () => assert.deepEqual(dueAlerts(schedule, xmas + 1_000).map(a => a.key), ['christmas-drop-2026:0']));
await t('weekly Wednesday drawing at 08:30 PT', () => {
  const wed = Date.parse('2026-12-09T16:30:20Z');
  assert.deepEqual(dueAlerts(schedule, wed).map(a => a.key), ['gallery-drawing@2026-12-09:0']);
  assert.equal(dueAlerts(schedule, Date.parse('2026-12-10T16:30:20Z')).length, 0);
});
await t('weekly skip list', () => {
  const s = structuredClone(schedule); s.events[1].skip = ['2026-12-09'];
  assert.equal(dueAlerts(s, Date.parse('2026-12-09T16:30:20Z')).length, 0);
});
await t('disabled events never fire', () => assert.equal(dueAlerts(schedule, Date.parse('2027-01-12T16:28:10Z')).length, 0));

await t('runSchedule: dry run by default, KV stops repeats', async () => {
  const SEEN = kv(), env = { SEEN };
  const r1 = await runSchedule(env, xmas - 110_000, schedule);
  const r2 = await runSchedule(env, xmas - 100_000, schedule);
  assert.equal(r1.length, 1); assert.equal(r1[0].dryRun, true); assert.equal(r2.length, 0);
});
await t('send: DRY_RUN must be exactly "0" to go live', async () => {
  for (const v of [undefined, '', '1', 'false', 'no', ' 0']) assert.equal((await send({ DRY_RUN: v, ALERT_URL: 'https://x.invalid' }, { title: 't' })).dryRun, true);
  assert.equal((await send({ DRY_RUN: '0' }, { title: 't' })).dryRun, true, 'no ALERT_URL = dry');
});
await t('send: live posts once with bearer and deadline', async () => {
  const calls = []; const real = globalThis.fetch;
  globalThis.fetch = async (u, o) => { calls.push([u, o]); return { ok: true, status: 200 }; };
  try { const r = await send({ DRY_RUN: '0', ALERT_URL: 'https://alerts.example/x', ALERT_AUTH: 'k' }, { title: 'T', body: 'B', url: 'U' }); assert.equal(r.sent, true); }
  finally { globalThis.fetch = real; }
  assert.equal(calls.length, 1); assert.equal(calls[0][1].headers.Authorization, 'Bearer k'); assert.ok(calls[0][1].signal);
});

await t('RFC 2047 subjects', () => {
  assert.equal(decodeWords('=?UTF-8?Q?Christmas_Drop_=E2=80=94_Now_Live?='), 'Christmas Drop — Now Live');
  assert.equal(decodeWords('=?UTF-8?B?WW91IGhhdmUgYmVlbiBzZWxlY3RlZA==?='), 'You have been selected');
});
await t('classify', () => {
  assert.equal(classify('Congratulations! You have been selected'), 'drawing-win');
  assert.equal(classify('Christmas Gallery Release is live'), 'release');
  assert.equal(classify('Your order has shipped'), 'other');
});
await t('DKIM check', () => {
  assert.ok(dkimPassFor('mx.cloudflare.net; dkim=pass header.d=em.scottycameron.com header.s=s1; spf=pass', ['scottycameron.com']));
  assert.ok(!dkimPassFor('dkim=fail header.d=scottycameron.com', ['scottycameron.com']));
  assert.ok(!dkimPassFor('dkim=pass header.d=scottycameron.com.evil.test', ['scottycameron.com']));
});

const NOW = Date.parse('2026-12-15T16:33:00Z');
const mail = (o = {}) => ({ headers: H({ from: 'Scotty Cameron <news@em.scottycameron.com>', subject: 'The Christmas Release is Live',
  date: 'Tue, 15 Dec 2026 16:31:30 +0000', 'authentication-results': 'mx.cloudflare.net; dkim=pass header.d=em.scottycameron.com', ...o }),
  forwarded: [], forward(to) { this.forwarded.push(to); } });

await t('email: verified release pushes, measures lag, forwards', async () => {
  const m = mail(), SEEN = kv();
  const { info, result } = await handleEmail(m, { SEEN, FORWARD_TO: 'me@example.test' }, NOW);
  assert.equal(info.kind, 'release'); assert.equal(info.lagSec, 90); assert.equal(result.dryRun, true);
  assert.deepEqual(m.forwarded, ['me@example.test']);
  const log = JSON.parse(SEEN.m.get('maillog')); assert.equal(log[0].lagSec, 90); assert.ok(!('subject' in log[0]));
});
await t('email: spoofed From without DKIM pass does not push', async () => {
  const { result } = await handleEmail(mail({ 'authentication-results': 'dkim=none' }), {}, NOW);
  assert.equal(result.skipped, true);
});
await t('email: non-Scotty sender ignored', async () => {
  const { info, result } = await handleEmail(mail({ from: 'x@other.test', 'authentication-results': 'dkim=pass header.d=other.test' }), {}, NOW);
  assert.equal(info.kind, 'not-scotty'); assert.equal(result.skipped, true);
});
await t('email: "other" Scotty mail does not push', async () => {
  const { result } = await handleEmail(mail({ subject: 'Your order has shipped' }), {}, NOW);
  assert.equal(result.skipped, true);
});
await t('inspect: missing Date header gives null lag', () => {
  assert.equal(inspect(H({ from: 'a@scottycameron.com', subject: 'x' }), NOW).lagSec, null);
});
await t('source never fetches scottycameron.com', () => {
  for (const f of ['src/index.js', 'src/core.js', 'src/schedule.js', 'src/mail.js']) {
    const s = readFileSync(new URL('../' + f, import.meta.url), 'utf8');
    assert.ok(!/fetch\([^)]*scottycameron/i.test(s), f);
  }
});
console.log(`\n${n} passed`);
