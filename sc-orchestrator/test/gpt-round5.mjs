import assert from 'node:assert/strict';
import {Core,initState} from '../src/core.js';
import {isAck} from '../../fly-monitor/src/runner.mjs';
let pass=0,fail=0;
async function test(name,fn){try{await fn(); console.log('PASS',name);pass++}catch(e){console.log('FAIL',name,'|',e.message);fail++}}
function rig(){let t=Date.parse('2026-12-15T16:00:00Z'); const state=initState({enabled:true});const fly={state:'stopped',exit:null,down:false,starts:0,stops:0,async get(){if(this.down)throw Error('offline');return {id:'m',state:this.state,exit:this.exit}},async start(){this.starts++;this.state='started';this.exit=null},async stop(){this.stops++;this.state='stopped'}};const c=new Core({state,fly,now:()=>t,env:{CAP_USD:'4.50'},report:async()=>true});c.ensureMonth(t);return {state,fly,c,advance:n=>t+=n*60000}}
await test('denial exit is latched even if cap is reached at the same tick',async()=>{const r=rig();await r.c.tick();r.state.month.runtimeMin=r.c.capHours()*60;r.fly.state='stopped';r.fly.exit={code:3,requested:false};r.advance(1);await r.c.tick();assert.ok(r.state.breaker,'denial exit was discarded by cap branch')});
await test('a stale session heartbeat cannot overwrite current inventory baseline',async()=>{const r=rig();await r.c.tick();r.state.baseline={'/store/accessories/':{'new':'available'}};const reply=await r.c.beat({session:'old-session',state:'running',snapshot:{'/store/accessories/':{'old':'available'}}});assert.equal(reply.stop,true);assert.deepEqual(r.state.baseline,{'/store/accessories/':{'new':'available'}})});
await test('empty JSON response is not a positive signal acknowledgement',async()=>{assert.equal(isAck({}),false)});
await test('API outage at cap attempts shutdown rather than only logging',async()=>{const r=rig();await r.c.tick();r.state.month.runtimeMin=r.c.capHours()*60;r.fly.down=true;r.advance(1);await r.c.tick();assert.ok(r.fly.stops>0 || r.state.pendingStop,'no stop attempt or pending stop recorded')});
console.log(`${pass} passed; ${fail} failed`);if(fail)process.exitCode=1;
