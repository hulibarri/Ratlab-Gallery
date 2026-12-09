// End to end, offline: the REAL store monitor session (fly-monitor runner v3) replays Dec 9 against the real Dec 8 Gallery
// capture, and every signal it sends goes into the REAL Drop Watch v4.4 /signal (signed) in the test rig; then the outbox
// is dispatched to fake push devices. Usage: node --import <worker>/test/test-env.mjs e2e-dec9.mjs <monitor-branch-dir> <worker-dir>
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [MON, WK] = process.argv.slice(2);
const { runSession } = await import(pathToFileURL(MON + '/fly-monitor/src/runner.mjs'));
const { parseTilesAuto } = await import(pathToFileURL(MON + '/fly-monitor/src/lib/parse.mjs'));
const { T0, sha, rig, addSub, users } = await import(pathToFileURL(WK + '/test/rig.mjs'));
const { signedHeaders } = await import(pathToFileURL(WK + '/src/combined.js'));
const LIVE = JSON.parse(readFileSync(MON + '/round2/poc/fixtures/live-2026-12-08.json', 'utf8')).pages, G = '/store/gallery-putters/', DEC8 = LIVE[G];
const page = a => `<html><body><p>Showing ${a.length} results</p>${a.join('\n')}</body></html>`;
const NEW = [['23301', 'gallery-test-newport-2-a', 'Gallery Test Newport 2'], ['23302', 'gallery-test-fastback-b', 'Gallery Test Fastback'], ['23303', 'gallery-test-squareback-c', 'Gallery Test Squareback']];
const tile = (i, label) => { const [id, slug, name] = NEW[i], s = DEC8[i], oid = s.match(/productTile-(\d+)/)[1], os = s.match(/\/store\/([a-z0-9-]+)"/)[1], on = s.match(/title="([^"]+)"/)[1];
  return s.replaceAll(oid, id).replaceAll(os, slug).replaceAll(`title="${on}"`, `title="${name}"`).replace(` style="display: none;">SOLD OUT</a>`, `>${label}</a>`); };
const KEY = 'k'.repeat(40);
const r = rig({ env: { DEPLOY_ENV: 'production', DELIVERY_MODE: 'members', MEMBER_DELIVERY_APPROVED: 'approved by owner 2026-12-09', PUBLIC_API_ORIGIN: 'https://api.ratlabgolf.com', SITE_ORIGINS: 'https://gallery.ratlabgolf.com', DISPATCH_ENABLED: '1', COMBINED_ALERTS: '1', SIGNAL_KEY: KEY, ENGINE_CANDIDATE: 'A' } });
await users(r, [['ratlab', true], ['m1', true], ['m2', true]]);
const dev = {}; for (const [u, o] of [['ratlab', true], ['m1', false], ['m2', false]]) dev[(await addSub(r, u, o)).endpoint] = u;
await r.w.migrate(); r.discord.main = []; await r.w.poll();
await r.w.s.put('sess:' + await sha('tok-m1'), { u: 'm1', name: 'm1', exp: T0 + 1e9 });
await r.w.fetch(new Request('https://api/prefs', { method: 'POST', headers: { Authorization: 'Bearer tok-m1', 'Content-Type': 'application/json' }, body: JSON.stringify({ lottery: false }) }));
let t = T0, n = 0; const replies = [];
const signal = async body => { const b = JSON.stringify({ ...body, nonce: 'e2e' + String(++n).padStart(6, '0') }); r.setNow(t);
  const res = await r.w.fetch(new Request('https://api/signal', { method: 'POST', headers: await signedHeaders(KEY, b, t, { method: 'POST', path: '/signal' }), body: b })); const j = await res.json(); replies.push([body.level, j]); await r.w.dispatch(); return j; };   // the Durable Object dispatches as soon as a signal queues an alert
const base = { [G]: Object.fromEntries(parseTilesAuto(page(DEC8)).map(x => [x.id, x.state])) };
const seq = i => i < 2 ? page(DEC8) : i < 4 ? page([0, 1, 2].map(k => tile(k, 'COMING SOON'))) : i < 7 ? page([0, 1, 2].map(k => tile(k, 'ENTER TO BUY'))) : page([0, 1, 2].map(k => tile(k, 'DRAWING CLOSED')));
const calls = {};
await runSession({ session: { sessionId: 'e2e', endAt: t + 30 * 60e3, baseline: base }, now: () => t, sleep: async ms => { t += ms; },
  fetchPage: async p => { const i = calls[p] = (calls[p] ?? 0) + 1; t += 1500; return { status: 200, ms: 1500, html: p === G ? seq(i) : page(LIVE[p] ?? LIVE['/store/accessories/']) }; },
  orch: { beat: async () => ({}) }, signal });
r.setNow(t); await r.w.dispatch();
const who = {}; for (const p of r.pushes) { const u = dev[p.url]; if (u) who[u] = (who[u] || 0) + 1; }
console.log('signals:', replies.map(([l, j]) => `${l}${j.lotteryStatus ? '(' + j.lotteryStatus + ')' : ''}${j.sent ? ' SENT' : ''}`).join(' -> '));
console.log('pushes by account:', JSON.stringify(who));
console.log('payload:', JSON.stringify(r.payloads.filter(x => /Lottery/.test(x.title)).map(x => ({ title: x.title, body: x.body, url: x.url }))[0]));
assert.deepEqual(replies.map(x => x[0]), ['discovered', 'drawing', 'drawing-closed']);
assert.deepEqual(who, { ratlab: 2, m2: 1 }, 'owner: discovery notice + lottery; m2: lottery; m1 turned lottery off');
r.restore(); console.log('E2E PASS');
