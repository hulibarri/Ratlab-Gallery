// RatLab Gallery service worker — only handles drop alerts. No page caching, so the ↻ update button still works.
//
// Drop Watch V4.3 display contract (GPT rounds 3 and 4). BOUNDED AT-LEAST-ONCE delivery, NOT exactly-once:
//   - Expired alerts are never shown. Expiry is checked on arrival, and checked AGAIN after the durable claim is written,
//     immediately before display (R4-4), using the server clock offset the page last measured. When that measurement is
//     old or had a slow round trip, a small safety margin is added (an alert near its end is dropped rather than shown late).
//   - One event id displays once. Pushes for the same eid are serialized in this worker, and a durable claim stops a later
//     duplicate. The claim is a single IndexedDB readwrite transaction (atomic read-check-write) where IndexedDB exists,
//     else a Cache API record (not atomic across instances, so only a best-effort guard).
//   - The record becomes "shown" right AFTER the notification is displayed. If display fails, or the alert expired while the
//     claim was being written, the claim is removed so a valid resend can still display.
//   - A claim left by a worker that died mid-display is reclaimable after CLAIM_MS (recovery). Ambiguous window: a crash
//     after the notification appeared but before "shown" was written can show it twice. That is the "at-least-once" part.
//   - If storage is unavailable or evicted, the alert is shown (showing twice beats missing a drop).
//   - Owner repeats (rep > 1) are exempt from de-duplication: they are meant to nag until tapped.
//   - The owner's display receipt is sent AFTER "shown" is recorded, with its own 4-second limit, and outside the
//     per-event queue: a slow or failing receipt never blocks de-duplication or later alerts (R4-4). A receipt reports
//     that the phone DISPLAYED the alert; it is not evidence that a person saw it.
// Platform note: browsers require a visible notification per push (userVisibleOnly). A suppressed duplicate or expired
// push may make Chrome show its own generic notice, and Safari may penalize repeated silent pushes. The server refuses
// expired sends and resends at most once, so suppression on the phone should be rare. Verify on real devices.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

const STORE = 'rlg-alerts-seen-v2', MAX = 200, CLAIM_MS = 5000, CALLBACK_MS = 4000;
const STALE_OFFSET_MS = 7 * 86400000, MAX_MARGIN_MS = 5000;

// ---------- Durable claim: IndexedDB (transactional) ----------
let dbp = null;
function idb() {
  if (!self.indexedDB) return Promise.resolve(null);
  if (!dbp) dbp = new Promise(res => {
    try {
      const r = self.indexedDB.open('rlg-alerts', 1);
      r.onupgradeneeded = () => { try { r.result.createObjectStore('seen'); } catch (_) {} };
      r.onsuccess = () => res(r.result); r.onerror = () => res(null); r.onblocked = () => res(null);
    } catch (_) { res(null); }
  }).then(db => { if (!db) dbp = null; return db; });
  return dbp;
}
// One readwrite transaction: read the record, decide, write the claim. Resolves 'claimed', 'duplicate' or 'error'.
function idbClaim(db, eid, now) {
  return new Promise(res => {
    try {
      const tx = db.transaction('seen', 'readwrite'), st = tx.objectStore('seen'); let out = 'claimed';
      const g = st.get(eid);
      g.onsuccess = () => {
        const rec = g.result;
        if (rec && rec.state === 'shown') out = 'duplicate';
        else if (rec && rec.state === 'claimed' && now - rec.at < CLAIM_MS) out = 'duplicate';      // being shown right now
        else st.put({ state: 'claimed', at: now }, eid);
      };
      tx.oncomplete = () => res(out); tx.onerror = () => res('error'); tx.onabort = () => res('error');
    } catch (_) { res('error'); }
  });
}
function idbDo(db, fn) {
  return new Promise(res => {
    try { const tx = db.transaction('seen', 'readwrite'); fn(tx.objectStore('seen')); tx.oncomplete = () => res(true); tx.onerror = () => res(false); tx.onabort = () => res(false); }
    catch (_) { res(false); }
  });
}
function idbPrune(db) {
  return idbDo(db, st => {
    const r = st.getAllKeys();
    r.onsuccess = () => { const ks = r.result || []; if (ks.length <= MAX) return; const v = st.getAll(); v.onsuccess = () => {
      const rows = ks.map((k, i) => [k, (v.result[i] || {}).at || 0]).sort((a, b) => a[1] - b[1]);
      for (const [k] of rows.slice(0, rows.length - MAX)) st.delete(k);
    }; };
  });
}

