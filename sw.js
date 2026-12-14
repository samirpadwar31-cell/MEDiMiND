/* MEDiMiND service worker: offline app shell + notification taps */
const CACHE = 'medimind-v2';
const SHELL = ['./', 'index.html', 'manifest.json', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) =>
    Promise.all(SHELL.map((u) => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Only cache the app itself and the OCR library; never health/cloud/AI API calls.
  const ok = url.origin === self.location.origin || url.hostname === 'cdn.jsdelivr.net';
  if (!ok) return;
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).then((r) => {
      const copy = r.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); return r;
    }).catch(() => caches.match(req).then((m) => m || caches.match('index.html') || caches.match('./'))));
    return;
  }
  e.respondWith(caches.match(req).then((hit) => {
    const net = fetch(req).then((r) => {
      if (r && (r.ok || r.type === 'opaque')) { const copy = r.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return r;
    }).catch(() => hit);
    return hit || net;
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const d = e.notification.data || {};
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    if (list.length) {
      const c = list[0];
      if (e.action === 'taken') c.postMessage({ type: 'markTaken', profile: d.profile, med: d.med });
      return c.focus();
    }
    return self.clients.openWindow('./');
  }));
});

/* Reliable alarms: the alarm server sends an empty push at each reminder time. */
self.addEventListener('push', (e) => {
  e.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (list.some((c) => c.visibilityState === 'visible')) return; /* app is open and already rings by itself */
    await self.registration.showNotification('MEDiMiND: medicine time', {
      body: 'Open MEDiMiND to see which dose is due.',
      tag: 'medimind-due', renotify: true, requireInteraction: true,
      icon: 'icon-192.png', badge: 'icon-192.png', vibrate: [300, 150, 300],
    });
  })());
});