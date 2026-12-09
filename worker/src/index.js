// RatLab Drop Watch — reads the Discord drop channels and sends drop alerts to the RatLab Vault.
// Runs on Cloudflare Workers. All state lives in one Durable Object ("Watcher").
//
// Secrets (set by the GitHub Action, never in this repo):
//   DISCORD_TOKEN       the authorized RatLab bot's token (V3 rollback: never a personal login token)
//   DISCORD_CHANNEL_ID  the main chat channel to watch (more channels: WATCH_CHANNELS in wrangler.toml)
//   OWNER_PASSWORD      your own password: sign in as "RatLab" with it for the owner tools (approving accounts, tests, history)
// Vault access is by account: people sign up with a username + password and the owner approves them.
//   NTFY_TOPIC          optional: also send every alert to this ntfy.sh topic

// ---------- Alert rules ----------
// Built from a year of this channel's history (17 Scotty drops, Dec 2025 – Dec 2026).
// Pattern every time: drops land around 8:32 AM PT (10:32 Central), a few at 9:02–9:34; the site slows ("slow", "loading",
// "signed me out") 0–2 min before, then "live" / "drop" / "go" / order numbers once it's up.
// Backtest on that year: Drop LIVE caught 17/17 (median ~1 min after live), 4 false alarms all year;
// Drop incoming caught 12/17 about 40 s early, ~60% of those alerts were a real drop.
export const LEVELS = {
  slow: { level: 'heads', title: '🟠 Drop incoming', note: 'Site is slowing down' },
  live: { level: 'live', title: '🔴 Drop LIVE', note: 'Drop is live' },
};
const RX_SLOW = /^\W*(s+l+o+w+\w*|slo+w+ing|lag+|loading)\W*$|\b(site|it'?s|getting|super|very|so|holy|still|page|website|scotty) (is )?(s+l+o+w+\w*)\b|\bs+l+o+o+w+\b|\bslow (af|for|here|reload\w*)\b|\bslowing\b|\b(not|still|won'?t|taking forever to|can'?t|cant) ?(load|loading|refresh)\b|\bsigned (me )?out\b|\blogged (me )?out\b|\baccess denied\b|\btaking forever\b/i;
const RX_LIVE = /^\W*(drop+|live|it'?s live|we'?re live|go+|go go go|gooo+|release|boom|lfg|done|got it|it'?s up|it sup|here it is|in|up)\W*$|^\W*drop!+|\bdrop ?drop\b|\b(it'?s|is|went|now|we'?re) live\b|\b(surprise|random|holy) (drop|release)\b|\bnew covers\b|@here|\bgot (it|em|them|both|the (cover|hc|headcover|bag|hat|towel|polo|coin|stein))\b|\brec(ie|ei)pt\b|^\W*#?\d{4}\W*$|\border #?\d{3,5}\b|\b\d{4} (here|for)\b|\bcheck(ed)? ?out\b|\bsold out\b|#\d{4}\b|^\W*let'?s go+\W*$|\bbanger\b/i;
const RX_WEAK = /^\W*(done|got it|in|up|check(ed)? ?out|it'?s up|it sup|lfg|let'?s go+)\W*$|\bgot (it|em|them|both)\b|\bcheck(ed)? ?out\b/i;
const RX_VERY = /^\W*(drop+|live|go+|release|boom)\W*$|^\W*drop!+|\bis live\b/i;
const RX_GIF = /(tenor|klipy|giphy)\.com/i;
// Said by anyone, one message is enough: "drop live", "drop's live", "drop is live", "live drop", "drop drop"
export const RX_DEFINITE = /\bdrop'?s? (is )?live\b|\blive drop\b|\bdrop[ !.,-]*drop\b/i;
const DEFINITE_COOLDOWN = 20 * 60000;
const LIVE_COOLDOWN = 150 * 60000, SLOW_COOLDOWN = 30 * 60000, WIN = 2 * 60000;

// Pacific-time clock for a timestamp: { day: 0=Sun..6, mins: minutes after midnight }
const PT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', hour: 'numeric', minute: 'numeric', hour12: false });
const DAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
export function ptClock(t) {
  const p = Object.fromEntries(PT.formatToParts(new Date(t)).map(x => [x.type, x.value]));
  return { day: DAYS[p.weekday], mins: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}
const isMorning = t => { const c = ptClock(t); return c.day >= 1 && c.day <= 5 && c.mins >= 390 && c.mins <= 600; };   // Mon–Fri 6:30–10:00
export const isDropWindow = t => { const c = ptClock(t); return c.day >= 1 && c.day <= 4 && c.mins >= 495 && c.mins <= 585; }; // Mon–Thu 8:15–9:45 PT (every drop this year: 8:32–9:34)

// Feed messages in order; returns the alerts they trigger. `st` is saved between checks.
export function detect(st, msg) {
  st.slow = st.slow || []; st.live = st.live || []; st.last = st.last || {};
  const { t, a, c } = msg, out = [];
  if (!c || RX_GIF.test(c)) return out;
  const mo = isMorning(t);
  if (RX_SLOW.test(c)) st.heat = t;
  if (RX_SLOW.test(c)) {
    st.slow = st.slow.filter(x => t - x[0] <= WIN).concat([[t, a]]);
    const people = new Set(st.slow.map(x => x[1])).size;
    if (people >= (mo ? 2 : 3) && t - (st.last.slow || 0) > SLOW_COOLDOWN && t - (st.last.live || 0) > LIVE_COOLDOWN) {
      st.last.slow = t; st.slow = []; out.push('slow');
    }
  }
  if (RX_DEFINITE.test(c)) {
    st.heat = t;
    if (t - (st.last.live || 0) > DEFINITE_COOLDOWN) { st.last.live = t; st.live = []; out.push('live'); return out; }
  }
  if (RX_LIVE.test(c)) {
    st.heat = t;
    const strong = !RX_WEAK.test(c) || /#?\d{4}/.test(c);
    st.live = st.live.filter(x => t - x[0] <= WIN).concat([[t, a, strong]]);
    const people = new Set(st.live.map(x => x[1])).size, anyStrong = st.live.some(x => x[2]);
    const ok = (people >= (mo ? 2 : 3) && anyStrong) || people >= (mo ? 3 : 4) || (RX_VERY.test(c) && t - (st.last.slow || 0) <= 4 * 60000);
    if (ok && t - (st.last.live || 0) > LIVE_COOLDOWN) { st.last.live = t; st.live = []; out.push('live'); }
  }
  return out;
}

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
        const sent = await this.sendTo(subs, { title: String(b.title || 'RatLab archive importer').slice(0, 80), body: String(b.body || '').slice(0, 300),
          level: 'info', url: '/#login', tag: 'importer' }, null, true);
        return json({ ok: true, sent });
      }
      const users = (await this.s.get('users')) || {};
      if (p === '/admin/users') return json({ users: Object.values(users).map(u => ({ name: u.name, email: u.email || '', status: u.status, vault: hasVault(u), created: u.created, approved: u.approved || null, last: u.last || null })) });
      const ab = await req.json().catch(() => ({})), name = ab.name, vault = ab.vault;
      const key = String(name || '').toLowerCase(), u = users[key];
      if (!u) return json({ error: 'no such account' }, 404);
      if (p === '/admin/approve' && req.method === 'POST') { u.status = 'approved'; u.approved = Date.now(); u.vault = !!vault; await this.s.put('users', users); return json({ ok: true }); }
      if (p === '/admin/vault' && req.method === 'POST') { u.vault = !!vault; await this.s.put('users', users); return json({ ok: true, vault: u.vault }); }
      if (p === '/admin/remove' && req.method === 'POST') {
        delete users[key]; await this.s.put('users', users); await this.endSessions(key); return json({ ok: true });
      }
      return json({ error: 'not found' }, 404);
    }
    if (!sess.vault) return json({ error: 'no vault access' }, 403);

    if (p === '/feed') {
      const [st, alerts, subs] = await Promise.all([this.s.get('status'), this.s.get('alerts'), this.s.get('subs')]);
      return json({ status: st || { state: 'starting' }, alerts: alerts || [],
        devices: (subs || []).length, ntfy: this.env.NTFY_TOPIC || '', rules: Object.values(LEVELS).map(l => l.title) });
    }
    if (p === '/subscribe' && req.method === 'POST') {
      const { sub, name } = await req.json();
      if (!sub || !sub.endpoint || !sub.keys) return json({ error: 'bad subscription' }, 400);
      const subs = ((await this.s.get('subs')) || []).filter(x => x.endpoint !== sub.endpoint);
      const owner = await this.isOwner(req);
      subs.push({ endpoint: sub.endpoint, keys: sub.keys, name: String(name || 'Phone').slice(0, 40), added: Date.now(), owner });
      await this.s.put('subs', subs);
      return json({ ok: true, devices: subs.length, owner });
    }
    if (p === '/unsubscribe' && req.method === 'POST') {
      const { endpoint } = await req.json();
      const subs = ((await this.s.get('subs')) || []).filter(x => x.endpoint !== endpoint);
      await this.s.put('subs', subs);
      return json({ ok: true, devices: subs.length });
    }
    if (p === '/owner/check') return json({ owner: await this.isOwner(req) });
    if (p === '/test' && req.method === 'POST') {
      if (!(await this.isOwner(req))) return json({ error: 'owner only' }, 403);
      const sent = await this.pushAll({ title: '🧪 Test alert', body: 'RatLab Vault alerts are working.', level: 'test', url: '/#watch' });
      return json({ ok: true, sent });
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
      await this.sendTo((await this.s.get('subs')) || [], { title: '👤 New Vault sign-up', body: name + ' (' + email + ') is waiting for approval', level: 'test', url: '/#watch' }, null, true).catch(() => 0);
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
      catch (e) { await this.setStatus({ state: 'error', error: String(e && e.message || e).slice(0, 200) }); }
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
    const rep = await this.repeatOwner();
    if (rep) next = Math.min(next, rep);
    await this.s.setAlarm(Math.max(next, Date.now() + 1000));
  }

  // How long until the next check: fast when a drop could be happening, slow otherwise.
  async pollWait() {
    const now = Date.now(), r = Math.random();
    const st = (await this.s.get('det')) || {};
    if (isDropWindow(now) && st.heat && now - st.heat < 10 * 60000) return 8000 + Math.floor(r * 4000);  // chat is heating up: 8–12 s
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
        m.id, ts, a, m.author && m.author.bot ? 1 : 0, this.text(m).slice(0, 1000), (m.attachments || []).length);
      added++; h.oldest = Math.min(h.oldest || ts, ts);
    }
    h.before = msgs[msgs.length - 1].id; h.count = (h.count || 0) + added; h.error = '';
    h.pages = (h.pages || 0) + 1;
    if (stop) { h.running = false; h.done = Date.now(); }
    await this.s.put('hist', h);
    if (h.running && h.pages % HIST_BREAK_EVERY === 0) return HIST_BREAK_MS + Math.floor(Math.random() * HIST_BREAK_JITTER_MS);
  }

  async setStatus(st) {
    const prev = (await this.s.get('status')) || {};
    await this.s.put('status', { ...prev, ...st, checked: Date.now() });
  }

  // ---------- Discord ----------
  async discord(path) {
    return fetch('https://discord.com/api/v9' + path, {
      // V3 rollback (Dec 2026): reads Discord ONLY as the server-authorized bot. DISCORD_TOKEN holds the bot token (the same
      // secret V4 uses); a personal account token is never sent. Bot tokens need the "Bot " prefix and a DiscordBot user agent.
      headers: { Authorization: 'Bot ' + String(this.env.DISCORD_TOKEN || '').replace(/^Bot\s+/i, ''), 'User-Agent': 'DiscordBot (https://gallery.ratlabgolf.com, 3-rollback)', Accept: 'application/json' } });
  }

  // Watched channels: DISCORD_CHANNEL_ID (chat), plus WATCH_CHANNELS — comma-separated names in the same server (or IDs);
  // a name ending in ":any" is a drop-only channel where any new post is a drop.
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
      if (!list.some(x => x.id === c.id)) list.push({ id: c.id, name: c.name, guild: main.guild, mode: mode === 'any' ? 'any' : 'chat' });
    }
    list.missing = missing;
    return list;
  }
  async channelInfo(cid) {
    let chan = await this.s.get('chan');
    if (chan && chan.id === cid) return chan;
    const r = await this.discord('/channels/' + cid);
    if (r.status === 401) { await this.setStatus({ state: 'error', error: 'Discord token rejected — it changes when you log out or change your password' }); return null; }
    if (!r.ok) { await this.setStatus({ state: 'error', error: 'Discord said ' + r.status + ' for the channel' }); return r.status === 429 ? { wait: 60000 } : null; }
    const c = await r.json();
    chan = { id: cid, name: c.name || 'channel', guild: c.guild_id || '@me' };
    await this.s.put('chan', chan); await this.s.delete('last');
    return chan;
  }

  async poll() {
    const cid = this.env.DISCORD_CHANNEL_ID;
    if (!this.env.DISCORD_TOKEN || !cid) { await this.setStatus({ state: 'error', error: 'Discord token or channel ID not set' }); return; }
    const chans = await this.channels();
    if (!chans) return;
    if (chans.wait) return chans.wait;
    const names = chans.map(c => '#' + c.name).join(', ') + (chans.missing && chans.missing.length ? ` (not found: ${chans.missing.join(', ')})` : '');
    const st = (await this.s.get('det')) || {};
    const alerts = (await this.s.get('alerts')) || [];
    const toSend = [];
    let wait = 0;
    for (const chan of chans) {
      const w = await this.pollChannel(chan, st, alerts, toSend);
      if (w === 'stop') return;
      if (w) wait = Math.max(wait, w);
    }
    await this.s.put({ det: st, alerts: alerts.slice(0, KEEP_ALERTS) });
    await this.s.delete('recent'); await this.s.delete('hits'); await this.s.delete('fired');
    if (!wait) await this.setStatus({ state: 'ok', error: '', channel: names });
    // One push per poll: the biggest alert wins.
    if (toSend.length) {
      const top = toSend.find(a => a.level === 'live') || toSend[0];
      await this.pushAll({ title: top.title, body: `${top.author}: ${top.text}`.slice(0, 180), level: top.level, url: '/#watch', link: top.link, tag: top.rule });
    }
    return wait;
  }

  async pollChannel(chan, st, alerts, toSend) {
    const cid = chan.id, lastKey = chan.mode === 'chat' && cid === this.env.DISCORD_CHANNEL_ID ? 'last' : 'last:' + cid;

    const last = await this.s.get(lastKey);
    const r = await this.discord(`/channels/${cid}/messages?limit=50` + (last ? '&after=' + last : ''));
    if (r.status === 429) {
      const b = await r.json().catch(() => ({}));
      await this.setStatus({ state: 'slowed', error: 'Discord asked to slow down' });
      return Math.ceil((b.retry_after || 60) * 1000) + 5000;
    }
    if (r.status === 401) { await this.setStatus({ state: 'error', error: 'Discord token rejected — it changes when you log out or change your password' }); return 'stop'; }
    if (!r.ok) { await this.setStatus({ state: 'error', error: `Discord said ${r.status} for #${chan.name}` }); return 0; }

    const msgs = (await r.json()).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    if (!msgs.length) return 0;
    await this.s.put(lastKey, msgs[msgs.length - 1].id);
    if (!last) return 0;            // first look at a channel: start from now, don't alert on old messages

    for (const m of msgs) {
      const text = this.text(m) || (m.attachments && m.attachments.length ? '[photo]' : '');
      const t = Date.parse(m.timestamp) || Date.now();
      let kinds;
      st.last = st.last || {};
      if (chan.mode === 'any') {      // drop-only channel: any new post is a drop
        if (!text || t - (st.last.live || 0) <= DEFINITE_COOLDOWN) kinds = [];
        else { st.last = st.last || {}; st.last.live = t; kinds = ['live']; }
      } else {
        if (!text) continue;
        kinds = detect(st, { t, a: (m.author && m.author.id) || '?', c: text });
      }
      for (const kind of kinds) {
        const L = LEVELS[kind], slim = this.slim(m, chan);
        const al = { id: m.id + ':' + kind, rule: kind, level: L.level, title: L.title, author: slim.author, text: slim.text, at: t, link: slim.link, channel: chan.name };
        alerts.unshift(al); toSend.push(al);
      }
    }
    return 0;
  }

  text(m) {
    const parts = [m.content || ''];
    for (const e of m.embeds || []) parts.push(e.title || '', e.description || '');
    return parts.join(' ').trim();
  }
  slim(m, chan) {
    return {
      id: m.id,
      author: (m.author && (m.author.global_name || m.author.username)) || 'someone',
      text: this.text(m).slice(0, 400) || (m.attachments && m.attachments.length ? '[photo]' : ''),
      at: Date.parse(m.timestamp) || Date.now(),
      link: `https://discord.com/channels/${chan.guild}/${chan.id}/${m.id}`,
    };
  }

  // ---------- Web Push ----------
  async vapid() {
    let v = await this.s.get('vapid');
    if (!v) { // made once, on first use; the private key never leaves this Worker
      const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
      v = { priv: await crypto.subtle.exportKey('jwk', kp.privateKey),
            pub: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))) };
      await this.s.put('vapid', v);
    }
    return v;
  }

  async ntfy(p) {
    const topic = this.env.NTFY_TOPIC;
    if (!topic) return 0;
    try {
      const r = await fetch('https://ntfy.sh/', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topic, title: p.title, message: p.body || '', click: p.link || 'https://gallery.ratlabgolf.com/#watch',
          priority: p.level === 'live' ? 5 : p.level === 'heads' ? 4 : 3, tags: [p.level === 'live' ? 'rotating_light' : 'golf'] }) });
      return r.ok ? 1 : 0;
    } catch (e) { return 0; }
  }

  async pushAll(payload) {
    const viaNtfy = await this.ntfy(payload);
    const subs = (await this.s.get('subs')) || [];
    let pend = null;
    if (subs.some(x => x.owner)) { // owner: keep pinging every 10 s until a tap (max 5 min)
      pend = { id: b64u(crypto.getRandomValues(new Uint8Array(18))), payload, start: Date.now(), next: Date.now() + OWNER_REPEAT_MS, n: 1 };
      await this.s.put('pending', pend);
      await this.s.setAlarm(Math.min((await this.s.getAlarm()) || Infinity, pend.next));
    }
    return (await this.sendTo(subs, payload, pend)) + viaNtfy;
  }

  ownerPayload(payload, pend) {
    return { ...payload, ack: OWNER_ACK_URL, ackId: pend.id, tag: 'owner-' + pend.n, owner: true,
      body: (pend.n > 1 ? `(${pend.n}) ` : '') + (payload.body || '') + ' · Tap to stop' };
  }

  async sendTo(subs, payload, pend, ownerOnly = false) {
    if (!subs.length) return 0;
    const v = await this.vapid();
    const dead = new Set(); let sent = 0;
    await Promise.all(subs.filter(x => !ownerOnly || x.owner).map(async sub => {
      try {
        const body = sub.owner && pend ? this.ownerPayload(payload, pend) : payload;
        const r = await sendPush(sub, JSON.stringify(body), v, payload.level === 'live' || sub.owner ? 'high' : 'normal');
        if (r.status === 404 || r.status === 410) dead.add(sub.endpoint);
        else if (r.ok) sent++;
      } catch (e) {}
    }));
    if (dead.size) await this.s.put('subs', subs.filter(s => !dead.has(s.endpoint)));
    return sent;
  }

  async repeatOwner() {
    const pend = await this.s.get('pending');
    if (!pend) return null;
    const now = Date.now();
    if (now - pend.start > OWNER_REPEAT_MAX_MS) { await this.s.delete('pending'); return null; }
    if (now >= pend.next) {
      pend.n++; pend.next = now + OWNER_REPEAT_MS; await this.s.put('pending', pend);
      await this.sendTo((await this.s.get('subs')) || [], pend.payload, pend, true);
    }
    return pend.next;
  }
}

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

async function sendPush(sub, text, v, urgency) {
  const body = await encryptPayload(text, sub.keys.p256dh, sub.keys.auth);
  return fetch(sub.endpoint, { method: 'POST', body, headers: {
    'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm',
    TTL: '3600', Urgency: urgency, Authorization: `vapid t=${await vapidJwt(sub.endpoint, v)}, k=${v.pub}` } });
}
