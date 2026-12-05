// RatLab Drop Watch — reads one Discord channel and sends drop alerts to the RatLab Vault.
// Runs on Cloudflare Workers. All state lives in one Durable Object ("Watcher").
//
// Secrets (set by the GitHub Action, never in this repo):
//   DISCORD_TOKEN       your Discord login token
//   DISCORD_CHANNEL_ID  the channel to watch
//   VAULT_KEY           the Vault password (the site sends it to read the feed / turn on alerts)
//   OWNER_PASSWORD      your own password: typed into the Vault box, it unlocks the Vault plus owner-only tools
//   NTFY_TOPIC          optional: also send every alert to this ntfy.sh topic

// ---------- Alert rules (edit these) ----------
// need = how many separate messages must match within windowMin minutes.
// cooldownMin = after alerting, stay quiet this long for the same rule.
const RULES = [
  {
    id: 'live', level: 'live', title: '🔴 Drop LIVE',
    match: /\bdrops?\s+(?:is\s+|are\s+|went\s+|just\s+went\s+)?live\b|\blive\s+drop\b/i,
    need: 1, windowMin: 0, cooldownMin: 3,
  },
  {
    id: 'drop', level: 'heads', title: '🟠 Drop chatter',
    match: /\bdrop(?:s|ped|ping)?\b/i,
    need: 2, windowMin: 10, cooldownMin: 15,
  },
];

