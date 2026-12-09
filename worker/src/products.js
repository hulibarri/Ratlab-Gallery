// Unexpected product discovery (Dec 2026), notifier side. The inventory monitor (Scotty Cameron thread) discovers product
// links on the authorized store pages and reports them through the signed /signal; this module keeps the PERMANENT product
// history in the Watcher's storage and decides which changes are worth an alert:
//   new-product      an id never seen before (in any state)
//   newly-available  seen before, never available until now
//   restock          available again after it was unavailable
// Each transition alerts once (push now, owner email with direct links). Price or name changes are recorded, never alerted.
// One storage key per product ("prod:<id>") so the history can grow without hitting value-size limits.
export const STATES = new Set(['available', 'listed', 'unavailable', 'unknown', 'drawing', 'drawing-closed']);
// The monitor reports what the page shows (available, sold-out, coming-soon, disabled, drawing, drawing-closed, removed).
// v4.4: mapped onto the history's states instead of being dropped to 'unknown' (which hid every Coming Soon -> Enter to
// Buy change). A drawing is never 'available': it is its own category (lottery.js).
const MAP = { available: 'available', listed: 'listed', 'coming-soon': 'listed', disabled: 'unavailable', 'sold-out': 'unavailable', unavailable: 'unavailable', removed: 'unavailable', drawing: 'drawing', 'drawing-closed': 'drawing-closed', unknown: 'unknown' };
export function normState(x, level) {
  if (typeof x === 'string' && MAP[x]) return MAP[x];
  return level === 'available' ? 'available' : level === 'unavailable' ? 'unavailable' : level === 'drawing' ? 'drawing' : level === 'drawing-closed' ? 'drawing-closed' : 'unknown';
}
export const KEEP_CHANGES = 40, MAX_PRODUCTS = 5000, KEEP_EMAIL_LOG = 50, EMAIL_RETRY_MS = [60e3, 5 * 60e3, 15 * 60e3];
const LABEL = { 'new-product': 'New product', 'newly-available': 'Now available', restock: 'Restock' };
const RANK = { restock: 3, 'newly-available': 2, 'new-product': 1 };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Inside a storage transaction. products: [{id, name, url, price, state, category}] (already cleaned). Returns the alert events.
// One-time: drop the SC thread's Dec 8 wiring tests (id "0", ids "test-…", "not a real product") from the permanent history.
export async function purgeTestHistory(w, t) {
  if (await t.get(w.k('prodPurge1'))) return 0;
  const index = (await t.get(w.k('prodIndex'))) || [], keep = [];
  let n = 0;
  for (const id of index) {
    const r = await t.get(w.k('prod:' + id));
    if (id === '0' || /^test-/.test(id) || /not a real product/i.test((r && r.name) || '')) { await t.delete(w.k('prod:' + id)); n++; } else keep.push(id);
  }
  await t.put({ [w.k('prodIndex')]: keep, [w.k('prodPurge1')]: { at: Date.now(), removed: n } });
  return n;
}
// test: true signals classify against a separate, small, disposable history (tprod:*, newest 50), never the permanent one.
export async function recordProducts(w, t, products, at, path, opts = {}) {
  await purgeTestHistory(w, t);
  const ns = opts.test ? 'tprod' : 'prod', cap = opts.test ? 50 : MAX_PRODUCTS;
  const events = [], index = (await t.get(w.k(ns + 'Index'))) || [], puts = {};
  for (const p of products) {
    if (!p.id) continue;
    const state = STATES.has(p.state) ? p.state : 'unknown', key = w.k(ns + ':' + p.id);
    let r = await t.get(key), type = null;
    if (!r) {
      if (opts.test && index.length >= cap) await t.delete(w.k(ns + ':' + index.shift()));
      if (index.length >= cap) continue;                                   // bounded: never silently overwrite history
      r = { id: p.id, name: p.name, url: p.url, price: p.price, category: p.category, path: path || null, firstSeenAt: at, firstAvailableAt: null, state: null, stateAt: null, changes: [] };
      index.push(p.id); type = 'new-product';
    }
    const prev = r.state;
    if (state !== 'unknown' && state !== prev) {
      if (state === 'available' && !type) type = r.firstAvailableAt ? (prev === 'unavailable' || prev === 'listed' ? 'restock' : null) : 'newly-available';
      r.changes = [{ at, state, price: p.price || r.price || null }, ...r.changes].slice(0, KEEP_CHANGES);
      r.state = state; r.stateAt = at;
    } else if (p.price && p.price !== r.price) r.changes = [{ at, state: r.state, price: p.price }, ...r.changes].slice(0, KEEP_CHANGES);
    if (state === 'available' && !r.firstAvailableAt) r.firstAvailableAt = at;
    for (const f of ['name', 'url', 'price', 'category', 'image']) if (p[f]) r[f] = p[f];
    r.lastSeenAt = at;
    puts[key] = r;
    if (type) events.push({ test: !!opts.test || undefined, type, id: r.id, name: r.name || ('Product ' + r.id), url: r.url, price: r.price || null, state: r.state || state });
  }
  puts[w.k(ns + 'Index')] = index;
  await t.put(puts);
  return events;
}
export function headline(events) {
  const top = events.slice().sort((a, b) => RANK[b.type] - RANK[a.type])[0];
  const avail = events.some(e => e.state === 'available');
  return { type: top.type, label: LABEL[top.type], available: avail,
    title: (top.type === 'restock' ? '🔁 Restock' : top.type === 'newly-available' ? '🟢 Now available' : avail ? '🆕 New product, available now' : '🆕 New product spotted') + ' · Scotty Cameron',
    body: events.slice(0, 3).map(e => e.name + (e.price ? ' ' + e.price : '')).join(', ') + (events.length > 3 ? ` +${events.length - 3}` : '') };
}
export function emailFor(events, at, when0) {
  const note = when0 === 'sweep' ? ' (found in a 2-hourly sweep; it may have appeared up to 2 hours earlier)' : when0 === 'start' ? ' (found when the monitor started; may be older)' : '';
  const h = headline(events), when = new Date(at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const rows = events.map(e => `<tr><td style="padding:6px 10px">${esc(LABEL[e.type])}</td><td style="padding:6px 10px">${e.url ? `<a href="${esc(e.url)}">${esc(e.name)}</a>` : esc(e.name)}</td><td style="padding:6px 10px">${esc(e.price || '')}</td><td style="padding:6px 10px">${esc(e.state)}</td></tr>`).join('');
  return { subject: `RatLab: ${h.label}${events.length > 1 ? ` (${events.length})` : ''}: ${events[0].name}`.slice(0, 140),
    html: `<p><b>${esc(h.title)}</b>${esc(note)}</p><table style="border-collapse:collapse">${rows}</table><p style="color:#777">Seen ${esc(when)} by the RatLab direct store monitor. Owner-only alert.</p>`,
    text: `${h.title}${note}\n` + events.map(e => `- ${LABEL[e.type]}: ${e.name} ${e.price || ''} (${e.state}) ${e.url || ''}`).join('\n') + `\nSeen ${when}.` };
}

// ---------- Owner email: queued in the transaction, sent after it, retried, every outcome logged ----------
export async function queueEmail(w, t, mail) {
  const q = (await t.get(w.k('emailQueue'))) || [];
  q.push({ id: 'em-' + Date.now() + '-' + q.length, ...mail, tries: 0, next: 0, created: Date.now() });
  await t.put(w.k('emailQueue'), q.slice(-50));
}
export function emailReady(w, cfg) {
  if (!w.env.EMAIL || typeof w.env.EMAIL.send !== 'function') return 'email binding missing (send_email "EMAIL" in wrangler)';
  if (!w.env.EMAIL_FROM) return 'EMAIL_FROM not set';
  if (!cfg || !cfg.to) return 'no owner email address saved yet';
  return null;
}
export async function processEmailQueue(w) {
  const cfg = await w.s.get(w.k('emailCfg')), q = (await w.s.get(w.k('emailQueue'))) || [];
  if (!q.length) return;
  const now = Date.now(), notReady = emailReady(w, cfg), keep = [], log = [];
  for (const m of q) {
    if (m.next > now) { keep.push(m); continue; }
    let ok = false, code = null, id = null;
    if (notReady) code = 'NOT_CONFIGURED: ' + notReady;
    else {
      try { const r = await w.env.EMAIL.send({ to: cfg.to, from: { email: w.env.EMAIL_FROM, name: 'RatLab Drop Watch' }, subject: m.subject, html: m.html, text: m.text }); ok = true; id = r && r.messageId || null; }
      catch (e) { code = String((e && e.code) || (e && e.message) || 'error').slice(0, 120); }
    }
    m.tries++;
    log.push({ at: now, ok, code, messageId: id, subject: m.subject, try: m.tries });
    if (!ok && m.tries < EMAIL_RETRY_MS.length + 1 && !/E_VALIDATION|E_FIELD_MISSING|E_RECIPIENT_SUPPRESSED/.test(code || '')) { m.next = now + EMAIL_RETRY_MS[m.tries - 1]; keep.push(m); }
  }
  await w.tx(async t => {
    const cur = (await t.get(w.k('emailQueue'))) || [], doneIds = new Set(q.map(m => m.id)), added = cur.filter(m => !doneIds.has(m.id));
    await t.put({ [w.k('emailQueue')]: [...keep, ...added], [w.k('emailLog')]: [...log.reverse(), ...((await t.get(w.k('emailLog'))) || [])].slice(0, KEEP_EMAIL_LOG) });
  });
}
const EMAIL_RX = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
export async function emailAdmin(w, req) {
  if (req.method !== 'POST') {
    const cfg = await w.s.get(w.k('emailCfg'));
    return w.json({ to: cfg && cfg.to ? cfg.to.replace(/^(.).*(@.*)$/, '$1…$2') : null, ready: !emailReady(w, cfg), why: emailReady(w, cfg), log: ((await w.s.get(w.k('emailLog'))) || []).slice(0, 20), queued: ((await w.s.get(w.k('emailQueue'))) || []).length });
  }
  const b = await req.json().catch(() => ({}));
  if (typeof b.to === 'string') {
    if (!EMAIL_RX.test(b.to.trim())) return w.json({ error: 'not an email address' }, 400);
    await w.s.put(w.k('emailCfg'), { to: b.to.trim(), setAt: Date.now() });
  }
  if (b.test === true) {
    await w.tx(t => queueEmail(w, t, { subject: 'RatLab: test email', html: '<p>RatLab Drop Watch owner email works. Product links in real alerts look like this: <a href="https://www.scottycameron.com/store/">Scotty Cameron store</a></p>', text: 'RatLab Drop Watch owner email works.' }));
    await processEmailQueue(w);
    const last = ((await w.s.get(w.k('emailLog'))) || [])[0] || null;
    return w.json({ ok: !!(last && last.ok), last });
  }
  return w.json({ ok: true });
}
export async function productsAdmin(w) {
  const index = (await w.s.get(w.k('prodIndex'))) || [];
  const all = (await Promise.all(index.slice(-300).map(id => w.s.get(w.k('prod:' + id))))).filter(Boolean).sort((a, b) => (b.stateAt || b.firstSeenAt) - (a.stateAt || a.firstSeenAt));
  return w.json({ total: index.length, products: all });
}
