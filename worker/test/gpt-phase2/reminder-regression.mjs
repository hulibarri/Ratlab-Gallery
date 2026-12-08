// Run: node reminder-regression.mjs /path/to/current/sw.js
// Offline VM, no network. Models iOS stacking same-tag notifications.
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const src=fs.readFileSync(process.argv[2], 'utf8');
function rig(){let now=100000, advance=false; const shown=[], handlers={}; const self={addEventListener:(k,f)=>handlers[k]=f, registration:{getNotifications:async ({tag}={})=>{if(advance)now+=200; return shown.filter(n=>!n.closed&&(!tag||n.tag===tag)).map(n=>({close(){n.closed=true}}));},showNotification:async (title,opt)=>{shown.push({title,...opt,closed:false})}}, clients:{},skipWaiting(){}}; const context=vm.createContext({self,Date:{now:()=>now},Promise,Map,Set,Number,Math,String,JSON,encodeURIComponent,setTimeout,clearTimeout,console,fetch:async()=>({ok:true})});vm.runInContext(src,context); return {shown,advance(){advance=true},push(d){let p; handlers.push({data:{json:()=>d},waitUntil:v=>p=v});return p;}};}
const payload={eid:'event1',tag:'event1',owner:true,rep:2,title:'Reminder 2',exp:200000};
let fails=0;
async function test(name,fn){try{await fn();console.log('PASS',name)}catch(e){fails++;console.log('FAIL',name, e.message)}}
await test('overlapping owner reminders leave one banner for the event',async()=>{const r=rig();await Promise.all([r.push(payload),r.push({...payload,rep:3,title:'Reminder 3'})]);assert.equal(r.shown.filter(n=>!n.closed).length,1);});
await test('reminder expires while reading existing notifications',async()=>{const r=rig();r.advance();await r.push({...payload,exp:100100});assert.equal(r.shown.length,0);});
process.exitCode=fails?1:0;
