// RatLab Drop Watch v4.1 — reads authorized Discord channels and sends drop alerts to the RatLab Vault.
// Runs on Cloudflare Workers. All state lives in one Durable Object ("Watcher").
//
// Pipeline (each stage is separate and separately scheduled; see 05-design/ARCHITECTURE.md in the review package):
//   ingest()     Discord -> messages from every watched channel, paged, no storage writes
//   poll()       messages in event-time order -> engine.step() -> ONE atomic commit (cursors, engine, outbox, log, health)
//   dispatch()   outbox -> push providers. Serialized, durable per-device claims, bounded parallel sends with deadlines,
//                per-send freshness and permission checks, Retry-After, absolute expiry from the observation time.
//   history      off unless HISTORY_ENABLED=1 (collection needs the server's permission)
//
// Secrets (set outside the repo, never committed):
//   DISCORD_TOKEN        the RatLab bot token (DISCORD_AUTH_MODE=bot). A personal token is refused unless ALLOW_PERSONAL_TOKEN=1.
//   DISCORD_CHANNEL_ID   the main chat channel (more channels: WATCH_CHANNELS)
//   OWNER_PASSWORD       the owner's sign-in password
//   NTFY_TOPIC           optional; only used when NTFY_ENABLED=1 (rotate the old shared topic first)
//   SHADOW_READ_TOKEN    shadow deployment only: read token for /shadow/report
//
// SHADOW=1 turns this worker into a no-send shadow: it ingests the same stream, runs v3, v4 and v4.1 A/B/C side by side,
// and can only reach discord.com. It has no routes, no subscriptions, no VAPID keys, no owner repeats, no ntfy, no tests.

import { step, newState, isDropWindow, CANDIDATES } from './engine.js';
import * as V4 from './frozen/v4/engine.js';
import * as V3 from './frozen/v3.js';
export { isDropWindow };
export const VERSION = '4.1';
export const LEVELS = {
  heads: { level: 'heads', title: '🟠 Drop incoming', note: 'Store is slowing down (not confirmed)' },
  incoming: { level: 'heads', title: '🟠 Drop starting?', note: 'Store lagging and people calling it (not confirmed)' },
  live: { level: 'live', title: '🔴 Drop LIVE', note: 'Drop is live' },
};
const FRESH_MS = 3 * 60000;                      // older messages (catch-up after downtime) never confirm or push
const MAX_PAGES = 5;                             // up to 500 new messages per channel per poll; the rest next poll
const TTL_MS = { live: 180000, heads: 120000, incoming: 120000 };   // validity measured from the triggering message's time
const RETRY_MS = [3000, 10000, 30000];           // transient push failures (network, 429, 5xx)
const SEND_DEADLINE_MS = 8000, SEND_CONCURRENCY = 6, LEASE_MS = SEND_DEADLINE_MS + 4000;
const KEEP_DECISIONS = 300, KEEP_JOURNAL = 100, KEEP_ALERTS = 60, KEEP_SHADOW = 500;
const ORIGINS = ['https://gallery.ratlabgolf.com', 'https://ratlabgolf.com', 'https://hulibarri.github.io'];
const POLL_MIN_MS = 40000, POLL_JITTER_MS = 20000;
const STALE_POLL_MS = 3 * 60000, DEAD_POLL_MS = 5 * 60000; // health is never green when the last good poll is older
const HIST_MIN_MS = 15000, HIST_JITTER_MS = 10000;
const HIST_BREAK_EVERY = 40, HIST_BREAK_MS = 5 * 60000, HIST_BREAK_JITTER_MS = 5 * 60000;
const OWNER_REPEAT_MS = 10000;                   // owner alerts repeat every 10 s until tapped or until the event expires
const OWNER_ACK_URL = 'https://api.ratlabgolf.com/ack';
const OWNER_NAME = 'ratlab', OWNER_DISPLAY = 'RatLab';
const SESSION_MS = 30 * 86400000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SHADOW_EGRESS = /^https:\/\/discord\.com\/api\//;
const FINAL = new Set(['accepted', 'gone', 'failed', 'expired', 'refused', 'superseded', 'uncertain-final']);

