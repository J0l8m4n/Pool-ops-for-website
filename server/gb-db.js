// The Guest Book's database on the pool's own server (server/server.js). The page is written for the claude.ai
// database: documents and collections with get, set, update, delete and live onSnapshot updates. This script gives it
// the same thing, kept by the server in Postgres, so every tablet shares one copy:
//   GET  /api/col?path=families        a collection's documents
//   GET  /api/doc?path=weather/now     one document
//   POST /api/write {op, path, data}   set / update / delete one document
//   GET  /api/events                   every change, as it happens (server-sent events)
// A change shows on this tablet at once and is undone if the server refuses it. When the connection drops and comes
// back, everything the page is following is fetched again. Loaded before the page's own script (see server.js).
(() => {
  "use strict";
  const PATH = /^[A-Za-z0-9_\-.~:@+]+(\/[A-Za-z0-9_\-.~:@+]+)*$/;
  const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const parentOf = p => p.split("/").slice(0, -1).join("/");
  const idOf = p => p.split("/").pop();
  const meta = Object.freeze({ fromCache: false, hasPendingWrites: false });
  const soon = fn => Promise.resolve().then(fn);
  // Every request says which department's Guest Book this is (the server signs each in separately on a tablet).
  const DEPT = typeof window.GB_DEPT === "string" ? window.GB_DEPT : "";
  const withDept = u => DEPT ? u + (u.includes("?") ? "&" : "?") + "dept=" + encodeURIComponent(DEPT) : u;
  const signIn = () => { location.href = DEPT ? "/d/" + encodeURIComponent(DEPT) : "/"; };

  const docs = new Map();                 // path -> body, for every document this tablet has seen
  const loaded = new Set();               // "c:<collection>" and "d:<document>" fetched from the server
  const docSubs = new Map(), colSubs = new Map();

  function check(path, wantDoc) {
    const n = String(path).split("/").length;
    if (!PATH.test(path) || (n % 2 === 0) !== wantDoc) throw new TypeError(`bad ${wantDoc ? "document" : "collection"} path: ${path}`);
  }
  async function api(url, opts = {}) {
    let r;
    try { r = await fetch(withDept(url), { credentials: "same-origin", cache: "no-store", ...opts }); }
    catch (e) { throw { code: "unavailable", message: "Can't reach the pool's server" }; }
    if (r.status === 401) { signIn(); throw { code: "unauthenticated", message: "Signed out" }; }
    if (!r.ok) {
      let e = {};
      try { e = await r.json(); } catch (x) {}
      throw { code: e.code || "unavailable", message: e.message || "The server answered " + r.status };
    }
    return r.status === 204 ? null : r.json();
  }

  const docSnap = path => {
    const body = docs.get(path);
    return Object.freeze({ id: idOf(path), exists: body !== undefined, data: () => clone(body), metadata: meta });
  };
  const colSnap = path => {
    const list = [...docs.keys()].filter(p => parentOf(p) === path).sort().map(docSnap);
    return Object.freeze({ docs: list, size: list.length, empty: !list.length, docChanges: () => [], metadata: meta });
  };
  function emit(path) {
    if (loaded.has("d:" + path)) (docSubs.get(path) || new Set()).forEach(s => soon(() => s.next(docSnap(path))));
    const parent = parentOf(path);
    if (loaded.has("c:" + parent)) (colSubs.get(parent) || new Set()).forEach(s => soon(() => s.next(colSnap(parent))));
  }

  async function loadCol(path) {
    const list = await api("/api/col?path=" + encodeURIComponent(path));
    for (const p of [...docs.keys()]) if (parentOf(p) === path) docs.delete(p);
    for (const { id, data } of list) docs.set(path + "/" + id, data);
    loaded.add("c:" + path);
  }
  async function loadDoc(path) {
    const r = await api("/api/doc?path=" + encodeURIComponent(path));
    if (r.exists) docs.set(path, r.data); else docs.delete(path);
    loaded.add("d:" + path);
  }

  // A subscription gets the current state once it has loaded, then every change. If loading fails it is told, and it
  // keeps trying every few seconds until the server answers.
  function subscribe(kind, path, next, err) {
    const map = kind === "c" ? colSubs : docSubs, snap = kind === "c" ? colSnap : docSnap, load = kind === "c" ? loadCol : loadDoc;
    if (!map.has(path)) map.set(path, new Set());
    const sub = { live: true, next: s => { if (sub.live) next(s); }, err: e => { if (sub.live && err) err(e); } };
    map.get(path).add(sub);
    const first = () => load(path).then(() => sub.next(snap(path)), e => { sub.err(e); setTimeout(() => { if (sub.live) first(); }, 5000); });
    if (loaded.has(kind + ":" + path)) soon(() => sub.next(snap(path))); else first();
    listen();
    return () => { sub.live = false; map.get(path).delete(sub); };
  }

  // Live changes from every tablet. EventSource reconnects by itself; after a reconnect, everything is fetched again in
  // case changes were missed while the connection was down.
  let events = null, opened = false;
  function listen() {
    if (events) return;
    events = new EventSource(withDept("/api/events"));
    events.onmessage = m => {
      let ev;
      try { ev = JSON.parse(m.data); } catch (e) { return; }
      if (!ev || typeof ev.path !== "string") return;
      if (ev.data == null) docs.delete(ev.path); else docs.set(ev.path, ev.data);
      emit(ev.path);
    };
    events.onopen = () => { if (opened) resync(); opened = true; };
    // A closed stream can mean this tablet was signed out (a new passcode, or Sign out tablets on the admin page): asking
    // the server once finds out, and api() takes the tablet to the sign-in page.
    events.onerror = () => { if (events.readyState === EventSource.CLOSED) { events = null; api("/api/lists-status").catch(() => {}); setTimeout(listen, 5000); } };
  }
  async function resync() {
    for (const key of [...loaded]) {
      const kind = key[0], path = key.slice(2);
      try { await (kind === "c" ? loadCol(path) : loadDoc(path)); } catch (e) { continue; }
      const subs = (kind === "c" ? colSubs : docSubs).get(path) || new Set();
      subs.forEach(s => soon(() => s.next(kind === "c" ? colSnap(path) : docSnap(path))));
    }
  }

  // Writes show on this tablet at once, then go to the server; if it refuses, the change is undone and the page told.
  function write(op, path, data) {
    const before = clone(docs.get(path));
    if (op === "update" && before === undefined) return Promise.reject({ code: "invalid_argument", message: "no such document" });
    const after = op === "delete" ? undefined : op === "update" ? { ...before, ...clone(data) } : clone(data);
    if (after === undefined) docs.delete(path); else docs.set(path, after);
    emit(path);
    return api("/api/write", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op, path, data }) })
      .then(() => undefined, e => {
        if (before === undefined) docs.delete(path); else docs.set(path, before);
        emit(path);
        throw e;
      });
  }

  const randomId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  const docRef = path => {
    check(path, true);
    return {
      id: idOf(path), path,
      get: () => loadDoc(path).then(() => docSnap(path)),
      set: data => write("set", path, data),
      update: data => write("update", path, data),
      delete: () => write("delete", path),
      onSnapshot: (next, err) => subscribe("d", path, next, err),
      collection: sub => colRef(path + "/" + sub)
    };
  };
  const colRef = path => {
    check(path, false);
    return {
      path,
      doc: id => docRef(path + "/" + (id || randomId())),
      get: () => loadCol(path).then(() => colSnap(path)),
      onSnapshot: (next, err) => subscribe("c", path, next, err),
      where() { return this; }, orderBy() { return this; }, limit() { return this; }
    };
  };
  const db = Object.freeze({ doc: docRef, collection: colRef });
  window.GB_SERVER = true;
  window.claude = Object.freeze({ use: name => Promise.resolve(name === "db" ? db : null) });
})();
