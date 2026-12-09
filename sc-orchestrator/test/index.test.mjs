// Durable Object hardening (GPT round 4 finding 5): serialized state changes, required and persisted nonces, method/path
// binding, timestamp checks, body limits, Fly exit codes. Fake storage and a fake fetch (no network).
import assert from 'node:assert/strict';
import { Orch, verify, signedHeaders, lastExit, readCapped } from '../src/index.js';

const KEY = 'sig-test-key', OKEY = 'orch-test-key';
let machine = { id: 'm1', region: 'lax', state: 'stopped', events: [] }, flyDelay = 0;
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url); calls.push([init.method ?? 'GET', u]);
  if (u.startsWith('https://api.machines.dev/')) {
    if (flyDelay) await new Promise(r => setTimeout(r, flyDelay));
    if (u.endsWith('/start')) machine.state = 'started';
    if (u.endsWith('/stop')) machine.state = 'stopped';
    return new Response(JSON.stringify(u.endsWith('/machines') ? [machine] : machine), { status: 200 });
  }
  return new Response('{"ok":true}', { status: 200 });     // Drop Watch heartbeat
};
function newOrch(store = new Map(), env = {}) {
  const ctx = { storage: { get: async k => structuredClone(store.get(k)), put: async (k, v) => { store.set(k, structuredClone(v)); } } };
  return { o: new Orch(ctx, { SIGNAL_KEY: KEY, ORCH_KEY: OKEY, FLY_APP: 'app', FLY_API_TOKEN: 'x', HEARTBEAT_URL: 'https://dw/signal/heartbeat', CAP_USD: '4.50', ...env }), store };
}
async function req(o, path, obj, { key = OKEY, v = 2, method = 'POST', signPath = path, ts = Date.now(), raw } = {}) {
  const body = raw ?? (method === 'POST' ? JSON.stringify(obj) : '');
  const h = await signedHeaders(key, body, ts, { v, method, url: 'https://x' + signPath });
  const r = await o.fetch(new Request('https://x' + path, { method, headers: h, body: method === 'POST' ? body : undefined }));
  return { status: r.status, json: await r.json() };
}
const nonce = () => crypto.randomUUID();
let n = 0; const ok = async (name, fn) => { await fn(); n++; console.log('ok', name); };

