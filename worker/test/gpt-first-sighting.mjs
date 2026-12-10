// Unexpected product discovery, notifier side: permanent history, new / newly-available / restock, push + owner email.
// Run: node --import ./test/test-env.mjs test/discovery.test.mjs   (offline; fake email binding and push service)
import assert from 'node:assert/strict';
import { T0, K, sha, test, done, rig, addSub, users } from './rig.mjs';
import { signedHeaders } from '../src/combined.js';

const SYN = '1000000000000000001', KEY = 'k'.repeat(40);
const STAGING = { DEPLOY_ENV: 'staging', DELIVERY_MODE: 'owner', PUBLIC_API_ORIGIN: 'https://staging-api.ratlabgolf.com', SITE_ORIGINS: 'https://ratlab-gallery-staging.pages.dev',
  DISCORD_SOURCE: 'synthetic', DISCORD_CHANNEL_ID: SYN, DISCORD_AUTH_MODE: 'bot', DISPATCH_ENABLED: '1', COMBINED_ALERTS: '1', SIGNAL_KEY: KEY, EMAIL_FROM: 'alerts@ratlabgolf.com' };
const http = r => (path, body, t, method = 'POST') => r.w.fetch(new Request('https://api/' + path.replace(/^\//, ''), { method, headers: { Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })).then(x => x.json().then(j => ({ st: x.status, j })));
let nonce = 0;
async function signal(r, body) {
  const b = JSON.stringify({ v: 1, nonce: 'd' + String(++nonce).padStart(8, '0'), source: 'direct', monitor: { session: 's1' }, ...body });
  const res = await r.w.fetch(new Request('https://api/signal', { method: 'POST', headers: await signedHeaders(KEY, b), body: b }));
  return { st: res.status, j: await res.json() };
}
const H25 = { id: '24001', name: 'Super Select H25 Newport 2', url: 'https://www.scottycameron.com/store/gallery-putters/h25-newport-2/', price: '$650.00', category: 'putters' };
async function drig(env = {}, mail = {}) {
  const r = rig({ env: {} });
  r.mails = []; r.mailFail = mail.fail || 0; r.mailCode = mail.code || 'E_DELIVERY_FAILED';
  r.w.env = { ...STAGING, EMAIL: { send: async m => { if (r.mailFail > 0) { r.mailFail--; const e = new Error('fail'); e.code = r.mailCode; throw e; } r.mails.push(m); return { messageId: 'msg-' + r.mails.length }; } }, ...env };
  delete r.w.discord; delete r.w.channels;
  await r.w.s.put('sess:' + await sha('tok-owner'), { u: 'ratlab', name: 'RatLab', owner: true, exp: T0 + 1e9 });
  await users(r, [['m1', true]]); await addSub(r, 'ratlab', true); await addSub(r, 'm1', false);
  if (mail.to !== null) await http(r)('/admin/email', { to: mail.to || 'owner@example.com' }, 'tok-owner');
  return r;
}
const outbox = r => r.data.get(K('outbox')) || [];


await test('existing apparel first seen as unavailable must not be called new', async () => {
 const r=await drig(); try {
 const a=await signal(r,{level:'unavailable',path:'/store/apparel/',productIds:['21823'],products:[{id:'21823',name:'Scotty Bulldog Quarter-Zip',price:'$155.00',state:'unavailable',prevState:'available'}]});
 assert.equal(a.st,200); assert.deepEqual(a.j.events,[]); assert.equal(a.j.discovery,false); assert.equal(outbox(r).length,0); assert.equal(r.mails.length,0);
 assert.equal(r.data.get(K('prod:21823')).state,'unavailable');
 } finally {r.restore();}
});
await test('known product first seen becoming available at startup must reach member route', async()=>{
 const r=await drig(); try {
 const a=await signal(r,{level:'available',atStart:true,productIds:[H25.id],products:[{...H25,state:'available',prevState:'sold-out'}]});
 assert.equal(a.st,200); assert.equal(a.j.sent,true); assert.equal(outbox(r).at(-1).audience,'members'); assert.ok(!a.j.events.some(e=>e.type==='new-product'));
 } finally {r.restore();}
});
await test('a genuinely new listed product still generates owner discovery', async()=>{
 const r=await drig(); try {
 const a=await signal(r,{level:'discovered',productIds:[H25.id],products:[{...H25,state:'listed',prevState:null}]});
 assert.deepEqual(a.j.events,[{type:'new-product',id:H25.id}]); assert.equal(outbox(r).at(-1).audience,'owner');
 } finally {r.restore();}
});
done();