// ---------- Fallback claim: Cache API (not atomic across instances) ----------
const key = eid => '/seen/' + encodeURIComponent(eid);
async function store() { try { return self.caches ? await caches.open(STORE) : null; } catch (_) { return null; } }
async function readRec(c, eid) { try { const r = c && await c.match(key(eid)); return r ? JSON.parse(await r.text()) : null; } catch (_) { return null; } }
async function writeRec(c, eid, rec) { try { if (c) await c.put(key(eid), new Response(JSON.stringify(rec))); return true; } catch (_) { return false; } }
async function dropRec(c, eid) { try { if (c) await c.delete(key(eid)); } catch (_) {} }
async function prune(c) { try { const ks = await c.keys(); if (ks.length > MAX) for (const k of ks.slice(0, ks.length - MAX)) await c.delete(k); } catch (_) {} }

// One claim API over both stores. claim() -> 'claimed' | 'duplicate' | 'unguarded' (no storage: show anyway)
async function claimer(eid) {
  const db = await idb();
  if (db) {
    const r = await idbClaim(db, eid, Date.now());
    if (r !== 'error') return { r, drop: () => idbDo(db, st => st.delete(eid)), shown: async () => { await idbDo(db, st => st.put({ state: 'shown', at: Date.now() }, eid)); await idbPrune(db); } };
  }
  const c = await store();
  if (!c) return { r: 'unguarded', drop: async () => {}, shown: async () => {} };
  const rec = await readRec(c, eid);
  if (rec && rec.state === 'shown') return { r: 'duplicate' };
  if (rec && rec.state === 'claimed' && Date.now() - rec.at < CLAIM_MS) return { r: 'duplicate' };
  const ok = await writeRec(c, eid, { state: 'claimed', at: Date.now() });
  return { r: ok ? 'claimed' : 'unguarded', drop: () => dropRec(c, eid), shown: async () => { await writeRec(c, eid, { state: 'shown', at: Date.now() }); await prune(c); } };
}

// ---------- Clock: server time minus device time, measured by the page ----------
// Stored by the page as {"off": ms, "rtt": ms, "at": device ms} (V4.3) or a bare number (V4.2).
async function clock() {
  try {
    const c = self.caches && await caches.open('rlg-clock'); const r = c && await c.match('/offset');
    if (!r) return { off: 0, margin: 0 };
    const t = await r.text(); let o;
    try { o = JSON.parse(t); } catch (_) { o = Number(t); }
    if (typeof o === 'number') o = { off: o };
    const off = Number(o.off);
    if (!Number.isFinite(off) || Math.abs(off) >= 6 * 3600000) return { off: 0, margin: 0 };
    let margin = Math.min(MAX_MARGIN_MS, Math.max(0, Number(o.rtt) || 0) / 2);
    if (!o.at || Date.now() - o.at > STALE_OFFSET_MS) margin = Math.min(MAX_MARGIN_MS, margin + 1000);
    return { off, margin };
  } catch (_) { return { off: 0, margin: 0 }; }
}
async function expired(d) { if (!d.exp) return false; const k = await clock(); return Date.now() + k.off + k.margin >= d.exp; }

// A callback (receipt or ack) with its own time limit; failures are ignored.
function callback(url, body) {
  try {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const t = setTimeout(() => { if (ctl) ctl.abort(); }, CALLBACK_MS);
    return Promise.race([
      fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctl ? ctl.signal : undefined }).catch(() => null),
      new Promise(r => setTimeout(r, CALLBACK_MS + 50)),
    ]).finally(() => { if (typeof clearTimeout === 'function') clearTimeout(t); });
  } catch (_) { return Promise.resolve(null); }
}
// iOS keeps every banner even with the same tag, so earlier banners of the event are closed first and one stays on screen.
// The expiry is checked AGAIN after reading the open notifications (that read is asynchronous and can take time), right
// before display (GPT phase 2 review, item 1). Returns false when the alert expired meanwhile; nothing is closed then.
async function display(d) {
  let open = [];
  try { open = await self.registration.getNotifications({ tag: d.tag || 'drop' }); } catch (_) { open = []; }
  if (await expired(d)) return false;
  for (const n of open) { try { n.close(); } catch (_) {} }
  await self.registration.showNotification(d.title || 'RatLab Vault', {
    body: d.body || '', icon: 'apple-touch-icon.png', badge: 'brand/badge.png', tag: d.tag || 'drop', renotify: true,
    requireInteraction: d.level === 'live' || !!d.owner,
    data: { url: d.url || '/#watch', link: d.link || '', ack: d.ack || '', ackId: d.ackId || '', eid: d.eid || '', rep: d.rep || 1 },
  });
  return true;
}
// The owner's receipt says what the service worker did with the push: shown (and whether it is then listed in
// Notification Center), or deliberately blocked as a duplicate or as expired.
const SW_RECEIPT_VERSION = 'sw-4.3.2c';
async function receipt(d, outcome) {
  if (!(d.rcpt && d.rid)) return;
  const k = await clock(), shownAt = Date.now();
  let listed = null, open = null;                                              // open: banners of this event on screen now (1 = replaced, not stacked)
  if (outcome === 'shown' || outcome === 'superseded') { try { open = (await self.registration.getNotifications({ tag: d.tag || 'drop' })).length; listed = open > 0; } catch (_) { listed = null; open = null; } }
  await callback(d.rcpt, { eid: d.eid, rid: d.rid, rep: d.rep || 1, shownAt, off: k.off, outcome, listed, open, sw: SW_RECEIPT_VERSION });
}
// Staging test probes only (payload.probe is set only by the staging test plan): show a visible notice instead of nothing,
// so a deliberately blocked test push is never a silent push (iOS revokes subscriptions after repeated silent pushes).
async function probeNotice(d, outcome) {
  if (!d.probe) return;
  await self.registration.showNotification(outcome === 'duplicate' ? '✅ Staging test: duplicate blocked' : '✅ Staging test: expired alert blocked', {
    body: 'This is the expected result of an automatic test.', icon: 'apple-touch-icon.png', tag: 'probe-' + outcome, data: { url: '/#watch' } });
}

