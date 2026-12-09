// Offline audit. Copy into sc-orchestrator/test/ and run with Node 20+.
import assert from 'node:assert/strict';
import { Core, initState } from '../src/core.js';
import { Orch } from '../src/index.js';
let fails=0,passes=0;
async function test(name, fn){try{await fn();console.log('PASS',name);passes++}catch(e){console.log('FAIL',name,'|',e.message);fails++}}
const t=Date.parse('2026-12-15T16:00:00Z');
function rig(){let time=t;const s=initState({enabled:true});const fly={state:'stopped',exit:null,async get(){return {id:'m',state:this.state,exit:this.exit}},async start(){this.state='started'},async stop(){this.state='stopped'}};const c=new Core({state:s,fly,env:{CAP_USD:'4.50'},now:()=>time,report:async()=>true});return {s,fly,c,advance:min=>time+=min*60000};}
await test('warning delivery requires explicit acknowledgement, not empty HTTP 200',async()=>{const o=new Orch({}, {HEARTBEAT_URL:'https://example.invalid/heartbeat',SIGNAL_KEY:'offline-test-key'});const s=initState(); const old=globalThis.fetch;try{globalThis.fetch=async()=>new Response('{}',{status:200});assert.equal(await o.report(s,'error',{kind:'denial',id:'test',msg:'test'}),false);}finally{globalThis.fetch=old;}});
await test('unplanned clean exit during scheduled monitoring sends owner warning',async()=>{const r=rig();await r.c.tick();assert.ok(r.s.session);r.advance(5);r.fly.state='stopped';r.fly.exit={code:0,requested:false,at:t+300000};await r.c.tick();assert.ok(r.s.alerts.length>0,'no warning even though monitoring stopped early');});
await test('daily uptime denominator includes paused minutes within configured schedule',async()=>{const r=rig();r.s.enabled=false;r.c.ledgerTick(t);r.advance(5);r.c.ledgerTick(t+300000);const d=r.c.report14(t+300000).find(x=>x.date==='2026-12-15');assert.equal(d?.windowMin,5,'scheduled downtime is excluded from uptime denominator');});
console.log(`${passes} passed; ${fails} failed`);if(fails)process.exitCode=1;
