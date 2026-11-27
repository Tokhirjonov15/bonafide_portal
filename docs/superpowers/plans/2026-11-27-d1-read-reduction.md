# D1 읽기량 줄이기 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (Native) to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/state`가 D1에서 읽는 행 수를 줄인다 — 바뀐 게 없으면 1행(ping), 전체를 읽을 때도 기록 훑기 3번 → 1번.

**Architecture:** 기록을 (품목·층·유통기한)으로 묶어 한 번에 읽고(`SELECT … GROUP BY`), 순수 함수 `foldState`가 재고·층별 재고·유통기한 묶음을 같은 값으로 접는다. `/state/ping`이 `MAX(ts).MAX(rowid)`로 변경 여부만 알려 주고, 화면은 바뀌었거나 2분이 지났을 때만 전체를 읽는다.

**Tech Stack:** Cloudflare Worker + D1, `public/jaego/index.html` 한 파일(CRLF), `node --test`.

**Spec:** `docs/superpowers/specs/2026-11-27-d1-read-reduction-design.md`

## Global Constraints
- 화면에 보이는 재고·층별 재고·유통기한 묶음 값은 지금과 **동일**해야 한다(기존 `listProducts`/`attachFloors`/`listLots`/`adjustLots`와 같은 결과).
- 기존 함수는 다른 호출처가 있어 **지우지 않는다**. `/state` 응답은 기존 필드 그대로 + `v` 하나만 추가.
- ping 간격 15초, 강제 전체 읽기 2분(120000ms). 숨은 탭·열린 팝업(`prodOvl`,`mvOvl`,`outOvl`)에서는 건너뛰는 기존 조건 유지.
- `/state/ping`이 404이면 화면은 예전처럼 15초마다 전체 읽기로 폴백.
- 커밋: `feat:/fix:/chore:/docs:` 한 줄. `Co-Authored-By`·AI 서명 줄 금지(CLAUDE.md).
- `index.html`은 CRLF — 여러 줄 수정은 Edit 도구나 eol 인식 스크립트로.

## Review Focus
- 층 없는(`floor=''`) 예전 기록 + 품목 위치에 층 글자 없음 → 기존처럼 `floors[loc 글자]`에 합산 (Task 1 테스트)
- 합이 0인 층은 `floors`에서 빠짐, 마이너스 재고 품목은 그대로 마이너스 (Task 1)
- 유통기한 묶음이 층이 달라도 같은 날짜면 합쳐지고, 합 0 이하는 제외 (Task 1)
- 기록이 없는 품목은 `stock:0`, `floors:{}` / 품목이 삭제된 기록은 무시 (Task 1)
- `/state/ping` 값이 입출고 뒤 바뀜, 로그인 없으면 거절 (Task 2 E2E)
- ping 실패·404일 때 화면이 멈추지 않고 전체 읽기로 폴백 (Task 3)

---

### Task 1: 접기 함수 `foldState` + 테스트 (참조 구현과 동일 결과)

**Files:**
- Create: `src/state-fold.js`
- Create: `tests/server/state-fold.test.mjs`

**Interfaces:**
- Produces: `export function foldState(products, groups, floorOfLoc)` →
  `{ products, lots }`. `products`: 입력 배열의 각 항목에 `stock:number`, `floors:{[층]:number}`를 채운 같은 배열(제자리 수정 후 반환). `lots`: `[{pid, expiry, qty}]` 유통기한 오름차순. `groups`: `[{pid, floor, expiry, qty}]` (floor·expiry는 `''` 가능, qty는 입고−출고 합). `floorOfLoc(loc)`: 기존 함수와 같은 규칙(서버에서 주입).

