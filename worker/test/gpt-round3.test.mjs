import assert from 'node:assert/strict';
import { step, newState, CANDIDATES } from '../src/engine.js';
import { classify } from '../src/classify.js';
import { T0, K, test, done, rig, addSub, fakePhone } from './rig.mjs';
const f=(s,t,c,a,extra={})=>step(s,{id:`${t}:${a}`,t:T0+t*1000,a,c,fresh:true,now:T0+t*1000,mode:'chat',...extra},CANDIDATES.C);
const live=r=>r.alerts.filter(a=>a.kind==='live').length;
await test('past purchase is not current confirmation',async()=>{
  const s=newState(); f(s,0,'I bought it yesterday','a');
  assert.equal(live(f(s,3,'I ordered yesterday','b')),0);
});
await test('explicit confirmation corrected in next clause must not alert',async()=>{
  assert.equal(live(f(newState(),0,"It's live! Just kidding",'mod',{trusted:true})),0);
});
await test('same event received simultaneously displays once',async()=>{
  const p=fakePhone(); await Promise.all([p.push({eid:'same',title:'LIVE'}),p.push({eid:'same',title:'LIVE'})]); assert.equal(p.shown.length,1);
});
await test('expired push arriving at handset must not display',async()=>{
  const p=fakePhone(); await p.push({eid:'old',title:'LIVE',exp:Date.now()-1000}); assert.equal(p.shown.length,0);
});
await test('exact expiry boundary is not sent',async()=>{
  const r=rig();try{await addSub(r,'ratlab',true);await r.w.enqueue({id:'expiry',kind:'live',level:'live',title:'LIVE',audience:'members',expires:T0});await r.w.dispatch();assert.equal(r.pushes.length,0);}finally{r.restore();}
});
await test('new enqueue during in-flight dispatch must survive result commit',async()=>{
  const r=rig();try{await addSub(r,'ratlab',true);await r.w.enqueue({id:'first',kind:'test',level:'test',title:'first',audience:'owner',expires:T0+60000});let started,release;const ready=new Promise(x=>started=x), gate=new Promise(x=>release=x);const orig=r.w.sendOne.bind(r.w);r.w.sendOne=async(...a)=>{started();await gate;return orig(...a);};const d=r.w.dispatch();await ready;await r.w.enqueue({id:'second',kind:'test',level:'test',title:'second',audience:'owner',expires:T0+60000});release();await d;assert.ok(r.data.get(K('outbox')).some(o=>o.id==='second'));}finally{r.restore();}
});
await test('owner repeat must finish within configured network deadline',async()=>{
  const r=rig({env:{SEND_DEADLINE_MS:'20'}});try{await addSub(r,'ratlab',true);await r.w.enqueue({id:'repeat',kind:'live',level:'live',title:'LIVE',audience:'members',expires:T0+180000});await r.w.dispatch();r.setNow(T0+11000);let release;const gate=new Promise(x=>release=x);r.w.fetchImpl=async()=>gate;const work=r.w.repeatOwner();const bounded=await Promise.race([work.then(()=>true),new Promise(x=>setTimeout(()=>x(false),150))]);release({status:201});await work;assert.equal(bounded,true);}finally{r.restore();}
});
done();
