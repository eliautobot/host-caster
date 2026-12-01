// Host-Caster service worker: caches the app shell so the PWA opens offline.
// Navigations: network first, cached index.html when offline. Hashed /assets/*: cache first.
// Never touches /api, /auth or /mcp (live server traffic) or cross-origin requests (streams, APIs).
// Your devices: GET /_hc_remote/<deviceId>/<songId> is a song on another device of the account. sw-remote.js answers
// it through the page that plays it (the page reads the song from that device); a ping tells the page it is here.
// Classic worker script (no modules). The query changes with sw-remote.js's VERSION, so an update never runs an old
// copy of it from the HTTP cache.
importScripts('sw-remote.js?v=2');

const VERSION = 'hostcaster-shell-v2';
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/logo.svg', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function isLive(url) {
  return url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/') || url.pathname.startsWith('/mcp/');
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith(self.hcRemote.PREFIX)) {
    // the worker stays alive until the song's body is over (else a browser may stop it under an open body and the
    // other device keeps sending into nothing)
    let settle;
    const over = new Promise((resolve) => (settle = resolve));
    if (typeof event.waitUntil === 'function') event.waitUntil(over);
    event.respondWith(remoteSong(event, settle));
    return;
  }
  if (isLive(url)) return;

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          if (res.ok) void caches.open(VERSION).then((c) => c.put('/index.html', copy));
          return res;
        })
        .catch(() => caches.match('/index.html').then((r) => r ?? Response.error())),
    );
    return;
  }

  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/') || url.pathname === '/logo.svg') {
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ??
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              void caches.open(VERSION).then((c) => c.put(req, copy));
            }
            return res;
          }),
      ),
    );
  }
});

// the page that asked (else the focused or first window) reads the song; no page = 503
function remoteSong(event, settle) {
  const bridge = self.hcRemote;
  const noPage = () => {
    settle();
    return bridge.failResponse(503, 'No Host-Caster window to read the song');
  };
  return bridge
    .findClient(self.clients, event.clientId)
    .then((client) => (client ? bridge.respond(event.request, client, { onSettled: settle }) : noPage()))
    .catch(noPage);
}

// {type: 'hc-remote-ping'} with a port: the page checks that this worker has the bridge
self.addEventListener('message', (event) => {
  self.hcRemote.answerPing(event);
});
