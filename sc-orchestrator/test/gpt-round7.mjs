import assert from 'node:assert/strict';
import {Core,initState} from '../src/core.js';
let t=Date.parse('2026-12-18T04:45:00Z');
const s=initState({enabled:true});
const fly={state:'stopped',async get(){return {id:'m',state:this.state}},async start(){this.state='started'},async stop(){this.state='stopped'}};
const c=new Core({state:s,fly,now:()=>t,env:{CAP_USD:'4.50'},report:async()=>true});
let fails=0;
async function test(name,fn){try{await fn();console.log('PASS',name)}catch(e){fails++;console.log('FAIL',name,e.message)}}
await test('duplicate logical wake does not consume second daily wake',async()=>{const e={reason:'discord-heads',eventId:'same-event',at:t};assert.equal((await c.wake(e)).woke,true);t+=1000;await c.wake(e);assert.equal(s.wake.count,1)});
await test('30 minute observation gap remains in scheduled coverage denominator',()=>{t=Date.parse('2026-12-15T16:00:00Z');const a=initState({enabled:false});const b=new Core({state:a,fly,now:()=>t,env:{CAP_USD:'4.50'}});b.ledgerTick(t);t+=30*60000;b.ledgerTick(t);assert.equal(a.ledger['2026-12-15'].windowMin,30)});
process.exitCode=fails?1:0;
