// RatLab SC orchestrator (staging). See core.js for the logic and ../README.md for the design.
//
// Hardening (GPT round 4): every request and cron tick runs one at a time through a per-object queue, so a tick that is
// waiting on the Fly API can never interleave with a beat or an owner command and overwrite the breaker, kill switch,
// session or baseline. Signatures v2 bind method and path; nonces are required on POST and kept in storage for 10 min;
// timestamps must be finite and within 2 min; request bodies are capped at 64 KB and every reply read is capped.
import { Core, initState } from './core.js';

const FLY_API = 'https://api.machines.dev/v1';
const MAX_BODY = 65536, NONCE_TTL = 10 * 60000;
// Orchestrator warning kinds -> Drop Watch heartbeat `warning` values. Drop Watch pushes the owner once per value per 6 h.
export const DW_KINDS = { denial: 'denial', 'start-failed': 'start-failed', 'stop-failed': 'stop-failed', 'cap-80': 'cap-80', 'cap-reached': 'cap-reached',
  'monitor-silent': 'monitor-silent', 'monitor-crashing': 'monitor-crashing', 'fly-unreachable': 'fly-unreachable', 'monitor-exited': 'monitor-exited' };
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
function safeEq(a, b) { if (typeof a !== 'string' || a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
const sigMsg = (v, ts, method, path, body) => (v === 2 ? `${ts}.${method}.${path}.${body}` : `${ts}.${body}`);
// v1: HMAC(ts.body). v2: HMAC(ts.METHOD.path.body).
export async function verify(key, ts, sig, body, now = Date.now(), { v = 1, method = 'POST', path = '/' } = {}) {
  const n = Number(ts);
  if (!key || !ts || !sig || !/^\d{10,16}$/.test(String(ts)) || !Number.isFinite(n) || Math.abs(now - n) > 120000) return false;
  return safeEq(sig, await hmac(key, sigMsg(v, ts, method, path, body)));
}
export async function signedHeaders(key, body, ts = Date.now(), { v = 1, method = 'POST', url } = {}) {
  const path = url ? new URL(url).pathname : '/';
  return { 'X-RL-Ts': String(ts), 'X-RL-V': String(v), 'X-RL-Sig': await hmac(key, sigMsg(v, ts, method, path, body)), 'content-type': 'application/json' };
}
// Read at most max bytes of a reply.
export async function readCapped(r, max = MAX_BODY) {
  if (!r?.body) return typeof r?.text === 'function' ? String(await r.text()).slice(0, max) : '';
  const reader = r.body.getReader(); const parts = []; let n = 0;
  while (n < max) { const { done, value } = await reader.read(); if (done) break; parts.push(value); n += value.length; }
  reader.cancel().catch(() => {});
  const all = new Uint8Array(Math.min(n, max)); let o = 0; for (const p of parts) { const c = p.subarray(0, max - o); all.set(c, o); o += c.length; if (o >= max) break; }
  return new TextDecoder().decode(all);
}

// Most recent exit event of a machine, as Fly records it (code, out-of-memory, requested stop).
export function lastExit(m) {
  const ev = (m?.events ?? []).filter(e => e.type === 'exit').sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))[0];
  const x = ev?.request?.exit_event; if (!x) return null;
  return { code: Number.isFinite(x.exit_code) ? x.exit_code : null, oom: !!x.oom_killed, requested: !!x.requested_stop, at: ev.timestamp ?? null };
}
function flyClient(env) {
  const tok = String(env.FLY_API_TOKEN || '').replace(/^﻿/, '').trim();
  // macaroon tokens from `fly tokens create` start with "FlyV1 " and are sent as-is; older personal tokens use Bearer
  const h = { Authorization: tok.startsWith('FlyV1 ') ? tok : `Bearer ${tok}`, 'content-type': 'application/json' };
  const base = `${FLY_API}/apps/${env.FLY_APP}/machines`;
  const call = async (path, method = 'GET') => {
    const r = await fetch(base + path, { method, headers: h, signal: AbortSignal.timeout(15000) });
    const text = await readCapped(r, 1 << 20);
    if (!r.ok) throw new Error(`Fly ${method} ${path || '/'} -> ${r.status}`);
    try { return JSON.parse(text); } catch { return {}; }
  };
  let id = null;
  return {
    async get() {
      const list = await call(''); const m0 = list.find(x => x.config?.metadata?.role === 'sc-monitor') ?? list[0]; id = m0?.id;
      if (!m0) return null;
      const m = await call(`/${id}`);                    // the single-machine read carries the event log (exit codes)
      return { id: m.id ?? id, region: m.region ?? m0.region, state: m.state ?? m0.state, exit: lastExit(m) };
    },
    async start() { if (!id) await this.get(); await call(`/${id}/start`, 'POST'); },
    async stop() { if (!id) await this.get(); await call(`/${id}/stop`, 'POST'); },
  };
}

