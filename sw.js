// RatLab Gallery service worker — only handles drop alerts. No page caching, so the ↻ update button still works.
// Drop Watch v4.1: every alert carries an event id (eid). A push for an event this phone has already shown is not shown
// again, so a resend after an uncertain delivery displays once. Owner repeats (rep > 1) are exempt: they are meant to
// nag until tapped. The only storage used is a small "seen" list in the Cache API.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

const SEEN = 'rlg-alerts-seen-v1', SEEN_MAX = 200;
async function firstTime(eid) {
  if (!eid || !self.caches) return true;
  try {
    const c = await caches.open(SEEN), key = '/seen/' + encodeURIComponent(eid);
    if (await c.match(key)) return false;
    await c.put(key, new Response(String(Date.now())));
    const keys = await c.keys();
    if (keys.length > SEEN_MAX) for (const k of keys.slice(0, keys.length - SEEN_MAX)) await c.delete(k);
    return true;
  } catch (_) { return true; }   // if storage fails, showing twice beats not showing
}

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { title: 'RatLab Vault', body: e.data && e.data.text() }; }
  e.waitUntil((async () => {
    const repeat = d.owner && (d.rep || 1) > 1;
    if (!repeat && !(await firstTime(d.eid))) return;           // already shown: display once
    await self.registration.showNotification(d.title || 'RatLab Vault', {
      body: d.body || '',
      icon: 'apple-touch-icon.png',
      badge: 'brand/badge.png',
      tag: d.tag || 'drop',
      renotify: true,
      requireInteraction: d.level === 'live' || !!d.owner,
      data: { url: d.url || '/#watch', link: d.link || '', ack: d.ack || '', ackId: d.ackId || '' },
    });
  })());
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const data = e.notification.data || {};
  const url = data.url || '/#watch';
  e.waitUntil((async () => {
    if (data.ack && data.ackId) { // owner alert: stop the repeats and clear the pile
      try { await fetch(data.ack, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: data.ackId }) }); } catch (_) {}
      for (const n of await self.registration.getNotifications()) if ((n.data || {}).ackId === data.ackId) n.close();
    }
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if ('focus' in c) { c.navigate(url).catch(() => {}); return c.focus(); } }
    return self.clients.openWindow(url);
  })());
});
