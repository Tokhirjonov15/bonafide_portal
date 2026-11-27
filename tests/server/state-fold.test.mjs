import test from "node:test";
import assert from "node:assert/strict";
import { foldState } from "../../src/state-fold.js";

const FLOORS = ["3층", "4층", "10층"];
const floorOfLoc = (loc) => { const l = String(loc || ""); if (!l) return ""; return FLOORS.find((f) => l.includes(f)) || l; };

/* 참조 구현 — 기존 listProducts / attachFloors / listLots 의 집계를 원시 기록에서 그대로 옮긴 것 */
function reference(products, movs) {
  const sign = (m) => (m.type === "in" ? m.qty : -m.qty);
  const ps = products.map((p) => ({ ...p, stock: 0, floors: {} }));
  const byId = Object.fromEntries(ps.map((p) => [p.id, p]));
  for (const m of movs) if (byId[m.pid]) byId[m.pid].stock += sign(m);
  const fl = new Map();
  for (const m of movs) { const k = m.pid + "\u0001" + (m.floor || ""); fl.set(k, (fl.get(k) || 0) + sign(m)); }
  for (const [k, qty] of fl) {
    const [pid, floor] = k.split("\u0001"); const p = byId[pid]; if (!p) continue;
    const key = floor || floorOfLoc(p.loc);
    p.floors[key] = (p.floors[key] || 0) + qty;
  }
  for (const p of ps) for (const k of Object.keys(p.floors)) if (!p.floors[k]) delete p.floors[k];
  const lt = new Map();
  for (const m of movs) { if (m.expiry == null || m.expiry === "") continue; const k = m.pid + "\u0001" + m.expiry; lt.set(k, (lt.get(k) || 0) + sign(m)); }
  const lots = [];
  for (const [k, qty] of lt) { const [pid, expiry] = k.split("\u0001"); if (qty > 0) lots.push({ pid, expiry, qty }); }
  lots.sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : a.pid < b.pid ? -1 : a.pid > b.pid ? 1 : 0));
  return { products: ps, lots };
}
/* 서버가 하는 GROUP BY pid, COALESCE(floor,''), COALESCE(expiry,'') */
function groupRows(movs) {
  const g = new Map();
  for (const m of movs) {
    const k = [m.pid, m.floor || "", m.expiry || ""].join("\u0001");
    const e = g.get(k) || { pid: m.pid, floor: m.floor || "", expiry: m.expiry || "", qty: 0 };
    e.qty += m.type === "in" ? m.qty : -m.qty; g.set(k, e);
  }
  return [...g.values()];
}
const sortLots = (l) => [...l].sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : a.pid < b.pid ? -1 : a.pid > b.pid ? 1 : 0));
function same(products, movs, label) {
  const want = reference(products, movs);
  const got = foldState(products.map((p) => ({ ...p })), groupRows(movs), floorOfLoc);
  assert.deepEqual(got.products, want.products, label + " (품목)");
  assert.deepEqual(sortLots(got.lots), want.lots, label + " (유통기한 묶음)");
  for (let i = 1; i < got.lots.length; i++) assert.ok(got.lots[i - 1].expiry <= got.lots[i].expiry, label + " (유통기한 오름차순)");
}
const mv = (pid, type, qty, floor, expiry) => ({ pid, type, qty, floor, expiry });

test("층 있는 기록 + 층 없는 예전 기록(위치 '3층 A')", () => {
  same([{ id: "a", loc: "3층 A" }], [mv("a", "in", 10, "4층", ""), mv("a", "in", 5, "", ""), mv("a", "out", 2, "3층", "")], "기본");
});
test("위치에 층 글자가 없으면 위치 글자가 층 칸이 된다(기존 동작)", () => {
  same([{ id: "a", loc: "약품장 A-2" }], [mv("a", "in", 7, "", "")], "층 글자 없는 위치");
});
test("위치도 비고 층도 비면 '' 칸", () => {
  same([{ id: "a", loc: "" }], [mv("a", "in", 4, "", "")], "미지정");
});
test("합이 0인 층은 floors 에서 빠진다", () => {
  same([{ id: "a", loc: "3층" }], [mv("a", "in", 5, "4층", ""), mv("a", "out", 5, "4층", ""), mv("a", "in", 1, "3층", "")], "0 층");
});
test("마이너스 재고는 그대로 마이너스", () => {
  same([{ id: "a", loc: "10층" }], [mv("a", "out", 3, "4층", "")], "마이너스");
});
test("같은 유통기한이 두 층에 나뉘면 합쳐진다, 합 ≤ 0 이면 제외", () => {
  same([{ id: "a", loc: "3층" }, { id: "b", loc: "4층" }], [
    mv("a", "in", 3, "3층", "2027-01-01"), mv("a", "in", 2, "4층", "2027-01-01"), mv("a", "in", 4, "3층", "2027-06-01"),
    mv("b", "in", 2, "4층", "2027-02-01"), mv("b", "out", 2, "4층", "2027-02-01"), mv("b", "out", 1, "4층", "2027-03-01")], "유통기한");
});
test("기록 없는 품목은 stock 0, floors {}", () => {
  const r = foldState([{ id: "z", loc: "3층" }], [], floorOfLoc);
  assert.equal(r.products[0].stock, 0); assert.deepEqual(r.products[0].floors, {}); assert.deepEqual(r.lots, []);
});
test("품목에 없는 pid 의 기록은 무시", () => {
  same([{ id: "a", loc: "3층" }], [mv("a", "in", 2, "3층", ""), mv("ghost", "in", 9, "3층", "2027-01-01")].filter((m) => m.pid === "a").concat([mv("ghost", "in", 9, "3층", "")]), "없는 품목");
  const got = foldState([{ id: "a", loc: "3층" }], groupRows([mv("a", "in", 2, "3층", ""), mv("ghost", "in", 9, "3층", "2027-01-01")]), floorOfLoc);
  assert.equal(got.products[0].stock, 2);
});
test("expiry 가 null 인 기록은 유통기한 묶음에서 제외", () => {
  const got = foldState([{ id: "a", loc: "3층" }], [{ pid: "a", floor: "3층", expiry: null, qty: 4 }], floorOfLoc);
  assert.deepEqual(got.lots, []); assert.equal(got.products[0].stock, 4);
});
