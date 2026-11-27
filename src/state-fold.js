/* /state 용 접기 함수 (2026-11-27) — 순수 함수
   기록 전체를 세 번 훑던 것(품목 재고 합·층별 재고·유통기한 묶음)을, 한 번 읽은 묶음 결과로 같은 값을 만든다.
   groups = [{pid, floor, expiry, qty}]  — SELECT pid, COALESCE(floor,''), COALESCE(expiry,''), SUM(입고−출고) … GROUP BY pid, floor, expiry
   products 는 제자리에서 stock·floors 를 채워 돌려준다.
   floors: 기록의 층, 비어 있으면 floorOfLoc(품목 위치). 합이 0 인 층은 뺀다 (예전 attachFloors 와 같음)
   lots  : 유통기한이 있는 묶음의 (품목, 유통기한) 합이 0 초과인 것, 유통기한 오름차순 (예전 listLots 와 같음) */
export function foldState(products, groups, floorOfLoc) {
  const byId = {};
  for (const p of products) { p.stock = 0; p.floors = {}; byId[p.id] = p; }
  const lotSum = new Map();
  for (const g of groups || []) {
    const p = byId[g.pid];
    if (!p) continue;
    const qty = Number(g.qty) || 0;
    p.stock += qty;
    const key = g.floor || floorOfLoc(p.loc);
    p.floors[key] = (p.floors[key] || 0) + qty;
    if (g.expiry != null && g.expiry !== "") {
      const k = g.pid + "\u0001" + g.expiry;
      lotSum.set(k, (lotSum.get(k) || 0) + qty);
    }
  }
  for (const p of products) for (const k of Object.keys(p.floors)) if (!p.floors[k]) delete p.floors[k];
  const lots = [];
  for (const [k, qty] of lotSum) {
    if (qty > 0) { const i = k.indexOf("\u0001"); lots.push({ pid: k.slice(0, i), expiry: k.slice(i + 1), qty }); }
  }
  lots.sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : a.pid < b.pid ? -1 : a.pid > b.pid ? 1 : 0));
  return { products, lots };
}
