import assert from 'node:assert/strict';
import {rig,test,done,T0,K,addSub} from './rig.mjs';
import {loadConfig} from '../src/config.js';
const key=Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
const staging={DEPLOY_ENV:'staging',DELIVERY_MODE:'owner',PUBLIC_API_ORIGIN:'https://staging-api.ratlabgolf.com',SITE_ORIGINS:'https://staging.ratlabgolf.com',BACKUP_KEY:key,ALLOW_RESTORE:'1'};
await test('R5-1 missing or invalid dispatch switch must not enable real alerts',async()=>{
 for(const val of [undefined,'typo']) {const r=rig({env:{...staging,DISPATCH_ENABLED:val}});try {await addSub(r,'ratlab',true);await r.w.enqueue({id:'live',kind:'live',level:'live',title:'live',audience:'members',expires:T0+180000});await r.w.dispatch();assert.equal(r.pushes.length,0,`DISPATCH_ENABLED=${val} permitted send`);}finally{r.restore();}}
});
await test('R5-2 backup restore must preserve the currently engaged kill switch',async()=>{
 const r=rig({env:{...staging,DISPATCH_ENABLED:'1'}});try{await r.w.s.put(K('kill'),{on:false});const b=await (await r.w.backup()).json();await r.w.s.put(K('kill'),{on:true});const res=await r.w.restore(new Request('https://example.test/admin/restore',{method:'POST',body:JSON.stringify(b)}));assert.equal(res.status,200);assert.equal((await r.w.killState()).on,true,'restore re-enabled dispatch');}finally{r.restore();}
});
await test('R5-3 restore must refuse a backup from another environment even if the key matches',async()=>{
 const r=rig({env:{...staging,DISPATCH_ENABLED:'0'}});try{const b=await (await r.w.backup()).json();r.w.env={...r.w.env,DEPLOY_ENV:'production',PUBLIC_API_ORIGIN:'https://api.ratlabgolf.com',SITE_ORIGINS:'https://ratlabgolf.com'};const res=await r.w.restore(new Request('https://example.test/admin/restore',{method:'POST',body:JSON.stringify(b)}));assert.ok(res.status>=400,'cross-environment restore accepted');}finally{r.restore();}
});
await test('R5-4 staging callback origin must be explicitly pinned to the staging API',async()=>{
 const c=loadConfig({...staging,PUBLIC_API_ORIGIN:'https://unrelated.example.test'});assert.equal(c.ok,false,'unrelated callback origin accepted');
});
done();
