// RatLab Gallery service worker — only handles drop alerts. No caching, so the ↻ update button still works.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { title: 'RatLab Vault', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'RatLab Vault', {
    body: d.body || '',
    icon: 'apple-touch-icon.png',
    badge: 'brand/badge.png',
    tag: d.tag || 'drop',
    renotify: true,
    requireInteraction: d.level === 'live' || !!d.owner,
    data: { url: d.url || '/#watch', link: d.link || '', ack: d.ack || '', ackId: d.ackId || '' },
  }));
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
