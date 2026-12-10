// RatLab Drop Watch v4.3 — reads authorized Discord channels and sends drop alerts to the RatLab Vault.
//
// V4.3 (GPT round 4): deployment configuration is validated in config.js and fails closed (R4-5, R4-7, R4-8); every
// Discord request is bounded INCLUDING its body (R4-1); one absolute poll budget with channel rotation (R4-2); the alarm
// schedules the next poll before any delivery I/O and delivery is time-sliced (R4-3); every owner send registers a
// receipt id (R4-6); callbacks use the configured origin, never a hard-coded production URL (R4-7).
// Runs on Cloudflare Workers. All state lives in one Durable Object ("Watcher").
//
// v4.2 storage rule (GPT round 3, R3-6): every change to shared state is a SHORT transaction — this.tx() — that re-reads
// the current value, changes only the rows it owns, and writes back. No transaction ever spans a network request.
// Sends are claimed per device at the moment they are made, carry an attempt id, and their outcome is applied only if
// that attempt id still owns the row (fencing). Every network request has a deadline (R3-7).
//
// Pipeline (separately scheduled; the alarm runs ingestion, dispatch and owner repeats concurrently, each bounded):
//   ingest()     Discord -> messages from every watched channel, paged, deadline per request, overall poll budget
//   poll()       messages in event-time order -> engine.step() -> ONE transaction (cursors, engine, outbox merge, log, health)
//   dispatch()   outbox -> push providers: plan, then per device: claim tx -> request with deadline -> fenced finalize tx
//   repeatOwner  owner-only nag until ack or the event's own expiry; every request bounded
//   history      off unless HISTORY_ENABLED=1
//
// Secrets (set outside the repo, never committed): DISCORD_TOKEN (bot), DISCORD_CHANNEL_ID, OWNER_PASSWORD,
// SHADOW_READ_TOKEN (shadow deployment only). ntfy was retired on Dec 9, 2026 (Vincent): web push is the only delivery method.

import { step, newState, isDropWindow, CANDIDATES } from './engine.js';
import { classify } from './classify.js';
import * as V4 from './frozen/v4/engine.js';
import * as V3 from './frozen/v3.js';
import { loadConfig, modeAllows } from './config.js';
import { emailAdmin, productsAdmin, processEmailQueue, purgeTestHistory, seedProducts } from './products.js';
import { signalHttp, mergeDiscord, recordDiscordIncoming, wakeMonitor, monitorAdmin, monitorReport, combinedOn, silenceCheck, WARNINGS, SILENT_MS, orch } from './combined.js';
import { mergeReport } from './merge.js';
import { lotteryRows, lotteryStillOpen } from './lottery.js';
// v4.4 notification categories (Vault preferences). Both on unless the account turned one off.
export const PREF_CATS = ['merch', 'lottery'];
export const prefsOf = u => { const a = (u && u.alertPrefs) || {}; return { merch: a.merch !== false, lottery: a.lottery !== false }; };
export const wantsCategory = (u, cat) => !PREF_CATS.includes(cat) || prefsOf(u)[cat];
export { isDropWindow, loadConfig };
export const VERSION = '4.4.2';
export const LEVELS = {
  heads: { level: 'heads', title: '🟠 Drop incoming', note: 'Store is slowing down (not confirmed)' },
  incoming: { level: 'heads', title: '🟠 Drop starting?', note: 'Store lagging and people calling it (not confirmed)' },
  live: { level: 'live', title: '🔴 Drop LIVE', note: 'Drop is live' },
};
const FRESH_MS = 3 * 60000;
const MAX_PAGES = 5;
const TTL_MS = { live: 180000, heads: 120000, incoming: 120000 };   // validity measured from the triggering message's time
const RETRY_MS = [3000, 10000, 30000];
const SEND_DEADLINE_MS = 8000, SEND_CONCURRENCY = 6, LEASE_MARGIN_MS = 4000;
const DISCORD_DEADLINE_MS = 10000, POLL_BUDGET_MS = 25000, DISCORD_MAX_BYTES = 2 * 1024 * 1024;
// Delivery is time-sliced so one alarm can never hold polling hostage (R4-3): a slice stops STARTING sends after
// DELIVERY_SLICE_MS or after SLICE_SENDS requests (Workers Free allows 50 subrequests per invocation; Discord needs some).
const SYN_CHAN = '1000000000000000001', SYN_GAP_MS = 30000;   // each synthetic release starts from a fresh engine state (see syntheticPost)
// Automated staging test plan: [offset ms from start, step, what it proves]
const PLAN_STEPS = [
  [0, 'release', 'R1: detected release reaches the locked phone; reminders follow'],
  [35000, 'ack', 'simulated tap on R1: reminders must stop'],
  [60000, 'dupFirst', 'duplicate check, first copy: shown'],
  [64000, 'dupSecond', 'duplicate check, second copy under the same event id: the phone must block it'],
  [80000, 'replay', 'the same Discord messages read twice: the server must not alert again'],
  [100000, 'killOn', 'kill switch on'],
  [105000, 'release', 'R2 while the kill switch is on: detected, never sent'],
  [300000, 'killOff', 'kill switch off after R2 expired: R2 must stay unsent'],
  [320000, 'expiredProbe', 'an already-expired alert: the phone must block it'],
  [350000, 'release', 'R3: final release reaches the phone'],
  [515000, 'ackFallback', 'R3 is for YOUR real tap; if it is still repeating now, the plan taps it (recorded as not tapped)'],
  [520000, 'pruneStale', 'remove an owner registration that Apple accepted 3+ times in this run but that never reported back, if another device did'],
  [525000, 'end', 'done'],
];
const QUARANTINE = 'quarantine:', QUARANTINED_ON_RESTORE = new Set(['outbox', 'pending', 'cursors']);
const DELIVERY_SLICE_MS = 5000, SLICE_SENDS = 30, RECEIPT_TOLERANCE_MS = 10 * 60000;
const KEEP_DECISIONS = 300, KEEP_JOURNAL = 100, KEEP_ALERTS = 60, KEEP_ACKS = 50, KEEP_RECEIPTS = 300, KEEP_SENDS = 400;
const SHADOW_CHUNK = 200;
const STALE_POLL_MS = 3 * 60000, DEAD_POLL_MS = 5 * 60000;
const HIST_MIN_MS = 15000, HIST_JITTER_MS = 10000;
const HIST_BREAK_EVERY = 40, HIST_BREAK_MS = 5 * 60000, HIST_BREAK_JITTER_MS = 5 * 60000;
const OWNER_REPEAT_MS = 10000;
// Device pseudonym for logs and reports: a short non-reversible hash of the push endpoint (never the endpoint itself).
export function devId(endpoint) { let h = 0x811c9dc5; for (const c of String(endpoint || '')) { h ^= c.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; } return 'dev-' + h.toString(16).padStart(8, '0'); }
const OWNER_NAME = 'ratlab', OWNER_DISPLAY = 'RatLab';
const SESSION_MS = 30 * 86400000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SHADOW_EGRESS = /^https:\/\/discord\.com\/api\//;
// Terminal per-device states. 'removed' = the device disappeared while it had a record; 'refused' = not allowed/invalid.
const FINAL = new Set(['accepted', 'gone', 'failed', 'expired', 'refused', 'removed', 'superseded', 'uncertain-final']);
const REPEATABLE = new Set(['live', 'heads', 'incoming']);
// Validated configuration, cached by the values it reads (tests may change env between calls).
const CFG_KEYS = ['SHADOW', 'DEPLOY_ENV', 'DELIVERY_MODE', 'DELIVERY_AUDIENCE', 'MEMBER_DELIVERY_APPROVED', 'PUBLIC_API_ORIGIN', 'SITE_ORIGINS', 'ENGINE_CANDIDATE', 'AUTHORIZED_SOURCES', 'DISPATCH_ENABLED', 'MEMBER_DEVICE_CAP', 'ALLOW_RESTORE', 'DISCORD_SOURCE', 'COMBINED_ALERTS'];
const cfgCache = new Map();
const cfgOf = env => {
  const k = JSON.stringify(CFG_KEYS.map(n => env[n] === undefined ? null : [typeof env[n], env[n]])) + '\u0002' + (globalThis.DROPWATCH_TEST_ENV ? JSON.stringify(globalThis.DROPWATCH_TEST_ENV) : '');
  let c = cfgCache.get(k); if (!c) { if (cfgCache.size > 50) cfgCache.clear(); c = loadConfig(env); cfgCache.set(k, c); } return c;
};

// Shared polling schedule (production AND shadow): fast while release evidence is recent, whatever the engine.
export function pollSchedule(now, heat, r = Math.random()) {
  const hot = heat && now - heat < 10 * 60000;
  if (isDropWindow(now) && hot) return 8000 + Math.floor(r * 4000);
  if (isDropWindow(now)) return 20000 + Math.floor(r * 10000);
  return 40000 + Math.floor(r * 20000);
}

