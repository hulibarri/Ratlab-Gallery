// RatLab Drop Watch v4 — reads the Discord drop channels and sends drop alerts to the RatLab Vault.
// Runs on Cloudflare Workers. All state lives in one Durable Object ("Watcher").
//
// Secrets (set by the GitHub Action, never in this repo):
//   DISCORD_TOKEN       your Discord login token
//   DISCORD_CHANNEL_ID  the main chat channel to watch (more channels: WATCH_CHANNELS in wrangler.toml)
//   OWNER_PASSWORD      your own password: sign in as "RatLab" with it for the owner tools (approving accounts, tests, history)
// Vault access is by account: people sign up with a username + password and the owner approves them.
//   NTFY_TOPIC          optional: also send every alert to this ntfy.sh topic

// ---------- Alert rules: see engine.js (classifier + release episodes) ----------
import { step, newState, isDropWindow } from './engine.js';
export { isDropWindow };
export const LEVELS = {
  heads: { level: 'heads', title: '🟠 Drop incoming', note: 'Store is slowing down (not confirmed)' },
  live: { level: 'live', title: '🔴 Drop LIVE', note: 'Drop is live' },
};
const FRESH_MS = 3 * 60000;                      // older messages (catch-up after downtime) update state but never push
const MAX_PAGES = 5;                             // up to 500 new messages per channel per poll; the rest next poll
const TTL_LIVE_S = 180, TTL_HEADS_S = 120;       // a drop alert older than this is useless: push services drop it
const RETRY_MS = [3000, 10000, 30000];           // transient push failures (network, 429, 5xx)
const KEEP_DECISIONS = 300, KEEP_JOURNAL = 100;

const ORIGINS = ['https://gallery.ratlabgolf.com', 'https://ratlabgolf.com', 'https://hulibarri.github.io'];
const POLL_MIN_MS = 40000, POLL_JITTER_MS = 20000; // check every 40–60 s
const HIST_MIN_MS = 15000, HIST_JITTER_MS = 10000; // history: one page of 100 messages every 15–25 s
const HIST_BREAK_EVERY = 40, HIST_BREAK_MS = 5 * 60000, HIST_BREAK_JITTER_MS = 5 * 60000; // then a 5–10 min break
const KEEP_ALERTS = 60;
const OWNER_REPEAT_MS = 10000, OWNER_REPEAT_MAX_MS = 5 * 60000; // owner alerts repeat every 10 s, for up to 5 min
const OWNER_ACK_URL = 'https://api.ratlabgolf.com/ack';
const OWNER_NAME = 'ratlab', OWNER_DISPLAY = 'RatLab'; // the owner signs in as "RatLab" (any capitals) with OWNER_PASSWORD
const SESSION_MS = 30 * 86400000;             // server-side session life; the site also signs out after 15 min away
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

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
  async scheduled(_ev, env) { await stub(env).fetch('https://do/kick'); }, // keeps the poll loop alive
};
const stub = env => env.WATCHER.get(env.WATCHER.idFromName('main'));
function corsHeaders(req) {
  const o = req.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Vary': 'Origin',
  };
}
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

// ---------- Durable Object ----------
export class Watcher {
  constructor(state, env) { this.state = state; this.s = state.storage; this.env = env; }

