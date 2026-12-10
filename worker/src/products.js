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
// Production fix bb502bc: with no level given (prevState, seeding), anything unmapped is null (no evidence).
const MAP = { available: 'available', listed: 'listed', 'coming-soon': 'listed', comingsoon: 'listed', disabled: 'unavailable', 'sold-out': 'unavailable', soldout: 'unavailable', sold_out: 'unavailable',
  unavailable: 'unavailable', removed: 'unavailable', 'in-stock': 'available', instock: 'available', drawing: 'drawing', 'drawing-closed': 'drawing-closed', unknown: 'unknown' };
export function normState(v, level) {
  const x = typeof v === 'string' ? v.trim().toLowerCase() : null;
  if (x && MAP[x]) return MAP[x];
  if (level === undefined) return null;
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
    let r = await t.get(key), type = null, ambiguous = false;
    if (!r) {
      if (opts.test && index.length >= cap) await t.delete(w.k(ns + ':' + index.shift()));
      if (index.length >= cap) continue;                                   // bounded: never silently overwrite history
      r = { id: p.id, name: p.name, url: p.url, price: p.price, category: p.category, path: path || null, firstSeenAt: at, firstAvailableAt: null, state: null, stateAt: null, changes: [] };
      index.push(p.id);
      // Dec 9 fix (false "New product spotted: Scotty Bulldog Quarter-Zip"; GPT lottery rev 3 review). Our history started
      // empty at the production cutover, so a first sighting is classified from the monitor's evidence, never from our
      // empty history alone:
      //  - the monitor knew a prior state (prevState): the product is KNOWN; adopt that state (no invented dates), so only
      //    a real change can produce an event (sold out -> available = restock, a genuine release);
      //  - no prior state and now unavailable/unknown: recorded silently (never "new product");
      //  - no prior state and listed/coming soon: a NEW product (owner discovery);
      //  - no prior state and available: "now available" with no known prior state (ambiguous: never promoted to members at
      //    monitor start; the release merger routes ordinary available signals as before).
      const prior = normState(p.prevState);
      if (prior && prior !== 'unknown') { r.state = prior; if (prior === 'available' || prior === 'unavailable') r.everAvailable = true; r.priorFrom = 'monitor'; }
      else if (state === 'listed') type = 'new-product';
      else if (state === 'available') { type = 'newly-available'; ambiguous = true; }
    }
    if (!type && (!r.state || r.state === 'unknown') && r.changes.length === 0) {   // seeded/unknown record: the monitor's prior state is evidence
      const prior = normState(p.prevState);
      if (prior && prior !== 'unknown') { r.state = prior; if (prior === 'available' || prior === 'unavailable') r.everAvailable = true; r.priorFrom = 'monitor'; }
    }
    const prev = r.state;
    if (state !== 'unknown' && state !== prev) {
      if (state === 'available' && !type) type = (r.firstAvailableAt || r.everAvailable) ? (prev === 'unavailable' || prev === 'listed' ? 'restock' : null) : 'newly-available';
      r.changes = [{ at, state, price: p.price || r.price || null }, ...r.changes].slice(0, KEEP_CHANGES);
      r.state = state; r.stateAt = at;
    } else if (p.price && p.price !== r.price) r.changes = [{ at, state: r.state, price: p.price }, ...r.changes].slice(0, KEEP_CHANGES);
    if (state === 'available' && !r.firstAvailableAt) r.firstAvailableAt = at;
    for (const f of ['name', 'url', 'price', 'category', 'image']) if (p[f]) r[f] = p[f];
    r.lastSeenAt = at;
    puts[key] = r;
    if (type) events.push({ test: !!opts.test || undefined, type, id: r.id, name: r.name || ('Product ' + r.id), url: r.url, price: r.price || null, state: r.state || state, ambiguous: ambiguous || undefined });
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
  const all = (await Promise.all(index.slice(-300).map(id => w.s.get(w.k('prod:' + id))))).filter(Boolean).sort((a, b) => (b.stateAt || b.firstSeenAt || b.seededAt || 0) - (a.stateAt || a.firstSeenAt || a.seededAt || 0));
  return w.json({ total: index.length, products: all });
}

