// The pool's own Guest Book server, for Render (render.yaml) with the database on Neon (Postgres).
//
//   node server/server.js
//
// Settings (environment variables, set in Render):
//   DATABASE_URL     Neon's connection string (postgresql://…). Required.
//   STAFF_PASSCODE   the passcode staff type to open the Guest Book. Required. Changing it signs every tablet out.
//   SESSION_SECRET   signs the "signed in" cookie. Render makes one (render.yaml); without it, a restart signs
//                    everyone out.
//   PORT             set by Render.
//
// It serves the Guest Book page (server/app.html) with server/gb-db.js in front of it, which gives the page a shared
// database: every tablet reads and writes the same documents here, and sees each change as it happens. Everything
// except the sign-in page needs the passcode first. The demo (demo/index.html) is served at /demo/ and still keeps its
// fictional guests on each device only.
//
// The documents live in one Postgres table: docs(path, parent, data, updated_at). A document's path is its collection
// and id, like "families/f-smith" or "checkins/2026-11-30/entries/h-1205-smith".
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");

const ROOT = path.join(__dirname, "..");
const PATH = /^[A-Za-z0-9_\-.~:@+]+(\/[A-Za-z0-9_\-.~:@+]+)*$/;
const isDoc = p => typeof p === "string" && p.length <= 400 && PATH.test(p) && p.split("/").length % 2 === 0;
const isCol = p => typeof p === "string" && p.length <= 400 && PATH.test(p) && p.split("/").length % 2 === 1;
const parentOf = p => p.split("/").slice(0, -1).join("/");
const MAX_BODY = 10 * 1024 * 1024;              // today's hotel list is the biggest document, well under this
const SESSION_DAYS = 30;

