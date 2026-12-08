/* ============================================================
   간호 체크 직접 게시 (2026-12-08)
   · 간호팀이 Claude 아티팩트에서 고친 안내문을 [사이트용 파일 저장] → 동선관리 [새 버전 올리기] 로 바로 사이트에 낸다.
     배포(wrangler)도, 우리 확인도 없이. 대신 모든 판을 남기고 [이 판으로] 한 번에 되돌린다.
   · 저장: D1. 파일은 내용(sha256)으로 한 번만 저장(nurse_blob, 1MB 조각) → 같은 사진은 다시 안 올라간다.
     판(nurse_ver) = { 경로 → sha } 목록. 지금 판 = nurse_meta 'cur' (0 또는 없음 = 배포된 public/dongseon/nurse/).
   · 보기: /dongseon/nurse/* 요청을 지금 판에서 찾고, 없는 경로는 배포본(ASSETS)으로.
   ============================================================ */

const PART = 1000000;                 // D1 한 칸 최대 2MB — 1MB 씩 나눠 저장
const MAX_FILE = 25 * 1024 * 1024;    // 파일 하나 최대
const MAX_FILES = 600;
const CUR_TTL = 15000;                // 지금 판 번호 캐시(isolate 안) — 다른 isolate 는 최대 15초 뒤 바뀜

const DDL = [
  `CREATE TABLE IF NOT EXISTS nurse_blob (sha TEXT NOT NULL, part INTEGER NOT NULL, data BLOB, PRIMARY KEY (sha, part))`,
  `CREATE TABLE IF NOT EXISTS nurse_blob_meta (sha TEXT PRIMARY KEY, size INTEGER, parts INTEGER, at TEXT)`,
  `CREATE TABLE IF NOT EXISTS nurse_ver (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, who TEXT, note TEXT, files INTEGER, bytes INTEGER, manifest TEXT)`,
  `CREATE TABLE IF NOT EXISTS nurse_meta (k TEXT PRIMARY KEY, v TEXT)`
];
let ready = false;
async function ensure(env) {
  if (ready) return;
  for (const q of DDL) await env.DB.prepare(q).run();
  ready = true;
}

const j = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const isSha = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
/* 경로: assets/… 또는 index.html 같은 상대 경로만. ../ · 절대 경로 · 이상한 글자 거절 */
const okPath = (p) => typeof p === "string" && p.length <= 300 && /^[\w\-./가-힣()% ]+$/.test(p) && !p.startsWith("/") && !p.split("/").some((s) => s === ".." || s === "." || s === "");
const TYPES = { html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", json: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf",
  mp4: "video/mp4", webm: "video/webm", woff2: "font/woff2" };
const typeOf = (p) => TYPES[(p.split(".").pop() || "").toLowerCase()] || "";

let curCache = { at: 0, id: 0, manifest: null };
async function current(env) {
  if (Date.now() - curCache.at < CUR_TTL) return curCache;
  await ensure(env);
  const r = await env.DB.prepare(`SELECT v FROM nurse_meta WHERE k='cur'`).first();
  const id = r ? Number(r.v) || 0 : 0;
  let manifest = null;
  if (id) {
    const v = await env.DB.prepare(`SELECT manifest FROM nurse_ver WHERE id=?`).bind(id).first();
    if (v) try { manifest = JSON.parse(v.manifest); } catch (_) {}
  }
  curCache = { at: Date.now(), id: manifest ? id : 0, manifest };
  return curCache;
}

async function readBlob(env, sha) {
  const cache = caches.default, key = new Request("https://nurse-blob.internal/" + sha);
  const hit = await cache.match(key);
  if (hit) return hit.arrayBuffer();
  const rs = await env.DB.prepare(`SELECT data FROM nurse_blob WHERE sha=? ORDER BY part`).bind(sha).all();
  const parts = (rs.results || []).map((r) => new Uint8Array(r.data));
  if (!parts.length) return null;
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  await cache.put(key, new Response(out, { headers: { "cache-control": "public, max-age=31536000, immutable" } }));
  return out.buffer;
}