// ---------- Entry ----------
export default {
  async fetch(req, env) {
    const cors = corsHeaders(req);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const res = await stub(env).fetch(req);
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
  async scheduled(_ev, env) { await stub(env).fetch('https://do/kick'); }, // stalled-alarm detection + keeps the loop alive
};
const stub = env => env.WATCHER.get(env.WATCHER.idFromName(env.SHADOW === '1' ? 'shadow' : 'main'));
function corsHeaders(req) {
  const o = req.headers.get('Origin') || '';
  return { 'Access-Control-Allow-Origin': ORIGINS.includes(o) ? o : ORIGINS[0], 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Vary': 'Origin' };
}
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

// ---------- Durable Object ----------
export class Watcher {
  constructor(state, env) { this.state = state; this.s = state.storage; this.env = env; }

  // Versioned storage: everything v4.1 owns lives under "v41:" (or "shadow:"). Accounts, sessions, subscriptions and
  // VAPID keys are shared with the site and keep their names. v3's keys are never rewritten except the cursor mirror.
  shadow() { return this.env.SHADOW === '1'; }
  k(n) { return (this.shadow() ? 'shadow:' : 'v41:') + n; }
  candidate() { return CANDIDATES[String(this.env.ENGINE_CANDIDATE || 'C').toUpperCase()] || CANDIDATES.C; }

  async fetch(req) {
    const url = new URL(req.url), p = url.pathname;
    await this.ensureAlarm();
    if (p === '/kick') { await this.stallCheck(); return json({ ok: true }); }
    if (this.shadow()) return this.shadowHttp(req, p);       // the shadow answers nothing else
    if (p === '/vapid') return json({ key: (await this.vapid()).pub });
    if (p === '/ack' && req.method === 'POST') {
      const { id } = await req.json().catch(() => ({}));
      const pend = await this.s.get(this.k('pending'));
      if (pend && id && id === pend.id) { await this.s.delete(this.k('pending')); return json({ ok: true }); }
      return json({ ok: false });
    }
    if (p.startsWith('/auth/')) return this.auth(req, p);
    const sess = await this.session(req);
    if (!sess) return json({ error: 'locked' }, 401);

    if (p.startsWith('/admin/')) {
      if (!(await this.isOwner(req))) return json({ error: 'owner only' }, 403);
      if (p === '/admin/notify' && req.method === 'POST') {   // archive importer -> owner's devices only
        const b = await req.json().catch(() => ({}));
        const subs = (await this.s.get('subs')) || [];
        if (b.test) return json({ ok: true, ownerDevices: subs.filter(x => x.owner).length });
        const id = 'importer:' + Date.now();
        await this.enqueue({ id, kind: 'info', level: 'info', title: String(b.title || 'RatLab archive importer').slice(0, 80), body: String(b.body || '').slice(0, 300),
          url: '/#login', audience: 'owner', expires: Date.now() + 3600000 });
        await this.dispatch();
        return json({ ok: true, sent: await this.acceptedCount(id) });
      }
      if (p === '/admin/health') return json(await this.healthReport());
      if (p === '/admin/snapshot') return json(await this.snapshot());          // preflight backup before any migration
      if (p === '/admin/kill' && req.method === 'POST') {                       // stop all sending now; ingestion continues
        const b = await req.json().catch(() => ({}));
        await this.s.put(this.k('kill'), { on: !!b.on, at: Date.now(), by: 'owner' });
        return json({ ok: true, kill: await this.killState() });
      }
      const users = (await this.s.get('users')) || {};
      if (p === '/admin/users') return json({ users: Object.values(users).map(u => ({ name: u.name, email: u.email || '', status: u.status, vault: hasVault(u), created: u.created, approved: u.approved || null, last: u.last || null })) });
      const ab = await req.json().catch(() => ({})), name = ab.name, vault = ab.vault;
      const key = String(name || '').toLowerCase(), u = users[key];
      if (!u) return json({ error: 'no such account' }, 404);
      if (p === '/admin/approve' && req.method === 'POST') { u.status = 'approved'; u.approved = Date.now(); u.vault = !!vault; await this.s.put('users', users); return json({ ok: true }); }
      if (p === '/admin/vault' && req.method === 'POST') {
        u.vault = !!vault; await this.s.put('users', users);
        if (!u.vault) await this.revokeDevices(key);
        return json({ ok: true, vault: u.vault });
      }
      if (p === '/admin/remove' && req.method === 'POST') {
        delete users[key]; await this.s.put('users', users); await this.endSessions(key); await this.revokeDevices(key); return json({ ok: true });
      }
      return json({ error: 'not found' }, 404);
    }
    if (!sess.vault) return json({ error: 'no vault access' }, 403);

    if (p === '/feed') {
      const [st, alerts, subs, schema] = await Promise.all([this.s.get(this.k('status')), this.s.get(this.k('alerts')), this.s.get('subs'), this.s.get(this.k('schema'))]);
      const showNtfy = sess.owner || this.env.NTFY_SHARE_WITH_MEMBERS === '1';
      const mine = (subs || []).filter(x => x.user === sess.u || (sess.owner && x.owner));
      return json({ status: st || { state: 'starting' }, version: VERSION,
        alerts: (alerts || []).map(a => ({ id: a.id, rule: a.rule, level: a.level, title: a.title, reason: a.reason || '', channel: a.channel || '', at: a.at, link: a.link })),
        devices: mine.length, endpoints: mine.map(x => x.endpoint.slice(-24)),
        // explicit re-enable flow: the site asks each phone to turn alerts on again after the upgrade, an account switch or re-approval
        migration: { schema: schema ? schema.v : null, reenable: mine.length === 0 },
        ntfy: showNtfy && this.ntfyEnabled() ? this.env.NTFY_TOPIC || '' : '', rules: Object.values(LEVELS).map(l => l.title) });
    }
    if (p === '/subscribe' && req.method === 'POST') {
      const { sub, name } = await req.json().catch(() => ({}));
      if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return json({ error: 'bad subscription' }, 400);
      if (!validEndpoint(sub.endpoint)) return json({ error: 'unsupported push service' }, 400);
      const all = (await this.s.get('subs')) || [];
      const prev = all.find(x => x.endpoint === sub.endpoint);
      const subs = all.filter(x => x.endpoint !== sub.endpoint);   // re-binding (account switch) replaces the old binding
      const owner = !!sess.owner;
      subs.push({ id: (await sha(sub.endpoint)).slice(0, 16), endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
        name: String(name || 'Phone').slice(0, 40), added: Date.now(), owner, user: sess.u, v: 41 });
      await this.s.put('subs', subs);
      return json({ ok: true, devices: subs.filter(x => x.user === sess.u).length, owner, rebound: prev ? (prev.user || 'legacy') !== sess.u : false });
    }
    if (p === '/unsubscribe' && req.method === 'POST') {
      const { endpoint } = await req.json().catch(() => ({}));
      const all = (await this.s.get('subs')) || [];
      const subs = all.filter(x => !(x.endpoint === endpoint && (x.user === sess.u || !x.user || sess.owner)));
      await this.s.put('subs', subs);
      return json({ ok: true, devices: subs.filter(x => x.user === sess.u).length });
    }
    if (p === '/owner/check') return json({ owner: await this.isOwner(req) });
    if (p === '/test' && req.method === 'POST') {
      if (!(await this.isOwner(req))) return json({ error: 'owner only' }, 403);
      const id = 'test:' + Date.now();
      await this.enqueue({ id, kind: 'test', level: 'test', title: '🧪 Test alert', body: 'RatLab Vault alerts are working.', url: '/#watch', audience: 'owner', expires: Date.now() + 60000 });
      await this.dispatch();
      return json({ ok: true, sent: await this.acceptedCount(id) });
    }
    if (p === '/check' && req.method === 'POST') { await this.poll(); await this.s.setAlarm(Date.now() + 500); return json({ ok: true }); }

    if (p.startsWith('/history/')) {
      if (!(await this.isOwner(req))) return json({ error: 'owner only' }, 403);
      if (!this.historyEnabled()) return json({ error: 'History collection is turned off until the server allows it (HISTORY_ENABLED).' }, 403);
      const h = (await this.s.get('hist')) || {};
      if (p === '/history/status') return json({ running: !!h.running, count: h.count || 0, oldest: h.oldest || null, done: h.done || null, error: h.error || '' });
      if (p === '/history/start' && req.method === 'POST') {
        const nh = { ...h, running: true, error: '', until: h.until || Date.now() - 365 * 86400000 };
        if (h.done) nh.done = null;
        await this.s.put('hist', nh); await this.s.setAlarm(Date.now() + 1000);
        return json({ ok: true });
      }
      if (p === '/history/pause' && req.method === 'POST') { await this.s.put('hist', { ...h, running: false }); return json({ ok: true }); }
      if (p === '/history/export') {
        const q = this.sql(); const te = new TextEncoder();
        let lastTs = -1, lastId = '';
        const body = new ReadableStream({
          pull(ctrl) {
            const rows = q.exec('SELECT id, ts, a, b, c, at FROM msgs WHERE ts > ? OR (ts = ? AND id > ?) ORDER BY ts, id LIMIT 2000', lastTs, lastTs, lastId).toArray();
            if (!rows.length) { ctrl.close(); return; }
            const last = rows[rows.length - 1]; lastTs = last.ts; lastId = last.id;
            ctrl.enqueue(te.encode(rows.map(r => JSON.stringify(r)).join('\n') + '\n'));
          }
        }).pipeThrough(new CompressionStream('gzip'));
        return new Response(body, { headers: { 'Content-Type': 'application/gzip', 'Content-Disposition': 'attachment; filename="ratlab-discord-history.ndjson.gz"', 'Cache-Control': 'no-store' } });
      }
      return json({ error: 'not found' }, 404);
    }
    return json({ error: 'not found' }, 404);
  }

  // ---------- Accounts: username + password, owner approves new sign-ups ----------
  // users:   { lowercased name: { name, salt, hash, status: 'pending' | 'approved', created, approved, last } }
  // sess:<sha(token)>: { u, owner, exp }
  async auth(req, p) {
    const post = req.method === 'POST';
    const body = post ? await req.json().catch(() => ({})) : {};
    const name = String(body.username || '').trim(), pw = String(body.password || '');
    const key = name.toLowerCase();
    if (p === '/auth/me') {
      const s = await this.session(req);
      return s ? json({ user: s.name, owner: !!s.owner, vault: !!s.vault, email: s.email || '' }) : json({ error: 'signed out' }, 401);
    }
    if (p === '/auth/email' && post) {
      const s = await this.session(req); if (!s) return json({ error: 'signed out' }, 401);
      if (s.owner) return json({ error: 'The owner account has no email here.' }, 400);
      const email = String(body.email || '').trim().toLowerCase();
      if (!EMAIL_RX.test(email)) return json({ error: 'Enter a valid email.' }, 400);
      const users = (await this.s.get('users')) || {};
      if (Object.entries(users).some(([k, u]) => k !== s.u && u.email === email)) return json({ error: 'That email is already used.' }, 409);
      users[s.u].email = email; await this.s.put('users', users);
      return json({ ok: true, email });
    }
    if (p === '/auth/logout' && post) {
      const t = bearer(req); if (t) await this.s.delete('sess:' + await sha(t));
      return json({ ok: true });
    }
    if (p === '/auth/signup' && post) {
      if (!/^[a-z0-9_.-]{3,20}$/i.test(name)) return json({ error: 'Username must be 3–20 letters, numbers, dots, dashes or underscores.' }, 400);
      if (pw.length < 8 || pw.length > 200) return json({ error: 'Password must be at least 8 characters.' }, 400);
      const email = String(body.email || '').trim().toLowerCase();
      if (!EMAIL_RX.test(email)) return json({ error: 'Enter a valid email.' }, 400);
      const users = (await this.s.get('users')) || {};
      if (users[key] || key === OWNER_NAME) return json({ error: 'That username is taken.' }, 409);
      if (Object.values(users).some(u => u.email === email)) return json({ error: 'That email already has an account.' }, 409);
      if (Object.values(users).filter(u => u.status === 'pending').length >= 25) return json({ error: 'Too many sign-ups waiting. Try again later.' }, 429);
      const salt = b64u(crypto.getRandomValues(new Uint8Array(16)));
      users[key] = { name, email, salt, hash: await pwHash(pw, salt), status: 'pending', vault: false, created: Date.now() };
      await this.s.put('users', users);
      // let the owner know on their phone
      await this.enqueue({ id: 'signup:' + key + ':' + Date.now(), kind: 'info', level: 'test', title: '👤 New Vault sign-up', body: name + ' is waiting for approval', url: '/#watch', audience: 'owner', expires: Date.now() + 3600000 });
      await this.dispatch().catch(() => null);
      return json({ ok: true, status: 'pending' });
    }
    if (p === '/auth/login' && post) {
      const lk = 'lock:' + key, lock = (await this.s.get(lk)) || { n: 0, t: 0 };
      if (lock.n >= 5 && Date.now() - lock.t < 15 * 60000) return json({ error: 'Too many tries. Wait 15 minutes.' }, 429);
      const fail = async () => { await this.s.put(lk, { n: (Date.now() - lock.t < 15 * 60000 ? lock.n : 0) + 1, t: Date.now() }); return json({ error: 'Wrong username or password.' }, 401); };
      let owner = false, display = name;
      if (key === OWNER_NAME) {
        const want = this.env.OWNER_PASSWORD || '';
        if (!want || !pw || !(await same(await sha(pw), await sha(want)))) return fail();
        owner = true; display = OWNER_DISPLAY;
      } else {
        const users = (await this.s.get('users')) || {}, u = users[key];
        if (!u || !(await same(await pwHash(pw, u.salt), u.hash))) return fail();
        if (u.status !== 'approved') return json({ error: 'Your account is waiting for approval.' }, 403);
        display = u.name; u.last = Date.now(); await this.s.put('users', users);
      }
      await this.s.delete(lk);
      const token = b64u(crypto.getRandomValues(new Uint8Array(32)));
      await this.s.put('sess:' + await sha(token), { u: key, name: display, owner, exp: Date.now() + SESSION_MS });
      const me = await this.session({ headers: new Headers({ Authorization: 'Bearer ' + token }) });
      return json({ ok: true, token, user: display, owner, vault: !!me.vault, email: me.email || '' });
    }
    return json({ error: 'not found' }, 404);
  }
  async session(req) {
    const t = bearer(req); if (!t) return null;
    const k = 'sess:' + await sha(t), s = await this.s.get(k);
    if (!s) return null;
    if (s.exp < Date.now()) { await this.s.delete(k); return null; }
    if (s.owner) return { ...s, vault: true, email: '' };
    const users = (await this.s.get('users')) || {}, u = users[s.u];
    if (!u || u.status !== 'approved') { await this.s.delete(k); return null; }
    return { ...s, vault: hasVault(u), email: u.email || '' };
  }
  async endSessions(key) {
    const all = await this.s.list({ prefix: 'sess:' });
    for (const [k, v] of all) if (v && v.u === key) await this.s.delete(k);
  }
  async revokeDevices(key) {
    const subs = (await this.s.get('subs')) || [];
    await this.s.put('subs', subs.filter(x => x.user !== key));
  }
  async isOwner(req) { const s = await this.session(req); return !!(s && s.owner); }


  // ---------- Scheduling and liveness ----------
  async ensureAlarm() {
    const a = await this.s.getAlarm();
    if (!a || a < Date.now() - 120000) await this.s.setAlarm(Date.now() + 2000);
  }
  async touch(patch) { const l = (await this.s.get(this.k('live'))) || {}; await this.s.put(this.k('live'), { ...l, ...patch }); }
  // Cron (every 5 min): if the alarm loop has not run for 3 min, record a stall and restart it at once.
  async stallCheck() {
    const l = (await this.s.get(this.k('live'))) || {}, now = Date.now();
    if (l.alarmAt && now - l.alarmAt > STALE_POLL_MS) {
      await this.touch({ stalls: (l.stalls || 0) + 1, lastStall: now, lastStallGapS: Math.round((now - l.alarmAt) / 1000) });
      await this.s.setAlarm(now + 500);
    }
  }

  async alarm() {
    const now = Date.now();
    await this.touch({ alarmAt: now });
    let nextPoll = (await this.s.get(this.k('nextPoll'))) || 0;
    if (now >= nextPoll) {
      let wait = await this.pollWait();
      try { const w = this.shadow() ? await this.shadowPoll() : await this.poll(); if (w) wait = Math.max(wait, w); }
      catch (e) { await this.setStatus({ state: 'error', error: 'poll failed: ' + String(e && e.message || e).slice(0, 200) }); await this.touch({ pollErrAt: Date.now(), pollErr: String(e && e.message || e).slice(0, 120) }); }
      nextPoll = Date.now() + wait; await this.s.put(this.k('nextPoll'), nextPoll);
    }
    let next = nextPoll;
    if (!this.shadow()) {
      // Dispatch is scheduled on its own: a failing poll never blocks queued alerts and a slow provider never delays ingestion.
      try { const d = await this.dispatch(); if (d) next = Math.min(next, d); }
      catch (e) { await this.touch({ dispatchErrAt: Date.now(), dispatchErr: String(e && e.message || e).slice(0, 120) }); next = Math.min(next, Date.now() + 3000); }
      try { const rep = await this.repeatOwner(); if (rep) next = Math.min(next, rep); } catch (e) { /* repeats are best effort */ }
      if (this.historyEnabled()) {
        const h = await this.s.get('hist');
        if (h && h.running) {
          let hw = HIST_MIN_MS + Math.floor(Math.random() * HIST_JITTER_MS);
          try { const w = await this.histPage(h); if (w) hw = Math.max(hw, w); }
          catch (e) { h.error = String(e && e.message || e).slice(0, 200); h.running = false; await this.s.put('hist', h); }
          const h2 = await this.s.get('hist');
          if (h2 && h2.running) next = Math.min(next, Date.now() + hw);
        }
      }
    }
    await this.s.setAlarm(Math.max(next, Date.now() + 1000));
  }

  async pollWait() {
    const now = Date.now(), r = Math.random();
    const st = (await this.s.get(this.k('eng'))) || {};
    const hot = st.ep && now - st.ep.last < 10 * 60000;
    if (isDropWindow(now) && hot) return 8000 + Math.floor(r * 4000);
    if (isDropWindow(now)) return 20000 + Math.floor(r * 10000);
    return POLL_MIN_MS + Math.floor(r * POLL_JITTER_MS);
  }

  // ---------- History collection (owner only, and only when HISTORY_ENABLED=1) ----------
  historyEnabled() { return this.env.HISTORY_ENABLED === '1' && !this.shadow(); }
  sql() {
    const q = this.state.storage.sql;
    q.exec('CREATE TABLE IF NOT EXISTS msgs (id TEXT PRIMARY KEY, ts INTEGER, a TEXT, b INTEGER, c TEXT, at INTEGER)');
    return q;
  }
  async histPage(h) {
    const cid = this.env.DISCORD_CHANNEL_ID;
    const r = await this.discord(`/channels/${cid}/messages?limit=100` + (h.before ? '&before=' + h.before : ''));
    if (r.status === 429) return await retryAfter(r);
    if (!r.ok) { h.running = false; h.error = 'Discord said ' + r.status; await this.s.put('hist', h); return; }
    const msgs = await r.json();
    if (!msgs.length) { h.running = false; h.done = Date.now(); await this.s.put('hist', h); return; }
    const q = this.sql(); let stop = false, added = 0;
    for (const m of msgs) {
      const ts = Date.parse(m.timestamp) || 0;
      if (ts < h.until) { stop = true; continue; }
      const a = (await sha('u:' + (m.author && m.author.id))).slice(0, 10);
      q.exec('INSERT OR IGNORE INTO msgs (id, ts, a, b, c, at) VALUES (?, ?, ?, ?, ?, ?)', m.id, ts, a, m.author && m.author.bot ? 1 : 0, msgText(m).slice(0, 1000), (m.attachments || []).length);
      added++; h.oldest = Math.min(h.oldest || ts, ts);
    }
    h.before = msgs[msgs.length - 1].id; h.count = (h.count || 0) + added; h.error = ''; h.pages = (h.pages || 0) + 1;
    if (stop) { h.running = false; h.done = Date.now(); }
    await this.s.put('hist', h);
    if (h.running && h.pages % HIST_BREAK_EVERY === 0) return HIST_BREAK_MS + Math.floor(Math.random() * HIST_BREAK_JITTER_MS);
  }

  // ---------- Egress: every outbound request goes through here ----------
  // In shadow mode only discord.com is reachable; any other host (push providers, ntfy) throws before a request is made.
  egress(url, init) {
    if (this.shadow() && !SHADOW_EGRESS.test(String(url))) throw new Error('shadow: egress blocked to ' + String(url).split('/')[2]);
    return this.fetchImpl(url, init);
  }
  fetchImpl(url, init) { return fetch(url, init); }

  // ---------- Discord source adapter ----------
  // Default is a server-authorized bot. A personal user token is refused unless ALLOW_PERSONAL_TOKEN=1 (never in shadow).
  authMode() { return this.env.DISCORD_AUTH_MODE === 'user' ? 'user' : 'bot'; }
  authAllowed() { return this.authMode() === 'bot' || (this.env.ALLOW_PERSONAL_TOKEN === '1' && !this.shadow()); }
  async discord(path) {
    const tok = this.env.DISCORD_TOKEN || '', bot = this.authMode() === 'bot';
    return this.egress('https://discord.com/api/v10' + path, {
      headers: { Authorization: bot ? 'Bot ' + tok : tok, 'User-Agent': bot ? 'DiscordBot (https://gallery.ratlabgolf.com, 4.1)' : UA, Accept: 'application/json' } });
  }
  // Authorized sources come only from configuration: "channel:<id>" or "author:<id>" (TRUSTED_AUTHOR_IDS still read).
  authorized(m, chan) {
    const list = String(this.env.AUTHORIZED_SOURCES || '').split(',').map(x => x.trim()).filter(Boolean);
    const authors = new Set([...list.filter(x => x.startsWith('author:')).map(x => x.slice(7)), ...String(this.env.TRUSTED_AUTHOR_IDS || '').split(',').map(x => x.trim()).filter(Boolean)]);
    const chans = new Set(list.filter(x => x.startsWith('channel:')).map(x => x.slice(8)));
    return !!((m.author && authors.has(m.author.id)) || chans.has(chan.id));
  }

  async channels() {
    const main = await this.channelInfo(this.env.DISCORD_CHANNEL_ID);
    if (!main || main.wait !== undefined) return main;
    const list = [{ ...main, mode: 'chat' }];
    const want = String(this.env.WATCH_CHANNELS || '').split(',').map(x => x.trim()).filter(Boolean);
    if (!want.length) return list;
    let gch = await this.s.get(this.k('guildChans'));
    if (!gch || gch.guild !== main.guild || Date.now() - gch.at > 6 * 3600000) {
      const r = await this.discord(`/guilds/${main.guild}/channels`);
      gch = { guild: main.guild, at: Date.now(), list: r.ok ? (await r.json()).filter(c => c.type === 0 || c.type === 5).map(c => ({ id: c.id, name: c.name })) : (gch ? gch.list : []) };
      await this.s.put(this.k('guildChans'), gch);
    }
    const missing = [];
    for (const w of want) {
      const [key, mode] = w.split(':').map(x => x.trim());
      const norm = x => x.toLowerCase().replace(/[^a-z0-9]/g, '');
      const c = /^\d{15,}$/.test(key) ? (gch.list.find(x => x.id === key) || { id: key, name: key }) : gch.list.find(x => norm(x.name) === norm(key));
      if (!c) { missing.push(key); continue; }
      if (!list.some(x => x.id === c.id)) list.push({ id: c.id, name: c.name, guild: main.guild, mode: mode === 'any' || mode === 'announce' ? 'announce' : 'chat' });
    }
    list.missing = missing;
    return list;
  }
  async channelInfo(cid) {
    let chan = await this.s.get(this.k('chan'));
    if (chan && chan.id === cid) return chan;
    const r = await this.discord('/channels/' + cid);
    if (r.status === 401) { await this.setStatus({ state: 'error', error: 'Discord token rejected' }); return null; }
    if (!r.ok) { await this.setStatus({ state: 'error', error: 'Discord said ' + r.status + ' for the channel' }); return r.status === 429 ? { wait: await retryAfter(r) } : null; }
    const c = await r.json();
    chan = { id: cid, name: c.name || 'channel', guild: c.guild_id || '@me' };
    await this.s.put(this.k('chan'), chan);
    return chan;
  }
  async fetchNew(chan, after) {
    if (!after) {
      const r = await this.discord(`/channels/${chan.id}/messages?limit=1`);
      if (!r.ok) return { status: r.status, msgs: [], cursor: null, wait: r.status === 429 ? await retryAfter(r) : 0 };
      const m = await r.json();
      return { status: 200, msgs: [], cursor: m.length ? m[0].id : '0' };
    }
    const msgs = []; let cur = after;
    for (let page = 0; page < MAX_PAGES; page++) {
      const r = await this.discord(`/channels/${chan.id}/messages?limit=100&after=${cur}`);
      if (!r.ok) return { status: r.status, msgs, cursor: cur, wait: r.status === 429 ? await retryAfter(r) : 0, partial: page > 0 };
      const got = (await r.json()).sort((a, b) => cmpId(a.id, b.id));
      msgs.push(...got);
      if (got.length) cur = got[got.length - 1].id;
      if (got.length < 100) return { status: 200, msgs, cursor: cur };
    }
    return { status: 200, msgs, cursor: cur, backlog: true };
  }

  // ---------- Ingestion: read every channel, no writes. Shared by production and shadow. ----------
  async ingest() {
    if (!this.env.DISCORD_TOKEN || !this.env.DISCORD_CHANNEL_ID) { await this.setStatus({ state: 'error', error: 'Discord token or channel ID not set' }); return null; }
    if (!this.authAllowed()) { await this.setStatus({ state: 'error', error: 'Personal Discord token refused: set up the RatLab bot (DISCORD_AUTH_MODE=bot)' }); return null; }
    const chans = await this.channels();
    if (!chans) return null;
    if (chans.wait) return { wait: chans.wait };
    const now = Date.now();
    const cursors = (await this.s.get(this.k('cursors'))) || {};
    const prevHealth = (await this.s.get(this.k('health'))) || {};
    const health = {}, newCursors = {}, batch = [];
    let wait = 0, authFailed = false, backlog = false;
    for (const chan of chans) {
      const prev = prevHealth[chan.id] || {};
      if (authFailed) { health[chan.id] = { ...prev, name: chan.name, mode: chan.mode, ok: false, status: 401, error: 'skipped: token rejected', tried: now }; continue; }
      let res;
      try { res = await this.fetchNew(chan, cursors[chan.id]); }
      catch (e) { res = { status: 0, msgs: [], cursor: cursors[chan.id] || null, error: String(e && e.message || e).slice(0, 120) }; }
      const ok = res.status === 200 || res.partial;
      const h = health[chan.id] = { name: chan.name, mode: chan.mode, ok: res.status === 200, status: res.status, tried: now,
        lastOk: res.status === 200 ? now : prev.lastOk || null, newest: prev.newest || null,
        error: res.status === 200 ? '' : res.error || (res.status === 401 ? 'token rejected' : res.status === 403 ? 'no access to this channel' : res.status === 404 ? 'channel not found' : res.status === 429 ? 'rate limited' : 'Discord error ' + res.status),
        backlog: !!res.backlog };
      if (res.backlog) backlog = true;
      if (res.status === 401) authFailed = true;
      if (res.wait) wait = Math.max(wait, res.wait);
      if (ok && res.cursor) newCursors[chan.id] = res.cursor;
      for (const m of res.msgs) batch.push({ m, chan });
      if (res.msgs.length) h.newest = Date.parse(res.msgs[res.msgs.length - 1].timestamp) || h.newest;
    }
    for (const n of chans.missing || []) health['missing:' + n] = { name: n, ok: false, status: 404, error: 'not found in the server', tried: now };
    // Channel reconciliation: channels no longer watched leave the health report (and are listed once as removed).
    const removed = Object.keys(prevHealth).filter(id => !health[id] && !id.startsWith('missing:')).map(id => ({ id, name: prevHealth[id].name, at: now }));
    batch.sort((x, y) => (Date.parse(x.m.timestamp) - Date.parse(y.m.timestamp)) || cmpId(x.m.id, y.m.id));
    const anyBad = Object.values(health).some(h => !h.ok);
    const status = { state: authFailed ? 'error' : anyBad ? 'degraded' : 'ok', error: authFailed ? 'Discord token rejected' : anyBad ? Object.values(health).filter(h => !h.ok).map(h => `#${h.name}: ${h.error}`).join(' · ') : '',
      channel: chans.map(c => '#' + c.name).join(', '), auth: this.authMode(), checked: now };
    return { now, chans, cursors: { ...cursors, ...newCursors }, newCursors, health, removed, batch, status, wait, backlog };
  }

  // One-time, staged migration into the v4.1 namespace. Cursors carry over (never reset), so nothing is missed or replayed.
  async migrate() {
    const schema = await this.s.get(this.k('schema'));
    if (schema) return schema;
    let cursors = await this.s.get('cursors'), from = 'v4';               // v4 (never deployed, but handle it)
    if (!cursors) {                                                        // v3: 'last' for the main channel, 'last:<id>' for others
      cursors = {}; from = 'v3';
      const main = await this.s.get('last'); if (main) cursors[this.env.DISCORD_CHANNEL_ID] = main;
      const more = await this.s.list({ prefix: 'last:' });
      for (const [k, v] of more) cursors[k.slice(5)] = v;
    }
    const s = { v: 41, at: Date.now(), from, cursorsCarried: Object.keys(cursors).length };
    await this.s.put({ [this.k('cursors')]: cursors, [this.k('schema')]: s });
    return s;
  }

  // ---------- Production poll: ingest -> engine -> ONE atomic commit. It never sends. ----------
  async poll() {
    if (this.shadow()) return this.shadowPoll();
    await this.migrate();
    await this.touch({ pollAt: Date.now() });
    const ing = await this.ingest();
    if (!ing) return;
    if (!ing.batch && ing.wait) return ing.wait;
    const { now, batch, health } = ing, cfg = this.candidate();
    const st = (await this.s.get(this.k('eng'))) || newState();
    const outbox = (await this.s.get(this.k('outbox'))) || [];
    const alerts = (await this.s.get(this.k('alerts'))) || [];
    const log = (await this.s.get(this.k('decisions'))) || [];
    let queued = 0;
    for (const { m, chan } of batch) {
      const t = Date.parse(m.timestamp) || now;
      const r = step(st, { id: m.id, t, a: (m.author && m.author.id) || '?', c: msgText(m), ch: chan.id, mode: chan.mode,
        trusted: this.authorized(m, chan), fresh: now - t <= FRESH_MS && t <= now + 60000, now }, cfg);
      const notes = r.decisions.slice();
      for (const a of r.alerts) {
        if (a.kind === 'incoming' && this.env.INCOMING_ALERTS !== '1') { notes.push('incoming alert off (INCOMING_ALERTS)'); continue; }
        if (outbox.some(o => o.id === a.id) || alerts.some(x => x.id === a.id)) continue;      // idempotent
        const L = LEVELS[a.kind], expires = a.t + TTL_MS[a.kind];                              // absolute, from observation time
        if (expires <= now) { notes.push(`not queued: ${a.kind} expired ${Math.round((now - expires) / 1000)} s before it was read`); continue; }
        const item = { id: a.id, kind: a.kind, level: L.level, title: L.title, body: `${a.reason} · #${chan.name}`, at: a.t, episode: a.episode,
          link: `https://discord.com/channels/${chan.guild}/${chan.id}/${m.id}`, created: now, expires, audience: 'members', del: {} };
        if (a.kind === 'live') for (const o of outbox) if (o.episode === a.episode && o.kind !== 'live') o.superseded = a.id;   // LIVE supersedes its own heads-up
        outbox.push(item); queued++;
        alerts.unshift({ id: a.id, rule: a.kind, level: L.level, title: L.title, reason: a.reason, channel: chan.name, at: a.t, link: item.link });
      }
      if (r.k && !['chatter', 'empty'].includes(r.k.cls) || r.alerts.length) log.unshift({ at: t, ch: chan.name, msg: m.id, cls: r.k ? r.k.cls : '', d: notes.join('; ') });
    }
    const last = batch.length ? batch[batch.length - 1] : null;
    const l = (await this.s.get(this.k('live'))) || {};
    const live = { ...l, pollOkAt: now, newestMsgAt: last ? Date.parse(last.m.timestamp) : l.newestMsgAt || null, newestMsgId: last ? last.m.id : l.newestMsgId || null,
      processed: (l.processed || 0) + batch.length, backlog: ing.backlog, removedChannels: [...(l.removedChannels || []), ...ing.removed].slice(-10) };
    // ONE atomic write. The v3 cursor keys are mirrored so a rollback to v3 resumes exactly here (no replay, no gap).
    const puts = { [this.k('cursors')]: ing.cursors, [this.k('eng')]: st, [this.k('outbox')]: outbox, [this.k('alerts')]: alerts.slice(0, KEEP_ALERTS),
      [this.k('decisions')]: log.slice(0, KEEP_DECISIONS), [this.k('health')]: health, [this.k('status')]: ing.status, [this.k('live')]: live };
    for (const [id, cur] of Object.entries(ing.newCursors)) puts[id === this.env.DISCORD_CHANNEL_ID ? 'last' : 'last:' + id] = cur;
    await this.s.put(puts);
    if (queued) await this.s.setAlarm(Date.now() + 100);          // dispatch runs in its own alarm turn, right away
    return ing.wait;
  }

  // ---------- Shadow: same stream, every engine, nothing sent ----------
  async shadowPoll() {
    const ing = await this.ingest();
    if (!ing) return;
    if (!ing.batch && ing.wait) return ing.wait;
    const { now, batch } = ing;
    const eng = (await this.s.get(this.k('eng'))) || {};
    const E = {
      v3: { st: eng.v3 || {}, run: (st, x) => V3.detect(st, { t: x.t, a: x.a, c: x.c }).map(k => ({ kind: k === 'slow' ? 'heads' : 'live', reason: 'v3 ' + k })) },
      v4: { st: eng.v4 || V4.newState(), run: (st, x) => V4.step(st, x).alerts },
      A: { st: eng.A || newState(), run: (st, x) => step(st, x, CANDIDATES.A).alerts },
      B: { st: eng.B || newState(), run: (st, x) => step(st, x, CANDIDATES.B).alerts },
      C: { st: eng.C || newState(), run: (st, x) => step(st, x, CANDIDATES.C).alerts },
    };
    const log = (await this.s.get(this.k('log'))) || [];
    for (const { m, chan } of batch) {
      const t = Date.parse(m.timestamp) || now, fresh = now - t <= FRESH_MS && t <= now + 60000;
      const x = { id: m.id, t, a: (m.author && m.author.id) || '?', c: msgText(m), ch: chan.id, mode: chan.mode, trusted: this.authorized(m, chan), fresh, now };
      for (const [name, e] of Object.entries(E)) {
        let out = [];
        try { out = e.run(e.st, { ...x }); } catch (err) { out = [{ kind: 'error', reason: String(err && err.message || err).slice(0, 80) }]; }
        for (const a of out) log.unshift({ engine: name, kind: a.kind, reason: a.reason || '', at: t, seen: now, lagS: Math.round((now - t) / 1000), stale: !fresh, msg: m.id, ch: chan.name });
      }
    }
    const last = batch.length ? batch[batch.length - 1] : null;
    const l = (await this.s.get(this.k('live'))) || {};
    await this.s.put({ [this.k('cursors')]: ing.cursors, [this.k('eng')]: Object.fromEntries(Object.entries(E).map(([n, e]) => [n, e.st])), [this.k('log')]: log.slice(0, KEEP_SHADOW),
      [this.k('health')]: ing.health, [this.k('status')]: ing.status, [this.k('live')]: { ...l, pollOkAt: now, newestMsgAt: last ? Date.parse(last.m.timestamp) : l.newestMsgAt || null, processed: (l.processed || 0) + batch.length } });
    return ing.wait;
  }
  async shadowHttp(req, p) {
    const tok = this.env.SHADOW_READ_TOKEN || '';
    if (p !== '/shadow/report' || !tok || !(await same(await sha(bearer(req)), await sha(tok)))) return json({ error: 'not found' }, 404);
    const [log, live, health, status] = await Promise.all(['log', 'live', 'health', 'status'].map(n => this.s.get(this.k(n))));
    const counts = {}; for (const e of log || []) { const c = counts[e.engine] = counts[e.engine] || {}; c[e.kind] = (c[e.kind] || 0) + 1; }
    return json({ shadow: true, version: VERSION, sends: 'none (no push provider reachable)', status: status || null, liveness: livenessOf(live, Date.now()), channels: health || {}, counts, log: log || [] });
  }

  async setStatus(st) {
    const prev = (await this.s.get(this.k('status'))) || {};
    await this.s.put(this.k('status'), { ...prev, ...st, checked: Date.now() });
  }

  // ---------- Owner health report (never shows green on stale data) ----------
  async healthReport() {
    const names = ['status', 'health', 'outbox', 'journal', 'decisions', 'eng', 'live', 'schema', 'outcomes', 'pending'];
    const v = Object.fromEntries(await Promise.all(names.map(async n => [n, await this.s.get(this.k(n))])));
    const subs = (await this.s.get('subs')) || [], users = (await this.s.get('users')) || {}, now = Date.now();
    const kill = await this.killState(), liveness = livenessOf(v.live, now);
    const devices = { total: subs.length, owner: subs.filter(x => x.owner).length, members: subs.filter(x => !x.owner && x.user && this.allowed(x, users, 'members')).length,
      legacyNeedsReenable: subs.filter(x => !x.owner && !x.user).length, invalidEndpoint: subs.filter(x => !validEndpoint(x.endpoint)).length };
    const warnings = [];
    if (!this.authAllowed()) warnings.push('Personal Discord token refused. Add the RatLab bot to the server and set DISCORD_AUTH_MODE=bot.');
    else if (this.authMode() === 'user') warnings.push('Using a personal Discord token (against Discord terms). Switch to the server-authorized bot.');
    if (this.env.NTFY_TOPIC && !this.ntfyEnabled()) warnings.push('ntfy is off. The old topic was shared with members: rotate it before turning NTFY_ENABLED on.');
    if (devices.legacyNeedsReenable) warnings.push(`${devices.legacyNeedsReenable} device(s) from before the upgrade get nothing until re-enabled in the Vault.`);
    if (v.live && v.live.backlog) warnings.push('Discord backlog: more messages waiting than one poll reads.');
    if (kill.on) warnings.push('Kill switch is ON: alerts are queued and expire without being sent.');
    const reasons = [];
    let verdict = 'green';
    if (liveness.pollAgeS == null || liveness.pollAgeS * 1000 > DEAD_POLL_MS) { verdict = 'red'; reasons.push(liveness.pollAgeS == null ? 'no successful poll yet' : `last successful poll ${liveness.pollAgeS} s ago`); }
    else if (liveness.pollAgeS * 1000 > STALE_POLL_MS) { verdict = 'amber'; reasons.push(`last successful poll ${liveness.pollAgeS} s ago (stale)`); }
    if (v.status && v.status.state === 'error') { verdict = 'red'; reasons.push(v.status.error); }
    if (kill.on) { verdict = 'red'; reasons.push('kill switch on'); }
    if (verdict === 'green' && (v.status && v.status.state === 'degraded' || warnings.length)) { verdict = 'amber'; if (v.status && v.status.state === 'degraded') reasons.push(v.status.error); }
    const outcomes = v.outcomes || {};
    return { version: VERSION, candidate: this.candidate().name, incomingAlerts: this.env.INCOMING_ALERTS === '1', shadow: false, verdict, reasons, kill, liveness,
      auth: { mode: this.authMode(), allowed: this.authAllowed() }, migration: v.schema || null, status: v.status || null, channels: v.health || {},
      outbox: (v.outbox || []).map(o => ({ id: o.id, kind: o.kind, audience: o.audience, at: o.at, expires: o.expires, superseded: o.superseded || null, del: Object.values(o.del) })),
      journal: v.journal || [], outcomes, decisions: (v.decisions || []).slice(0, 100),
      episode: v.eng && v.eng.ep ? { cid: v.eng.ep.cid, state: v.eng.ep.state, open: v.eng.ep.open, last: v.eng.ep.last, live: v.eng.ep.live, heads: v.eng.ep.heads, event: v.eng.ep.event } : null,
      ownerRepeat: v.pending ? { event: v.pending.event, n: v.pending.n, expires: v.pending.expires } : null,
      devices, ntfy: { configured: !!this.env.NTFY_TOPIC, enabled: this.ntfyEnabled() }, history: { enabled: this.historyEnabled() }, warnings };
  }
  // Preflight snapshot for migration/rollback: everything except sessions, login locks, password hashes and the VAPID private key.
  async snapshot() {
    const all = await this.s.list({ prefix: '' }), out = {};
    for (const [k, v] of all) {
      if (k.startsWith('sess:') || k.startsWith('lock:')) continue;
      if (k === 'vapid') { out[k] = { pub: v && v.pub }; continue; }
      if (k === 'users') { out[k] = Object.fromEntries(Object.entries(v || {}).map(([n, u]) => [n, { name: u.name, status: u.status, vault: u.vault, created: u.created }])); continue; }
      out[k] = v;
    }
    return { at: Date.now(), version: VERSION, keys: Object.keys(out).length, data: out };
  }
  async killState() {
    const k = (await this.s.get(this.k('kill'))) || { on: false };
    if (this.env.DISPATCH_ENABLED === '0') return { on: true, source: 'DISPATCH_ENABLED=0' };
    return { on: !!k.on, source: k.on ? 'owner' : '', at: k.at || null };
  }
  ntfyEnabled() { return this.env.NTFY_ENABLED === '1' && !!this.env.NTFY_TOPIC && !this.shadow(); }
  async acceptedCount(id) {
    const j = ((await this.s.get(this.k('journal'))) || []).find(x => x.id === id), o = ((await this.s.get(this.k('outbox'))) || []).find(x => x.id === id);
    return j ? (j.counts.accepted || 0) : o ? Object.values(o.del).filter(d => d.state === 'accepted').length : 0;
  }

  // ---------- Delivery ----------
  async vapid() {
    if (this.shadow()) throw new Error('shadow: no VAPID keys');
    let v = await this.s.get('vapid');
    if (!v) {
      const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      v = { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))) };
      await this.s.put('vapid', v);
    }
    return v;
  }
  // Who may receive: the owner, and approved accounts that currently have Vault access. Checked when each send is claimed.
  allowed(sub, users, audience) {
    if (sub.owner) return true;
    if (audience === 'owner') return false;
    if (!sub.user) return false;                 // legacy subscription without an account: must re-enable
    const u = users[sub.user];
    return !!(u && u.status === 'approved' && hasVault(u));
  }
  subKey(s) { return 'wp:' + (s.id || s.endpoint.slice(-24)); }
  async enqueue(item) {
    if (this.shadow()) throw new Error('shadow: nothing can be queued');
    const outbox = (await this.s.get(this.k('outbox'))) || [];
    if (!outbox.some(o => o.id === item.id)) outbox.push({ del: {}, created: Date.now(), at: Date.now(), ...item });
    await this.s.put(this.k('outbox'), outbox);
  }
  // Serialized: concurrent callers queue behind the running dispatch instead of reading the same outbox twice.
  dispatch() {
    if (this.shadow()) return Promise.resolve(null);
    const run = (this._dq || Promise.resolve()).then(() => this.dispatchOnce());
    this._dq = run.catch(() => {});
    return run;
  }
  async dispatchOnce() {
    const outbox = (await this.s.get(this.k('outbox'))) || [];
    if (!outbox.length) return null;
    const kill = await this.killState();
    // Permission is read here, at claim time, so a revocation that landed after the alert was queued is honoured.
    const subs = (await this.s.get('subs')) || [], users = (await this.s.get('users')) || {};
    let now = Date.now(), next = null, pend = await this.s.get(this.k('pending'));
    const nextAt = t => { next = next == null ? t : Math.min(next, t); };
    const jobs = [];
    for (const item of outbox) {
      const targets = [];
      for (const s of subs) {
        const key = this.subKey(s), d = item.del[key];
        if (!this.allowed(s, users, item.audience)) { if (d && !FINAL.has(d.state) && d.state !== 'sending') d.state = 'refused'; continue; }
        if (!validEndpoint(s.endpoint)) { item.del[key] = { ...(d || { tries: 0 }), state: 'refused', why: 'invalid endpoint' }; continue; }
        targets.push({ key, sub: s });
      }
      if (this.ntfyEnabled() && item.audience === 'members' && LEVELS[item.kind]) targets.push({ key: 'ntfy', ntfy: true });
      for (const tg of targets) {
        const d = item.del[tg.key] = item.del[tg.key] || { state: 'pending', tries: 0, next: 0 };
        if (d.state === 'sending') {                     // claimed by a dispatch that never recorded the outcome
          if (now < d.lease) { nextAt(d.lease); continue; }
          d.state = 'uncertain'; d.uncertainAt = now;    // the provider may or may not have accepted it
        }
        if (FINAL.has(d.state)) continue;
        if (item.superseded) { d.state = 'superseded'; continue; }
        if (now > item.expires) { d.state = d.state === 'uncertain' ? 'uncertain-final' : 'expired'; continue; }
        if (kill.on) { nextAt(item.expires + 1); continue; }
        if (d.state === 'uncertain') { if (d.resent) { d.state = 'uncertain-final'; continue; } d.resent = true; }   // ONE resend, same event id
        else if (d.next > now) { nextAt(d.next); continue; }
        d.state = 'sending'; d.lease = now + this.deadline() + LEASE_MS - SEND_DEADLINE_MS; d.tries++; d.claimAt = now;
        jobs.push({ item, tg, d });
      }
    }
    // Owner repeats: armed at claim time with the ack id the first alert carries; bound to the event's own expiry.
    for (const j of jobs) {
      const o = j.item;
      if (!j.tg.sub || !j.tg.sub.owner || !['live', 'heads', 'incoming'].includes(o.kind)) continue;
      if (pend && pend.event === o.id) { j.pend = pend; continue; }
      if (pend && pend.expires > now && pend.kind === 'live' && o.kind !== 'live') continue;   // never replace a LIVE repeat with a heads-up
      pend = { id: b64u(crypto.getRandomValues(new Uint8Array(18))), event: o.id, kind: o.kind, episode: o.episode,
        payload: { title: o.title, body: o.body, level: o.level, url: '/#watch', link: o.link }, start: now, expires: o.expires, next: now + OWNER_REPEAT_MS, n: 1 };
      j.pend = pend;
    }
    for (const j of jobs) if (j.tg.sub && j.tg.sub.owner && pend && pend.event === j.item.id) j.pend = pend;
    if (pend && outbox.some(o => o.superseded && o.id === pend.event)) pend = null;          // a superseded heads-up stops repeating
    // 1) durable claim BEFORE any request leaves
    const claimPut = { [this.k('outbox')]: outbox };
    if (pend) claimPut[this.k('pending')] = pend;
    if (jobs.length || pend) await this.s.put(claimPut);
    if (!pend && (await this.s.get(this.k('pending')))) await this.s.delete(this.k('pending'));
    // 2) bounded parallel sends, each with a deadline and its own freshness check
    const v = jobs.some(j => !j.tg.ntfy) ? await this.vapid() : null;
    await pool(jobs, SEND_CONCURRENCY, async j => { j.res = await this.sendOne(j.item, j.tg, v, j.pend); });
    // 3) record outcomes
    now = Date.now();
    const gone = new Set();
    for (const j of jobs) {
      const { d, item, res } = j; d.last = res.status; d.at = now; delete d.lease;
      if (res.expired) d.state = 'expired';
      else if (res.status >= 200 && res.status < 300) d.state = 'accepted';            // accepted by the provider; display not proven
      else if (res.status === 404 || res.status === 410) { d.state = 'gone'; if (j.tg.sub) gone.add(j.tg.sub.endpoint); }
      else if (res.timeout) { d.state = d.resent ? 'uncertain-final' : 'uncertain'; nextAt(now + 1000); }
      else if (res.status === 0 || res.status === 429 || res.status >= 500) {
        const wait = Math.max(RETRY_MS[Math.min(d.tries - 1, RETRY_MS.length - 1)], res.retryAfterMs || 0);
        if (d.tries > RETRY_MS.length) d.state = 'failed';
        else if (now + wait > item.expires) d.state = 'expired';                       // honouring Retry-After would miss the event
        else { d.state = 'pending'; d.next = now + wait; nextAt(d.next); }
      } else d.state = 'failed';
    }
    const journal = (await this.s.get(this.k('journal'))) || [], outcomes = (await this.s.get(this.k('outcomes'))) || {};
    for (const item of outbox) {
      const ds = Object.values(item.del);
      item.done = (ds.length ? ds.every(d => FINAL.has(d.state)) : true) && !ds.some(d => d.state === 'sending') || (now > item.expires && !ds.some(d => d.state === 'sending' || d.state === 'uncertain'));
      if (item.done && now > item.expires) for (const d of ds) if (d.state === 'pending') d.state = 'expired';
    }
    const remaining = outbox.filter(o => !o.done);
    for (const o of outbox.filter(o => o.done)) {
      const c = {}; let resent = 0;
      for (const d of Object.values(o.del)) { c[d.state] = (c[d.state] || 0) + 1; outcomes[d.state] = (outcomes[d.state] || 0) + 1; if (d.resent) resent++; }
      journal.unshift({ id: o.id, kind: o.kind, audience: o.audience, observed: o.at, created: o.created, expires: o.expires, finished: now, counts: c, resent, superseded: o.superseded || null });
    }
    const puts = { [this.k('outbox')]: remaining, [this.k('journal')]: journal.slice(0, KEEP_JOURNAL), [this.k('outcomes')]: outcomes };
    if (gone.size) puts.subs = ((await this.s.get('subs')) || []).filter(s => !gone.has(s.endpoint));
    await this.s.put(puts);
    await this.touch({ dispatchAt: now, dispatchSent: jobs.length });
    return remaining.length ? (next || now + 5000) : null;
  }
  deadline() { return Number(this.env.SEND_DEADLINE_MS) || SEND_DEADLINE_MS; }
  payloadFor(item, tg, pend) {
    const p = { title: item.title, body: item.body, level: item.level, url: item.url || '/#watch', link: item.link, tag: item.id, eid: item.id, exp: item.expires };
    if (tg.sub && tg.sub.owner && pend) Object.assign(p, { owner: true, ack: OWNER_ACK_URL, ackId: pend.id, rep: 1, body: (item.body || '') + ' · Tap to stop' });
    return p;
  }
  async sendOne(item, tg, v, pend) {
    const now = Date.now();
    if (now > item.expires) return { status: 0, expired: true };                       // per-send freshness
    const ctl = new AbortController(); let timer;
    const deadline = new Promise((_, rej) => { timer = setTimeout(() => { ctl.abort(); rej(new Error('deadline')); }, this.deadline()); });
    const f = (u, init) => this.egress(u, { ...init, signal: ctl.signal });
    try {
      const r = await Promise.race([deadline, tg.ntfy ? this.ntfy(item, f) : sendPush(tg.sub, JSON.stringify(this.payloadFor(item, tg, pend)), v,
        item.level === 'live' || tg.sub.owner ? 'high' : 'normal', Math.max(1, Math.ceil((item.expires - now) / 1000)), f)]);
      return { status: r.status, retryAfterMs: retryAfterHeader(r) };
    } catch (e) {
      return ctl.signal.aborted ? { status: 0, timeout: true } : { status: 0 };
    } finally { clearTimeout(timer); }
  }
  async ntfy(item, f) {
    const r = await f('https://ntfy.sh/', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: this.env.NTFY_TOPIC, title: item.title, message: item.body || '', click: item.link || 'https://gallery.ratlabgolf.com/#watch',
        priority: item.level === 'live' ? 5 : 4, tags: [item.level === 'live' ? 'rotating_light' : 'golf'] }) });
    return r;
  }
  async repeatOwner() {
    if (this.shadow()) return null;
    const pend = await this.s.get(this.k('pending'));
    if (!pend) return null;
    const now = Date.now();
    if (now > pend.expires || (await this.killState()).on) { await this.s.delete(this.k('pending')); return null; }
    if (now >= pend.next) {
      pend.n++; pend.next = now + OWNER_REPEAT_MS; await this.s.put(this.k('pending'), pend);
      const v = await this.vapid(), ttl = Math.max(1, Math.ceil((pend.expires - now) / 1000));
      const payload = { ...pend.payload, owner: true, ack: OWNER_ACK_URL, ackId: pend.id, rep: pend.n, tag: 'owner:' + pend.event, eid: pend.event,
        body: `(${pend.n}) ` + (pend.payload.body || '') + ' · Tap to stop' };
      const owners = ((await this.s.get('subs')) || []).filter(s => s.owner && validEndpoint(s.endpoint));
      await pool(owners, SEND_CONCURRENCY, s => sendPush(s, JSON.stringify(payload), v, 'high', ttl, (u, i) => this.egress(u, i)).catch(() => null));
    }
    return Math.min(pend.next, pend.expires + 1);
  }
}