// ---- Storage: Postgres in use, or in memory for the tests ----
class MemoryStore extends EventEmitter {
  constructor() { super(); this.docs = new Map(); }
  async init() {}
  async list(col) { return [...this.docs].filter(([p]) => parentOf(p) === col).sort(([a], [b]) => a.localeCompare(b)).map(([p, data]) => ({ id: p.split("/").pop(), data })); }
  async get(p) { return this.docs.get(p); }
  async set(p, data) { this.docs.set(p, data); this.emit("change", p, data); }
  async update(p, data) {
    if (!this.docs.has(p)) throw Object.assign(new Error("no such document"), { code: "invalid_argument" });
    const next = { ...this.docs.get(p), ...data }; this.docs.set(p, next); this.emit("change", p, next);
  }
  async delete(p) { this.docs.delete(p); this.emit("change", p, null); }
  async close() {}
}
class PgStore extends EventEmitter {
  constructor(url) {
    super();
    const { Pool } = require("pg");
    this.pool = new Pool({ connectionString: url, max: 5, idleTimeoutMillis: 30000 });
    this.pool.on("error", e => console.error("database:", e.message));    // a dropped idle connection; the pool replaces it
  }
  async init() {
    await this.pool.query(`CREATE TABLE IF NOT EXISTS docs (
      path text PRIMARY KEY, parent text NOT NULL, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`);
    await this.pool.query("CREATE INDEX IF NOT EXISTS docs_parent ON docs (parent)");
  }
  async list(col) {
    const r = await this.pool.query("SELECT path, data FROM docs WHERE parent = $1 ORDER BY path", [col]);
    return r.rows.map(row => ({ id: row.path.split("/").pop(), data: row.data }));
  }
  async get(p) { const r = await this.pool.query("SELECT data FROM docs WHERE path = $1", [p]); return r.rows[0] ? r.rows[0].data : undefined; }
  async set(p, data) {
    await this.pool.query(`INSERT INTO docs (path, parent, data) VALUES ($1, $2, $3)
      ON CONFLICT (path) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [p, parentOf(p), JSON.stringify(data)]);
    this.emit("change", p, data);
  }
  async update(p, data) {
    const r = await this.pool.query("UPDATE docs SET data = data || $2::jsonb, updated_at = now() WHERE path = $1 RETURNING data", [p, JSON.stringify(data)]);
    if (!r.rows[0]) throw Object.assign(new Error("no such document"), { code: "invalid_argument" });
    this.emit("change", p, r.rows[0].data);
  }
  async delete(p) { await this.pool.query("DELETE FROM docs WHERE path = $1", [p]); this.emit("change", p, null); }
  async close() { await this.pool.end(); }
}

// ---- Signing in: one passcode for the staff, remembered in a signed cookie ----
const sha = s => crypto.createHash("sha256").update(String(s)).digest();
const b64 = buf => buf.toString("base64url");
function sessionToken(secret, passcode, expires) {
  // The passcode's fingerprint is part of what's signed, so changing STAFF_PASSCODE signs every tablet out.
  return expires + "." + b64(crypto.createHmac("sha256", secret).update(`gb-staff|${expires}|${b64(sha(passcode))}`).digest());
}
function validSession(token, secret, passcode) {
  const m = /^(\d+)\.([A-Za-z0-9_-]+)$/.exec(token || "");
  if (!m || Number(m[1]) < Date.now()) return false;
  const want = Buffer.from(sessionToken(secret, passcode, m[1])), got = Buffer.from(token);
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}
const sameText = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const cookies = req => Object.fromEntries(String(req.headers.cookie || "").split(/;\s*/).filter(Boolean)
  .map(c => { const i = c.indexOf("="); return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))]; }));
const clientIp = req => String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "";
const isHttps = req => req.headers["x-forwarded-proto"] === "https" || !!req.socket.encrypted;

// The sign-in page, in the Guest Book's colors.
const loginPage = (msg = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in · Guest Book</title>
<style>
  :root { --ink: #1a2a3a; --muted: #53667a; --blue: #3a72aa; --red: #b42318; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; font: 16px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif;
         color: var(--ink); background: linear-gradient(#2b6598, #4a89c2 30%, #e2f0f5 30%, #efe6d6); }
  form { width: 100%; max-width: 360px; background: #fff; border-radius: 16px; padding: 26px 24px; box-shadow: 0 10px 30px rgba(22, 60, 96, .2); }
  h1 { margin: 0 0 4px; font-size: 24px; } p { margin: 0 0 18px; color: var(--muted); }
  label { display: block; font-size: 13px; font-weight: 600; color: #24527e; margin-bottom: 6px; }
  input { width: 100%; font: inherit; padding: 12px; border: 1px solid #d5e2ee; border-radius: 10px; }
  input:focus { outline: 2px solid var(--blue); border-color: var(--blue); }
  button { width: 100%; margin-top: 16px; padding: 13px; border: 0; border-radius: 999px; background: var(--blue); color: #fff; font: inherit; font-weight: 700; cursor: pointer; }
  .err { margin: 12px 0 0; color: var(--red); font-weight: 600; }
</style></head><body>
<form method="post" action="/login">
  <h1>Guest Book</h1><p>Pool &amp; beach operations · staff only</p>
  <label for="pc">Staff passcode</label>
  <input id="pc" name="passcode" type="password" autocomplete="current-password" autofocus required>
  <button type="submit">Sign in</button>
  ${msg ? `<p class="err" role="alert">${msg}</p>` : ""}
</form></body></html>`;

// ---- The server ----
function createApp({ store, passcode, secret, pages = {} }) {
  if (!passcode) throw new Error("STAFF_PASSCODE is not set");
  const page = pages.app || fs.readFileSync(path.join(__dirname, "app.html"), "utf8");
  const app = page.replace("</head>", `<script src="/gb-db.js"></script></head>`);
  const client = fs.readFileSync(path.join(__dirname, "gb-db.js"), "utf8");
  const demoPath = path.join(ROOT, "demo", "index.html");
  const demo = pages.demo !== undefined ? pages.demo : fs.existsSync(demoPath) ? fs.readFileSync(demoPath, "utf8") : null;
  const failures = new Map();                    // ip -> { n, until }: 10 wrong passcodes in 15 minutes, then a wait
  const streams = new Set();

  store.on("change", (p, data) => {
    const msg = `data: ${JSON.stringify({ path: p, data })}\n\n`;
    for (const res of streams) res.write(msg);
  });
  const beat = setInterval(() => { for (const res of streams) res.write(": still here\n\n"); }, 25000);
  beat.unref();

  const send = (res, status, body, type = "text/plain; charset=utf-8", extra = {}) => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin", "x-frame-options": "DENY", ...extra });
    res.end(body);
  };
  const json = (res, status, body) => send(res, status, JSON.stringify(body), "application/json; charset=utf-8");
  const readBody = req => new Promise((resolve, reject) => {
    const parts = []; let size = 0;
    req.on("data", c => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error("too big"), { status: 413 })); req.destroy(); } else parts.push(c); });
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });

  async function handle(req, res) {
    const url = new URL(req.url, "http://x"), route = url.pathname;
    if (route === "/healthz") return send(res, 200, "ok");

    if (route === "/login" && req.method === "GET") return send(res, 200, loginPage(), "text/html; charset=utf-8");
    if (route === "/login" && req.method === "POST") {
      const ip = clientIp(req), f = failures.get(ip);
      if (f && f.n >= 10 && f.until > Date.now())
        return send(res, 429, loginPage("Too many wrong passcodes. Try again in 15 minutes."), "text/html; charset=utf-8");
      const given = new URLSearchParams(await readBody(req)).get("passcode") || "";
      if (!sameText(given, passcode)) {
        const n = f && f.until > Date.now() ? f.n + 1 : 1;
        failures.set(ip, { n, until: Date.now() + 15 * 60 * 1000 });
        return send(res, 401, loginPage("That passcode isn't right."), "text/html; charset=utf-8");
      }
      failures.delete(ip);
      const expires = Date.now() + SESSION_DAYS * 86400000;
      const cookie = `gb_staff=${sessionToken(secret, passcode, expires)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${isHttps(req) ? "; Secure" : ""}`;
      return send(res, 303, "", "text/plain", { location: "/", "set-cookie": cookie });
    }
    if (route === "/logout") return send(res, 303, "", "text/plain", { location: "/login", "set-cookie": "gb_staff=; Path=/; Max-Age=0" });

    // Everything else needs the passcode.
    if (!validSession(cookies(req).gb_staff, secret, passcode)) {
      if (route.startsWith("/api/")) return json(res, 401, { code: "unauthenticated", message: "Sign in again" });
      return send(res, 303, "", "text/plain", { location: "/login" });
    }
    if (route === "/" || route === "/index.html") return send(res, 200, app, "text/html; charset=utf-8");
    if (route === "/gb-db.js") return send(res, 200, client, "text/javascript; charset=utf-8");
    if ((route === "/demo/" || route === "/demo/index.html") && demo) return send(res, 200, demo, "text/html; charset=utf-8");
    if (route === "/demo") return send(res, 301, "", "text/plain", { location: "/demo/" });

    if (route === "/api/col" && req.method === "GET") {
      const p = url.searchParams.get("path");
      if (!isCol(p)) return json(res, 400, { code: "invalid_argument", message: "bad collection path" });
      return json(res, 200, await store.list(p));
    }
    if (route === "/api/doc" && req.method === "GET") {
      const p = url.searchParams.get("path");
      if (!isDoc(p)) return json(res, 400, { code: "invalid_argument", message: "bad document path" });
      const data = await store.get(p);
      return json(res, 200, data === undefined ? { exists: false } : { exists: true, data });
    }
    if (route === "/api/write" && req.method === "POST") {
      // Only the page itself writes: a JSON body from this same site.
      const origin = req.headers.origin;
      if (!/^application\/json\b/.test(req.headers["content-type"] || "") || (origin && new URL(origin).host !== req.headers.host))
        return json(res, 403, { code: "permission_denied", message: "not from the Guest Book" });
      let w;
      try { w = JSON.parse(await readBody(req)); } catch (e) {
        return json(res, e.status || 400, { code: "invalid_argument", message: e.status === 413 ? "too big" : "not JSON" });
      }
      if (!w || !isDoc(w.path) || !["set", "update", "delete"].includes(w.op)
        || (w.op !== "delete" && (!w.data || typeof w.data !== "object" || Array.isArray(w.data))))
        return json(res, 400, { code: "invalid_argument", message: "bad write" });
      try {
        if (w.op === "delete") await store.delete(w.path); else await store[w.op](w.path, w.data);
      } catch (e) {
        return json(res, e.code === "invalid_argument" ? 400 : 500, { code: e.code === "invalid_argument" ? e.code : "unavailable", message: e.message });
      }
      return send(res, 204, "");
    }
    if (route === "/api/events" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
      res.write("retry: 3000\n\n");
      streams.add(res);
      req.on("close", () => streams.delete(res));
      return;
    }
    return send(res, 404, "Not found");
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(e => {
      console.error(req.method, req.url, e);
      if (!res.headersSent) json(res, e.status || 500, { code: "unavailable", message: "The server had a problem" });
      else res.end();
    });
  });
  // Live-update connections stay open, so closing the server ends them first.
  const close = server.close.bind(server);
  server.close = cb => { clearInterval(beat); for (const res of streams) res.end(); streams.clear(); close(cb); server.closeAllConnections(); return server; };
  return server;
}

async function main() {
  const { DATABASE_URL, STAFF_PASSCODE, SESSION_SECRET, PORT = "3000" } = process.env;
  if (!STAFF_PASSCODE) { console.error("Set STAFF_PASSCODE (the staff passcode) before starting."); process.exit(1); }
  let store;
  if (DATABASE_URL) store = new PgStore(DATABASE_URL);
  else if (process.env.GB_MEMORY_DB === "1") { store = new MemoryStore(); console.warn("GB_MEMORY_DB=1: nothing is saved when the server stops."); }
  else { console.error("Set DATABASE_URL (Neon's connection string) before starting."); process.exit(1); }
  await store.init();
  const secret = SESSION_SECRET || crypto.randomBytes(32).toString("hex");
  if (!SESSION_SECRET) console.warn("No SESSION_SECRET: tablets will need the passcode again after a restart.");
  const server = createApp({ store, passcode: STAFF_PASSCODE, secret });
  server.listen(Number(PORT), () => console.log(`Guest Book server on port ${PORT}`));
  const stop = () => server.close(() => store.close().then(() => process.exit(0)));
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { createApp, MemoryStore, PgStore, sessionToken, validSession };
