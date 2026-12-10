// Combined detection glue for the Watcher Durable Object (Dec 2026). Owner-only staging first.
//  - POST /signal            direct inventory monitor -> one merged notifier (signed: SIGNAL_KEY)
//  - POST /signal/heartbeat  orchestrator status for the owner dashboard (signed: SIGNAL_KEY)
//  - Discord LIVE/incoming from engine A pass through the same merger inside the poll transaction
//  - Discord incoming/LIVE wake the browser monitor through the orchestrator (signed: ORCH_KEY)
//  - /admin/monitor          owner dashboard data + start / stop / reset-breaker / kill relayed to the orchestrator
// Engine A is unchanged. Nothing here sends by itself: alerts go through the existing transactional outbox, kill switch,
// delivery mode (owner-only on staging) and receipts.
import { mergeSignal, emptyMerge, mergeReport } from './merge.js';
import { recordProducts, headline, emailFor, queueEmail, processEmailQueue, STATES, normState } from './products.js';
import { recordLottery, isLotteryPath, isLotteryLevel, lotteryRows } from './lottery.js';

export const STALE_SIGNAL_MS = 15 * 60000, SILENT_MS = 20 * 60000, WARN_REPEAT_MS = 6 * 3600000, KEEP_EVENT_IDS = 1000;
export const WARNINGS = { 'denial': 'store denied access, monitor stopped', 'start-failed': 'could not start', 'stop-failed': 'could not stop (it may keep billing)',
  'cap-80': '80% of the monthly cost cap used', 'cap-reached': 'monthly cost cap reached, monitor stopped', 'monitor-silent': 'browser stopped reporting and a restart failed',
  'monitor-crashing': 'browser crashed twice this session, gave up', 'monitor-exited': 'browser stopped early this session (not restarted)', 'fly-unreachable': 'Fly.io unreachable for 5 min (cannot see or stop the machine)',
  'orchestrator-silent': 'monitor went silent' };      // orchestrator-silent is Drop Watch's own 20 min check, never sent by the orchestrator
const HB_WARNINGS = Object.keys(WARNINGS).filter(x => x !== 'orchestrator-silent');
export const SIGNAL_SKEW_MS = 120000, KEEP_NONCES = 500, KEEP_SIGNALS = 100, KEEP_WAKES = 50, HEARTBEAT_STALE_MS = 3 * 60000, ORCH_TIMEOUT_MS = 4000;
const LEVELS = new Set(['available', 'listed', 'unavailable', 'discovered', 'drawing', 'drawing-closed']);   // drawing*: Wednesday Gallery lottery (lottery.js)
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');

