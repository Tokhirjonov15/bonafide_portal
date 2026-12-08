/* 간호 체크 직접 게시 (src/nurse-pub.js) — D1 은 node:sqlite 로 흉내. 실행: node tests/server/nurse-pub.test.mjs */
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const mem = new Map();
globalThis.caches = { default: { match: async (k) => { const v = mem.get(k.url); return v ? new Response(v) : undefined; }, put: async (k, r) => { mem.set(k.url, await r.arrayBuffer()); } } };
const { nurseServe, nurseApi } = await import("../../src/nurse-pub.js");

const sq = new DatabaseSync(":memory:");
const conv = (v) => (v instanceof Uint8Array ? v : v);
function stmt(q, args = []) {
  return {
    bind: (...a) => stmt(q, a.map(conv)),
    run: async () => { const r = sq.prepare(q).run(...args); return { meta: { last_row_id: Number(r.lastInsertRowid) } }; },
    first: async () => sq.prepare(q).get(...args) || null,
    all: async () => ({ results: sq.prepare(q).all(...args) }),
  };
}
const DB = { prepare: (q) => stmt(q), batch: async (list) => { for (const s of list) await s.run(); } };
const STATIC = "<html><script>const MANUAL = {};</script>" + "x".repeat(10000) + "</html>";
const ASSETS = { fetch: async (req) => { const p = new URL(req.url).pathname; return p.endsWith("index.html") || p.endsWith("/nurse/") ? new Response(STATIC) : new Response("static:" + p); } };
const env = { DB, ASSETS };
const sha = (u) => createHash("sha256").update(u).digest("hex");
const api = (path, init) => nurseApi(new Request("https://x/api/dongseon/nurse/" + path, init), env, new URL("https://x/api/dongseon/nurse/" + path), "snu01@bonafide.app");
const get = (p) => nurseServe(new Request("https://x/dongseon/nurse/" + p), env);
const post = (path, o) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(o) }).then((r) => r.json().then((j) => ({ status: r.status, j })));

// 1) 판이 없으면 배포본
assert.equal(await (await get("assets/a.jpg")).text(), "static:/dongseon/nurse/assets/a.jpg");

// 2) 올리기
const html = new TextEncoder().encode("<html><script>const MANUAL = {v:2};</script>" + "y".repeat(9000) + "</html>");
const big = new Uint8Array(2500000).map((_, i) => i % 251);   // 1MB 조각 3개
const files = { "index.html": html, "assets/big.jpg": big };
const shas = Object.values(files).map(sha);
let r = await post("have", { shas });
assert.deepEqual(r.j.missing.sort(), [...shas].sort());
assert.equal((await api("blob/" + sha(big), { method: "PUT", body: html })).status, 400, "sha 가 안 맞으면 거절");
for (const u of Object.values(files)) assert.equal((await api("blob/" + sha(u), { method: "PUT", body: u })).status, 200);
assert.deepEqual((await post("have", { shas })).j.missing, []);
const manifest = Object.fromEntries(Object.entries(files).map(([p, u]) => [p, { sha: sha(u), size: u.length }]));
assert.equal((await post("publish", { manifest: { ...manifest, "../x": manifest["index.html"] } })).status, 400, "../ 경로 거절");
r = await post("publish", { manifest, note: "테스트" });
assert.equal(r.status, 200, JSON.stringify(r.j));
assert.equal(r.j.id, 1);

// 3) 새 판에서 읽기 (+ 없는 경로는 배포본)
let res = await get("");
assert.match(await res.text(), /v:2/);
assert.equal(res.headers.get("cache-control"), "no-cache");
const bigBack = new Uint8Array(await (await get("assets/big.jpg")).arrayBuffer());
assert.equal(sha(bigBack), sha(big), "조각난 파일이 그대로 돌아온다");
assert.equal(await (await get("assets/old.jpg")).text(), "static:/dongseon/nurse/assets/old.jpg");
res = await nurseServe(new Request("https://x/dongseon/nurse/assets/big.jpg", { headers: { "if-none-match": '"' + sha(big) + '"' } }), env);
assert.equal(res.status, 304);

// 4) 크게 줄면 멈춤, force 면 통과
const tiny = new TextEncoder().encode("<script>const MANUAL={}</script>");
await api("blob/" + sha(tiny), { method: "PUT", body: tiny });
r = await post("publish", { manifest: { "index.html": { sha: sha(tiny), size: tiny.length } } });
assert.equal(r.status, 409); assert.equal(r.j.shrink, true);
r = await post("publish", { manifest: { "index.html": { sha: sha(tiny), size: tiny.length } }, force: true });
assert.equal(r.j.id, 2);
// MANUAL 없는 파일은 거절
const junk = new TextEncoder().encode("<html>hello</html>".repeat(2000));
await api("blob/" + sha(junk), { method: "PUT", body: junk });
assert.equal((await post("publish", { manifest: { "index.html": { sha: sha(junk), size: junk.length } }, force: true })).status, 400);

// 5) 기록 · 되돌리기
r = await api("versions").then((x) => x.json());
assert.equal(r.cur, 2); assert.equal(r.list.length, 2); assert.equal(r.list[1].note, "테스트");
assert.equal((await post("current", { id: 1 })).j.cur, 1);
assert.match(await (await get("index.html")).text(), /v:2/);
assert.equal((await post("current", { id: 0 })).j.cur, 0);
assert.equal(await (await get("index.html")).text(), STATIC, "기본 = 배포본");
assert.equal((await post("current", { id: 99 })).status, 404);
console.log("nurse-pub: all ok");
