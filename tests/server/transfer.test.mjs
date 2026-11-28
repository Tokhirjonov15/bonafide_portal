import test from "node:test";
import assert from "node:assert/strict";
import { normTransfer, newTransferTag, transferMemo, parseTransferMemo, transferPairs, NOT_TRANSFER_SQL } from "../../src/transfer.js";

const FLOORS = ["3층", "4층", "5층"];

test("normTransfer: 정상 입력은 정규화해서 돌려준다", () => {
  assert.deepEqual(
    normTransfer({ pid: "p1", from: "3층", to: "4층", qty: "10", memo: " 메모 " }, FLOORS),
    { pid: "p1", from: "3층", to: "4층", qty: 10, memo: "메모" }
  );
});

test("normTransfer: 메모는 최대 200자", () => {
  const r = normTransfer({ pid: "p1", from: "3층", to: "4층", qty: 1, memo: "가".repeat(300) }, FLOORS);
  assert.equal(r.memo.length, 200);
});

test("normTransfer: 잘못된 입력은 서로 다른 error 메시지", () => {
  const ok = { pid: "p1", from: "3층", to: "4층", qty: "5" };
  const cases = [
    { ...ok, pid: "" },
    { ...ok, from: "9층" },
    { ...ok, to: "9층" },
    { ...ok, to: "3층" },
    { ...ok, qty: "0" },
  ];
  const msgs = cases.map((b) => normTransfer(b, FLOORS).error);
  for (const m of msgs) assert.ok(m);
  assert.equal(msgs[3], "출발 층과 도착 층이 같습니다.");
  assert.notEqual(msgs[0], msgs[1]);
  assert.notEqual(msgs[0], msgs[3]);
  assert.notEqual(msgs[0], msgs[4]);
  assert.notEqual(msgs[3], msgs[4]);
  for (const q of ["-1", "1.5", "abc", "100001", null]) {
    assert.ok(normTransfer({ ...ok, qty: q }, FLOORS).error, `qty ${q}`);
  }
});

test("newTransferTag: 소문자·숫자 8자, rand 고정 시 결정적", () => {
  assert.match(newTransferTag(), /^[a-z0-9]{8}$/);
  const fixed = () => 0.5;
  assert.equal(newTransferTag(fixed), newTransferTag(fixed));
  assert.match(newTransferTag(fixed), /^[a-z0-9]{8}$/);
  assert.notEqual(newTransferTag(), newTransferTag());
});

test("transferMemo / parseTransferMemo 왕복", () => {
  const tag = "ab12cd34";
  assert.equal(transferMemo("3층", "4층", tag, ""), "층 이동 (3층→4층) · ab12cd34");
  assert.equal(transferMemo("3층", "4층", tag, "급함"), "층 이동 (3층→4층) · ab12cd34 · 급함");
  assert.deepEqual(parseTransferMemo(transferMemo("3층", "4층", tag, "")), { from: "3층", to: "4층", tag });
  assert.deepEqual(parseTransferMemo(transferMemo("3층", "4층", tag, "a · b → c) d")), { from: "3층", to: "4층", tag });
  for (const m of ["스캔 입고", "취소:abc", "", null]) assert.equal(parseTransferMemo(m), null);
});

test("transferPairs: 같은 순서·기한·수량으로 도착/출발 짝", () => {
  const { ins, outs } = transferPairs([{ expiry: "2027-01-01", qty: 3 }, { expiry: "", qty: 7 }], "3층", "4층");
  assert.ok(outs.every((o) => o.floor === "3층"));
  assert.ok(ins.every((i) => i.floor === "4층"));
  assert.deepEqual(ins.map(({ expiry, qty }) => ({ expiry, qty })), outs.map(({ expiry, qty }) => ({ expiry, qty })));
  assert.equal(ins.reduce((s, x) => s + x.qty, 0), 10);
});

test("NOT_TRANSFER_SQL: 이동 기록과 그 취소 기록을 뺀다", () => {
  assert.equal(typeof NOT_TRANSFER_SQL, "string");
  for (const s of ["층 이동 (", "취소:", "substr(m.memo,4)"]) assert.ok(NOT_TRANSFER_SQL.includes(s), s);
});