// ---------- Entry ----------
export default {
  async fetch(req, env) {
    const cors = corsHeaders(req, cfgOf(env).siteOrigins);
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const res = await stub(env).fetch(req);
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  },
  async scheduled(_ev, env) { await stub(env).fetch('https://do/kick'); },
};
const stub = env => env.WATCHER.get(env.WATCHER.idFromName(env.SHADOW === '1' ? 'shadow' : 'main'));
function corsHeaders(req, origins) {
  const o = req.headers.get('Origin') || '';
  return { 'Access-Control-Allow-Origin': origins.includes(o) ? o : (origins[0] || 'null'), 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization', 'Vary': 'Origin' };
}
const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
const rid = () => b64u(crypto.getRandomValues(new Uint8Array(12)));
// A promise that rejects after ms, and the timer to clear
function deadline(ms, ctl) { let timer; const p = new Promise((_, rej) => { timer = setTimeout(() => { if (ctl) ctl.abort(); rej(new Error('deadline')); }, ms); }); return { p, clear: () => clearTimeout(timer) }; }

// ---------- Durable Object ----------
export class Watcher {
  constructor(state, env) {
    this.state = state; this.s = state.storage;
    // Staging synthetic source: a fixed fake channel id, so no real channel id or token is needed (or used).
    this.env = env && env.DISCORD_SOURCE === 'synthetic' ? { ...env, DISCORD_CHANNEL_ID: SYN_CHAN } : env;
  }
  synthetic() { return this.cfg().source === 'synthetic' && this.cfg().ok; }

  // Storage namespace: "v41:" is kept (v4.1 was never deployed; the schema record says 42). Shadow uses "shadow:".
  shadow() { return this.env.SHADOW === '1'; }
  k(n) { return (this.shadow() ? 'shadow:' : 'v41:') + n; }
  cfg() { return cfgOf(this.env); }
  candidate() { return CANDIDATES[this.cfg().candidate] || CANDIDATES.A; }
  // Lower-only alarm (R4-3): never move an already-scheduled earlier wake-up later.
  async wake(t) {
    const cur = await this.s.getAlarm(), now = Date.now();
    if (cur == null || cur <= now || t < cur) { const at = Math.max(t, now + 50); await this.s.setAlarm(at); this._alarmFor = at; }
  }

  // Short transaction. In a Durable Object this is storage.transaction() (atomic, isolated); everywhere it is also
  // serialized in memory so concurrent callers in this isolate never interleave. The callback must not do network I/O.
  tx(fn) {
    const run = () => (this.s.transaction ? this.s.transaction(t => fn(t)) : fn(this.s));
    const p = (this._txq || Promise.resolve()).then(run, run);
    this._txq = p.catch(() => {});
    return p;
  }
  lock(name, fn) {                 // in-memory serialization of whole jobs (poll, dispatch); does not hold a transaction
    const k = '_q_' + name, p = (this[k] || Promise.resolve()).then(fn, fn);
    this[k] = p.catch(() => {});
    return p;
  }

  async fetch(req) {
    const url = new URL(req.url), p = url.pathname;
    await this.ensureAlarm();
    if (p === '/kick') { await this.stallCheck(); if (combinedOn(this.env)) { await this.tx(t => purgeTestHistory(this, t)).catch(() => null); await processEmailQueue(this).catch(() => null); } return json({ ok: true }); }
    if (this.shadow()) return this.shadowHttp(req, p, url);
    if (p === '/vapid') return json({ key: (await this.vapid()).pub });
    if (p === '/ack' && req.method === 'POST') {
      const { id } = await req.json().catch(() => ({}));
      const ok = await this.tx(async t => {
        const pend = await t.get(this.k('pending'));
        if (!pend || !id || id !== pend.id) {           // every tap is logged, also a late or stale one (diagnosis of "I tapped it")
          const why = !id ? 'no id' : !pend ? 'nothing repeating any more (already stopped or expired)' : 'tap was for an older alert';
          await t.put(this.k('tapLog'), [{ at: Date.now(), ok: false, why }, ...((await t.get(this.k('tapLog'))) || [])].slice(0, 30));
          return false;
        }
        await t.put(this.k('tapLog'), [{ at: Date.now(), ok: true, event: pend.event, reminders: pend.n }, ...((await t.get(this.k('tapLog'))) || [])].slice(0, 30));
        const acks = ((await t.get(this.k('acks'))) || []).filter(x => x !== pend.event);
        acks.unshift(pend.event);                                   // never re-arm repeats for an acknowledged event
        await t.put(this.k('acks'), acks.slice(0, KEEP_ACKS)); await t.delete(this.k('pending'));
        await t.put(this.k('ackLog'), [{ event: pend.event, at: Date.now(), by: 'tap', reminders: pend.n }, ...((await t.get(this.k('ackLog'))) || [])].slice(0, KEEP_ACKS));
        return true;
      });
      return json({ ok });
    }
    if (p === '/signal' || p === '/signal/heartbeat') return signalHttp(this, req, p);     // combined detection: signed, no session
    if (p === '/receipt' && req.method === 'POST') {             // owner pilot: the phone reports that it DISPLAYED an alert
      const b = await req.json().catch(() => ({}));
      if (!b || typeof b.rid !== 'string' || !/^[A-Za-z0-9_-]{8,40}$/.test(b.rid) || typeof b.eid !== 'string') return json({ ok: false }, 400);
      const ok = await this.tx(async t => {
        const known = ((await t.get(this.k('rids'))) || []).find(x => x.rid === b.rid && x.eid === b.eid);
        if (!known) return false;
        const rc = (await t.get(this.k('receipts'))) || [];
        // V4.3 (R4-6): the device's display time is corrected by the clock offset it applied, and checked against server
        // arrival. A receipt means the phone DISPLAYED the alert; it is not evidence that a person saw it.
        const receivedAt = Date.now(), dev = Number(b.shownAt) || null, off = Number.isFinite(Number(b.off)) ? Number(b.off) : 0;
        const corrected = dev ? dev + off : null;
        const suspect = !corrected || corrected < known.sentAt - RECEIPT_TOLERANCE_MS || corrected > receivedAt + 5000;
        const outcome = ['shown', 'duplicate', 'expired', 'superseded'].includes(b.outcome) ? b.outcome : 'shown', repN = Number(b.rep) || 1;
        const openN = Number.isInteger(b.open) && b.open >= 0 && b.open < 1000 ? b.open : null;
        // One receipt per send and reminder number. "shown" = the phone's service worker displayed it (listed: it was then
        // found in Notification Center); "duplicate"/"expired" = the service worker received it and deliberately blocked it.
        if (!rc.some(x => x.rid === b.rid && (x.rep || 1) === repN && (x.outcome || 'shown') === outcome)) rc.unshift({ eid: b.eid, rid: b.rid, kind: known.kind || null, test: !!known.test, probe: known.probe || null, sentAt: known.sentAt, shownAt: dev,
          offsetMs: off, shownAtServer: suspect ? null : corrected, clockSuspect: suspect, receivedAt, rep: repN, outcome, listed: typeof b.listed === 'boolean' ? b.listed : null, open: openN, dev: known.dev || null, sentRep: known.rep || null, sw: typeof b.sw === 'string' ? b.sw.slice(0, 20) : null });
        await t.put(this.k('receipts'), rc.slice(0, KEEP_RECEIPTS));
        return true;
      });
      return json({ ok });
    }
    if (p.startsWith('/auth/')) return this.auth(req, p);
    const sess = await this.session(req);
    if (!sess) return json({ error: 'locked' }, 401);

    if (p.startsWith('/admin/')) {
      if (!(await this.isOwner(req))) return json({ error: 'owner only' }, 403);
      if (p === '/admin/notify' && req.method === 'POST') {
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
      // Redacted diagnostic export: NOT a backup (no password hashes, no VAPID private key). See /admin/backup.
      if (p === '/admin/snapshot' || p === '/admin/diagnostic') return json(await this.snapshot(this.s));
      if (p === '/admin/backup') return this.backup();
      if (p === '/admin/restore' && req.method === 'POST') return this.restore(req);
      if (p === '/admin/quarantine') return this.quarantine(req);
      if (p === '/admin/synthetic') return this.syntheticRun(req);
      if (p === '/admin/results') return json(await this.results());
      if (p === '/admin/testplan') return this.testPlan(req);
      if (p === '/admin/monitor') return monitorAdmin(this, req);
      if (p === '/admin/email') return emailAdmin(this, req);
      if (p === '/admin/products') return productsAdmin(this);
      // Silent one-time seeding of the product history from the store monitor's accepted baseline (Dec 9). Owner only.
      // Body: { dryRun (default true), annotate?: [{id, note}], baseline? }. Without baseline, it is read from the
      // orchestrator's signed read-only GET /baseline. Never sends anything.
      if (p === '/admin/seed-products' && req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        let baseline = b.baseline, source = 'request';
        if (!baseline) { const o = await orch(this, '/baseline'); if (!o.ok || !o.data || typeof o.data.baseline !== 'object') return json({ ok: false, error: 'baseline unavailable: ' + (o.why || ('status ' + o.status)) }, 502);
          baseline = o.data.baseline; source = 'orchestrator ' + (o.data.updatedAt ? new Date(o.data.updatedAt).toISOString() : ''); }
        const out = await this.tx(t => seedProducts(this, t, { baseline, source, dryRun: b.dryRun !== false, annotate: b.annotate }));
        return json(out);
      }
      if (p === '/admin/devices') {                                  // owner devices by pseudonym; remove a stale one (GPT phase 2 item 3)
        if (req.method !== 'POST') return json({ devices: (await this.results()).devices });
        const b = await req.json().catch(() => ({})), keep = typeof b.keepOnly === 'string' ? b.keepOnly : null, drop = typeof b.remove === 'string' ? b.remove : null;
        if (!keep && !drop) return json({ error: 'POST {"keepOnly":"dev-…"} or {"remove":"dev-…"}' }, 400);
        const r = await this.tx(async t => {
          const subs = (await t.get('subs')) || [], owners = subs.filter(x => x.owner);
          if (keep && !owners.some(x => devId(x.endpoint) === keep)) return { error: 'This device is not registered for owner alerts. Turn alerts on here first.', st: 409 };
          const gone = owners.filter(x => keep ? devId(x.endpoint) !== keep : devId(x.endpoint) === drop);
          await t.put('subs', subs.filter(x => !gone.includes(x)));
          return { ok: true, removed: gone.map(x => devId(x.endpoint)), remaining: owners.length - gone.length };
        });
        return json(r, r.st || 200);
      }
      if (p === '/admin/config') return json(this.configReport());
      if (p === '/admin/discord-check') return json(await this.authCheck(true));
      // GPT rev 3 review: before member delivery is switched on, clear every pending synthetic item (owner tests, TEST
      // warnings, member self-tests, a scheduled test). Genuine alerts are untouched. Owner only; idempotent.
      if (p === '/admin/clear-tests' && req.method === 'POST') {
        const n = await this.tx(async t => { const ob = (await t.get(this.k('outbox'))) || [];
          const keep = ob.filter(i => !(i.kind === 'test' || i.selfTest || i.killExempt === 'owner-test' || /^warn:test:/.test(i.id || '')));
          await t.put(this.k('outbox'), keep); await t.delete(this.k('schedTest')); return ob.length - keep.length; });
        return json({ ok: true, cleared: n, pendingTests: 0 });
      }
      if (p === '/admin/kill' && req.method === 'POST') {
        const b = await req.json().catch(() => ({}));
        await this.tx(t => t.put(this.k('kill'), { on: !!b.on, at: Date.now(), by: 'owner' }));
        return json({ ok: true, kill: await this.killState() });
      }
      if (p === '/admin/users') {
        const [users, subs] = await Promise.all([this.s.get('users'), this.s.get('subs')]), all = subs || [], live = this.modeNow(all, users || {});
        // Owner dashboard (Dec 2026 onboarding): each account's registered devices and its own onboarding answer. Device
        // names and dates only, never endpoints or keys.
        return json({ deliveryInForce: live, users: Object.entries(users || {}).map(([key, u]) => { const mine = all.filter(x => x.user === key);
          return { name: u.name, email: u.email || '', status: u.status, vault: hasVault(u), created: u.created, approved: u.approved || null, last: u.last || null,
            devices: mine.map(x => ({ name: x.name, added: x.added || null, valid: validEndpoint(x.endpoint), receives: this.allowed(x, users || {}, 'members', undefined, live) })),
            onboarding: u.onboard || null, reports: (u.deviceReports || []).map(r => ({ ...r, id: r.id.slice(0, 4) + '…' })) }; }) });
      }
      const ab = await req.json().catch(() => ({})), key = String(ab.name || '').toLowerCase(), vault = ab.vault;
      if (p === '/admin/approve' && req.method === 'POST') return json(await this.tx(async t => { const users = (await t.get('users')) || {}, u = users[key]; if (!u) return { error: 'no such account' }; u.status = 'approved'; u.approved = Date.now(); u.vault = !!vault; await t.put('users', users); return { ok: true }; }));
      if (p === '/admin/vault' && req.method === 'POST') {
        const r = await this.tx(async t => {
          const users = (await t.get('users')) || {}, u = users[key]; if (!u) return { error: 'no such account' };
          u.vault = !!vault; await t.put('users', users);
          if (!u.vault) await t.put('subs', ((await t.get('subs')) || []).filter(x => x.user !== key));   // same transaction
          return { ok: true, vault: u.vault };
        });
        return json(r, r.error ? 404 : 200);
      }
      if (p === '/admin/remove' && req.method === 'POST') {
        const r = await this.tx(async t => {
          const users = (await t.get('users')) || {}; if (!users[key]) return { error: 'no such account' };
          delete users[key]; await t.put('users', users); await t.put('subs', ((await t.get('subs')) || []).filter(x => x.user !== key)); return { ok: true };
        });
        if (r.ok) await this.endSessions(key);
        return json(r, r.error ? 404 : 200);
      }
      return json({ error: 'not found' }, 404);
    }
    if (!sess.vault) return json({ error: 'no vault access' }, 403);

    if (p === '/feed') {
      const [st, alerts, subs, schema] = await Promise.all([this.s.get(this.k('status')), this.s.get(this.k('alerts')), this.s.get('subs'), this.s.get(this.k('schema'))]);
      const mine = (subs || []).filter(x => x.user === sess.u || (sess.owner && x.owner));
      return json({ status: st || { state: 'starting' }, version: VERSION, serverNow: Date.now(),
        alerts: (alerts || []).map(a => ({ id: a.id, rule: a.rule, level: a.level, title: a.title, reason: a.reason || '', channel: a.channel || '', at: a.at, link: a.link })),
        devices: mine.length, endpoints: mine.map(x => x.endpoint.slice(-24)),
        onboarding: await (async () => { const u = ((await this.s.get('users')) || {})[sess.u]; return u && u.onboard ? { state: u.onboard.state || null, confirmedAt: u.onboard.confirmedAt || null } : null; })(),
        // v4.4: this account's notification preferences (both on unless turned off) and the release history (merchandise
        // releases and Wednesday lottery drawings, each with its category). History never depends on preferences.
        prefs: prefsOf(((await this.s.get('users')) || {})[sess.u]),
        releases: await this.releaseHistory(),
        migration: { schema: schema ? schema.v : null, reenable: mine.length === 0 },
        // Onboarding (Dec 2026): whether genuine alerts can reach this account right now, so the app never says "you're
        // set" while member delivery is off or held, or the kill switch is on.
        delivery: await (async () => { const users = (await this.s.get('users')) || {}, mode = this.modeNow(subs || [], users), kill = await this.killState();
          return { mode, live: !kill.on && (sess.owner ? mode !== 'off' : mode === 'members'), stopped: !!kill.on }; })(),
        rules: Object.values(LEVELS).map(l => l.title) });
    }
    // v4.4: account-level notification preferences. Changes only this account's categories; never subscribes or
    // unsubscribes a device, never stops monitoring, never touches history.
    if (p === '/prefs' && req.method === 'POST') {
      const b = await req.json().catch(() => ({}));
      const ch = {}; for (const c of PREF_CATS) { if (b[c] !== undefined) { if (typeof b[c] !== 'boolean') return json({ error: c + ' must be true or false' }, 400); ch[c] = b[c]; } }
      if (!Object.keys(ch).length) return json({ error: 'send merch and/or lottery as true or false' }, 400);
      return json(await this.tx(async t => { const users = (await t.get('users')) || {}, u = users[sess.u]; if (!u) return { ok: false };
        u.alertPrefs = { ...prefsOf(u), ...ch, at: Date.now() }; await t.put('users', users); return { ok: true, prefs: prefsOf(u) }; }));
    }
    if (p === '/subscribe' && req.method === 'POST') {
      const { sub, name } = await req.json().catch(() => ({}));
      if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) return json({ error: 'bad subscription' }, 400);
      if (!validEndpoint(sub.endpoint)) return json({ error: 'unsupported push service' }, 400);
      const id = (await sha(sub.endpoint)).slice(0, 16), owner = !!sess.owner;
      const r = await this.tx(async t => {
        const all = (await t.get('subs')) || [];
        const prev = all.find(x => x.endpoint === sub.endpoint);
        // Capacity admission (V4.3.1): a NEW member device is refused once the cap is reached. Existing devices keep working.
        if (!owner && !(prev && prev.user === sess.u)) {
          const users = (await t.get('users')) || {}, cap = this.cfg().memberCap;
          if (this.memberDevices(all.filter(x => x.endpoint !== sub.endpoint), users) >= cap) return { error: `Vault alerts are full right now (${cap} devices). Ask the Head Rat.`, st: 409 };
        }
        const subs = all.filter(x => x.endpoint !== sub.endpoint);
        subs.push({ id, endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, name: String(name || 'Phone').slice(0, 40), added: Date.now(), owner, user: sess.u, v: 42 });
        await t.put('subs', subs);
        return { ok: true, devices: subs.filter(x => x.user === sess.u).length, owner, rebound: prev ? (prev.user || 'legacy') !== sess.u : false };
      });
      if (r.error) return json({ error: r.error }, r.st);
      return json(r);
    }
    if (p === '/unsubscribe' && req.method === 'POST') {
      const { endpoint } = await req.json().catch(() => ({}));
      return json(await this.tx(async t => {
        const subs = ((await t.get('subs')) || []).filter(x => !(x.endpoint === endpoint && (x.user === sess.u || !x.user || sess.owner)));
        await t.put('subs', subs); return { ok: true, devices: subs.filter(x => x.user === sess.u).length };
      }));
    }
    // Onboarding answer for this account (done | skipped), shown to the owner. Never changes Vault or subscriptions.
    if (p === '/onboarding' && req.method === 'POST') {
      const { state } = await req.json().catch(() => ({}));
      if (!['done', 'skipped', 'opted-out', 'confirmed'].includes(state)) return json({ error: 'state: done | skipped | opted-out | confirmed' }, 400);
      return json(await this.tx(async t => { const users = (await t.get('users')) || {}; if (!users[sess.u]) return { ok: false };
        const prev = users[sess.u].onboard || {};
        // "confirmed" = the member said the test alert arrived on the device: kept separately from server registration.
        users[sess.u].onboard = state === 'confirmed' ? { ...prev, confirmedAt: Date.now() } : { ...prev, state, at: Date.now() };
        await t.put('users', users); return { ok: true }; }));
    }
    // Device self-report (onboarding): what THIS browser can see about itself. A random per-install id, never the push
    // endpoint. The owner view shows "unknown" for devices that never reported; nothing is inferred.
    if (p === '/device-report' && req.method === 'POST') {
      const b = await req.json().catch(() => ({}));
      const id = String(b.id || ''); if (!/^[a-z0-9]{8,24}$/.test(id)) return json({ error: 'id' }, 400);
      const rep = { id, at: Date.now(), platform: ['ios', 'android', 'desktop'].includes(b.platform) ? b.platform : 'other', installed: b.installed === true,
        permission: ['granted', 'denied', 'default', 'unsupported'].includes(b.permission) ? b.permission : 'unknown', subscribed: b.subscribed === true, registered: b.registered === true,
        inApp: b.inApp === true, os: String(b.os || '').slice(0, 12) };
      return json(await this.tx(async t => { const users = (await t.get('users')) || {}; if (!users[sess.u]) return { ok: false };
        const list = (users[sess.u].deviceReports || []).filter(x => x.id !== id); users[sess.u].deviceReports = [rep, ...list].slice(0, 5);
        await t.put('users', users); return { ok: true }; }));
    }
    // Self-test: a member sends ONE test alert to THIS device only (never other members, never ntfy), 3 an hour. It obeys
    // the same delivery ceiling and kill switch as real alerts, so a success means real alerts can reach this phone.
    if (p === '/device-test' && req.method === 'POST') {
      const { endpoint } = await req.json().catch(() => ({}));
      const subs = (await this.s.get('subs')) || [], users = (await this.s.get('users')) || {};
      const sub = subs.find(x => x.endpoint === endpoint && (x.user === sess.u || (sess.owner && x.owner)));
      if (!sub) return json({ ok: false, why: 'not-registered' }, 404);
      if ((await this.killState()).on) return json({ ok: false, why: 'stopped' }, 409);
      if (!this.allowed(sub, users, sub.owner ? 'owner' : 'members', undefined, this.modeNow(subs, users))) return json({ ok: false, why: 'not-live' }, 409);
      const now = Date.now(), lim = await this.tx(async t => { const m = (await t.get(this.k('selfTests'))) || {}, mine = (m[sess.u] || []).filter(x => now - x < 3600000);
        if (mine.length >= 3) return false; m[sess.u] = [now, ...mine]; await t.put(this.k('selfTests'), m); return true; });
      if (!lim) return json({ ok: false, why: 'rate-limited' }, 429);
      const id = 'self:' + now + ':' + this.subKey(sub).slice(-8);
      await this.enqueue({ id, kind: 'test', level: 'test', title: '🧪 Your RatLab test alert', body: 'This phone is set up for Vault drop alerts.', url: '/#watch',
        audience: sub.owner ? 'owner' : 'members', only: this.subKey(sub), selfTest: true, expires: now + 60000 });
      await this.dispatch();
      return json({ ok: true, accepted: (await this.acceptedCount(id)) > 0 });
    }
    if (p === '/owner/check') return json({ owner: await this.isOwner(req) });
    if (p === '/test' && req.method === 'POST') {
      if (!(await this.isOwner(req))) return json({ error: 'owner only' }, 403);
      const b = await req.json().catch(() => ({}));
      const kill = await this.killState();
      // While the kill switch is on, only an explicitly scoped owner test may go out, and only to owner devices.
      if (kill.on && b.scope !== 'owner-test') return json({ ok: false, error: 'Kill switch is on. Send a scoped owner test to bypass it for your own devices only.' }, 409);
      // With delivery mode off, a test is always scoped to the owner's devices.
      const scoped = kill.on || this.cfg().mode === 'off';
      // V4.3.2 (GPT round 7): a DELAYED owner test (10 s to 10 min), so the phone can be locked, put away or offline
      // when it fires. The server sends it on its own clock; no second device is needed.
      if (b.delayS != null) {
        const d = Number(b.delayS);
        if (!Number.isInteger(d) || d < 10 || d > 600) return json({ error: 'delayS must be a whole number of seconds from 10 to 600' }, 400);
        const at = Date.now() + d * 1000;
        await this.s.put(this.k('schedTest'), { at, scoped, by: 'owner', created: Date.now() });
        await this.wake(at);
        return json({ ok: true, scheduledAt: at, scoped });
      }
      const id = 'test:' + Date.now();
      await this.enqueue({ id, kind: 'test', level: 'test', title: '🧪 Test alert', body: 'RatLab Vault alerts are working.', url: '/#watch', audience: 'owner', expires: Date.now() + 60000,
        killExempt: scoped ? 'owner-test' : undefined });
      await this.dispatch();
      return json({ ok: true, sent: await this.acceptedCount(id), scoped });
    }
    if (p === '/check' && req.method === 'POST') { await this.poll(); await this.wake(Date.now() + 500); return json({ ok: true }); }

    if (p.startsWith('/history/')) {
      if (!(await this.isOwner(req))) return json({ error: 'owner only' }, 403);
      if (!this.historyEnabled()) return json({ error: 'History collection is turned off until the server allows it (HISTORY_ENABLED).' }, 403);
      const h = (await this.s.get('hist')) || {};
      if (p === '/history/status') return json({ running: !!h.running, count: h.count || 0, oldest: h.oldest || null, done: h.done || null, error: h.error || '' });
      if (p === '/history/start' && req.method === 'POST') {
        const nh = { ...h, running: true, error: '', until: h.until || Date.now() - 365 * 86400000 };
        if (h.done) nh.done = null;
        await this.s.put('hist', nh); await this.wake(Date.now() + 1000);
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
      const r = await this.tx(async t => {
        const users = (await t.get('users')) || {};
        if (Object.entries(users).some(([k, u]) => k !== s.u && u.email === email)) return { error: 'That email is already used.' };
        users[s.u].email = email; await t.put('users', users); return { ok: true, email };
      });
      return json(r, r.error ? 409 : 200);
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
      const salt = b64u(crypto.getRandomValues(new Uint8Array(16))), hash = await pwHash(pw, salt);
      const r = await this.tx(async t => {
        const users = (await t.get('users')) || {};
        if (users[key] || key === OWNER_NAME) return { error: 'That username is taken.', st: 409 };
        if (Object.values(users).some(u => u.email === email)) return { error: 'That email already has an account.', st: 409 };
        if (Object.values(users).filter(u => u.status === 'pending').length >= 25) return { error: 'Too many sign-ups waiting. Try again later.', st: 429 };
        users[key] = { name, email, salt, hash, status: 'pending', vault: false, created: Date.now() };
        await t.put('users', users); return { ok: true };
      });
      if (r.error) return json({ error: r.error }, r.st);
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
        const u0 = ((await this.s.get('users')) || {})[key];
        if (!u0 || !(await same(await pwHash(pw, u0.salt), u0.hash))) return fail();
        if (u0.status !== 'approved') return json({ error: 'Your account is waiting for approval.' }, 403);
        display = u0.name;
        await this.tx(async t => { const users = (await t.get('users')) || {}; if (users[key]) { users[key].last = Date.now(); await t.put('users', users); } });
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
  async revokeDevices(key) { await this.tx(async t => t.put('subs', ((await t.get('subs')) || []).filter(x => x.user !== key))); }
  async isOwner(req) { const s = await this.session(req); return !!(s && s.owner); }

  // ---------- Scheduling and liveness ----------
  async ensureAlarm() {
    const a = await this.s.getAlarm();
    if (!a || a < Date.now() - 120000) await this.s.setAlarm(Date.now() + 2000);
  }
  // Every alarm write goes through wake(); the in-memory copy lets the next alarm measure how late it fired.
  touch(patch) { return this.tx(async t => { const l = (await t.get(this.k('live'))) || {}; await t.put(this.k('live'), { ...l, ...patch }); }); }
  async stallCheck() {
    const now = Date.now();
    const stalled = await this.tx(async t => {
      const l = (await t.get(this.k('live'))) || {};
      if (!(l.alarmAt && now - l.alarmAt > STALE_POLL_MS)) return false;
      await t.put(this.k('live'), { ...l, stalls: (l.stalls || 0) + 1, lastStall: now, lastStallGapS: Math.round((now - l.alarmAt) / 1000) });
      return true;
    });
    if (stalled) await this.wake(now + 500);
  }
  pollBudget() { return Number(this.env.POLL_BUDGET_MS) || POLL_BUDGET_MS; }

  // V4.3 alarm (R4-3). Order of work:
  //   1. Before ANY poll or delivery I/O, the next poll's wake-up is stored with the platform (lower-only, never overwritten
  //      by a later time). If this invocation dies or runs long, polling still resumes on time.
  //   2. Ingestion, one delivery SLICE and owner repeats run concurrently. A delivery slice stops starting sends after
  //      DELIVERY_SLICE_MS / SLICE_SENDS and asks for a quick follow-up wake-up instead, so the whole alarm is bounded by
  //      max(poll budget, slice + one send deadline) whatever the number of subscribers.
  //   3. The final wake-up is the earliest of everything that is due, and can only lower the one set in step 1.
  // Measured for the health report: how late each alarm fired, gaps between poll starts, queue age and expiry losses.
  async alarm() {
    const now = Date.now();
    const noDiscord = this.cfg().source === 'none';                                            // store-monitor-only deployment
    const nextPoll = noDiscord ? now + 60000 : (await this.s.get(this.k('nextPoll'))) || 0, due = !noDiscord && now >= nextPoll;
    const late = this._alarmFor ? Math.max(0, now - this._alarmFor) : null;
    await this.wake(due ? now + this.pollBudget() + 1000 : nextPoll);                        // step 1: before any other I/O
    await this.tx(async t => {
      const l = (await t.get(this.k('live'))) || {};
      const m = { ...l, alarmAt: now, alarms: (l.alarms || 0) + 1 };
      if (late != null) { m.alarmLateMs = late; m.alarmLateMaxMs = Math.max(l.alarmLateMaxMs || 0, late); }
      if (due) { if (l.pollStartAt) m.pollGaps = [...(l.pollGaps || []), now - l.pollStartAt].slice(-100); m.pollStartAt = now; }
      await t.put(this.k('live'), m);
    });
    const pollTask = due ? (async () => {
      let wait = await this.pollWait(), queued = false;
      try { const r = await this.pollJob(); if (r && r.wait) wait = Math.max(wait, r.wait); queued = !!(r && r.queued); }
      catch (e) { await this.setStatus({ state: 'error', error: 'poll failed: ' + String(e && e.message || e).slice(0, 200) }); await this.touch({ pollErrAt: Date.now(), pollErr: String(e && e.message || e).slice(0, 120) }); }
      const np = Date.now() + wait; await this.s.put(this.k('nextPoll'), np);
      await this.wake(np);                                                                    // the poll's successor, as soon as it is known
      return queued ? Math.min(np, Date.now() + 100) : np;
    })() : Promise.resolve(nextPoll);
    const tasks = [pollTask];
    if (!this.shadow()) {
      tasks.push(this.scheduledTest().catch(() => null));
      tasks.push(this.scheduledSynthetic().catch(() => null));
      tasks.push(this.runPlan().catch(async e => { await this.planNote('error', String(e && e.message || e).slice(0, 120)); return null; }));
      tasks.push(this.dispatch().catch(async e => { await this.touch({ dispatchErrAt: Date.now(), dispatchErr: String(e && e.message || e).slice(0, 120) }); return Date.now() + 3000; }));
      tasks.push(this.repeatOwner().catch(() => null));
      tasks.push(silenceCheck(this).catch(() => null));
      if (this.historyEnabled()) tasks.push((async () => {
        const h = await this.s.get('hist'); if (!h || !h.running) return null;
        let hw = HIST_MIN_MS + Math.floor(Math.random() * HIST_JITTER_MS);
        try { const w = await this.histPage(h); if (w) hw = Math.max(hw, w); }
        catch (e) { h.error = String(e && e.message || e).slice(0, 200); h.running = false; await this.s.put('hist', h); }
        const h2 = await this.s.get('hist'); return h2 && h2.running ? Date.now() + hw : null;
      })());
    }
    const times = (await Promise.all(tasks)).filter(x => typeof x === 'number' && x > 0);
    await this.wake(Math.max(Math.min(...times, Date.now() + 60000), Date.now() + 100));      // step 3: lower-only
  }
  // A delayed owner test that is due: queue it now (audience owner, 60 s life). If the kill switch came on after it was
  // scheduled without the owner-only scope, it is dropped, never widened.
  async scheduledTest() {
    const st = await this.s.get(this.k('schedTest')); if (!st) return null;
    const now = Date.now(); if (now < st.at) return st.at;
    await this.s.delete(this.k('schedTest'));
    const kill = await this.killState();
    if (kill.on && !st.scoped) return null;
    const scoped = kill.on || this.cfg().mode === 'off' || st.scoped;
    await this.enqueue({ id: 'test:' + st.at, kind: 'test', level: 'test', title: '🧪 Scheduled test alert', body: 'RatLab Vault alerts are working.', url: '/#watch', audience: 'owner',
      expires: now + 60000, killExempt: scoped ? 'owner-test' : undefined });
    return now + 50;
  }
  async pollWait() {
    if (Number(this.env.POLL_INTERVAL_MS) > 0) return Number(this.env.POLL_INTERVAL_MS);      // test harnesses only; never in wrangler.toml
    return pollSchedule(Date.now(), await this.s.get(this.k('heat')));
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
  egress(url, init) {
    if (this.shadow() && !SHADOW_EGRESS.test(String(url))) throw new Error('shadow: egress blocked to ' + String(url).split('/')[2]);
    return this.fetchImpl(url, init);
  }
  fetchImpl(url, init) { return fetch(url, init); }
  // Any outbound request with a hard deadline on the response HEADERS (rejects with 'deadline'; the request is aborted).
  // Used for push providers, whose response body is never read (it is cancelled so the connection is released).
  // Workers let at most 6 requests wait for response headers at once per invocation; dispatch and owner repeats share
  // one gate so together they never exceed it (the deadline starts once a slot is held).
  async bounded(url, init, ms) {
    const release = await this.slot();
    const ctl = new AbortController(), d = deadline(ms, ctl);
    try {
      const r = await Promise.race([d.p, Promise.resolve().then(() => this.egress(url, { ...init, signal: ctl.signal }))]);
      try { if (r && r.body && typeof r.body.cancel === 'function') r.body.cancel().catch(() => {}); } catch (_) {}
      return r;
    }
    finally { d.clear(); release(); }
  }
  slot() {
    const g = this._gate || (this._gate = { n: 0, q: [] }), max = SEND_CONCURRENCY;
    const take = () => { g.n++; let done = false; return () => { if (done) return; done = true; g.n--; const next = g.q.shift(); if (next) next(); }; };
    if (g.n < max) return Promise.resolve(take());
    return new Promise(res => g.q.push(() => res(take())));
  }
  // V4.3 (R4-1): one deadline covers the request, the WHOLE body and JSON parsing. On timeout the request is aborted and the
  // body cancelled; a body over maxBytes is refused. Returns a settled response whose json() can no longer block:
  // { ok, status, headers, data, json() }. The HTTP status is preserved whatever the body holds.
  async boundedRead(url, init, ms, maxBytes = DISCORD_MAX_BYTES) {
    if (!(ms > 0)) throw new Error('deadline');
    const ctl = new AbortController(), d = deadline(ms, ctl);
    let res = null;
    const read = async () => {
      res = await this.egress(url, { ...init, signal: ctl.signal });
      const len = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : NaN);
      if (Number.isFinite(len) && len > maxBytes) throw new Error('oversized');
      let data, bad = false;
      if (res.body && typeof res.body.getReader === 'function') {
        const rd = res.body.getReader(), parts = []; let n = 0;
        for (;;) { const { done, value } = await rd.read(); if (done) break; n += value.byteLength; if (n > maxBytes) { ctl.abort(); throw new Error('oversized'); } parts.push(value); }
        const buf = new Uint8Array(n); let o = 0; for (const x of parts) { buf.set(x, o); o += x.byteLength; }
        const text = new TextDecoder().decode(buf);
        try { data = text ? JSON.parse(text) : null; } catch (_) { bad = true; }
      } else if (typeof res.text === 'function') {
        const text = await res.text(); if (text.length > maxBytes) throw new Error('oversized');
        try { data = text ? JSON.parse(text) : null; } catch (_) { bad = true; }
      } else if (typeof res.json === 'function') {
        try { data = await res.json(); } catch (_) { bad = true; }
      }
      return settled(res.status, res.headers, data, bad);
    };
    try { return await Promise.race([d.p, read()]); }
    catch (e) { try { if (res && res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {}); } catch (_) {} ctl.abort(); throw e; }
    finally { d.clear(); }
  }

  // ---------- Discord source adapter ----------
  authMode() { return this.env.DISCORD_AUTH_MODE === 'user' ? 'user' : 'bot'; }
  authAllowed() { return this.authMode() === 'bot' || (this.env.ALLOW_PERSONAL_TOKEN === '1' && !this.shadow()); }
  discordDeadline() { return Number(this.env.DISCORD_DEADLINE_MS) || DISCORD_DEADLINE_MS; }
  // Every Discord request: bounded end to end, never past the caller's absolute budget, and refused while Discord's global
  // or route rate limit is in force (R4-2). The returned response is fully read.
  async discord(path, budgetEnd) {
    if (this.synthetic()) return this.synDiscord(path);
    const now = Date.now(), rl = this._rl || (this._rl = { global: 0, routes: {} });
    const route = routeOf(path);
    if (now < rl.global) throw Object.assign(new Error('rate limited (global)'), { rateLimited: rl.global - now });
    if (now < (rl.routes[route] || 0)) throw Object.assign(new Error('rate limited (route)'), { rateLimited: rl.routes[route] - now });
    const ms = Math.min(this.discordDeadline(), budgetEnd ? budgetEnd - now : Infinity);
    if (!(ms > 0)) throw new Error('budget');
    if (this._reqLeft != null) { if (this._reqLeft <= 0) throw new Error('request budget'); this._reqLeft--; }
    const tok = this.env.DISCORD_TOKEN || '', bot = this.authMode() === 'bot';
    const r = await this.boundedRead('https://discord.com/api/v10' + path, {
      headers: { Authorization: bot ? 'Bot ' + tok : tok, 'User-Agent': bot ? 'DiscordBot (https://gallery.ratlabgolf.com, 4.3)' : UA, Accept: 'application/json' } }, ms);
    const h = n => (r.headers && typeof r.headers.get === 'function' ? r.headers.get(n) : null);
    if (r.status === 429) {
      const after = Math.ceil(((r.data && r.data.retry_after) || Number(h('retry-after')) || 5) * 1000);
      if ((r.data && r.data.global) || h('x-ratelimit-global') || h('x-ratelimit-scope') === 'global') rl.global = Date.now() + after;
      else rl.routes[route] = Date.now() + after;
    } else if (h('x-ratelimit-remaining') === '0') rl.routes[route] = Date.now() + Math.ceil(Number(h('x-ratelimit-reset-after') || 1) * 1000);
    return r;
  }
  // Authorized sources come only from configuration. Channel-level trust is honoured ONLY for announcement-mode channels
  // (writable chat channels are never trusted wholesale); author-level trust applies anywhere.
  authorized(m, chan) {
    const list = String(this.env.AUTHORIZED_SOURCES || '').split(',').map(x => x.trim()).filter(Boolean);
    const authors = new Set([...list.filter(x => x.startsWith('author:')).map(x => x.slice(7)), ...String(this.env.TRUSTED_AUTHOR_IDS || '').split(',').map(x => x.trim()).filter(Boolean)]);
    const chans = new Set(list.filter(x => x.startsWith('channel:')).map(x => x.slice(8)));
    return !!((m.author && authors.has(m.author.id)) || (chan.mode === 'announce' && chans.has(chan.id)));
  }
  // Verifies the bot's access: identity, each channel viewable, history readable, and message content visible
  // (an all-empty sample means the Message Content intent is missing).
  async authCheck(force) {
    const prev = await this.s.get(this.k('authcheck'));
    if (!force && prev && Date.now() - prev.at < 6 * 3600000) return prev;
    const out = { at: Date.now(), mode: this.authMode(), bot: null, channels: {}, warnings: [] };
    try { const r = await this.discord('/users/@me'); out.bot = r.ok ? (await r.json()).username || 'ok' : null; if (!r.ok) out.warnings.push('Bot identity check failed (' + r.status + ')'); }
    catch (e) { out.warnings.push('Bot identity check failed (' + String(e && e.message || e).slice(0, 40) + ')'); }
    let chans = null; try { chans = await this.channels(); } catch (e) { /* reported below */ }
    for (const c of (Array.isArray(chans) ? chans : [])) {
      const row = out.channels[c.id] = { name: c.name, view: false, history: false, content: null };
      try {
        const r = await this.discord(`/channels/${c.id}/messages?limit=5`);
        row.view = r.status !== 403 && r.status !== 404; row.history = r.ok;
        if (r.ok) { const ms = await r.json(); if (ms.length) row.content = ms.some(m => (m.content || '').trim() || (m.embeds || []).length || (m.attachments || []).length); }
      } catch (e) { row.error = String(e && e.message || e).slice(0, 40); }
      if (!row.history) out.warnings.push(`#${c.name}: bot cannot read message history`);
      if (row.content === false) out.warnings.push(`#${c.name}: messages arrive without content — turn on the Message Content intent`);
    }
    if (!String(this.env.AUTHORIZED_SOURCES || '').trim()) out.warnings.push('AUTHORIZED_SOURCES is empty: candidate C cannot be exercised.');
    await this.s.put(this.k('authcheck'), out);
    return out;
  }

  async channels(budgetEnd) {
    const main = await this.channelInfo(this.env.DISCORD_CHANNEL_ID, budgetEnd);
    if (!main || main.wait !== undefined) return main;
    const list = [{ ...main, mode: 'chat' }];
    if (this.synthetic()) return list;                                        // staging synthetic source: one scripted channel
    const want = String(this.env.WATCH_CHANNELS || '').split(',').map(x => x.trim()).filter(Boolean);
    if (!want.length) return list;
    let gch = await this.s.get(this.k('guildChans'));
    if (!gch || gch.guild !== main.guild || Date.now() - gch.at > 6 * 3600000) {
      let r = null; try { r = await this.discord(`/guilds/${main.guild}/channels`, budgetEnd); } catch (e) { r = null; }   // cached list survives a slow refresh
      gch = { guild: main.guild, at: r && r.ok ? Date.now() : (gch ? gch.at : 0), list: r && r.ok ? (r.data || []).filter(c => c.type === 0 || c.type === 5).map(c => ({ id: c.id, name: c.name })) : (gch ? gch.list : []) };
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
  async channelInfo(cid, budgetEnd) {
    let chan = await this.s.get(this.k('chan'));
    if (chan && chan.id === cid) return chan;
    const r = await this.discord('/channels/' + cid, budgetEnd);
    if (r.status === 401) { await this.setStatus({ state: 'error', error: 'Discord token rejected' }); return null; }
    if (!r.ok) { await this.setStatus({ state: 'error', error: 'Discord said ' + r.status + ' for the channel' }); return r.status === 429 ? { wait: await retryAfter(r) } : null; }
    const c = await r.json();
    chan = { id: cid, name: c.name || 'channel', guild: c.guild_id || '@me' };
    await this.s.put(this.k('chan'), chan);
    return chan;
  }
  // Reads new messages for one channel, page by page. The absolute budget is checked before EVERY page, the first included,
  // and each request gets only the time left (R4-2). Pages already read are kept with their cursor (partial progress).
  async fetchNew(chan, after, budgetEnd) {
    if (budgetEnd && Date.now() >= budgetEnd) return { status: 200, msgs: [], cursor: after || null, deferred: true };
    if (!after) {
      const r = await this.discord(`/channels/${chan.id}/messages?limit=1`, budgetEnd);
      if (!r.ok) return { status: r.status, msgs: [], cursor: null, wait: r.status === 429 ? await retryAfter(r) : 0 };
      const m = await r.json();
      return { status: 200, msgs: [], cursor: m.length ? m[0].id : '0' };
    }
    const msgs = []; let cur = after;
    for (let page = 0; page < MAX_PAGES; page++) {
      if (page > 0 && budgetEnd && Date.now() >= budgetEnd) return { status: 200, msgs, cursor: cur, backlog: true };   // poll budget used up
      let r;
      try { r = await this.discord(`/channels/${chan.id}/messages?limit=100&after=${cur}`, budgetEnd); }
      catch (e) { if (page > 0) return { status: 200, msgs, cursor: cur, backlog: true, partialError: String(e && e.message || e).slice(0, 60) }; throw e; }
      if (!r.ok) return { status: r.status, msgs, cursor: cur, wait: r.status === 429 ? await retryAfter(r) : 0, partial: page > 0 };
      const got = (await r.json()).sort((a, b) => cmpId(a.id, b.id));
      msgs.push(...got);
      if (got.length) cur = got[got.length - 1].id;
      if (got.length < 100) return { status: 200, msgs, cursor: cur };
    }
    return { status: 200, msgs, cursor: cur, backlog: true };
  }

  // ---------- Ingestion: read every channel, no writes except caches. Shared by production and shadow. ----------
  // V4.3 (R4-2): ONE absolute budget runs from entry, through channel metadata, to the last page. Channels are read in a
  // rotating order (the next poll starts after the last channel this one reached), so a busy main chat cannot starve the
  // others. A channel the budget did not reach is DEFERRED: its cursor and last health are kept, it is not "removed", and
  // the coverage log records it. Discord rate limits (global and per route) are respected by discord().
  async ingest() {
    if ((!this.env.DISCORD_TOKEN && !this.synthetic()) || !this.env.DISCORD_CHANNEL_ID) { await this.setStatus({ state: 'error', error: 'Discord token or channel ID not set' }); return null; }
    if (!this.authAllowed()) { await this.setStatus({ state: 'error', error: 'Personal Discord token refused: set up the RatLab bot (DISCORD_AUTH_MODE=bot)' }); return null; }
    const now = Date.now(), budgetEnd = now + this.pollBudget();
    this._reqLeft = Number(this.env.POLL_MAX_REQUESTS) || 15;                // subrequests this poll may use (Workers Free: 50 per invocation)
    try { return await this.ingestWithin(now, budgetEnd); } finally { this._reqLeft = null; }
  }
  async ingestWithin(now, budgetEnd) {
    const seq = (await this.s.get(this.k('ingestSeq'))) || 0;      // fencing token for the commit
    let chans;
    try { chans = await this.channels(budgetEnd); }
    catch (e) { const m = String(e && e.message || e); await this.setStatus({ state: 'degraded', error: 'channel list: ' + (m === 'deadline' || m === 'budget' ? 'Discord did not answer in time' : m.slice(0, 80)) }); return { wait: e && e.rateLimited ? e.rateLimited : 0 }; }
    if (!chans) return null;
    if (chans.wait) return { wait: chans.wait };
    const cursors = (await this.s.get(this.k('cursors'))) || {};
    const prevHealth = (await this.s.get(this.k('health'))) || {};
    const rr = (await this.s.get(this.k('rr'))) || 0;
    const order = chans.map((c, i) => chans[(i + (rr % chans.length)) % chans.length]);
    const health = {}, newCursors = {}, batch = [], deferred = [];
    let wait = 0, authFailed = false, backlog = false, reached = 0;
    for (const chan of order) {
      const prev = prevHealth[chan.id] || {};
      if (authFailed) { health[chan.id] = { ...prev, name: chan.name, mode: chan.mode, ok: false, status: 401, error: 'skipped: token rejected', tried: now }; continue; }
      if (Date.now() >= budgetEnd) { deferred.push(chan.id); health[chan.id] = { ...prev, name: chan.name, mode: chan.mode, deferred: true, deferredAt: now }; continue; }
      reached++;
      let res;
      try { res = await this.fetchNew(chan, cursors[chan.id], budgetEnd); }
      catch (e) { const msg = String(e && e.message || e); res = { status: 0, msgs: [], cursor: cursors[chan.id] || null, wait: e && e.rateLimited ? e.rateLimited : 0, error: msg === 'deadline' || msg === 'budget' ? 'Discord did not answer in time' : msg.slice(0, 120) }; }
      if (res.deferred) { reached--; deferred.push(chan.id); health[chan.id] = { ...prev, name: chan.name, mode: chan.mode, deferred: true, deferredAt: now }; continue; }
      const ok = res.status === 200 || res.partial;
      const h = health[chan.id] = { name: chan.name, mode: chan.mode, ok: res.status === 200, status: res.status, tried: now,
        lastOk: res.status === 200 ? now : prev.lastOk || null, newest: prev.newest || null,
        error: res.status === 200 ? '' : res.error || (res.status === 401 ? 'token rejected' : res.status === 403 ? 'no access to this channel' : res.status === 404 ? 'channel not found' : res.status === 429 ? 'rate limited' : 'Discord error ' + res.status),
        backlog: !!res.backlog, read: res.msgs.length, from: cursors[chan.id] || null, to: ok && res.cursor ? res.cursor : cursors[chan.id] || null };
      if (res.backlog) backlog = true;
      if (res.status === 401) authFailed = true;
      if (res.wait) wait = Math.max(wait, res.wait);
      if (ok && res.cursor) newCursors[chan.id] = res.cursor;
      for (const m of res.msgs) batch.push({ m, chan, arrived: Date.now() });
      if (res.msgs.length) h.newest = Date.parse(res.msgs[res.msgs.length - 1].timestamp) || h.newest;
    }
    if (deferred.length) backlog = true;
    await this.s.put(this.k('rr'), (rr + Math.max(1, reached)) % Math.max(1, chans.length));
    for (const n of chans.missing || []) health['missing:' + n] = { name: n, ok: false, status: 404, error: 'not found in the server', tried: now };
    const removed = Object.keys(prevHealth).filter(id => !health[id] && !id.startsWith('missing:')).map(id => ({ id, name: prevHealth[id].name, at: now }));
    batch.sort((x, y) => (Date.parse(x.m.timestamp) - Date.parse(y.m.timestamp)) || cmpId(x.m.id, y.m.id));
    const anyBad = Object.values(health).some(h => !h.ok && !h.deferred);
    const status = { state: authFailed ? 'error' : anyBad ? 'degraded' : 'ok', error: authFailed ? 'Discord token rejected' : anyBad ? Object.values(health).filter(h => !h.ok && !h.deferred).map(h => `#${h.name}: ${h.error}`).join(' · ') : '',
      channel: chans.map(c => '#' + c.name).join(', '), auth: this.authMode(), checked: now, deferred: deferred.length ? deferred.map(id => '#' + (health[id] && health[id].name || id)) : undefined };
    // Engine-independent heat (shared polling schedule): newest message carrying any release evidence
    let heat = 0;
    for (const { m } of batch) { const k = classify(msgText(m)); if (['confirm', 'purchase', 'slow', 'hype'].includes(k.cls)) heat = Math.max(heat, Date.parse(m.timestamp) || 0); }
    return { now, seq, chans, cursors: { ...cursors, ...newCursors }, newCursors, health, removed, batch, status, wait, backlog, heat };
  }

  // Snapshot BEFORE migrating, then migrate in the same transaction. Cursors carry over (never reset).
  async migrate() {
    if (await this.s.get(this.k('schema'))) return;
    await this.tx(async t => {
      if (await t.get(this.k('schema'))) return;
      const snap = await this.snapshot(t);
      let cursors = await t.get('cursors'), from = 'v4';
      if (!cursors) {
        cursors = {}; from = 'v3';
        const main = await t.get('last'); if (main) cursors[this.env.DISCORD_CHANNEL_ID] = main;
        for (const [k, v] of await t.list({ prefix: 'last:' })) cursors[k.slice(5)] = v;
      }
      const existing = (await t.get(this.k('cursors'))) || {};
      await t.put({ [this.k('presnap')]: snap, [this.k('cursors')]: { ...cursors, ...existing },
        [this.k('schema')]: { v: 42, at: Date.now(), from, cursorsCarried: Object.keys(cursors).length, snapshotKeys: snap.keys } });
    });
  }

  // ---------- Production poll: ingest -> engine -> ONE transaction. Never sends. Serialized and fenced. ----------
  // poll() returns the back-off in ms (or undefined), as before; the alarm uses pollJob() to also learn whether alerts were queued.
  async poll() { const r = await this.pollJob(); return r ? r.wait : undefined; }
  pollJob() { return this.shadow() ? this.shadowPoll() : this.lock('poll', () => this.pollOnce()); }
  async pollOnce() {
    await this.migrate();
    await this.touch({ pollAt: Date.now() });
    const ing = await this.ingest();
    if (!ing) return null;
    if (!ing.batch) return { wait: ing.wait };
    const { now, batch, health } = ing, cfg = this.candidate();
    // The engine runs on the committed engine state; the commit below is rejected if another poll committed first.
    const st = (await this.s.get(this.k('eng'))) || newState();
    const newItems = [], newAlerts = [], notes = [], wakeIntents = [];
    for (const { m, chan } of batch) {
      const t = Date.parse(m.timestamp) || now;
      const r = step(st, { id: m.id, t, a: (m.author && m.author.id) || '?', c: msgText(m), ch: chan.id, mode: chan.mode,
        trusted: this.authorized(m, chan), fresh: now - t <= FRESH_MS && t <= now + 60000, now }, cfg);
      const d = r.decisions.slice();
      for (const a of r.alerts) {
        // combined: Discord wakes the browser monitor. Candidate A never emits 'incoming' (B only), so its earliest signal,
        // the store-lag heads-up, is the early wake; LIVE wakes too. Detection itself is unchanged.
        if (a.kind === 'heads' || a.kind === 'incoming' || a.kind === 'live') wakeIntents.push({ kind: a.kind, id: a.id, t: a.t });
        if (a.kind === 'incoming' && this.env.INCOMING_ALERTS !== '1') { d.push('incoming alert off (INCOMING_ALERTS)'); continue; }
        const L = LEVELS[a.kind], expires = a.t + TTL_MS[a.kind];
        if (expires <= now) { d.push(`not queued: ${a.kind} expired ${Math.round((now - expires) / 1000)} s before it was read`); continue; }
        newItems.push({ id: a.id, kind: a.kind, level: L.level, cat: 'merch', title: (this.synthetic() ? 'SYNTHETIC TEST · ' : '') + L.title, body: `${a.reason} · #${chan.name}`, at: a.t, episode: a.episode,
          link: `https://discord.com/channels/${chan.guild}/${chan.id}/${m.id}`, created: now, expires, audience: 'members', del: {} });
        newAlerts.push({ id: a.id, rule: a.kind, level: L.level, title: L.title, reason: a.reason, channel: chan.name, at: a.t, link: `https://discord.com/channels/${chan.guild}/${chan.id}/${m.id}` });
      }
      if (r.k && !['chatter', 'empty'].includes(r.k.cls) || r.alerts.length) notes.push({ at: t, ch: chan.name, msg: m.id, cls: r.k ? r.k.cls : '', d: d.join('; ') });
    }
    const last = batch.length ? batch[batch.length - 1] : null;
    return this.tx(async tx => {
      if (((await tx.get(this.k('ingestSeq'))) || 0) !== ing.seq) return { wait: ing.wait, fenced: true };   // another poll won
      const outbox = (await tx.get(this.k('outbox'))) || [];
      const alerts = (await tx.get(this.k('alerts'))) || [];
      const log = (await tx.get(this.k('decisions'))) || [];
      let queued = 0;
      // Combined detection: a Discord LIVE for a release the direct monitor already alerted is recorded, not queued again.
      const fresh = newItems.filter(item => !(outbox.some(o => o.id === item.id) || alerts.some(x => x.id === item.id)));
      // Discord observe (staging, DISCORD_OBSERVE=1, or a silent synthetic wake test): Discord is read, logged and still wakes
      // the browser monitor, but queues nothing and never enters the merger (so it can never mark a direct alert a duplicate).
      const observe = this.env.DISCORD_OBSERVE === '1' || this._silentRun;
      if (observe) for (const item of fresh) { notes.push({ at: item.at, ch: 'observe', msg: item.id, cls: 'observed', d: `observe: ${item.kind} detected, not sent (Discord observe mode)` }); alerts.unshift({ ...newAlerts.find(x => x.id === item.id), observed: true }); }
      const mg = observe ? { keep: [], notes: [] } : await mergeDiscord(this, tx, fresh);
      if (!observe) await recordDiscordIncoming(this, tx, wakeIntents.filter(x => x.kind === 'incoming'));
      for (const n of mg.notes) notes.push(n);
      for (const item of mg.keep) {
        if (outbox.some(o => o.id === item.id) || alerts.some(x => x.id === item.id)) continue;   // idempotent
        if (item.kind === 'live') for (const o of outbox) if (o.episode === item.episode && o.kind !== 'live') o.superseded = item.id;
        outbox.push(item); queued++;
        alerts.unshift(newAlerts.find(x => x.id === item.id));
      }
      for (const n of notes) log.unshift(n);
      const l = (await tx.get(this.k('live'))) || {};
      const live = { ...l, pollOkAt: now, newestMsgAt: last ? Date.parse(last.m.timestamp) : l.newestMsgAt || null, newestMsgId: last ? last.m.id : l.newestMsgId || null,
        processed: (l.processed || 0) + batch.length, backlog: ing.backlog, removedChannels: [...(l.removedChannels || []), ...ing.removed].slice(-10) };
      const heat = Math.max((await tx.get(this.k('heat'))) || 0, ing.heat);
      const puts = { [this.k('ingestSeq')]: ing.seq + 1, [this.k('cursors')]: ing.cursors, [this.k('eng')]: st, [this.k('outbox')]: outbox, [this.k('alerts')]: alerts.slice(0, KEEP_ALERTS),
        [this.k('decisions')]: log.slice(0, KEEP_DECISIONS), [this.k('health')]: health, [this.k('status')]: ing.status, [this.k('live')]: live, [this.k('heat')]: heat };
      for (const [id, cur] of Object.entries(ing.newCursors)) puts[id === this.env.DISCORD_CHANNEL_ID ? 'last' : 'last:' + id] = cur;
      await tx.put(puts);
      return { wait: ing.wait, queued };
    }).then(async r => {
      if (r && r.queued) await this.wake(Date.now() + 100);
      // Discord alerts never wait on the browser monitor: send first, then wake it (bounded, parallel, logged).
      // The alert is dispatched alongside the wake, so a slow or failing orchestrator never holds it (max 4 s, parallel).
      if (r && !r.fenced && wakeIntents.length && combinedOn(this.env)) await Promise.all([r.queued ? this.dispatch().catch(() => null) : null, wakeMonitor(this, wakeIntents).catch(() => null)]);
      return r;
    });
  }

  // ---------- Shadow: same stream, every engine, nothing sent. Incremental archive with sequence + coverage. ----------
  shadowPoll() { return this.lock('poll', () => this.shadowPollOnce()); }
  async shadowPollOnce() {
    if (this.authAllowed()) await this.authCheck(false).catch(() => null);
    const ing = await this.ingest();
    if (!ing) return null;
    if (!ing.batch) return { wait: ing.wait };
    const { now, batch } = ing;
    const eng = (await this.s.get(this.k('eng'))) || {};
    const E = {
      v3: { st: eng.v3 || {}, run: (st, x) => V3.detect(st, { t: x.t, a: x.a, c: x.c }).map(k => ({ kind: k === 'slow' ? 'heads' : 'live', reason: 'v3 ' + k })) },
      v4: { st: eng.v4 || V4.newState(), run: (st, x) => V4.step(st, x).alerts },
      A: { st: eng.A || newState(), run: (st, x) => step(st, x, CANDIDATES.A).alerts },
      B: { st: eng.B || newState(), run: (st, x) => step(st, x, CANDIDATES.B).alerts },
      C: { st: eng.C || newState(), run: (st, x) => step(st, x, CANDIDATES.C).alerts },
    };
    const entries = [];
    for (const { m, chan, arrived } of batch) {
      const t = Date.parse(m.timestamp) || now, fresh = now - t <= FRESH_MS && t <= now + 60000;
      const x = { id: m.id, t, a: (m.author && m.author.id) || '?', c: msgText(m), ch: chan.id, mode: chan.mode, trusted: this.authorized(m, chan), fresh, now };
      for (const [name, e] of Object.entries(E)) {
        let out = [];
        try { out = e.run(e.st, { ...x }); } catch (err) { out = [{ kind: 'error', reason: String(err && err.message || err).slice(0, 80) }]; }
        for (const a of out) {
          // Simulated production dispatch semantics for this decision (no delivery is inferred).
          const ttl = TTL_MS[a.kind] || 0, expires = ttl ? t + ttl : null;
          const wouldQueue = !!ttl && (a.kind !== 'incoming' || this.env.INCOMING_ALERTS === '1') && expires > now;
          entries.push({ engine: name, kind: a.kind, reason: a.reason || '', episode: a.episode || null, at: t, arrived, seen: now, lagS: Math.round((now - t) / 1000),
            stale: !fresh, msg: m.id, ch: chan.name, sim: { wouldQueue, expiresAt: expires, members: wouldQueue, owner: wouldQueue, ownerRepeatWindowS: wouldQueue ? Math.floor((expires - now) / 1000) : 0, supersededBy: null } });
        }
      }
    }
    for (const e of entries) if (e.kind !== 'live' && e.episode) { const sup = entries.find(z => z.engine === e.engine && z.kind === 'live' && z.episode === e.episode); if (sup) { e.sim.supersededBy = sup.msg; e.sim.members = e.sim.owner = false; } }
    await this.tx(async t => {
      if (((await t.get(this.k('ingestSeq'))) || 0) !== ing.seq) return;
      let seq = (await t.get(this.k('seq'))) || 0, pollSeq = (await t.get(this.k('pollSeq'))) || 0;
      const puts = {};
      const CH = this.chunk(), chunkOf = n => this.k('log:' + Math.floor(n / CH));
      for (const e of entries) {
        seq++; const key = chunkOf(seq);
        const chunk = puts[key] || (await t.get(key)) || [];
        chunk.push({ seq, ...e }); puts[key] = chunk;
      }
      pollSeq++;
      const covKey = this.k('cov:' + Math.floor(pollSeq / CH)), cov = (await t.get(covKey)) || [];
      cov.push({ pollSeq, at: now, firstSeq: seq - entries.length + 1, lastSeq: seq, channels: Object.fromEntries(Object.entries(ing.health).map(([id, h]) => [id, { name: h.name, ok: h.ok, deferred: !!h.deferred, status: h.status, error: h.error || '', read: h.read || 0, from: h.from || null, to: h.to || null }])) });
      puts[covKey] = cov;
      const l = (await t.get(this.k('live'))) || {};
      const last = batch.length ? batch[batch.length - 1] : null;
      Object.assign(puts, { [this.k('ingestSeq')]: ing.seq + 1, [this.k('seq')]: seq, [this.k('pollSeq')]: pollSeq, [this.k('cursors')]: ing.cursors,
        [this.k('eng')]: Object.fromEntries(Object.entries(E).map(([n, e]) => [n, e.st])), [this.k('health')]: ing.health, [this.k('status')]: ing.status,
        [this.k('heat')]: Math.max((await t.get(this.k('heat'))) || 0, ing.heat),
        [this.k('live')]: { ...l, pollOkAt: now, newestMsgAt: last ? Date.parse(last.m.timestamp) : l.newestMsgAt || null, processed: (l.processed || 0) + batch.length } });
      await t.put(puts);
    });
    return { wait: ing.wait };
  }
  chunk() { return Number(this.env.SHADOW_CHUNK) || SHADOW_CHUNK; }   // archive chunk size (smaller only in tests)
  async shadowHttp(req, p, url) {
    const tok = this.env.SHADOW_READ_TOKEN || '';
    if (p !== '/shadow/report' || !tok || !(await same(await sha(bearer(req)), await sha(tok)))) return json({ error: 'not found' }, 404);
    const after = Number(url.searchParams.get('after') || 0), limit = Math.min(1000, Number(url.searchParams.get('limit') || 500));
    const [seq, pollSeq, live, health, status, authcheck] = await Promise.all(['seq', 'pollSeq', 'live', 'health', 'status', 'authcheck'].map(n => this.s.get(this.k(n))));
    const log = [], coverage = [];
    const CH = this.chunk();
    for (let c = Math.floor((after + 1) / CH); c <= Math.floor((seq || 0) / CH) && log.length < limit; c++)
      for (const e of (await this.s.get(this.k('log:' + c))) || []) if (e.seq > after && log.length < limit) log.push(e);
    for (let c = 0; c <= Math.floor((pollSeq || 0) / CH); c++) coverage.push(...((await this.s.get(this.k('cov:' + c))) || []));
    // Gaps: polls where a channel could not be read, and silences between successful polls longer than 3 minutes
    const gaps = []; let lastOk = null;
    for (const c of coverage) {
      for (const [id, ch] of Object.entries(c.channels)) {
        if (ch.deferred) gaps.push({ pollSeq: c.pollSeq, at: c.at, channel: ch.name, error: 'deferred: poll budget reached before this channel' });
        else if (!ch.ok) gaps.push({ pollSeq: c.pollSeq, at: c.at, channel: ch.name, error: ch.error });
      }
      if (lastOk && c.at - lastOk > STALE_POLL_MS) gaps.push({ pollSeq: c.pollSeq, from: lastOk, to: c.at, error: 'no successful poll for ' + Math.round((c.at - lastOk) / 1000) + ' s' });
      lastOk = c.at;
    }
    const counts = {}; for (const e of log) { const c = counts[e.engine] = counts[e.engine] || {}; c[e.kind] = (c[e.kind] || 0) + 1; }
    return json({ shadow: true, version: VERSION, sends: 'none (no push provider reachable)', schedule: 'pollSchedule(): shared, engine-independent heat',
      status: status || null, liveness: livenessOf(live, Date.now()), channels: health || {}, authcheck: authcheck || null,
      seq: seq || 0, after, nextAfter: log.length ? log[log.length - 1].seq : after, counts, log, coverage: coverage.slice(-500), gaps });
  }

  setStatus(st) { return this.tx(async t => { const prev = (await t.get(this.k('status'))) || {}; await t.put(this.k('status'), { ...prev, ...st, checked: Date.now() }); }); }

  // ---------- Owner health report (never shows green on stale data) ----------
  async healthReport() {
    const names = ['status', 'health', 'outbox', 'journal', 'decisions', 'eng', 'live', 'schema', 'outcomes', 'pending', 'receipts', 'authcheck'];
    const v = Object.fromEntries(await Promise.all(names.map(async n => [n, await this.s.get(this.k(n))])));
    const subs = (await this.s.get('subs')) || [], users = (await this.s.get('users')) || {}, now = Date.now();
    const kill = await this.killState(), liveness = livenessOf(v.live, now);
    const devices = { total: subs.length, owner: subs.filter(x => x.owner).length, members: subs.filter(x => !x.owner && x.user && this.allowed({ ...x }, users, 'members', undefined, this.modeNow(subs, users))).length, membersRegistered: subs.filter(x => !x.owner && x.user).length,
      memberDevicesEligible: this.memberDevices(subs, users), memberCap: this.cfg().memberCap, modeInForce: this.modeNow(subs, users),
      legacyNeedsReenable: subs.filter(x => !x.owner && !x.user).length, invalidEndpoint: subs.filter(x => !validEndpoint(x.endpoint)).length };
    const warnings = [];
    if (!this.authAllowed()) warnings.push('Personal Discord token refused. Add the RatLab bot to the server and set DISCORD_AUTH_MODE=bot.');
    else if (this.authMode() === 'user') warnings.push('Using a personal Discord token (against Discord terms). Switch to the server-authorized bot.');
    if (this.env.NTFY_TOPIC) warnings.push('The retired ntfy topic is still stored in the worker. Nothing is sent to it; delete the NTFY_TOPIC secret.');
    if (this.synthetic()) warnings.push('Synthetic test source (staging): alerts come from scripted test releases, not Discord.');
    const combined = combinedOn(this.env) ? await monitorReport(this, false) : null;
    if (combined) {
      const hb = combined.heartbeat;
      if (!combined.signalsConfigured) warnings.push('Combined alerts: SIGNAL_KEY is not set, so the browser monitor cannot report.');
      if (combined.stale) warnings.push(`Browser monitor: no heartbeat for ${Math.round(combined.heartbeatAgeS / 60)} min while it should be running. Discord is still covering.`);
      if (hb && (hb.state === 'blocked' || (hb.breaker && hb.breaker.open))) warnings.push('Browser monitor is BLOCKED' + (hb.breaker && hb.breaker.reason ? ': ' + String(hb.breaker.reason).slice(0, 120) : '') + '. Discord is still covering. Reset the breaker only after checking why.');
      if (hb && hb.state === 'error') warnings.push('Browser monitor reported an error. Discord is still covering.');
      if (hb && hb.warning && WARNINGS[hb.warning]) warnings.push('Browser monitor: ' + WARNINGS[hb.warning] + '. Discord is still covering.');
      else if (hb && hb.state !== 'killed' && combined.heartbeatAgeS * 1000 > SILENT_MS) warnings.push(`Browser monitor silent: no report for ${Math.round(combined.heartbeatAgeS / 60)} min. Discord is still covering.`);
      const wf = (combined.wakes || []).find(x => !x.ok); if (wf && Date.now() - wf.at < 24 * 3600000) warnings.push('A Discord wake of the browser monitor failed: ' + (wf.why || 'status ' + wf.status) + '.');
      const em = combined.email, ef = (em.log || []).find(x => !x.ok);
      if (!em.binding || !em.from || !em.configured) warnings.push('Owner email is not ready: ' + (!em.binding ? 'Cloudflare email sending is not connected' : !em.from ? 'no sender address' : 'save your email address in Drop monitors') + '. Push alerts still work.');
      if (ef && Date.now() - ef.at < 24 * 3600000 && !(em.log[0] && em.log[0].ok)) warnings.push('Owner email failed: ' + ef.code + (em.queued ? ` (${em.queued} waiting to retry)` : '') + '.');
    }
    const cap = this.cfg().memberCap, eligible = devices.memberDevicesEligible;
    if (eligible > cap) warnings.push(`Capacity: ${eligible} member devices are registered but delivery is limited to ${cap}. Members mode is HELD at owner-only for everyone until devices are removed (no member is silently skipped).`);
    else if (eligible >= Math.ceil(cap * 0.8)) warnings.push(`Capacity: ${eligible} of ${cap} member devices in use. New member devices are refused at ${cap}.`);
    if (devices.legacyNeedsReenable) warnings.push(`${devices.legacyNeedsReenable} device(s) from before the upgrade get nothing until re-enabled in the Vault.`);
    if (v.live && v.live.backlog) warnings.push('Discord backlog: more messages waiting than one poll reads.');
    if (kill.on) warnings.push('Kill switch is ON: alerts are queued and expire without being sent.');
    for (const c of String(this.env.AUTHORIZED_SOURCES || '').split(',').map(x => x.trim()).filter(x => x.startsWith('channel:')))
      if (!Object.entries(v.health || {}).some(([id, h]) => 'channel:' + id === c && h.mode === 'announce')) warnings.push(`${c} is listed as authorized but is not an announcement channel: channel-wide trust is ignored.`);
    for (const w of (v.authcheck && v.authcheck.warnings) || []) warnings.push(w);
    const reasons = [];
    let verdict = 'green';
    if (this.cfg().source === 'none') { if (!combined || !combined.heartbeat || combined.heartbeatAgeS * 1000 > SILENT_MS) { verdict = 'red'; reasons.push('no Discord source and no recent store-monitor report'); } }
    else if (liveness.pollAgeS == null || liveness.pollAgeS * 1000 > DEAD_POLL_MS) { verdict = 'red'; reasons.push(liveness.pollAgeS == null ? 'no successful poll yet' : `last successful poll ${liveness.pollAgeS} s ago`); }
    else if (liveness.pollAgeS * 1000 > STALE_POLL_MS) { verdict = 'amber'; reasons.push(`last successful poll ${liveness.pollAgeS} s ago (stale)`); }
    if (v.status && v.status.state === 'error') { verdict = 'red'; reasons.push(v.status.error); }
    // A deliberate test-only deploy (DISPATCH_ENABLED="0" with valid config) is amber, not red: only scoped owner tests send.
    if (kill.on && this.cfg().ok && this.cfg().dispatch === 'off' && !(((await this.s.get(this.k('kill'))) || {}).on)) { if (verdict === 'green') verdict = 'amber'; reasons.push('test-only mode (DISPATCH_ENABLED=0): only owner tests send'); }
    else if (kill.on) { verdict = 'red'; reasons.push('kill switch on' + (kill.source && kill.source !== 'owner' ? ' (' + kill.source + ')' : '')); }
    if (verdict === 'green' && (v.status && v.status.state === 'degraded' || warnings.length)) { verdict = 'amber'; if (v.status && v.status.state === 'degraded') reasons.push(v.status.error); }
    const cfg = this.cfg();
    for (const w of cfg.warnings) warnings.push(w);
    if (cfg.mode === 'off' && cfg.ok) { if (verdict === 'green') verdict = 'amber'; reasons.push('delivery mode is off: nothing is sent except scoped owner tests'); }
    // Display receipts: tests and alerts reported separately; times use the device clock corrected by its offset.
    // GPT phase 2 item 3: first displays and reminders are timed separately, each from ITS OWN send; blocked outcomes excluded.
    const rc = v.receipts || [], shownRc = rc.filter(x => (x.outcome || 'shown') === 'shown');
    const dispOf = list => list.filter(x => x.shownAtServer && x.sentAt).map(x => Math.round((x.shownAtServer - x.sentAt) / 100) / 10).sort((a, b) => a - b);
    const firstRc = shownRc.filter(x => (x.rep || 1) === 1), remRc = shownRc.filter(x => (x.rep || 1) > 1 && x.sentRep === x.rep);   // reminders with their own send time only
    const disp = dispOf(firstRc.filter(x => !x.test)), dispTest = dispOf(firstRc.filter(x => x.test)), dispRem = dispOf(remRc);
    const l = v.live || {}, gaps = (l.pollGaps || []).slice().sort((a, b) => a - b);
    const scheduling = { alarms: l.alarms || 0, alarmLateMs: l.alarmLateMs ?? null, alarmLateMaxMs: l.alarmLateMaxMs ?? null,
      pollGapMedianS: gaps.length ? Math.round(gaps[gaps.length >> 1] / 1000) : null, pollGapMaxS: gaps.length ? Math.round(gaps[gaps.length - 1] / 1000) : null,
      queueAgeLastMs: l.queueAgeLastMs ?? null, queueAgeMaxMs: l.queueAgeMaxMs ?? null, deliverySlices: l.slices || 0, sliceMaxMs: l.sliceMaxMs ?? null,
      lastSliceSent: l.dispatchSent ?? null, lastSliceHeld: l.dispatchHeld ?? null, expiryLosses: (v.outcomes || {}).expired || 0 };
    const pl = this.synthetic() ? await this.s.get(this.k('plan')) : null;
    const planStatus = pl ? { id: pl.id, start: pl.start, done: !!pl.done, outcome: pl.outcome || null, finishedAt: pl.finishedAt || null,
      stepsDone: pl.steps.filter(x => x.done).length, steps: pl.steps.length, next: (pl.steps.find(x => !x.done) || {}).label || null } : null;
    return { version: VERSION, commit: this.env.BUILD_COMMIT || null, config: this.configReport(), scheduling, testPlan: planStatus, combined, candidate: this.candidate().name, incomingAlerts: this.env.INCOMING_ALERTS === '1', shadow: false, verdict, reasons, kill, liveness,
      auth: { mode: this.authMode(), allowed: this.authAllowed() }, authcheck: v.authcheck || null, migration: v.schema || null, status: v.status || null, channels: v.health || {},
      outbox: (v.outbox || []).map(o => ({ id: o.id, kind: o.kind, audience: o.audience, at: o.at, expires: o.expires, superseded: o.superseded || null, killExempt: o.killExempt || null, del: Object.values(o.del) })),
      journal: v.journal || [], outcomes: v.outcomes || {}, decisions: (v.decisions || []).slice(0, 100),
      displayReceipts: { count: rc.length, alerts: rc.filter(x => !x.test).length, tests: rc.filter(x => x.test).length, clockSuspect: rc.filter(x => x.clockSuspect).length,
        firstAlertDisplays: disp.length, medianSendToDisplayS: disp.length ? disp[disp.length >> 1] : null, medianSendToDisplayTestS: dispTest.length ? dispTest[dispTest.length >> 1] : null,
        reminderDisplays: dispRem.length, medianReminderSendToDisplayS: dispRem.length ? dispRem[dispRem.length >> 1] : null, blocked: rc.length - shownRc.length,
        note: 'A receipt means the phone displayed the alert. It is not evidence that a person saw it.', recent: rc.slice(0, 10) },
      episode: v.eng && v.eng.ep ? { cid: v.eng.ep.cid, state: v.eng.ep.state, open: v.eng.ep.open, last: v.eng.ep.last, live: v.eng.ep.live, heads: v.eng.ep.heads, event: v.eng.ep.event } : null,
      ownerRepeat: v.pending ? { event: v.pending.event, n: v.pending.n, expires: v.pending.expires } : null,
      devices, history: { enabled: this.historyEnabled() }, warnings };
  }
  configReport() {
    const c = this.cfg();
    return { deployEnv: c.deployEnv, deliveryMode: c.mode, requestedMode: c.requested, memberDeliveryApproved: !!String(this.env.MEMBER_DELIVERY_APPROVED || '').trim(),
      apiOrigin: c.apiOrigin, siteOrigins: c.siteOrigins, candidate: c.candidate, dispatch: c.dispatch, memberCap: c.memberCap, allowRestore: c.allowRestore, source: c.source,
      commit: this.env.BUILD_COMMIT || null, ok: c.ok, errors: c.errors, warnings: c.warnings };
  }
  // Redacted DIAGNOSTIC export (preflight before migration, or on demand). It leaves out sessions, login locks, password
  // hashes and the VAPID private key, so it CANNOT restore a deployment. Restorable backups: backup() / restore().
  async snapshot(store) {
    const all = await store.list({ prefix: '' }), out = {};
    for (const [k, v] of all) {
      if (k.startsWith('sess:') || k.startsWith('lock:') || k.startsWith('shadow:') || k === this.k('presnap')) continue;
      if (k === 'vapid') { out[k] = { pub: v && v.pub }; continue; }
      if (k === 'users') { out[k] = Object.fromEntries(Object.entries(v || {}).map(([n, u]) => [n, { name: u.name, status: u.status, vault: u.vault, created: u.created }])); continue; }
      out[k] = v;
    }
    return { at: Date.now(), version: VERSION, kind: 'diagnostic (redacted, not restorable)', keys: Object.keys(out).length, data: out };
  }
  // ---------- Backup and restore (rollback drill) ----------
  // A full backup of the durable state except sessions and login locks, ENCRYPTED with the BACKUP_KEY secret
  // (32 random bytes, base64url, set with `wrangler secret put BACKUP_KEY`; never stored in the repo or a ZIP).
  // V4.3.1 (GPT round 5):
  //  - R5-3: the ciphertext is bound to its environment (AES-GCM additional data = format|v2|deployEnv|apiOrigin, plus an
  //    inner header), so a staging backup cannot be restored into production even when the key is the same.
  //    Restore needs ALLOW_RESTORE = "1" in EVERY environment (checked-in: production "0", staging "1").
  //  - R5-2: a restore can never re-enable sending. The kill switch is forced ON; the restored outbox, owner repeats and
  //    Discord cursors are put in quarantine (not live); current cursors are kept; current accounts and devices win over
  //    restored ones (a revoked device or account is not brought back). Sending resumes only by an explicit
  //    POST /admin/kill {"on":false}. Quarantine is listed by GET /admin/quarantine and dropped by POST {"discard":true}.
  backupAad(deployEnv, apiOrigin) { return enc.encode(`ratlab-dropwatch-backup|v2|${deployEnv}|${apiOrigin}`); }
  async backupKey() {
    const raw = String(this.env.BACKUP_KEY || '');
    let k; try { k = unb64u(raw); } catch (_) { k = null; }
    if (!k || k.length !== 32) return null;
    return crypto.subtle.importKey('raw', k, 'AES-GCM', false, ['encrypt', 'decrypt']);
  }
  async backup() {
    const key = await this.backupKey(); if (!key) return json({ error: 'Set the BACKUP_KEY secret (32 random bytes, base64url) first.' }, 409);
    const c = this.cfg();
    if (!c.ok) return json({ error: 'configuration invalid: ' + c.errors.join('; ') }, 409);
    const all = await this.s.list({ prefix: '' }), data = {};
    for (const [k, v] of all) if (!k.startsWith('sess:') && !k.startsWith('lock:') && !k.startsWith(QUARANTINE)) data[k] = v;
    const iv = crypto.getRandomValues(new Uint8Array(12)), h = { deployEnv: c.deployEnv, apiOrigin: c.apiOrigin };
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: this.backupAad(h.deployEnv, h.apiOrigin) }, key, enc.encode(JSON.stringify({ h, data }))));
    return json({ format: 'ratlab-dropwatch-backup', v: 2, version: VERSION, commit: this.env.BUILD_COMMIT || null, deployEnv: h.deployEnv, apiOrigin: h.apiOrigin, at: Date.now(), keys: Object.keys(data).length, iv: b64u(iv), ct: b64u(ct) });
  }
  async restore(req) {
    const c = this.cfg();
    if (c.allowRestore !== true) return json({ error: 'Restore is refused unless ALLOW_RESTORE=1 is set for this deploy.' }, 403);
    if (!c.ok) return json({ error: 'configuration invalid: ' + c.errors.join('; ') }, 409);
    const key = await this.backupKey(); if (!key) return json({ error: 'Set the BACKUP_KEY secret first.' }, 409);
    const b = await req.json().catch(() => null);
    if (!b || b.format !== 'ratlab-dropwatch-backup') return json({ error: 'not a Drop Watch backup' }, 400);
    if (b.v !== 2) return json({ error: 'backup format v' + b.v + ' is not accepted (V4.3.1 needs environment-bound v2 backups)' }, 400);
    if (b.deployEnv !== c.deployEnv || b.apiOrigin !== c.apiOrigin) return json({ error: `backup is from ${b.deployEnv} (${b.apiOrigin}); this is ${c.deployEnv} (${c.apiOrigin})` }, 409);
    let body;
    try { body = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64u(b.iv), additionalData: this.backupAad(c.deployEnv, c.apiOrigin) }, key, unb64u(b.ct)))); }
    catch (_) { return json({ error: 'backup could not be decrypted for this environment with this BACKUP_KEY' }, 400); }
    if (!body || !body.h || body.h.deployEnv !== c.deployEnv || body.h.apiOrigin !== c.apiOrigin || !body.data) return json({ error: 'backup header does not match this environment' }, 409);
    const data = body.data, at = Date.now();
    const r = await this.tx(async t => {
      const quarantined = [], kept = [];
      const live = {}; for (const [k, v] of await t.list({ prefix: '' })) live[k] = v;
      const out = {};
      for (const [k, v] of Object.entries(data)) {
        if (k.startsWith('sess:') || k.startsWith('lock:') || k.startsWith(QUARANTINE)) continue;
        const name = k.replace(/^(v41|shadow):/, '');
        if (k !== name && QUARANTINED_ON_RESTORE.has(name)) { out[QUARANTINE + k] = v; quarantined.push(k); continue; }   // never live again by restore
        if (k !== name && name === 'kill') continue;                                                               // forced below
        if ((k === 'users' || k === 'subs') && live[k] !== undefined) { kept.push(k); continue; }                 // current accounts/devices win
        out[k] = v;
      }
      for (const k of Object.keys(live)) {
        if (k.startsWith('sess:') || k.startsWith('lock:') || k.startsWith(QUARANTINE) || k in out) continue;
        const name = k.replace(/^(v41|shadow):/, '');
        if ((k !== name && (QUARANTINED_ON_RESTORE.has(name) || name === 'kill')) || k === 'users' || k === 'subs') continue;   // current values stay
        await t.delete(k);
      }
      for (const pre of ['v41:', 'shadow:']) out[pre + 'kill'] = { on: true, at, by: 'restore' };
      out[QUARANTINE + 'meta'] = { at, from: { version: b.version, commit: b.commit, at: b.at }, keys: quarantined };
      const entries = Object.entries(out);
      for (let i = 0; i < entries.length; i += 100) await t.put(Object.fromEntries(entries.slice(i, i + 100)));
      return { restored: entries.length, quarantined, keptCurrent: kept };
    });
    await this.wake(Date.now() + 1000);
    return json({ ok: true, ...r, kill: await this.killState(), resume: 'Sending stays OFF. Check /admin/health, then POST /admin/kill {"on":false}.',
      from: { version: b.version, commit: b.commit, at: b.at, deployEnv: b.deployEnv } });
  }
  async quarantine(req) {
    if (req.method === 'POST') {
      const b = await req.json().catch(() => ({}));
      if (b.discard !== true) return json({ error: 'POST {"discard":true} to drop the quarantined restore data' }, 400);
      const n = await this.tx(async t => { let n = 0; for (const [k] of await t.list({ prefix: QUARANTINE })) { await t.delete(k); n++; } return n; });
      return json({ ok: true, discarded: n });
    }
    const items = [];
    for (const [k, v] of await this.s.list({ prefix: QUARANTINE })) items.push({ key: k.slice(QUARANTINE.length), size: JSON.stringify(v ?? null).length, count: Array.isArray(v) ? v.length : v && typeof v === 'object' ? Object.keys(v).length : null });
    return json({ items, meta: await this.s.get(QUARANTINE + 'meta') || null });
  }
  // ---------- Staging synthetic Discord (V4.3.2; DISCORD_SOURCE="synthetic", staging only) ----------
  // Answers the few Discord API paths the watcher uses from storage, so a scripted release goes through the REAL ingest,
  // engine (candidate A, unchanged), outbox and delivery. It never contacts discord.com and needs no token.
  async synDiscord(path) {
    const ok = body => ({ ok: true, status: 200, headers: new Headers(), data: body, json: async () => body });
    if (path === '/users/@me') return ok({ id: 'synthetic', username: 'Synthetic test source (staging)' });
    if (path.startsWith('/guilds/')) return ok([]);
    const m = path.match(/^\/channels\/([^/?]+)(\/messages)?/);
    if (!m || m[1] !== SYN_CHAN) return { ok: false, status: 404, headers: new Headers(), json: async () => ({}) };
    if (!m[2]) return ok({ id: SYN_CHAN, name: 'SYNTHETIC-TEST', guild_id: 'synthetic' });
    const all = (((await this.s.get(this.k('syn'))) || {}).msgs || []).slice().sort((a, b) => cmpId(a.id, b.id));
    const after = (path.match(/after=(\d+)/) || [])[1], limit = Number((path.match(/limit=(\d+)/) || [])[1] || 50);
    const got = after ? all.filter(x => cmpId(x.id, after) > 0).slice(0, limit) : all.slice(-limit);
    return ok(got.slice().reverse());
  }
  // POST /admin/synthetic {"run":true}: post one scripted release (four different synthetic people confirming within a few
  // seconds, the corroboration candidate A requires). Each run is a NEW episode: it is refused until the engine's
  // quiet period has passed since the previous run, so a run can never be swallowed by deduplication.
  async syntheticRun(req) {
    if (!this.synthetic()) return json({ error: 'The synthetic source is off (staging only: DISCORD_SOURCE="synthetic").' }, 409);
    const now = Date.now(), syn = (await this.s.get(this.k('syn'))) || { msgs: [], runs: 0, lastAt: 0 };
    const nextAt = syn.lastAt ? syn.lastAt + SYN_GAP_MS : 0, sched = await this.s.get(this.k('schedSyn'));
    if (req.method !== 'POST') return json({ runs: syn.runs, lastAt: syn.lastAt || null, nextAllowedAt: Math.max(nextAt, now), scheduledAt: sched ? sched.at : null, kill: await this.killState() });
    const b = await req.json().catch(() => ({}));
    if (b.run !== true) return json({ error: 'POST {"run":true}' }, 400);
    if (b.incoming === true) {          // silent early-wake test (CI): store-lag chatter + first "go" -> wake the browser monitor, no alert
      if (now < nextAt) return json({ error: `Test releases need ${Math.round(SYN_GAP_MS / 1000)} s between them.`, nextAllowedAt: nextAt }, 409);
      return json({ ok: true, ...(await this.syntheticPost(now, { incoming: true })), wakes: ((await this.s.get(this.k('wakes'))) || []).slice(0, 3), kill: await this.killState() });
    }
    if (sched) return json({ error: 'A test release is already scheduled.', scheduledAt: sched.at }, 409);
    // V4.3.2 phase 2: a DELAYED test release, so the phone can be locked with Safari and the app closed when it fires.
    const at = b.delayS == null ? now : now + Number(b.delayS) * 1000;
    if (b.delayS != null && (!Number.isInteger(Number(b.delayS)) || Number(b.delayS) < 10 || Number(b.delayS) > 600)) return json({ error: 'delayS must be a whole number of seconds from 10 to 600' }, 400);
    if (at < nextAt) return json({ error: `Test releases need ${Math.round(SYN_GAP_MS / 1000)} s between them.`, nextAllowedAt: nextAt }, 409);
    if (b.delayS != null) { await this.s.put(this.k('schedSyn'), { at, created: now }); await this.wake(at); return json({ ok: true, scheduledAt: at, kill: await this.killState() }); }
    return json({ ok: true, ...(await this.syntheticPost(now)), kill: await this.killState() });
  }
  // Post one scripted release now and run the real poll on it. Returns what the engine detected from THIS run only.
  // V4.3.2 phase 2 automation: every synthetic release runs on an ISOLATED, fresh engine state (staging synthetic source
  // only), so each one is an independent episode without the 20-minute quiet wait. The engine code and candidate A are
  // unchanged; only this staging test fixture's stored engine state is reset. Set opts.keepState to replay into the
  // existing state (the duplicate-replay test).
  async syntheticPost(now, opts = {}) {
    const syn = (await this.s.get(this.k('syn'))) || { msgs: [], runs: 0, lastAt: 0 };
    if (!((await this.s.get(this.k('cursors'))) || {})[SYN_CHAN]) { await this.migrate(); await this.poll(); }   // set the read position first
    if (!opts.keepState && this.synthetic()) await this.s.put(this.k('eng'), newState());
    const run = syn.runs + 1, base = BigInt(now) << 22n;
    const script = opts.incoming ? [['site is so slow', 'a', -8000], ['store is slowww', 'b', -6000], ['scotty site slow', 'c', -4000], ['go go go', 'd', -2000]]
      : [['drop live', 'a', -8000], ['got it 8444', 'b', -6000], ['drop is live', 'c', -4000], ['got the cover', 'd', -2000]];
    const msgs = script.map(([c, a, dt], i) => ({ id: String(base + BigInt(i + 1)), timestamp: new Date(now + dt).toISOString(), content: c,
      author: { id: `synthetic-${run}-${a}`, username: `synthetic ${a}` } }));
    await this.s.put(this.k('syn'), { ...syn, msgs: [...syn.msgs, ...msgs].slice(-40), runs: run, lastAt: now });
    if (opts.incoming) this._silentRun = true;
    const r = await this.poll().catch(e => String(e && e.message || e)).finally(() => { this._silentRun = false; });
    await this.wake(Date.now() + 100);
    const detected = ((await this.s.get(this.k('alerts'))) || []).filter(a => a.channel === 'SYNTHETIC-TEST' && a.at >= now - 10000).map(a => ({ id: a.id, rule: a.rule, at: a.at }));
    const kill = await this.killState(), s2 = (await this.s.get(this.k('syn'))) || {};
    await this.s.put(this.k('syn'), { ...s2, log: [...(s2.log || []), { run, postedAt: now, detectedAt: Date.now(), detected: detected.map(d => d.id), killOn: kill.on }].slice(-50) });
    return { run, detected, poll: typeof r === 'string' ? r : 'ok' };
  }
  // ---------- Automated phase-2 test plan (staging synthetic source only) ----------
  // One start, about 7 minutes, no taps: a detected release with reminders and a simulated tap; a duplicate the PHONE must
  // block; a replayed Discord batch the SERVER must ignore; a release while the kill switch is on that must expire unsent;
  // an already-expired alert the PHONE must block; a final release. Every step and every phone receipt is recorded.
  async testPlan(req) {
    if (!this.synthetic()) return json({ error: 'Test plans run only on staging with the synthetic source.' }, 409);
    const plan = await this.s.get(this.k('plan'));
    if (req.method !== 'POST') return json({ plan: plan || null });
    const b = await req.json().catch(() => ({}));
    if (b.abort === true) { if (plan && !plan.done) await this.finishPlan(plan, 'aborted by owner'); return json({ ok: true }); }
    if (b.start !== true) return json({ error: 'POST {"start":true} or {"abort":true}' }, 400);
    if (plan && !plan.done) return json({ error: 'A test plan is already running.', plan }, 409);
    if (this.cfg().dispatch !== 'on') return json({ error: 'Owner alerts must be on (staging-deploy-owner-alerts) for the test plan.' }, 409);
    const d = b.delayS == null ? 60 : Number(b.delayS);
    if (!Number.isInteger(d) || d < 0 || d > 1800) return json({ error: 'delayS must be 0 to 1800' }, 400);
    const t0 = Date.now() + d * 1000, steps = PLAN_STEPS.map(([off, k, label]) => ({ at: t0 + off, k, label, done: false }));
    const np = { id: 'plan-' + t0, start: t0, steps, done: false, notes: [] };
    await this.s.put(this.k('plan'), np); await this.wake(t0);
    return json({ ok: true, plan: np });
  }
  async planNote(kind, text) { const p = await this.s.get(this.k('plan')); if (!p) return; p.notes = [...(p.notes || []), { at: Date.now(), kind, text }].slice(-30); await this.s.put(this.k('plan'), p); }
  async finishPlan(plan, why) {
    const k = await this.s.get(this.k('kill'));
    if (k && k.on && k.by === 'testplan') await this.s.put(this.k('kill'), { on: false, at: Date.now(), by: 'testplan' });   // never leave our kill on
    plan.done = true; plan.finishedAt = Date.now(); plan.outcome = why; await this.s.put(this.k('plan'), plan);
  }
  async runPlan() {
    let plan = await this.s.get(this.k('plan'));
    if (!plan || plan.done) return null;
    if (!this.synthetic() || this.cfg().dispatch !== 'on') { await this.finishPlan(plan, 'stopped: not staging owner-alerts mode'); return null; }
    const ownerKill = await this.s.get(this.k('kill'));
    if (ownerKill && ownerKill.on && ownerKill.by !== 'testplan') { await this.finishPlan(plan, 'stopped: the owner kill switch is on'); return null; }
    for (const st of plan.steps) {
      if (st.done) continue;
      if (Date.now() < st.at) return st.at;
      st.done = true; st.ranAt = Date.now();
      try { st.result = await this.planStep(st, plan); } catch (e) { st.result = { error: String(e && e.message || e).slice(0, 120) }; }
      plan = { ...(await this.s.get(this.k('plan'))), steps: plan.steps };
      await this.s.put(this.k('plan'), plan);
      await this.dispatch().catch(() => null);
    }
    await this.finishPlan(plan, 'completed');
    return null;
  }
  async planStep(st, plan) {
    const now = Date.now(), find = k => plan.steps.find(x => x.k === k && x.result);
    switch (st.k) {
      case 'release': { const r = await this.syntheticPost(now); return { detected: r.detected.map(d => d.id), killOn: (await this.killState()).on }; }
      case 'pruneStale': {
        const sends = ((await this.s.get(this.k('sends'))) || []).filter(x => x.at >= plan.start), rc = ((await this.s.get(this.k('receipts'))) || []).filter(x => x.receivedAt >= plan.start);
        const stats = {}; for (const x of sends) { const d = stats[x.dev] = stats[x.dev] || { accepted: 0, receipts: 0 }; if (x.result === 'accepted') d.accepted++; }
        for (const x of rc) if (x.dev && stats[x.dev]) stats[x.dev].receipts++;
        const active = Object.keys(stats).filter(d => stats[d].receipts > 0), stale = Object.keys(stats).filter(d => stats[d].accepted >= 3 && stats[d].receipts === 0);
        if (!active.length || !stale.length) return { removed: [], active, stats };
        const removed = await this.tx(async t => { const subs = (await t.get('subs')) || [], gone = subs.filter(x => x.owner && stale.includes(devId(x.endpoint))); await t.put('subs', subs.filter(x => !gone.includes(x))); return gone.map(x => devId(x.endpoint)); });
        return { removed, active, stats };
      }
      case 'ackFallback': {
        const rel = plan.steps.filter(x => x.k === 'release' && x.result && x.result.detected).pop(), ev = rel && rel.result.detected[0];
        const tap = ((await this.s.get(this.k('ackLog'))) || []).find(a => a.event === ev && a.by === 'tap');
        if (tap) return { acked: true, by: 'tap', event: ev, at: tap.at, remindersBeforeAck: tap.reminders };
        const r = await this.planStep({ k: 'ack' }, plan);
        return { ...r, by: r.acked ? 'plan (no real tap)' : null, event: ev };
      }
      case 'ack': {
        const pend = await this.s.get(this.k('pending')), rel = plan.steps.filter(x => x.k === 'release' && x.result && x.result.detected).pop();
        if (!pend || !rel || !rel.result.detected.includes(pend.event)) return { acked: false, why: 'no reminders running for the last release' };
        await this.tx(async t => { const acks = ((await t.get(this.k('acks'))) || []).filter(x => x !== pend.event); acks.unshift(pend.event); await t.put(this.k('acks'), acks.slice(0, KEEP_ACKS)); await t.delete(this.k('pending'));
          await t.put(this.k('ackLog'), [{ event: pend.event, at: Date.now(), by: 'plan', reminders: pend.n }, ...((await t.get(this.k('ackLog'))) || [])].slice(0, KEEP_ACKS)); });
        return { acked: true, by: 'plan', event: pend.event, remindersBeforeAck: pend.n };
      }
      case 'dupFirst': case 'dupSecond': {
        const eid = 'probe-dup:' + plan.start;
        await this.enqueue({ id: st.k === 'dupFirst' ? eid : eid + ':again', eid, kind: 'test', level: 'test', title: '🧪 Staging test: duplicate check', body: 'You should see this once, then a "duplicate blocked" notice.',
          url: '/#watch', audience: 'owner', expires: now + 60000, probe: st.k === 'dupSecond' ? 'duplicate' : undefined });
        return { eid };
      }
      case 'replay': {
        const syn = (await this.s.get(this.k('syn'))) || {}, r1 = find('release');
        const run = r1 && (syn.log || []).find(l => l.detected.some(id => r1.result.detected.includes(id)));
        const msgs = run ? (syn.msgs || []).filter(m => m.author && m.author.id.startsWith(`synthetic-${run.run}-`)) : [];
        if (!msgs.length) return { replayed: 0 };
        const before = ((await this.s.get(this.k('alerts'))) || []).length;
        await this.tx(async t => { const c = (await t.get(this.k('cursors'))) || {}; c[SYN_CHAN] = String(BigInt(msgs[0].id) - 1n); await t.put(this.k('cursors'), c); });
        await this.poll().catch(() => null);
        return { replayed: msgs.length, newAlerts: ((await this.s.get(this.k('alerts'))) || []).length - before };
      }
      case 'killOn': await this.s.put(this.k('kill'), { on: true, at: now, by: 'testplan' }); return { kill: true };
      case 'killOff': { const k = await this.s.get(this.k('kill')); if (k && k.by === 'testplan') await this.s.put(this.k('kill'), { on: false, at: now, by: 'testplan' }); return { kill: false }; }
      case 'expiredProbe':
        await this.enqueue({ id: 'probe-exp:' + plan.start, kind: 'test', level: 'test', title: '🧪 Staging test: expiry check', body: 'This alert was already expired.', url: '/#watch',
          audience: 'owner', expires: now + 60000, probe: 'expired' });
        return { eid: 'probe-exp:' + plan.start };
      default: return { ok: true };
    }
  }
  async scheduledSynthetic() {
    const st = await this.s.get(this.k('schedSyn')); if (!st) return null;
    const now = Date.now(); if (now < st.at) return st.at;
    await this.s.delete(this.k('schedSyn'));
    if (this.synthetic()) await this.syntheticPost(now);
    return now + 50;
  }
  // Phase 2 results (owner only): per alert, when the release was posted, detected, first sent, and DISPLAYED on the phone
  // (device receipt, clock-corrected). No endpoints, keys or account data.
  async results() {
    const [rc0, syn, journal, outbox, alerts, plan, rids, sends0, ackLog0, subs0] = await Promise.all(['receipts', 'syn', 'journal', 'outbox', 'alerts', 'plan', 'rids', 'sends', 'ackLog'].map(n => this.s.get(this.k(n))).concat([this.s.get('subs')]));
    const rc = rc0 || [], sendsAll = sends0 || [], ackLog = ackLog0 || [], subs = subs0 || [];
    const items = [...(journal || []), ...(outbox || [])], log = (syn && syn.log) || [];
    const sentBy = {}; for (const r of rids || []) (sentBy[r.eid] = sentBy[r.eid] || []).push(r);
    const eids = new Set([...Object.keys(sentBy), ...sendsAll.map(x => x.eid), ...(alerts || []).filter(a => a.channel === 'SYNTHETIC-TEST').map(a => a.id)]);
    const med = a => { const x = a.filter(v => v != null).sort((p, q) => p - q); return x.length ? x[x.length >> 1] : null; };
    const events = [...eids].map(eid => {
      const list = rc.filter(x => x.eid === eid), its = items.filter(i => (i.eid || i.id) === eid), run = log.find(l => l.detected.includes(eid)) || null;
      const shown = list.filter(x => (x.outcome || 'shown') === 'shown'), firsts = shown.filter(x => (x.rep || 1) === 1);
      const first = firsts.slice().sort((a, b) => (a.shownAtServer || a.receivedAt) - (b.shownAtServer || b.receivedAt))[0] || null;
      const firstShownAt = first && first.shownAtServer || null, regs = sentBy[eid] || [], sends = sendsAll.filter(x => x.eid === eid);
      const firstSends = sends.filter(x => x.rep === 1), remSends = sends.filter(x => x.rep > 1);
      const accepted = its.reduce((n, i) => n + (i.counts ? (i.counts.accepted || 0) : Object.values(i.del || {}).filter(d => d.state === 'accepted').length), 0);
      const ack = ackLog.find(a => a.event === eid) || null;
      const reminderTimings = shown.filter(x => (x.rep || 1) > 1).map(x => ({ rep: x.rep, dev: x.dev || null, sendToShownMs: x.shownAtServer && x.sentRep === x.rep ? x.shownAtServer - x.sentAt : null })).sort((p, q) => p.rep - q.rep);
      const byDev = {}; for (const x of sends) { const d = byDev[x.dev] = byDev[x.dev] || { sent: 0, accepted: 0, other: {} }; d.sent++; if (x.result === 'accepted') d.accepted++; else d.other[x.result + ' ' + x.status] = (d.other[x.result + ' ' + x.status] || 0) + 1; }
      for (const x of list) { const d = byDev[x.dev || 'unknown'] = byDev[x.dev || 'unknown'] || { sent: 0, accepted: 0, other: {} }; d.receipts = (d.receipts || 0) + 1; }
      return { eid, kind: (regs[0] || list[0] || {}).kind || (run ? 'live' : null), test: !!(regs[0] || {}).test, probe: (regs.find(x => x.probe) || {}).probe || null,
        postedAt: run ? run.postedAt : null, detectedAt: run ? run.detectedAt : (its[0] && its[0].created) || null, killOnAtDetection: run ? run.killOn : null,
        // Layer 1: provider. Every send (first and each reminder, each device) with its own status.
        providerRequests: sends.length || regs.length, providerAccepted: sends.length ? sends.filter(x => x.result === 'accepted').length : accepted,
        firstSends: { requests: firstSends.length, accepted: firstSends.filter(x => x.result === 'accepted').length }, reminderSends: { requests: remSends.length, accepted: remSends.filter(x => x.result === 'accepted').length },
        notAccepted: sends.filter(x => x.result !== 'accepted').map(x => ({ rep: x.rep, dev: x.dev, status: x.status, result: x.result, at: x.at })),
        expiredUnsent: its.some(i => i.counts ? (i.counts.expired || 0) > 0 && !accepted : false),
        // Layer 2: the phone's service worker reported back (shown, or deliberately blocked).
        swReceipts: list.length, swBlocked: list.filter(x => x.outcome && x.outcome !== 'shown').map(x => x.outcome),
        // Layer 3: displayed (clock-corrected) and then found in Notification Center; open = banners of this event on screen after it.
        firstSentAt: firstSends.length ? Math.min(...firstSends.map(x => x.at)) : regs.length ? Math.min(...regs.map(x => x.sentAt)) : null, firstShownAt,
        listedInNotificationCenter: first ? first.listed : null, maxOpenBanners: list.some(x => x.open != null) ? Math.max(...list.filter(x => x.open != null).map(x => x.open)) : null,
        clockSuspect: !!(first && first.clockSuspect), sw: first ? first.sw : null,
        detectToShownMs: firstShownAt && run ? firstShownAt - run.detectedAt : null, postToShownMs: firstShownAt && run ? firstShownAt - run.postedAt : null,
        sendToShownMs: firstShownAt && first ? firstShownAt - first.sentAt : null,
        firstDisplays: firsts.length, reminderDisplays: shown.filter(x => (x.rep || 1) > 1).map(x => x.rep).sort((a, b) => a - b), reminderTimings,
        medianReminderSendToShownMs: med(reminderTimings.map(x => x.sendToShownMs)),
        ack: ack ? { by: ack.by, at: ack.at, remindersBeforeAck: ack.reminders, reminderSendsStartedAfterAck: remSends.filter(x => x.at > ack.at).length } : null, byDevice: byDev };
    }).sort((a, b) => (a.firstSentAt || a.detectedAt || 0) - (b.firstSentAt || b.detectedAt || 0));
    // Devices (pseudonyms only): which registrations actually report back. One that is accepted but never reports is likely stale.
    const devs = {};
    for (const x of subs.filter(x => x.owner)) devs[devId(x.endpoint)] = { dev: devId(x.endpoint), registered: true, added: x.added || null, name: x.name || null, service: (() => { try { const h = new URL(x.endpoint).hostname; return /apple\.com$/.test(h) ? 'apple' : /googleapis\.com$/.test(h) ? 'google' : /mozilla\.com$/.test(h) ? 'mozilla' : 'other'; } catch (_) { return null; } })() };
    for (const x of sendsAll) { const d = devs[x.dev] = devs[x.dev] || { dev: x.dev, registered: false }; d.sends = (d.sends || 0) + 1; if (x.result === 'accepted') d.accepted = (d.accepted || 0) + 1; d.lastSendAt = Math.max(d.lastSendAt || 0, x.at); }
    for (const x of rc) if (x.dev) { const d = devs[x.dev] = devs[x.dev] || { dev: x.dev, registered: false }; d.receipts = (d.receipts || 0) + 1; d.lastReceiptAt = Math.max(d.lastReceiptAt || 0, x.receivedAt || 0); }
    const devices = Object.values(devs).map(d => ({ ...d, sends: d.sends || 0, accepted: d.accepted || 0, receipts: d.receipts || 0,
      likelyStale: !!(d.registered && (d.accepted || 0) >= 3 && !(d.receipts || 0)) }));
    return { at: Date.now(), version: VERSION, commit: this.env.BUILD_COMMIT || null, deployEnv: this.cfg().deployEnv, mode: this.cfg().mode, dispatch: this.cfg().dispatch,
      repeat: { everyS: this.repeatMs() / 1000, max: this.repeatMax() || 'until tapped or expired' },
      kill: await this.killState(), plan: plan || null, checks: plan ? this.planChecks(plan, events) : null, syntheticRuns: log, events, devices, acks: ackLog.slice(0, 20), taps: ((await this.s.get(this.k('tapLog'))) || []).slice(0, 20),
      timing: { firstDisplayDetectToShownMs: events.filter(e => e.kind === 'live' && e.detectToShownMs != null).map(e => ({ eid: e.eid, ms: e.detectToShownMs })),
        reminderSendToShownMedianMs: med(events.flatMap(e => e.reminderTimings.map(x => x.sendToShownMs))) },
      duplicates: events.filter(e => e.firstDisplays > 1).map(e => e.eid),
      definitions: { providerAccepted: 'Apple push service returned 201 (queued for the phone); counted per send, first and reminders separately', swReceipts: 'the phone\'s service worker reported back (shown, or blocked as duplicate/expired, or superseded by a newer reminder)', firstShownAt: 'the service worker displayed it (clock-corrected)', listedInNotificationCenter: 'after displaying, the service worker found it in Notification Center', maxOpenBanners: 'most banners of this event on screen at once, as counted by the service worker after each display (1 = replaced, not stacked)', visible: 'only the owner can confirm a person saw it' } };
  }
  // The plan's "completed" only means every step ran. These checks say whether each step produced the expected outcome.
  planChecks(plan, events) {
    const rel = plan.steps.filter(x => x.k === 'release').map(x => x.result || {}), ev = i => events.find(e => rel[i] && (rel[i].detected || []).includes(e.eid)) || null;
    const step = k => (plan.steps.find(x => x.k === k) || {}).result || {}, R1 = ev(0), R2 = ev(1), R3 = ev(2);
    const dup = events.find(e => e.eid === 'probe-dup:' + plan.start), exp = events.find(e => e.eid === 'probe-exp:' + plan.start);
    const one = e => e && e.maxOpenBanners != null ? e.maxOpenBanners <= 1 : null;
    const c = [
      ['R1 detected and displayed once', !!(R1 && R1.firstDisplays === 1)],
      ['R1 reminders stopped after the simulated tap (no reminder send started after it)', !!(R1 && R1.ack && R1.ack.reminderSendsStartedAfterAck === 0)],
      ['R1 one banner on screen at a time', one(R1)],
      ['duplicate: first copy shown once, second blocked by the phone', !!(dup && dup.firstDisplays === 1 && dup.swBlocked.includes('duplicate'))],
      ['replay: no new alert', step('replay').newAlerts === 0],
      ['R2 (kill switch on): detected, never sent, never shown', !!(R2 && R2.killOnAtDetection === true && R2.providerRequests === 0 && R2.firstDisplays === 0)],
      ['expired probe: blocked by the phone, not shown', !!(exp && exp.firstDisplays === 0 && exp.swBlocked.includes('expired'))],
      ['R3 detected and displayed once', !!(R3 && R3.firstDisplays === 1)],
      ['R3 stopped by YOUR real tap', !!(R3 && R3.ack && R3.ack.by === 'tap')],
      ['R3 no reminder send started after the tap', !!(R3 && R3.ack && R3.ack.reminderSendsStartedAfterAck === 0)],
      ['R3 one banner on screen at a time', one(R3)],
      ['plan finished and its own kill switch was restored', !!(plan.done && plan.outcome === 'completed')],
    ].map(([name, pass]) => ({ name, pass }));
    return { passed: c.filter(x => x.pass === true).length, failed: c.filter(x => x.pass === false).map(x => x.name), unknown: c.filter(x => x.pass === null).map(x => x.name), list: c };
  }
  async killState(t) {
    const k = (await (t || this.s).get(this.k('kill'))) || { on: false };
    const cfg = this.cfg();
    if (!cfg.ok) return { on: true, source: 'configuration invalid: ' + cfg.errors.join('; ') };      // fail closed
    if (cfg.dispatch !== 'on') return { on: true, source: cfg.dispatch === 'off' ? 'DISPATCH_ENABLED=0' : 'DISPATCH_ENABLED not set (only an exact "1" allows sending)' };
    return { on: !!k.on, source: k.on ? 'owner' : '', at: k.at || null };
  }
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
      const nv = { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: b64u(new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey))) };
      v = await this.tx(async t => { const cur = await t.get('vapid'); if (cur) return cur; await t.put('vapid', nv); return nv; });
    }
    return v;
  }
  // The server-side delivery ceiling (R4-5) comes first: in owner-only mode a member device is refused here, at planning,
  // at claim time (attempt) and at sweep, whatever the device's history or the UI says.
  // v4.4 (Dec 9): cat = the release category of a genuine member release ('merch' Club Cameron drops, 'lottery' Wednesday
  // Gallery drawings). The device's ACCOUNT preference decides, on the server, for every device of that account (the
  // owner's own devices included). Owner-only items (tests, drills, warnings, monitor notices) carry no category and
  // are never filtered. Preferences never subscribe anyone: only registered devices are ever targets.
  allowed(sub, users, audience, killExempt, mode = this.cfg().mode, cat = null) {
    if (!modeAllows(mode, sub, audience, killExempt)) return false;
    if (cat && audience === 'members' && !wantsCategory(sub.user ? users[sub.user] : null, cat)) return false;
    if (sub.owner) return true;
    if (audience === 'owner') return false;
    if (!sub.user) return false;
    const u = users[sub.user];
    return !!(u && u.status === 'approved' && hasVault(u));
  }
  subKey(s) { return 'wp:' + (s.id || s.endpoint.slice(-24)); }
  // Release history for the Vault (v4.4): merchandise releases from the merger (with the products the store monitor
  // recorded) and Wednesday lottery drawings (lottery.js), newest first. Real releases only (tests live elsewhere).
  async releaseHistory() {
    const [merge, lots] = await Promise.all([this.s.get(this.k('merge')), this.s.get(this.k('lotteries'))]);
    const rels = mergeReport(merge).filter(r => r.deliveredBy).slice(0, 20);
    const ids = [...new Set(rels.flatMap(r => r.productIds || []))].slice(0, 60);
    const prods = Object.fromEntries((await Promise.all(ids.map(id => this.s.get(this.k('prod:' + id))))).filter(Boolean).map(p => [p.id, p]));
    const merch = rels.map(r => ({ id: r.releaseId, category: 'merch', at: Math.min(...[r.directAt, r.discordAt].filter(x => x != null)), source: r.deliveredBy,
      products: (r.productIds || []).map(id => prods[id]).filter(Boolean).map(p => ({ id: p.id, name: p.name, price: p.price, url: p.url, image: p.image || null, state: p.state })) }));
    const lot = lotteryRows(lots).map(l => ({ ...l, at: l.openedAt || l.upcomingAt || l.detectedAt }));
    return [...lot, ...merch].sort((a, b) => b.at - a.at).slice(0, 40);
  }
  // The devices an item may go to right now: [{ key, sub }] (web push only; ntfy retired Dec 9, 2026), and the allowed devices whose endpoint is invalid.
  // V4.3.1 capacity gate: member devices that may receive alerts (approved account with Vault access).
  memberDevices(subs, users) { return subs.filter(x => !x.owner && x.user && (() => { const u = users[x.user]; return !!(u && u.status === 'approved' && hasVault(u)); })()).length; }
  // The mode in force right now: members mode is held at owner-only (all members, loudly, never a silent subset) while
  // more member devices are registered than the capacity allows.
  modeNow(subs, users) {
    const c = this.cfg();
    if (c.mode === 'members' && this.memberDevices(subs, users) > c.memberCap) return 'owner';
    return c.mode;
  }
  targetsFor(item, subs, users) {
    const ok = [], invalid = [], mode = this.modeNow(subs, users);
    for (const s of subs) {
      if (!this.allowed(s, users, item.audience, item.killExempt, mode, item.cat)) continue;
      if (item.killExempt === 'owner-test' && !s.owner) continue;
      if (item.only && this.subKey(s) !== item.only) continue;                                 // self-test: this one device
      (validEndpoint(s.endpoint) ? ok : invalid).push({ key: this.subKey(s), sub: s });
    }
    return { ok, invalid };
  }
  enqueue(item) {
    if (this.shadow()) return Promise.reject(new Error('shadow: nothing can be queued'));
    return this.tx(async t => {
      const outbox = (await t.get(this.k('outbox'))) || [];
      if (!outbox.some(o => o.id === item.id)) outbox.push({ del: {}, created: Date.now(), at: Date.now(), ...item });
      await t.put(this.k('outbox'), outbox);
    });
  }
  dispatch() {
    if (this.shadow()) return Promise.resolve(null);
    return this.lock('dispatch', () => this.dispatchOnce());
  }
  deadline() { return Number(this.env.SEND_DEADLINE_MS) || SEND_DEADLINE_MS; }

  // Sweep (one transaction): settle rows that can no longer be sent, close finished items into the journal.
  // Returns the earliest time something becomes due again.
  sweep() {
    return this.tx(async t => {
      const now = Date.now();
      const outbox = (await t.get(this.k('outbox'))) || [];
      if (!outbox.length) return { next: null, changed: false };
      const subs = (await t.get('subs')) || [], users = (await t.get('users')) || {};
      const byKey = new Map(subs.map(s => [this.subKey(s), s]));
      let next = null; const at = x => { next = next == null ? x : Math.min(next, x); };
      for (const item of outbox) {
        const { ok, invalid } = this.targetsFor(item, subs, users);
        for (const tg of invalid) { const d = item.del[tg.key] || { tries: 0 }; if (!FINAL.has(d.state) && d.state !== 'sending') item.del[tg.key] = { ...d, state: 'refused', why: 'invalid endpoint' }; }
        const okKeys = new Set(ok.map(x => x.key));
        for (const [key, d] of Object.entries(item.del)) {
          if (FINAL.has(d.state)) continue;
          const exists = byKey.has(key);                                     // a leftover 'ntfy' entry from before retirement ends as removed
          if (d.state === 'sending') {
            if (now < d.lease) { at(d.lease); continue; }
            d.state = 'uncertain'; d.uncertainAt = now;                       // attempt never reported back
          }
          if (!exists) { d.state = 'removed'; continue; }
          if (!okKeys.has(key)) { d.state = 'refused'; d.why = 'not allowed at send time'; continue; }
          if (now >= item.expires) { d.state = d.state === 'uncertain' ? 'uncertain-final' : 'expired'; continue; }
          if (item.superseded) { d.state = 'superseded'; continue; }
          if (d.state === 'uncertain' && d.resent) { d.state = 'uncertain-final'; continue; }
          at(d.state === 'pending' && d.next > now ? d.next : now);
        }
        for (const tg of ok) if (!item.del[tg.key]) {
          if (now >= item.expires) item.del[tg.key] = { state: 'expired', tries: 0 };
          else if (item.superseded) item.del[tg.key] = { state: 'superseded', tries: 0 };
        }
        const rows = Object.values(item.del);
        const allTargetsSettled = ok.every(tg => item.del[tg.key] && FINAL.has(item.del[tg.key].state));
        item.done = rows.every(d => FINAL.has(d.state)) && (allTargetsSettled || now >= item.expires || !!item.superseded);
      }
      const done = outbox.filter(o => o.done);
      if (!done.length) { await t.put(this.k('outbox'), outbox); return { next, changed: true }; }
      await this.closeItems(t, outbox, done, now);
      return { next, changed: true };
    });
  }
  // Inside a transaction: move finished items to the journal (same write as the outbox change).
  async closeItems(t, outbox, done, now) {
    const journal = (await t.get(this.k('journal'))) || [], outcomes = (await t.get(this.k('outcomes'))) || {};
    for (const o of done) {
      const c = {}; let resent = 0;
      for (const d of Object.values(o.del)) { c[d.state] = (c[d.state] || 0) + 1; outcomes[d.state] = (outcomes[d.state] || 0) + 1; if (d.resent) resent++; }
      journal.unshift({ id: o.id, kind: o.kind, audience: o.audience, observed: o.at, created: o.created, expires: o.expires, finished: now, counts: c, resent, superseded: o.superseded || null, killExempt: o.killExempt || null });
    }
    await t.put({ [this.k('outbox')]: outbox.filter(o => !o.done), [this.k('journal')]: journal.slice(0, KEEP_JOURNAL), [this.k('outcomes')]: outcomes });
  }

  async dispatchOnce() {
    const sw = await this.sweep();
    if (!sw.changed) return null;
    // Plan from a read-only snapshot; every send is re-checked and claimed in its own transaction at send time.
    const outbox = (await this.s.get(this.k('outbox'))) || [];
    const subs = (await this.s.get('subs')) || [], users = (await this.s.get('users')) || {};
    const kill = await this.killState(), now = Date.now(), jobs = [];
    for (const item of outbox) {
      if (item.superseded || now >= item.expires) continue;
      if (kill.on && item.killExempt !== 'owner-test') continue;
      for (const tg of this.targetsFor(item, subs, users).ok) {
        const d = item.del[tg.key];
        if (!d || (d.state === 'pending' && !(d.next > now)) || (d.state === 'uncertain' && !d.resent))
          jobs.push({ id: item.id, key: tg.key, endpoint: tg.sub ? tg.sub.endpoint : null, owner: !!(tg.sub && tg.sub.owner), live: item.kind === 'live', expires: item.expires });
      }
    }
    // V4.3 (R4-3): one bounded SLICE. Most urgent first (owner devices, LIVE, soonest expiry); the slice stops STARTING sends
    // after DELIVERY_SLICE_MS or SLICE_SENDS requests, and the rest wait for the follow-up wake-up a moment later.
    jobs.sort((a, b) => (b.owner - a.owner) || (b.live - a.live) || (a.expires - b.expires));
    const sliceEnd = now + (Number(this.env.DELIVERY_SLICE_MS) || DELIVERY_SLICE_MS), maxSends = Number(this.env.SLICE_SENDS) || SLICE_SENDS;
    let started = 0, held = 0;
    const v = jobs.length ? await this.vapid() : null;
    await pool(jobs, Number(this.env.SEND_CONCURRENCY) || SEND_CONCURRENCY, async j => {
      if (Date.now() >= sliceEnd || started >= maxSends) { held++; return; }
      started++;
      await this.attempt(j, v);
    });
    const after = await this.sweep();
    await this.tx(async t => {
      const l = (await t.get(this.k('live'))) || {};
      await t.put(this.k('live'), { ...l, dispatchAt: Date.now(), dispatchSent: started, dispatchHeld: held, slices: (l.slices || 0) + 1, sliceMaxMs: Math.max(l.sliceMaxMs || 0, Date.now() - now) });
    });
    const rest = (await this.s.get(this.k('outbox'))) || [];
    if (held) return Date.now() + 100;                                                     // more to send: come back at once
    return rest.length ? Math.max(after.next || Date.now() + 5000, Date.now() + 250) : null;
  }

  // One device, one attempt: claim (tx) -> request with deadline -> fenced finalize (tx).
  async attempt(j, v) {
    const claim = await this.tx(async t => {
      const now = Date.now();
      const outbox = (await t.get(this.k('outbox'))) || [], item = outbox.find(o => o.id === j.id);
      if (!item || item.superseded || now >= item.expires) return null;
      const kill = await this.killState(t);
      if (kill.on && item.killExempt !== 'owner-test') return null;
      let sub = null;
      {
        const subs = (await t.get('subs')) || [], users = (await t.get('users')) || {};
        sub = subs.find(s => this.subKey(s) === j.key);
        if (!sub || sub.endpoint !== j.endpoint || !validEndpoint(sub.endpoint) || !this.allowed(sub, users, item.audience, item.killExempt, this.modeNow(subs, users), item.cat)) return null;   // identity + permission + mode + capacity + the account's category preference at send time
        if (item.killExempt === 'owner-test' && !sub.owner) return null;
        if (item.only && j.key !== item.only) return null;
      }
      if (!(await lotteryStillOpen(this, t, item, now))) return null;                         // v4.4.1: a closed drawing never sends
      const d = item.del[j.key] = item.del[j.key] || { state: 'pending', tries: 0, next: 0 };
      if (d.state === 'pending') { if (d.next > now) return null; }
      else if (d.state === 'uncertain') { if (d.resent) return null; d.resent = true; }       // ONE resend, same event id
      else return null;                                                                       // sending (someone else) or final
      const att = rid();
      d.state = 'sending'; d.att = att; d.lease = now + this.deadline() + LEASE_MARGIN_MS; d.tries = (d.tries || 0) + 1; d.claimAt = now;
      const puts = { [this.k('outbox')]: outbox };
      let pend = null;
      if (sub && sub.owner && REPEATABLE.has(item.kind)) {
        const acks = (await t.get(this.k('acks'))) || [];
        pend = await t.get(this.k('pending'));
        if (acks.includes(item.id) || this.env.OWNER_REPEATS === 'off') pend = null;          // acknowledged, or reminders off (GPT final review: production until the iPhone check)
        else if (!(pend && pend.event === item.id) && !(pend && pend.expires > now && pend.kind === 'live' && item.kind !== 'live')) {
          pend = { id: rid(), event: item.id, kind: item.kind, episode: item.episode, payload: { title: item.title, body: item.body, level: item.level, url: '/#watch', link: item.link },
            start: now, expires: item.expires, next: now + this.repeatMs(), n: 1, rid: att };      // rid: reminder receipts count per reminder number
          puts[this.k('pending')] = pend;
        }
        if (pend && pend.event !== item.id) pend = null;
      }
      // V4.3 (R4-6): EVERY owner send registers its receipt id (tests, info and alerts alike), whether or not it repeats.
      if (sub && sub.owner) {
        const rids = (await t.get(this.k('rids'))) || [];
        rids.unshift({ rid: att, eid: item.eid || item.id, sentAt: now, kind: item.kind, test: item.kind === 'test' || !!item.killExempt, probe: item.probe || null, dev: devId(sub.endpoint), rep: 1 });
        puts[this.k('rids')] = rids.slice(0, KEEP_RECEIPTS);
      }
      // Queue age at claim (R4-3 metric): how long the item waited between being queued and this send starting.
      const live = (await t.get(this.k('live'))) || {};
      const qa = now - (item.created || now);
      puts[this.k('live')] = { ...live, queueAgeLastMs: qa, queueAgeMaxMs: Math.max(live.queueAgeMaxMs || 0, qa) };
      await t.put(puts);
      return { item: { ...item, del: undefined }, sub, att, pend };
    });
    if (!claim) return;
    const res = await this.sendOne(claim.item, { key: j.key, sub: claim.sub, att: claim.att }, v, claim.pend);
    await this.tx(async t => {
      const now = Date.now();
      const outbox = (await t.get(this.k('outbox'))) || [], item = outbox.find(o => o.id === j.id);
      if (!item) return;
      const d = item.del[j.key];
      if (!d || d.att !== claim.att || d.state !== 'sending') return;                        // fenced: a newer attempt or sweep owns the row
      d.last = res.status; d.at = now; delete d.lease;
      const puts = {};
      if (claim.sub && claim.sub.owner) puts[this.k('sends')] = [{ at: d.claimAt, done: now, eid: item.eid || item.id, item: item.id, rep: 1, dev: devId(claim.sub.endpoint), rid: claim.att, status: res.status, try: d.tries,
        result: res.expired ? 'expired' : res.status >= 200 && res.status < 300 ? 'accepted' : res.status === 0 ? 'no answer' : 'refused' }, ...((await t.get(this.k('sends'))) || [])].slice(0, KEEP_SENDS);
      if (res.expired) d.state = 'expired';
      else if (res.status >= 200 && res.status < 300) d.state = 'accepted';
      else if (res.status === 404 || res.status === 410) {
        d.state = 'gone';
        const subs = (await t.get('subs')) || [];
        if (claim.sub && subs.some(s => s.endpoint === claim.sub.endpoint)) puts.subs = subs.filter(s => s.endpoint !== claim.sub.endpoint);
      }
      else if (res.status === 0) d.state = d.resent ? 'uncertain-final' : 'uncertain';           // thrown or timed out: acceptance unknown
      else if (res.status === 429 || res.status >= 500) {                                        // definite non-acceptance: retry
        const wait = Math.max(RETRY_MS[Math.min(d.tries - 1, RETRY_MS.length - 1)], res.retryAfterMs || 0);
        if (d.tries > RETRY_MS.length) d.state = 'failed';
        else if (now + wait >= item.expires) d.state = 'expired';
        else { d.state = 'pending'; d.next = now + wait; }
      } else d.state = 'failed';
      // If this settles the item, close it in the SAME write (outcome and journal are atomic together).
      const subs = puts.subs || (await t.get('subs')) || [], users = (await t.get('users')) || {};
      const { ok } = this.targetsFor(item, subs, users);
      const rows = Object.values(item.del);
      item.done = rows.every(x => FINAL.has(x.state)) && ok.every(tg => item.del[tg.key] && FINAL.has(item.del[tg.key].state));
      if (item.done) { if (puts.subs) await t.put('subs', puts.subs); await this.closeItems(t, outbox, [item], now); return; }
      await t.put({ ...puts, [this.k('outbox')]: outbox });
    });
  }
  payloadFor(item, tg, pend) {
    const p = { title: item.title, body: item.body, level: item.level, url: item.url || '/#watch', link: item.link, tag: item.eid || item.id, eid: item.eid || item.id, exp: item.expires };
    // Staging test probes (test plan only): a resend under an already-shown event id, or a payload already past its
    // expiry, to exercise the PHONE's duplicate and expiry checks. The phone shows a visible "blocked" notice for them.
    if (item.probe) { p.probe = item.probe; if (item.probe === 'expired') p.exp = Date.now() - 5000; }
    const cfg = this.cfg();                                                       // R4-7: callbacks use the configured origin only
    if (tg.sub && tg.sub.owner && cfg.receiptUrl) Object.assign(p, { rcpt: cfg.receiptUrl, rid: tg.att });
    if (tg.sub && tg.sub.owner && pend && cfg.ackUrl) Object.assign(p, { owner: true, ack: cfg.ackUrl, ackId: pend.id, rep: 1, body: (item.body || '') + ' · Tap to stop' });
    return p;
  }
  repeatPayload(pend, sendRid) {        // event id + repeat ordinal + the event's own absolute expiry (never extended); each reminder send has its own receipt id
    const r = sendRid || pend.rid;
    return { ...pend.payload, ...(r && this.cfg().receiptUrl ? { rcpt: this.cfg().receiptUrl, rid: r } : {}), owner: true, ack: this.cfg().ackUrl, ackId: pend.id, rep: pend.n, tag: pend.event, eid: pend.event, exp: pend.expires,
      body: `(${pend.n}) ` + (pend.payload.body || '') + ' · Tap to stop' };
  }
  // One provider request with a deadline. status 0 = thrown or timed out (acceptance unknown).
  async sendOne(item, tg, v, pend) {
    const now = Date.now();
    if (now >= item.expires) return { status: 0, expired: true };
    const ttl = Math.floor((item.expires - now) / 1000);                                    // never rounded up past expiry
    if (ttl < 1) return { status: 0, expired: true };
    try {
      const f = (u, init) => this.bounded(u, init, this.deadline());
      const r = await sendPush(tg.sub, JSON.stringify(this.payloadFor(item, tg, pend)), v, item.level === 'live' || tg.sub.owner ? 'high' : 'normal', ttl, f);
      return { status: r.status, retryAfterMs: retryAfterHeader(r) };
    } catch (e) { return { status: 0, timeout: String(e && e.message) === 'deadline' }; }
  }
  // Owner repeats: advance the counter in a transaction, then send with deadlines. Bounded by the event's own expiry.
  // V4.3: before EACH device request (after its payload is encrypted) the current pending record, acks, kill switch,
  // delivery mode and expiry are re-read, so a tap, a kill or an expiry stops the remaining sends. A request already
  // in flight cannot be recalled.
  async repeatOwner() {
    if (this.shadow()) return null;
    const killOn = (await this.killState()).on;
    const r = await this.tx(async t => {
      const pend = await t.get(this.k('pending'));
      if (!pend) return null;
      const now = Date.now();
      if (now >= pend.expires || killOn || this.cfg().mode === 'off') { await t.delete(this.k('pending')); return null; }
      if (now < pend.next) return { next: pend.next };
      if (this.repeatMax() && pend.n >= this.repeatMax() + 1) { await t.delete(this.k('pending')); return null; }   // optional cap (OWNER_REPEAT_MAX)
      pend.n++; pend.next = now + this.repeatMs(); await t.put(this.k('pending'), pend);
      return { pend, send: true, next: pend.next };
    });
    if (!r) return null;
    if (r.send) {
      const pend = r.pend;
      if (Math.floor((pend.expires - Date.now()) / 1000) >= 1) {
        const v = await this.vapid();
        const owners = ((await this.s.get('subs')) || []).filter(s => s.owner && validEndpoint(s.endpoint));
        const f = (u, i) => this.bounded(u, i, this.deadline());
        const log = [];                                                                   // GPT phase 2 item 3: every reminder send, per device
        await pool(owners, Number(this.env.SEND_CONCURRENCY) || SEND_CONCURRENCY, async s => {
          const sr = rid(), dev = devId(s.endpoint);
          const body = await encryptPayload(JSON.stringify(this.repeatPayload(pend, sr)), s.keys.p256dh, s.keys.auth), auth = await vapidAuth(s.endpoint, v);
          if (!(await this.stillRepeating(pend))) return;                                 // re-checked after the crypto, right before sending
          const ttl = Math.floor((pend.expires - Date.now()) / 1000);
          if (ttl < 1) return;
          const at = Date.now(), res = await f(s.endpoint, pushInit(body, auth, 'high', ttl)).catch(() => null), status = res ? res.status : 0;
          log.push({ at, done: Date.now(), eid: pend.event, item: pend.event, rep: pend.n, dev, rid: sr, status, try: 1,
            result: status >= 200 && status < 300 ? 'accepted' : status === 0 ? 'no answer' : 'refused' });
        });
        if (log.length) await this.tx(async t => {
          const rids = (await t.get(this.k('rids'))) || [];
          for (const x of log) rids.unshift({ rid: x.rid, eid: x.eid, sentAt: x.at, kind: pend.kind, test: false, probe: null, dev: x.dev, rep: x.rep });
          await t.put({ [this.k('rids')]: rids.slice(0, KEEP_RECEIPTS), [this.k('sends')]: [...log, ...((await t.get(this.k('sends'))) || [])].slice(0, KEEP_SENDS) });
        });
      }
    }
    const pend = await this.s.get(this.k('pending'));
    return pend ? Math.min(pend.next, pend.expires) : null;
  }
  json(d, st) { return json(d, st); }
  ttlLive() { return TTL_MS.live; }
  repeatMs() { const v = Number(this.env.OWNER_REPEAT_S); return Number.isInteger(v) && v >= 10 && v <= 120 ? v * 1000 : OWNER_REPEAT_MS; }
  repeatMax() { const v = Number(this.env.OWNER_REPEAT_MAX); return Number.isInteger(v) && v >= 1 && v <= 50 ? v : 0; }   // 0 = until tapped or expired
  async stillRepeating(pend) {
    const now = Date.now();
    if (now >= pend.expires || this.cfg().mode === 'off' || (await this.killState()).on) return false;
    const [cur, acks] = await Promise.all([this.s.get(this.k('pending')), this.s.get(this.k('acks'))]);
    return !!(cur && cur.id === pend.id && !(acks || []).includes(pend.event));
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
// A fully-read response: json() resolves at once (or rejects if the body was not JSON).
function settled(status, headers, data, bad) {
  return { ok: status >= 200 && status < 300, status, headers: headers || { get: () => null }, data: bad ? undefined : data, badJson: !!bad,
    json: async () => { if (bad) throw new Error('bad json'); return data; } };
}
// Discord rate-limit bucket key: the route with message ids dropped.
const routeOf = p => String(p).split('?')[0].replace(/\/messages\/\d+/, '/messages/:id');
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

async function vapidAuth(endpoint, v) { return `vapid t=${await vapidJwt(endpoint, v)}, k=${v.pub}`; }
function pushInit(body, auth, urgency, ttl) {
  return { method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm', TTL: String(ttl), Urgency: urgency, Authorization: auth } };
}
async function sendPush(sub, text, v, urgency, ttl = 60, f = fetch) {
  const body = await encryptPayload(text, sub.keys.p256dh, sub.keys.auth);
  return f(sub.endpoint, pushInit(body, await vapidAuth(sub.endpoint, v), urgency, ttl));
}
