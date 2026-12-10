import assert from 'node:assert/strict';
import {rig, addSub, users, test, done} from './rig.mjs';
const env={DEPLOY_ENV:'production', DELIVERY_MODE:'members', MEMBER_DELIVERY_APPROVED:'approved by owner 2026-12-09', PUBLIC_API_ORIGIN:'https://api.ratlabgolf.com', SITE_ORIGINS:'https://gallery.ratlabgolf.com', DISPATCH_ENABLED:'1', COMBINED_ALERTS:'1', MEMBER_DEVICE_CAP:'1', NTFY_ENABLED:'1', NTFY_TOPIC:'test-fixture'};
await test('capacity fallback must not deliver via shared ntfy topic',async()=>{const r=rig({env}); try{await users(r,[['owner',true],['m1',true],['m2',true]]);await addSub(r,'owner',true);await addSub(r,'m1');await addSub(r,'m2');const subs=await r.w.s.get('subs'),us=await r.w.s.get('users');assert.equal(r.w.modeNow(subs,us),'owner');assert.equal(r.w.targetsFor({kind:'live',audience:'members'},subs,us).ok.some(x=>x.ntfy),false);}finally{r.restore();}});
done();
