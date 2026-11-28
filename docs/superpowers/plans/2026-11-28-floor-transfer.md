# 층 간 이동 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 재고 현황에서 품목을 골라 출발 층 → 도착 층으로 수량을 옮기고(총 재고·유통기한 묶음 불변), 이동 한 건을 한 번에 취소할 수 있게 한다.

**Architecture:** 이동 = 출발 층 출고 + 도착 층 입고를 한 번의 `DB.batch`로 넣고 메모 `층 이동 (3층→4층) · <묶음표>`로 묶는 **짝 기록**. 입력 검사·메모·짝 만들기는 순수 모듈 `src/transfer.js`, 서버 경로는 `src/index.js`, 화면은 `public/jaego/index.html`.

**Tech Stack:** Cloudflare Worker + D1, 바닐라 JS 단일 파일 화면, `node --test`

**Spec:** `docs/superpowers/specs/2026-11-27-floor-transfer-design.md`

## Global Constraints
- 층별 재고 계산(`/state`, `floorStockOf`, `attachFloors`, 재고 실사, `/product/floor-stock`)은 **바꾸지 않는다**. 이동은 입출고 기록으로만 표현한다(재고 열을 만들지 않는다).
- 층은 `FLOORS = ["3층","4층","10층"]`. 기록의 층이 비면 품목 위치(`loc`)의 층(`floorOfLoc`)으로 본다.
- 수량은 개수 기준 1 이상 정수, 상한 `MAX_COUNT`(100000, `src/stocktake.js`). 박스는 화면이 개수로 환산해서 보낸다.
- 유통기한 계획은 기존 `planOut(lots, qty)`(`src/stocktake.js`, FEFO). 총 재고·유통기한 묶음 합은 이동 전후 같아야 한다.
- 되돌리기는 지우지 않고 반대 기록 `취소:<원본id>`(메모 형식 그대로)를 추가한다. 권한은 기존 규칙(본인 30분 이내, 관리자 항상).
- 이동·그 취소 기록은 `/stats`(월별 입출고·출고 TOP·거래처별 입고금액)에서 뺀다. 그 외 통계·재고 계산은 포함해서 그대로.
- 출발 층 재고가 마이너스가 되면 안 된다(동시에 두 번 이동해도). 짝 기록은 전부 들어가거나 전부 안 들어간다.
- 기존 기능 삭제 없음. 커밋 메시지는 `feat:`/`fix:`/`chore:`/`docs:` 한 줄, **AI 서명 줄 금지**(CLAUDE.md).
- 이동은 총 재고가 변하지 않으므로 발주 알림(`notifyOrderCross`)은 부르지 않는다.

## Review Focus
1. 한 이동이 유통기한 묶음 둘 이상 + 기한 없는 재고에 걸칠 때(예: 기한 A 3개·기한 B 4개·기한 없음 5개에서 10개 이동) → 도착 층에도 같은 기한·같은 수량으로 들어가고 총 재고·기한 묶음 합 불변 (Task 2)
2. 같은 품목을 동시에 두 번 이동(출발 층 10개, 8개씩) → 한쪽만 성공하고 출발 층은 2, 실패한 쪽은 기록 0건 (Task 2)
3. 짝의 한쪽 id로 취소해도 둘 다 취소되고, 이미 취소된 묶음을 다시 취소하면 "이미 취소된 기록입니다." (Task 3)
4. 도착 층 재고가 이미 줄어 취소하면 마이너스가 되는 경우 → "도착 층 재고가 부족해 취소할 수 없습니다", 기록 0건 (Task 3)
5. 사용자 메모에 `·`·`→`·`)`가 들어 있어도 묶음표 파싱이 맞다 (Task 1)

---

### Task 1: 순수 모듈 `src/transfer.js`

**Files:**
- Create: `src/transfer.js`
- Test: `tests/server/transfer.test.mjs`

