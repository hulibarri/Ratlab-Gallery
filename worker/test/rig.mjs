// Shared offline test rig for Drop Watch v4.1+. No network: Discord, push providers and storage are fakes.
import './test-env.mjs';                                            // V4.3 configuration defaults for offline tests
import { Watcher } from '../src/index.js';

export const T0 = Date.parse('2026-06-16T15:34:00Z');                 // Tue 8:34 AM PT
export const K = n => 'v41:' + n;
export const b64u = u8 => Buffer.from(u8).toString('base64url');
export const sha = async t => b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t))));
export async function realSub(host = 'fcm.googleapis.com') {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  return { endpoint: `https://${host}/fcm/send/${Math.random().toString(36).slice(2)}`, keys: { p256dh: b64u(raw), auth: b64u(crypto.getRandomValues(new Uint8Array(16))) } };
}
export const msg = (id, t, c, a = 'a') => ({ id: String(id), timestamp: new Date(t).toISOString(), content: c, author: { id: a, username: 'fixture' } });

let pass = 0, fail = 0; const results = [];
export async function test(name, fn) {
  try { await fn(); pass++; results.push({ name, ok: true }); console.log('PASS ' + name); }
  catch (e) { fail++; results.push({ name, ok: false, error: String(e && e.message || e) }); console.log('FAIL ' + name + '\n     ' + (e && e.message || e)); }
}
export function done() { console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); }

// A Watcher with fake storage, fake Discord (per-channel message lists or error codes) and a fake push service.
// Every outbound request is recorded in `egress` (url + host) BEFORE the fake answers, so isolation tests see attempts.
export function rig({ chans = [{ id: 'main', name: 'chat', mode: 'chat' }], env = {}, now = T0, discordViaEgress = false } = {}) {
  const data = new Map(); const putLog = [];
  const s = {
    get: async k => structuredClone(data.get(k)),
    put: async (k, v) => { putLog.push(typeof k === 'object' ? Object.keys(k) : [k]); if (typeof k === 'object') for (const [x, y] of Object.entries(k)) data.set(x, structuredClone(y)); else data.set(k, structuredClone(v)); },
    delete: async k => data.delete(k),
    list: async ({ prefix }) => new Map([...data].filter(([k]) => k.startsWith(prefix))),
    getAlarm: async () => null, setAlarm: async () => {},
  };
  const w = Object.create(Watcher.prototype); w.s = s; w.state = { storage: s };
  w.env = { DISCORD_TOKEN: 'fixture', DISCORD_CHANNEL_ID: 'main', DISCORD_AUTH_MODE: 'bot', ...env };
  w.channels = async () => chans.map(c => ({ guild: 'g', ...c }));
  const discord = {}, calls = [], pushes = [], pushStatus = [], egress = [], payloads = []; let pushHang = false;
  const fakeDiscord = async path => {
    calls.push(path);
    if (path === '/users/@me') return { ok: true, status: 200, json: async () => ({ id: 'bot', username: 'RatLab Bot' }) };
    if (discord.hang) return new Promise(() => {});                                   // Discord never answers
    const id = path.match(/channels\/([^/?]+)/)[1], src = discord[id];
    if (typeof src === 'number') return { ok: false, status: src, json: async () => ({ retry_after: 2 }) };
    const all = (src || []).slice().sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    const after = (path.match(/after=(\d+)/) || [])[1], limit = Number((path.match(/limit=(\d+)/) || [])[1] || 50);
    const got = after ? all.filter(m => BigInt(m.id) > BigInt(after)).slice(0, limit) : all.slice(-limit);
    return { ok: true, status: 200, json: async () => got.slice().reverse() };
  };
  if (!discordViaEgress) w.discord = fakeDiscord;
  // pushStatus entries: a number, or { status, retryAfter }, or 'hang' (never answers until aborted)
  w.fetchImpl = async (url, init = {}) => {
    egress.push({ url: String(url), host: String(url).split('/')[2] });
    if (String(url).startsWith('https://discord.com/api/v10')) return fakeDiscord(String(url).slice('https://discord.com/api/v10'.length));
    if (pushHang && PUSH_HOST(String(url).split('/')[2])) { pushes.push({ url, st: 'hang' }); return new Promise((_, rej) => { if (init.signal) init.signal.addEventListener('abort', () => rej(new Error('aborted'))); }); }
    let st = pushStatus.length ? pushStatus.shift() : 201;
    if (st === 'hang') { pushes.push({ url, st: 'hang' }); return new Promise((_, rej) => { if (init.signal) init.signal.addEventListener('abort', () => rej(new Error('aborted'))); }); }
    const ra = typeof st === 'object' ? st.retryAfter : null; if (typeof st === 'object') st = st.status;
    pushes.push({ url, st }); if (st === 0) throw new Error('network');
    return { status: st, ok: st >= 200 && st < 300, headers: { get: h => (h.toLowerCase() === 'retry-after' && ra != null ? String(ra) : null) } };
  };
  const pf = w.payloadFor.bind(w); w.payloadFor = (...a) => { const p = pf(...a); payloads.push(p); return p; };
  const realNow = Date.now; Date.now = () => now;
  return { w, data, discord, calls, pushes, pushStatus, egress, payloads, putLog, hangPushes: on => { pushHang = on; }, setNow: t => { now = t; }, now: () => now, restore: () => { Date.now = realNow; } };
}
export async function addSub(r, user, owner = false, host) {
  const sub = await realSub(host);
  const subs = (await r.w.s.get('subs')) || []; subs.push({ id: (await sha(sub.endpoint)).slice(0, 16), ...sub, owner, user, name: 'phone', added: 0 }); await r.w.s.put('subs', subs);
  return sub;
}
export async function users(r, list) { await r.w.s.put('users', Object.fromEntries(list.map(([k, vault]) => [k, { name: k, status: 'approved', vault }]))); }
export const PUSH_HOST = h => /googleapis|mozilla|apple|windows|ntfy/.test(h);

