const CACHE_NAME = 'gbt-pwa-v1';

const CORE_ASSETS = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.webmanifest',
  './icons/icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './vendor/sql-wasm.js',
  './vendor/sql-wasm.wasm',
  './vendor/socket.io.esm.min.js',
  './js/bootstrap.js',
  './js/api.js',
  './js/db.js',
  './js/config.js',
  './js/zhizi.js',
  './js/fox.js',
  './js/secure-store.js',
  './core/go.js',
  './core/sgf.js',
  './core/lz.js',
  './core/sha1.js',
  './core/puzzles.js',
  './core/srs.js',
  './core/zhizi-usage.js',
  './core/worker.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/api/')) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      caches.match('./index.html').then((cached) => cached || fetch(req))
    );
    return;
  }

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      });
    })
  );
});