**Interfaces:**
- Consumes: `MAX_COUNT`, `normCountQty` from `src/stocktake.js`
- Produces (Task 2·3이 import):
  - `normTransfer(body, floors) -> { pid, from, to, qty, memo } | { error: string }` — `floors`는 층 목록(서버가 `FLOORS`를 넘긴다). `memo`는 trim, 최대 200자.
  - `newTransferTag(rand = Math.random) -> string` — 소문자·숫자 8자.
  - `transferMemo(from, to, tag, userMemo) -> string` — `층 이동 (3층→4층) · <tag>` + (사용자 메모가 있으면 ` · <메모>`).
  - `parseTransferMemo(memo) -> { from, to, tag } | null`
  - `transferPairs(plan, from, to) -> { ins: [{floor, expiry, qty}], outs: [{floor, expiry, qty}] }` — `plan`은 `planOut` 결과 `[{expiry, qty}]`. `ins`는 도착 층(`floor = to`), `outs`는 출발 층(`floor = from`), 같은 순서·같은 기한·같은 수량.
  - `NOT_TRANSFER_SQL: string` — `/stats` 쿼리(별칭 `m`)에 `AND`로 붙이는 조건: 메모가 `층 이동 (`으로 시작하거나, `취소:`로 시작하면서 `substr(m.memo,4)` id의 원본 메모가 `층 이동 (`으로 시작하는 기록을 뺀다.

- [ ] **Step 1: Write the failing tests** (`tests/server/transfer.test.mjs`, 기존 `stocktake.test.mjs` 스타일)
  - `normTransfer`: 정상 `{pid:"p1",from:"3층",to:"4층",qty:"10",memo:" 메모 "}` → `{pid:"p1",from:"3층",to:"4층",qty:10,memo:"메모"}`. 에러 각각 `error`가 있고 메시지가 다르다: pid 빈 값, `from`/`to`가 floors에 없음, `from===to`("출발 층과 도착 층이 같습니다."), qty가 `"0"`·`"-1"`·`"1.5"`·`"abc"`·`"100001"`·null.
  - `newTransferTag`: `/^[a-z0-9]{8}$/`, `rand`를 고정 함수로 넘기면 결정적(같은 입력 → 같은 출력), 호출마다 보통 다름.
  - `transferMemo` + `parseTransferMemo` 왕복: 사용자 메모 없음/있음, 사용자 메모가 `"a · b → c) d"`여도 `parseTransferMemo(...)`가 `{from:"3층",to:"4층",tag}`를 돌려준다(Review Focus 5). 일반 메모(`"스캔 입고"`, `"취소:abc"`, `""`)는 `null`.
  - `transferPairs([{expiry:"2027-01-01",qty:3},{expiry:"",qty:7}], "3층", "4층")` → `outs`는 `floor:"3층"`, `ins`는 `floor:"4층"`, 두 배열의 `expiry`·`qty`가 같은 순서로 같고 qty 합 10.
  - `NOT_TRANSFER_SQL`은 문자열이고 `층 이동 (`·`취소:`·`substr(m.memo,4)`를 포함.

- [ ] **Step 2: Run to verify fail** — `node --test tests/server/transfer.test.mjs` → FAIL (모듈 없음)

- [ ] **Step 3: Implement** `src/transfer.js` per the Interfaces block. `parseTransferMemo`는 앞쪽 `^층 이동 \(([^→)]+)→([^)]+)\) · ([a-z0-9]{8})(?: · |$)`처럼 층 이름에 `)`·`→`가 없다는 점(층은 `FLOORS` 값)을 이용해 뒤의 사용자 메모와 섞이지 않게 한다.

- [ ] **Step 4: Run to verify pass** — `node --test tests/server/transfer.test.mjs` → PASS

- [ ] **Step 5: Commit** — `git add src/transfer.js tests/server/transfer.test.mjs && git commit -m "feat: 층 이동 순수 모듈 (입력 검사·메모·짝 만들기)"`

---

### Task 2: `POST /movement/transfer`

**Files:**
- Modify: `src/index.js` — `import` 추가(19행 부근), 새 경로를 `/movement/cancel` 블록(1964행 부근) 바로 앞에 추가

**Interfaces:**
- Consumes: Task 1의 `normTransfer`, `newTransferTag`, `transferMemo`, `transferPairs`; 기존 `FLOORS`, `floorOfLoc`, `floorStockOf(env,pid,floor)`(`{sys, unassigned}`), `planOut`, `attachFloors`, `currentStock`, `uid`, `actor`
- Produces: `POST /api/movement/transfer` body `{pid, from, to, qty, memo}` → 성공 `{ ok: true, stock, floors }`(`floors`는 그 품목의 `{층: 수량}`), 실패 `{ error }` + 상태 코드: 입력 오류 400 · 품목 없음 404 · 출발 층 재고 부족 409 · 층을 모르는 재고 409(메시지에 "품목 수정에서 위치(층)를 지정"). Task 3과 화면이 이 응답·메시지를 쓴다.