export function combinedOn(env) { return env.COMBINED_ALERTS === '1'; }
async function hmacStr(key, msg) {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
// v1: ts.body   v2 (X-RL-V: 2): ts.METHOD.pathname.body  (binds the request to its method and path)
const sigMsg = (v, ts, method, path, body) => v === 2 ? `${ts}.${method}.${path}.${body}` : `${ts}.${body}`;
function sameHex(a, b) { if (typeof a !== 'string' || a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; }
export async function signedHeaders(key, body, now = Date.now(), req = null) {
  const ts = String(now), v = req ? 2 : 1, h = { 'Content-Type': 'application/json', 'X-RL-Ts': ts, 'X-RL-Sig': await hmacStr(key, sigMsg(v, ts, req && req.method, req && req.path, body)) };
  if (v === 2) h['X-RL-V'] = '2';
  return h;
}

// Verify a signed request; returns { ok, body, why }. The nonce (inside the body) is single-use.
async function verify(w, req) {
  const key = w.env.SIGNAL_KEY;
  if (!key || key.length < 32) return { ok: false, st: 503, why: 'signals are not configured (SIGNAL_KEY)' };
  const raw = await req.text(); if (raw.length > 20000) return { ok: false, st: 413, why: 'too large' };
  const ts = req.headers.get('X-RL-Ts') || '', sig = req.headers.get('X-RL-Sig') || '', now = Date.now();
  if (!/^\d{12,14}$/.test(ts) || !Number.isFinite(Number(ts)) || Math.abs(now - Number(ts)) > SIGNAL_SKEW_MS) return { ok: false, st: 401, why: 'timestamp outside 120 s' };
  const vh = req.headers.get('X-RL-V'), v = vh === '2' ? 2 : vh == null || vh === '1' ? 1 : 0;
  if (!v) return { ok: false, st: 400, why: 'unknown signature version' };
  if (!sameHex(sig, await hmacStr(key, sigMsg(v, ts, req.method, new URL(req.url).pathname, raw)))) return { ok: false, st: 401, why: 'bad signature' };
  let body; try { body = JSON.parse(raw); } catch (_) { return { ok: false, st: 400, why: 'bad json' }; }
  if (!body || typeof body.nonce !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(body.nonce)) return { ok: false, st: 400, why: 'nonce required' };
  const fresh = await w.tx(async t => {
    const ns = (await t.get(w.k('nonces'))) || [];
    if (ns.some(x => x.n === body.nonce)) return false;
    await t.put(w.k('nonces'), [{ n: body.nonce, at: now }, ...ns.filter(x => now - x.at <= 2 * SIGNAL_SKEW_MS)].slice(0, KEEP_NONCES));
    return true;
  });
  if (!fresh) return { ok: false, st: 409, why: 'replayed nonce' };
  await w.s.put(w.k('sigVersion'), { v, at: now });
  return { ok: true, body, now, v };
}

// Text fields from the monitor: strings only (a nested object must never become "[object Object]"); session may be {id}.
const txt = (x, n) => typeof x === 'string' ? x.slice(0, n) : typeof x === 'number' ? String(x).slice(0, n) : '';
const sessionId = x => txt(x && typeof x === 'object' ? x.id : x, 40);
const cleanIds = a => (Array.isArray(a) ? a : []).map(x => String(x)).filter(x => /^[A-Za-z0-9_-]{1,40}$/.test(x)).slice(0, 100);
const cleanUrl = u => { try { const x = new URL(String(u)); return x.protocol === 'https:' && /(^|\.)scottycameron\.com$/.test(x.hostname) ? x.href.slice(0, 300) : null; } catch (_) { return null; } };
const cleanPrevState = x => x == null ? null : normState(String(x).slice(0, 20));   // unmapped or missing -> null (no evidence)

export async function signalHttp(w, req, p) {
  if (req.method !== 'POST') return w.json({ error: 'POST only' }, 405);
  if (!combinedOn(w.env)) return w.json({ error: 'combined alerts are off (COMBINED_ALERTS)' }, 409);
  const v = await verify(w, req); if (!v.ok) return w.json({ error: v.why }, v.st);
  const b = v.body, now = v.now;
  if (p === '/signal/heartbeat') {
    const keep = ['state', 'session', 'since', 'lastCheckAt', 'checks', 'costMonthUsd', 'runtimeMonthMin', 'capUsd', 'wakesToday', 'nextWindows', 'machine', 'breaker', 'errors', 'history', 'proposals', 'enabled', 'killed', 'schedule'];
    const hb = Object.fromEntries(keep.filter(k => b[k] !== undefined).map(k => [k, b[k]]));
    if (hb.session !== undefined) hb.session = sessionId(hb.session);
    hb.errors = (Array.isArray(hb.errors) ? hb.errors : []).slice(0, 10).map(e => ({ at: Number(e && e.at) || null, msg: String(e && e.msg || '').slice(0, 200) }));
    hb.nextWindows = (Array.isArray(hb.nextWindows) ? hb.nextWindows : []).slice(0, 10).map(x => ({ start: Number(x.start) || null, end: Number(x.end) || null, date: String(x.date || '').slice(0, 10), reason: String(x.reason || '').slice(0, 60) }));
    const flat = x => Object.fromEntries(Object.entries(x && typeof x === 'object' ? x : {}).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v)).slice(0, 10).map(([k, v]) => [k.slice(0, 24), typeof v === 'string' ? v.slice(0, 120) : v]));
    hb.history = (Array.isArray(hb.history) ? hb.history : []).slice(0, 20).map(flat);
    hb.proposals = (Array.isArray(hb.proposals) ? hb.proposals : []).slice(0, 5).map(x => ({ at: Number(x && x.at) || null, text: String(x && (x.text || x.reason) || '').slice(0, 160), window: x && x.window ? String(JSON.stringify(x.window)).slice(0, 80) : null }));
    const warning = b.warning == null ? null : String(b.warning);
    if (warning && !HB_WARNINGS.includes(warning)) return w.json({ error: 'warning: ' + HB_WARNINGS.join(' | ') }, 400);
    const warningId = txt(b.warningId, 80) || null;
    const test = b.test === true;
    if (warning && warningId) {                                         // a lost reply re-sent: same answer, no second push
      const dup = await w.tx(async t => { const seen = (await t.get(w.k('warnIds'))) || []; if (seen.some(x => x.id === warningId)) return true;
        await t.put(w.k('warnIds'), [{ id: warningId, at: now }, ...seen.filter(x => now - x.at < 24 * 3600000)].slice(0, 500)); return false; });
      if (dup) return w.json({ ok: true, test, warning, warningId, pushed: false, duplicate: true });
    }
    if (!test) await w.s.put(w.k('monitor'), { ...hb, warning, receivedAt: now });     // a test heartbeat never touches the real monitor state
    const m = warning ? await monitorWarning(w, warning, { test, now, detail: txt(b.warningMsg, 160), session: sessionId(b.session), warningId }) : { pushed: false, held: false };
    return w.json({ ok: true, test, warning, warningId, pushed: m.pushed, ...(m.held ? { held: true } : {}) });
  }
  // /signal
  if (b.v !== 1 || b.source !== 'direct' || !LEVELS.has(b.level)) return w.json({ error: 'v:1, source "direct", level available|listed|unavailable|discovered|drawing|drawing-closed' }, 400);
  const ids = cleanIds(b.productIds), observedAt = Number(b.observedAt);
  const eventId = b.eventId == null ? null : String(b.eventId);
  if (eventId !== null && !/^[A-Za-z0-9_.:-]{8,100}$/.test(eventId)) return w.json({ error: 'eventId: 8-100 of A-Z a-z 0-9 _ . : -' }, 400);
  // Retries carry the original observedAt. Older than 15 min (the monitor's retry bound) = record-only: history, no alert.
  const stale = Number.isFinite(observedAt) && observedAt < now - STALE_SIGNAL_MS;
  const at = Number.isFinite(observedAt) && observedAt <= now + 5000 ? observedAt : now;   // a future clock is never trusted
  // v4.4 (Dec 9): the monitor's own states (sold-out, coming-soon, drawing, drawing-closed, disabled) are mapped instead of
  // being dropped to 'unknown' (normState); the raw state is kept as .detail. Photos: scottycameron.com https only.
  const products = (Array.isArray(b.products) ? b.products : []).slice(0, 20).map(x => ({ id: String(x && x.id || '').slice(0, 40), name: String(x && x.name || '').slice(0, 80), url: cleanUrl(x && x.url), image: cleanUrl(x && x.image), price: String(x && x.price || '').slice(0, 20), category: String(x && x.category || '').slice(0, 40),
    state: normState(x && x.state, String(b.level || "")), detail: typeof (x && x.state) === 'string' ? x.state.slice(0, 20) : null, prevState: cleanPrevState(x && x.prevState) })).filter(x => /^[A-Za-z0-9_-]{1,40}$/.test(x.id));
  const path = String(b.path || '').slice(0, 80), lotteryKind = isLotteryLevel(b.level) || (b.level === 'discovered' && isLotteryPath(path) && products.some(x => x.detail === 'coming-soon'));
  const sig = { source: 'direct', level: b.level, at, productIds: ids, atStart: b.atStart === true, sweep: b.sweep === true };
  const isTest = b.test === true;
  const prefix = (isTest ? '🧪 TEST · ' : '') + (sig.sweep ? '🔎 Found in a 2-hourly sweep · ' : sig.atStart ? '🟡 Found at monitor start · ' : '');
  const r = await w.tx(async t => {
    if (eventId) {                                                   // same event retried: 200, no second alert
      const seen = (await t.get(w.k('eventIds'))) || [];
      if (seen.some(x => x.id === eventId)) return { duplicate: true, events: [] };
      await t.put(w.k('eventIds'), [{ id: eventId, at: now }, ...seen.filter(x => now - x.at < 24 * 3600000)].slice(0, KEEP_EVENT_IDS));
    }
    // Product discovery: permanent history + classification (new product / newly available / restock), one alert per change.
    const events = await recordProducts(w, t, products, at, path, { test: isTest });
    // Wednesday Gallery lottery: its own category and lifecycle, never the merchandise merger (lottery.js).
    if (lotteryKind) {
      const drawing = b.drawing && typeof b.drawing === 'object' ? { pageCount: Number(b.drawing.pageCount), closes: b.drawing.closes || null } : null;
      const lr = await recordLottery(w, t, { level: b.level, at, path, products, drawing, atStart: sig.atStart, sweep: sig.sweep, test: isTest, stale }, now);
      const puts = {};                                     // recordLottery wrote the outbox itself (queue, cancel, expiry)
      if (events.length && !stale) { const m = emailFor(events, at, sig.sweep ? 'sweep' : sig.atStart ? 'start' : null); if (isTest) m.subject = ('TEST ' + m.subject).slice(0, 140); await queueEmail(w, t, m); }
      const log = (await t.get(w.k('signals'))) || [];
      const result = { lottery: lr.lottery ? lr.lottery.id : null, lotteryStatus: lr.lottery ? lr.lottery.status : null, notify: lr.notify, recordOnly: !lr.notify, ...(lr.ignored ? { outOfOrder: lr.ignored } : {}), ...(isTest ? { test: true, ownerOnly: true } : {}), ...(stale ? { stale: true } : {}) };
      puts[w.k('signals')] = [{ at: now, observedAt: at, level: b.level, ids, atStart: sig.atStart, path, session: sessionId(b.monitor && b.monitor.session), eventId, attempt: Number(b.attempt) || null, test: isTest || undefined, result }, ...log].slice(0, KEEP_SIGNALS);
      // An upcoming (Coming Soon) Gallery product still gets the owner's discovery notice, as before.
      if (b.level === 'discovered' && events.length && !stale) {
        const head = headline(events), outbox = puts[w.k('outbox')] || (await t.get(w.k('outbox'))) || [];
        outbox.push({ id: 'disc:' + now + ':' + events.map(e => e.id).join(',').slice(0, 60), kind: 'info', level: 'info', del: {}, created: now, at, source: 'direct', title: (isTest ? '🧪 TEST · ' : '') + head.title, body: head.body,
          link: (events.find(e => e.url) || {}).url || 'https://www.scottycameron.com/store/', url: '/#watch', expires: now + 30 * 60000, audience: 'owner' });
        puts[w.k('outbox')] = outbox; result.discovery = true;
      }
      await t.put(puts);
      return { ...result, events };
    }
    // GPT final review item 3: a monitor-start find is owner-only because nobody knows when it became available, EXCEPT a
    // verified transition: the product's own history shows it was recorded unavailable/listed before and is available
    // now (restock / newly available). That is a genuine release and goes to members like any other. The monitor's own
    // prior state (prevState) counts as evidence; a first sighting with no prior state at all (ambiguous) stays owner-only.
    if (sig.atStart && !isTest && !stale && events.some(e => (e.type === 'restock' || e.type === 'newly-available') && e.state === 'available' && !e.ambiguous)) { sig.atStart = false; sig.verifiedTransition = true; }
    // A test signal never touches the real merger (it could otherwise mark a genuine Discord release a duplicate) and is
    // owner-only: tests, drills and simulations never reach subscribers.
    const merged = stale ? { state: null, result: { recordOnly: true, stale: true } }
      : isTest ? (() => { const x = mergeSignal(emptyMerge(), sig, now); return { state: null, result: { ...x.result, ownerOnly: true, test: true } }; })()
      : mergeSignal((await t.get(w.k('merge'))) || emptyMerge(), sig, now);
    const { state, result } = merged;
    const head = events.length && !stale ? headline(events) : null;
    if (events.length && !stale) { const m = emailFor(events, at, sig.sweep ? 'sweep' : sig.atStart ? 'start' : null); if (isTest) m.subject = ('TEST ' + m.subject).slice(0, 140); await queueEmail(w, t, m); }
    const puts = state ? { [w.k('merge')]: state } : {};
    const log = (await t.get(w.k('signals'))) || [];
    puts[w.k('signals')] = [{ at: now, observedAt: at, level: b.level, ids, atStart: sig.atStart, path: String(b.path || '').slice(0, 80), pageStatus: Number(b.pageStatus) || null, loadMs: Number(b.loadMs) || null,
      session: sessionId(b.monitor && b.monitor.session), eventId, attempt: Number(b.attempt) || null, test: isTest || undefined, result }, ...log].slice(0, KEEP_SIGNALS);
    if (result.notify) {
      const outbox = (await t.get(w.k('outbox'))) || [], id = (isTest ? 'test:' : '') + 'direct:' + result.releaseId + ':live';
      const names = products.map(x => x.name).filter(Boolean), link = (products.find(x => x.url) || {}).url || 'https://www.scottycameron.com/store/';
      if (!outbox.some(o => o.id === id)) outbox.push({ id, kind: 'live', level: 'live', cat: 'merch', del: {}, created: now, at, episode: result.releaseId, release: result.releaseId, source: 'direct',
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
  if (r.duplicate) return w.json({ ok: true, duplicate: true, eventId });
  if (r.events.length && !stale) await processEmailQueue(w).catch(() => null);
  if (r.notify || r.discovery) await w.wake(Date.now() + 50);
  if (r.lottery !== undefined) return w.json({ ok: true, lottery: r.lottery, lotteryStatus: r.lotteryStatus, sent: !!r.notify, discovery: !!r.discovery, events: r.events.map(e => ({ type: e.type, id: e.id })), recordOnly: !!r.recordOnly, stale });
  return w.json({ ok: true, releaseId: r.releaseId || null, sent: !!r.notify, discovery: !!r.discovery, events: r.events.map(e => ({ type: e.type, id: e.id })), duplicateOf: r.duplicateOf || null, lagMs: r.lagMs ?? null, recordOnly: !!r.recordOnly, stale, rejected: r.rejected || null });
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

export async function orch(w, path, payload) {
  const base = w.env.ORCH_URL, key = w.env.ORCH_KEY;
  if (!base || !key) return { ok: false, why: 'browser monitor not connected (ORCH_URL / ORCH_KEY)' };
  let u; try { u = new URL(path, base); if (u.protocol !== 'https:') throw 0; } catch (_) { return { ok: false, why: 'bad ORCH_URL' }; }
  const body = payload ? JSON.stringify({ ...payload, nonce: crypto.randomUUID().replace(/-/g, '') }) : '';
  const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), ORCH_TIMEOUT_MS);
  try {
    const r = await w.egress(u.href, { method: payload ? 'POST' : 'GET', headers: await signedHeaders(key, body, Date.now(), { method: payload ? 'POST' : 'GET', path: u.pathname }), body: payload ? body : undefined, signal: ctl.signal });
    const j = await r.json().catch(() => null);
    const refused = !!(j && j.ok === false);                       // 2xx with ok:false (e.g. wake declined) is a failure too
    return { ok: r.ok && !refused, status: r.status, data: j, why: refused ? String(j.why || j.reason || j.error || 'refused').slice(0, 120) : undefined };
  } catch (e) { return { ok: false, why: ctl.signal.aborted ? 'timed out' : 'network error' }; }
  finally { clearTimeout(tm); }
}
// Discord incoming / LIVE -> wake the browser monitor (the orchestrator applies windows and limits). Bounded, logged, never blocks.
export async function wakeMonitor(w, intents) {
  if (!combinedOn(w.env) || !intents.length) return;
  const xs = intents.slice(0, 3), rs = await Promise.all(xs.map(x => orch(w, '/wake', { reason: 'discord-' + x.kind, eid: x.id, eventId: x.id, at: x.t })));   // in parallel: at most one 4 s timeout
  const log = (await w.s.get(w.k('wakes'))) || [];
  await w.s.put(w.k('wakes'), [...xs.map((x, i) => ({ at: Date.now(), reason: 'discord-' + x.kind, eid: x.id, ok: !!rs[i].ok, status: rs[i].status || null, why: rs[i].why || null })).reverse(), ...log].slice(0, KEEP_WAKES));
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
  const [hb, merge, signals, wakes, controls, emailLog, emailCfg, emailQueue, index, warnLog, sigVersion, lots] = await Promise.all(['monitor', 'merge', 'signals', 'wakes', 'controls', 'emailLog', 'emailCfg', 'emailQueue', 'prodIndex', 'warnLog', 'sigVersion', 'lotteries'].map(n => w.s.get(w.k(n))));
  const recentIds = (index || []).slice(-40), prods = (await Promise.all(recentIds.map(id => w.s.get(w.k('prod:' + id))))).filter(Boolean)
    .sort((a, b) => (b.stateAt || b.firstSeenAt) - (a.stateAt || a.firstSeenAt)).slice(0, 8).map(p => ({ id: p.id, name: p.name, url: p.url, price: p.price, state: p.state, firstSeenAt: p.firstSeenAt, stateAt: p.stateAt }));
  const now = Date.now(), st = live ? await orch(w, '/status') : null;
  const running = hb && ['starting', 'running'].includes(hb.state);
  return { enabled: combinedOn(w.env), connected: !!(w.env.ORCH_URL && w.env.ORCH_KEY), signalsConfigured: !!(w.env.SIGNAL_KEY && w.env.SIGNAL_KEY.length >= 32),
    heartbeat: hb || null, heartbeatAgeS: hb ? Math.round((now - hb.receivedAt) / 1000) : null, stale: !!(running && now - hb.receivedAt > HEARTBEAT_STALE_MS),
    orchestrator: st ? (st.ok ? st.data : { error: st.why || ('status ' + st.status) }) : null,
    releases: mergeReport(merge).slice(0, 20), lotteries: lotteryRows(lots).slice(0, 10), signals: (signals || []).slice(0, 20), wakes: (wakes || []).slice(0, 10), controls: (controls || []).slice(0, 10),
    products: { total: (index || []).length, recent: prods }, warnings: (warnLog || []).slice(0, 10), signatureVersion: sigVersion || null,
    email: { configured: !!(emailCfg && emailCfg.to), binding: !!(w.env.EMAIL && w.env.EMAIL.send), from: w.env.EMAIL_FROM || null, queued: (emailQueue || []).length, log: (emailLog || []).slice(0, 10) } };
}

// Monitor warnings -> one private owner push. Same real warning again within 6 h: no second push. test:true: marked TEST,
// at most 10 an hour, never stored as the monitor's state or in its warning history.
export async function monitorWarning(w, warning, { test = false, now = Date.now(), detail = '', session = '', warningId = null } = {}) {
  const r = await w.tx(async t => {
    const sent = (await t.get(w.k(test ? 'warnTest' : 'warnSent'))) || {};
    if (test) { const recent = (sent.list || []).filter(x => now - x < 3600000); if (recent.length >= 10) return false; sent.list = [now, ...recent]; }
    else { if (sent[warning] && now - sent[warning] < WARN_REPEAT_MS) return false; sent[warning] = now; }
    const outbox = (await t.get(w.k('outbox'))) || [];
    outbox.push({ id: `warn:${test ? 'test:' : ''}${warning}:${now}`, kind: 'info', level: 'info', del: {}, created: now, at: now, source: 'monitor',
      title: (test ? '🧪 TEST · ' : '') + '⚠️ Browser monitor: ' + WARNINGS[warning], body: detail || 'Discord is still covering.',
      link: null, url: '/#watch', expires: now + 30 * 60000, audience: 'owner',
      // GPT rev 3 review: a TEST warning is an owner test, so it passes the held phase (DISPATCH_ENABLED=0) and the kill
      // switch to Vincent's own devices only, like the owner test button. Real warnings obey the hold.
      killExempt: test ? 'owner-test' : undefined });
    const puts = { [w.k(test ? 'warnTest' : 'warnSent')]: sent, [w.k('outbox')]: outbox };
    if (!test) { const log = (await t.get(w.k('warnLog'))) || []; puts[w.k('warnLog')] = [{ at: now, warning, warningId, detail, session }, ...log].slice(0, 50); }
    await t.put(puts);
    return true;
  });
  if (r) await w.wake(Date.now() + 50);
  // "pushed" means it can actually be sent now: queued AND (an owner test, or sending not held/stopped). A real warning
  // queued while held reports pushed:false, held:true (it sends if sending resumes before it expires in 30 min).
  if (!r) return { queued: false, pushed: false, held: false };
  const held = !test && !!(await w.killState()).on;
  return { queued: true, pushed: !held, held };
}
// Called from the alarm: no heartbeat for 20 min (the orchestrator reports at least every 15 min in every state) -> one push
// per silence. Only after a first heartbeat, never while the monitor reported itself killed.
export async function silenceCheck(w, now = Date.now()) {
  if (!combinedOn(w.env)) return null;
  const hb = await w.s.get(w.k('monitor'));
  if (!hb || hb.state === 'killed' || now - hb.receivedAt <= SILENT_MS) return null;
  const done = await w.s.get(w.k('silentFor'));
  if (done === hb.receivedAt) return null;
  await w.s.put(w.k('silentFor'), hb.receivedAt);
  await monitorWarning(w, 'orchestrator-silent', { now, detail: `No report for ${Math.round((now - hb.receivedAt) / 60000)} min. Discord is still covering.` });
  return null;
}
