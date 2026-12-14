/* Mallchain service worker.
 *
 * Scope: the public application shell only — HTML, hashed JS/CSS chunks, fonts
 * and icons. It must never store account data: /api and /socket.io are always
 * passed straight to the network, and non-GET requests are ignored, so a
 * signed-out or shared device cannot replay someone else's responses from a
 * cache. Authentication is a cookie-scoped session; the cache holds none.
 *
 * Strategy:
 *   navigation  → network-first, fall back to the cached shell (offline launch)
 *   static GET  → cache-first (Vite fingerprints asset filenames, so a cached
 *                 file is immutable) with a background fill on first use
 *   everything else → untouched
 */

const CACHE_PREFIX = 'mallchain-shell-';
const CACHE = CACHE_PREFIX + 'v3';

/** Resolve a path against the sw's own directory so sub-path deploys work. */
const at = (path) => new URL(path, self.registration.scope).href;
const INDEX = at('index.html');
const CORE = ['', 'index.html', 'manifest.webmanifest', 'favicon.svg', 'mallchain.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png', 'icons/apple-touch-icon.png'].map(at);

const OFFLINE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#f6f3ec">
<title>Mallchain — offline</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
         background: #f6f3ec; color: #1c1b18;
         font: 15px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 34rem; padding: 2.5rem 1.5rem; text-align: center; }
  img { width: 56px; height: 56px; margin-bottom: 1.25rem; }
  h1 { font-size: 1.35rem; margin: 0 0 .5rem; }
  p { color: #565248; margin: 0 0 1.5rem; }
  button { font: inherit; font-weight: 700; padding: .7rem 1.4rem; border-radius: 10px;
           border: 1px solid #6f4804; background: #8a5a06; color: #fffdf9; cursor: pointer; }
</style></head>
<body><main>
  <img src="${at('icons/icon-192.png')}" alt="">
  <h1>You’re offline</h1>
  <p>Mallchain needs a connection for balances and transactions. Pages you already opened stay available.</p>
  <button onclick="location.reload()">Try again</button>
</main></body></html>`;

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // One missing optional file must not fail the whole install.
      await Promise.allSettled(CORE.map((url) => cache.add(new Request(url, { cache: 'reload' }))));
      // Update with nobody looking: take over immediately, so the next launch is
      // this build and no prompt is ever shown. A minimised window still counts as
      // a client, and there the page decides when to swap — a waiting build is
      // activated by the Reload the banner offers, never under an open send.
      if (!self.registration.active) return;
      const watching = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (watching.length === 0) await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE).map((name) => caches.delete(name)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

function isApiRequest(url) {
  return url.pathname.includes('/api/') || url.pathname.includes('/socket.io');
}

function isStaticAsset(request, url) {
  if (url.origin !== self.location.origin) return false;
  if (request.destination === 'document') return false;
  if (isApiRequest(url)) return false;
  return (
    request.destination === 'script' ||
    request.destination === 'style' ||
    request.destination === 'font' ||
    request.destination === 'image' ||
    request.destination === 'manifest' ||
    /\.(?:js|mjs|css|woff2?|png|svg|webp|ico|json)$/.test(url.pathname)
  );
}

async function handleNavigation(request) {
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      const cache = await caches.open(CACHE);
      // Store the shell once, under index.html — never per visited URL, so a
      // query string or deep link cannot pin a stale copy.
      cache.put(INDEX, response.clone()).catch(() => {});
    }
    return response;
  } catch {
    const cache = await caches.open(CACHE);
    return (await cache.match(INDEX)) || new Response(OFFLINE_HTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
}

async function handleStatic(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response && response.ok && response.type === 'basic') {
    cache.put(request, response.clone()).catch(() => {});
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin || isApiRequest(url)) return;

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(request));
    return;
  }

  if (isStaticAsset(request, url)) {
    event.respondWith(handleStatic(request));
  }
});
