const CACHE_NAME = 'escape-bot-v136';
const ASSETS_TO_CACHE = [
    "./",
    "./index.html",
    "./operation-queue.js",
    "./chronos3d.js",
    "./pwa-install.js",
    "./local-game.mjs",
    "./offline-map.mjs",
    "./offline-contract.mjs",
    "./checkpoint-engine.mjs",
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
    // Explicit online refreshes must bypass every cached copy, including old game packages.
    if(event.request.cache==='no-store'){
        event.respondWith(fetch(event.request));
        return;
    }
    // Scenario JSON is mutable game content. Fall back only when the network is unavailable.
    if(event.request.method==='GET'&&(requestUrl.pathname.startsWith('/scenarios/')||requestUrl.pathname==='/runtime-catalog.json')){
        event.respondWith(fetch(event.request).catch(async()=>{
            const saved=await caches.match(event.request);
            if(saved)return saved;
            throw Error('Herní data nejsou dostupná offline.');
        }));
        return;
    }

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
                .catch(() => caches.open(CACHE_NAME).then(async cache => (await cache.match(event.request)) || (await cache.match('./index.html')) || caches.match(event.request)))
        );
        return;
    }

    event.respondWith(
        caches.open(CACHE_NAME).then(cache => cache.match(event.request))
            .then(async response => response || (await caches.match(event.request)) || fetch(event.request))
    );
});