// ---- Silent seeding (Vincent, Dec 9 21:13 UTC; GPT lottery rev 3 review) ----
// Production history started empty at the cutover, so known catalog products looked "new". This seeds the permanent history
// ONCE from the store monitor's accepted catalog baseline ({ page: { id: state } }), silently:
//  - insert-only: an id we already hold is never touched (newer history wins); bounded by MAX_PRODUCTS;
//  - no events, no outbox, no email, no release/merger/drawing state: only prod:<id>, prodIndex and the seed log are written;
//  - no invented data: name/url/price stay empty until the monitor reports them; firstSeenAt/firstAvailableAt stay null;
//  - an id on several pages with different states is merged conservatively to "unknown" (the next signal's prevState decides);
//  - provenance on every record (seededAt, seedSource, seedPages); the index before seeding and the inserted ids are kept in
//    prodSeedLog (undo = delete those ids); dryRun returns the counts and writes nothing;
//  - annotate: [{id, note}] marks an existing record's earlier alert as misclassified (adds a field; raw history unchanged).
export function mergeBaseline(baseline) {
  const by = new Map();
  for (const [page, m] of Object.entries(baseline || {})) {
    if (!m || typeof m !== 'object') continue;
    for (const [rawId, rawState] of Object.entries(m)) {
      const id = String(rawId).trim(); if (!/^[A-Za-z0-9_-]{1,40}$/.test(id) || id === '0' || /^test-/.test(id)) continue;
      const st = normState(rawState) || 'unknown', e = by.get(id) || { states: new Set(), pages: [] };
      e.states.add(st); e.pages.push(page); by.set(id, e);
    }
  }
  const out = [];
  for (const [id, e] of by) {
    const known = [...e.states].filter(x => x !== 'unknown');
    const state = known.length === 1 ? known[0] : 'unknown';
    out.push({ id, state, conflict: known.length > 1, everAvailable: known.some(x => x === 'available' || x === 'unavailable'), pages: e.pages.slice(0, 4) });
  }
  return out;
}
export async function seedProducts(w, t, { baseline, source = 'monitor-baseline', dryRun = true, annotate = [] } = {}) {
  const items = mergeBaseline(baseline), index = (await t.get(w.k('prodIndex'))) || [], have = new Set(index), at = Date.now();
  const counts = { baselineIds: items.length, conflicts: items.filter(x => x.conflict).length, existing: 0, inserted: 0, overCap: 0, byState: {} };
  const puts = {}, inserted = [];
  for (const x of items) {
    if (have.has(x.id) || (await t.get(w.k('prod:' + x.id)))) { counts.existing++; continue; }
    if (index.length + inserted.length >= MAX_PRODUCTS) { counts.overCap++; continue; }
    counts.byState[x.state] = (counts.byState[x.state] || 0) + 1;
    inserted.push(x.id);
    puts[w.k('prod:' + x.id)] = { id: x.id, name: null, url: null, price: null, category: null, path: x.pages.length === 1 ? x.pages[0] : null,
      firstSeenAt: null, firstAvailableAt: null, state: x.state, stateAt: null, everAvailable: x.everAvailable || undefined, changes: [],
      seededAt: at, seedSource: String(source).slice(0, 60), seedPages: x.pages };
  }
  counts.inserted = inserted.length;
  const notes = [];
  for (const a of (Array.isArray(annotate) ? annotate : []).slice(0, 20)) {
    const id = String(a && a.id || ''), r = id && (await t.get(w.k('prod:' + id)));
    if (!r) { notes.push({ id, ok: false, why: 'not in history' }); continue; }
    const ann = (r.annotations || []).filter(n => n.kind !== 'misclassified');
    notes.push({ id, ok: true });
    if (!dryRun) puts[w.k('prod:' + id)] = { ...r, annotations: [...ann, { kind: 'misclassified', note: String(a.note || 'alert misclassified').slice(0, 200), at }] };
  }
  if (dryRun) return { ok: true, dryRun: true, counts, annotate: notes, sample: inserted.slice(0, 10) };
  const log = (await t.get(w.k('prodSeedLog'))) || [];
  puts[w.k('prodIndex')] = [...index, ...inserted];
  puts[w.k('prodSeedLog')] = [{ at, source: String(source).slice(0, 60), indexBefore: index.length, inserted, counts, annotated: notes.filter(n => n.ok).map(n => n.id) }, ...log].slice(0, 5);
  await t.put(puts);
  return { ok: true, dryRun: false, counts, annotate: notes };
}
