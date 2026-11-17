const CACHE_NAME = 'escape-bot-v133';
const ASSETS_TO_CACHE = [
    "./",
    "./index.html",
    "./operation-queue.js",
    "./chronos3d.js",
    "./pwa-install.js",
    "./manifest.json",
    "./icon.svg",
    "./icon-180.png",
    "./icon-192.png",
    "./icon-512.png"
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS_TO_CACHE))
    );
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((cacheNames) => {
            return Promise.all(
                cacheNames.map((cache) => {
                    if (cache.startsWith('escape-bot-') && cache !== CACHE_NAME) return caches.delete(cache);
                })
            );
        })
    );
    self.clients.claim();
});

self.addEventListener('message', (event) => {
    if (event.data?.type === 'GET_BUILD_VERSION') {
        event.source?.postMessage({type: 'BUILD_VERSION', version: CACHE_NAME.replace('escape-bot-', '')});
    }
});

self.addEventListener('fetch', (event) => {
    const requestUrl = new URL(event.request.url);
    // Dynamický backendový stav a mapová geometrie nesmí uvíznout ve statické
    // cache aplikace. Pro API vždy preferujeme přímo síťovou odpověď.
    if (requestUrl.pathname.startsWith('/api/')) {
        event.respondWith(fetch(event.request));
        return;
    }
    if (event.request.url.includes('/ws') || event.request.method !== 'GET') return;

    // HTML musí být po nasazení kompatibilní s aktuálním backendem. Při
    // navigaci proto preferujeme síť a cache používáme pouze při výpadku.
    if (event.request.mode === 'navigate' || requestUrl.pathname.endsWith('/index.html')) {
        event.respondWith(
            fetch(event.request)
                .then((response) => {
                    const copy = response.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
                    return response;
                })
                .catch(() => caches.match(event.request).then((response) => response || caches.match('./index.html')))
        );
        return;
    }

    event.respondWith(
        caches.match(event.request)
            .then((response) => response || fetch(event.request))
    );
});
