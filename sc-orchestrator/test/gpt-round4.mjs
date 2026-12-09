// Run from extracted Round4 root: node --experimental-default-type=module /path/to/gpt-regression.mjs
// Set ROOT to extracted Round4 root if not cwd.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
const root=process.env.ROOT||process.cwd();
const load=p=>import(pathToFileURL(resolve(root,p)));
const {Core,initState}=await load('sc-orchestrator/src/core.js');
const {proposeWiden}=await load('sc-orchestrator/src/schedule.mjs');
const {runSession,ACC}=await load('fly-monitor/src/runner.mjs');
let fail=0,pass=0;
async function test(name,fn){try{await fn();console.log('PASS',name);pass++}catch(e){console.log('FAIL',name,':',e.message);fail++}}
function rig(){const t=Date.parse('2026-12-15T16:00:00Z');const fly={state:'stopped',starts:0,async get(){return {id:'m',state:this.state}},async start(){this.starts++;this.state='started'},async stop(){this.state='stopped'}};const s=initState({enabled:true}); const c=new Core({state:s,fly,now:()=>t,env:{CAP_USD:'4.50',RATE_USD_HOUR:'0.01834',IDLE_USD_MONTH:'0.30'}});c.ensureMonth(t);return {c,s,fly,t}}
await test('manual start honors exhausted monthly cap',async()=>{const {c,s,fly}=rig();s.month.runtimeMin=20000;await c.control({action:'start',minutes:30});assert.equal(fly.starts,0)});
await test('manual sweep honors exhausted monthly cap',async()=>{const {c,s,fly}=rig();s.month.runtimeMin=20000;await c.control({action:'sweep-now'});assert.equal(fly.starts,0)});
await test('manual running session stops at cap',async()=>{const {c,s,fly}=rig();await c.control({action:'start',minutes:30});s.month.runtimeMin=20000;await c.tick();assert.equal(fly.state,'stopped')});
await test('recovery never starts after breaker or budget cap',async()=>{const {c,s,fly}=rig();await c.control({action:'start',minutes:30});fly.state='stopped';s.breaker={reason:'denied'};s.month.runtimeMin=20000;await c.tick();assert.equal(fly.starts,1)});
await test('failed shutdown does not claim session ended',async()=>{const {c,s,fly}=rig();await c.control({action:'start',minutes:30});fly.stop=async()=>{throw Error('API down')};await c.control({action:'kill'});assert.ok(s.session || s.pendingStop,'still running but session cleared');});
await test('midnight widening gives valid local times or explicit date-crossing window',()=>{const p=proposeWiden(Date.parse('2026-12-15T08:05:00Z'),initState().cfg);assert.ok(p.to.every(x=>/^([01]\d|2[0-3]):[0-5]\d$/.test(x)),JSON.stringify(p))});
await test('failed signal is not committed as delivered baseline',async()=>{const LIVE=JSON.parse(readFileSync(resolve(root,'round2/poc/fixtures/live-2026-12-08.json'))).pages;const page=a=>`<html><body>${a.join('\n')}</body></html>`;const newA=LIVE[ACC][0].replaceAll('23143','29999');let t=Date.parse('2026-12-15T16:15:00Z');let n=0;const sends=[];const beats=[];await runSession({session:{sessionId:'s',endAt:t+100000},now:()=>t,sleep:async ms=>{t+=ms},fetchPage:async p=>{t+=1500;return {status:200,html:page(p===ACC?(++n===1?LIVE[ACC]:[newA,...LIVE[ACC]]):(LIVE[p]||LIVE[ACC])),ms:1500}},signal:async x=>{sends.push(x);return {error:'HTTP 503'}},orch:{beat:async b=>{beats.push(b);return {}}}});assert.ok(sends.some(s=>s.productIds.includes('29999')),'fixture did not trigger');assert.ok(!beats.at(-1).snapshot[ACC]['29999'] || sends.filter(s=>s.level==='available'&&s.productIds.includes('29999')).length>1,'failed handoff silently committed; no retry')});
console.log(`${pass} passed; ${fail} failed`);process.exitCode=fail?1:0;
