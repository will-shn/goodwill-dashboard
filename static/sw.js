/* GoodWill Service Worker — instant startup & offline/boot cache.
   - Versioned assets (?v=<mtime>): cache-first (never stale after an edit).
   - HTML pages: network-first with cache fallback.
   - Selected read-only GET /api/*: stale-while-revalidate (with X-GW-Cached timestamp).
   - Live prices (LIVE_API): a saved copy only while it is under LIVE_MAX_AGE old, else the network, falling back to
     the copy when the server can't answer. Hovering a quote link warms these just before the click; the quote page
     polls every 15 s, so a poll never gets the previous poll's answer.
   - POST requests, exports, and notifications are never cached.
*/
const CACHE = "gw-v12";
const NO_CACHE_API = ["/api/export", "/api/dcf/export", "/api/tearsheet", "/api/notifications", "/api/chat", "/api/alerts", "/api/screener/meta"];
const LIVE_API = ["/api/quote", "/api/history", "/api/polymarket/history"];
const LIVE_MAX_AGE = 10000;
const INFLIGHT = new Map();  // url -> Promise<Response>: live requests on their way, shared by identical ones
// A hover warm-up (X-GW-Warm, common.js warmQuote) outlives the page that asked for it: the page it opens takes its
// answer from INFLIGHT, so it must not be cancelled when the first page goes.
const netFetch = req => req.headers.get("X-GW-Warm") ? fetch(new Request(req, {signal: new AbortController().signal})) : fetch(req);
const FONT_HOSTS = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);

self.addEventListener("install", e => {
  self.skipWaiting();
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (FONT_HOSTS.has(url.hostname)) {
    event.respondWith(
      caches.open(CACHE).then(cache =>
        cache.match(req).then(hit => hit || fetch(req).then(res => {
          if (res.ok || res.type === "opaque") cache.put(req, res.clone());
          return res;
        }))
      )
    );
    return;
  }
  if (url.origin !== self.location.origin) return;

  // 1. Versioned JS/CSS (?v=<mtime>) and logos/flags: cache-first (force reload on unversioned logos)
  if (url.searchParams.has("v") || url.pathname.startsWith("/api/logo/") || url.pathname.startsWith("/api/flag/")) {
    const netReq = url.pathname.startsWith("/api/logo/") && url.searchParams.get("v") !== "6"
      ? new Request(req, {cache: "reload"}) : req;
    event.respondWith(
      caches.open(CACHE).then(cache =>
        cache.match(req).then(hit => hit || fetch(netReq).then(res => {
          if (res.ok && !/no-store/.test(res.headers.get("Cache-Control") || "")) cache.put(req, res.clone());
          return res;
        }))
      )
    );
    return;
  }

  // 2. HTML navigations: network-first with cache fallback
  if (req.mode === "navigate" || url.pathname === "/" || url.pathname.endsWith(".html")) {
    event.respondWith(
      caches.open(CACHE).then(cache =>
        fetch(req).then(res => {
          if (res.ok) cache.put(req, res.clone());
          return res;
        }).catch(() => cache.match(req).then(hit => hit || caches.match("/app.html")))
      )
    );
    return;
  }

  // 3. Selected GET /api/*: stale-while-revalidate (live prices: fresh copy or network, see LIVE_API)
  if (url.pathname.startsWith("/api/") && !NO_CACHE_API.some(p => url.pathname.startsWith(p))) {
    event.respondWith(
      caches.open(CACHE).then(cache =>
        cache.match(req).then(hit => {
          const network = () => netFetch(req).then(res => {
            if (res.ok) {
              const hdrs = new Headers(res.headers);
              hdrs.set("X-GW-Cached-At", String(Date.now()));
              res.clone().arrayBuffer().then(buf => {
                cache.put(req, new Response(buf, {status: res.status, statusText: res.statusText, headers: hdrs}));
              });
            }
            return res;
          });
          const saved = () => {
            const hdrs = new Headers(hit.headers);
            hdrs.set("X-GW-Cached", hit.headers.get("X-GW-Cached-At") || String(Date.now()));
            return hit.arrayBuffer().then(buf => new Response(buf, {status: hit.status, statusText: hit.statusText, headers: hdrs}));
          };
          if (LIVE_API.includes(url.pathname)) {
            if (hit && Date.now() - Number(hit.headers.get("X-GW-Cached-At") || 0) < LIVE_MAX_AGE) return saved();
            // the same request already on its way (a hover warm-up) is shared: a second identical GET would wait for
            // the first in the browser's cache and then ask the server again
            let p = INFLIGHT.get(req.url);
            if (!p) {
              p = network();
              INFLIGHT.set(req.url, p);
              const clear = () => { if (INFLIGHT.get(req.url) === p) INFLIGHT.delete(req.url); };
              p.then(clear, clear);
            }
            const shared = p.then(res => res.clone());
            return hit ? shared.then(res => res.status >= 500 ? saved() : res, saved) : shared;
          }
          if (hit) {
            event.waitUntil(network().catch(() => {}));
            return saved();
          }
          return network();
        })
      )
    );
  }
});