- [ ] **Step 1: Implement** 경로 — 순서: `normTransfer` → 품목 조회(없으면 404) → `floorStockOf(env, pid, from)`로 `unassigned !== 0`이면 409, `sys < qty`이면 409 → 유통기한 묶음 조회(`buildOutStatements`와 같은 쿼리)로 `planOut(lots, qty)` → `transferPairs` → `tag`·`memo` → 한 번의 `env.DB.batch`.
  - **동시성(결정)**: 기록 INSERT는 `INSERT … SELECT … WHERE <보호 조건>` 형태(재고 실사 확정의 `GUARD`와 같은 기법). **도착 층 입고를 먼저**, 모든 입고에 같은 보호 조건 "출발 층 재고(`COALESCE(NULLIF(floor,''), <품목 위치의 층>) = <from>`인 기록의 입고−출고 합) ≥ qty"를 둔다(입고는 출발 층 재고를 바꾸지 않으므로 같은 조건이 모든 입고에서 참/거짓이 같다). **출발 층 출고는 그 뒤에**, 보호 조건은 "이 묶음표의 입고 기록 수 = 계획 건수". → 부족하면 입고도 출고도 0건이라 전부 안 들어간다.
  - batch 결과의 `meta.changes`로 입고 건수가 0이면 409 "출발 층 재고가 부족합니다. (다른 곳에서 먼저 이동했을 수 있습니다)".
  - 기록 필드: `type`(`in`/`out`), `qty`, `memo = transferMemo(...)`, `who = actor`, `expiry`, `lot = ''`, `ts = Date.now()`(한 이동 안에서 같은 값), `floor`.
  - 박스 메모(`N박스 …`)는 붙이지 않는다.

- [ ] **Step 2: 로컬 E2E** — `.dev.vars`(STAFF_PW/ADMIN_PW)로 `npx wrangler dev --local --port 8787`을 띄우고 scratchpad 스크립트로(커밋하지 않음, 방식은 `2026-11-26-stocktake.md` Task 2 Step 4와 같음) 아래를 모두 확인. 품목·입고는 기존 `/product`, `/movement`로 만든다.
  1. 3층에 기한 A(2027-01-01) 3개 + 기한 B(2027-06-01) 4개 + 기한 없음 5개(합 12), 4층 0개인 품목에서 10개 이동 → `ok`, 총 재고 12 불변, 층별 3층 2 · 4층 10, 기한 묶음 합(A·B·없음 각각 이동 전과 같음)
  2. 같은 층 이동·qty 0·음수·1.5·100001·층 이름 오류 → 400, 기록 0건 추가
  3. 출발 층 재고보다 큰 qty → 409
  4. 층을 알 수 없는 재고(층도 위치도 비어 있는 기록)가 있는 품목 → 409 + 위치 지정 안내
  5. **동시 이동**: 3층 10개, 8개씩 이동 요청 2건을 `Promise.all` → 정확히 한쪽만 200, 다른 쪽 409, 3층 2·4층 8, 실패한 쪽 기록 0건
  6. 로그인 없이 호출 → 기존 입출고와 같은 401
  7. 열린 재고 실사가 있는 층에서 이동 후 실사 확정 → 확정 결과 층 재고 = 센 수량 − 이동량(실사 확정이 이동과 섞여 틀어지지 않음)

- [ ] **Step 3: Commit** — `git add src/index.js && git commit -m "feat: 층 이동 서버 경로 (짝 기록·원자적 이동)"`

---

### Task 3: 짝 취소 + 통계 제외

**Files:**
- Modify: `src/index.js` — `/movement/cancel`(1964행 부근), `/stats`(2321행 부근)

**Interfaces:**
- Consumes: Task 1의 `parseTransferMemo`, `NOT_TRANSFER_SQL`; Task 2가 만든 기록 형식
- Produces: `/movement/cancel`이 `층 이동` 기록 id를 받으면 같은 묶음표의 **모든** 기록을 함께 취소 → `{ ok: true, stock }`. 실패 메시지: "이미 취소된 기록입니다."(400, 일부든 전부든 취소된 묶음) · "도착 층 재고가 부족해 취소할 수 없습니다."(409) · 권한 403은 기존 메시지 그대로.