const ORIGINS = ['https://gallery.ratlabgolf.com', 'https://ratlabgolf.com', 'https://hulibarri.github.io'];
const POLL_MIN_MS = 40000, POLL_JITTER_MS = 20000; // check every 40–60 s
const HIST_MIN_MS = 15000, HIST_JITTER_MS = 10000; // history: one page of 100 messages every 15–25 s
const HIST_BREAK_EVERY = 40, HIST_BREAK_MS = 5 * 60000, HIST_BREAK_JITTER_MS = 5 * 60000; // then a 5–10 min break
const KEEP_ALERTS = 60;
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
    'Access-Control-Allow-Headers': 'Content-Type, X-Vault-Key, X-Owner-Token',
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
    if (p === '/owner/login' && req.method === 'POST') { // owner password -> Vault key + owner token
      const lock = (await this.s.get('ownerLock')) || { n: 0, t: 0 };
      if (lock.n >= 5 && Date.now() - lock.t < 15 * 60000) return json({ error: 'too many tries, wait 15 minutes' }, 429);
      const { password } = await req.json().catch(() => ({}));
      const want = this.env.OWNER_PASSWORD || '';
      if (!want || !password || (await sha(password)) !== (await sha(want))) {
        await this.s.put('ownerLock', { n: (Date.now() - lock.t < 15 * 60000 ? lock.n : 0) + 1, t: Date.now() });
        return json({ error: 'no' }, 401);
      }
      await this.s.delete('ownerLock');
      return json({ ok: true, vaultKey: this.env.VAULT_KEY, token: await this.ownerToken() });
    }
    if (!(await this.authed(req))) return json({ error: 'locked' }, 401);

    if (p === '/feed') {
      const [st, alerts, subs] = await Promise.all([this.s.get('status'), this.s.get('alerts'), this.s.get('subs')]);
      return json({ status: st || { state: 'starting' }, alerts: alerts || [],
        devices: (subs || []).length, ntfy: this.env.NTFY_TOPIC || '', rules: RULES.map(r => ({ id: r.id, title: r.title, need: r.need, windowMin: r.windowMin })) });
    }
    if (p === '/subscribe' && req.method === 'POST') {
      const { sub, name } = await req.json();
      if (!sub || !sub.endpoint || !sub.keys) return json({ error: 'bad subscription' }, 400);
      const subs = ((await this.s.get('subs')) || []).filter(x => x.endpoint !== sub.endpoint);
      subs.push({ endpoint: sub.endpoint, keys: sub.keys, name: String(name || 'Phone').slice(0, 40), added: Date.now() });
      await this.s.put('subs', subs);
      return json({ ok: true, devices: subs.length });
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

  async authed(req) {
    const want = this.env.VAULT_KEY || '', got = req.headers.get('X-Vault-Key') || '';
    if (!want || !got) return false;
    const h = async s => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
    const [a, b] = await Promise.all([h(want), h(got)]);
    let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
    return d === 0;
  }

  async ownerToken() { return sha('ratlab-owner:' + (this.env.OWNER_PASSWORD || '') + ':' + (this.env.VAULT_KEY || '')); }
  async isOwner(req) {
    const got = req.headers.get('X-Owner-Token') || '';
    if (!this.env.OWNER_PASSWORD || !got) return false;
    const want = await this.ownerToken();
    let d = got.length ^ want.length; for (let i = 0; i < want.length; i++) d |= want.charCodeAt(i) ^ got.charCodeAt(i);
    return d === 0;
  }

  async ensureAlarm() {
    const a = await this.s.getAlarm();
    if (!a || a < Date.now() - 120000) await this.s.setAlarm(Date.now() + 2000);
  }

  async alarm() {
    // Live check every 40–60 s; when a history collection is running, one history page every ~5 s in between.
    const now = Date.now();
    let nextPoll = (await this.s.get('nextPoll')) || 0;
    if (now >= nextPoll) {
      let wait = POLL_MIN_MS + Math.floor(Math.random() * POLL_JITTER_MS);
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
    await this.s.setAlarm(Math.max(next, Date.now() + 1000));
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
      headers: { Authorization: this.env.DISCORD_TOKEN, 'User-Agent': UA, Accept: 'application/json' } });
  }

  async poll() {
    const cid = this.env.DISCORD_CHANNEL_ID;
    if (!this.env.DISCORD_TOKEN || !cid) { await this.setStatus({ state: 'error', error: 'Discord token or channel ID not set' }); return; }

    // Channel name + server ID (for "open in Discord" links), fetched once.
    let chan = await this.s.get('chan');
    if (!chan || chan.id !== cid) {
      const r = await this.discord('/channels/' + cid);
      if (r.status === 401) { await this.setStatus({ state: 'error', error: 'Discord token rejected — it changes when you log out or change your password' }); return; }
      if (!r.ok) { await this.setStatus({ state: 'error', error: 'Discord said ' + r.status + ' for the channel' }); return r.status === 429 ? 60000 : 0; }
      const c = await r.json();
      chan = { id: cid, name: c.name || 'channel', guild: c.guild_id || '@me' };
      await this.s.put('chan', chan);
      await this.s.delete('last');
    }

    const last = await this.s.get('last');
    const r = await this.discord(`/channels/${cid}/messages?limit=50` + (last ? '&after=' + last : ''));
    if (r.status === 429) {
      const b = await r.json().catch(() => ({}));
      await this.setStatus({ state: 'slowed', error: 'Discord asked to slow down' });
      return Math.ceil((b.retry_after || 60) * 1000) + 5000;
    }
    if (r.status === 401) { await this.setStatus({ state: 'error', error: 'Discord token rejected — it changes when you log out or change your password' }); return; }
    if (!r.ok) { await this.setStatus({ state: 'error', error: 'Discord said ' + r.status }); return; }

    const msgs = (await r.json()).sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
    if (!last) { // first run: start from now, don't alert on old messages
      if (msgs.length) await this.s.put('last', msgs[msgs.length - 1].id);
      await this.s.delete('recent');
      await this.setStatus({ state: 'ok', error: '', channel: chan.name });
      return;
    }
    if (!msgs.length) { await this.setStatus({ state: 'ok', error: '', channel: chan.name }); return; }

    const hits = (await this.s.get('hits')) || {};       // rule id -> [timestamps]
    const lastFire = (await this.s.get('fired')) || {};   // rule id -> timestamp
    const alerts = (await this.s.get('alerts')) || [];
    const toSend = [];

    for (const m of msgs) {
      const text = this.text(m);
      if (!text) continue;
      const t = Date.parse(m.timestamp) || Date.now();
      const slim = this.slim(m, chan);
      for (const rule of RULES) {
        if (!rule.match.test(text)) continue;
        const list = (hits[rule.id] || []).filter(x => t - x <= rule.windowMin * 60000);
        list.push(t); hits[rule.id] = list;
        const cooling = lastFire[rule.id] && t - lastFire[rule.id] < rule.cooldownMin * 60000;
        if (list.length >= rule.need && !cooling) {
          lastFire[rule.id] = t; hits[rule.id] = [];
          const a = { id: m.id + ':' + rule.id, rule: rule.id, level: rule.level, title: rule.title,
            author: slim.author, text: slim.text, at: t, link: slim.link, count: list.length };
          alerts.unshift(a); toSend.push(a);
        }
        if (rule.id === 'live' && rule.match.test(text)) break; // a "drop live" post doesn't also count as chatter
      }
    }

    await this.s.put({ last: msgs[msgs.length - 1].id, hits, fired: lastFire, alerts: alerts.slice(0, KEEP_ALERTS) });
    await this.s.delete('recent'); // the Vault no longer shows the chat, so none is kept
    await this.setStatus({ state: 'ok', error: '', channel: chan.name });

    // One push per poll: the biggest alert wins.
    if (toSend.length) {
      const top = toSend.find(a => a.level === 'live') || toSend[0];
      await this.pushAll({ title: top.title, body: `${top.author}: ${top.text}`.slice(0, 180), level: top.level, url: '/#watch', link: top.link, tag: top.rule });
    }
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
    if (!subs.length) return viaNtfy;
    const v = await this.vapid();
    const dead = new Set(); let sent = 0;
    await Promise.all(subs.map(async sub => {
      try {
        const r = await sendPush(sub, JSON.stringify(payload), v, payload.level === 'live' ? 'high' : 'normal');
        if (r.status === 404 || r.status === 410) dead.add(sub.endpoint);
        else if (r.ok) sent++;
      } catch (e) {}
    }));
    if (dead.size) await this.s.put('subs', subs.filter(s => !dead.has(s.endpoint)));
    return sent + viaNtfy;
  }
}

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
