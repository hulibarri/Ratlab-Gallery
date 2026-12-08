// Combined detection glue for the Watcher Durable Object (Dec 2026). Owner-only staging first.
//  - POST /signal            direct inventory monitor -> one merged notifier (signed: SIGNAL_KEY)
//  - POST /signal/heartbeat  orchestrator status for the owner dashboard (signed: SIGNAL_KEY)
//  - Discord LIVE/incoming from engine A pass through the same merger inside the poll transaction
//  - Discord incoming/LIVE wake the browser monitor through the orchestrator (signed: ORCH_KEY)
//  - /admin/monitor          owner dashboard data + start / stop / reset-breaker / kill relayed to the orchestrator
// Engine A is unchanged. Nothing here sends by itself: alerts go through the existing transactional outbox, kill switch,
// delivery mode (owner-only on staging) and receipts.
import { mergeSignal, emptyMerge, mergeReport } from './merge.js';
import { recordProducts, headline, emailFor, queueEmail, processEmailQueue, STATES } from './products.js';

export const SIGNAL_SKEW_MS = 120000, KEEP_NONCES = 500, KEEP_SIGNALS = 100, KEEP_WAKES = 50, HEARTBEAT_STALE_MS = 3 * 60000, ORCH_TIMEOUT_MS = 4000;
const LEVELS = new Set(['available', 'listed', 'unavailable', 'discovered']);
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');

