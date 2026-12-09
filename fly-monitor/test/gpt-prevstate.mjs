// Offline tests for one monitoring session, using the live catalog markup captured Dec 8, 2026.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runSession, ACC } from '../src/runner.mjs';
import { parseTilesAuto } from '../src/lib/parse.mjs';

const LIVE = JSON.parse(readFileSync(new URL('../../round2/poc/fixtures/live-2026-12-08.json', import.meta.url))).pages;
const page = arts => `<html><body><p>Showing ${arts.length} results</p>${arts.join('\n')}</body></html>`;
const toAvailable = a => a.replace(/<a class="disAddtoCardBtn"([^>]*?)href="javascript:void\(0\)" id="AddToCartSimple-(\d+)"([^>]*?) style="display: none;">SOLD OUT<\/a>/,
  (_, x, id, y) => `<a class=""${x}href="/store/scottyproduct/addtocartplp/?productId=${id}" id="AddToCartSimple-${id}"${y}>Add To Cart</a>`).replace('tocart disAddtoCardDiv', 'tocart');
const STORE = LIVE[ACC].slice(0, 6);   // the /store/ landing page is not captured yet; stand-in tiles
const NEW_ACC = LIVE[ACC][0].replaceAll('23143', '29999').replace(/cookie-cutter-scotty-dog-ornament-scotty-blue/g, 'club-cameron-test-headcover').replace('Cookie Cutter Scotty Dog Ornament', 'Club Cameron Test Headcover');

// A fake clock: sleep advances time. fetch scripts are per path, by call count.
function rig({ scripts = {}, endMin = 10, baseline, beatReply = () => ({}) }) {
  let t = Date.parse('2026-12-15T16:15:00Z');
  const calls = {}, signals = [], beats = [];
  const fetchPage = async path => {
    const i = calls[path] = (calls[path] ?? 0) + 1;
    const s = scripts[path] ?? (() => ({ status: 200, html: page(LIVE[path] ?? STORE) }));
    t += 1500;
    return { ms: 1500, ...s(i) };
  };
  const session = { sessionId: 's1', endAt: t + endMin * 60e3, baseline };
  return { run: () => runSession({ fetchPage, session, now: () => t, sleep: async ms => { t += ms; },
    orch: { beat: async b => { beats.push(b); return beatReply(b); } }, signal: async s => { signals.push(s); return { ok: true }; } }), signals, beats, calls };
}

let n = 0; const ok = async (name, fn) => { await fn(); n++; console.log('ok', name); };


await ok('a product added mid-session then removed reports immediately preceding available state', async()=>{
 const r=rig({scripts:{[ACC]:i=>({status:200,html:page(i<3?LIVE[ACC]:i<6?[NEW_ACC,...LIVE[ACC]]:LIVE[ACC])})}});
 await r.run(); const u=r.signals.find(s=>s.level==='unavailable' && s.productIds.includes('29999'));
 assert.ok(u); assert.equal(u.products.find(p=>p.id==='29999').prevState,'available');
});
