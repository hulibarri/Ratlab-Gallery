// Wednesday Gallery drawing detection (v3, Dec 9, 2026). Offline replay of the Dec 9 miss.
// BEFORE = the real Gallery catalog captured Dec 8, 2026 21:55 UTC (run 48169736289): 3 putters, all SOLD OUT.
// AFTER  = Dec 9's page was NOT captured (the monitor keeps no HTML). It is built from the real Dec 8 tile markup with
//          new ids, names and slugs and a visible ENTER TO BUY control. Clearly synthetic; the structure is the real one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runSession } from '../src/runner.mjs';
import { parseTilesAuto, parseDeadline } from '../src/lib/parse.mjs';
import { InventoryWatch, wellFormed } from '../src/lib/inventory-watch.mjs';

const LIVE = JSON.parse(readFileSync(new URL('../../round2/poc/fixtures/live-2026-12-08.json', import.meta.url))).pages;
const G = '/store/gallery-putters/';
const page = (arts, banner = '') => `<html><body>${banner}<p>Showing ${arts.length} results</p>${arts.join('\n')}</body></html>`;
const DEC8 = LIVE[G];
const NEW = [['23301', 'gallery-test-newport-2-a', 'Gallery Test Newport 2', '$1,250.00'], ['23302', 'gallery-test-fastback-b', 'Gallery Test Fastback', '$1,100.00'], ['23303', 'gallery-test-squareback-c', 'Gallery Test Squareback', '$1,150.00']];
const BTN = { drawing: 'ENTER TO BUY', soon: 'COMING SOON', closed: 'DRAWING CLOSED', sold: 'SOLD OUT' };
function tile(i, state) {
  const [id, slug, name, price] = NEW[i], src = DEC8[i % 3];
  const oldId = src.match(/productTile-(\d+)/)[1], oldSlug = src.match(/\/store\/([a-z0-9-]+)"/)[1], oldName = src.match(/title="([^"]+)"/)[1];
  let a = src.replaceAll(oldId, id).replaceAll(oldSlug, slug).replaceAll(`title="${oldName}"`, `title="${name}"`).replace(`>${oldName}<`, `>${name}<`)
    .replace(/(price-span"[^>]*>)\s*[^<]+/, (_, a) => `${a} ${price} `).replace('<img>', `<img src="https://www.scottycameron.com/store/content/images/gallery/${id}.jpg">`);
  if (state !== 'sold') a = a.replace(/ style="display: none;">SOLD OUT<\/a>/, `>${BTN[state]}</a>`);
  return a;
}
const after = (state = 'drawing', n = 3) => [0, 1, 2].slice(0, n).map(i => tile(i, state));

function rig({ scripts = {}, endMin = 12, baseline, extraPages = {} }) {
  let t = Date.parse('2026-12-09T16:28:00Z');
  const calls = {}, signals = [], beats = [], logs = [];
  const fetchPage = async path => {
    const i = calls[path] = (calls[path] ?? 0) + 1; t += 1500;
    if (extraPages[path]) return { ms: 1500, ...extraPages[path](i) };
    const s = scripts[path] ?? (() => ({ status: 200, html: page(LIVE[path] ?? LIVE['/store/accessories/'].slice(0, 6)) }));
    return { ms: 1500, ...s(i) };
  };
  const session = { sessionId: 's-wed', endAt: t + endMin * 60e3, baseline };
  return { run: () => runSession({ fetchPage, session, now: () => t, sleep: async ms => { t += ms; }, log: (k, o) => logs.push([k, o]),
    orch: { beat: async b => { beats.push(b); return {}; } }, signal: async s => { signals.push(s); return { ok: true }; } }), signals, beats, calls, logs, now: () => t };
}
const base = () => ({ [G]: Object.fromEntries(parseTilesAuto(page(DEC8)).map(x => [x.id, x.state])) });
let n = 0; const ok = async (name, fn) => { await fn(); n++; console.log('ok', name); };

await ok('a cold monitor baseline must detect a drawing already open', async () => {
 const r=rig({baseline:{},scripts:{[G]:()=>({status:200,html:page(after())})}});
 await r.run(); assert.equal(r.signals.filter(s=>s.level==='drawing').length,1);
});
