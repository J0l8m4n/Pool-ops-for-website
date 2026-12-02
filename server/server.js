// The pool's own Guest Book server, for Render (render.yaml) with the database on Neon (Postgres).
//
//   node server/server.js
//
// Settings (environment variables, set in Render):
//   DATABASE_URL     Neon's connection string (postgresql://…). Required.
//   STAFF_PASSCODE   the first passcode: it signs a tablet in as the Main Pool until the admin gives Main Pool its own.
//   ADMIN_PASSCODE   opens the admin page (/admin). Without it, the admin page stays closed.
//   SESSION_SECRET   signs the "signed in" cookies. Render makes one (render.yaml); without it, a restart signs
//                    everyone out.
//   PORT             set by Render.
//
// Departments: each pool and each side of the beach is one account with its own tablet and passcode (DEPARTMENTS). A
// tablet signs in as its department, and the page it gets knows which one (window.GB_DEPT): its own check-ins, Pool
// Number and layout, and who is checked in at the other departments. A tablet can only write its own department's
// check-ins. The admin page sets each department's passcode, signs a department's tablets out, sets chair and day bed
// totals, and sets the lists password: once there is one, uploading, replacing or deleting today's lists asks for it.
//
// It serves the Guest Book page (server/app.html) with server/gb-db.js in front of it, which gives the page a shared
// database: every tablet reads and writes the same documents here, and sees each change as it happens. Everything
// except the sign-in pages needs signing in first. The demo (demo/index.html) is served at /demo/ and still keeps its
// fictional guests on each device only.
//
// The documents live in one Postgres table: docs(path, parent, data, updated_at). A document's path is its collection
// and id, like "families/f-smith" or "checkins/2026-11-30/entries/h-1205-smith". Passcodes and the lists password are
// kept apart, hashed, in a second table, secrets(key, data), which the tablets' database API never reads or sends.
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
const SESSION_DAYS = 30, ADMIN_HOURS = 12, LISTS_MINUTES = 5;

// ---- Departments: one account and one tablet each. The Guest Book page has the same list (DEPARTMENTS there). ----
const DEPARTMENTS = [
  { id: "res-north", name: "Residential Pool (North)", kind: "pool" },
  { id: "res-south", name: "Residential Pool (South)", kind: "pool" },
  { id: "main", name: "Main Pool", kind: "pool" },
  { id: "tranquility", name: "Tranquility Pool", kind: "pool" },
  { id: "beach-guest", name: "Beach Guest Side", kind: "beach" },
  { id: "beach-res", name: "Beach Residential Side", kind: "beach" }
];
const DEPT = Object.fromEntries(DEPARTMENTS.map(d => [d.id, d]));
// Whose a document is: a department's own check-ins ("checkins/<day>/entries" is the Main Pool's, as before departments;
// "checkins/<day>/<department>" every other department's) and its "here today" list ("days/<day>", "days/<day>-<department>").
// Settings are the admin's; today's lists need the lists password; everything else (saved guests, lightning…) is shared.
function owner(p) {
  const s = p.split("/");
  if (s[0] === "settings") return "admin";
  if (s[0] === "roster") return "lists";
  if (s[0] === "checkins" && s.length === 4) return s[2] === "entries" ? "main" : DEPT[s[2]] ? s[2] : "nobody";
  if (s[0] === "days" && s.length === 2) { const d = s[1].slice(11); return !d ? "main" : DEPT[d] ? d : "nobody"; }
  return "shared";
}