/* GET /dongseon/nurse/… — 지금 판에 있으면 거기서, 없으면 배포본 */
export async function nurseServe(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") return env.ASSETS.fetch(request);
  let cur;
  try { cur = await current(env); } catch (_) { return env.ASSETS.fetch(request); }
  if (!cur.manifest) return env.ASSETS.fetch(request);
  const url = new URL(request.url);
  let rel = decodeURIComponent(url.pathname.slice("/dongseon/nurse/".length));
  if (rel === "" || rel.endsWith("/")) rel += "index.html";
  const ent = cur.manifest[rel];
  if (!ent) return env.ASSETS.fetch(request);
  const etag = '"' + ent.sha + '"';
  const html = rel.endsWith(".html");
  const headers = { "content-type": ent.type || typeOf(rel) || "application/octet-stream", etag,
    "cache-control": html ? "no-cache" : "public, max-age=600" };
  if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  const body = await readBlob(env, ent.sha);
  if (!body) return env.ASSETS.fetch(request);
  return new Response(request.method === "HEAD" ? null : body, { headers });
}

/* /api/dongseon/nurse/* — 로그인한 직원(이메일은 index.js 에서 확인) */
export async function nurseApi(request, env, url, email) {
  await ensure(env);
  const sub = url.pathname.slice("/api/dongseon/nurse/".length);

  if (sub === "versions" && request.method === "GET") {
    const cur = await current(env);
    const rs = await env.DB.prepare(`SELECT id, at, who, note, files, bytes FROM nurse_ver ORDER BY id DESC LIMIT 40`).all();
    return j({ cur: cur.id, list: rs.results || [] });
  }

  if (sub === "have" && request.method === "POST") {   // 이미 있는 파일은 안 올린다
    const b = await request.json().catch(() => ({}));
    const shas = Array.isArray(b.shas) ? b.shas.filter(isSha).slice(0, MAX_FILES) : [];
    const have = new Set();
    for (let i = 0; i < shas.length; i += 80) {
      const chunk = shas.slice(i, i + 80);
      const rs = await env.DB.prepare(`SELECT sha FROM nurse_blob_meta WHERE sha IN (${chunk.map(() => "?").join(",")})`).bind(...chunk).all();
      for (const r of rs.results || []) have.add(r.sha);
    }
    return j({ missing: shas.filter((s) => !have.has(s)) });
  }

  if (sub.startsWith("blob/") && request.method === "PUT") {
    const sha = sub.slice(5);
    if (!isSha(sha)) return j({ error: "잘못된 파일 번호" }, 400);
    const buf = await request.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > MAX_FILE) return j({ error: "파일이 비었거나 너무 큽니다(25MB 까지)." }, 413);
    if (hex(await crypto.subtle.digest("SHA-256", buf)) !== sha) return j({ error: "파일이 중간에 깨졌습니다. 다시 올려 주세요." }, 400);
    const u8 = new Uint8Array(buf), stmts = [];
    const parts = Math.ceil(u8.length / PART);
    stmts.push(env.DB.prepare(`DELETE FROM nurse_blob WHERE sha=?`).bind(sha));
    for (let i = 0; i < parts; i++) stmts.push(env.DB.prepare(`INSERT INTO nurse_blob (sha, part, data) VALUES (?, ?, ?)`).bind(sha, i, u8.slice(i * PART, (i + 1) * PART)));
    stmts.push(env.DB.prepare(`INSERT OR REPLACE INTO nurse_blob_meta (sha, size, parts, at) VALUES (?, ?, ?, ?)`).bind(sha, u8.length, parts, new Date().toISOString()));
    await env.DB.batch(stmts);
    return j({ ok: true });
  }

  if (sub === "publish" && request.method === "POST") {
    const b = await request.json().catch(() => ({}));
    const m = b && typeof b.manifest === "object" && b.manifest ? b.manifest : null;
    if (!m) return j({ error: "파일 목록이 없습니다." }, 400);
    const paths = Object.keys(m);
    if (!paths.length || paths.length > MAX_FILES) return j({ error: "파일 수가 이상합니다." }, 400);
    const clean = {};
    let bytes = 0;
    for (const p of paths) {
      const e = m[p];
      if (!okPath(p) || !e || !isSha(e.sha)) return j({ error: "이상한 파일 이름: " + String(p).slice(0, 80) }, 400);
      clean[p] = { sha: e.sha, type: typeOf(p), size: Number(e.size) || 0 };
      bytes += clean[p].size;
    }
    if (!clean["index.html"]) return j({ error: "index.html 이 없습니다. 아티팩트의 [사이트용 파일 저장]으로 만든 파일인지 확인하세요." }, 400);
    /* 모든 파일이 올라와 있어야 한다 */
    const shas = [...new Set(paths.map((p) => clean[p].sha))];
    let found = 0;
    for (let i = 0; i < shas.length; i += 80) {
      const chunk = shas.slice(i, i + 80);
      const r = await env.DB.prepare(`SELECT COUNT(*) AS c FROM nurse_blob_meta WHERE sha IN (${chunk.map(() => "?").join(",")})`).bind(...chunk).first();
      found += (r && r.c) || 0;
    }
    if (found !== shas.length) return j({ error: "올라가지 않은 파일이 있습니다. 다시 시도하세요." }, 400);
    /* 안전 확인: 안내문 본문(MANUAL)이 있고, 지금 판보다 크게 줄지 않았는지 */
    const htmlBuf = await readBlob(env, clean["index.html"].sha);
    const html = new TextDecoder().decode(htmlBuf);
    if (!/const\s+MANUAL\s*=/.test(html)) return j({ error: "간호 체크 안내문이 아닌 것 같습니다(MANUAL 없음)." }, 400);
    const cur = await current(env);
    let prevSize = 0;
    if (cur.manifest && cur.manifest["index.html"]) prevSize = cur.manifest["index.html"].size || 0;
    else { const r = await env.ASSETS.fetch(new Request(new URL("/dongseon/nurse/index.html", url))); if (r.ok) prevSize = (await r.arrayBuffer()).byteLength; }
    if (prevSize && htmlBuf.byteLength < prevSize * 0.5 && !b.force) return j({ error: `안내문이 지금보다 절반 이하로 줄었습니다(${Math.round(prevSize / 1024)}KB → ${Math.round(htmlBuf.byteLength / 1024)}KB). 내용이 빠진 것 같아 멈췄습니다.`, shrink: true }, 409);
    const at = new Date().toISOString();
    const note = String(b.note || "").slice(0, 200);
    const r = await env.DB.prepare(`INSERT INTO nurse_ver (at, who, note, files, bytes, manifest) VALUES (?, ?, ?, ?, ?, ?)`)
      .bind(at, email, note, paths.length, bytes, JSON.stringify(clean)).run();
    const id = r.meta && r.meta.last_row_id;
    await env.DB.prepare(`INSERT OR REPLACE INTO nurse_meta (k, v) VALUES ('cur', ?)`).bind(String(id)).run();
    curCache = { at: 0, id: 0, manifest: null };
    return j({ ok: true, id });
  }

  if (sub === "current" && request.method === "POST") {   // 되돌리기 — 0 = 배포본
    const b = await request.json().catch(() => ({}));
    const id = Number(b.id) || 0;
    if (id) { const v = await env.DB.prepare(`SELECT id FROM nurse_ver WHERE id=?`).bind(id).first(); if (!v) return j({ error: "그 판이 없습니다." }, 404); }
    await env.DB.prepare(`INSERT OR REPLACE INTO nurse_meta (k, v) VALUES ('cur', ?)`).bind(String(id)).run();
    await env.DB.prepare(`INSERT INTO nurse_meta (k, v) VALUES ('log:' || ?, ?)`).bind(new Date().toISOString() + ':' + Math.random().toString(36).slice(2, 8), email + " → " + id).run();
    curCache = { at: 0, id: 0, manifest: null };
    return j({ ok: true, cur: id });
  }

  return j({ error: "없는 주소" }, 404);
}