export class Orch {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.q = Promise.resolve(); }
  // One at a time: load, work (including Fly calls), save.
  serial(fn) { const p = this.q.then(fn, fn); this.q = p.catch(() => {}); return p; }
  async load() { return initState((await this.ctx.storage.get('s')) ?? {}); }
  async core() {
    const s = await this.load();
    return new Core({ state: s, fly: flyClient(this.env), env: this.env, report: (st, alert) => this.report(s, st, alert) });
  }
  async save(c) { await this.ctx.storage.put('s', c.s); }
  // Heartbeat to Drop Watch staging. Returns true only on a 2xx that is not ok:false.
  async report(s, state, alert = null) {
    if (!this.env.HEARTBEAT_URL || !this.env.SIGNAL_KEY) return false;
    const c = new Core({ state: s, fly: null, env: this.env });
    const sum = c.summary(state);
    // Drop Watch contract (Dec 9): warning = kind (one private push per kind per 6 h), warningMsg <= 160 chars, test:true = TEST push only.
    const warning = alert ? (DW_KINDS[alert.kind] ?? 'start-failed') : undefined;
    const body = JSON.stringify({ nonce: crypto.randomUUID(), ...sum, state: ['error', 'blocked'].includes(state) ? state : sum.state,
      ...(alert ? { warning, warningMsg: String(alert.msg).slice(0, 160), warningId: alert.id, test: !!alert.test } : {}) });
    const v = +(this.env.SIGNAL_SIG_V || 1);
    let status = 0, reply = '';
    try {
      const r = await fetch(this.env.HEARTBEAT_URL, { method: 'POST', headers: await signedHeaders(this.env.SIGNAL_KEY, body, Date.now(), { v, url: this.env.HEARTBEAT_URL }), body, signal: AbortSignal.timeout(10000) });
      status = r.status; reply = await readCapped(r, 4096);
    } catch (e) { reply = String(e); }
    // GPT round 6: acknowledged only on a 2xx whose body is JSON with ok === true; for a warning, Drop Watch must also echo
    // the warning kind it accepted. pushed (push service accepted) and duplicate (same warningId seen) are recorded; device
    // display is confirmed only by the owner. Empty, unparseable or mismatched replies are not acknowledgement.
    let j = null; try { j = JSON.parse(reply); } catch { j = null; }
    const ack = status >= 200 && status < 300 && !!j && typeof j === 'object' && j.ok === true && (!alert || j.warning === warning);
    s.lastReport = { at: Date.now(), status, reply: reply.slice(0, 200), warning: alert?.kind ?? null, ack,
      pushed: j && typeof j.pushed === 'boolean' ? j.pushed : null, duplicate: j?.duplicate === true, held: j?.held === true };
    return ack;
  }
  async tick() {
    const c = await this.core(); const sum = await c.tick();
    const min = new Date().getUTCMinutes();
    if (c.s.session || c.s.pendingStop || min % 15 === 0) await this.report(c.s, sum.state);
    await this.save(c);
    return sum;
  }
  // Persisted replay check (survives restarts of the object).
  async replayed(nonce) {
    const t = Date.now();
    const seen = (await this.ctx.storage.get('nonces')) ?? {};
    for (const [k, v] of Object.entries(seen)) if (t - v > NONCE_TTL) delete seen[k];
    if (seen[nonce]) return true;
    seen[nonce] = t; await this.ctx.storage.put('nonces', seen);
    return false;
  }
  fetch(req) { return this.serial(() => this.handle(req)); }
  async handle(req) {
    const url = new URL(req.url);
    if (url.pathname === '/__tick') { try { return Response.json(await this.tick()); } catch (e) { return Response.json({ ok: false, error: String(e).slice(0, 300) }, { status: 500 }); } }
    if (+(req.headers.get('content-length') || 0) > MAX_BODY) return Response.json({ ok: false, error: 'too large' }, { status: 413 });
    const body = req.method === 'POST' ? await readCapped(req, MAX_BODY + 1) : '';
    if (body.length > MAX_BODY) return Response.json({ ok: false, error: 'too large' }, { status: 413 });
    const ts = req.headers.get('X-RL-Ts'), sig = req.headers.get('X-RL-Sig'), v = req.headers.get('X-RL-V') === '2' ? 2 : 1;
    const monitorPaths = ['/session', '/beat', '/connectivity'], ownerPaths = ['/wake', '/control', '/status', '/baseline'];
    const key = monitorPaths.includes(url.pathname) ? this.env.SIGNAL_KEY : ownerPaths.includes(url.pathname) ? this.env.ORCH_KEY : null;
    if (!key) return Response.json({ ok: false, error: 'not found' }, { status: 404 });
    // The monitor always signs v2. v1 is accepted on the owner paths only while ALLOW_V1_SIG is "1" (Drop Watch moving to v2).
    if (v === 1 && (monitorPaths.includes(url.pathname) || this.env.ALLOW_V1_SIG !== '1')) return Response.json({ ok: false, error: 'signature v2 required' }, { status: 401 });
    if (!(await verify(key, ts, sig, body, Date.now(), { v, method: req.method, path: url.pathname }))) return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    let msg = {}; try { msg = body ? JSON.parse(body) : {}; } catch { return Response.json({ ok: false, error: 'bad json' }, { status: 400 }); }
    if (req.method === 'POST') {
      if (typeof msg.nonce !== 'string' || msg.nonce.length < 8 || msg.nonce.length > 100) return Response.json({ ok: false, error: 'nonce required' }, { status: 400 });
      if (await this.replayed(msg.nonce)) return Response.json({ ok: false, error: 'replayed' }, { status: 409 });
    } else if (url.pathname !== '/status' && url.pathname !== '/baseline') return Response.json({ ok: false, error: 'POST required' }, { status: 405 });
    const c = await this.core();
    let out;
    switch (url.pathname) {
      case '/session': out = c.session(); if (out.run) out.signalSigV = +(this.env.SIGNAL_SIG_V || 1); break;
      case '/beat': out = await c.beat(msg); break;
      case '/connectivity': out = await c.connectivity(msg); break;
      case '/wake': out = await c.wake(msg); break;
      case '/control':
        // Connection checks with Drop Watch staging: a signed heartbeat, and a record-only 'listed' signal (never alerts).
        if (msg.action === 'test-heartbeat') { out = { ok: await this.report(c.s, 'test'), sent: !!this.env.HEARTBEAT_URL, last: c.s.lastReport }; break; }
        if (msg.action === 'test-signal') {
          // level 'listed' is record-only; level 'discovered' sends the owner a test discovery alert (test: true, a fake id)
          const lvl = msg.level === 'discovered' ? 'discovered' : 'listed', id = lvl === 'discovered' ? `test-${Date.now()}` : '0';
          const sbody = JSON.stringify({ v: 1, nonce: crypto.randomUUID(), eventId: crypto.randomUUID().replace(/-/g, ''), attempt: 1, source: 'direct', level: lvl, test: true, productIds: [id],
            products: [{ id, name: lvl === 'discovered' ? 'RatLab TEST discovery (not a real product)' : 'RatLab connection test (record-only)',
              url: lvl === 'discovered' ? 'https://www.scottycameron.com/store/' : null, price: null, category: 'test', state: 'listed' }],
            path: '/test', observedAt: Date.now(), monitor: { session: 'orchestrator-test' } });
          const sv = +(this.env.SIGNAL_SIG_V || 1);
          const r = await fetch(this.env.SIGNAL_URL, { method: 'POST', headers: await signedHeaders(this.env.SIGNAL_KEY, sbody, Date.now(), { v: sv, url: this.env.SIGNAL_URL }), body: sbody, signal: AbortSignal.timeout(10000) }).catch(e => ({ status: 0, text: async () => String(e) }));
          out = { ok: r.status === 200, status: r.status, reply: (await readCapped(r, 4096)).slice(0, 500) }; break;
        }
        out = await c.control(msg); break;
      case '/status': out = c.summary('status'); break;
      // Read-only export for Drop Watch's one-time product seeding: the stored catalog baseline exactly as kept.
      case '/baseline': out = { ok: true, baseline: c.s.baseline ?? {}, updatedAt: c.s.baselineAt ?? null }; break;
    }
    await this.save(c);
    return Response.json(out, { status: out?.status === 400 ? 400 : 200 });
  }
}

export default {
  // The Durable Object is a plain class (no RPC), so the cron reaches it through an internal fetch path that the public
  // fetch handler below refuses.
  async scheduled(_e, env, ctx) { const stub = env.ORCH.get(env.ORCH.idFromName('main')); ctx.waitUntil(stub.fetch(new Request('https://internal/__tick', { method: 'POST' }))); },
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/health') return Response.json({ ok: true, service: 'ratlab-sc-orchestrator' });
    if (url.pathname.startsWith('/__')) return Response.json({ ok: false, error: 'not found' }, { status: 404 });
    return env.ORCH.get(env.ORCH.idFromName('main')).fetch(req);
  },
};