export function combinedOn(env) { return env.COMBINED_ALERTS === '1'; }
async function hmac(key, ts, body) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(ts + '.' + body)));
}
function sameHex(a, b) { if (typeof a !== 'string' || a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
export async function signedHeaders(key, body, now = Date.now()) { const ts = String(now); return { 'Content-Type': 'application/json', 'X-RL-Ts': ts, 'X-RL-Sig': await hmac(key, ts, body) }; }

// Verify a signed request; returns { ok, body, why }. The nonce (inside the body) is single-use.
async function verify(w, req) {
  const key = w.env.SIGNAL_KEY;
  if (!key || key.length < 32) return { ok: false, st: 503, why: 'signals are not configured (SIGNAL_KEY)' };
  const raw = await req.text(); if (raw.length > 20000) return { ok: false, st: 413, why: 'too large' };
  const ts = req.headers.get('X-RL-Ts') || '', sig = req.headers.get('X-RL-Sig') || '', now = Date.now();
  if (!/^\d{12,14}$/.test(ts) || Math.abs(now - Number(ts)) > SIGNAL_SKEW_MS) return { ok: false, st: 401, why: 'timestamp outside 120 s' };
  if (!sameHex(sig, await hmac(key, ts, raw))) return { ok: false, st: 401, why: 'bad signature' };
  let body; try { body = JSON.parse(raw); } catch (_) { return { ok: false, st: 400, why: 'bad json' }; }
  if (!body || typeof body.nonce !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(body.nonce)) return { ok: false, st: 400, why: 'nonce required' };
  const fresh = await w.tx(async t => {
    const ns = (await t.get(w.k('nonces'))) || [];
    if (ns.some(x => x.n === body.nonce)) return false;
    await t.put(w.k('nonces'), [{ n: body.nonce, at: now }, ...ns.filter(x => now - x.at <= 2 * SIGNAL_SKEW_MS)].slice(0, KEEP_NONCES));
    return true;
  });
  if (!fresh) return { ok: false, st: 409, why: 'replayed nonce' };
  return { ok: true, body, now };
}

const cleanIds = a => (Array.isArray(a) ? a : []).map(x => String(x)).filter(x => /^[A-Za-z0-9_-]{1,40}$/.test(x)).slice(0, 100);
const cleanUrl = u => { try { const x = new URL(String(u)); return x.protocol === 'https:' && /(^|\.)scottycameron\.com$/.test(x.hostname) ? x.href.slice(0, 300) : null; } catch (_) { return null; } };

export async function signalHttp(w, req, p) {
  if (req.method !== 'POST') return w.json({ error: 'POST only' }, 405);
  if (!combinedOn(w.env)) return w.json({ error: 'combined alerts are off (COMBINED_ALERTS)' }, 409);
  const v = await verify(w, req); if (!v.ok) return w.json({ error: v.why }, v.st);
  const b = v.body, now = v.now;
  if (p === '/signal/heartbeat') {
    const keep = ['state', 'session', 'since', 'lastCheckAt', 'checks', 'costMonthUsd', 'runtimeMonthMin', 'capUsd', 'wakesToday', 'nextWindows', 'machine', 'breaker', 'errors', 'history', 'proposals', 'enabled', 'killed', 'schedule'];
    const hb = Object.fromEntries(keep.filter(k => b[k] !== undefined).map(k => [k, b[k]]));
    hb.errors = (Array.isArray(hb.errors) ? hb.errors : []).slice(0, 10).map(e => ({ at: Number(e && e.at) || null, msg: String(e && e.msg || '').slice(0, 200) }));
    hb.nextWindows = (Array.isArray(hb.nextWindows) ? hb.nextWindows : []).slice(0, 10).map(x => ({ start: Number(x.start) || null, end: Number(x.end) || null, date: String(x.date || '').slice(0, 10), reason: String(x.reason || '').slice(0, 60) }));
    const flat = x => Object.fromEntries(Object.entries(x && typeof x === 'object' ? x : {}).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)).slice(0, 10).map(([k, v]) => [k.slice(0, 24), typeof v === 'string' ? v.slice(0, 120) : v]));
    hb.history = (Array.isArray(hb.history) ? hb.history : []).slice(0, 20).map(flat);
    hb.proposals = (Array.isArray(hb.proposals) ? hb.proposals : []).slice(0, 5).map(x => ({ at: Number(x && x.at) || null, text: String(x && (x.text || x.reason) || '').slice(0, 160), window: x && x.window ? String(JSON.stringify(x.window)).slice(0, 80) : null }));
    await w.s.put(w.k('monitor'), { ...hb, receivedAt: now });
    return w.json({ ok: true });
  }
  // /signal
  if (b.v !== 1 || b.source !== 'direct' || !LEVELS.has(b.level)) return w.json({ error: 'v:1, source "direct", level available|listed|unavailable|discovered' }, 400);
  const ids = cleanIds(b.productIds), observedAt = Number(b.observedAt);
  const at = Number.isFinite(observedAt) && observedAt <= now + 5000 && observedAt >= now - 10 * 60000 ? observedAt : now;   // clamp: never trust a far clock
  const products = (Array.isArray(b.products) ? b.products : []).slice(0, 20).map(x => ({ id: String(x && x.id || '').slice(0, 40), name: String(x && x.name || '').slice(0, 80), url: cleanUrl(x && x.url), price: String(x && x.price || '').slice(0, 20), category: String(x && x.category || '').slice(0, 40), state: STATES.has(x && x.state) ? x.state : (b.level === 'available' ? 'available' : b.level === 'unavailable' ? 'unavailable' : 'unknown') })).filter(x => /^[A-Za-z0-9_-]{1,40}$/.test(x.id));
  const sig = { source: 'direct', level: b.level, at, productIds: ids, atStart: b.atStart === true, sweep: b.sweep === true };
  const isTest = b.test === true;
  const prefix = (isTest ? '🧪 TEST · ' : '') + (sig.sweep ? '🔎 Found in a 2-hourly sweep · ' : sig.atStart ? '🟡 Found at monitor start · ' : '');
  const r = await w.tx(async t => {
    const { state, result } = mergeSignal((await t.get(w.k('merge'))) || emptyMerge(), sig, now);
    // Product discovery: permanent history + classification (new product / newly available / restock), one alert per change.
    const events = await recordProducts(w, t, products, at, String(b.path || '').slice(0, 80), { test: isTest });
    const head = events.length ? headline(events) : null;
    if (events.length) { const m = emailFor(events, at, sig.sweep ? 'sweep' : sig.atStart ? 'start' : null); if (isTest) m.subject = ('TEST ' + m.subject).slice(0, 140); await queueEmail(w, t, m); }
    const puts = { [w.k('merge')]: state };
    const log = (await t.get(w.k('signals'))) || [];
    puts[w.k('signals')] = [{ at: now, observedAt: at, level: b.level, ids, atStart: sig.atStart, path: String(b.path || '').slice(0, 80), pageStatus: Number(b.pageStatus) || null, loadMs: Number(b.loadMs) || null,
      session: String((b.monitor && b.monitor.session) || '').slice(0, 40), result }, ...log].slice(0, KEEP_SIGNALS);
    if (result.notify) {
      const outbox = (await t.get(w.k('outbox'))) || [], id = 'direct:' + result.releaseId + ':live';
      const names = products.map(x => x.name).filter(Boolean), link = (products.find(x => x.url) || {}).url || 'https://www.scottycameron.com/store/';
      if (!outbox.some(o => o.id === id)) outbox.push({ id, kind: 'live', level: 'live', del: {}, created: now, at, episode: result.releaseId, release: result.releaseId, source: 'direct',
        title: prefix + (head ? head.title : '🟢 In stock now · Scotty Cameron'),
        body: (head ? head.body : names.length ? names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3}` : '') : `${ids.length} product${ids.length === 1 ? '' : 's'}`) + ' · direct',
        link, url: '/#watch', expires: now + w.ttlLive(), audience: result.ownerOnly ? 'owner' : 'members' });
      puts[w.k('outbox')] = outbox;
    } else if (head && !result.duplicateOf) {
      // Discovery without a release alert (a new product link, or a change the merger records only): owner push now.
      // Not when Discord already alerted this release (no double buzz); the email still carries the product details.
      const outbox = (await t.get(w.k('outbox'))) || [], id = 'disc:' + now + ':' + events.map(e => e.id).join(',').slice(0, 60);
      const link = (events.find(e => e.url) || {}).url || 'https://www.scottycameron.com/store/';
      outbox.push({ id, kind: 'info', level: 'info', del: {}, created: now, at, source: 'direct', title: prefix + head.title, body: head.body,
        link, url: '/#watch', expires: now + 30 * 60000, audience: 'owner' });
      puts[w.k('outbox')] = outbox; result.discovery = true;
    }
    await t.put(puts);
    return { ...result, events };
  });
  if (r.events.length) await processEmailQueue(w).catch(() => null);
  if (r.notify || r.discovery) await w.wake(Date.now() + 50);
  return w.json({ ok: true, releaseId: r.releaseId || null, sent: !!r.notify, discovery: !!r.discovery, events: r.events.map(e => ({ type: e.type, id: e.id })), duplicateOf: r.duplicateOf || null, lagMs: r.lagMs ?? null, recordOnly: !!r.recordOnly, rejected: r.rejected || null });
}

// Inside the poll transaction: Discord LIVE joins the merger. Returns the items to queue and notes for the decision log.
export async function mergeDiscord(w, t, items) {
  if (!combinedOn(w.env)) return { keep: items, notes: [] };
  let state = (await t.get(w.k('merge'))) || emptyMerge();
  const keep = [], notes = [], now = Date.now();
  for (const it of items) {
    if (it.kind !== 'live') { keep.push(it); continue; }
    const m = mergeSignal(state, { source: 'discord', level: 'live', at: it.at, eid: it.id, episode: it.episode }, now); state = m.state;
    if (m.result.notify) keep.push({ ...it, release: m.result.releaseId, source: 'discord' });
    else notes.push({ at: it.at, ch: 'merge', msg: it.id, cls: 'merged', d: `not queued: same release as ${m.result.releaseId}, already alerted by ${m.result.duplicateOf} ${Math.round((m.result.lagMs || 0) / 1000)} s earlier` });
  }
  await t.put(w.k('merge'), state);
  return { keep, notes };
}
// Record Discord incoming (record-only) in the merger log.
export async function recordDiscordIncoming(w, t, list) {
  if (!combinedOn(w.env) || !list.length) return;
  let state = (await t.get(w.k('merge'))) || emptyMerge();
  for (const a of list) state = mergeSignal(state, { source: 'discord', level: 'incoming', at: a.t, eid: a.id }, Date.now()).state;
  await t.put(w.k('merge'), state);
}

async function orch(w, path, payload) {
  const base = w.env.ORCH_URL, key = w.env.ORCH_KEY;
  if (!base || !key) return { ok: false, why: 'browser monitor not connected (ORCH_URL / ORCH_KEY)' };
  let u; try { u = new URL(path, base); if (u.protocol !== 'https:') throw 0; } catch (_) { return { ok: false, why: 'bad ORCH_URL' }; }
  const body = payload ? JSON.stringify({ ...payload, nonce: crypto.randomUUID().replace(/-/g, '') }) : '';
  const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), ORCH_TIMEOUT_MS);
  try {
    const r = await w.egress(u.href, { method: payload ? 'POST' : 'GET', headers: await signedHeaders(key, body), body: payload ? body : undefined, signal: ctl.signal });
    const j = await r.json().catch(() => null);
    return { ok: r.ok, status: r.status, data: j };
  } catch (e) { return { ok: false, why: ctl.signal.aborted ? 'timed out' : 'network error' }; }
  finally { clearTimeout(tm); }
}
// Discord incoming / LIVE -> wake the browser monitor (the orchestrator applies windows and limits). Bounded, logged, never blocks.
export async function wakeMonitor(w, intents) {
  if (!combinedOn(w.env) || !intents.length) return;
  for (const x of intents.slice(0, 3)) {
    const r = await orch(w, '/wake', { reason: 'discord-' + x.kind, eid: x.id, at: x.t });
    const log = (await w.s.get(w.k('wakes'))) || [];
    await w.s.put(w.k('wakes'), [{ at: Date.now(), reason: 'discord-' + x.kind, eid: x.id, ok: !!r.ok, status: r.status || null, why: r.why || null }, ...log].slice(0, KEEP_WAKES));
  }
}

export async function monitorAdmin(w, req) {
  if (req.method === 'POST') {
    const b = await req.json().catch(() => ({}));
    const ACTIONS = ['start', 'stop', 'reset-breaker', 'kill', 'unkill', 'enable', 'disable', 'set-schedule', 'approve-widen'];
    if (!ACTIONS.includes(b.action)) return w.json({ error: 'action: ' + ACTIONS.join(' | ') }, 400);
    const extra = {};
    if (b.action === 'start' && b.minutes != null) { const m = Number(b.minutes); if (!Number.isInteger(m) || m < 5 || m > 180) return w.json({ error: 'minutes 5 to 180' }, 400); extra.minutes = m; }
    if (b.action === 'set-schedule') {
      const skip = (Array.isArray(b.skip) ? b.skip : []).map(String);
      if (skip.length > 60 || !skip.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d))) return w.json({ error: 'skip: up to 60 dates YYYY-MM-DD' }, 400);
      const ex = b.extra && typeof b.extra === 'object' ? b.extra : {};
      if (Object.keys(ex).length > 20 || !Object.entries(ex).every(([d, v]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Array.isArray(v) && v.length === 2 && v.every(x => /^\d{2}:\d{2}$/.test(x)))) return w.json({ error: 'extra: {"YYYY-MM-DD": ["HH:MM","HH:MM"]}' }, 400);
      extra.skip = skip; extra.extra = ex;
    }
    if (b.action === 'approve-widen') { const at = Number(b.proposal); if (!Number.isFinite(at)) return w.json({ error: 'proposal: the "at" of a proposal' }, 400); extra.proposal = at; }
    const r = await orch(w, '/control', { action: b.action, by: 'owner', ...extra });
    const log = (await w.s.get(w.k('controls'))) || [];
    await w.s.put(w.k('controls'), [{ at: Date.now(), action: b.action, ok: !!r.ok, status: r.status || null, why: r.why || null }, ...log].slice(0, 30));
    return w.json({ ok: !!r.ok, status: r.status || null, why: r.why || null, orchestrator: r.data || null }, r.ok ? 200 : 502);
  }
  return w.json(await monitorReport(w, true));
}
export async function monitorReport(w, live) {
  const [hb, merge, signals, wakes, controls, emailLog, emailCfg, emailQueue, index] = await Promise.all(['monitor', 'merge', 'signals', 'wakes', 'controls', 'emailLog', 'emailCfg', 'emailQueue', 'prodIndex'].map(n => w.s.get(w.k(n))));
  const recentIds = (index || []).slice(-40), prods = (await Promise.all(recentIds.map(id => w.s.get(w.k('prod:' + id))))).filter(Boolean)
    .sort((a, b) => (b.stateAt || b.firstSeenAt) - (a.stateAt || a.firstSeenAt)).slice(0, 8).map(p => ({ id: p.id, name: p.name, url: p.url, price: p.price, state: p.state, firstSeenAt: p.firstSeenAt, stateAt: p.stateAt }));
  const now = Date.now(), st = live ? await orch(w, '/status') : null;
  const running = hb && ['starting', 'running'].includes(hb.state);
  return { enabled: combinedOn(w.env), connected: !!(w.env.ORCH_URL && w.env.ORCH_KEY), signalsConfigured: !!(w.env.SIGNAL_KEY && w.env.SIGNAL_KEY.length >= 32),
    heartbeat: hb || null, heartbeatAgeS: hb ? Math.round((now - hb.receivedAt) / 1000) : null, stale: !!(running && now - hb.receivedAt > HEARTBEAT_STALE_MS),
    orchestrator: st ? (st.ok ? st.data : { error: st.why || ('status ' + st.status) }) : null,
    releases: mergeReport(merge).slice(0, 20), signals: (signals || []).slice(0, 20), wakes: (wakes || []).slice(0, 10), controls: (controls || []).slice(0, 10),
    products: { total: (index || []).length, recent: prods },
    email: { configured: !!(emailCfg && emailCfg.to), binding: !!(w.env.EMAIL && w.env.EMAIL.send), from: w.env.EMAIL_FROM || null, queued: (emailQueue || []).length, log: (emailLog || []).slice(0, 10) } };
}
