// Wednesday Gallery lottery putters (v4.4, Dec 9 2026): category, one notification per drawing, lifecycle, history,
// account-level preferences enforced on the server, routing and separation from merchandise.
// Run: node --import ./test/test-env.mjs test/lottery.test.mjs   (offline; production-like members mode, fake push service)
import assert from 'node:assert/strict';
import { T0, K, sha, test, done, rig, addSub, users, msg } from './rig.mjs';
import { signedHeaders } from '../src/combined.js';
import { lotteryBody, LOTTERY_TITLE } from '../src/lottery.js';

const KEY = 'k'.repeat(40);
const PROD = { DEPLOY_ENV: 'production', DELIVERY_MODE: 'members', MEMBER_DELIVERY_APPROVED: 'approved by owner 2026-12-09', PUBLIC_API_ORIGIN: 'https://api.ratlabgolf.com',
  SITE_ORIGINS: 'https://gallery.ratlabgolf.com', DISPATCH_ENABLED: '1', COMBINED_ALERTS: '1', SIGNAL_KEY: KEY, ENGINE_CANDIDATE: 'A' };
const G = '/store/gallery-putters/';
const PUTTERS = [['23301', 'Gallery Test Newport 2', '$1,250.00'], ['23302', 'Gallery Test Fastback', '$1,100.00'], ['23303', 'Gallery Test Squareback', '$1,150.00']]
  .map(([id, name, price]) => ({ id, name, price, url: `https://www.scottycameron.com/store/${name.toLowerCase().replace(/ /g, '-')}`, image: `https://www.scottycameron.com/store/content/images/gallery/${id}.jpg`, category: 'gallery-putters' }));
let nonce = 0;
async function post(r, path, obj) {
  const b = JSON.stringify({ v: 1, nonce: 'l' + String(++nonce).padStart(8, '0'), ...obj });
  const res = await r.w.fetch(new Request('https://api' + path, { method: 'POST', headers: await signedHeaders(KEY, b, Date.now(), { method: 'POST', path }), body: b }));
  return { st: res.status, j: await res.json() };
}
const http = r => (path, body, t, method = 'POST') => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })).then(x => x.json().then(j => ({ st: x.status, j })));
async function lrig(env = {}) {
  const r = rig({ env: { ...PROD, ...env } });
  for (const [tok, u, owner] of [['tok-owner', 'ratlab', true], ['tok-m1', 'm1', false], ['tok-m2', 'm2', false], ['tok-m3', 'm3', false]])
    await r.w.s.put('sess:' + await sha(tok), { u, name: u, owner, exp: T0 + 1e9 });
  // Vincent (owner) + two Vault members with a phone each; m3 has Vault but never activated push (no device).
  await users(r, [['ratlab', true], ['m1', true], ['m2', true], ['m3', true], ['novault', false]]);
  r.dev = {};
  for (const [u, owner] of [['ratlab', true], ['m1', false], ['m2', false], ['novault', false]]) r.dev[(await addSub(r, u, owner)).endpoint] = u;
  r.who = () => { const c = {}; for (const p of r.pushes) { const u = r.dev[p.url]; if (u) c[u] = (c[u] || 0) + 1; } r.pushes.length = 0; return c; };
  r.outbox = () => r.data.get(K('outbox')) || [];
  await r.w.migrate(); r.discord.main = []; await r.w.poll();
  return r;
}
const drawing = (ids, extra = {}) => ({ source: 'direct', level: 'drawing', productIds: ids, path: G, observedAt: Date.now(), monitor: { session: 's-wed' },
  products: PUTTERS.filter(p => ids.includes(p.id)).map(p => ({ ...p, state: 'drawing', prevState: null })), drawing: { pageCount: ids.length, closes: null }, ...extra });
const feed = (r, tok = 'tok-m1') => http(r)('/feed', null, tok, 'GET').then(x => x.j);
const lastItem = r => r.outbox().filter(o => o.cat === 'lottery').at(-1);


await test('GPT: known deadline is absolute even when less than one minute away', async () => {
 const r=await lrig(); try {
 const deadline=Date.now()+10000;
 await post(r,'/signal',drawing(['23301'],{drawing:{pageCount:1,closes:{at:deadline,source:'catalog'}}}));
 assert.ok(lastItem(r).expires<=deadline, 'outbox expiry exceeds drawing deadline');
 } finally {r.restore();}
});
await test('GPT: drawing closes before dispatch, queued push must not send', async () => {
 const r=await lrig(); try {
 await post(r,'/signal',drawing(['23301'],{observedAt:Date.now()-2000}));
 await post(r,'/signal',drawing(['23301'],{level:'drawing-closed',drawing:{pageCount:0},products:[{...PUTTERS[0],state:'drawing-closed'}]}));
 await r.w.dispatch(); assert.deepEqual(r.who(),{});
 } finally {r.restore();}
});
await test('GPT: delayed open cannot resurrect a closed drawing', async () => {
 const r=await lrig(); try {
 const t=Date.now()-5000;
 await post(r,'/signal',drawing(['23301'],{observedAt:t}));
 await r.w.dispatch(); r.who();
 await post(r,'/signal',drawing(['23301'],{level:'drawing-closed',observedAt:t+3000,drawing:{pageCount:0},products:[{...PUTTERS[0],state:'drawing-closed'}]}));
 await post(r,'/signal',drawing(['23301'],{observedAt:t+1000}));
 await r.w.dispatch(); assert.deepEqual(r.who(),{});
 assert.ok((await feed(r)).releases.every(x=>x.status==='closed'));
 } finally {r.restore();}
});
await test('GPT: older closure cannot close newer open drawing', async () => {
 const r=await lrig(); try {
 const t=Date.now()-1000;
 await post(r,'/signal',drawing(['23301'],{observedAt:t}));
 await post(r,'/signal',drawing(['23301'],{level:'drawing-closed',observedAt:t-60000,drawing:{pageCount:0},products:[{...PUTTERS[0],state:'drawing-closed'}]}));
 assert.equal((await feed(r)).releases[0].status,'open');
 } finally {r.restore();}
});

done();