await ok('v2 signature binds the path: a /control signature replayed on /wake is rejected', async () => {
  const { o } = newOrch();
  assert.equal((await req(o, '/control', { action: 'enable', nonce: nonce() })).status, 200);
  assert.equal((await req(o, '/wake', { reason: 'discord-incoming', nonce: nonce() }, { signPath: '/control' })).status, 401);
});
await ok('v2 binds the method; v1 refused on monitor paths always, on owner paths unless ALLOW_V1_SIG=1', async () => {
  const { o } = newOrch();
  assert.equal((await req(o, '/beat', { nonce: nonce() }, { key: KEY, v: 1 })).status, 401);
  assert.equal((await req(o, '/control', { action: 'enable', nonce: nonce() }, { v: 1 })).status, 401);
  const { o: o2 } = newOrch(new Map(), { ALLOW_V1_SIG: '1' });
  assert.equal((await req(o2, '/control', { action: 'enable', nonce: nonce() }, { v: 1 })).status, 200);
  const body = '', ts = Date.now(), h = await signedHeaders(OKEY, body, ts, { v: 2, method: 'POST', url: 'https://x/status' });
  const r = await o.fetch(new Request('https://x/status', { method: 'GET', headers: h }));
  assert.equal(r.status, 401);
});
await ok('nonce required on POST; replay refused, also by a fresh object on the same storage', async () => {
  const { o, store } = newOrch();
  assert.equal((await req(o, '/control', { action: 'enable' })).status, 400);
  const nn = nonce();
  assert.equal((await req(o, '/control', { action: 'enable', nonce: nn })).status, 200);
  assert.equal((await req(o, '/control', { action: 'enable', nonce: nn })).status, 409);
  const { o: again } = newOrch(store);
  assert.equal((await req(again, '/control', { action: 'enable', nonce: nn })).status, 409);
});
await ok('timestamps: non-numeric, non-finite and stale are rejected', async () => {
  for (const ts of ['NaN', 'Infinity', '1e400', 'abc', '']) assert.equal(await verify('k', ts, 'x', 'b', Date.now(), { v: 2 }), false);
  const { o } = newOrch();
  assert.equal((await req(o, '/control', { action: 'enable', nonce: nonce() }, { ts: Date.now() - 200000 })).status, 401);
});
await ok('request bodies over 64 KB are refused; replies are read with a cap', async () => {
  const { o } = newOrch();
  assert.equal((await req(o, '/control', null, { raw: JSON.stringify({ action: 'enable', nonce: nonce(), pad: 'x'.repeat(70000) }) })).status, 413);
  assert.equal((await readCapped(new Response('y'.repeat(100000)), 1000)).length, 1000);
});
await ok('concurrency: a kill arriving while a tick waits on Fly is applied after it, never overwritten', async () => {
  const { o, store } = newOrch();
  await req(o, '/control', { action: 'enable', nonce: nonce() });
  machine.state = 'started'; flyDelay = 50;
  const tick = o.fetch(new Request('https://internal/__tick', { method: 'POST' }));
  const kill = req(o, '/control', { action: 'kill', nonce: nonce() });
  await Promise.all([tick, kill]); flyDelay = 0;
  assert.ok(store.get('s').killed, 'kill lost to a concurrent tick');
  assert.equal(machine.state, 'stopped');
  // and the next tick keeps it
  await o.fetch(new Request('https://internal/__tick', { method: 'POST' }));
  assert.ok(store.get('s').killed);
});
await ok('concurrency: a denial beat racing a tick keeps the breaker', async () => {
  const { o, store } = newOrch();
  await req(o, '/control', { action: 'enable', nonce: nonce() });
  machine.state = 'stopped'; flyDelay = 30;
  const a = o.fetch(new Request('https://internal/__tick', { method: 'POST' }));
  const b = req(o, '/beat', { state: 'blocked', breaker: { reason: '403' }, nonce: nonce() }, { key: KEY });
  const c = o.fetch(new Request('https://internal/__tick', { method: 'POST' }));
  await Promise.all([a, b, c]); flyDelay = 0;
  assert.ok(store.get('s').breaker);
});
await ok('Fly exit events: newest exit read with code, out-of-memory and requested-stop flags', () => {
  const m = { events: [
    { type: 'start', timestamp: 3 },
    { type: 'exit', timestamp: 2, request: { exit_event: { exit_code: 3, oom_killed: false, requested_stop: false } } },
    { type: 'exit', timestamp: 1, request: { exit_event: { exit_code: 0, requested_stop: true } } }] };
  assert.deepEqual(lastExit(m), { code: 3, oom: false, requested: false, at: 2 });
  assert.equal(lastExit({ events: [] }), null); assert.equal(lastExit({}), null);
});
await ok('heartbeat report returns false on a non-2xx and true on {ok:true}', async () => {
  const { o } = newOrch(); const s = (await o.load());
  assert.equal(await o.report(s, 'test'), true);
  const real = globalThis.fetch; globalThis.fetch = async () => new Response('busy', { status: 503 });
  assert.equal(await o.report(s, 'test'), false); globalThis.fetch = real;
});
await ok('GPT round 6: warning acknowledged only by JSON ok:true echoing the warning kind; pushed and duplicate recorded', async () => {
  const { o } = newOrch(); const s = await o.load(); const real = globalThis.fetch;
  const with_ = body => { globalThis.fetch = async () => new Response(body, { status: 200 }); };
  const a = { kind: 'denial', id: 'denial-1', msg: 'x' };
  try {
    for (const [body, want] of [['{}', false], ['', false], ['not json', false], ['{"ok":true}', false], ['{"ok":true,"warning":"cap-80"}', false],
      ['{"ok":"true","warning":"denial"}', false], ['{"ok":true,"warning":"denial","pushed":true}', true], ['{"ok":true,"warning":"denial","pushed":false,"duplicate":true}', true]]) {
      with_(body); assert.equal(await o.report(s, 'blocked', a), want, body);
    }
    assert.equal(s.lastReport.pushed, false); assert.equal(s.lastReport.duplicate, true);
    with_('{"ok":true,"warning":"denial","pushed":false,"held":true}'); assert.equal(await o.report(s, 'blocked', a), true, 'held warning is still acknowledged');
    assert.equal(s.lastReport.held, true); assert.equal(s.lastReport.pushed, false);
    with_('{}'); assert.equal(await o.report(s, 'running'), false, 'plain heartbeat with {} counted');
  } finally { globalThis.fetch = real; }
});
await ok('GET /baseline: owner-signed (ORCH_KEY) read-only export of the stored catalog; monitor key and unsigned refused', async () => {
  const { o, store } = newOrch();
  const s = await o.load(); s.baseline = { '/store/apparel/': { 21823: 'sold-out' } }; s.baselineAt = 1796803225525; await o.ctx.storage.put('s', s);
  const r = await req(o, '/baseline', null, { method: 'GET' });
  assert.equal(r.status, 200); assert.equal(r.json.ok, true); assert.deepEqual(r.json.baseline, { '/store/apparel/': { 21823: 'sold-out' } }); assert.equal(r.json.updatedAt, 1796803225525);
  assert.equal((await req(o, '/baseline', null, { method: 'GET', key: KEY })).status, 401);
  assert.equal((await o.fetch(new Request('https://x/baseline'))).status, 401);
});
console.log(`\n${n} durable-object hardening tests passed`);
