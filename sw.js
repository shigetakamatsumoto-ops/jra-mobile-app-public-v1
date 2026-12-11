/* JRA app Service Worker: independent cache name prefix; NEVER caches private data or the GitHub API. */
const PREFIX = "jra-mobile-shell-";
const SHELL_CACHE = PREFIX + "v1.1.0";
const SHELL_ASSETS = ["./", "./index.html", "./styles.css?v=1.1.0", "./app.js?v=1.1.0", "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(SHELL_ASSETS)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  // delete only OUR old caches (same github.io origin is shared with other apps such as the NAR app)
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith(PREFIX) && k !== SHELL_CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.hostname === "api.github.com" || url.pathname.includes("/data/")) {
    e.respondWith(fetch(e.request, { cache: "no-store" }));   // private feed: network only
    return;
  }
  if (url.origin !== self.location.origin || !url.pathname.startsWith(new URL(self.registration.scope).pathname)) return;
  // shell: network-first so app updates arrive immediately; cache as offline fallback
  e.respondWith(fetch(e.request).then((r) => { const cp = r.clone(); caches.open(SHELL_CACHE).then((c) => c.put(e.request, cp)); return r; })
    .catch(() => caches.match(e.request).then((m) => m || caches.match("./index.html"))));
});
