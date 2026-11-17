const CACHE = 'escape-local-shell-SOURCE_VERSION-simulation-v1';
const FILES = ['./', './index.html', './player.mjs', './style.css', './manifest.json', '../checkpoint-engine.mjs', '../icon-180.png', '../icon-192.png', '../icon-512.png'];
self.addEventListener('install', event => event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(FILES))));
self.addEventListener('activate', event => event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key.startsWith('escape-local-shell-') && key !== CACHE) await caches.delete(key);
    await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
    const url = new URL(event.request.url);
    if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
    event.respondWith((async () => {
        const shell = await caches.open(CACHE);
        const cached = await shell.match(event.request, { ignoreSearch: true });
        if (cached) return cached;
        if (event.request.mode === 'navigate' && url.pathname.startsWith(new URL('./', self.location.href).pathname)) return shell.match('./index.html');
        return fetch(event.request);
    })());
});
