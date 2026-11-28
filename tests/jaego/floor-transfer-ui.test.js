"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.join(__dirname, "../../public/jaego/index.html"), "utf8");

for (const id of ["moveOvl", "moveTitle", "moveNow", "moveFrom", "moveTo", "moveUnitRow", "moveUnitEa", "moveUnitBox", "moveQty", "moveHintTx", "moveMemo", "moveSave", "moveCancel"]) {
  test(`층 이동 요소: #${id}`, () => assert.ok(html.includes(`id="${id}"`)));
}
test("[이동] 단추가 본 품목 줄과 대체 품목 줄에 있다", () => {
  assert.ok(html.includes("openMove('${p.id}')"));
  assert.ok(html.includes("openMove('${x.id}')"));
  assert.equal((html.match(/openMove\('\$\{/g) || []).length, 2);
  const i = html.indexOf("openMove('${p.id}')");
  const s = html.slice(i - 100, i + 200);
  assert.ok(s.includes("arrow-left-right") && s.includes('title="층 이동"'));
  const j = html.indexOf("openMove('${x.id}')");
  assert.ok(html.slice(j - 100, j + 200).includes("arrow-left-right"));
});
test("서버 경로를 부른다", () => assert.ok(html.includes("/movement/transfer")));
test("저장은 잠그고 끝나면 새로고침한다", () => {
  const i = html.indexOf('$("moveSave").onclick');
  assert.ok(i > 0);
  const s = html.slice(i, i + 2200);
  assert.ok(s.includes("disabled=true") && s.includes("disabled=false"));
  assert.ok(s.includes("refresh("));
  assert.ok(s.includes("q*moveBs") && html.includes("moveBs=boxSizeOf("));   // 박스 → 개수 환산
  assert.ok(s.includes("e.message") || s.includes("err.message"));
});
test("같은 층·수량·재고 초과를 막는 문구", () => {
  assert.ok(html.includes("출발 층과 도착 층이 같습니다"));
  assert.ok(html.includes("수량을 확인하세요"));
  assert.ok(html.includes("출발 층 재고"));
});
test("함수 노출", () => {
  for (const f of ["window.openMove", "window.setMoveUnit", "window.moveHint"]) assert.ok(html.includes(f), f);
});
test("입출고 팝업은 그대로", () => {
  assert.ok(html.includes('id="mvOvl"') && html.includes('id="mvSave"'));
  assert.ok(html.includes("window.openMv=function(pid,type)"));
});
test("도착 층 선택지는 출발 층을 뺀 층만 (열 때·출발 변경 때)", () => {
  const i = html.indexOf("window.moveFromChanged=function");
  assert.ok(i > 0);
  const s = html.slice(i, i + 600);
  assert.ok(s.includes("FLOORS.filter(k=>k!==from)"));
  assert.ok(/\$\("moveTo"\)\.innerHTML=rest\.map/.test(s));
  assert.ok(s.includes("rest.includes(keep)?keep:(rest[0]||"));   // 유효하면 유지, 아니면 첫 번째
  const j = html.indexOf("window.openMove=function");
  const o = html.slice(j, i);
  assert.ok(!/\$\("moveTo"\)\.innerHTML=opts/.test(o));          // 전체 층을 도착에 넣지 않는다
  assert.ok(o.includes("moveFromChanged()"));
});
test("이동 기록 되돌리기 확인 문구에 짝 취소 안내, 일반 문구는 그대로", () => {
  const i = html.indexOf("window.cancelMv=async function");
  const s = html.slice(i, i + 700);
  assert.ok(s.includes("/^층 이동 \\(/.test(m.memo||\"\")"));
  assert.ok(s.includes("층 이동 — 출발·도착 두 기록이 함께 취소됩니다"));
  assert.ok(s.includes("(반대 방향의 취소 기록이 추가됩니다)${"));
});
