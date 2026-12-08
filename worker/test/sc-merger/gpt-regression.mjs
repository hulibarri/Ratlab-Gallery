import assert from 'node:assert/strict';
import { AlertMerger } from '../../src/merge.js';
const tests = [
['distinct confirmed direct product batches without shared identity', async () => {
 let calls=0; const m=new AlertMerger({send:async()=>{calls++;return true}});
 await m.signal({source:'direct',level:'available',at:100000,productIds:['A']});
 await m.signal({source:'direct',level:'available',at:400000,productIds:['B']});
 assert.equal(calls,2); // conservative: separate when no evidence of shared drop
}],
['concurrent direct and Discord sends', async () => {
 let release; let calls=0; const gate=new Promise(r=>release=r);
 const m=new AlertMerger({send:async()=>{calls++;await gate;return true}});
 const a=m.signal({source:'direct',level:'available',at:100000,productIds:['A']});
 const b=m.signal({source:'discord',level:'live',at:100001});
 release(); await Promise.all([a,b]); assert.equal(calls,1);
}],
['incoming Discord must not send LIVE', async () => {
 let calls=0; const m=new AlertMerger({send:async()=>{calls++;return true}});
 await m.signal({source:'discord',level:'incoming',at:100000}); assert.equal(calls,0);
}]];
let failed=0;for(const [name,test] of tests){try{await test();console.log('PASS',name)}catch(e){failed++;console.log('FAIL',name,e.message)}}process.exitCode=failed?1:0;