// ---- Storage: Postgres in use, or in memory for the tests ----
class MemoryStore extends EventEmitter {
  constructor() { super(); this.docs = new Map(); this.secrets = new Map(); }
  async init() {}
  async list(col) { return [...this.docs].filter(([p]) => parentOf(p) === col).sort(([a], [b]) => a.localeCompare(b)).map(([p, data]) => ({ id: p.split("/").pop(), data })); }
  async get(p) { return this.docs.get(p); }
  async set(p, data) { this.docs.set(p, data); this.emit("change", p, data); }
  async update(p, data) {
    if (!this.docs.has(p)) throw Object.assign(new Error("no such document"), { code: "invalid_argument" });
    const next = { ...this.docs.get(p), ...data }; this.docs.set(p, next); this.emit("change", p, next);
  }
  async delete(p) { this.docs.delete(p); this.emit("change", p, null); }
  async getSecrets() { return Object.fromEntries([...this.secrets].map(([k, v]) => [k, JSON.parse(JSON.stringify(v))])); }
  async setSecret(key, data) { if (data == null) this.secrets.delete(key); else this.secrets.set(key, JSON.parse(JSON.stringify(data))); }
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
    await this.pool.query(`CREATE TABLE IF NOT EXISTS secrets (
      key text PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())`);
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
  async getSecrets() { const r = await this.pool.query("SELECT key, data FROM secrets"); return Object.fromEntries(r.rows.map(x => [x.key, x.data])); }
  async setSecret(key, data) {
    if (data == null) await this.pool.query("DELETE FROM secrets WHERE key = $1", [key]);
    else await this.pool.query(`INSERT INTO secrets (key, data) VALUES ($1, $2)
      ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [key, JSON.stringify(data)]);
  }
  async close() { await this.pool.end(); }
}

// ---- Signing in: a passcode per department, remembered in a signed cookie ----
const sha = s => crypto.createHash("sha256").update(String(s)).digest();
const b64 = buf => buf.toString("base64url");
// Passcodes are kept only as scrypt hashes.
function hashSecret(text) { const salt = crypto.randomBytes(16); return { salt: b64(salt), hash: b64(crypto.scryptSync(String(text), salt, 32)) }; }
function checkSecret(text, rec) {
  if (!rec || !rec.salt || !rec.hash) return false;
  const got = crypto.scryptSync(String(text), Buffer.from(rec.salt, "base64url"), 32), want = Buffer.from(rec.hash, "base64url");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
// The first sign-in, before departments: one staff passcode, now the Main Pool's until it gets its own. Its cookies
// stay good, so the Main Pool tablet isn't signed out by the update.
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
const sameToken = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const cookies = req => Object.fromEntries(String(req.headers.cookie || "").split(/;\s*/).filter(Boolean)
  .map(c => { const i = c.indexOf("="); try { return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))]; } catch (e) { return [c.slice(0, i), ""]; } }));
const clientIp = req => String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "";
const isHttps = req => req.headers["x-forwarded-proto"] === "https" || !!req.socket.encrypted;
const escHtml = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// The sign-in pages, in the Guest Book's colors.
const FONTS = `<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@500;600;700&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">`;
const pageStyle = `${FONTS}<style>
  :root { --navy: #10263b; --navy-2: #1a3854; --brass: #a8864f; --brass-soft: #d9c7a3; --ivory: #fffdf9; --ink: #172636; --muted: #5d6874;
          --edge: #c8baa1; --red: #a3291f; --ok: #2f6b4f; --ok-bg: #eef4f0; --pool: #2b7686;
          --head: "Cormorant Garamond", Georgia, serif; --font: Inter, system-ui, -apple-system, "Segoe UI", sans-serif; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; font: 16px/1.4 var(--font);
         color: var(--ink); background: linear-gradient(#10263b, #1a3854 34%, #eef1ec 34%, #eee5d5); }
  form { width: 100%; max-width: 400px; background: var(--ivory); border: 1px solid var(--edge); border-top: 2px solid var(--brass); border-radius: 6px;
         padding: 26px 24px; box-shadow: 0 10px 30px rgba(16, 38, 59, .18); }
  .sub { font-size: 10.5px; font-weight: 600; letter-spacing: .32em; text-transform: uppercase; color: var(--brass); }
  h1 { margin: 4px 0 6px; font: 600 32px/1.1 var(--head); } p { margin: 0 0 18px; color: var(--muted); }
  label { display: block; font-size: 12px; font-weight: 600; letter-spacing: .12em; text-transform: uppercase; color: var(--muted); margin: 14px 0 6px; }
  input, select { width: 100%; font: inherit; padding: 12px; border: 1px solid var(--edge); border-radius: 4px; background: #fff; color: var(--ink); }
  input:focus, select:focus { outline: 2px solid var(--navy); border-color: var(--navy); }
  button { width: 100%; margin-top: 18px; padding: 13px; border: 0; border-radius: 4px; background: var(--navy); color: var(--ivory); font: inherit;
           font-weight: 600; letter-spacing: .08em; text-transform: uppercase; font-size: 14px; cursor: pointer; }
  .err { margin: 14px 0 0; color: var(--red); font-weight: 600; }
  .back { display: inline-block; margin-bottom: 14px; color: var(--navy); font-size: 14px; font-weight: 600; text-decoration: none; }
</style>`;
// Each page registers the loading-screen helper (server/sw.js): from then on, while Render wakes the server, the tablet
// shows the Guest Book's own loading screen instead of Render's.
const SW_REG = `<script>if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(function () {});</script>`;
// A department's passcode, for a tablet without JavaScript (home.html asks for it itself).
const passcodePage = (d, msg = "", setUp = true) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${escHtml(d.name)} · Guest Book</title>${pageStyle}</head><body>
<form method="post" action="/login">
  <a class="back" href="/">← All departments</a>
  <div class="sub">Guest Book</div><h1>${escHtml(d.name)}</h1>
  ${setUp ? `<p>Type ${escHtml(d.name)}'s passcode. This tablet remembers it for 30 days.</p>
  <input type="hidden" name="dept" value="${d.id}">
  <label for="pc">Passcode</label>
  <input id="pc" name="passcode" type="password" autocomplete="current-password" autofocus required>
  <button type="submit">Sign in</button>` : ""}
  ${msg ? `<p class="err" role="alert">${msg}</p>` : ""}
</form>${SW_REG}</body></html>`;
const adminLoginPage = (msg = "", off = false) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Admin · Guest Book</title>${pageStyle}</head><body>
<form method="post" action="/admin/login">
  <h1>Guest Book admin</h1><p>Departments, passcodes and today's lists</p>
  ${off ? `<p class="err" role="alert">The admin page is off. Set ADMIN_PASSCODE in Render to turn it on.</p>`
    : `<label for="apc">Admin passcode</label>
  <input id="apc" name="passcode" type="password" autocomplete="current-password" autofocus required>
  <button type="submit">Sign in</button>`}
  ${msg ? `<p class="err" role="alert">${msg}</p>` : ""}
</form></body></html>`;

// ---- The server ----
function createApp({ store, passcode, adminPasscode = "", secret, pages = {} }) {
  if (!passcode && !adminPasscode) throw new Error("STAFF_PASSCODE is not set");
  const page = pages.app || fs.readFileSync(path.join(__dirname, "app.html"), "utf8");
  const appFor = dept => page.replace("</head>", `<script>window.GB_DEPT = ${JSON.stringify(dept)};</script><script src="/gb-db.js"></script></head>`)
    .replace(/<\/body>(?![\s\S]*<\/body>)/, SW_REG + "</body>");
  const client = fs.readFileSync(path.join(__dirname, "gb-db.js"), "utf8");
  // The homepage (departments, passcode, loading screen), drawn on the tablet so it opens while Render wakes the server.
  const homeHtml = (pages.home || fs.readFileSync(path.join(__dirname, "home.html"), "utf8"))
    .replace("/*DEPARTMENTS*/[]", JSON.stringify(DEPARTMENTS).replace(/</g, "\\u003c"));
  const sw = fs.readFileSync(path.join(__dirname, "sw.js"), "utf8").replace("/*DEPARTMENTS*/[]", JSON.stringify(Object.fromEntries(DEPARTMENTS.map(d => [d.id, d.name]))));
  const adminHtml = pages.admin || fs.readFileSync(path.join(__dirname, "admin.html"), "utf8");
  const demoPath = path.join(ROOT, "demo", "index.html");
  const demo = pages.demo !== undefined ? pages.demo : fs.existsSync(demoPath) ? fs.readFileSync(demoPath, "utf8") : null;
  const failures = new Map();                    // ip -> { n, until }: 10 wrong passcodes in 15 minutes, then a wait
  const streams = new Set();                     // { res, dept }: tablets following live changes
  const seen = new Map();                        // department -> when one of its tablets was last here
  const hmac = s => b64(crypto.createHmac("sha256", secret).update(s).digest());

  // Passcodes and the lists password, hashed: "dept:<id>" { salt, hash }, "lists" { salt, hash, setAt }, "versions" { <id>: n }.
  let secrets = {};
  const ready = store.getSecrets().then(s => { secrets = s || {}; });
  async function putSecret(key, data) { await store.setSecret(key, data); if (data == null) delete secrets[key]; else secrets[key] = data; }
  const version = id => ((secrets.versions || {})[id]) || 0;
  // What signs a department in: its own passcode, or for the Main Pool the first staff passcode until it has its own.
  function deptKey(id) {
    const rec = secrets["dept:" + id];
    if (rec) return { fp: rec.hash, check: p => checkSecret(p, rec), own: true };
    if (id === "main" && passcode) return { fp: b64(sha(passcode)), check: p => sameText(p, passcode), own: false };
    return null;
  }
  const deptToken = (id, fp, v, expires) => `${expires}.${id}.${v}.` + hmac(`gb-dept|${expires}|${id}|${v}|${fp}`);
  function sessionDept(token) {
    const m = /^(\d+)\.([a-z-]+)\.(\d+)\.[A-Za-z0-9_-]+$/.exec(token || "");
    if (m) {
      const [, expires, id, v] = m, key = DEPT[id] && deptKey(id);
      if (!key || Number(expires) < Date.now() || Number(v) !== version(id)) return null;
      return sameToken(token, deptToken(id, key.fp, v, expires)) ? id : null;
    }
    // A Main Pool tablet signed in before departments, while the Main Pool still uses the staff passcode.
    const main = deptKey("main");
    return main && !main.own && !version("main") && passcode && validSession(token, secret, passcode) ? "main" : null;
  }
  const adminToken = expires => `${expires}.` + hmac(`gb-admin|${expires}|${b64(sha(adminPasscode))}`);
  function isAdmin(req) {
    const t = cookies(req).gb_admin || "", m = /^(\d+)\./.exec(t);
    return !!adminPasscode && !!m && Number(m[1]) >= Date.now() && sameToken(t, adminToken(m[1]));
  }
  // The lists password: asked before today's lists are uploaded, replaced or deleted; good for a few minutes after.
  const listsToken = (dept, expires) => `${expires}.` + hmac(`gb-lists|${expires}|${dept}|${secrets.lists.hash}`);
  function listsUnlocked(req, dept) {
    if (!secrets.lists) return true;
    const t = cookies(req).gb_lists || "", m = /^(\d+)\./.exec(t);
    return !!m && Number(m[1]) >= Date.now() && sameToken(t, listsToken(dept, m[1]));
  }

  store.on("change", (p, data) => {
    const msg = `data: ${JSON.stringify({ path: p, data })}\n\n`;
    for (const s of streams) s.res.write(msg);
  });
  const beat = setInterval(() => { for (const s of streams) s.res.write(": still here\n\n"); }, 25000);
  beat.unref();

  const send = (res, status, body, type = "text/plain; charset=utf-8", extra = {}) => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff",
      "referrer-policy": "same-origin", "x-frame-options": "DENY", "x-guest-book": "1", ...extra });
    res.end(body);
  };
  const html = (res, status, body, extra) => send(res, status, body, "text/html; charset=utf-8", extra);
  const json = (res, status, body, extra) => send(res, status, JSON.stringify(body), "application/json; charset=utf-8", extra);
  const readBody = req => new Promise((resolve, reject) => {
    const parts = []; let size = 0;
    req.on("data", c => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error("too big"), { status: 413 })); req.destroy(); } else parts.push(c); });
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });
  // Only the Guest Book's own pages send these: JSON, from this same site.
  const fromPage = req => /^application\/json\b/.test(req.headers["content-type"] || "")
    && (!req.headers.origin || (() => { try { return new URL(req.headers.origin).host === req.headers.host; } catch (e) { return false; } })());
  const readJson = async req => { try { return JSON.parse(await readBody(req)); } catch (e) { throw Object.assign(new Error("not JSON"), { status: e.status || 400 }); } };
  // 10 wrong passcodes (of any kind) in 15 minutes from one place, then a wait.
  const blocked = req => { const f = failures.get(clientIp(req)); return !!f && f.n >= 10 && f.until > Date.now(); };
  const failed = req => { const ip = clientIp(req), f = failures.get(ip), n = f && f.until > Date.now() ? f.n + 1 : 1; failures.set(ip, { n, until: Date.now() + 15 * 60 * 1000 }); };
  const cookie = (req, name, value, maxAge, p = "/", site = "Lax") =>
    `${name}=${value}; Path=${p}; HttpOnly; SameSite=${site}; Max-Age=${maxAge}${isHttps(req) ? "; Secure" : ""}`;

  async function handle(req, res) {
    await ready;
    const url = new URL(req.url, "http://x"), route = url.pathname;
    if (route === "/healthz") return send(res, 200, "ok");

    // ---- Tablets: the departments on the homepage, each signed in once per tablet ----
    const c = cookies(req), last = DEPT[c.gb_dept_hint] ? c.gb_dept_hint : "";
    // A tablet keeps one sign-in per department it has opened (gb_d_<department>, 30 days); a sign-in from before this
    // (gb_staff) still counts for its department.
    const unlocked = id => !!DEPT[id] && (sessionDept(c["gb_d_" + id]) === id || sessionDept(c.gb_staff) === id);
    if (route === "/sw.js") return send(res, 200, sw, "text/javascript; charset=utf-8", { "cache-control": "no-cache" });
    if (route === "/" && req.method === "GET") return html(res, 200, homeHtml);
    // This tablet's departments for the homepage: signed in here, passcode needed, or no passcode yet.
    if (route === "/api/tablet" && req.method === "GET")
      return json(res, 200, { last, states: Object.fromEntries(DEPARTMENTS.map(d => [d.id, unlocked(d.id) ? "in" : deptKey(d.id) ? "pass" : "off"])) });
    const dm = /^\/d\/([a-z-]+)\/?$/.exec(route);
    if (dm && req.method === "GET") {
      const d = DEPT[dm[1]];
      if (!d) return send(res, 404, "Not found");
      if (unlocked(d.id)) { seen.set(d.id, Date.now()); return html(res, 200, appFor(d.id)); }
      return send(res, 303, "", "text/plain", { location: "/?d=" + d.id });     // the homepage asks for its passcode
    }
    // The homepage's passcode: { dept, passcode } as JSON; the answer sets this tablet's sign-in for that department.
    if (route === "/api/sign-in" && req.method === "POST") {
      if (!fromPage(req)) return json(res, 403, { code: "permission_denied", message: "not from the Guest Book" });
      const body = await readJson(req).catch(() => ({})) || {}, d = DEPT[body.dept];
      if (!d) return json(res, 400, { code: "invalid_argument", message: "No such department" });
      if (blocked(req)) return json(res, 429, { code: "resource_exhausted", message: "Too many wrong passcodes. Try again in 15 minutes." });
      const key = deptKey(d.id);
      if (!key) return json(res, 403, { code: "not_set_up", message: `${d.name} doesn't have a passcode yet. Ask your admin to set one.` });
      if (!key.check(String(body.passcode || ""))) { failed(req); return json(res, 401, { code: "wrong_passcode", message: "That passcode isn't right." }); }
      failures.delete(clientIp(req));
      const expires = Date.now() + SESSION_DAYS * 86400000;
      return json(res, 200, { ok: true, dept: d.id }, { "set-cookie": [
        cookie(req, "gb_d_" + d.id, deptToken(d.id, key.fp, version(d.id), expires), SESSION_DAYS * 86400),
        cookie(req, "gb_dept_hint", d.id, 365 * 86400)] });
    }
    if (route === "/login" && req.method === "GET") {
      const id = url.searchParams.get("dept");
      return send(res, 303, "", "text/plain", { location: DEPT[id] ? "/d/" + id : "/" });
    }
    if (route === "/login" && req.method === "POST") {
      const form = new URLSearchParams(await readBody(req));
      const d = DEPT[form.get("dept")] || DEPT.main, given = form.get("passcode") || "";
      if (blocked(req)) return html(res, 429, passcodePage(d, "Too many wrong passcodes. Try again in 15 minutes."));
      const key = deptKey(d.id);
      if (!key) return html(res, 401, passcodePage(d, `${escHtml(d.name)} doesn't have a passcode yet. Ask your admin to set one.`, false));
      if (!key.check(given)) { failed(req); return html(res, 401, passcodePage(d, "That passcode isn't right.")); }
      failures.delete(clientIp(req));
      const expires = Date.now() + SESSION_DAYS * 86400000;
      return send(res, 303, "", "text/plain", { location: "/d/" + d.id, "set-cookie": [
        cookie(req, "gb_d_" + d.id, deptToken(d.id, key.fp, version(d.id), expires), SESSION_DAYS * 86400),
        cookie(req, "gb_dept_hint", d.id, 365 * 86400)] });
    }
    // Sign out of one department on this tablet (or of all of them), back to the homepage.
    if (route === "/logout") {
      const id = url.searchParams.get("dept"), out = DEPT[id] ? [id] : DEPARTMENTS.map(d => d.id);
      const clear = out.map(x => `gb_d_${x}=; Path=/; Max-Age=0`);
      if (!DEPT[id] || sessionDept(c.gb_staff) === id) clear.push("gb_staff=; Path=/; Max-Age=0");
      return send(res, 303, "", "text/plain", { location: "/", "set-cookie": clear });
    }
    if (route === "/index.html") return send(res, 303, "", "text/plain", { location: "/" });
    if (route === "/gb-db.js") return send(res, 200, client, "text/javascript; charset=utf-8");      // no secrets in it

    // ---- The admin page ----
    if (route === "/admin" || route.startsWith("/admin/")) return handleAdmin(req, res, url, route);

    // Everything else needs a department's sign-in: the one the page asks for (?dept=), or, for a page opened before
    // departments had their own sign-ins, the tablet's earlier one.
    const asked = url.searchParams.get("dept");
    const dept = asked ? (unlocked(asked) ? asked : null) : sessionDept(c.gb_staff) || (unlocked("main") ? "main" : null)
      || (route.startsWith("/demo") ? DEPARTMENTS.map(d => d.id).find(unlocked) || null : null);
    if (!dept) {
      if (route.startsWith("/api/")) return json(res, 401, { code: "unauthenticated", message: "Sign in again" });
      return send(res, 303, "", "text/plain", { location: DEPT[asked] ? "/d/" + asked : "/" });
    }
    seen.set(dept, Date.now());
    if ((route === "/demo/" || route === "/demo/index.html") && demo) return html(res, 200, demo);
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
      if (!fromPage(req)) return json(res, 403, { code: "permission_denied", message: "not from the Guest Book" });
      let w;
      try { w = await readJson(req); } catch (e) {
        return json(res, e.status || 400, { code: "invalid_argument", message: e.status === 413 ? "too big" : "not JSON" });
      }
      if (!w || !isDoc(w.path) || !["set", "update", "delete"].includes(w.op)
        || (w.op !== "delete" && (!w.data || typeof w.data !== "object" || Array.isArray(w.data))))
        return json(res, 400, { code: "invalid_argument", message: "bad write" });
      const own = owner(w.path);
      if (own === "admin") return json(res, 403, { code: "permission_denied", message: "Only the admin page changes settings" });
      if (own === "lists" && !listsUnlocked(req, dept)) return json(res, 403, { code: "lists_locked", message: "The lists password is needed" });
      if (own !== "shared" && own !== "lists" && own !== dept)
        return json(res, 403, { code: "permission_denied", message: own === "nobody" ? "not a Guest Book document" : "That's another department's" });
      try {
        if (w.op === "delete") await store.delete(w.path); else await store[w.op](w.path, w.data);
      } catch (e) {
        return json(res, e.code === "invalid_argument" ? 400 : 500, { code: e.code === "invalid_argument" ? e.code : "unavailable", message: e.message });
      }
      return send(res, 204, "");
    }
    // Today's lists: is the password needed, and has this tablet just given it?
    if (route === "/api/lists-status" && req.method === "GET") return json(res, 200, { required: !!secrets.lists, unlocked: listsUnlocked(req, dept) });
    if (route === "/api/lists-unlock" && req.method === "POST") {
      if (!fromPage(req)) return json(res, 403, { code: "permission_denied", message: "not from the Guest Book" });
      if (blocked(req)) return json(res, 429, { code: "resource_exhausted", message: "Too many wrong passwords. Try again in 15 minutes." });
      const body = await readJson(req).catch(() => ({}));
      if (!secrets.lists) return send(res, 204, "");
      if (!checkSecret(String((body && body.password) || ""), secrets.lists)) { failed(req); return json(res, 401, { code: "wrong_password", message: "That password isn't right." }); }
      failures.delete(clientIp(req));
      const expires = Date.now() + LISTS_MINUTES * 60000;
      return send(res, 204, "", "text/plain", { "set-cookie": cookie(req, "gb_lists", listsToken(dept, expires), LISTS_MINUTES * 60, "/api/", "Strict") });
    }
    if (route === "/api/events" && req.method === "GET") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
      res.write("retry: 3000\n\n");
      const s = { res, dept };
      streams.add(s);
      req.on("close", () => streams.delete(s));
      return;
    }
    return send(res, 404, "Not found");
  }

  // ---- Admin: departments, passcodes, totals, the lists password, today's lists ----
  async function handleAdmin(req, res, url, route) {
    if (route === "/admin/login" && req.method === "POST") {
      if (!adminPasscode) return html(res, 403, adminLoginPage("", true));
      if (blocked(req)) return html(res, 429, adminLoginPage("Too many wrong passcodes. Try again in 15 minutes."));
      const given = new URLSearchParams(await readBody(req)).get("passcode") || "";
      if (!sameText(given, adminPasscode)) { failed(req); return html(res, 401, adminLoginPage("That passcode isn't right.")); }
      failures.delete(clientIp(req));
      const expires = Date.now() + ADMIN_HOURS * 3600000;
      return send(res, 303, "", "text/plain", { location: "/admin", "set-cookie": cookie(req, "gb_admin", adminToken(expires), ADMIN_HOURS * 3600, "/admin", "Strict") });
    }
    if (route === "/admin/logout") return send(res, 303, "", "text/plain", { location: "/admin", "set-cookie": "gb_admin=; Path=/admin; Max-Age=0" });
    if (!isAdmin(req)) {
      if (route.startsWith("/admin/api/")) return json(res, 401, { code: "unauthenticated", message: "Sign in again" });
      return html(res, adminPasscode ? 200 : 403, adminLoginPage("", !adminPasscode));
    }
    if (route === "/admin" && req.method === "GET") return html(res, 200, adminHtml);
    if (route === "/admin/api/state" && req.method === "GET") return json(res, 200, await adminState());
    if (route === "/admin/api/action" && req.method === "POST") {
      if (!fromPage(req)) return json(res, 403, { code: "permission_denied", message: "not from the admin page" });
      let a;
      try { a = await readJson(req); } catch (e) { return json(res, 400, { code: "invalid_argument", message: "not JSON" }); }
      const err = await adminAction(a || {});
      if (err) return json(res, 400, { code: "invalid_argument", message: err });
      return json(res, 200, await adminState());
    }
    return send(res, 404, "Not found");
  }
  const today = () => { const d = new Date(); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
  async function adminState() {
    const totals = (await store.get("settings/departments")) || {};
    const day = today(), lists = {};
    for (const kind of ["hotel", "res"]) {
      const r = await store.get(`roster/${day}-${kind}`);
      lists[kind] = r ? { uploadedAt: r.uploadedAt || null, files: r.files || [], count: Array.isArray(r.guests) ? r.guests.length : 0 } : null;
    }
    return {
      day,
      departments: DEPARTMENTS.map(d => {
        const key = deptKey(d.id), t = totals[d.id] || {};
        return { id: d.id, name: d.name, signIn: !key ? "none" : key.own ? "own" : "staff",
          connected: [...streams].filter(s => s.dept === d.id).length, lastSeen: seen.has(d.id) ? new Date(seen.get(d.id)).toISOString() : null,
          chairs: d.id === "main" ? 52 : t.chairs ?? null, daybeds: d.id === "main" ? 15 : t.daybeds ?? null, fromChart: d.id === "main" };
      }),
      lists: { required: !!secrets.lists, setAt: secrets.lists ? secrets.lists.setAt || null : null },
      roster: lists
    };
  }
  const goodSecret = s => typeof s === "string" && s.trim().length >= 4 && s.length <= 200;
  const count = v => v === null || v === "" ? null : Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 999 ? Number(v) : NaN;
  async function adminAction(a) {
    const d = DEPT[a.id];
    if (a.op === "dept-passcode") {
      if (!d) return "No such department";
      if (!goodSecret(a.passcode)) return "Use at least 4 characters";
      await putSecret("dept:" + d.id, hashSecret(a.passcode.trim()));      // a new passcode signs its tablets out
      return "";
    }
    if (a.op === "dept-signout") {
      if (!d) return "No such department";
      await putSecret("versions", { ...(secrets.versions || {}), [d.id]: version(d.id) + 1 });
      for (const s of [...streams]) if (s.dept === d.id) { s.res.end(); streams.delete(s); }
      return "";
    }
    if (a.op === "dept-totals") {
      if (!d || d.id === "main") return d ? "The Main Pool's totals come from its seating chart" : "No such department";
      const chairs = count(a.chairs), daybeds = count(a.daybeds);
      if (Number.isNaN(chairs) || Number.isNaN(daybeds)) return "Chairs and day beds are whole numbers (or blank if not known yet)";
      const totals = (await store.get("settings/departments")) || {};
      totals[d.id] = { chairs, daybeds };
      await store.set("settings/departments", totals);                       // every tablet sees it at once
      return "";
    }
    if (a.op === "lists-password") {
      if (!goodSecret(a.password)) return "Use at least 4 characters";
      await putSecret("lists", { ...hashSecret(a.password.trim()), setAt: new Date().toISOString() });
      return "";
    }
    if (a.op === "lists-off") { await putSecret("lists", null); return ""; }
    if (a.op === "roster-delete") {
      if (!["hotel", "res"].includes(a.kind)) return "No such list";
      await store.delete(`roster/${today()}-${a.kind}`);
      return "";
    }
    return "Unknown action";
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
  server.close = cb => { clearInterval(beat); for (const s of streams) s.res.end(); streams.clear(); close(cb); server.closeAllConnections(); return server; };
  return server;
}

async function main() {
  const { DATABASE_URL, STAFF_PASSCODE, ADMIN_PASSCODE, SESSION_SECRET, PORT = "3000" } = process.env;
  if (!STAFF_PASSCODE && !ADMIN_PASSCODE) { console.error("Set STAFF_PASSCODE (the first staff passcode) or ADMIN_PASSCODE before starting."); process.exit(1); }
  let store;
  if (DATABASE_URL) store = new PgStore(DATABASE_URL);
  else if (process.env.GB_MEMORY_DB === "1") { store = new MemoryStore(); console.warn("GB_MEMORY_DB=1: nothing is saved when the server stops."); }
  else { console.error("Set DATABASE_URL (Neon's connection string) before starting."); process.exit(1); }
  await store.init();
  const secret = SESSION_SECRET || crypto.randomBytes(32).toString("hex");
  if (!SESSION_SECRET) console.warn("No SESSION_SECRET: tablets will need the passcode again after a restart.");
  if (!ADMIN_PASSCODE) console.warn("No ADMIN_PASSCODE: the admin page (/admin) is off.");
  const server = createApp({ store, passcode: STAFF_PASSCODE, adminPasscode: ADMIN_PASSCODE, secret });
  server.listen(Number(PORT), () => console.log(`Guest Book server on port ${PORT}`));
  const stop = () => server.close(() => store.close().then(() => process.exit(0)));
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
module.exports = { createApp, MemoryStore, PgStore, sessionToken, validSession, DEPARTMENTS, owner };
