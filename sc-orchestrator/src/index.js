// RatLab SC orchestrator (staging). See core.js for the logic and ../README.md for the design.
import { Core, initState } from './core.js';

const FLY_API = 'https://api.machines.dev/v1';
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
async function hmac(key, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
function safeEq(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
export async function verify(key, ts, sig, body, now = Date.now()) {
  if (!key || !ts || !sig || Math.abs(now - Number(ts)) > 120000) return false;
  return safeEq(await hmac(key, `${ts}.${body}`), sig);
}
export async function signedHeaders(key, body, ts = Date.now()) {
  return { 'X-RL-Ts': String(ts), 'X-RL-Sig': await hmac(key, `${ts}.${body}`), 'content-type': 'application/json' };
}

function flyClient(env) {
  const tok = String(env.FLY_API_TOKEN || '').replace(/^\uFEFF/, '').trim();
  // macaroon tokens from `fly tokens create` start with "FlyV1 " and are sent as-is; older personal tokens use Bearer
  const h = { Authorization: tok.startsWith('FlyV1 ') ? tok : `Bearer ${tok}`, 'content-type': 'application/json' };
  const base = `${FLY_API}/apps/${env.FLY_APP}/machines`;
  const call = async (path, method = 'GET') => {
    const r = await fetch(base + path, { method, headers: h, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error(`Fly ${method} ${path || '/'} -> ${r.status}`);
    return r.json().catch(() => ({}));
  };
  let id = null;
  return {
    async get() { const list = await call(''); const m = list.find(x => x.config?.metadata?.role === 'sc-monitor') ?? list[0]; id = m?.id; return m ? { id: m.id, region: m.region, state: m.state } : null; },
    async start() { if (!id) await this.get(); await call(`/${id}/start`, 'POST'); },
    async stop() { if (!id) await this.get(); await call(`/${id}/stop`, 'POST'); },
  };
}

export class Orch {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.nonces = new Map(); }
  async load() { return initState((await this.ctx.storage.get('s')) ?? {}); }
  async core() {
    const s = await this.load();
    return new Core({ state: s, fly: flyClient(this.env), env: this.env, report: st => this.report(s, st) });
  }
  async save(c) { await this.ctx.storage.put('s', c.s); }
  async report(s, state) {
    if (!this.env.HEARTBEAT_URL || !this.env.SIGNAL_KEY) return;
    const c = new Core({ state: s, fly: null, env: this.env });
    const sum = c.summary(state);
    const body = JSON.stringify({ nonce: crypto.randomUUID(), ...sum, state: state === 'error' ? 'error' : sum.state });
    const r = await fetch(this.env.HEARTBEAT_URL, { method: 'POST', headers: await signedHeaders(this.env.SIGNAL_KEY, body), body, signal: AbortSignal.timeout(10000) }).catch(e => ({ status: 0, text: async () => String(e) }));
    s.lastReport = { at: Date.now(), status: r.status, reply: (await r.text().catch(() => '')).slice(0, 200) };
  }
  async tick() {
    const c = await this.core(); const sum = await c.tick();
    const min = new Date().getUTCMinutes();
    if (c.s.session || min % 15 === 0) await this.report(c.s, sum.state);
    await this.save(c);
    return sum;
  }
  replay(nonce) {
    const t = Date.now(); for (const [k, v] of this.nonces) if (t - v > 300000) this.nonces.delete(k);
    if (!nonce) return false; if (this.nonces.has(nonce)) return true; this.nonces.set(nonce, t); return false;
  }
  async fetch(req) {
    if (new URL(req.url).pathname === '/__tick') { try { return Response.json(await this.tick()); } catch (e) { return Response.json({ ok: false, error: String(e) }, { status: 500 }); } }
    const url = new URL(req.url), body = req.method === 'POST' ? await req.text() : '';
    const ts = req.headers.get('X-RL-Ts'), sig = req.headers.get('X-RL-Sig');
    const monitorPaths = ['/session', '/beat', '/connectivity'], ownerPaths = ['/wake', '/control', '/status'];
    const key = monitorPaths.includes(url.pathname) ? this.env.SIGNAL_KEY : ownerPaths.includes(url.pathname) ? this.env.ORCH_KEY : null;
    if (!key) return Response.json({ ok: false, error: 'not found' }, { status: 404 });
    if (!(await verify(key, ts, sig, body))) return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
    let msg = {}; try { msg = body ? JSON.parse(body) : {}; } catch { return Response.json({ ok: false, error: 'bad json' }, { status: 400 }); }
    if (req.method === 'POST' && this.replay(msg.nonce)) return Response.json({ ok: false, error: 'replayed' }, { status: 409 });
    const c = await this.core();
    let out;
    switch (url.pathname) {
      case '/session': out = c.session(); break;
      case '/beat': out = await c.beat(msg); break;
      case '/connectivity': out = c.connectivity(msg); break;
      case '/wake': out = await c.wake(msg); break;
      case '/control':
        // Connection checks with Drop Watch staging: a signed heartbeat, and a record-only 'listed' signal (never alerts).
        if (msg.action === 'test-heartbeat') { await this.report(c.s, 'test'); out = { ok: true, sent: !!this.env.HEARTBEAT_URL }; break; }
        if (msg.action === 'test-signal') {
          // level 'listed' is record-only; level 'discovered' sends the owner a test discovery alert (test: true, a fake id)
          const lvl = msg.level === 'discovered' ? 'discovered' : 'listed', id = lvl === 'discovered' ? `test-${Date.now()}` : '0';
          const body = JSON.stringify({ v: 1, nonce: crypto.randomUUID(), source: 'direct', level: lvl, test: true, productIds: [id],
            products: [{ id, name: lvl === 'discovered' ? 'RatLab TEST discovery (not a real product)' : 'RatLab connection test (record-only)',
              url: lvl === 'discovered' ? 'https://www.scottycameron.com/store/' : null, price: null, category: 'test', state: 'listed' }],
            path: '/test', observedAt: Date.now(), monitor: { session: 'orchestrator-test' } });
          const r = await fetch(this.env.SIGNAL_URL, { method: 'POST', headers: await signedHeaders(this.env.SIGNAL_KEY, body), body, signal: AbortSignal.timeout(10000) }).catch(e => ({ status: 0, text: async () => String(e) }));
          out = { ok: r.status === 200, status: r.status, reply: (await r.text()).slice(0, 500) }; break;
        }
        out = await c.control(msg); break;
      case '/status': out = c.summary('status'); break;
    }
    await this.save(c);
    return Response.json(out);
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