- [ ] **Step 1: Implement 짝 취소** — 원본이 `parseTransferMemo(orig.memo)`가 아니면 기존 코드 그대로. 맞으면: 묶음표로 같은 이동의 모든 기록 조회(`memo LIKE '층 이동 (%) · <tag>%'` 후 `parseTransferMemo(...).tag === tag`로 걸러냄) → 그 중 하나라도 `취소:<id>` 기록이 있으면 400 "이미 취소된 기록입니다." → 권한은 **누른 그 기록**의 `who`·`ts`로 기존 규칙 적용 → 되돌리기는 도착 층 → 출발 층 이동과 같으므로 Task 2와 같은 기법: 늘어나는 층(원래 출발 층)의 기록 = 원래 출고의 취소(입고)를 **먼저** 넣고, 모두 같은 보호 조건 "줄어드는 층(원래 도착 층)의 재고 ≥ 원래 입고 수량 합"을 둔다. 줄어드는 층의 기록 = 원래 입고의 취소(출고)는 **그 뒤에**, 보호 조건은 "이 이동의 취소 입고 건수가 맞을 때만". 각 취소 기록은 원본과 같은 층·유통기한·수량, 메모 `취소:<원본id>`(형식 유지), 반대 방향. 부족하면 409 "도착 층 재고가 부족해 취소할 수 없습니다."
- [ ] **Step 2: Implement 통계** — `/stats`의 세 쿼리 `WHERE`에 `${NOT_TRANSFER_SQL}`을 `AND`로 붙인다(`m` 별칭 그대로). 다른 조건·결과 형태는 바꾸지 않는다.
- [ ] **Step 3: 로컬 E2E** (Task 2 Step 2와 같은 환경) — 모두 확인:
  1. 입고 10 → 이동 → **짝의 어느 쪽 id로 취소해도** 둘 다 취소되어 층별·총 재고·기한 묶음이 이동 전과 같다 (출고 id, 입고 id 각각 한 번씩 시험)
  2. 이미 취소한 묶음의 다른 쪽 id로 다시 취소 → 400 "이미 취소된 기록입니다."
  3. 이동 후 도착 층에서 일부를 출고해 재고를 줄이고 취소 → 409, 기록 0건 추가
  4. 일반 입출고 취소(기존)는 예전과 똑같이 동작
  5. 타인 기록은 30분이 지나면 일반 직원 403, 관리자는 성공 (`ts`를 과거로 만든 기록으로)
  6. `/stats`: 이동 전후·취소 후에 월별 입출고·출고 TOP·거래처별 입고금액이 변하지 않고(일반 입출고는 그대로 포함), 이동 기록이 `ins`에 안 나온다
- [ ] **Step 4: Commit** — `git add src/index.js && git commit -m "feat: 층 이동 짝 취소와 통계 제외"`

---

### Task 4: 화면 — `[이동]` 버튼과 팝업

**Files:**
- Modify: `public/jaego/index.html` — 재고 현황 품목 줄 `[+][−]` 단추(1293·1294행 부근과 대체 품목 줄 1960행 부근), 새 팝업 `moveOvl`(입출고 팝업 `mvOvl` 뒤, 672행 부근), 스크립트(`openMv`·`mvSave` 부근 3165~3237행)
- Test: `tests/jaego/floor-transfer-ui.test.js` (기존 `stocktake-ui.test.js` 스타일: `fs.readFileSync`로 html을 읽어 요소·문자열 확인)

**Interfaces:**
- Consumes: Task 2의 `POST /movement/transfer`(`API.call("/movement/transfer", {pid, from, to, qty, memo})`), 화면의 `PRODUCTS`(품목 `floors` = `{층: 수량}`), `FLOORS`, `boxSizeOf(p)`, `floorTxt(p)`, `esc`, `refresh(silent)`, `refreshIcons()`, `$()`
- Produces: `window.openMove(pid)`, `window.setMoveUnit('ea'|'box')`, `window.moveHint()`; 요소 id `moveOvl`, `moveTitle`, `moveNow`, `moveFrom`, `moveTo`, `moveUnitRow`, `moveUnitEa`, `moveUnitBox`, `moveQty`, `moveHintTx`, `moveMemo`, `moveSave`, `moveCancel`