  async fetch(req) {
    const url = new URL(req.url), p = url.pathname;
    await this.ensureAlarm();
    if (p === '/kick') return json({ ok: true });
    if (p === '/vapid') return json({ key: (await this.vapid()).pub });
    if (p === '/ack' && req.method === 'POST') { // owner tapped a repeating alert
      const { id } = await req.json().catch(() => ({}));
      const pend = await this.s.get('pending');
      if (pend && id && id === pend.id) { await this.s.delete('pending'); return json({ ok: true }); }
      return json({ ok: false });
    }
    // ---------- Accounts ----------
    if (p.startsWith('/auth/')) return this.auth(req, p);
    const sess = await this.session(req);
    if (!sess) return json({ error: 'locked' }, 401);

    // Owner: approve / remove accounts
    if (p.startsWith('/admin/')) {
      if (!(await this.isOwner(req))) return json({ error: 'owner only' }, 403);
      if (p === '/admin/notify' && req.method === 'POST') {   // archive importer -> owner's devices only (never Vault members or ntfy)
        const b = await req.json().catch(() => ({}));
        const subs = (await this.s.get('subs')) || [];
        if (b.test) return json({ ok: true, ownerDevices: subs.filter(x => x.owner).length });
        const id = 'importer:' + Date.now();
        await this.enqueue({ id, kind: 'info', level: 'info', title: String(b.title || 'RatLab archive importer').slice(0, 80), body: String(b.body || '').slice(0, 300),
          url: '/#login', audience: 'owner', expires: Date.now() + 3600000 });
        await this.dispatch();
        const j = ((await this.s.get('journal')) || []).find(x => x.id === id), o = ((await this.s.get('outbox')) || []).find(x => x.id === id);
        const sent = j ? (j.counts.accepted || 0) : o ? Object.values(o.del).filter(d => d.state === 'accepted').length : 0;
        return json({ ok: true, sent, queued: !!o });
      }
      if (p === '/admin/health') {
        const [status, health, outbox, journal, decisions, subs, eng] = await Promise.all(['status', 'health', 'outbox', 'journal', 'decisions', 'subs', 'eng4'].map(k => this.s.get(k)));
        return json({ version: 4, status: status || null, auth: this.authMode(), channels: health || {}, outbox: (outbox || []).map(o => ({ id: o.id, kind: o.kind, audience: o.audience, expires: o.expires, del: Object.values(o.del) })),
          journal: journal || [], decisions: (decisions || []).slice(0, 100), episode: eng && eng.ep ? { id: eng.ep.id, open: eng.ep.open, live: eng.ep.live, heads: eng.ep.heads } : null,
          devices: { total: (subs || []).length, owner: (subs || []).filter(x => x.owner).length, legacyWithoutAccount: (subs || []).filter(x => !x.owner && !x.user).length },
          warnings: [this.authMode() === 'user' ? 'Using a personal Discord token (against Discord terms). Switch to a server-authorized bot: DISCORD_AUTH_MODE=bot.' : ''].filter(Boolean) });
      }
      const users = (await this.s.get('users')) || {};
      if (p === '/admin/users') return json({ users: Object.values(users).map(u => ({ name: u.name, email: u.email || '', status: u.status, vault: hasVault(u), created: u.created, approved: u.approved || null, last: u.last || null })) });
      const ab = await req.json().catch(() => ({})), name = ab.name, vault = ab.vault;
      const key = String(name || '').toLowerCase(), u = users[key];
      if (!u) return json({ error: 'no such account' }, 404);
      if (p === '/admin/approve' && req.method === 'POST') { u.status = 'approved'; u.approved = Date.now(); u.vault = !!vault; await this.s.put('users', users); return json({ ok: true }); }
      if (p === '/admin/vault' && req.method === 'POST') {
        u.vault = !!vault; await this.s.put('users', users);
        if (!u.vault) await this.revokeDevices(key);          // access removed: their phones stop getting alerts now
        return json({ ok: true, vault: u.vault });
      }
      if (p === '/admin/remove' && req.method === 'POST') {
        delete users[key]; await this.s.put('users', users); await this.endSessions(key); await this.revokeDevices(key); return json({ ok: true });
      }
      return json({ error: 'not found' }, 404);
    }
    if (!sess.vault) return json({ error: 'no vault access' }, 403);

    if (p === '/feed') {
      const [st, alerts, subs] = await Promise.all([this.s.get('status'), this.s.get('alerts'), this.s.get('subs')]);
      const showNtfy = sess.owner || this.env.NTFY_SHARE_WITH_MEMBERS === '1';
      return json({ status: st || { state: 'starting' }, alerts: (alerts || []).map(a => ({ id: a.id, rule: a.rule, level: a.level, title: a.title, reason: a.reason || '', channel: a.channel || '', at: a.at, link: a.link })),
        devices: (subs || []).filter(x => x.user === sess.u).length, ntfy: showNtfy ? this.env.NTFY_TOPIC || '' : '', rules: Object.values(LEVELS).map(l => l.title) });
    }
    if (p === '/subscribe' && req.method === 'POST') {
      const { sub, name } = await req.json().catch(() => ({}));
      if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return json({ error: 'bad subscription' }, 400);
      if (!validEndpoint(sub.endpoint)) return json({ error: 'unsupported push service' }, 400);
      const subs = ((await this.s.get('subs')) || []).filter(x => x.endpoint !== sub.endpoint);
      const owner = !!sess.owner;
      subs.push({ id: (await sha(sub.endpoint)).slice(0, 16), endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
        name: String(name || 'Phone').slice(0, 40), added: Date.now(), owner, user: sess.u });
      await this.s.put('subs', subs);
      return json({ ok: true, devices: subs.filter(x => x.user === sess.u).length, owner });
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
      // Owner-only by default: a test never reaches members.
      const id = 'test:' + Date.now();
      await this.enqueue({ id, kind: 'test', level: 'test', title: '🧪 Test alert', body: 'RatLab Vault alerts are working.', url: '/#watch', audience: 'owner', expires: Date.now() + 60000 });
      await this.dispatch();
      const j = ((await this.s.get('journal')) || []).find(x => x.id === id);
      return json({ ok: true, sent: j ? (j.counts.accepted || 0) : 0 });
    }
    if (p === '/check' && req.method === 'POST') { await this.poll(); return json({ ok: true }); }

    // History collection: owner only
    if (p.startsWith('/history/')) {
      if (!(await this.isOwner(req))) return json({ error: 'owner only' }, 403);
      const h = (await this.s.get('hist')) || {};
      if (p === '/history/status') return json({ running: !!h.running, count: h.count || 0, oldest: h.oldest || null, done: h.done || null, error: h.error || '' });
      if (p === '/history/start' && req.method === 'POST') {
        const nh = { ...h, running: true, error: '', until: h.until || Date.now() - 365 * 86400000 };
        if (h.done) { nh.done = null; } // resume from where it stopped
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

  async ensureAlarm() {
    const a = await this.s.getAlarm();
    if (!a || a < Date.now() - 120000) await this.s.setAlarm(Date.now() + 2000);
  }

  async alarm() {
    // Live check every 40–60 s; when a history collection is running, one history page every ~5 s in between.
    const now = Date.now();
    let nextPoll = (await this.s.get('nextPoll')) || 0;
    if (now >= nextPoll) {
      let wait = await this.pollWait();
      try { const w = await this.poll(); if (w) wait = Math.max(wait, w); }
      catch (e) { await this.setStatus({ state: 'error', error: 'poll failed: ' + String(e && e.message || e).slice(0, 200) }); }
      nextPoll = Date.now() + wait; await this.s.put('nextPoll', nextPoll);
    }
    let next = nextPoll;
    const h = await this.s.get('hist');
    if (h && h.running) {
      let hw = HIST_MIN_MS + Math.floor(Math.random() * HIST_JITTER_MS);
      try { const w = await this.histPage(h); if (w) hw = Math.max(hw, w); }
      catch (e) { h.error = String(e && e.message || e).slice(0, 200); h.running = false; await this.s.put('hist', h); }
      const h2 = await this.s.get('hist');
      if (h2 && h2.running) next = Math.min(next, Date.now() + hw);
    }
    try { const d = await this.dispatch(); if (d) next = Math.min(next, d); } catch (e) { await this.setStatus({ dispatchError: String(e && e.message || e).slice(0, 120) }); }
    const rep = await this.repeatOwner();
    if (rep) next = Math.min(next, rep);
    await this.s.setAlarm(Math.max(next, Date.now() + 1000));
  }

  // How long until the next check: fast when a drop could be happening, slow otherwise.
  async pollWait() {
    const now = Date.now(), r = Math.random();
    const st = (await this.s.get('eng4')) || {};
    const hot = st.ep && now - st.ep.last < 10 * 60000;                                                   // an episode is active
    if (isDropWindow(now) && hot) return 8000 + Math.floor(r * 4000);                                      // chat is heating up: 8–12 s
    if (isDropWindow(now)) return 20000 + Math.floor(r * 10000);                                          // Mon–Thu 8:15–9:45 PT: 20–30 s
    return POLL_MIN_MS + Math.floor(r * POLL_JITTER_MS);                                                   // otherwise 40–60 s
  }

  // ---------- History collection (owner only) ----------
  sql() {
    const q = this.state.storage.sql;
    q.exec('CREATE TABLE IF NOT EXISTS msgs (id TEXT PRIMARY KEY, ts INTEGER, a TEXT, b INTEGER, c TEXT, at INTEGER)');
    return q;
  }
  async histPage(h) {
    const cid = this.env.DISCORD_CHANNEL_ID;
    const r = await this.discord(`/channels/${cid}/messages?limit=100` + (h.before ? '&before=' + h.before : ''));
    if (r.status === 429) { const b = await r.json().catch(() => ({})); return Math.ceil((b.retry_after || 30) * 1000) + 5000; }
    if (!r.ok) { h.running = false; h.error = 'Discord said ' + r.status; await this.s.put('hist', h); return; }
    const msgs = await r.json();
    if (!msgs.length) { h.running = false; h.done = Date.now(); await this.s.put('hist', h); return; }
    const q = this.sql(); let stop = false, added = 0;
    for (const m of msgs) {
      const ts = Date.parse(m.timestamp) || 0;
      if (ts < h.until) { stop = true; continue; }
      const a = (await sha('u:' + (m.author && m.author.id))).slice(0, 10);
      q.exec('INSERT OR IGNORE INTO msgs (id, ts, a, b, c, at) VALUES (?, ?, ?, ?, ?, ?)',
        m.id, ts, a, m.author && m.author.bot ? 1 : 0, msgText(m).slice(0, 1000), (m.attachments || []).length);
      added++; h.oldest = Math.min(h.oldest || ts, ts);
    }
    h.before = msgs[msgs.length - 1].id; h.count = (h.count || 0) + added; h.error = '';
    h.pages = (h.pages || 0) + 1;
    if (stop) { h.running = false; h.done = Date.now(); }
    await this.s.put('hist', h);
    if (h.running && h.pages % HIST_BREAK_EVERY === 0) return HIST_BREAK_MS + Math.floor(Math.random() * HIST_BREAK_JITTER_MS);
  }


  // ---------- Discord source adapter ----------
  // DISCORD_AUTH_MODE = 'bot' (a bot added to the server by its admins: the supported way) or 'user' (legacy personal
  // token, kept only so the current setup keeps running until a bot is authorized; flagged in the health report).
  authMode() { return this.env.DISCORD_AUTH_MODE === 'bot' ? 'bot' : 'user'; }
  async discord(path) {
    const tok = this.env.DISCORD_TOKEN || '';
    return this.fetchImpl('https://discord.com/api/v10' + path, {
      headers: { Authorization: this.authMode() === 'bot' ? 'Bot ' + tok : tok, 'User-Agent': this.authMode() === 'bot' ? 'DiscordBot (https://gallery.ratlabgolf.com, 4.0)' : UA, Accept: 'application/json' } });
  }
  fetchImpl(url, init) { return fetch(url, init); }

  // Watched channels: DISCORD_CHANNEL_ID (main chat) + WATCH_CHANNELS ("name" = chat, "name:announce" = announcement
  // channel where only an explicit present-tense release confirmation counts; the old ":any" is read as ":announce").
  async channels() {
    const main = await this.channelInfo(this.env.DISCORD_CHANNEL_ID);
    if (!main || main.wait !== undefined) return main;
    const list = [{ ...main, mode: 'chat' }];
    const want = String(this.env.WATCH_CHANNELS || '').split(',').map(x => x.trim()).filter(Boolean);
    if (!want.length) return list;
    let gch = await this.s.get('guildChans');
    if (!gch || gch.guild !== main.guild || Date.now() - gch.at > 6 * 3600000) {
      const r = await this.discord(`/guilds/${main.guild}/channels`);
      gch = { guild: main.guild, at: Date.now(), list: r.ok ? (await r.json()).filter(c => c.type === 0 || c.type === 5).map(c => ({ id: c.id, name: c.name })) : (gch ? gch.list : []) };
      await this.s.put('guildChans', gch);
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
    let chan = await this.s.get('chan');
    if (chan && chan.id === cid) return chan;
    const r = await this.discord('/channels/' + cid);
    if (r.status === 401) { await this.setStatus({ state: 'error', error: 'Discord token rejected' }); return null; }
    if (!r.ok) { await this.setStatus({ state: 'error', error: 'Discord said ' + r.status + ' for the channel' }); return r.status === 429 ? { wait: 60000 } : null; }
    const c = await r.json();
    chan = { id: cid, name: c.name || 'channel', guild: c.guild_id || '@me' };
    await this.s.put('chan', chan);
    return chan;
  }

  // Fetch everything after the cursor (paged, oldest first). Never mutates storage: the caller commits atomically.
  async fetchNew(chan, after) {
    if (!after) {                                           // first look at a channel: start from now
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
    return { status: 200, msgs, cursor: cur, backlog: true };   // more left: picked up on the next poll (no gap)
  }

  // ---------- Ingestion: fetch all channels, then classify in global time order, then ONE atomic commit ----------
  async poll() {
    if (!this.env.DISCORD_TOKEN || !this.env.DISCORD_CHANNEL_ID) { await this.setStatus({ state: 'error', error: 'Discord token or channel ID not set' }); return; }
    const chans = await this.channels();
    if (!chans) return;
    if (chans.wait) return chans.wait;
    const now = Date.now();
    const cursors = (await this.s.get('cursors')) || await this.legacyCursors(chans);
    const health = (await this.s.get('health')) || {};
    const newCursors = {}, batch = [];
    let wait = 0, authFailed = false;
    for (const chan of chans) {
      if (authFailed) { health[chan.id] = { ...(health[chan.id] || {}), name: chan.name, ok: false, status: 401, error: 'skipped: token rejected', tried: now }; continue; }
      let res;
      try { res = await this.fetchNew(chan, cursors[chan.id]); }
      catch (e) { res = { status: 0, msgs: [], cursor: cursors[chan.id] || null, error: String(e && e.message || e).slice(0, 120) }; }
      const ok = res.status === 200 || res.partial;
      const h = health[chan.id] = { name: chan.name, mode: chan.mode, ok: res.status === 200, status: res.status, tried: now,
        lastOk: res.status === 200 ? now : (health[chan.id] || {}).lastOk || null,
        error: res.status === 200 ? '' : res.error || (res.status === 401 ? 'token rejected' : res.status === 403 ? 'no access to this channel' : res.status === 404 ? 'channel not found' : res.status === 429 ? 'rate limited' : 'Discord error ' + res.status),
        backlog: !!res.backlog };
      if (res.status === 401) authFailed = true;
      if (res.wait) wait = Math.max(wait, res.wait);
      if (ok && res.cursor) newCursors[chan.id] = res.cursor;
      for (const m of res.msgs) batch.push({ m, chan });
      if (res.msgs.length) h.newest = Date.parse(res.msgs[res.msgs.length - 1].timestamp) || null;
    }
    if (chans.missing && chans.missing.length) for (const n of chans.missing) health['missing:' + n] = { name: n, ok: false, status: 404, error: 'not found in the server', tried: now };

    batch.sort((x, y) => (Date.parse(x.m.timestamp) - Date.parse(y.m.timestamp)) || cmpId(x.m.id, y.m.id));
    const st = (await this.s.get('eng4')) || newState();
    const outbox = (await this.s.get('outbox')) || [];
    const alerts = (await this.s.get('alerts')) || [];
    const log = (await this.s.get('decisions')) || [];
    const trusted = new Set(String(this.env.TRUSTED_AUTHOR_IDS || '').split(',').map(x => x.trim()).filter(Boolean));
    for (const { m, chan } of batch) {
      const t = Date.parse(m.timestamp) || now;
      const text = msgText(m);
      const r = step(st, { id: m.id, t, a: (m.author && m.author.id) || '?', c: text, ch: chan.id, mode: chan.mode,
        trusted: !!(m.author && trusted.has(m.author.id)), fresh: now - t <= FRESH_MS });
      if (r.k && r.k.cls !== 'chatter' && r.k.cls !== 'empty' || r.alerts.length)
        log.unshift({ at: t, ch: chan.name, msg: m.id, cls: r.k ? r.k.cls : '', d: r.decisions.join('; ') });
      for (const a of r.alerts) {
        const id = `${a.episode}:${a.kind}`;
        if (outbox.some(o => o.id === id) || alerts.some(x => x.id === id)) continue;     // idempotent
        const L = LEVELS[a.kind];
        const item = { id, kind: a.kind, level: L.level, title: L.title, body: `${a.reason} · #${chan.name}`, at: t, link: `https://discord.com/channels/${chan.guild}/${chan.id}/${m.id}`,
          created: now, expires: now + (a.kind === 'live' ? TTL_LIVE_S : TTL_HEADS_S) * 1000, audience: 'members', del: {} };
        if (a.kind === 'live') {     // a confirmed release supersedes its own not-yet-sent heads-up
          const h = outbox.findIndex(o => o.id === `${a.episode}:heads` && !Object.keys(o.del).length);
          if (h >= 0) outbox.splice(h, 1);
        }
        outbox.push(item);
        alerts.unshift({ id, rule: a.kind, level: L.level, title: L.title, reason: a.reason, channel: chan.name, at: t, link: item.link });
      }
    }
    const anyBad = Object.values(health).some(h => !h.ok);
    const status = { state: authFailed ? 'error' : anyBad ? 'degraded' : 'ok', error: authFailed ? 'Discord token rejected' : anyBad ? Object.values(health).filter(h => !h.ok).map(h => `#${h.name}: ${h.error}`).join(' · ') : '',
      channel: chans.map(c => '#' + c.name).join(', '), auth: this.authMode(), checked: now };
    // One atomic write: cursors only for channels that were read, plus detector state, outbox, alert list, health.
    await this.s.put({ cursors: { ...cursors, ...newCursors }, eng4: st, outbox, alerts: alerts.slice(0, KEEP_ALERTS), decisions: log.slice(0, KEEP_DECISIONS), health, status });
    await this.dispatch();
    return wait;
  }
  async legacyCursors(chans) {          // v3 kept 'last' (main) and 'last:<id>'
    const c = {};
    for (const ch of chans) { const v = await this.s.get(ch.id === this.env.DISCORD_CHANNEL_ID ? 'last' : 'last:' + ch.id); if (v) c[ch.id] = v; }
    return c;
  }

  async setStatus(st) {
    const prev = (await this.s.get('status')) || {};
    await this.s.put('status', { ...prev, ...st, checked: Date.now() });
  }

  // ---------- Delivery: outbox -> providers, with per-device state, retries and expiry ----------
  async vapid() {
    let v = await this.s.get('vapid');
    if (!v) {
      const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      v = { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))) };
      await this.s.put('vapid', v);
    }
    return v;
  }
  // Who may receive: the owner, and approved accounts that currently have Vault access. Checked at send time.
  allowed(sub, users, audience) {
    if (sub.owner) return true;
    if (audience === 'owner') return false;
    if (!sub.user) return false;                 // legacy subscription without an account: must re-enable alerts
    const u = users[sub.user];
    return !!(u && u.status === 'approved' && hasVault(u));
  }
  async enqueue(item) {
    const outbox = (await this.s.get('outbox')) || [];
    if (!outbox.some(o => o.id === item.id)) outbox.push({ del: {}, created: Date.now(), ...item });
    await this.s.put('outbox', outbox);
  }
  async dispatch() {
    const outbox = (await this.s.get('outbox')) || [];
    if (!outbox.length) return null;
    const subs = (await this.s.get('subs')) || [], users = (await this.s.get('users')) || {};
    const journal = (await this.s.get('journal')) || [];
    const now = Date.now(), gone = new Set(); let next = null;
    const v = await this.vapid();
    for (const item of outbox) {
      const targets = subs.filter(s => this.allowed(s, users, item.audience)).map(s => ({ key: 'wp:' + (s.id || s.endpoint.slice(-24)), sub: s }));
      if (this.env.NTFY_TOPIC && item.audience === 'members' && item.kind !== 'test') targets.push({ key: 'ntfy', ntfy: true });
      for (const tg of targets) {
        const d = item.del[tg.key] = item.del[tg.key] || { state: 'pending', tries: 0, next: 0 };
        if (d.state !== 'pending') continue;
        if (now > item.expires) { d.state = 'expired'; continue; }
        if (d.next > now) { next = next == null ? d.next : Math.min(next, d.next); continue; }
        let st = 0;
        try {
          if (tg.ntfy) st = await this.ntfy(item);
          else {
            const payload = { title: item.title, body: item.body, level: item.level, url: item.url || '/#watch', link: item.link, tag: item.id };
            const r = await sendPush(tg.sub, JSON.stringify(payload), v, item.level === 'live' || tg.sub.owner ? 'high' : 'normal', Math.max(1, Math.round((item.expires - now) / 1000)), this.fetchImpl.bind(this));
            st = r.status;
          }
        } catch (e) { st = 0; }
        d.tries++; d.last = st; d.at = now;
        if (st >= 200 && st < 300) d.state = 'accepted';            // accepted by the push service, not proof it was shown
        else if (st === 404 || st === 410) { d.state = 'gone'; if (tg.sub) gone.add(tg.sub.endpoint); }
        else if (st === 0 || st === 429 || st >= 500) {
          if (d.tries >= RETRY_MS.length + 1) d.state = 'failed';
          else { d.next = now + RETRY_MS[d.tries - 1]; next = next == null ? d.next : Math.min(next, d.next); }
        } else d.state = 'failed';
      }
      item.done = targets.every(tg => item.del[tg.key] && item.del[tg.key].state !== 'pending') || now > item.expires;
    }
    const remaining = outbox.filter(o => !o.done);
    for (const o of outbox.filter(o => o.done)) {
      const c = {}; for (const d of Object.values(o.del)) c[d.state] = (c[d.state] || 0) + 1;
      journal.unshift({ id: o.id, kind: o.kind, audience: o.audience, created: o.created, finished: now, counts: c });
    }
    const puts = { outbox: remaining, journal: journal.slice(0, KEEP_JOURNAL) };
    if (gone.size) puts.subs = subs.filter(s => !gone.has(s.endpoint));
    await this.s.put(puts);
    // Owner alerts repeat until tapped (live/heads only)
    for (const o of outbox.filter(o => o.done && (o.kind === 'live' || o.kind === 'heads') && !o.repeatArmed)) {
      if (subs.some(s => s.owner)) await this.s.put('pending', { id: b64u(crypto.getRandomValues(new Uint8Array(18))), event: o.id, payload: { title: o.title, body: o.body, level: o.level, url: '/#watch', link: o.link }, start: now, next: now + OWNER_REPEAT_MS, n: 1 });
      o.repeatArmed = true;
    }
    return remaining.length ? next : null;
  }
  async ntfy(item) {       // private topic for the owner's own ntfy app; title and reason only
    const r = await this.fetchImpl('https://ntfy.sh/', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: this.env.NTFY_TOPIC, title: item.title, message: item.body || '', click: item.link || 'https://gallery.ratlabgolf.com/#watch',
        priority: item.level === 'live' ? 5 : 4, tags: [item.level === 'live' ? 'rotating_light' : 'golf'] }) });
    return r.status;
  }
  ownerPayload(payload, pend) {
    return { ...payload, ack: OWNER_ACK_URL, ackId: pend.id, tag: 'owner-' + pend.n, owner: true,
      body: (pend.n > 1 ? `(${pend.n}) ` : '') + (payload.body || '') + ' · Tap to stop' };
  }
  async repeatOwner() {
    const pend = await this.s.get('pending');
    if (!pend) return null;
    const now = Date.now();
    if (now - pend.start > OWNER_REPEAT_MAX_MS) { await this.s.delete('pending'); return null; }
    if (now >= pend.next) {
      pend.n++; pend.next = now + OWNER_REPEAT_MS; await this.s.put('pending', pend);
      const v = await this.vapid();
      for (const s of ((await this.s.get('subs')) || []).filter(s => s.owner))
        await sendPush(s, JSON.stringify(this.ownerPayload(pend.payload, pend)), v, 'high', 30, this.fetchImpl.bind(this)).catch(() => null);
    }
    return pend.next;
  }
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