- [ ] **Step 1: 실패하는 테스트 작성** — `tests/server/state-fold.test.mjs`. 테스트 안에 **참조 구현**(원시 기록 배열 `movs=[{pid,type,qty,floor,expiry}]`에서 기존 SQL과 같은 집계를 JS로: 품목별 합 / (pid, `floor||''`)별 합 → `floor || floorOfLoc(loc)` 키로 접고 0 제거 / `expiry<>''`인 (pid,expiry) 합 > 0, 유통기한 정렬)과, 같은 기록을 `GROUP BY pid, floor, expiry` 한 것(`groups`)을 `foldState`에 넣은 결과를 `assert.deepEqual`로 비교한다. 케이스: ① 층 있는 입출고 + 층 없는 예전 기록 + 위치 "3층 A" ② 위치 "약품장 A-2"(층 글자 없음) ③ 합이 0이 되는 층 ④ 마이너스 재고 ⑤ 같은 유통기한이 두 층에 나뉨 ⑥ 유통기한 합 ≤ 0 묶음 ⑦ 기록 없는 품목(`stock:0`,`floors:{}`) ⑧ 품목에 없는 pid의 기록은 무시 ⑨ `expiry`가 `null`인 기록은 로트에서 제외.
- [ ] **Step 2: 실행해 실패 확인** — `node --test tests/server/state-fold.test.mjs` → 모듈 없음으로 FAIL.
- [ ] **Step 3: `foldState` 구현** — `src/state-fold.js`. 한 번 순회하며 품목별 합·층별 합·(pid,expiry) 합을 누적한 뒤 spec의 규칙대로 채운다.
- [ ] **Step 4: 통과 확인** — 같은 명령 → 전부 PASS.
- [ ] **Step 5: 커밋** — `git add src/state-fold.js tests/server/state-fold.test.mjs && git commit -m "feat: 재고 상태 접기 함수 — 기록 한 번 읽은 결과로 재고·층별·유통기한 묶음 계산"`

### Task 2: 서버 — `/state`를 한 번 읽기로, `/state/ping` 추가

**Files:**
- Modify: `src/index.js` (import 추가, `/state` 라우트 `:1618` 부근, 같은 위치에 `/state/ping`)
- Create: `tests/server/state-read.test.mjs` (소스 정적 검사)

**Interfaces:**
- Consumes: `foldState(products, groups, floorOfLoc)` (Task 1)
- Produces: `GET /api/state/ping` → `{ v: string }` (`"<MAX(ts)>.<MAX(rowid)>"`, 기록 없으면 `"0.0"`); `GET /api/state` 응답에 `v` 추가(같은 형식, **기록을 읽기 전에** 계산).

- [ ] **Step 1: 실패하는 테스트** — `src/index.js` 텍스트를 읽어 단정: `/state` 라우트 본문에 `listLots(`·`attachFloors(`·`listProducts(` 호출이 없고 `foldState(`가 있다 / `"/state/ping"` 경로가 있고 `MAX(ts)`와 `MAX(rowid)`를 쓴다 / 응답 JSON에 `v`가 있다.
- [ ] **Step 2: 실행해 실패 확인** — `node --test tests/server/state-read.test.mjs` → FAIL.
- [ ] **Step 3: 구현** — (a) import `foldState`. (b) `/state/ping` 라우트: 인증은 기존 `handleApi` 흐름 그대로(별도 처리 없음), `SELECT MAX(ts) AS t, MAX(rowid) AS r FROM movements` 1행. (c) `/state`: 먼저 `v` 구하고 → `SELECT … FROM products ORDER BY name COLLATE NOCASE`(기존 `listProducts`의 열 목록에서 `stock`과 `LEFT JOIN`/`GROUP BY`만 뺀 것) + `SELECT pid, COALESCE(floor,'') AS floor, COALESCE(expiry,'') AS expiry, SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS qty FROM movements GROUP BY pid, COALESCE(floor,''), COALESCE(expiry,'')` + `listMovements` 를 `Promise.all`; `foldState` → `adjustLots(products, lots)` → 응답 `{products, lots, movements, me, serverTime, v}`. 새 products 쿼리는 헬퍼 `listProductsBare(env)`로 분리해 열 목록 중복을 `listProducts`와 공유(문자열 상수 `PRODUCT_COLS`)하되 기존 `listProducts`의 결과는 변하지 않게.
- [ ] **Step 4: 통과 + 전체 테스트** — `node --test tests/` → 전부 PASS.
- [ ] **Step 5: 로컬 서버 E2E** — 로컬 wrangler dev(포트 8787, 개발용 DB)에서 스크래치 스크립트로: ① 변경 전 코드(`git stash` 없이 `origin/develop` 워크트리가 번거로우면, 새 `/state`의 `products[].stock/floors`·`lots`를 같은 DB에서 `/count/get` 등 기존 경로 값·`/product/floor-stock` 읽기 값과 대조) — 최소: 시험 품목에 층·유통기한 있는 입고/출고를 넣고 `stock`·`floors`·`lots`가 기대값과 같음 ② 입출고 뒤 `/state/ping`의 `v`가 바뀜, 변화 없으면 같음 ③ 토큰 없이 `/state/ping` → 401.
- [ ] **Step 6: 커밋** — `git commit -m "feat: /state 를 기록 한 번 읽기로, /state/ping 으로 변경 확인 (D1 읽기량 감소)"`

