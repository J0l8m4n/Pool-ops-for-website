// The Guest Book's own loading screen, for when Render is waking the server up.
//
// On Render's free plan the server goes to sleep after about 15 minutes with no visitors, and the first visit after
// that waits while Render starts it again, normally behind Render's own "waking up" page. This service worker runs on
// each tablet (every page of the server registers it) and stands in front of page loads: when the answer doesn't come
// from the Guest Book server (it has no "x-guest-book" header, as Render's waking page doesn't) or takes more than a few
// seconds, the tablet shows the Guest Book's loading screen instead. That screen asks the server every two seconds
// (GET /healthz) and opens the page as soon as it answers. Only page loads (GET navigations) are touched; everything
// else (the database, weather, lightning) goes straight to the network.
//
// The homepage (/, server/home.html: the departments, the passcode and its own loading screen) is kept on the tablet
// and opens at once, from the copy, even while the server is asleep; the copy is refreshed whenever the server is up.
// Nothing else is kept.
"use strict";
const SHELL = "gb-home-v1";                             // the homepage's copy (a new name drops the old copy)
const WAIT_MS = 4000;                                   // a page that takes longer than this gets the loading screen
const DEPARTMENTS = /*DEPARTMENTS*/[];                  // { id: name }, filled in by the server
let passUntil = 0;                                      // the loading screen saw the server answer: its reload waits

self.addEventListener("install", e => {
  self.skipWaiting();
  e.waitUntil(caches.open(SHELL).then(c => refreshHome(c)).catch(() => {}));
});
self.addEventListener("activate", e => e.waitUntil(caches.keys()
  .then(keys => Promise.all(keys.filter(k => k.startsWith("gb-home-") && k !== SHELL).map(k => caches.delete(k))))
  .then(() => self.clients.claim())));
// The homepage from the server, kept only when it really came from the Guest Book server.
function refreshHome(cache) {
  return fetch(new Request("/", { cache: "no-store", credentials: "same-origin" })).then(r => {
    if (r.ok && r.headers.get("x-guest-book") === "1") return cache.put("/", r);
  });
}
self.addEventListener("message", e => { if (e.data === "gb-ready") passUntil = Date.now() + 15000; });

self.addEventListener("fetch", e => {
  const req = e.request;
  if (req.mode !== "navigate" || req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === "/") { e.respondWith(homepage(req, url, e)); return; }
  e.respondWith(answer(req, url));
});

// The homepage: the kept copy at once (and a fresh one fetched for next time), or the server's if there is no copy yet.
async function homepage(req, url, e) {
  const cache = await caches.open(SHELL), kept = await cache.match("/");
  if (kept) { e.waitUntil(refreshHome(cache).catch(() => {})); return kept; }
  const r = await answer(req, url);
  if (r.headers.get("x-guest-book") === "1") cache.put("/", r.clone()).catch(() => {});
  return r;
}

async function answer(req, url) {
  // The Guest Book's own answer: its header, or one of its redirects (whose headers a service worker can't read).
  const net = fetch(req).then(r => r.type === "opaqueredirect" || r.headers.get("x-guest-book") ? r : Promise.reject(new Error("not the Guest Book yet")));
  net.catch(() => {});
  try {
    if (Date.now() < passUntil) { passUntil = 0; return await net; }   // the server just answered: wait for this page, however long
    return await Promise.race([net, new Promise((_, no) => setTimeout(() => no(new Error("slow")), WAIT_MS))]);
  } catch (e) {
    // A department's page: the homepage's copy picks it up (its passcode first, or straight to the loading screen if
    // this tablet is signed in there). Anything else: the loading screen.
    const kept = url.pathname.startsWith("/d/") && await caches.match("/");
    return kept || loadingScreen(url);
  }
}

