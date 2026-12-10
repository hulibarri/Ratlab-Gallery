import assert from 'node:assert/strict';
import { rig, users, addSub } from './rig.mjs';
import { monitorWarning } from '../src/combined.js';
const r=rig({env:{DEPLOY_ENV:'production',PUBLIC_API_ORIGIN:'https://api.ratlabgolf.com',SITE_ORIGINS:'https://gallery.ratlabgolf.com',DELIVERY_MODE:'owner',DISPATCH_ENABLED:'0',COMBINED_ALERTS:'1'}});
try {
  await users(r,[['ratlab',true],['m1',true]]);
  await addSub(r,'ratlab',true); await addSub(r,'m1',false);
  assert.equal((await r.w.killState()).on,true);
  const reported=await monitorWarning(r.w,'denial',{test:true});
  await r.w.dispatch();
  console.log(JSON.stringify({reportedPushed:reported,actualPushRequests:r.pushes.length,held:(await r.w.killState()).on}));
  assert.equal(r.pushes.length,1,'Held-phase plan requires exactly one owner warning, but ordinary warnings cannot pass the hold.');
} finally {r.restore();}