function livenessOf(l, now) {
  l = l || {};
  const age = t => t ? Math.round((now - t) / 1000) : null;
  return { pollAgeS: age(l.pollOkAt), lastPollOk: l.pollOkAt || null, lastPollError: l.pollErr || null, alarmAgeS: age(l.alarmAt), newestMessageAgeS: age(l.newestMsgAt),
    newestMessageId: l.newestMsgId || null, processed: l.processed || 0, backlog: !!l.backlog, lastDispatch: l.dispatchAt || null, lastDispatchError: l.dispatchErr || null,
    stalls: l.stalls || 0, lastStall: l.lastStall || null, removedChannels: l.removedChannels || [] };
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const x = items[i++]; await fn(x); } }));
}
function retryAfterHeader(r) {
  const h = r && r.headers && typeof r.headers.get === 'function' ? r.headers.get('retry-after') : null;
  if (!h) return 0;
  const s = Number(h); if (Number.isFinite(s)) return s * 1000;
  const d = Date.parse(h); return Number.isFinite(d) ? Math.max(0, d - Date.now()) : 0;
}
const msgText = m => [m.content || '', ...(m.embeds || []).flatMap(e => [e.title || '', e.description || ''])].join(' ').trim() || ((m.attachments || []).length ? '[photo]' : '');
const cmpId = (a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);
async function retryAfter(r) { const b = await r.json().catch(() => ({})); return Math.ceil((b.retry_after || 60) * 1000) + 5000; }
// Push services a subscription may point at (anything else is refused at /subscribe)
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /\.notify\.windows\.com$/];
export function validEndpoint(u) { try { const x = new URL(u); return x.protocol === 'https:' && PUSH_HOSTS.some(rx => rx.test(x.hostname)); } catch (e) { return false; } }

