/* BetterMe v2 service worker — cache-first for the app shell so it works
 * offline. API calls (/api/...) are NEVER intercepted or cached: sync data
 * must always go to the network (the app falls back to localStorage itself).
 * v2.4.5: install tolerates a missing asset (one 404 no longer fails the
 * whole install), and the three image files (logo.png, about-photo.jpg, support-qr.png) are network-first — a 404 is
 * passed straight through (never cached, never answered with index.html),
 * so the page's own onerror fallbacks decide what the user sees. */
const CACHE = 'betterme-v2.6.1';
const ASSETS = ['./', './index.html', './manifest.webmanifest', './icons/icon.svg', './logo.png', './about-photo.jpg', './support-qr.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => Promise.allSettled(ASSETS.map((a) => c.add(a))))
      .then(() => self.skipWaiting())
  );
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
  if (/\/(logo\.png|about-photo\.jpg|support-qr\.png)$/.test(url.pathname)) {
    // Images: network-first. Only good responses are cached; a 404 goes
    // back to the page untouched so its onerror fallback can run.
    e.respondWith(
      fetch(e.request).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      }).catch(() => caches.match(e.request).then((hit) => hit || new Response('', { status: 404 })))
    );
    return;
  }
  e.respondWith(
    caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
      }
      return res;
    }).catch(() => {
      if (e.request.mode === 'navigate') return caches.match('./index.html');
      return new Response('', { status: 504 });
    }))
  );
});
