// Drop Watch v4 offline tests. No network: Discord and push services are fakes. Run: node worker/test/v4.test.mjs
import assert from 'node:assert/strict';
import { Watcher, validEndpoint, isDropWindow } from '../src/index.js';
import { step, newState } from '../src/engine.js';
import { classify } from '../src/classify.js';

let pass = 0, fail = 0;
async function test(name, fn) { try { await fn(); pass++; console.log('PASS ' + name); } catch (e) { fail++; console.log('FAIL ' + name + '\n     ' + (e && e.message || e)); } }

const T0 = Date.parse('2026-06-16T15:34:00Z');                 // Tue 8:34 AM PT
const b64u = u8 => Buffer.from(u8).toString('base64url');
const sha = async t => b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t))));
async function realSub(host = 'fcm.googleapis.com') {        // a real P-256 key pair so encryption runs
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return { endpoint: `https://${host}/fcm/send/${Math.random().toString(36).slice(2)}`, keys: { p256dh: b64u(raw), auth: b64u(crypto.getRandomValues(new Uint8Array(16))) } };
}
const msg = (id, t, c, a = 'a') => ({ id: String(id), timestamp: new Date(t).toISOString(), content: c, author: { id: a, username: 'fixture' } });

// A Watcher with fake storage, fake Discord (per-channel message lists or error codes) and a fake push service.
function rig({ chans = [{ id: 'main', name: 'chat', mode: 'chat' }], env = {}, now = T0 } = {}) {
  const data = new Map();
  const s = {
    get: async k => structuredClone(data.get(k)),
    put: async (k, v) => { if (typeof k === 'object') for (const [x, y] of Object.entries(k)) data.set(x, structuredClone(y)); else data.set(k, structuredClone(v)); },
    delete: async k => data.delete(k),
    list: async ({ prefix }) => new Map([...data].filter(([k]) => k.startsWith(prefix))),
    getAlarm: async () => null, setAlarm: async () => {},
  };
  const w = Object.create(Watcher.prototype); w.s = s; w.state = { storage: s };
  w.env = { DISCORD_TOKEN: 'fixture', DISCORD_CHANNEL_ID: 'main', ...env };
  w.channels = async () => chans.map(c => ({ guild: 'g', ...c }));
  const discord = {}, calls = [], pushes = [], pushStatus = [];
  w.discord = async path => {
    calls.push(path);
    const id = path.match(/channels\/([^/]+)/)[1], src = discord[id];
    if (typeof src === 'number') return { ok: false, status: src, json: async () => ({ retry_after: 2 }) };
    const all = (src || []).slice().sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const after = (path.match(/after=(\d+)/) || [])[1], limit = Number((path.match(/limit=(\d+)/) || [])[1] || 50);
    const got = after ? all.filter(m => BigInt(m.id) > BigInt(after)).slice(0, limit) : all.slice(-limit);
    return { ok: true, status: 200, json: async () => got.slice().reverse() };      // Discord returns newest first
  };
  w.fetchImpl = async (url) => { const st = pushStatus.length ? pushStatus.shift() : 201; pushes.push({ url, st }); if (st === 0) throw new Error('network'); return { status: st, ok: st >= 200 && st < 300 }; };
  const realNow = Date.now; Date.now = () => now;
  return { w, data, discord, calls, pushes, pushStatus, setNow: t => { now = t; }, restore: () => { Date.now = realNow; } };
}
async function addSub(r, user, owner = false, host) {
  const sub = await realSub(host);
  const subs = (await r.w.s.get('subs')) || []; subs.push({ id: (await sha(sub.endpoint)).slice(0, 16), ...sub, owner, user, name: 'phone', added: 0 }); await r.w.s.put('subs', subs);
  return sub;
}
async function users(r, list) { await r.w.s.put('users', Object.fromEntries(list.map(([k, vault]) => [k, { name: k, status: 'approved', vault }]))); }


// Each test asserts the desired behavior. Failures reproduce defects in the unmodified V4 candidate.
function feed(st, sec, c, a, extra={}) { return step(st, {id: String(sec)+a, t:T0+sec*1000, a,c,mode:'chat',fresh:true,...extra}); }
await test('negated purchase cannot contribute positive evidence', async()=>{
  assert.notEqual(classify("I didn't get it, no receipt").cls,'purchase');
});
await test('future announcement cannot alone trigger LIVE', async()=>{
  const st=newState(); assert.equal(feed(st,0,'@here Drop tomorrow at 8:30','mod',{mode:'announce'}).alerts.length,0);
});
await test('unrelated hype alone cannot confirm a drop', async()=>{
  const st=newState(); feed(st,0,'go','a'); feed(st,2,'boom','b'); assert.equal(feed(st,3,'lfg','c').alerts.length,0);
});
await test('stale alert suppression must not consume first fresh LIVE', async()=>{
  const st=newState(); feed(st,-200,'drop live','a',{fresh:false}); feed(st,-190,'got it','b',{fresh:false});
  const r=feed(st,0,'drop live','c',{trusted:true}); assert.equal(r.alerts.filter(x=>x.kind==='live').length,1);
});
await test('late message must not move episode clock backward', async()=>{
  const st=newState(); feed(st,0,'slow','a'); feed(st,120,'slow','b'); feed(st,30,'slow','c'); assert.equal(st.ep.last,T0+120000);
});
await test('expired alert must not arm owner repeats', async()=>{
  const r=rig(); try { await addSub(r,'ratlab',true); await r.w.enqueue({id:'expired',kind:'live',level:'live',title:'x',audience:'members',expires:T0-1000}); await r.w.dispatch(); assert.equal(r.data.get('pending'),undefined); } finally {r.restore();}
});
await test('concurrent dispatch calls must not send the same event twice', async()=>{
  const r=rig(); try {await users(r,[['m1',true]]); await addSub(r,'m1'); await r.w.vapid(); await r.w.enqueue({id:'concurrent',kind:'live',level:'live',title:'x',audience:'members',expires:T0+180000}); await Promise.all([r.w.dispatch(),r.w.dispatch()]); assert.equal(r.pushes.length,1);}finally{r.restore();}
});
await test('provider acceptance followed by failed storage write is not blindly resent', async()=>{
  const r=rig(); try { await users(r,[['m1',true]]); await addSub(r,'m1'); await r.w.vapid(); await r.w.enqueue({id:'crash',kind:'live',level:'live',title:'x',audience:'members',expires:T0+180000}); const put=r.w.s.put; let once=true; r.w.s.put=async(k,v)=>{if(once && typeof k==='object' && k.journal){once=false; throw new Error('storage failure after acceptance');}return put(k,v);}; await assert.rejects(r.w.dispatch()); await r.w.dispatch(); assert.equal(r.pushes.length,1);}finally{r.restore();}
});
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail?1:0);
