// v8: discard stored onboarding responses and always fetch setup from the network.
// v7: the push and notificationclick handlers show alerts.
// v6: discard pages cached before the token setup form's security fixes.
// v5: the manifest and icons are network-first. v4 kept the manifest cache-first under a fixed cache name,
// so installed phones never saw a new manifest (an old one with an SVG icon gave iOS a letter icon).
// v4: the page's CSS and JS moved to /static/, with a ?v=<content hash> the server adds.
// v3: pages are network-first (v2 served a cached page until the cache name changed),
// only GET responses are cached, and history is cached once per monitor.
const CACHE_NAME = 'aq-dashboard-v8';
const STATIC_ASSETS = [
  '/',
  'https://cdn.jsdelivr.net/npm/chart.js@4',
  'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap',
];
const CROSS_ORIGIN_OK = ['fonts.googleapis.com', 'fonts.gstatic.com', 'cdn.jsdelivr.net'];

// Install: cache the shell. A failed asset does not block installation.
self.addEventListener('install', (event) => {
  event.waitUntil(
    Promise.allSettled(STATIC_ASSETS.map((url) => fetch(url).then((response) => putInCache(url, response))))
      .then(() => self.skipWaiting())
  );
});

// Activate: remove older caches.
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(names.filter((name) => name !== CACHE_NAME).map((name) => caches.delete(name))))
      .then(() => self.clients.claim())
  );
});

// History requests carry from/to times, so they never repeat. Cache them under the monitor's path only,
// which keeps one copy per monitor and lets the page find it offline.
function cacheKey(request, url) {
  if (url.pathname.startsWith('/api/history/')) return new Request(url.origin + url.pathname);
  return request;
}

function putInCache(key, response) {
  if (!response || !response.ok || /\bno-store\b/i.test(response.headers.get('Cache-Control') || '')) return;
  const copy = response.clone();
  return caches.open(CACHE_NAME).then((cache) => cache.put(key, copy)).catch(() => {});
}

// Network first, then the last cached copy.
function networkFirst(request, key, offlineResponse) {
  return fetch(request)
    .then((response) => { putInCache(key, response); return response; })
    .catch(() => caches.match(key).then((cached) => {
      if (!cached) return offlineResponse();
      // Opaque cross-origin copies cannot be reconstructed. API/page fallbacks carry
      // their provenance so the page never treats old observations as a new response.
      if (cached.type === 'opaque') return cached;
      const headers = new Headers(cached.headers);
      headers.set('X-Home-Air-Cache', 'fallback');
      return new Response(cached.body, { status: cached.status, statusText: cached.statusText, headers });
    }));
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  // The Cache API only stores GET. POST /api/analyze goes straight to the network;
  // the page keeps its last summary in localStorage for offline use.
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const sameOrigin = url.origin === self.location.origin;
  if (!sameOrigin && !CROSS_ORIGIN_OK.includes(url.hostname)) return;

  if (sameOrigin && (url.pathname === '/setup' || url.pathname === '/api/onboarding' || url.pathname.startsWith('/api/onboarding/'))) {
    event.respondWith(fetch(request, { cache: 'no-store' }));
    return;
  }

  if (sameOrigin && url.pathname.startsWith('/api/')) {
    const key = cacheKey(request, url);
    event.respondWith(networkFirst(request, key, () => new Response(
      JSON.stringify({ error: 'Offline, and no earlier copy of this data.' }),
      { status: 503, statusText: 'Service Unavailable', headers: { 'Content-Type': 'application/json' } }
    )));
    return;
  }

  // Pages: network first, so a new deploy shows on the next visit.
  if (request.mode === 'navigate' || request.destination === 'document') {
    event.respondWith(networkFirst(request, request, () => caches.match('/').then((page) => page || Response.error())));
    return;
  }

  // Manifest and icons: network first, so a new icon reaches installed phones.
  if (sameOrigin && (url.pathname === '/manifest.json' || url.pathname.startsWith('/static/icons/') || /^\/(apple-touch-icon[\w-]*\.png|favicon\.ico)$/.test(url.pathname))) {
    event.respondWith(networkFirst(request, request, () => Response.error()));
    return;
  }

  // Our CSS and JS: the URL carries a content hash, so cache first is safe.
  // Storing a new version removes the older copies of the same file.
  if (sameOrigin && url.pathname.startsWith('/static/')) {
    event.respondWith(caches.match(request).then((cached) => cached || fetch(request).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.keys().then((keys) => Promise.all(
          keys.filter((k) => new URL(k.url).pathname === url.pathname && k.url !== request.url).map((k) => cache.delete(k))
        )).then(() => cache.put(request, copy))).catch(() => {});
      }
      return response;
    })));
    return;
  }

  // Fonts and CDN scripts: cache first.
  event.respondWith(
    caches.match(request).then((cached) => cached || fetch(request).then((response) => {
      if (response.ok || response.type === 'opaque') {
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(request, copy)).catch(() => {});
      }
      return response;
    }))
  );
});

// Push: Safari revokes the subscription when a push shows nothing, so every path shows a notification at once.
self.addEventListener('push', (event) => {
  let message = {};
  try { message = event.data ? event.data.json() || {} : {}; } catch (error) { message = {}; }
  event.waitUntil(self.registration.showNotification(message.title || 'Home Air', {
    body: message.body || '',
    icon: '/static/icons/icon-192.png',
    data: { url: typeof message.url === 'string' ? message.url : '/#summary' },
  }));
});

// Click: focus a Home Air window at the Summary, or open one. Only this app's own address is followed.
// Where WindowClient.navigate is missing or refuses (unchecked on iOS), the window gets {type: "open", url} and
// static/alerts.js moves itself there.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  let target = new URL('/#summary', self.location.origin);
  try {
    const asked = new URL((event.notification.data || {}).url || '/#summary', self.location.origin);
    if (asked.origin === self.location.origin) target = asked;
  } catch (error) { /* keep the Summary */ }
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
    const client = windows.find((c) => new URL(c.url).origin === self.location.origin && 'focus' in c);
    if (!client) return self.clients.openWindow(target.href);
    const tell = () => {
      client.postMessage({ type: 'open', url: target.href });
      return Promise.resolve(client.focus()).catch(() => client);
    };
    return Promise.resolve(client.focus()).catch(() => client).then((focused) => {
      const win = focused || client;
      if (typeof win.navigate !== 'function') return tell();
      return Promise.resolve(win.navigate(target.href)).then((moved) => moved || tell(), tell);
    });
  }));
});