// Fake browser for sw.js: runs the real service-worker file and counts notifications shown.
import fs from 'node:fs'; import vm from 'node:vm';
// Fake phone: runs the REAL sw.js in a VM. The Cache API store can be shared between "restarts" (a new worker instance
// on the same phone), made to fail, or evicted; showNotification can be made to reject; every network call is recorded.
export function fakePhone(o = {}) {
  const handlers = {}, shown = [], posts = [], stores = o.stores || new Map();
  const asyncTick = () => new Promise(r => setTimeout(r, o.ioDelayMs || 0));      // real async gaps between storage calls
  const cacheOf = name => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name), fail = () => { if (o.storageFails) throw new Error('storage unavailable'); };
    return { match: async k => { await asyncTick(); fail(); return m.get(k); }, put: async (k, v) => { await asyncTick(); fail(); m.set(k, v); },
      keys: async () => { fail(); return [...m.keys()]; }, delete: async k => { await asyncTick(); fail(); return m.delete(k); } };
  };
  const caches = { open: async name => cacheOf(name) };
  let failShow = o.failShow || 0;
  const self = { caches, indexedDB: o.indexedDB || undefined, addEventListener: (t, f) => { handlers[t] = f; },
    registration: { showNotification: async (title, opt) => { await asyncTick(); if (failShow > 0) { failShow--; throw new Error('show failed'); } shown.push({ title, ...opt, closed: false }); }, getNotifications: async (f = {}) => shown.filter(n => !n.closed && (!f.tag || n.tag === f.tag)).map(n => ({ tag: n.tag, close() { n.closed = true; } })) },
    skipWaiting() {}, clients: { claim() {}, matchAll: async () => [], openWindow: async () => null } };
  class Response { constructor(b) { this.b = b; } async text() { return String(this.b); } }
  const swPath = ['../../sw.js', '../../site/sw.js'].map(x => new URL(x, import.meta.url)).find(u => fs.existsSync(u));   // repo layout, or the review package layout
  vm.runInNewContext(fs.readFileSync(swPath, 'utf8'), { self, caches, Response, fetch: async (u, init) => { posts.push({ u, body: init && init.body }); if (o.callbackHang) return new Promise((_, rej) => { if (init && init.signal) init.signal.addEventListener('abort', () => rej(new Error('aborted'))); }); if (o.callbackFails) throw new Error('offline'); if (o.onPost) return o.onPost(u, init); return {}; },
    Date, encodeURIComponent, String, Number, JSON, Math, Map, Promise, setTimeout, clearTimeout, AbortController, console });
  return { shown, posts, stores, evict: () => stores.clear(), setOffset: ms => { stores.set('rlg-clock', new Map([['/offset', new Response(String(ms))]])); },
    async click(n) { let p; await handlers.notificationclick({ notification: { ...n, close() { n.closed = true; } }, waitUntil: x => { p = x; } }); await p; },
    async push(payload) { let p; await handlers.push({ data: { json: () => payload, text: () => JSON.stringify(payload) }, waitUntil: x => { p = x; } }); await p; } };
}
