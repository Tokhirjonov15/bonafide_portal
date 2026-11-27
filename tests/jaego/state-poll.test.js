"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "../../public/jaego/index.html"), "utf8");
const pa = html.indexOf("async function poll(");
const pollFn = pa >= 0 ? html.slice(pa, html.indexOf("\n}", pa) + 2) : "";
const ia = html.indexOf("refresh();\nsetInterval") >= 0 ? html.indexOf("refresh();\nsetInterval") : html.indexOf("refresh();\r\nsetInterval");
const tail = ia >= 0 ? html.slice(ia, ia + 700) : "";

test("poll(): /state/ping 으로 확인", () => { assert.ok(pollFn.length > 50); assert.ok(pollFn.includes('"/state/ping"')); });
test("poll(): 값이 달라졌거나 2분이 지났을 때만 전체 읽기", () => {
  assert.ok(pollFn.includes("STATE_V") && pollFn.includes("STATE_AT"));
  assert.ok(pollFn.includes("120000"));
  assert.match(pollFn, /refresh\(true\)/);
});
test("poll(): ping 이 없는 서버(404)면 예전처럼 전체 읽기로 폴백, 그 밖의 오류는 조용히 넘김", () => {
  assert.ok(pollFn.includes("POLL_FALLBACK"));
  assert.ok(pollFn.includes("404"));
  assert.match(pollFn, /catch/);
});
test("refresh 가 전체 읽기 성공 시 STATE_V·STATE_AT 를 저장", () => {
  const ra = html.indexOf("async function refresh(silent)");
  const body = html.slice(ra, html.indexOf("finally{ busy=false; }", ra));
  assert.ok(body.includes("STATE_V=") && body.includes("STATE_AT=Date.now()"));
});
test("API.call 오류에 status 를 달아 준다", () => { assert.match(html, /e\.status\s*=\s*res\.status|\.status\s*=\s*res\.status/); });
test("15초 타이머는 poll() 을 부르고 refresh(true) 를 직접 부르지 않는다, 숨은 탭·팝업 조건은 유지", () => {
  assert.ok(tail.includes("poll()"));
  assert.ok(!/refresh\(true\)/.test(tail));
  assert.ok(tail.includes("document.hidden") && tail.includes("prodOvl") && tail.includes("mvOvl") && tail.includes("outOvl"));
  assert.ok(tail.includes("15000"));
});
