// Network first, so updates arrive; the saved copy is used when offline.
const NAME = 'ringtone-v2';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'icon.png', 'manifest.webmanifest', 'vendor/lamejs.iife.js', 'vendor/mediabunny.min.mjs'];
self.addEventListener('install', e => e.waitUntil(caches.open(NAME).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(r => {
    if (r.ok) { const copy = r.clone(); e.waitUntil(caches.open(NAME).then(c => c.put(e.request, copy))); }
    return r;
  }).catch(async () => (await caches.match(e.request)) ?? Response.error()));
});