function loadingScreen(url) {
  const m = /^\/d\/([a-z-]+)/.exec(url.pathname), name = m && DEPARTMENTS[m[1]];
  const what = name ? "Opening " + name + "…" : url.pathname.startsWith("/admin") ? "Opening the admin page…" : "Opening the Guest Book…";
  return new Response(LOADING.replace("{{WHAT}}", what), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

const LOADING = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Opening · Guest Book</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@500;600&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<style>
  :root { --navy: #10263b; --navy-2: #1a3854; --brass: #a8864f; --brass-soft: #d9c7a3; --ivory: #fbf7ef; }
  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body { margin: 0; display: grid; place-items: center; padding: 24px; text-align: center; color: var(--ivory);
         font: 16px/1.45 Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
         background: radial-gradient(120% 80% at 50% 0%, #22466a 0%, var(--navy-2) 45%, var(--navy) 100%); }
  .box { max-width: 440px; }
  .sub { font-size: 11px; font-weight: 600; letter-spacing: .34em; text-transform: uppercase; color: var(--brass-soft); }
  h1 { margin: 8px 0 26px; font: 600 48px/1 "Cormorant Garamond", Georgia, serif; letter-spacing: .01em; }
  .ring { position: relative; width: 92px; height: 92px; margin: 0 auto 26px; }
  .ring svg { width: 100%; height: 100%; animation: turn 1.6s linear infinite; }
  .ring circle { fill: none; stroke-width: 2.4; }
  .ring .trk { stroke: rgba(217, 199, 163, .18); }
  .ring .arc { stroke: var(--brass); stroke-linecap: round; stroke-dasharray: 70 230; }
  .wave { position: absolute; inset: 0; display: grid; place-items: center; }
  .wave svg { width: 40px; height: 40px; animation: none; fill: none; stroke: var(--brass-soft); stroke-width: 1.6; stroke-linecap: round; }
  .wave path { animation: bob 2.4s ease-in-out infinite; } .wave path + path { animation-delay: .3s; }
  @keyframes turn { to { transform: rotate(360deg); } }
  @keyframes bob { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-2px); } }
  .what { font: 600 26px/1.2 "Cormorant Garamond", Georgia, serif; }
  .note { margin: 8px 0 0; color: rgba(251, 247, 239, .78); font-size: 14px; }
  button { margin-top: 20px; padding: 11px 18px; border: 1px solid rgba(217, 199, 163, .6); border-radius: 4px; background: transparent; color: var(--ivory);
           font: 600 12px/1 Inter, system-ui, sans-serif; letter-spacing: .08em; text-transform: uppercase; cursor: pointer; }
  @media (prefers-reduced-motion: reduce) { .ring svg, .wave path { animation: none; } }
</style></head><body>
<div class="box" role="status" aria-live="polite">
  <div class="sub">Pool &amp; Beach Operations</div><h1>Guest Book</h1>
  <div class="ring" aria-hidden="true"><svg viewBox="0 0 100 100"><circle class="trk" cx="50" cy="50" r="46"/><circle class="arc" cx="50" cy="50" r="46"/></svg>
    <div class="wave"><svg viewBox="0 0 24 24"><path d="M3 10c2 0 2-1.6 4.5-1.6S9.5 10 12 10s2.5-1.6 4.5-1.6S19 10 21 10"/><path d="M3 15c2 0 2-1.6 4.5-1.6S9.5 15 12 15s2.5-1.6 4.5-1.6S19 15 21 15"/></svg></div></div>
  <div class="what" id="what">{{WHAT}}</div>
  <p class="note" id="note">Waking up the Guest Book. This can take up to a minute.</p>
  <button type="button" id="again" hidden>Try again</button>
</div>
<script>
(function () {
  var start = Date.now(), note = document.getElementById("note"), again = document.getElementById("again"), done = false;
  function say() {
    var s = (Date.now() - start) / 1000;
    if (!navigator.onLine) note.textContent = "This tablet is offline. The Guest Book opens as soon as it's back online.";
    else if (s > 120) { note.textContent = "This is taking longer than usual. Check the tablet's Wi-Fi."; again.hidden = false; }
    else if (s > 40) note.textContent = "Almost there…";
    else note.textContent = "Waking up the Guest Book. This can take up to a minute.";
  }
  function open() {
    if (done) return; done = true;
    var sw = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (sw) sw.postMessage("gb-ready");
    setTimeout(function () { location.reload(); }, 60);
  }
  function check() {
    if (done) return;
    // each check gives up after 5 seconds, so one that never gets an answer doesn't stop the next
    var ctl = window.AbortController ? new AbortController() : null, t = ctl && setTimeout(function () { ctl.abort(); }, 5000);
    fetch("/healthz", { cache: "no-store", signal: ctl ? ctl.signal : undefined }).then(function (r) {
      clearTimeout(t);
      if (!r.ok || r.headers.get("x-guest-book") !== "1") throw new Error("not yet");
      return r.text();
    }).then(function (t) { if (t.trim() === "ok") open(); else throw new Error("not yet"); })
      .catch(function () { say(); setTimeout(check, 2000); });
  }
  again.addEventListener("click", function () { location.reload(); });
  window.addEventListener("online", check);
  check();
})();
</script>
</body></html>`;
