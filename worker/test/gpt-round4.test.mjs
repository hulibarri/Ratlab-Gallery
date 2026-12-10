// Independent V4.2 regressions. No network; run from worker directory.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { rig, test, done, T0, K, addSub, users, fakePhone } from './rig.mjs';
const sleep = ms => new Promise(r=>setTimeout(r,ms));
const item = (id='live')=>({id,kind:'live',level:'live',title:'Live',body:'fixture',episode:'e',audience:'members',expires:T0+180000});
await test('R4-1 Discord deadline includes response body consumption', async()=>{
 const r=rig({discordViaEgress:true,env:{DISCORD_DEADLINE_MS:10}});
 try {r.w.fetchImpl=async()=>({ok:true,status:200,json:()=>new Promise(()=>{})});
 const result=await Promise.race([r.w.fetchNew({id:'main'},'100',T0+25000).then(()=> 'completed',()=> 'rejected'),sleep(60).then(()=> 'hung')]);
 assert.notEqual(result,'hung');}finally{r.restore();}
});
await test('R4-2 overall poll budget must stop starting requests to later channels',async()=>{
 const r=rig({chans:[{id:'a',name:'a',mode:'chat'},{id:'b',name:'b',mode:'chat'},{id:'c',name:'c',mode:'chat'}],env:{POLL_BUDGET_MS:25}});
 try{let n=0;r.w.fetchNew=async(c)=>{n++;r.setNow(r.now()+30);return {status:200,msgs:[],cursor:'1'};};await r.w.ingest();assert.equal(n,1,'started more channels after budget expired');}finally{r.restore();}
});
await test('R4-3 alarm can schedule the next poll while delivery is in flight',async()=>{
 const r=rig();try{await r.w.s.put(K('nextPoll'),T0+10000);let alarms=[];r.w.s.setAlarm=async t=>alarms.push(t);let release;r.w.dispatch=()=>new Promise(x=>release=x);r.w.repeatOwner=async()=>null;
 const a=r.w.alarm();await sleep(20);const scheduled=alarms.some(t=>t<=T0+10000);release(null);await a;assert.ok(scheduled,'no next poll scheduled until dispatch completed');}finally{r.restore();}
});
await test('R4-4 phone must not show a notification expiring during durable claim write',async()=>{
 const r=rig();try{const p=fakePhone({ioDelayMs:10}); const work=p.push({eid:'expiry',exp:T0+1000});await sleep(35);r.setNow(T0+1001);await work;assert.equal(p.shown.length,0);}finally{r.restore();}
});
await test('R4-5 owner-only pilot must enforce audience for rebound member devices',async()=>{
 const r=rig({env:{DELIVERY_AUDIENCE:'owner'}});try{await users(r,[['member',true]]);await addSub(r,'member');await addSub(r,'ratlab',true);await r.w.enqueue(item());await r.w.dispatch();assert.equal(r.pushes.length,1,'member received pilot alert');}finally{r.restore();}
});
await test('R4-6 scoped owner test must register its display receipt',async()=>{
 const r=rig({env:{DISPATCH_ENABLED:'0'}});try{await addSub(r,'ratlab',true);await r.w.enqueue({...item('test'),kind:'test',level:'test',audience:'owner',killExempt:'owner-test'});await r.w.dispatch();const p=r.payloads[0];assert.ok(p.rid);const result=await r.w.fetch(new Request('https://example.test/receipt',{method:'POST',body:JSON.stringify({eid:p.eid,rid:p.rid,shownAt:T0})}));assert.equal((await result.json()).ok,true);}finally{r.restore();}
});
await test('R4-7 staging payload uses staging callback origin, never production',async()=>{
 const r=rig({env:{PUBLIC_API_ORIGIN:'https://staging.example.test'}});try{await addSub(r,'ratlab',true);await r.w.enqueue(item());await r.w.dispatch();assert.equal(new URL(r.payloads[0].rcpt).origin,'https://staging.example.test');assert.equal(new URL(r.payloads[0].ack).origin,'https://staging.example.test');}finally{r.restore();}
});
await test('R4-8 checked-in deployment defaults must be A and dispatch disabled',async()=>{
 const s=fs.readFileSync(new URL('../wrangler.toml',import.meta.url),'utf8').split('[env.shadow]')[0];assert.match(s,/^ENGINE_CANDIDATE = "A"/m);assert.match(s,/^DISPATCH_ENABLED = "0"/m);
});
done();
