/* BetterMe v2 service worker — cache-first for the app shell so it works
 * offline. API calls (/api/...) are NEVER intercepted or cached: sync data
 * must always go to the network (the app falls back to localStorage itself). */
const CACHE = 'betterme-v2.4.2';
const ASSETS = ['./', './index.html', './manifest.webmanifest', './icons/icon.svg', './assets/logo.png', './assets/about-photo.jpg', './assets/support-qr.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.pathname.startsWith('/api/')) return; // let the network handle it
  if (url.pathname.startsWith('/mcp')) return; // MCP agent calls: never cached either
  e.respondWith(
    caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
      const copy = res.clone();
      caches.open(CACHE).then((c) => c.put(e.request, copy));
      return res;
    }).catch(() => caches.match('./index.html')))
  );
});
