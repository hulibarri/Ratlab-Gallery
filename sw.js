// RatLab Gallery service worker — only handles drop alerts. No caching, so the ↻ update button still works.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { title: 'RatLab Vault', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'RatLab Vault', {
    body: d.body || '',
    icon: 'apple-touch-icon.png',
    badge: 'favicon.png',
    tag: d.tag || 'drop',
    renotify: true,
    requireInteraction: d.level === 'live',
    data: { url: d.url || '/#watch', link: d.link || '' },
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/#watch';
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if ('focus' in c) { c.navigate(url).catch(() => {}); return c.focus(); } }
    return self.clients.openWindow(url);
  })());
});