### Task 3: 화면 — ping으로 자동 새로고침

**Files:**
- Modify: `public/jaego/index.html` (`refresh` 안에서 `d.v` 저장, 하단 `setInterval` 블록 `:3131` 부근)
- Create: `tests/jaego/state-poll.test.js` (정적 검사)

**Interfaces:**
- Consumes: `GET /state/ping` → `{v}`, `GET /state` → `{…, v}` (Task 2)
- Produces: 전역 `STATE_V`(마지막 전체 읽기의 `v`), `STATE_AT`(마지막 전체 읽기 시각 ms), 함수 `poll()`.

- [ ] **Step 1: 실패하는 테스트** — 정적: `index.html`에 `"/state/ping"` 호출, `STATE_V`·`STATE_AT`·`function poll`, 2분 상수(`120000`), 404/실패 폴백(예: `POLL_FALLBACK`)이 있다 / 15초 `setInterval`이 `refresh(true)`를 직접 부르지 않고 `poll()`을 부른다 / `refresh`가 `STATE_V=d.v` 와 `STATE_AT=Date.now()`를 설정한다.
- [ ] **Step 2: 실행해 실패 확인** — `node --test tests/jaego/state-poll.test.js` → FAIL.
- [ ] **Step 3: 구현** — `refresh` 성공 시 `STATE_V=d.v||""; STATE_AT=Date.now();`. `async function poll()`: 숨은 탭·팝업 열림이면 반환(기존 조건 그대로 setInterval 안에 유지) / `POLL_FALLBACK`이면 `refresh(true)` 후 반환 / `API.call("/state/ping")`로 `v` 조회 — 오류가 **404(또는 "not found" 류)** 면 `POLL_FALLBACK=true` 후 `refresh(true)`, 그 외 오류(네트워크 등)는 조용히 무시하고 반환 / `v!==STATE_V` 또는 `Date.now()-STATE_AT>=120000` 이면 `refresh(true)`. `setInterval(poll,15000)`. 사용자가 직접 부르는 `refresh()`는 변경 없음. 404 판별은 `API.call`이 던지는 오류 모양(메시지/상태)을 먼저 읽고 맞춘다.
- [ ] **Step 4: 통과 + 전체 테스트** — `node --test tests/` → 전부 PASS.
- [ ] **Step 5: 가짜 DOM 스모크** — 스크래치 `cnt_smoke.js`와 같은 방식(node vm + 로컬 서버)으로: 부팅 → `poll()` 호출 시 변화 없으면 `/state`가 추가로 불리지 않고, 입출고 뒤 `poll()`은 `/state`를 부르며, 서버가 ping을 404로 답하면 폴백으로 전체 읽기. (요청 횟수는 가짜 `fetch` 래퍼로 센다.)
- [ ] **Step 6: 커밋** — `git commit -m "feat: 재고 화면 자동 새로고침을 ping 확인 + 2분 강제 읽기로 (D1 읽기량 감소)"`

### Task 4: 마무리 — 읽기량 측정·문서

**Files:**
- Modify: `docs/superpowers/specs/2026-11-27-d1-read-reduction-design.md` (구현 중 바뀐 점이 있으면 추가)

- [ ] **Step 1: 읽기량 비교** — 로컬 D1에서 큰 시험 데이터(예: 품목 200·기록 5000건)를 만들어, 변경 전(`origin/develop` 쿼리 3개)과 후(쿼리 1개)의 `meta.rows_read`를 `wrangler d1 execute --local` 또는 Worker 안 `.all().meta`로 비교한다. 못 재면 "행 수 계산상 약 3분의 1, ping은 1행"으로 적는다.
- [ ] **Step 2: 전체 테스트 + 기존 E2E 재실행** — `node --test tests/`, 스크래치 `count_e2e.js`/`ux_e2e.js` 통과.
- [ ] **Step 3: 푸시 + PR** — `git push -u origin feature/d1-read-reduction`, `gh pr create --base develop` (본문: 원인·변경·확인·배포 시 서버+화면 함께, 배포 뒤 D1 Metrics 확인 요청). AI 서명 줄 없음. **병합은 사용자.**