const EMAIL_RX = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const hasVault = u => u.vault !== false;   // accounts approved before the Vault switch existed keep access
const bearer = req => { const h = req.headers.get('Authorization') || ''; return h.startsWith('Bearer ') ? h.slice(7).trim() : ''; };
async function pwHash(pw, salt) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: new TextEncoder().encode(salt), iterations: 100000, hash: 'SHA-256' }, base, 256);
  return b64u(new Uint8Array(bits));
}
async function same(a, b) { let d = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i++) d |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0); return d === 0; }
async function sha(t) { return b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)))); }

// ---------- Web Push helpers (RFC 8291 aes128gcm + RFC 8292 VAPID) ----------
const enc = new TextEncoder();
export function b64u(u8) { let s = ''; for (const b of u8) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
export function unb64u(s) { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };
async function hkdf(salt, ikm, info, len) {
  const k = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, k, len * 8));
}

export async function encryptPayload(text, p256dh, auth) {
  const uaPub = unb64u(p256dh), authSecret = unb64u(auth);
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, eph.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, cat(enc.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, cat(enc.encode(text), new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]); // record size 4096
  return cat(salt, rs, new Uint8Array([asPub.length]), asPub, ct);
}

async function vapidJwt(endpoint, v) {
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: 'mailto:headrat@ratlabgolf.com' })));
  const key = await crypto.subtle.importKey('jwk', v.priv, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(head + '.' + body)));
  return head + '.' + body + '.' + b64u(sig);
}

async function sendPush(sub, text, v, urgency, ttl = 60, f = fetch) {
  const body = await encryptPayload(text, sub.keys.p256dh, sub.keys.auth);
  return f(sub.endpoint, { method: 'POST', body, headers: {
    'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm',
    TTL: String(ttl), Urgency: urgency, Authorization: `vapid t=${await vapidJwt(sub.endpoint, v)}, k=${v.pub}` } });
}