const receipts = new Set();         // in-flight receipts, kept alive by the push event but outside the per-event queue
async function displayOnce(d) {
  if (await expired(d)) return 'expired';
  const cl = await claimer(d.eid);
  if (cl.r === 'duplicate') return 'duplicate';
  if (await expired(d)) { await cl.drop(); return 'expired'; }                 // R4-4: rechecked after the claim, right before display
  let ok;
  try { ok = await display(d); }
  catch (e) { await cl.drop(); throw e; }                                      // not shown: a resend may display
  if (!ok) { await cl.drop(); return 'expired'; }                              // expired while reading open notifications
  await cl.shown();
  return 'shown';
}

// Owner reminders (rep > 1) skip the first-display claim (they are meant to repeat) but run in the SAME per-event queue,
// so overlapping reminders replace each other one at a time. A reminder that arrives after a newer one is already on
// screen does not go back to the older number: the newer banner is shown again instead (never a silent push).
const lastRep = new Map();         // eid -> highest reminder number displayed by this worker
async function reminder(d) {
  if (await expired(d)) return 'expired';
  const rep = d.rep || 1, top = lastRep.get(d.eid) || 0;
  if (rep < top) {
    let cur = null;
    try { cur = (await self.registration.getNotifications({ tag: d.tag || 'drop' })).find(n => ((n.data || {}).rep || 0) >= rep) || null; } catch (_) { cur = null; }
    if (cur) { if (!(await display({ ...d, title: cur.title, body: cur.body, rep: cur.data.rep }))) return 'expired'; return 'superseded'; }
  }
  if (!(await display(d))) return 'expired';
  lastRep.set(d.eid, Math.max(top, rep)); if (lastRep.size > MAX) lastRep.delete(lastRep.keys().next().value);
  return 'shown';
}
const chains = new Map();          // eid -> tail of the per-event queue in this worker
function handle(d) {
  let run;
  if (!d.eid) run = (async () => { if (await expired(d)) return 'expired'; return (await display(d)) ? 'shown' : 'expired'; })();
  else {
    const prev = chains.get(d.eid) || Promise.resolve();
    const step = d.owner && (d.rep || 1) > 1 ? () => reminder(d) : () => displayOnce(d);
    run = prev.catch(() => {}).then(step);
    chains.set(d.eid, run);
    run.catch(() => {}).then(() => { if (chains.get(d.eid) === run) chains.delete(d.eid); });
  }
  // The receipt starts only after the alert is shown and recorded; it is not part of the queue above.
  const tail = run.then(async r => {
    if (r !== 'shown') await probeNotice(d, r).catch(() => {});
    const p = receipt(d, r); receipts.add(p); return p.finally(() => receipts.delete(p));
  }, () => {});
  return { run, tail };
}

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { title: 'RatLab Vault', body: e.data && e.data.text() }; }
  const h = handle(d);
  e.waitUntil(Promise.all([h.run.catch(() => {}), h.tail.catch(() => {})]));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const data = e.notification.data || {};
  const url = data.url || '/#watch';
  e.waitUntil((async () => {
    if (data.ack && data.ackId) {
      await callback(data.ack, { id: data.ackId });                            // bounded: a slow server never stalls the tap
      for (const n of await self.registration.getNotifications()) if ((n.data || {}).ackId === data.ackId) n.close();
    }
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if ('focus' in c) { c.navigate(url).catch(() => {}); return c.focus(); } }
    return self.clients.openWindow(url);
  })());
});