- [ ] **Step 1: Write the failing static test** — 위 id가 모두 `id="…"`로 있음 / `openMove(`가 품목 줄(`openMv('${p.id}','out')` 근처)에 있음 / 단추에 `arrow-left-right` 아이콘과 `title="층 이동"` / 스크립트가 `/movement/transfer`를 호출 / `moveSave` 핸들러 안에 `disabled`(저장 중 잠금)와 `refresh(` / 출발과 도착이 같으면 막는 문구가 있음 / `mvOvl` 마크업(입출고 팝업)이 이전과 같이 남아 있음(`id="mvOvl"`, `id="mvSave"`).
- [ ] **Step 2: Run to verify fail** — `node --test tests/jaego/floor-transfer-ui.test.js` → FAIL
- [ ] **Step 3: Implement**
  - 팝업은 스펙의 도식 그대로: 제목 `층 이동 · <품목명>`, `현재: 3층 30 · 4층 5 · 10층 0`(`FLOORS` 순서, 없는 층은 0), 출발/도착 `<select>`, 박스 크기가 있으면 개수/박스 단추(기본 박스, `setMvUnit` 패턴), 수량, 메모.
  - 동작: 열 때 출발 = 재고가 가장 많은 층, 도착 = 출발과 다른 첫 층. 출발을 바꾸면 도착이 출발과 같지 않게 맞추고 "출발 층 재고 N" 힌트(`moveHintTx`) 갱신. 확인 전에 같은 층·수량 0 이하·출발 층 재고 초과를 `alert`로 막는다(서버도 막음). 박스 선택 시 `수량 × boxSizeOf(p)`를 개수로 환산해 보낸다.
  - 저장 중에는 `moveSave`를 잠그고, 성공하면 팝업을 닫고 `await refresh(true)`, 실패하면 `alert(e.message)`(서버 메시지 그대로).
  - `[이동]` 버튼은 `p.floors`로 층이 둘 이상 의미가 있는 품목뿐 아니라 **모든 본 품목 줄**에 둔다(층 재고가 비어 있어도 서버가 막는다). 대체 품목 줄(1960행 부근)에도 같은 버튼.
- [ ] **Step 4: Run to verify pass** — `node --test tests/jaego/floor-transfer-ui.test.js` → PASS, 이어서 `node --test tests/` 전체 통과
- [ ] **Step 5: 직접 눌러 확인** (브라우저 자동 테스트 없음) — 로컬 서버를 띄우고 재고 현황에서: `[이동]` 팝업 열림·도착 층 자동 맞춤·박스/개수 환산·층 재고 부족 알림·성공 후 층별 재고 갱신·기록 화면에 `층 이동 (3층→4층)` 두 줄이 보이고 한 줄의 `취소` 버튼을 누르면 두 줄 모두 취소선·"취소됨"·통계에 안 섞임
- [ ] **Step 6: Commit** — `git add public/jaego/index.html tests/jaego/floor-transfer-ui.test.js && git commit -m "feat: 재고 현황에 [이동] 버튼과 층 이동 팝업"`

---

## Self-Review 메모
- **Spec coverage:** 서버 transfer(검사·FEFO·묶음표·원자성) = Task 1·2, 취소 = Task 3, 통계 = Task 3, 화면 = Task 4, 확인 방법의 E2E 항목(총 재고·기한 불변, 거절 4종, 동시 이동, 짝 취소, 권한, /stats, 열린 실사) = Task 2·3 E2E. 비목표(이동 중·여러 품목·스캐너 모드·승인)는 계획에 없음.
- **이름 일치:** `normTransfer` / `newTransferTag` / `transferMemo` / `parseTransferMemo` / `transferPairs` / `NOT_TRANSFER_SQL`은 Task 1에서 정의하고 Task 2·3이 같은 이름으로 쓴다. 화면 id·함수는 Task 4 Interfaces 한 곳에만 있다.
- **알고 있는 선택:** 재고 실사 확정은 `취소:` 기록이 센 뒤에 생기면 충돌로 보는 기존 규칙이 있어(2086행 부근), 이동의 **취소**가 실사 중에 일어나면 그 품목은 충돌로 잡힌다(보수적, 바꾸지 않음). 이동 자체는 충돌로 보지 않는다(실물이 움직인 것이라 센 시점 기준 조정이 맞다).
