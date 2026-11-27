import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const src = fs.readFileSync(new URL("../../src/index.js", import.meta.url), "utf8");
const a = src.indexOf('if (path === "/state" && method === "GET")');
const state = a >= 0 ? src.slice(a, a + 1600) : "";
const p = src.indexOf('path === "/state/ping"');
const ping = p >= 0 ? src.slice(p, p + 700) : "";

test("/state 는 기록을 한 번만 읽는다 — 예전 3개 함수를 부르지 않고 foldState 를 쓴다", () => {
  assert.ok(state.length > 100);
  for (const f of ["listProducts(", "listLots(", "attachFloors("]) assert.ok(!state.includes(f), f);
  assert.ok(state.includes("loadStateData("));
  const lb = src.indexOf("async function loadStateData");
  const body = src.slice(lb, src.indexOf("async function stateVersion"));
  assert.ok(lb >= 0 && body.includes("foldState(") && (body.match(/FROM movements/g) || []).length === 1, "기록은 한 번만 읽는다");
  assert.ok(state.includes("adjustLots("));
});
test("/state 응답에 v 가 있고, 기록을 읽기 전에 구한다", () => {
  assert.match(state, /\bv\b/);
  assert.ok(state.includes("stateVersion("));
  assert.ok(state.indexOf("stateVersion(") < state.indexOf("loadStateData("), "v 먼저");
});
test("/state/ping — MAX(ts), MAX(rowid) 1행", () => {
  assert.ok(p >= 0);
  assert.ok(src.includes("MAX(ts)") && src.includes("MAX(rowid)"));
  assert.ok(!/GROUP BY|COUNT\(/.test(ping));
});
