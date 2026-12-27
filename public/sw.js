// Strike service worker: caches the app shell so it opens with no signal.
// API calls are never cached here; the app keeps its own offline copy of runs and a scan queue.
const CACHE = 'strike-v4';
const SHELL = ['/', '/app.js', '/styles.css', '/vendor/jsQR.js', '/vendor/qrcode.js', '/labels.js', '/vendor/jspdf.js', '/vendor/fflate.js', '/manifest.webmanifest',
  '/icons/icon-192.png', '/icons/icon-512.png', '/icons/apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  if (e.request.mode === 'navigate') {
    // network first, fall back to cached shell (covers /t/<tag> links too)
    e.respondWith(fetch(e.request).catch(() => caches.match('/')));
    return;
  }
  // stale-while-revalidate for static files and QR images
  e.respondWith(caches.open(CACHE).then(async (c) => {
    const hit = await c.match(e.request);
    const net = fetch(e.request).then((r) => { if (r.ok) c.put(e.request, r.clone()); return r; }).catch(() => hit);
    return hit || net;
  }));
});
