/* 층 간 이동 — 순수 함수 (2026-11-28)
   한 이동 = 출발 층 출고(out) + 도착 층 입고(in) 기록 짝. 같은 태그를 메모에 넣어 짝임을 알아본다. */
import { MAX_COUNT, normCountQty } from "./stocktake.js";

const MEMO_MAX = 200;
const PREFIX = "층 이동 (";

export function normTransfer(body, floors) {
  const b = body || {};
  const list = Array.isArray(floors) ? floors : [];
  const pid = b.pid == null ? "" : String(b.pid).trim();
  if (!pid) return { error: "품목이 없습니다." };
  const from = b.from == null ? "" : String(b.from);
  const to = b.to == null ? "" : String(b.to);
  if (!list.includes(from)) return { error: "출발 층이 올바르지 않습니다." };
  if (!list.includes(to)) return { error: "도착 층이 올바르지 않습니다." };
  if (from === to) return { error: "출발 층과 도착 층이 같습니다." };
  const qty = normCountQty(b.qty);
  if (qty == null || qty < 1) return { error: `수량은 1~${MAX_COUNT} 사이 정수여야 합니다.` };
  const memo = (b.memo == null ? "" : String(b.memo)).trim().slice(0, MEMO_MAX);
  return { pid, from, to, qty, memo };
}

export function newTransferTag(rand = Math.random) {
  let s = "";
  while (s.length < 8) s += Math.floor(rand() * 36).toString(36);
  return s;
}

export function transferMemo(from, to, tag, userMemo) {
  const m = userMemo ? String(userMemo).trim() : "";
  return `${PREFIX}${from}→${to}) · ${tag}` + (m ? ` · ${m}` : "");
}

/* 층 이름에는 ')'·'→' 가 없으므로 앞쪽만 읽으면 뒤의 사용자 메모와 섞이지 않는다 */
export function parseTransferMemo(memo) {
  const m = /^층 이동 \(([^→)]+)→([^)]+)\) · ([a-z0-9]{8})(?: · |$)/.exec(memo == null ? "" : String(memo));
  return m ? { from: m[1], to: m[2], tag: m[3] } : null;
}

/* planOut 결과를 도착 층 입고(ins)와 출발 층 출고(outs)로 — 같은 순서·기한·수량 */
export function transferPairs(plan, from, to) {
  const rows = Array.isArray(plan) ? plan : [];
  return {
    ins: rows.map((p) => ({ floor: to, expiry: p.expiry, qty: p.qty })),
    outs: rows.map((p) => ({ floor: from, expiry: p.expiry, qty: p.qty })),
  };
}

/* /stats 쿼리(별칭 m)에 AND 로 붙인다 — 이동 기록과 그 취소 기록은 입출고 통계에서 뺀다 */
export const NOT_TRANSFER_SQL = `(COALESCE(m.memo,'') NOT LIKE '층 이동 (%' AND NOT (COALESCE(m.memo,'') LIKE '취소:%' AND COALESCE((SELECT o.memo FROM movements o WHERE o.id = substr(m.memo,4)),'') LIKE '층 이동 (%'))`;
