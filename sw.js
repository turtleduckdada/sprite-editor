/* the app's own files: newest from the network, the kept copy when there is none. Dropbox calls are not touched. */
const NAME = 'sprite-8ed7797e6928', FILES = ["./", "index.html", "app.webmanifest", "js/hosted.js", "js/engine.js", "js/assets.js", "js/store.js", "js/transfer.js", "js/cloud.js", "js/layer.js", "js/app.js"];
self.addEventListener('install', e => e.waitUntil(caches.open(NAME).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('sprite-') && k !== NAME).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const copy = r.clone(); caches.open(NAME).then(c => c.put(e.request, copy)); } return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true })));
});
