const SHELL_CACHE = "emc-fintrack-shell-v1";
const STATIC_ASSETS = new Set([
  "/manifest.webmanifest",
  "/icons/icon-180.png",
  "/icons/icon-192.png",
  "/icons/icon-512.png"
]);

self.addEventListener("install", event => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys
        .filter(key => key.startsWith("emc-fintrack-shell-") && key !== SHELL_CACHE)
        .map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin ||
      url.pathname.startsWith("/api/") || url.pathname.startsWith("/socket.io/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request).then(response => {
        if (!response.ok) return response;
        return caches.open(SHELL_CACHE)
          .then(cache => cache.put("/", response.clone()))
          .catch(error => console.warn("Unable to update the cached app shell:", error))
          .then(() => response);
      }).catch(() => caches.match("/"))
    );
    return;
  }

  if (STATIC_ASSETS.has(url.pathname)) {
    event.respondWith(
      caches.match(request).then(cached => {
        if (cached) return cached;
        return fetch(request).then(response => {
          if (!response.ok) return response;
          return caches.open(SHELL_CACHE)
            .then(cache => cache.put(request, response.clone()))
            .catch(error => console.warn("Unable to cache an app install asset:", error))
            .then(() => response);
        });
      })
    );
  }
});
