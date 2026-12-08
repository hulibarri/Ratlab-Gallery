// RatLab Gallery service worker — only handles drop alerts. No page caching, so the ↻ update button still works.
//
// Drop Watch v4.2 display contract (GPT round 3, R3-3 / R3-4). Bounded at-least-once delivery, NOT exactly-once:
//   - Expired alerts are never shown: exp is checked immediately before display (device clock + the offset the page
//     measured against the server), for first alerts AND owner repeats.
//   - One event id displays once: pushes for the same eid are serialized in this worker, and a durable record
//     ("claimed" -> "shown") in the Cache API stops a later duplicate. The record is written as "shown" only AFTER
//     showNotification succeeds; if showing fails, the claim is removed so a resend can still display.
//   - A claim left by a worker that died mid-display expires after CLAIM_MS, so a later resend is shown (recovery).
//     Ambiguous window: a crash after the notification appeared but before "shown" was written can show it twice.
//   - If storage is unavailable or evicted, the alert is shown (showing twice beats missing a drop).
//   - Owner repeats (rep > 1) are exempt from de-duplication: they are meant to nag until tapped.
// Platform note: browsers require a visible notification per push (userVisibleOnly). A suppressed duplicate or expired
// push may make Chrome show its own generic notice, and Safari may penalize repeated silent pushes. The server already
// refuses expired sends and resends at most once, so suppression on the phone should be rare. Verify on real devices.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

const STORE = 'rlg-alerts-seen-v2', MAX = 200, CLAIM_MS = 5000;
const key = eid => '/seen/' + encodeURIComponent(eid);
async function store() { try { return self.caches ? await caches.open(STORE) : null; } catch (_) { return null; } }
async function readRec(c, eid) { try { const r = c && await c.match(key(eid)); return r ? JSON.parse(await r.text()) : null; } catch (_) { return null; } }
async function writeRec(c, eid, rec) { try { if (c) await c.put(key(eid), new Response(JSON.stringify(rec))); return true; } catch (_) { return false; } }
async function dropRec(c, eid) { try { if (c) await c.delete(key(eid)); } catch (_) {} }
async function prune(c) { try { const ks = await c.keys(); if (ks.length > MAX) for (const k of ks.slice(0, ks.length - MAX)) await c.delete(k); } catch (_) {} }
async function clockOffset() {      // server time minus device time, measured by the page when it was last open
  try { const c = self.caches && await caches.open('rlg-clock'); const r = c && await c.match('/offset'); const n = r ? Number(await r.text()) : 0; return Number.isFinite(n) && Math.abs(n) < 6 * 3600000 ? n : 0; } catch (_) { return 0; }
}

async function show(d) {
  await self.registration.showNotification(d.title || 'RatLab Vault', {
    body: d.body || '', icon: 'apple-touch-icon.png', badge: 'brand/badge.png', tag: d.tag || 'drop', renotify: true,
    requireInteraction: d.level === 'live' || !!d.owner,
    data: { url: d.url || '/#watch', link: d.link || '', ack: d.ack || '', ackId: d.ackId || '' },
  });
  if (d.rcpt && d.rid) { try { await fetch(d.rcpt, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eid: d.eid, rid: d.rid, rep: d.rep || 1, shownAt: Date.now() }) }); } catch (_) {} }
}
async function expired(d) { return !!d.exp && Date.now() + await clockOffset() >= d.exp; }

async function displayOnce(d) {
  const c = await store();
  const rec = await readRec(c, d.eid);
  if (rec && rec.state === 'shown') return 'duplicate';
  if (rec && rec.state === 'claimed' && Date.now() - rec.at < CLAIM_MS) return 'duplicate';   // being shown right now
  if (await expired(d)) return 'expired';                                                     // checked again just before display
  await writeRec(c, d.eid, { state: 'claimed', at: Date.now() });
  try { await show(d); }
  catch (e) { await dropRec(c, d.eid); throw e; }                                           // not shown: a resend may display
  await writeRec(c, d.eid, { state: 'shown', at: Date.now() });
  if (c) await prune(c);
  return 'shown';
}

const chains = new Map();          // eid -> tail of the per-event queue in this worker
function handle(d) {
  if (!d.eid || (d.owner && (d.rep || 1) > 1)) return (async () => { if (await expired(d)) return 'expired'; await show(d); return 'shown'; })();
  const prev = chains.get(d.eid) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => displayOnce(d));
  chains.set(d.eid, run);
  run.catch(() => {}).then(() => { if (chains.get(d.eid) === run) chains.delete(d.eid); });
  return run;
}

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { title: 'RatLab Vault', body: e.data && e.data.text() }; }
  e.waitUntil(handle(d).catch(() => {}));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const data = e.notification.data || {};
  const url = data.url || '/#watch';
  e.waitUntil((async () => {
    if (data.ack && data.ackId) {
      try { await fetch(data.ack, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: data.ackId }) }); } catch (_) {}
      for (const n of await self.registration.getNotifications()) if ((n.data || {}).ackId === data.ackId) n.close();
    }
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if ('focus' in c) { c.navigate(url).catch(() => {}); return c.focus(); } }
    return self.clients.openWindow(url);
  })());
});
