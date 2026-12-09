// v3.2 / v4.4.2 (GPT rev 2 review) end to end: (A) a monitor restart with NO stored Gallery page while a drawing is open,
// then repeated 2-hourly sweeps without a baseline; (B) the store revises the deadline while the alert is still queued.
// Based on e2e-dec9.mjs: the REAL store monitor session (fly-monitor runner v3) replays Dec 9 against the real Dec 8 Gallery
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

let t = T0, n = 0, defer = false; const replies = [];
const signal = async body => { const b = JSON.stringify({ ...body, nonce: 'e2r' + String(++n).padStart(6, '0') }); r.setNow(t);
  const res = await r.w.fetch(new Request('https://api/signal', { method: 'POST', headers: await signedHeaders(KEY, b, t, { method: 'POST', path: '/signal' }), body: b })); const j = await res.json(); replies.push([body.level, j, body]); if (!defer) await r.w.dispatch(); return j; };
const open3 = (banner = '') => page([0, 1, 2].map(k => tile(k, 'ENTER TO BUY'))).replace('<body>', '<body>' + banner);
const who = () => { const c = {}; for (const p of r.pushes) { const u = dev[p.url]; if (u) c[u] = (c[u] || 0) + 1; } r.pushes.length = 0; return c; };
const session = async (id, { baseline = {}, sweep = false, min = 10, gallery }) => { const calls = {};
  return runSession({ session: { sessionId: id, endAt: t + min * 60e3, baseline, sweep }, now: () => t, sleep: async ms => { t += ms; },
    fetchPage: async p => { const i = calls[p] = (calls[p] ?? 0) + 1; t += 1500; return { status: 200, ms: 1500, html: p === G ? gallery(i) : page(LIVE[p] ?? LIVE['/store/accessories/']) }; },
    orch: { beat: async () => ({}) }, signal }); };
// (A) Restart with no baseline: drawing already open.
await session('e2r-restart', { gallery: () => open3() });
const a1 = who(); r.setNow(t);
for (let k = 0; k < 3; k++) { t += 2 * 3600e3; await session('e2r-sweep' + k, { sweep: true, gallery: () => open3() }); }
const a2 = who();
console.log('A restart:', JSON.stringify(a1), 'sweeps after:', JSON.stringify(a2), 'signals:', replies.map(x => x[0]).join(','));
assert.deepEqual(a1, { ratlab: 1, m2: 1 }, 'restart: owner + m2 (m1 has lottery off)');
assert.deepEqual(a2, {}, 'repeated cold sweeps: no second alert');
// (B) New drawing next week; the store moves the deadline earlier while the alert is still queued.
t += 7 * 86400e3; replies.length = 0; defer = true;
const NEXT = [['23401', 'gallery-test-b-1', 'Gallery Test B1'], ['23402', 'gallery-test-b-2', 'Gallery Test B2']];
const tileB = (i, label) => tile(i, label).replaceAll(NEW[i][0], NEXT[i][0]).replaceAll(NEW[i][1], NEXT[i][1]).replaceAll(NEW[i][2], NEXT[i][2]);
const ban = at => `<div class="banner">Gallery Drawing closes at ${at} PM ET today.</div>`;
const startET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', hour12: false }).format(new Date(t));
const baseB = { [G]: Object.fromEntries(parseTilesAuto(open3()).map(x => [x.id, 'drawing-closed'])) };
const gB = i => i < 2 ? page([0, 1, 2].map(k => tile(k, 'DRAWING CLOSED'))) : page([0, 1].map(k => tileB(k, 'ENTER TO BUY'))).replace('<body>', '<body>' + ban(i < 4 ? '8:30' : '8:00'));
await session('e2r-revise', { baseline: baseB, min: 10, gallery: gB });
const dr = replies.filter(x => x[0] === 'drawing');
const outbox = r.data.get([...r.data.keys()].find(k => /outbox$/.test(k))) || [];
const q = outbox.filter(o => o.cat === 'lottery').at(-1);
console.log('B start (ET):', startET, 'drawing signals:', dr.map(x => new Date(x[2].drawing.closes?.at).toISOString()).join(' -> '), 'queued:', q && q.body);
r.setNow(t); await r.w.dispatch();
const b = who(), pl = r.payloads.filter(x => /Lottery/.test(x.title)).slice(-2);
console.log('B pushes:', JSON.stringify(b), 'text:', pl.map(x => x.body).join(' | '));
assert.equal(dr.length, 2, 'opened, then one revision'); assert.equal(dr[1][2].drawing.revision, true);
assert.ok(/8:00 PM ET/.test(q.body), q.body); assert.equal(q.expires, dr[1][2].drawing.closes.at);
assert.deepEqual(b, { ratlab: 1, m2: 1 }, 'one alert for the new drawing');
assert.ok(pl.every(x => /before 8:00 PM ET/.test(x.body)), 'sent text shows the revised deadline');
r.restore(); console.log('E2E REV2 PASS');
