// Service worker reminder display (GPT phase 2 review, item 1), beyond GPT's two regressions in gpt-phase2/.
// Offline VM; models iOS keeping every banner (same tag does not replace). Run: node test/sw-reminders.test.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const src = fs.readFileSync(new URL('../../sw.js', import.meta.url), 'utf8');
function rig(o = {}) {
  let now = 100000, step = 0; const shown = [], handlers = {}, posts = [];
  const stores = new Map(), cacheOf = name => { if (!stores.has(name)) stores.set(name, new Map()); const m = stores.get(name);
    return { match: async k => m.get(k), put: async (k, v) => { m.set(k, v); }, keys: async () => [...m.keys()], delete: async k => m.delete(k) }; };
  const caches = { open: async name => cacheOf(name) };
  class Response { constructor(b) { this.b = b; } async text() { return String(this.b); } }
  const self = { caches, addEventListener: (k, f) => handlers[k] = f, clients: { claim() {}, matchAll: async () => [] }, skipWaiting() {},
    registration: {
      getNotifications: async ({ tag } = {}) => { now += step; await new Promise(r => setTimeout(r, o.lookupDelay || 0)); return shown.filter(n => !n.closed && (!tag || n.tag === tag)).map(n => ({ title: n.title, body: n.body, data: n.data, close() { n.closed = true; } })); },
      showNotification: async (title, opt) => { shown.push({ title, ...opt, closed: false }); } } };
  const ctx = vm.createContext({ self, caches, Response, Date: { now: () => now }, Promise, Map, Set, Number, Math, String, JSON, encodeURIComponent, setTimeout, clearTimeout, console, AbortController,
    fetch: async (u, init) => { posts.push(JSON.parse(init.body)); return { ok: true }; } });
  vm.runInContext(src, ctx);
  return { shown, posts, open: () => shown.filter(n => !n.closed), slow(ms) { step = ms; },
    push(d) { let p; handlers.push({ data: { json: () => d } , waitUntil: v => p = v }); return p; } };
}
const base = { eid: 'ev1', tag: 'ev1', owner: true, title: 'Drop LIVE', exp: 400000, rcpt: 'https://api/receipt', rid: 'rid-00000001' };
let fails = 0;
async function test(name, fn) { try { await fn(); console.log('PASS', name); } catch (e) { fails++; console.log('FAIL', name); console.log('     ' + e.message); } }

await test('first alert then reminders 2..5 arriving together: exactly one banner, the newest number', async () => {
  const r = rig({ lookupDelay: 2 });
  await r.push({ ...base, rep: 1, body: 'first' });
  await Promise.all([2, 3, 4, 5].map(n => r.push({ ...base, rep: n, rid: 'rid-0000000' + n, body: `(${n})` })));
  assert.equal(r.open().length, 1); assert.equal(r.open()[0].body, '(5)');
});
await test('an older reminder arriving after a newer one does not go back in number and is never silent', async () => {
  const r = rig();
  await r.push({ ...base, rep: 1, body: 'first' });
  await r.push({ ...base, rep: 4, rid: 'rid-00000004', body: '(4)' });
  const before = r.shown.length;
  await r.push({ ...base, rep: 3, rid: 'rid-00000003', body: '(3)' });
  assert.equal(r.open().length, 1); assert.equal(r.open()[0].body, '(4)', 'still the newest reminder');
  assert.equal(r.shown.length, before + 1, 'something visible was shown (no silent push)');
  assert.equal(r.posts.at(-1).outcome, 'superseded');
});
await test('first display: expiry is rechecked after reading open notifications (nothing shown, nothing closed, receipt says expired)', async () => {
  const r = rig();
  await r.push({ ...base, eid: 'ev0', tag: 'ev0', owner: false, rep: 1, body: 'other' });
  r.slow(300);
  await r.push({ ...base, rep: 1, exp: 100150 });
  assert.equal(r.shown.filter(n => n.tag === 'ev1').length, 0); assert.equal(r.open().length, 1);
  assert.equal(r.posts.at(-1).outcome, 'expired');
});
await test('first-display de-duplication still holds: the same event id twice shows once', async () => {
  const r = rig();
  await Promise.all([r.push({ ...base, rep: 1, body: 'a' }), r.push({ ...base, rep: 1, body: 'a' })]);
  assert.equal(r.shown.filter(n => n.tag === 'ev1').length, 1);
  assert.deepEqual(r.posts.map(p => p.outcome).sort(), ['duplicate', 'shown']);
});
await test('receipts report how many banners of the event are on screen (1 = replaced, not stacked)', async () => {
  const r = rig();
  await r.push({ ...base, rep: 1, body: 'first' }); await r.push({ ...base, rep: 2, rid: 'rid-00000002', body: '(2)' });
  assert.deepEqual(r.posts.map(p => p.open), [1, 1]); assert.equal(r.posts[1].sw, 'sw-4.3.2c');
});
process.exitCode = fails ? 1 : 0;
