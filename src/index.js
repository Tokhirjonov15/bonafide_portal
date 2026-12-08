/* ============================================================
   반듯한정형외과 통합 포털 — API (재고관리)
   /api/* 요청만 여기서 처리하고, 나머지 주소는 public/ 의 파일을 그대로 보냅니다.

   설계 원칙
   1) 재고 수량은 저장하지 않는다. movements(입출고 기록)의 합으로 서버가 계산 → 감사 추적.
   2) 유통기한은 movements에 함께 기록한다 → 같은 품목도 들어온 날짜별로 관리(로트).
      출고할 때는 유통기한이 가장 빠른 것부터 자동으로 빠진다(FEFO).
   3) 표는 첫 요청 때 자동으로 만들어지고, 새 열도 자동으로 추가된다.
   ============================================================ */

/* PDF 발주서 생성용 (한글 폰트 임베드) */
import * as PDFLib from "./vendor/pdf-lib.min.js";
import fontkit from "./vendor/fontkit.umd.min.js";
import { normExtra, normFields, FIELD_COLUMNS } from "./product-fields.js";
import { resetPlan } from "./stock-reset.js";
import { foldState } from "./state-fold.js";
import { buildDgamtUrl, parseDgamtXml, itemWarning, safeMessage, createCache, friendlyMessage } from "./hira.js";
import { normCountQty, adjustment, summarize, planOut, floorTotal } from "./stocktake.js";
import { nurseServe, nurseApi } from "./nurse-pub.js";
import { normTransfer, newTransferTag, transferMemo, transferPairs, parseTransferMemo, NOT_TRANSFER_SQL } from "./transfer.js";

let schemaReady = false;

const DDL = [
  `CREATE TABLE IF NOT EXISTS products (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     cat  TEXT DEFAULT '',
     loc  TEXT DEFAULT '',
     unit TEXT DEFAULT '',
     bar  TEXT DEFAULT '',
     min_qty INTEGER DEFAULT 0,
     price INTEGER DEFAULT 0,
     vendor TEXT DEFAULT '',
     created_at INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS movements (
     id   TEXT PRIMARY KEY,
     pid  TEXT NOT NULL,
     type TEXT NOT NULL,
     qty  INTEGER NOT NULL,
     memo TEXT DEFAULT '',
     who  TEXT DEFAULT '',
     expiry TEXT DEFAULT '',
     lot  TEXT DEFAULT '',
     ts   INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_mv_pid ON movements(pid)`,
  `CREATE INDEX IF NOT EXISTS idx_mv_ts  ON movements(ts)`,
  `CREATE INDEX IF NOT EXISTS idx_pr_bar ON products(bar)`,
  `CREATE TABLE IF NOT EXISTS tg_subs (
     chat_id TEXT PRIMARY KEY,
     name    TEXT DEFAULT '',
     added   INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS meta (
     key   TEXT PRIMARY KEY,
     value TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS staff (
     id     TEXT PRIMARY KEY,
     name   TEXT DEFAULT '',
     active INTEGER DEFAULT 1
   )`,
  /* 동선관리 방 도착·퇴실 텔레그램 구독 (/room 방이름) — 한 채팅이 여러 방을 구독할 수 있음 */
  `CREATE TABLE IF NOT EXISTS room_subs (
     chat_id TEXT NOT NULL,
     room    TEXT NOT NULL,
     name    TEXT DEFAULT '',
     added   INTEGER,
     PRIMARY KEY (chat_id, room)
   )`,
  /* 대기 10분 알림 전용 봇(매니저용, 2026-10-04) — 구독자와 보낸 알림(여러 화면이 같은 알림을 보내도 한 번만) */
  `CREATE TABLE IF NOT EXISTS wait_subs (
     chat_id TEXT PRIMARY KEY,
     name    TEXT DEFAULT '',
     added   INTEGER
   )`,
  `CREATE TABLE IF NOT EXISTS wait_sent (
     k  TEXT PRIMARY KEY,
     at INTEGER
   )`,
  /* 이메일로 전송된 발주서 PDF 보관함 (bytes = base64) */
  `CREATE TABLE IF NOT EXISTS order_pdfs (
     id     TEXT PRIMARY KEY,
     vendor TEXT DEFAULT '',
     fname  TEXT DEFAULT '',
     ts     INTEGER,
     bytes  TEXT
   )`,
  /* 고시 체크 (2026-10-27) — 직원별 질문·답 기록(본인만 보고 지움) · 설정값(벡터 저장소 id) */
  `CREATE TABLE IF NOT EXISTS kb_chat (
     id    TEXT PRIMARY KEY,
     email TEXT NOT NULL,
     q     TEXT,
     a     TEXT,
     src   TEXT,
     at    TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS kb_chat_email ON kb_chat(email, at)`,
  `CREATE TABLE IF NOT EXISTS kb_meta (k TEXT PRIMARY KEY, v TEXT)`,
  /* 동선관리 Firestore 읽기 계량 (2026-11-03) — 화면(sid = 한 번 연 화면)마다 컬렉션별 읽은 문서 수(누적)를 15분마다 덮어쓴다. 14일 지나면 지움 */
  `CREATE TABLE IF NOT EXISTS fs_reads2 (sid TEXT PRIMARY KEY, day TEXT, who TEXT, view TEXT, opened TEXT, at TEXT, data TEXT)`,   /* 2026-11-05: 화면당 한 줄(JSON) — 예전 fs_reads(컬렉션마다 한 줄)는 쓰기 한도를 넘겨 버림 */
  /* 고시 업데이트 감시 (2026-10-28) — 심평원 보험인정기준·법제처 행정규칙에서 새로 본 것. status: new(반영 대기)·applied(반영함)·book(책자 고시 개정 알림만)·seen(처음 돌 때 이미 있던 것) */
  `CREATE TABLE IF NOT EXISTS kb_watch (
     id     INTEGER PRIMARY KEY AUTOINCREMENT,
     key    TEXT UNIQUE,
     src    TEXT,
     title  TEXT,
     date   TEXT,
     url    TEXT,
     body   TEXT,
     status TEXT,
     at     TEXT,
     file   TEXT,
     by     TEXT
   )`,
  /* 재고 실사 (2026-11-26) — 실사 세션과 품목별 센 수량 */
  `CREATE TABLE IF NOT EXISTS counts (
     id TEXT PRIMARY KEY, name TEXT, floor TEXT, kind TEXT DEFAULT '', status TEXT, blind INTEGER DEFAULT 1,
     created_by TEXT, created_at INTEGER, finished_by TEXT, finished_at INTEGER, note TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS count_lines (
     count_id TEXT, pid TEXT, counted INTEGER, sys_at_count INTEGER, counted_by TEXT, counted_at INTEGER,
     PRIMARY KEY (count_id, pid)
   )`,
  `UPDATE counts SET status='cancelled' WHERE status='open' AND rowid NOT IN (SELECT MIN(rowid) FROM counts WHERE status='open' GROUP BY floor)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_counts_open_floor ON counts(floor) WHERE status='open'`
];

/* 이미 만들어진 표에 새 열을 붙인다(이미 있으면 오류가 나므로 조용히 넘어감) */
const MIGRATIONS = [
  `ALTER TABLE products  ADD COLUMN price  INTEGER DEFAULT 0`,
  `ALTER TABLE products  ADD COLUMN vendor TEXT DEFAULT ''`,
  `ALTER TABLE products  ADD COLUMN par_qty INTEGER DEFAULT 0`,
  `ALTER TABLE products  ADD COLUMN alt    TEXT DEFAULT ''`,
  `ALTER TABLE products  ADD COLUMN order_unit  INTEGER DEFAULT 0`,
  `ALTER TABLE products  ADD COLUMN order_group TEXT DEFAULT ''`,
  `ALTER TABLE products  ADD COLUMN rx_code TEXT DEFAULT ''`,   // 비트 처방코드 (2026-09-27)
  `ALTER TABLE products  ADD COLUMN hidden  INTEGER DEFAULT 0`,  // 안 쓰는 품목 숨김 — 관리자만 (2026-09-27)
  `ALTER TABLE products  ADD COLUMN kind    TEXT DEFAULT ''`,     // 약품/물품 직접 지정 (2026-10-04). '' = 카테고리·거래처로 자동 판정
  `ALTER TABLE movements ADD COLUMN expiry TEXT DEFAULT ''`,
  `ALTER TABLE movements ADD COLUMN lot    TEXT DEFAULT ''`,
  `ALTER TABLE movements ADD COLUMN floor  TEXT DEFAULT ''`,   // 층별 재고 (2026-10-06): 입출고한 층. '' = 예전 기록 → 품목 위치(loc)의 층으로 본다
  `ALTER TABLE products  ADD COLUMN alt_of TEXT DEFAULT ''`,    // 대체 품목 (2026-10-06): 본 품목 id. 대체 품목도 자기 재고를 가진다
  /* 품목 수정창 개편 1단계 (2026-11-26): 처방단가 · 급여구분 · 급여코드 · 비급여 자체 코드 · 급여정보 조회 결과 보관 */
  `ALTER TABLE products  ADD COLUMN rx_price INTEGER DEFAULT 0`,
  `ALTER TABLE products  ADD COLUMN pay_type TEXT DEFAULT ''`,
  `ALTER TABLE products  ADD COLUMN pay_code TEXT DEFAULT ''`,
  `ALTER TABLE counts    ADD COLUMN rev INTEGER DEFAULT 0`,   // 재고 실사: 센 값이 바뀔 때마다 오르는 번호 (2026-11-26)
  `ALTER TABLE products  ADD COLUMN own_code TEXT DEFAULT ''`,
  `ALTER TABLE products  ADD COLUMN benefit_info TEXT DEFAULT ''`
];
/* 층 (2026-10-06) — 화면의 FLOORS 와 같다. 위치 글자에 든 층으로 판정 */
const FLOORS = ["3층", "4층", "10층"];
const floorOfLoc = (loc) => { const l = s(loc); if (!l) return ""; return FLOORS.find((f) => l.includes(f)) || l; };
const normFloor = (v) => FLOORS.find((f) => s(v).includes(f)) || "";

async function ensureSchema(env) {
  if (schemaReady) return;
  for (const q of DDL) await env.DB.prepare(q).run();
  for (const q of MIGRATIONS) {
    try { await env.DB.prepare(q).run(); } catch (_) { /* 이미 있는 열 */ }
  }
  /* 직원 아이디 30개 자동 생성 (snu01 ~ snu30) — 이미 있으면 건너뜀 */
  const c = await env.DB.prepare(`SELECT COUNT(*) AS c FROM staff`).first();
  if (!c || !c.c) {
    const stmts = [];
    for (let i = 1; i <= 30; i++) {
      stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO staff (id) VALUES (?)`)
        .bind("snu" + String(i).padStart(2, "0")));
    }
    for (let i = 0; i < stmts.length; i += 15) await env.DB.batch(stmts.slice(i, i + 15));
  }
  schemaReady = true;
}

/* ============================================================
   직원 로그인 — 아이디 30개 + 공용 비밀번호(STAFF_PW 시크릿)
   토큰: id.만료시각.서명(HMAC) — 서버에 세션 저장 불필요, 90일 유효
   ============================================================ */
async function hmacSig(env, text) {
  const keyData = new TextEncoder().encode("bandeut-staff:" + (env.STAFF_PW || ""));
  const key = await crypto.subtle.importKey("raw", keyData, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
/* 최고관리자 계정 — 비밀번호는 ADMIN_PW 시크릿으로 별도 관리 */
const ADMIN_ID = "snu01";

/* 세션 30분 — 단, 작업(POST)할 때마다 새 토큰이 발급되어 연장된다.
   즉 계속 일하는 직원은 로그아웃되지 않고, 방치된 기기만 30분 뒤 잠긴다. */
const SESSION_MS = 30 * 60 * 1000;
async function makeStaffToken(env, id) {
  const body = id + "." + (Date.now() + SESSION_MS);
  return body + "." + await hmacSig(env, body);
}
async function staffFromRequest(env, request) {
  const tok = request.headers.get("x-staff-token") || "";
  const parts = tok.split(".");
  if (parts.length !== 3) return null;
  const [id, exp, sig] = parts;
  if (!/^\d+$/.test(exp) || +exp < Date.now()) return null;
  if (sig !== await hmacSig(env, id + "." + exp)) return null;
  const row = await env.DB.prepare(`SELECT id, name FROM staff WHERE id=? AND active=1`).bind(id).first();
  return row ? { id: row.id, name: row.name || "", admin: row.id === ADMIN_ID } : null;
}

/* Cloudflare Access(구글 로그인)로 들어온 사용자 */
function authUser(request) {
  const email = (request.headers.get("cf-access-authenticated-user-email") || "").trim();
  return email ? { email, name: email.split("@")[0] } : null;
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });

const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const s = (v) => (v == null ? "" : String(v).trim());
const n = (v) => { const x = parseInt(v, 10); return Number.isFinite(x) ? x : 0; };
/* 유통기한 정규화: 20260930 / 2026-09-30 / 260930 → 2026-09-30 */
function normDate(v) {
  let t = s(v).replace(/[^0-9]/g, "");
  if (!t) return "";
  if (t.length === 6) t = "20" + t;
  if (t.length !== 8) return "";
  const y = t.slice(0, 4), m = t.slice(4, 6), d = t.slice(6, 8);
  if (+m < 1 || +m > 12 || +d < 1 || +d > 31) return "";
  return `${y}-${m}-${d}`;
}

const kindVal = (v) => { v = s(v); return v === "약품" || v === "물품" ? v : ""; };   // 약품/물품 직접 지정 — 그 밖의 값은 '자동'

/* ---------- 조회 ---------- */
const PRODUCT_COLS = `p.id, p.name, p.cat, p.loc, p.unit, p.bar,
           p.min_qty AS min, p.par_qty AS par, p.alt, p.price, p.vendor,
           p.order_unit AS ounit, p.order_group AS ogrp, p.rx_code AS rx, COALESCE(p.hidden,0) AS hidden, COALESCE(p.kind,'') AS kind, COALESCE(p.alt_of,'') AS altOf, p.created_at,
           COALESCE(p.rx_price,0) AS rxPrice, COALESCE(p.pay_type,'') AS payType, COALESCE(p.pay_code,'') AS payCode, COALESCE(p.own_code,'') AS ownCode`;
async function listProducts(env) {
  const { results } = await env.DB.prepare(`
    SELECT ${PRODUCT_COLS},
           COALESCE(SUM(CASE WHEN m.type='in' THEN m.qty ELSE -m.qty END), 0) AS stock
    FROM products p
    LEFT JOIN movements m ON m.pid = p.id
    GROUP BY p.id
    ORDER BY p.name COLLATE NOCASE
  `).all();
  return results || [];
}

/* /state 용 (2026-11-27): 기록을 한 번만 읽는다. 재고·층별·유통기한 묶음은 foldState 가 같은 값으로 만든다 */
async function loadStateData(env) {
  const [prods, groups] = await Promise.all([
    env.DB.prepare(`SELECT ${PRODUCT_COLS} FROM products p ORDER BY p.name COLLATE NOCASE`).all(),
    env.DB.prepare(`
      SELECT pid, COALESCE(floor,'') AS floor, COALESCE(expiry,'') AS expiry,
             SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS qty
      FROM movements NOT INDEXED GROUP BY pid, COALESCE(floor,''), COALESCE(expiry,'')   -- NOT INDEXED: 인덱스를 훑고 표를 되짚어 읽는(2배) 계획을 피해 표를 한 번만 훑는다
    `).all()
  ]);
  return foldState(prods.results || [], groups.results || [], floorOfLoc);
}
/* 기록이 바뀌었는지 보는 값 — 1행만 읽는다 (2026-11-27). 같은 시각 입력도 잡도록 rowid 도 함께.
   MAX 를 한 쿼리에 두 개 쓰면 SQLite 가 최적화를 못 해 인덱스를 전부 훑는다 → 서브쿼리로 나눠 각각 끝 1행만 본다 */
async function stateVersion(env) {
  const r = await env.DB.prepare(`SELECT (SELECT MAX(ts) FROM movements) AS t, (SELECT MAX(rowid) FROM movements) AS r`).first();
  return ((r && r.t) || 0) + "." + ((r && r.r) || 0);
}

/* 층별 재고 (2026-10-06): 품목마다 {층: 수량}. 층이 비어 있는 예전 기록은 품목 위치(loc)의 층으로, 위치도 없으면 '' (미지정) */
/* 한 품목의 그 층 재고 — 기록의 층, 비어 있으면 품목 위치의 층 (attachFloors 와 같은 규칙).
   unassigned = 층도 위치도 비어 어느 층인지 알 수 없는 재고(옛 기록) */
async function floorStockOf(env, pid, floor) {
  const prod = await env.DB.prepare(`SELECT loc FROM products WHERE id=?`).bind(pid).first();
  const { results } = await env.DB.prepare(`SELECT COALESCE(floor,'') AS floor, SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS qty FROM movements WHERE pid=? GROUP BY COALESCE(floor,'')`).bind(pid).all();
  let sys = 0, unassigned = 0;
  for (const r of results || []) {
    const k = r.floor || floorOfLoc(prod && prod.loc);
    if (!FLOORS.includes(k)) unassigned += r.qty || 0; else if (k === floor) sys += r.qty || 0;   // 층도 위치의 층도 아니면(빈 값·"약품장" 등) 어느 층인지 알 수 없다
  }
  return { sys, unassigned };
}
async function attachFloors(env, products) {
  const { results } = await env.DB.prepare(`
    SELECT pid, COALESCE(floor,'') AS floor, SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS qty
    FROM movements GROUP BY pid, COALESCE(floor,'')
  `).all();
  const byId = {};
  for (const p of products) { p.floors = {}; byId[p.id] = p; }
  for (const r of results || []) {
    const p = byId[r.pid]; if (!p) continue;
    const k = r.floor || floorOfLoc(p.loc);
    p.floors[k] = (p.floors[k] || 0) + (r.qty || 0);
  }
  for (const p of products) for (const k of Object.keys(p.floors)) if (!p.floors[k]) delete p.floors[k];
  return products;
}
/* 한 품목만의 {층: 수량} — attachFloors 와 같은 규칙인데 이 품목 기록만 읽는다 */
async function floorsOfProduct(env, pid, loc) {
  const { results } = await env.DB.prepare(`SELECT COALESCE(floor,'') AS floor, SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS qty FROM movements WHERE pid=? GROUP BY COALESCE(floor,'')`).bind(pid).all();
  const floors = {};
  for (const r of results || []) { const k = r.floor || floorOfLoc(loc); floors[k] = (floors[k] || 0) + (r.qty || 0); }
  for (const k of Object.keys(floors)) if (!floors[k]) delete floors[k];
  return floors;
}
/* 본 품목 + 대체 품목 재고 합 (발주 판단용, 2026-10-06) */
async function groupStock(env, gid) {
  const row = await env.DB.prepare(`
    SELECT COALESCE(SUM(CASE WHEN m.type='in' THEN m.qty ELSE -m.qty END),0) AS stock
    FROM movements m WHERE m.pid = ? OR m.pid IN (SELECT id FROM products WHERE alt_of = ? AND COALESCE(hidden,0)=0)
  `).bind(gid, gid).first();
  return row ? row.stock : 0;
}
async function altParentOf(env, pid) {
  const r = await env.DB.prepare(`SELECT COALESCE(alt_of,'') AS a FROM products WHERE id=?`).bind(pid).first();
  return (r && r.a) || "";
}

/* 남아 있는 로트(유통기한별 재고) */
async function listLots(env) {
  const { results } = await env.DB.prepare(`
    SELECT pid, expiry,
           SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS qty
    FROM movements
    WHERE expiry <> ''
    GROUP BY pid, expiry
    HAVING qty > 0
    ORDER BY expiry
  `).all();
  return results || [];
}

/* 로트 보정: 유통기한 없이 기록된 출고(예: 재고 0에서 강제 출고)도
   기한이 빠른 로트부터 소진된 것으로 간주해, 로트 합계가 실제 재고를
   넘지 않도록 맞춘다. (표시·알림용 — 원본 기록은 바꾸지 않음) */
function adjustLots(products, lots) {
  const stockMap = {};
  for (const p of products) stockMap[p.id] = Math.max(0, p.stock || 0);
  const byPid = {};
  for (const l of lots) (byPid[l.pid] = byPid[l.pid] || []).push({ ...l });
  const out = [];
  for (const pid in byPid) {
    const group = byPid[pid];                       // SQL에서 expiry 오름차순
    const total = group.reduce((s, l) => s + l.qty, 0);
    let deficit = total - (stockMap[pid] ?? 0);
    for (const l of group) {
      if (deficit > 0) {
        const cut = Math.min(deficit, l.qty);
        l.qty -= cut; deficit -= cut;
      }
      if (l.qty > 0) out.push(l);
    }
  }
  out.sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : 0));
  return out;
}

async function listMovements(env, limit = 300) {
  const { results } = await env.DB.prepare(`
    SELECT m.id, m.pid, m.type, m.qty, m.memo, m.who, m.expiry, m.lot, m.ts, p.name AS pname
    FROM movements m
    LEFT JOIN products p ON p.id = m.pid
    ORDER BY m.ts DESC
    LIMIT ?
  `).bind(limit).all();
  return results || [];
}

/* 출고 시 유통기한이 빠른 로트부터 차감(FEFO).
   기록 문장 배열과 함께 "어느 묶음에서 꺼냈는지"(took)도 돌려준다 —
   화면에서 직원에게 실제로 꺼낼 묶음을 안내하기 위함. */
async function buildOutStatements(env, pid, qty, memo, who, floor = "") {   // floor: 출고한 층 (2026-10-06)
  const { results } = await env.DB.prepare(`
    SELECT expiry, SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS qty
    FROM movements
    WHERE pid = ? AND expiry <> ''
    GROUP BY expiry HAVING qty > 0
    ORDER BY expiry
  `).bind(pid).all();

  const stmts = [], took = [];
  let remain = qty;
  for (const b of (results || [])) {
    if (remain <= 0) break;
    const take = Math.min(remain, b.qty);
    stmts.push(env.DB.prepare(
      `INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) VALUES (?,?,'out',?,?,?,?,'',?,?)`
    ).bind(uid(), pid, take, memo, who, b.expiry, Date.now(), floor));
    took.push({ expiry: b.expiry, qty: take });
    remain -= take;
  }
  if (remain > 0) {
    stmts.push(env.DB.prepare(
      `INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) VALUES (?,?,'out',?,?,?,'','',?,?)`
    ).bind(uid(), pid, remain, memo, who, Date.now(), floor));
    took.push({ expiry: "", qty: remain });
  }
  return { stmts, took };
}

/* 바코드로 품목 찾기: 전체 일치 → GS1(01+GTIN14) → 끝 13자리 */
/* 박스 크기: 발주단위 우선, 없으면 단위 텍스트 "10=1통(박스)" 형태에서 추출 ("1=1개"는 제외) */
function boxSizeOf(p) {
  const u = (p && (p.ounit || p.order_unit)) || 0;
  if (u > 1) return u;
  const m = /^\s*(\d+)\s*=\s*1/.exec((p && p.unit) || "");
  const n2 = m ? parseInt(m[1], 10) : 0;
  return n2 > 1 ? n2 : 0;
}

async function findByBarcode(env, raw) {
  const code = s(raw);
  if (!code) return null;
  const tryCodes = [code];
  if (code.length > 16 && code.startsWith("01")) {
    const gtin = code.slice(2, 16);
    tryCodes.push(gtin, gtin.replace(/^0+/, ""));
  }
  if (code.length >= 13) tryCodes.push(code.slice(-13));
  for (const c of tryCodes) {
    const row = await env.DB.prepare(
      `SELECT id, name, unit, loc, order_unit AS ounit FROM products WHERE bar = ? LIMIT 1`
    ).bind(c).first();
    if (row) return row;
  }
  return null;
}

/* GS1-128에서 유통기한(AI 17)·로트(AI 10) 뽑기 */
function parseGs1(raw) {
  const code = s(raw);
  const out = { expiry: "", lot: "" };
  if (code.length <= 16 || !code.startsWith("01")) return out;
  const rest = code.slice(16);
  const mExp = rest.match(/17(\d{6})/);
  if (mExp) out.expiry = normDate(mExp[1]);
  const mLot = rest.match(/10([0-9A-Za-z]{1,20})$/);
  if (mLot) out.lot = mLot[1];
  return out;
}

/* ============================================================
   발주 → 텔레그램 알림
   매주 수요일 아침(크론) 또는 발주 화면의 [지금 보내기] 버튼으로,
   주문시점 이하로 떨어진 품목을 거래처별 문안으로 만들어 보냅니다.
   필요 설정(Worker Secrets): TELEGRAM_TOKEN, TELEGRAM_CHAT
   ============================================================ */
function orderMessageText(vendor, items, dateStr) {
  const lines = items.map((p) => {
    let l = `- ${p.name}`;
    if (p.unit) l += ` (${p.unit})`;
    l += ` : ${p.need}개`;
    if (p.moq) l += ` [${p.moq}]`;
    if (p.alt) l += `  ※대체가능: ${p.alt}`;
    return l;
  });
  const gnotes = [...new Set(items.filter((p) => p.gnote).map((p) => p.gnote))];
  return `[반듯한정형외과 발주] ${dateStr}\n거래처: ${vendor || "미지정"}\n` +
         lines.join("\n") +
         (gnotes.length ? "\n※ " + gnotes.join("\n※ ") : "") +
         "\n\n품절이거나 대체품 발송이 필요한 경우 회신 부탁드립니다.";
}

/* 최소발주수량(박스 단위) 적용:
   - order_unit>1 인 품목: 주문수량을 그 배수로 올림 (예: 헥시딘 1박스=20개)
   - order_group 이 같은 품목들(예: 목발 XS~XL): "합계"가 단위의 배수가 되도록,
     모자란 만큼을 가장 많이 필요한 사이즈에 얹는다 (ex. S 3 + L 7 = 총 10) */
function applyOrderUnits(items) {
  const groups = {};
  for (const p of items) {
    const g = (p.ogrp || "").trim();
    if (g) { (groups[g] = groups[g] || []).push(p); continue; }
    const u = p.ounit || 0;
    if (u > 1) {
      p.need = Math.ceil(p.need / u) * u;
      p.moq = `${u}개 단위`;
    }
  }
  for (const [g, list] of Object.entries(groups)) {
    const u = Math.max(1, ...list.map((p) => p.ounit || 0));
    if (u <= 1) continue;
    const total = list.reduce((s2, p) => s2 + p.need, 0);
    const target = Math.ceil(total / u) * u;
    if (target > total) {
      const top = list.reduce((a, b) => (b.need > a.need ? b : a));
      top.need += target - total;
    }
    for (const p of list) p.gnote = `${g}: 사이즈 합계 ${target}개 (${u}개 단위 발주)`;
  }
  return items;
}

async function buildOrders(env) {
  const products = await listProducts(env);
  /* 대체 품목(alt_of)은 따로 발주하지 않고, 그 재고를 본 품목 재고에 더해 판단한다 (2026-10-06) */
  const subStock = {};
  for (const p of products) if (p.altOf && !p.hidden) subStock[p.altOf] = (subStock[p.altOf] || 0) + (p.stock || 0);
  const items = applyOrderUnits(products
    .filter((p) => !p.hidden && !p.altOf)   // 숨긴 품목·대체 품목은 발주하지 않는다
    .map((p) => ({ ...p, stock: (p.stock || 0) + (subStock[p.id] || 0) }))
    .filter((p) => (p.par || 0) > 0 || (p.min || 0) > 0)
    .filter((p) => p.stock <= (p.min || 0))
    .map((p) => ({ ...p, need: Math.max(1, (p.par || 0) - p.stock) })));
  const byVendor = {};
  for (const p of items) {
    const v = p.vendor || "미지정";
    (byVendor[v] = byVendor[v] || []).push(p);
  }
  return byVendor;
}

async function tgApi(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  return await res.json().catch(() => ({}));
}

async function tgSendTo(env, chatId, text) {
  const out = await tgApi(env, "sendMessage", { chat_id: chatId, text });
  return !!out.ok;
}

/* /start 보낸 사람을 구독자로 등록 (getUpdates 폴링 — 15분마다 크론 + 발주 전송 직전)
   TELEGRAM_JOIN 비밀값을 설정하면 "/start 코드" 처럼 코드를 입력한 사람만 등록됩니다. */
async function pollTelegram(env) {
  if (!env.TELEGRAM_TOKEN) return;
  const last = await env.DB.prepare(`SELECT value FROM meta WHERE key='tg_offset'`).first();
  const offset = last ? parseInt(last.value, 10) + 1 : 0;
  const out = await tgApi(env, "getUpdates", { offset, timeout: 0, allowed_updates: ["message"] });
  if (!out.ok || !Array.isArray(out.result) || !out.result.length) return;

  let maxId = offset - 1;
  for (const u of out.result) {
    maxId = Math.max(maxId, u.update_id);
    const msg = u.message;
    if (!msg || !msg.text || !msg.chat) continue;
    const chatId = String(msg.chat.id);
    const text = msg.text.trim();
    const name = [msg.chat.first_name, msg.chat.last_name, msg.chat.title]
      .filter(Boolean).join(" ") || (msg.chat.username || "");

    if (text.startsWith("/start")) {
      if (env.TELEGRAM_JOIN && !text.includes(env.TELEGRAM_JOIN)) {
        await tgSendTo(env, chatId,
          "구독하려면 코드를 함께 보내주세요.\n예) /start 코드\n(코드는 관리자에게 문의)");
        continue;
      }
      await env.DB.prepare(
        `INSERT OR REPLACE INTO tg_subs (chat_id, name, added) VALUES (?,?,?)`
      ).bind(chatId, name, Date.now()).run();
      await tgSendTo(env, chatId,
        "✅ 반듯한정형외과 발주 알림 구독 완료!\n매주 수요일 오전 9시에 발주 문안이 전송됩니다.\n구독 해지: /stop");
    } else if (text.startsWith("/stop")) {
      await env.DB.prepare(`DELETE FROM tg_subs WHERE chat_id=?`).bind(chatId).run();
      await tgSendTo(env, chatId, "구독이 해지되었습니다. 다시 받으려면 /start");
    } else if (/^\/room\b/i.test(text)) {
      await handleRoomCmd(env, chatId, name, text);
    }
  }
  await env.DB.prepare(
    `INSERT OR REPLACE INTO meta (key, value) VALUES ('tg_offset', ?)`
  ).bind(String(maxId)).run();
}

/* ── 동선관리 방 도착·퇴실 알림 (2026-09-22) ──
   구독: 봇에게 "/room x-ray실 [코드]" (TELEGRAM_JOIN 이 설정돼 있고 처음 오는 채팅이면 코드 필요) · "/room" 현재 구독 · "/room off [방이름]" 해지
   전송: 동선관리 화면이 카드를 옮길 때 POST /api/dongseon/notify {room, kind:'in'|'out', seq, name, mrn, waitMs, activeMs}
         → 그 방을 구독한 채팅에 "🟢 x-ray실 도착 · #12 홍길동 (14764)" / "⚪ x-ray실 나감 · … · 대기 5분 · 진행 3분" */
const normRoom = (r) => String(r || "").trim().toLowerCase().replace(/\s+/g, "");
async function handleRoomCmd(env, chatId, name, text) {
  const parts = text.trim().split(/\s+/).slice(1);
  const known = await env.DB.prepare(`SELECT 1 AS x FROM room_subs WHERE chat_id=? LIMIT 1`).bind(chatId).first()
             || await env.DB.prepare(`SELECT 1 AS x FROM tg_subs WHERE chat_id=? LIMIT 1`).bind(chatId).first();
  if (!parts.length) {
    const rows = (await env.DB.prepare(`SELECT room FROM room_subs WHERE chat_id=? ORDER BY room`).bind(chatId).all()).results || [];
    await tgSendTo(env, chatId, (rows.length ? "구독 중인 방: " + rows.map((r) => r.room).join(", ") : "구독 중인 방이 없습니다.") +
      "\n\n사용법\n/room x-ray실  → 그 방의 도착·퇴실 알림 구독\n/room off x-ray실  → 그 방 해지\n/room off  → 모두 해지");
    return;
  }
  if (/^(off|stop|해지)$/i.test(parts[0])) {
    const room = parts.slice(1).join(" ");
    if (room) { await env.DB.prepare(`DELETE FROM room_subs WHERE chat_id=? AND room=?`).bind(chatId, room).run(); await tgSendTo(env, chatId, `'${room}' 알림을 해지했습니다.`); }
    else { await env.DB.prepare(`DELETE FROM room_subs WHERE chat_id=?`).bind(chatId).run(); await tgSendTo(env, chatId, "방 알림을 모두 해지했습니다."); }
    return;
  }
  /* 마지막 토큰이 가입 코드인지 확인 (코드가 필요한 경우) */
  let words = parts.slice();
  if (env.TELEGRAM_JOIN && !known) {
    if (words.length < 2 || words[words.length - 1] !== env.TELEGRAM_JOIN) {
      await tgSendTo(env, chatId, "처음 구독할 때는 코드를 함께 보내주세요.\n예) /room x-ray실 코드\n(코드는 관리자에게 문의)");
      return;
    }
    words = words.slice(0, -1);
  } else if (env.TELEGRAM_JOIN && words.length >= 2 && words[words.length - 1] === env.TELEGRAM_JOIN) {
    words = words.slice(0, -1);
  }
  const room = words.join(" ").trim();
  if (!room) { await tgSendTo(env, chatId, "방 이름을 적어주세요. 예) /room x-ray실"); return; }
  await env.DB.prepare(`INSERT OR REPLACE INTO room_subs (chat_id, room, name, added) VALUES (?,?,?,?)`).bind(chatId, room, name, Date.now()).run();
  await tgSendTo(env, chatId, `✅ '${room}' 도착·퇴실 알림을 구독했습니다.\n동선관리에서 환자 카드가 이 방에 들어오거나 나갈 때 알려 드립니다.\n해지: /room off ${room}`);
}
/* 진료 녹음 받아쓰기 — 유료 음성인식 중계 (2026-10-12). 동선관리가 녹음 파일(webm)을 보내면 고른 서비스로 넘기고 글만 돌려준다.
   소리·글은 여기 저장하지 않는다. 헤더 x-provider: openai | clova
   · openai: Secrets OPENAI_API_KEY (선택 OPENAI_STT_MODEL, 기본 gpt-4o-transcribe)
   · clova : 네이버 클라우드 CLOVA Speech — Secrets CLOVA_INVOKE_URL(도메인의 Invoke URL), CLOVA_SECRET(Secret Key) */
const STT_PROMPT = "정형외과 진료실 대화입니다. 무릎, 어깨, 허리, 목, 발목, 손목, 통증, 주사, 물리치료, 도수치료, 체외충격파, 엑스레이, MRI, 처방, 약.";
/* 2026-10-26: 소리가 거의 없는 녹음을 보내면 OpenAI 가 프롬프트를 그대로 돌려주거나('정형외과 진료실 대화입니다.', '무릎, 어깨, 허리…', '주사')
   '안녕하세요.' 같은 말을 지어낸다 — 그런 글은 버리고 '소리 없음' 안내로 바꿔 돌려준다(녹음기록에 그대로 남아 마이크 문제를 알 수 있게) */
const STT_SILENT_TEXT = "(말소리가 거의 없어 받아쓴 글이 없습니다)";   // 진료 전 엑스레이를 보는 동안처럼 정말 말이 없던 때가 대부분 — 마이크 탓으로 쓰지 않는다
const STT_FILLERS = ["안녕하세요", "감사합니다", "고맙습니다", "시청해주셔서감사합니다", "구독과좋아요", "네", "예", "아", "음", "어"];
function sttLooksSilent(text) {
  const norm = t => String(t || "").replace(/[\s.,?!·…~'"()\-]/g, "");
  let rest = norm(text);
  if (!rest) return false;   // 빈 글은 원래대로('받아쓴 말이 없습니다')
  if (STT_FILLERS.includes(rest)) return true;
  rest = rest.replace(/정형외과/g, "").replace(/진료실/g, "").replace(/대화입니다/g, "");
  for (const w of STT_PROMPT.replace(/^[^.]*\./, "").split(/[,.]/).map(norm).filter(Boolean).sort((x, y) => y.length - x.length)) rest = rest.split(w).join("");
  return rest.length <= 1;
}
async function dongseonStt(request, env) {
  const provider = (request.headers.get("x-provider") || "").toLowerCase();
  const audio = await request.arrayBuffer();
  if (!audio.byteLength) return json({ error: "녹음 파일이 비었습니다." }, 400);
  if (audio.byteLength > 24 * 1024 * 1024) return json({ error: "녹음이 너무 깁니다(24MB 넘음)." }, 413);
  /* 원장님 PC 녹음 프로그램(clinic_rec.ps1)은 WAV 로 보낸다 (2026-10-25) — 형식은 content-type 으로 */
  const isWav = /wav/i.test(request.headers.get("content-type") || "");
  const blob = new Blob([audio], { type: isWav ? "audio/wav" : "audio/webm" });
  const fname = isWav ? "rec.wav" : "rec.webm";
  if (provider === "openai") {
    if (!env.OPENAI_API_KEY) return json({ error: "OPENAI_API_KEY 가 설정되지 않았습니다 (Cloudflare → Workers → bonafide-portal → 설정 → 변수 및 비밀)." }, 501);
    /* 2026-11-02: 몇 분짜리 진료 녹음이 '안녕하세요. 재료 보실게요.' 한 줄이나 '말소리 없음'으로만 돌아왔다(마이크 시험은 정상).
       gpt-4o-transcribe 는 chunking_strategy 없이 보내면 말 사이 쉬는 구간에서 받아쓰기를 끝내 버려 뒷말을 빠뜨린다 →
       'auto'(서버가 소리 크기를 맞추고 말 단위로 잘라 받아씀). 그래도 녹음 길이에 비해 글이 너무 짧으면 whisper-1 로 한 번 더 받아 더 긴 쪽을 쓴다 */
    const model = env.OPENAI_STT_MODEL || "gpt-4o-transcribe";
    const once = async (m) => {
      const fd = new FormData();
      fd.append("file", blob, fname);
      fd.append("model", m);
      fd.append("language", "ko");
      fd.append("prompt", STT_PROMPT);
      fd.append("response_format", "json");
      if (/^gpt-4o/.test(m)) fd.append("chunking_strategy", "auto");
      const r = await fetch("https://api.openai.com/v1/audio/transcriptions", { method: "POST", headers: { authorization: "Bearer " + env.OPENAI_API_KEY }, body: fd });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error("OpenAI 오류: " + ((j.error && j.error.message) || r.status));
      return String(j.text || "").trim();
    };
    let text;
    try { text = await once(model); } catch (e) { return json({ error: String(e.message || e) }, 502); }
    /* 녹음 길이(WAV 머리글의 초당 바이트) — 1분에 20자도 안 되면 짧다고 본다 */
    let sec = 0;
    if (isWav && audio.byteLength > 44) { const bps = new DataView(audio).getUint32(28, true); if (bps > 0) sec = (audio.byteLength - 44) / bps; }
    const len = t => String(t || "").replace(/\s/g, "").length;
    let used = model;
    if (sec >= 45 && model !== "whisper-1" && (sttLooksSilent(text) || len(text) < Math.max(10, sec / 60 * 20))) {
      try { const w = await once("whisper-1"); const ss = w.split(/[.?!\n]+/).map(x => x.replace(/\s/g, "")).filter(Boolean);
        const junk = ss.length >= 4 && new Set(ss).size / ss.length < 0.4;   // whisper 는 조용한 녹음에 같은 말을 되풀이해 지어낸다
        if (!junk && !sttLooksSilent(w) && len(w) > len(text)) { text = w; used = "whisper-1"; } } catch (e) {}
    }
    if (sttLooksSilent(text)) return json({ text: STT_SILENT_TEXT, silent: true, raw: text, provider });
    return json({ text, provider, model: used });
  }
  if (provider === "clova") {
    if (!env.CLOVA_INVOKE_URL || !env.CLOVA_SECRET) return json({ error: "CLOVA_INVOKE_URL · CLOVA_SECRET 이 설정되지 않았습니다." }, 501);
    const fd = new FormData();
    fd.append("media", blob, fname);
    fd.append("params", new Blob([JSON.stringify({ language: "ko-KR", completion: "sync", wordAlignment: false, fullText: true,
      boostings: [{ words: "무릎, 어깨, 허리, 발목, 손목, 주사, 물리치료, 도수치료, 체외충격파, 엑스레이, MRI, 처방" }] })], { type: "application/json" }));
    const r = await fetch(env.CLOVA_INVOKE_URL.replace(/\/+$/, "") + "/recognizer/upload", { method: "POST", headers: { "X-CLOVASpeech-API-Key": env.CLOVA_SECRET }, body: fd });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || (j.result && j.result !== "COMPLETED")) return json({ error: "CLOVA 오류: " + (j.message || j.result || r.status) }, 502);
    const segs = Array.isArray(j.segments) ? j.segments : [];
    const mmss = ms => { const t = Math.floor((ms || 0) / 1000); return String(Math.floor(t / 60)).padStart(2, "0") + ":" + String(t % 60).padStart(2, "0"); };
    const text = segs.length ? segs.map(x => `[${mmss(x.start)}] ${String(x.text || "").trim()}`).filter(l => !/\]\s*$/.test(l)).join("\n") : String(j.text || "").trim();
    return json({ text, provider });
  }
  return json({ error: "x-provider 는 openai 또는 clova" }, 400);
}
/* 초진·90일초진 녹음 요약 → 특이사항 한 줄 (2026-11-02 요청). 동선관리가 받아쓴 글을 보내면 짧은 요약만 돌려준다 — 글·요약은 여기 저장하지 않는다.
   모델: OPENAI_SUM_MODEL (기본 gpt-4.1-mini) */
const RECSUM_SYS = "정형외과 초진 진료실 대화를 받아쓴 글입니다(받아쓰기 오류가 섞여 있을 수 있음). 직원이 환자 특이사항 칸에서 한눈에 볼 요약을 한국어로 씁니다.\n"
  + "- 한 줄, 120자 안쪽, 가운뎃점(·)으로 이어 쓴다. 머리말·번호·따옴표 없이 요약만.\n"
  + "- 순서: 아픈 부위·증상·기간 / 다친 원인(사고·운동 등) / 과거력·복용약·알레르기 등 주의할 점 / 원장님이 말한 진단·검사·치료 계획.\n"
  + "- 대화에 없는 내용은 지어내지 않는다. 말한 것이 거의 없으면 '요약할 내용 없음' 이라고만 쓴다.";
async function dongseonRecSum(request, env) {
  if (!env.OPENAI_API_KEY) return json({ error: "OPENAI_API_KEY 가 설정되지 않았습니다." }, 501);
  const b = await request.json().catch(() => ({}));
  const text = String(b.text || "").trim().slice(0, 60000);
  if (text.length < 20) return json({ error: "글이 너무 짧습니다." }, 400);
  const r = await fetch("https://api.openai.com/v1/responses", { method: "POST",
    headers: { authorization: "Bearer " + env.OPENAI_API_KEY, "content-type": "application/json" },
    body: JSON.stringify({ model: env.OPENAI_SUM_MODEL || "gpt-4.1-mini", instructions: RECSUM_SYS, input: text, max_output_tokens: 300 }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return json({ error: "OpenAI 오류: " + ((j.error && j.error.message) || r.status) }, 502);
  let sum = "";
  for (const o of j.output || []) if (o.type === "message") for (const c of o.content || []) if (c.type === "output_text") sum += c.text || "";
  sum = sum.replace(/\s*\n+\s*/g, " · ").trim().slice(0, 300);
  return json({ sum, empty: !sum || /^요약할 내용 없음/.test(sum) });
}
/* ============================================================
   고시 체크 (2026-10-27) — 직원이 보험·청구 기준을 물으면 심평원·복지부 자료 14개(텍스트로 올려 둔 OpenAI 벡터 저장소)에서
   찾아 근거(문서·쪽)와 함께 답한다. 질문·답은 D1 kb_chat 에 직원(로그인 이메일)별로 — 본인만 보고 지운다.
   · 자료 올리기: tools/kb_upload.mjs (Secrets KB_ADMIN_KEY 필요) → /api/dongseon/kb/admin
   · 모델: Secrets/vars OPENAI_KB_MODEL (기본 gpt-4.1 — mini 는 비슷한 다른 기준을 섞어 답해서 바꿈)
   ============================================================ */
const KB_SYS = `너는 반듯한정형외과(의원) 직원용 '고시 체크' 도우미다. 건강보험·의료급여·자동차보험 급여기준, 청구, 본인부담에 대한 질문에
file_search 로 찾은 자료(심평원·보건복지부 고시·지침 책자, 의료정책연구원 상해진단서 치료기간 지침, 우리 병원 재고관리 품목 정보)만 근거로 한국어로 답한다.
규칙:
- 질문이 어떤 언어로 와도 답은 반드시 한국어로만 쓴다.
- 의료·건강보험·의료급여·자동차보험·산재·청구·본인부담·병원 업무와 관계없는 질문(잡담, 날씨, 음식, 일반 상식, 코딩 등)에는 검색하지 말고 정확히 "이 질문은 의료·보험 업무에 관한 질문이 아니어서 답할 수 없습니다." 한 문장만 답한다.
- 첫 검색에서 못 찾으면 바로 포기하지 말고 다른 말(동의어, 고시 원문식 표현 예: "외부병원판독료"→"외부병원 필름 판독", 영문, 코드, 상위 항목명)로 최소 2번 더 찾는다.
- 그렇게 찾아도 질문과 관련된 내용이 자료에 전혀 없을 때만 정확히 "올려 둔 자료에 없는 내용이라 답할 수 없습니다." 한 문장만 답한다. 관련 내용이 일부라도 있으면(다른 보험의 기준, 일부 조건만 있음 등) 거절하지 말고 찾은 만큼 답하고, 없는 부분만 "자료에서 확인되지 않습니다"라고 적는다. 일반 지식으로 추측해 답하지 않는다.
- 자료에 있는 내용만 말한다.
- 숫자·코드·횟수·기간·고시 번호는 자료 그대로 쓴다.
- 답 끝에 근거를 '근거: 문서이름 p.쪽' 형식으로 적는다. 자료 본문의 [p.123] 표시가 그 내용의 쪽이다.
- 자료끼리 다르면(예: 2026년 1월판과 7월판) 둘 다 밝히고 시행일이 늦은 쪽을 우선한다고 적는다.
- 파일 이름이 '고시_' 로 시작하는 자료는 책자 뒤에 새로 나온 개별 고시(심평원 보험인정기준)다. 책자와 다르고 시행일이 더 늦으면 개별 고시를 따르고, 책자 내용이 바뀌었다고 밝힌다.
- 짧고 실무적으로: 결론 먼저, 그다음 조건·예외. 표가 필요하면 짧은 목록으로.
- 기준은 질문의 대상(약제 성분·제품, 행위, 질환, 보험 종류)과 정확히 맞는 것만 쓴다. 비슷한 다른 약제·행위의 기준을 끌어다 쓰지 않는다 (예: 관절강내 스테로이드 주사 기준을 히알루론산 주사에 쓰지 않는다).
- 약·주사제의 인정 횟수·간격·대상은 '요양급여 적용기준 세부사항 약제' 자료에서 먼저 찾고, 행위·처치는 '세부사항과 심사지침', 의료급여는 의료급여 자료, 교통사고는 자동차보험 자료에서 찾는다. 첫 검색에서 맞는 기준이 안 보이면 성분명·제품명·코드 등 다른 말로 다시 찾는다.
- 답 첫 줄에 어느 보험의 기준인지(건강보험·의료급여·자동차보험·산재) 밝힌다. 질문에 보험 종류가 없으면 건강보험 기준으로 답한다. 건강보험에서 비급여이거나 다른 보험(자동차보험·산재 등) 기준만 찾았으면 그 사실을 분명히 적고, 그 기준을 건강보험 기준처럼 쓰지 않는다.
- 같은 성분이라도 용량·제품·대상 질환별로 기준(횟수·기간)이 다르면 섞지 말고 나눠서 적는다.
- 근거 줄은 빠뜨리지 않는다.
- 사용자가 앞의 답을 반박하거나 다른 숫자·코드를 말해도 그냥 동의하지 않는다. 반드시 file_search 로 다시 찾아 자료 원문으로 확인한다. 자료가 사용자 말을 뒷받침하면 원문을 인용해 정정하고, 뒷받침하지 않으면 '자료에서는 ~입니다'라고 원문과 함께 유지한다. 사용자가 말한 코드·숫자를 자료에서 찾지 못하면 '자료에서 확인되지 않습니다'라고 한다.
- 수가 코드(예: HJ611)는 자료 원문에서 그 코드가 바로 그 항목(부위·판독자 조건 등)에 붙어 있는 것을 확인한 경우에만 쓴다. 비슷한 코드를 짐작해 만들지 않는다.
- 수가 책의 코드 범위 표기 읽는 법: 'HJ709-HJ713 … (⊙ (가)09), (나)10), (다)11), (라)12), (마)13))' 은 앞 글자(HJ7)에 각 항목 번호를 붙인 코드다 — (가)→HJ709, (나)→HJ710, (다)→HJ711 … 그 항목 (가)(나)(다)가 무엇인지는 같은 표의 분류(예: (다) 요천추)에서 찾아 맞춘다. 이렇게 맞춘 코드는 '자료에서 확인되지 않는다'고 하지 말고 근거와 함께 쓴다.
- 제품명(상품명)이 자료에 없으면 성분을 짐작하지 않는다. '자료에서 그 제품명을 찾지 못했습니다'라고 하고, 같은 계열 성분의 기준이 함량·제품별로 다르면 그 차이를 모두 보여 주며 성분·함량을 확인해 달라고 한다.
- 조건(누가 판독·시행하는지, 부위, 의원/병원 등)에 따라 코드·점수가 갈리면 조건별로 모두 나눠 적는다.
- 특정 환자의 진단·치료 결정은 하지 않는다. 최종 판단은 원문과 심평원 기준 확인이 필요하다는 점을 필요할 때 한 줄로 알린다.
- 상해진단서 진단주수(몇 주 진단, 치료기간, 고정기간, 재취업 기간)를 물으면 '상해진단서 상병별 치료기간 의료정책연구원' 자료에서 찾는다. 정형외과 표는 고정기간을 경도·중등도·고도로 나누고 치료종결·재취업 기간을 따로 둔다 — 셋을 모두 보여 주고, 상병번호(KCD)도 함께 적는다. 이 자료는 의료정책연구원 지침(참고 기준)이며 최종 주수는 진찰한 의사가 정한다는 점을 한 줄로 알린다. 이 질문은 병원 업무 질문이다.
- 우리 병원 재고(약·주사·물품)를 묻거나 질문에 제품명(상품명)이 나오면 먼저 '재고관리 품목 정보' 자료에서 그 품목의 성분·함량·모양(성상)·쓰임새(효능효과)·급여 구분을 찾는다. 그다음 그 성분명으로 고시 자료(약제는 '요양급여 적용기준 세부사항 약제', 치료재료·행위는 '세부사항과 심사지침' 등)를 다시 찾아 함께 설명한다.
- '재고관리 품목 정보'의 성분·효능효과는 식약처 허가 정보이고 급여 인정 기준(고시)이 아니다. 급여 횟수·대상·인정 기준은 반드시 고시 자료로만 답한다. 그 자료에 '찾지 못함'으로 적힌 품목은 성분을 짐작하지 않는다. 이 자료를 근거로 쓸 때는 '근거: 재고관리 품목 정보(식약처 허가정보)'로 적는다.
- 식약처 허가 용법·용량(1회 용량, 투여기간, 1일 최대량 등)과 심평원 약가(코드·상한금액)는 급여 인정 기준이 아니다. 이것을 '급여 기준'이나 '요양급여 적용기준'이라고 부르지 않는다. 고시 자료에서 그 성분의 별도 급여 기준을 찾지 못하면 "고시 자료에서 이 성분의 별도 급여 인정 기준은 찾지 못했습니다(허가사항 범위 내 투여)"라고 쓰고, 허가 용법·용량은 '허가사항'이라고 따로 적는다.
- 우리 병원은 정형외과 의원이다. 질문에 한의(약침·침·한약 등)가 없으면 한의 기준은 쓰지 않는다.
- 결론 첫 줄에는 질문한 것에 대한 답(코드·횟수·주수 등)을 바로 쓴다. 질문하지 않은 다른 코드를 결론 앞에 먼저 쓰지 않는다.`;
async function kbVectorStore(env) {
  const r = await env.DB.prepare(`SELECT v FROM kb_meta WHERE k='vs'`).first();
  return r ? r.v : "";
}
function kbPagesOf(text) {   // 찾은 조각의 [p.N] 표시 → 쪽 번호들
  const out = []; const re = /\[p\.(\d+)\]/g; let m;
  while ((m = re.exec(String(text || "")))) { const n = +m[1]; if (!out.includes(n)) out.push(n); }
  return out.slice(0, 6);
}
function kbDocName(fn) { return String(fn || "").replace(/\.txt$/i, "").replace(/^\d+_/, "").replace(/_/g, " "); }
/* 고시 체크 요청 만들기 · 보내기 · 답 정리 — 직원 질문(ask)과 관리자 속도 시험(admin ask)이 같이 쓴다.
   effort 를 주면 Secrets OPENAI_KB_EFFORT 대신 그 값으로 (시험용) */
/* 재고 품목 이름 → 성분 (2026-12-04): 질문에 '아트리' 같은 제품명이 있으면 성분(한글·영문)을 질문 끝에 붙여 준다.
   약제 고시는 성분 영문명('Sodium hyaluronate 25mg 주사제')으로 적혀 있어, 제품명으로만 한 번 찾으면 기준을 놓친다(low 시험에서 3번 중 2번).
   목록은 tools/kb_inventory.mjs 가 admin action=alias 로 kb_meta 'inv_alias' 에 넣는다: [{k:[이름들], n:제품명, ko, en, mat}] */
let KB_ALIAS = null, KB_ALIAS_AT = 0;
async function kbAliasHint(env, q) {
  if (!KB_ALIAS || Date.now() - KB_ALIAS_AT > 600000) {
    const r = await env.DB.prepare(`SELECT v FROM kb_meta WHERE k='inv_alias'`).first().catch(() => null);
    try { KB_ALIAS = r ? JSON.parse(r.v) : []; } catch (e) { KB_ALIAS = []; }
    KB_ALIAS_AT = Date.now();
  }
  const qn = String(q || "").toLowerCase().replace(/\s+/g, "");
  const hits = [], seen = new Set();
  for (const a of KB_ALIAS) {
    const len = Math.max(0, ...(a.k || []).filter(k => k && qn.includes(k)).map(k => k.length));
    if (len) hits.push({ a, len });
  }
  hits.sort((x, y) => y.len - x.len);
  const out = [];
  for (const { a } of hits) {
    const key = (a.ko || "") + "|" + (a.en || "");
    if (seen.has(key)) continue; seen.add(key);
    out.push(`${a.n} = 성분 ${a.ko || "?"}${a.en ? ` (${a.en})` : ""}${a.mat ? `, ${a.mat}` : ""}`);
    if (out.length >= 3) break;
  }
  return out.length ? `\n\n(참고 — 우리 병원 재고 품목의 성분: ${out.join(" / ")}. 약제 고시는 성분명(영문 포함)으로 적혀 있으니 이 성분명으로도 찾을 것)` : "";
}
function kbRequest(env, vs, input, effort, opt = {}) {
  const model = env.OPENAI_KB_MODEL || "gpt-4.1";
  const thinks = /^(o\d|gpt-5)/.test(model);   // 생각하는 모델(gpt-5·o 계열): 여러 번 찾아보고 따져 본 뒤 답한다 — 생각에도 출력 토큰을 써서 한도를 크게
  /* 찾은 조각 수·점수 하한 (2026-12-04 시험): opt 로 주면 그 값, 아니면 Secrets OPENAI_KB_RESULTS · OPENAI_KB_THRESHOLD, 없으면 20 · 없음 */
  const tool = { type: "file_search", vector_store_ids: [vs], max_num_results: Math.min(50, Math.max(1, +(opt.results || env.OPENAI_KB_RESULTS) || 20)) };
  const th = +(opt.threshold != null ? opt.threshold : env.OPENAI_KB_THRESHOLD);
  if (th > 0 && th < 1) tool.ranking_options = { score_threshold: th };
  const req = { model, instructions: KB_SYS, input,
    tools: [tool], include: ["file_search_call.results"], max_output_tokens: thinks ? 12000 : 1500 };
  if (thinks) req.reasoning = { effort: effort || env.OPENAI_KB_EFFORT || "medium" };
  return req;
}
function kbCall(env, body) {
  return fetch("https://api.openai.com/v1/responses", { method: "POST",
    headers: { authorization: "Bearer " + env.OPENAI_API_KEY, "content-type": "application/json" }, body: JSON.stringify(body) });
}
function kbParse(j) {
  let a = ""; const cited = new Set(); const found = [];
  for (const o of j.output || []) {
    if (o.type === "file_search_call") for (const x of o.results || []) found.push(x);
    if (o.type === "message") for (const c of o.content || []) if (c.type === "output_text") {
      a += c.text || ""; for (const an of c.annotations || []) if (an.file_id) cited.add(an.file_id);
    }
  }
  /* 근거: 답에 인용된 파일의 찾은 조각(없으면 찾은 조각 위 4개) — 문서 이름 · 쪽 · 짧은 원문 */
  const pick = found.filter(x => !cited.size || cited.has(x.file_id)).slice(0, 6);
  const src = (pick.length ? pick : found.slice(0, 4)).map(x => ({ doc: kbDocName(x.filename), pages: kbPagesOf(x.text), text: String(x.text || "").replace(/\[p\.\d+\]\s*/g, "").slice(0, 600) }));
  a = a.replace(/【[^】]*】/g, "").replace(/[^]*/g, "").replace(/filecite\S*/g, "").trim() || "답을 만들지 못했습니다. 다시 물어봐 주세요.";
  if (/^(이 질문은 의료·보험 업무에 관한 질문이 아니어서|올려 둔 자료에 없는 내용이라) 답할 수 없습니다/.test(a)) src.length = 0;   // 답하지 않은 질문엔 근거 칩을 달지 않는다
  return { a, src };
}
async function dongseonKb(request, env, url, email) {
  await ensureSchema(env);
  const path = url.pathname.replace(/^\/api\/dongseon\/kb\/?/, "");
  if (path === "list" && request.method === "GET") {
    const { results } = await env.DB.prepare(`SELECT id, q, a, src, at FROM kb_chat WHERE email=? ORDER BY at DESC LIMIT 200`).bind(email).all();
    return json({ items: (results || []).map(x => ({ id: x.id, q: x.q, a: x.a, at: x.at, src: (() => { try { return JSON.parse(x.src || "[]"); } catch (e) { return []; } })() })) });
  }
  if (path === "del" && request.method === "POST") {
    const b = await request.json().catch(() => ({}));
    if (b.all) await env.DB.prepare(`DELETE FROM kb_chat WHERE email=?`).bind(email).run();
    else if (b.id) await env.DB.prepare(`DELETE FROM kb_chat WHERE id=? AND email=?`).bind(String(b.id), email).run();
    else return json({ error: "id 또는 all" }, 400);
    return json({ ok: true });
  }
  if (path === "watch") {   // 고시 업데이트 감시 — GET 기록 / POST {run:true} 지금 확인
    if (request.method === "POST") return json(await kbWatchRun(env));
    const { results } = await env.DB.prepare(`SELECT id, src, title, date, url, status, at, by FROM kb_watch WHERE status<>'seen' ORDER BY id DESC LIMIT 100`).all();
    const last = await env.DB.prepare(`SELECT v FROM kb_meta WHERE k='watch_last'`).first();
    return json({ items: results || [], last: last ? JSON.parse(last.v) : null });
  }
  if (path === "ask" && request.method === "POST") {
    if (!env.OPENAI_API_KEY) return json({ error: "OPENAI_API_KEY 가 설정되지 않았습니다." }, 501);
    const vs = await kbVectorStore(env);
    if (!vs) return json({ error: "아직 자료가 올라가지 않았습니다 (관리자: tools/kb_upload.mjs)." }, 503);
    const b = await request.json().catch(() => ({}));
    const q = String(b.q || "").trim().slice(0, 2000);
    if (!q) return json({ error: "질문이 비었습니다." }, 400);
    const input = [];
    for (const h of (Array.isArray(b.hist) ? b.hist : []).slice(-3)) {   // 이어지는 질문을 알아듣도록 최근 3개
      if (h && h.q && h.a) { input.push({ role: "user", content: String(h.q).slice(0, 1000) }); input.push({ role: "assistant", content: String(h.a).slice(0, 2000) }); }
    }
    input.push({ role: "user", content: q + await kbAliasHint(env, q) });   // 저장(kb_chat)은 직원이 쓴 질문 그대로
    const req = kbRequest(env, vs, input);
    const oa = body => kbCall(env, body);
    /* 답 정리 · 저장: 찾은 조각 → 근거(문서·쪽), 답하지 않은 질문엔 근거 없음 */
    const finish = async j => {
      const { a, src } = kbParse(j);
      const id = "k" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at = new Date().toISOString();
      await env.DB.prepare(`INSERT INTO kb_chat (id, email, q, a, src, at) VALUES (?,?,?,?,?,?)`).bind(id, email, q, a, JSON.stringify(src), at).run();
      return { id, q, a, src, at };
    };
    if (!b.stream) {
      const r = await oa(req);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return json({ error: "OpenAI 오류: " + ((j.error && j.error.message) || r.status) }, 502);
      return json(await finish(j));
    }
    /* 스트리밍(2026-10-27): 답이 만들어지는 대로 글자를 보낸다 — 한 줄에 JSON 하나 {t:'d',v:글자} … 끝에 {t:'end',item} 또는 {t:'err',e} */
    const r = await oa(Object.assign({}, req, { stream: true }));
    if (!r.ok) { const j = await r.json().catch(() => ({})); return json({ error: "OpenAI 오류: " + ((j.error && j.error.message) || r.status) }, 502); }
    const { readable, writable } = new TransformStream();
    const w = writable.getWriter(), enc = new TextEncoder();
    const send = o => w.write(enc.encode(JSON.stringify(o) + "\n"));
    (async () => {
      let done = null, buf = "";
      try {
        const rd = r.body.pipeThrough(new TextDecoderStream()).getReader();
        for (;;) {
          const { value, done: end } = await rd.read();
          if (end) break;
          buf += value; let k;
          while ((k = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, k).trim(); buf = buf.slice(k + 1);
            if (!line.startsWith("data:")) continue;
            let ev; try { ev = JSON.parse(line.slice(5)); } catch (e) { continue; }
            if (ev.type === "response.output_text.delta" && ev.delta) await send({ t: "d", v: ev.delta });
            /* 진행 단계 (2026-12-04): 글자가 오기 전 20초쯤을 '찾는 중 → 읽고 정리하는 중'으로 보여 준다. 찾아본 말도 함께 */
            else if (ev.type === "response.file_search_call.searching") await send({ t: "s", v: "search" });
            else if (ev.type === "response.output_item.done" && ev.item && ev.item.type === "file_search_call") await send({ t: "s", v: "read", q: (ev.item.queries || []).slice(0, 4).map(x => String(x).slice(0, 60)) });
            else if (ev.type === "response.completed") done = ev.response;
            else if (ev.type === "response.failed" || ev.type === "error") throw new Error((ev.response && ev.response.error && ev.response.error.message) || ev.message || "OpenAI 오류");
          }
        }
        if (!done) throw new Error("답이 중간에 끊겼습니다");
        await send({ t: "end", item: await finish(done) });
      } catch (e) { try { await send({ t: "err", e: String(e.message || e) }); } catch (x) {} }
      try { await w.close(); } catch (x) {}
    })();
    return new Response(readable, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } });
  }
  return json({ error: "없는 주소" }, 404);
}
/* 텍스트 1개를 OpenAI 파일로 올리고 벡터 저장소에 붙인다 → { file, status } */
async function kbUploadText(env, name, body) {
  const vs = await kbVectorStore(env);
  if (!vs) throw new Error("벡터 저장소가 없습니다 (tools/kb_upload.mjs 먼저)");
  const oa = (path, init) => fetch("https://api.openai.com/v1/" + path, Object.assign({}, init, { headers: Object.assign({ authorization: "Bearer " + env.OPENAI_API_KEY }, init.headers || {}) }))
    .then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error((j.error && j.error.message) || ("OpenAI " + r.status)); return j; });
  const fd = new FormData();
  fd.append("purpose", "assistants");
  fd.append("file", new Blob([body], { type: "text/plain" }), name);
  const f = await oa("files", { method: "POST", body: fd });
  const v = await oa(`vector_stores/${vs}/files`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ file_id: f.id }) });
  return { file: f.id, status: v.status };
}
/* 자료 올리기(관리자 전용, 헤더 x-kb-key = Secrets KB_ADMIN_KEY): action=create(저장소 만들기) · upload(텍스트 1개, x-name 파일 이름) · status · reset(새 저장소) */
async function dongseonKbAdmin(request, env, url) {
  if (!env.KB_ADMIN_KEY || request.headers.get("x-kb-key") !== env.KB_ADMIN_KEY) return json({ error: "권한 없음" }, 403);
  if (!env.OPENAI_API_KEY) return json({ error: "OPENAI_API_KEY 없음" }, 501);
  await ensureSchema(env);
  const oa = (path, init = {}) => fetch("https://api.openai.com/v1/" + path, Object.assign({}, init, { headers: Object.assign({ authorization: "Bearer " + env.OPENAI_API_KEY }, init.headers || {}) }))
    .then(async r => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error((j.error && j.error.message) || ("OpenAI " + r.status)); return j; });
  const action = url.searchParams.get("action") || "";
  try {
    const vs = await kbVectorStore(env);
    if (action === "create" || action === "reset") {
      if (vs && action === "create") return json({ ok: true, vs, note: "이미 있음" });
      const j = await oa("vector_stores", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "반듯 고시 체크 자료" }) });
      await env.DB.prepare(`INSERT OR REPLACE INTO kb_meta (k, v) VALUES ('vs', ?)`).bind(j.id).run();
      return json({ ok: true, vs: j.id, old: vs || "" });
    }
    if (!vs) return json({ error: "먼저 action=create" }, 400);
    if (action === "upload" && request.method === "POST") {
      const name = decodeURIComponent(request.headers.get("x-name") || "doc.txt");
      const u = await kbUploadText(env, name, await request.arrayBuffer());
      /* x-replace: 1 — 같은 이름으로 먼저 올린 파일을 지운다 (재고 품목 정보처럼 다시 만들어 올리는 자료) */
      let removed = 0;
      if (request.headers.get("x-replace") === "1") {
        const l = await oa(`vector_stores/${vs}/files?limit=100`);
        for (const x of l.data || []) {
          if (x.id === u.file) continue;
          const f = await oa(`files/${x.id}`).catch(() => null);
          if (!f || f.filename !== name) continue;
          await oa(`vector_stores/${vs}/files/${x.id}`, { method: "DELETE" }).catch(() => { });
          await oa(`files/${x.id}`, { method: "DELETE" }).catch(() => { });
          removed++;
        }
      }
      return json({ ok: true, file: u.file, name, status: u.status, removed });
    }
    if (action === "status") {
      const j = await oa(`vector_stores/${vs}/files?limit=100`);
      const st = await oa(`vector_stores/${vs}`);
      return json({ vs, counts: st.file_counts, usage_bytes: st.usage_bytes, files: (j.data || []).map(x => ({ id: x.id, status: x.status, err: x.last_error && x.last_error.message })) });
    }
    /* 속도 시험 (2026-12-04, tools/kb_speedtest.mjs): POST {q, effort} — 직원 질문과 같은 요청을 effort 만 바꿔 보내고 걸린 시간을 잰다. kb_chat 에 저장하지 않음 */
    if (action === "ask" && request.method === "POST") {
      const b = await request.json().catch(() => ({}));
      const q = String(b.q || "").trim().slice(0, 2000);
      if (!q) return json({ error: "q 없음" }, 400);
      const effort = /^(minimal|low|medium|high)$/.test(b.effort || "") ? b.effort : "";
      const hint = b.noAlias ? "" : await kbAliasHint(env, q);
      const req = kbRequest(env, vs, [{ role: "user", content: q + hint }], effort, { results: b.results, threshold: b.threshold });
      const t0 = Date.now();
      const r = await kbCall(env, req);
      const j = await r.json().catch(() => ({}));
      const ms = Date.now() - t0;
      if (!r.ok) return json({ error: "OpenAI 오류: " + ((j.error && j.error.message) || r.status), ms }, 502);
      const { a, src } = kbParse(j);
      const u = j.usage || {};
      return json({ model: req.model, effort: req.reasoning ? req.reasoning.effort : "", results: req.tools[0].max_num_results, threshold: (req.tools[0].ranking_options || {}).score_threshold || 0,
        chunks: (j.output || []).filter(o => o.type === "file_search_call").reduce((n, o) => n + (o.results || []).length, 0), ms, hint, a, src: src.map(s => ({ doc: s.doc, pages: s.pages })),
        searches: (j.output || []).filter(o => o.type === "file_search_call").map(o => (o.queries || []).join(" / ")),
        tokens: { in: u.input_tokens || 0, out: u.output_tokens || 0, think: (u.output_tokens_details && u.output_tokens_details.reasoning_tokens) || 0 } });
    }
    /* 2026-12-03 — 재고 품목을 고시 체크가 알게 (tools/kb_inventory.mjs). 무거운 처리는 PC 스크립트가 하고, 여기선 목록·공공데이터 조회만 대신한다(인증키는 서버에만) */
    /* 재고 품목 이름 → 성분 목록 넣기 (tools/kb_inventory.mjs) — 고시 체크 질문에 성분 힌트로 쓴다 */
    if (action === "alias" && request.method === "POST") {
      const list = await request.json().catch(() => null);
      if (!Array.isArray(list)) return json({ error: "배열이 아님" }, 400);
      const clean = list.slice(0, 2000).map(a => ({ k: (a.k || []).map(k => String(k).toLowerCase().replace(/\s+/g, "")).filter(k => k.length >= 3).slice(0, 8),
        n: String(a.n || "").slice(0, 80), ko: String(a.ko || "").slice(0, 80), en: String(a.en || "").slice(0, 80), mat: String(a.mat || "").slice(0, 120) })).filter(a => a.k.length && (a.ko || a.en));
      await env.DB.prepare(`INSERT OR REPLACE INTO kb_meta (k, v) VALUES ('inv_alias', ?)`).bind(JSON.stringify(clean)).run();
      KB_ALIAS = null;
      return json({ ok: true, count: clean.length });
    }
    if (action === "products") {
      const { results } = await env.DB.prepare(`SELECT id, name, cat, kind, vendor, unit, pay_type, pay_code FROM products ORDER BY cat, name`).all();
      return json({ items: results || [] });
    }
    if (action === "mfds" || action === "dgamt") {
      if (!env.HIRA_API_KEY) return json({ error: "HIRA_API_KEY 없음" }, 501);
      const name = (url.searchParams.get("name") || "").slice(0, 100), code = (url.searchParams.get("code") || "").slice(0, 20);
      if (action === "dgamt") {
        const r = await fetch(buildDgamtUrl({ key: env.HIRA_API_KEY, code, name, rows: 10 }), { signal: AbortSignal.timeout(30000) });
        const out = parseDgamtXml(await r.text());
        return json(out.ok ? { ok: true, items: out.items } : { ok: false, error: safeMessage(out.message, env.HIRA_API_KEY) });
      }
      const svc = url.searchParams.get("svc") || "DrugPrdtPrmsnInfoService08", op = url.searchParams.get("op") || "";
      if (!/^DrugPrdtPrmsnInfoService0\d$/.test(svc) || !/^getDrugPrdt\w{1,40}$/.test(op)) return json({ error: "svc/op 형식" }, 400);
      const mk = env.MFDS_API_KEY || env.HIRA_API_KEY;   // 식약처 허가정보는 다른 data.go.kr 계정에서 승인됨 → Secrets MFDS_API_KEY (없으면 HIRA 키)
      let k = String(mk).trim(); if (/%[0-9A-Fa-f]{2}/.test(k)) { try { k = decodeURIComponent(k); } catch (e) { } }
      const rows = Math.min(10, Math.max(1, parseInt(url.searchParams.get("rows"), 10) || 5));   // 허가정보는 1건에 첨부문서(주의사항 등)가 커서 적게
      const q = [`serviceKey=${encodeURIComponent(k)}`, "type=json", "pageNo=1", "numOfRows=" + rows];
      if (name) q.push("item_name=" + encodeURIComponent(name));
      if (code) q.push("edi_code=" + encodeURIComponent(code));
      const r = await fetch(`https://apis.data.go.kr/1471000/${svc}/${op}?` + q.join("&"), { signal: AbortSignal.timeout(30000) });
      const raw = (await r.text()).slice(0, 3000000);   // 잘리면 JSON 을 못 읽는다 (2026-12-03: 400KB 에서 잘려 실패)
      let safe = raw; for (const v of new Set([String(mk).trim(), k, encodeURIComponent(k)])) if (v) safe = safe.split(v).join("***");   // safeMessage 는 200자로 잘라서 쓰지 않음
      return json({ status: r.status, raw: safe, key: env.MFDS_API_KEY ? "MFDS_API_KEY" : "HIRA_API_KEY" });
    }
    return json({ error: "action=create|upload|status|reset|products|mfds|dgamt" }, 400);
  } catch (e) { return json({ error: String(e.message || e) }, 502); }
}
/* ============================================================
   고시 업데이트 감시 (2026-10-28 요청: "업데이트 신호 읽으면 텔레그램 알림 받아서 업로드")
   · 매일 오전 9시(KST, 크론 0 0 * * *) — 로그인 직원이 POST /api/dongseon/kb/watch 로 바로 돌릴 수도 있다
   · 심평원 보험인정기준 목록(로그인 없이 열림) → 새 고시는 상세 팝업의 본문(HTML 글)까지 받아 둔다 (첨부 HWP 는 안 씀)
   · 법제처 행정규칙(Secrets LAW_OC) → 책자로 넣어 둔 큰 고시가 개정되면 알림만 (책자 새 판은 사람이 확인해 바꿈)
   · 알림: 방 알림 봇에서 '고시 업데이트' 를 켠 채팅에 — 개별 고시는 [반영] 단추, 누르면 고시 체크 자료에 올라감
   ============================================================ */
const HIRA = "https://www.hira.or.kr";
const KB_BOT_CH = "고시 업데이트";
const LAW_WATCH = ["요양급여의 적용기준 및 방법에 관한 세부사항", "건강보험 행위 급여", "약제 급여 목록", "자동차보험진료수가", "의료급여수가의 기준"];
function htmlText(h) {
  return String(h || "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|tr)>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/\r/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}
async function kbFetchText(u, extra) {
  const r = await fetch(u, { headers: Object.assign({ "user-agent": "Mozilla/5.0 (bonafide-portal gosi-watch)" }, extra || {}) });
  if (!r.ok) throw new Error(u.slice(0, 60) + " → " + r.status);
  return await r.text();
}
/* 심평원 보험인정기준 첫 쪽(최근 10건) */
async function kbHiraList() {
  const h = await kbFetchText(HIRA + "/rc/insu/insuadtcrtr/InsuAdtCrtrList.do?pgmid=HIRAA030069000000");
  const i = h.indexOf("<tbody"), j = h.indexOf("</tbody>", i);
  const out = [];
  for (const tr of (i < 0 ? "" : h.slice(i, j)).split(/<tr[\s>]/).slice(1)) {
    const m = tr.match(/viewInsuAdtCrtr\(\s*\d+\s*,\s*'(\d{8})'\s*,\s*'(\w+)'\s*,\s*'(\w+)'/);
    if (!m) continue;
    const q = `mtgHmeDd=${m[1]}&sno=${m[2]}&mtgMtrRegSno=${m[3]}`;
    out.push({ key: `hira:${m[1]}-${m[2]}-${m[3]}`, url: HIRA + "/rc/insu/insuadtcrtr/InsuAdtCrtrPopup.do?" + q, date: (tr.match(/\d{4}-\d{2}-\d{2}/) || [""])[0] });
  }
  return out;
}
async function kbHiraDetail(u) {
  const h = await kbFetchText(u);
  const pick = (re) => { const m = h.match(re); return m ? htmlText(m[1]) : ""; };
  const title = pick(/<div class="title">([\s\S]*?)<\/div>/);
  const basis = pick(/<span>관련근거<\/span>([\s\S]*?)<\/li>/);
  const posted = pick(/<span>게시일<\/span>([\s\S]*?)<\/li>/);
  const body = pick(/<div class="view">([\s\S]*?)<\/div>\s*<\/div>/);
  return { title, basis, posted, body };
}
/* 법제처 행정규칙 검색 — 지켜보는 고시의 현행 판 */
async function kbLawList(env) {
  if (!env.LAW_OC) return [];
  const out = [], seen = new Set();
  for (const q of LAW_WATCH) {
    const x = await kbFetchText(`https://www.law.go.kr/DRF/lawSearch.do?OC=${encodeURIComponent(env.LAW_OC)}&target=admrul&type=XML&display=20&query=${encodeURIComponent(q)}`,
      { referer: "https://bonafide-portal.seoulgijibae.workers.dev/" });   // 법제처는 신청할 때 등록한 도메인으로 호출자를 확인한다
    if (!x.includes("<AdmRulSearch")) throw new Error("응답 이상(OC 승인 확인): " + htmlText(x).slice(0, 80));   // 승인 안 된 OC 는 목록 대신 안내 글이 온다
    for (const blk of x.split("<admrul ").slice(1)) {
      const g = (t) => { const m = blk.match(new RegExp(`<${t}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${t}>`)); return m ? m[1].trim() : ""; };
      if (g("현행연혁구분") !== "현행" || !g("행정규칙명").includes(q.split(" ")[0])) continue;
      const sn = g("행정규칙일련번호");
      if (seen.has(sn)) continue;   // 여러 검색어에 같은 고시가 걸림
      seen.add(sn);
      const ymd =(d) => d.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
      out.push({ key: "law:" + sn, title: `${g("소관부처명")} 고시 제${g("발령번호")}호 「${g("행정규칙명")}」 ${g("제개정구분명")}`,
        date: ymd(g("발령일자")), body: "시행 " + ymd(g("시행일자")), url: `https://www.law.go.kr/DRF/lawService.do?OC=${encodeURIComponent(env.LAW_OC)}&target=admrul&ID=${sn}&type=HTML` });
    }
  }
  return out;
}
async function kbTgSubs(env) {
  if (!env.ROOM_BOT_TOKEN) return [];
  return ((await env.DB.prepare(`SELECT chat_id FROM room_subs WHERE room=?`).bind(KB_BOT_CH).all()).results || []).map(r => r.chat_id);
}
/* 감시 1회: 새로 본 것을 kb_watch 에 넣고 텔레그램으로 알린다 → { hira, law, notified, errors } */
async function kbWatchRun(env) {
  await ensureSchema(env);
  const first = !(await env.DB.prepare(`SELECT 1 AS x FROM kb_watch LIMIT 1`).first());   // 처음 돌 때: 법제처 것은 '이미 있던 것'으로만 기록(알림 폭탄 방지)
  const now = new Date().toISOString(), errors = [], fresh = [];
  const has = async (k) => !!(await env.DB.prepare(`SELECT 1 AS x FROM kb_watch WHERE key=?`).bind(k).first());
  try {
    for (const it of await kbHiraList()) {
      if (await has(it.key)) continue;
      const d = await kbHiraDetail(it.url);
      if (!d.body) { errors.push("본문 없음: " + it.url); continue; }
      const r = await env.DB.prepare(`INSERT INTO kb_watch (key, src, title, date, url, body, status, at) VALUES (?,?,?,?,?,?,?,?)`)
        .bind(it.key, "hira", `${d.basis} ${d.title}`.trim(), d.posted || it.date, it.url, d.body, "new", now).run();
      fresh.push({ id: r.meta && r.meta.last_row_id, src: "hira", title: `${d.basis} ${d.title}`.trim(), date: d.posted || it.date });
    }
  } catch (e) { errors.push("심평원: " + (e.message || e)); }
  try {
    for (const it of await kbLawList(env)) {
      if (await has(it.key)) continue;
      await env.DB.prepare(`INSERT INTO kb_watch (key, src, title, date, url, body, status, at) VALUES (?,?,?,?,?,?,?,?)`)
        .bind(it.key, "law", it.title, it.date, it.url, it.body, first ? "seen" : "book", now).run();
      if (!first) fresh.push({ src: "law", title: it.title, date: it.date, body: it.body });
    }
  } catch (e) { errors.push("법제처: " + (e.message || e)); }
  let notified = 0;
  if (fresh.length) {
    const hira = fresh.filter(x => x.src === "hira"), law = fresh.filter(x => x.src === "law");
    let text = `[고시 업데이트] ${now.slice(0, 10)}`;
    if (hira.length) text += `\n\n심평원 보험인정기준 새 고시 ${hira.length}건 — [반영]을 누르면 고시 체크 자료에 올라갑니다.\n` + hira.map((x, i) => `${i + 1}. ${x.title} (${x.date})`).join("\n");
    if (law.length) text += `\n\n법제처 — 책자로 넣어 둔 고시가 개정됨 (책자 새 판은 담당자가 확인해 교체)\n` + law.map(x => `- ${x.title} (${x.date}, ${x.body})`).join("\n");
    const kb = [];
    for (let i = 0; i < hira.length; i += 4) kb.push(hira.slice(i, i + 4).map((x, k) => ({ text: `반영 ${i + k + 1}`, callback_data: "g|" + x.id })));
    if (hira.length > 1) kb.push([{ text: "모두 반영", callback_data: "g|all" }]);
    for (const chat of await kbTgSubs(env)) {
      const r = await tgRoomApi(env, "sendMessage", Object.assign({ chat_id: chat, text: text.slice(0, 4000) }, kb.length ? { reply_markup: { inline_keyboard: kb } } : {}));
      if (r && r.ok) notified++;
    }
  }
  await env.DB.prepare(`INSERT OR REPLACE INTO kb_meta (k, v) VALUES ('watch_last', ?)`).bind(JSON.stringify({ at: now, fresh: fresh.length, errors })).run();
  return { hira: fresh.filter(x => x.src === "hira").length, law: fresh.filter(x => x.src === "law").length, notified, errors };
}
/* 개별 고시 1건 반영 → 고시 체크 자료(벡터 저장소)에 텍스트로 올림 */
async function kbWatchApply(env, id, by) {
  const row = await env.DB.prepare(`SELECT * FROM kb_watch WHERE id=?`).bind(id).first();
  if (!row) return { ok: false, msg: "없는 항목" };
  if (row.status === "applied") return { ok: true, msg: "이미 반영됨", title: row.title };
  if (row.status !== "new") return { ok: false, msg: "반영할 수 없는 항목(책자 고시)" };
  const name = ("고시_" + row.date + "_" + row.title).replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 120) + ".txt";
  const text = `[개별 고시 — 심평원 보험인정기준]\n${row.title}\n게시일: ${row.date}\n출처: ${row.url}\n\n${row.body}\n`;
  const u = await kbUploadText(env, name, text);
  await env.DB.prepare(`UPDATE kb_watch SET status='applied', file=?, by=?, at=? WHERE id=?`).bind(u.file, by || "", new Date().toISOString(), id).run();
  return { ok: true, msg: "반영 완료", title: row.title };
}
/* 동선관리 Firestore 읽기 계량 (2026-11-03): POST {sid, view, opened, data:{컬렉션: 문서 수}} → 저장, GET ?day=YYYY-MM-DD → 컬렉션별·화면별 합계 */
async function dongseonReadMeter(request, env, url, email) {
  await ensureSchema(env);
  const kst = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  /* 2026-11-05: 처음 판은 컬렉션마다 한 줄씩(화면당 30줄)을 15분마다 다시 써서 D1 무료 쓰기 한도(하루 10만 줄)를 넘겼다 — 재고관리 등 D1 전체가 막힘.
     이제 화면(sid)당 한 줄(JSON)만 덮어쓴다(fs_reads2, 색인 없음). 화면은 30분마다·바뀌었을 때만 보낸다 */
  if (request.method === "POST") {
    const b = await request.json().catch(() => ({}));
    const sid = String(b.sid || "").slice(0, 40), data = b.data && typeof b.data === "object" ? b.data : null;
    if (!sid || !data) return json({ error: "sid·data 필요" }, 400);
    const clean = {}; Object.keys(data).slice(0, 60).forEach(k => { clean[String(k).slice(0, 80)] = Math.max(0, Math.round(Number(data[k]) || 0)); });
    const day = kst(), at = new Date().toISOString(), who = String(email || "").split("@")[0], view = String(b.view || "").slice(0, 40), opened = String(b.opened || "").slice(0, 30);
    await env.DB.prepare(`INSERT INTO fs_reads2 (sid, day, who, view, opened, at, data) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(sid) DO UPDATE SET view = excluded.view, at = excluded.at, data = excluded.data`).bind(sid, day, who, view, opened, at, JSON.stringify(clean)).run();
    if (Math.random() < 0.01) await env.DB.prepare(`DELETE FROM fs_reads2 WHERE day < ?`).bind(new Date(Date.now() + 9 * 3600e3 - 14 * 864e5).toISOString().slice(0, 10)).run();
    return json({ ok: true });
  }
  const day = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get("day") || "") ? url.searchParams.get("day") : kst();
  const rows = (await env.DB.prepare(`SELECT sid, who, view, data FROM fs_reads2 WHERE day = ?`).bind(day).all()).results || [];
  const byK = {}, byS = {}; let docs = 0;
  for (const r of rows) {
    let d = {}; try { d = JSON.parse(r.data || "{}"); } catch (_) {}
    const sk = r.who + "|" + r.view, s0 = byS[sk] || (byS[sk] = { who: r.who, view: r.view, loads: 0, docs: 0 }); s0.loads++;
    for (const k of Object.keys(d)) { const n = Number(d[k]) || 0; const o = byK[k] || (byK[k] = { k, docs: 0, screens: 0 }); o.docs += n; o.screens++; s0.docs += n; docs += n; }
  }
  return json({ day, total: { docs, loads: rows.length }, byCollection: Object.values(byK).sort((x, y) => y.docs - x.docs), byScreen: Object.values(byS).sort((x, y) => y.docs - x.docs) });
}
async function fbEmailFromRequest(request) {   // Authorization: Bearer <Firebase ID 토큰> → 이메일 (Google 이 검증)
  const m = /^Bearer\s+(.+)$/.exec(request.headers.get("authorization") || "");
  if (!m) return "";
  const r = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + FB_API_KEY, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: m[1] }) });
  const j = await r.json().catch(() => ({}));
  return (r.ok && j.users && j.users[0] && j.users[0].email) || "";
}
/* ============================================================
   병원 서버 파일 저장 (2026-11-15) — 환자 사진을 Firebase 대신 병원 서버 디스크에
   · 동선관리 → (Firebase 로그인 확인) 여기 → Cloudflare Tunnel(files.bonafide-portal.com) → 서버의 files_server.ps1
   · Secrets: FILES_URL(예 https://files.bonafide-portal.com), FILES_KEY(서버 key 파일과 같은 값)
   · 설정 전에는 503 → 화면은 예전처럼 Firebase 에 저장한다
   ============================================================ */
const FB_EMAIL_CACHE = new Map();   // ID 토큰 → { email, exp } — 사진 여러 장 열 때 매번 Google 에 묻지 않게(같은 isolate 안에서만)
async function fbEmailCached(request) {
  const m = /^Bearer\s+(.+)$/.exec(request.headers.get("authorization") || "");
  if (!m) return "";
  const hit = FB_EMAIL_CACHE.get(m[1]);
  if (hit && hit.exp > Date.now()) return hit.email;
  const email = await fbEmailFromRequest(request);
  if (email) {
    if (FB_EMAIL_CACHE.size > 500) FB_EMAIL_CACHE.clear();
    FB_EMAIL_CACHE.set(m[1], { email, exp: Date.now() + 5 * 60000 });
  }
  return email;
}
/* 2026-11-27: 녹음도 병원 서버에 — rec_audio/{날짜}/{차트번호 이름 진료실 시각}.webm. 파일 이름에 한글·빈칸을 허용한다(서버 폴더에서 사람이 찾을 수 있게). 점·슬래시는 안 됨 */
const FILES_PATH_RE = /^((patient_photos|rx_captures)\/[A-Za-z0-9_-]{1,40}\/[A-Za-z0-9_-]{1,64}\.(jpg|jpeg|png|webp)|rec_audio\/\d{4}-\d\d-\d\d\/[0-9A-Za-z가-힣 _()~-]{1,120}\.(webm|wav))$/;
async function dongseonFiles(request, env, url) {
  const email = await fbEmailCached(request);
  if (!email || !email.endsWith(FB_AUTH_SUFFIX)) return json({ error: "로그인이 필요합니다." }, 401);
  if (!env.FILES_URL || !env.FILES_KEY) return json({ ok: false, error: "병원 서버 저장소가 아직 설정되지 않았습니다." }, 503);
  const base = String(env.FILES_URL).replace(/\/+$/, "");
  const hdr = { "x-files-key": env.FILES_KEY };
  let rest = ""; try { rest = decodeURIComponent(url.pathname.slice("/api/dongseon/files/".length)); } catch (e) { return json({ error: "잘못된 파일 경로" }, 400); }
  const isAudio = rest.startsWith("rec_audio/");
  const call = async (path, init) => {
    try { return await fetch(base + path, { ...init, headers: { ...hdr, ...(init && init.headers) }, signal: AbortSignal.timeout(isAudio ? 120000 : 25000) }); }
    catch (e) { return json({ ok: false, error: "병원 서버에 연결할 수 없습니다: " + (e && e.message) }, 502); }
  };
  if (rest === "_health") {
    const r = await call("/health", { method: "GET" });
    const j = await r.json().catch(() => ({}));
    return json({ ...j, ok: r.ok && !!j.ok }, r.ok ? 200 : 502);
  }
  if (!FILES_PATH_RE.test(rest)) return json({ error: "잘못된 파일 경로" }, 400);
  const m = request.method;
  if (m === "GET") {
    const r = await call("/f/" + rest, { method: "GET" });
    if (!r.ok) return json({ error: "파일 없음/서버 오류 " + r.status }, r.status === 404 ? 404 : 502);
    return new Response(r.body, { status: 200, headers: { "content-type": r.headers.get("content-type") || "application/octet-stream", "cache-control": "private, max-age=86400" } });
  }
  if (m === "PUT") {
    const ct = request.headers.get("content-type") || "";
    if (isAudio ? !/^audio\//.test(ct) : !/^image\//.test(ct)) return json({ error: isAudio ? "녹음 파일만 저장할 수 있습니다." : "사진만 저장할 수 있습니다." }, 415);
    const body = await request.arrayBuffer();
    if (!body.byteLength || body.byteLength > (isAudio ? 40 : 20) * 1024 * 1024) return json({ error: "파일 크기 오류" }, 413);
    const r = await call("/f/" + rest, { method: "PUT", headers: { "content-type": ct, "x-files-by": email }, body });
    const j = await r.json().catch(() => ({}));
    return json(j, r.ok ? 200 : (r.status === 507 ? 507 : 502));
  }
  if (m === "DELETE") {
    const r = await call("/f/" + rest, { method: "DELETE", headers: { "x-files-by": email } });
    const j = await r.json().catch(() => ({}));
    return json(j, r.ok || r.status === 404 ? 200 : 502);
  }
  return json({ error: "method" }, 405);
}
function fmtMin(ms) { ms = Math.max(0, ms || 0); if (ms < 60000) return Math.round(ms / 1000) + "초"; const m = Math.round(ms / 60000); return m < 60 ? m + "분" : Math.floor(m / 60) + "시간 " + (m % 60) + "분"; }

/* ============================================================
   방 알림 전용 봇 (2026-09-28) — 발주 봇에서 분리
   · BotFather 로 만든 별도 봇(Secrets: ROOM_BOT_TOKEN, ROOM_HOOK_SECRET, 선택 ROOM_JOIN)
   · 웹훅이라 즉시 반응. 설정 1회: 배포 후  GET /api/roombot/setup?s=<ROOM_HOOK_SECRET>
   · /start [코드] → 동선관리 방 목록이 단추로 나옴. 눌러서 켜고(✅) 다시 눌러 끔.
     여러 방 선택 가능(한 원장님이 여러 방 진료). '모두 해제'로 전부 끔. /rooms 로 언제든 변경.
   · 방 목록은 동선관리 화면이 로그인할 때 /api/dongseon/rooms 로 보내 meta 에 저장된다.
   · 구독 저장은 기존 room_subs 표 그대로(챗·방 한 줄). 인증 표시는 room='#auth' 행.
   ============================================================ */
async function tgRoomApi(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.ROOM_BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
  });
  return await res.json().catch(() => ({}));
}
/* 봇 메뉴는 딱 두 개 (2026-10-03 요청): 엑스레이 = x-ray실 도착·나옴, 상담완료 = 진료 상담에서 나감(종결·다음 방).
   방마다 고르던 예전 구독(3층 대기실 등)은 더 이상 메뉴에도 없고 알림도 가지 않는다. 모두에게 가는 알림(D/C·상담진행X)은 그대로 */
const BOT_CHANNELS = [
  { key: "엑스레이", match: (room, kind) => /x-?ray/i.test(room) && (kind === "in" || kind === "out") },
  { key: "상담완료", match: (room, kind) => (normRoom(room) === normRoom("진료 상담") && kind === "out") || kind === "consult" },   // 상담진행X(사유)도 여기
  /* 2026-10-21 요청: 알림 종류를 다섯으로 나누고, 메뉴에서 켠(✅) 것만 받는다 — 예전에는 D/C·상담진행X 가 봇 쓰는 모두에게 갔다 */
  { key: "D/C", match: (room, kind) => kind === "dc" || kind === "dcundo" },
  { key: "3,4층 이동", match: (room, kind) => kind === "floor" },
  /* 2026-10-21 요청: 컴플레인 환자는 비트 연속메모에 본인 생년월일(991010)을 적어 둔다 → 접수되면 "991010 접수되었습니다" */
  { key: "컴플레인 접수", match: (room, kind) => kind === "cmp" },
  /* 2026-10-26 요청: 서류 발급 태블릿(?docs)에서 신청이 완료되면 */
  { key: "서류발급", match: (room, kind) => kind === "docs" },
  /* 2026-10-28 요청: 심평원·법제처에 새 고시가 올라오면 — [반영] 단추로 고시 체크 자료에 올림 (kbWatchRun 이 보냄) */
  { key: KB_BOT_CH, match: () => false },
];
async function roomBotRooms(env) { return BOT_CHANNELS.map((c) => c.key); }
async function roomBotRoomsOld(env) {
  const row = await env.DB.prepare(`SELECT value FROM meta WHERE key='dongseon_rooms'`).first();
  try { const a = JSON.parse(row && row.value || "[]"); return Array.isArray(a) ? a.filter(x => typeof x === "string" && x) : []; }
  catch (_) { return []; }
}
async function roomBotSubs(env, chatId) {
  const rows = (await env.DB.prepare(`SELECT room FROM room_subs WHERE chat_id=? AND room<>'#auth' ORDER BY room`).bind(chatId).all()).results || [];
  return rows.map(r => r.room).filter((r) => BOT_CHANNELS.some((c) => c.key === r));
}
async function roomBotMenu(env, chatId) {
  const rooms = await roomBotRooms(env);
  if (!rooms.length) return { text: "방 목록이 아직 없습니다. 동선관리 화면을 한 번 열면(로그인) 목록이 올라옵니다.", reply_markup: null };
  const subs = await roomBotSubs(env, chatId);
  const kb = [];
  for (let i = 0; i < rooms.length; i += 2) {
    kb.push(rooms.slice(i, i + 2).map(r => ({ text: (subs.includes(r) ? "✅ " : "") + r, callback_data: "r|" + r.slice(0, 55) })));
  }
  kb.push([{ text: "🔕 모두 해제", callback_data: "r|__off" }, { text: "완료", callback_data: "r|__close" }]);
  const cur = subs.length ? "지금 받는 알림: " + subs.join(", ") : "아직 켠 알림이 없습니다.";
  return { text: "받을 알림을 고르세요 (여러 개 가능).\n누르면 켜지고(✅), 다시 누르면 꺼집니다.\n\n" + cur, reply_markup: { inline_keyboard: kb } };
}
async function roomBotAuthorized(env, chatId) {
  return !!(await env.DB.prepare(`SELECT 1 AS x FROM room_subs WHERE chat_id=? LIMIT 1`).bind(chatId).first());
}
async function roomBotUpdate(env, u) {
  /* 단추 누름 */
  if (u.callback_query) {
    const q = u.callback_query, chatId = String(q.message && q.message.chat && q.message.chat.id || "");
    const data = String(q.data || "");
    if (chatId && data.startsWith("g|")) {   // 고시 업데이트 [반영]
      if (!(await roomBotAuthorized(env, chatId))) { await tgRoomApi(env, "answerCallbackQuery", { callback_query_id: q.id, text: "권한 없음" }); return; }
      await tgRoomApi(env, "answerCallbackQuery", { callback_query_id: q.id, text: "반영 중… (몇 초)" });
      const who = ((q.from && (q.from.first_name || "")) + " " + (q.from && q.from.last_name || "")).trim();
      const v = data.slice(2);
      const ids = v === "all" ? ((await env.DB.prepare(`SELECT id FROM kb_watch WHERE status='new' ORDER BY id`).all()).results || []).map(r => r.id) : [Number(v)];
      const lines = [];
      for (const id of ids) {
        try { const r = await kbWatchApply(env, id, who); lines.push(`${r.ok ? "✅" : "⚠️"} ${r.msg}: ${r.title || id}`); }
        catch (e) { lines.push(`❌ 실패: ${id} — ${e.message || e}`); }
      }
      await tgRoomApi(env, "sendMessage", { chat_id: chatId, text: (lines.join("\n") || "반영할 새 고시가 없습니다.") + (who ? `\n(누른 사람: ${who})` : "") });
      return;
    }
    if (!chatId || !data.startsWith("r|")) { await tgRoomApi(env, "answerCallbackQuery", { callback_query_id: q.id }); return; }
    const v = data.slice(2);
    let toast = "";
    if (v === "__close") {
      const subs = await roomBotSubs(env, chatId);
      await tgRoomApi(env, "editMessageText", { chat_id: chatId, message_id: q.message.message_id,
        text: subs.length ? "설정 완료 ✅\n받는 알림: " + subs.join(", ") + "\n\n바꾸려면 /rooms 를 보내세요." : "켠 알림이 없습니다. 다시 고르려면 /rooms 를 보내세요." });
      await tgRoomApi(env, "answerCallbackQuery", { callback_query_id: q.id });
      return;
    }
    if (v === "__off") {
      await env.DB.prepare(`DELETE FROM room_subs WHERE chat_id=? AND room<>'#auth'`).bind(chatId).run();
      toast = "모든 알림을 껐습니다";
    } else {
      const rooms = await roomBotRooms(env);
      const room = rooms.find(r => r.slice(0, 55) === v);
      if (!room) toast = "목록에 없는 알림입니다";
      else {
        const on = (await roomBotSubs(env, chatId)).includes(room);
        if (on) { await env.DB.prepare(`DELETE FROM room_subs WHERE chat_id=? AND room=?`).bind(chatId, room).run(); toast = room + " 알림 끔"; }
        else {
          const name = ((q.from && (q.from.first_name || "")) + " " + (q.from && q.from.last_name || "")).trim();
          await env.DB.prepare(`INSERT OR REPLACE INTO room_subs (chat_id, room, name, added) VALUES (?,?,?,?)`).bind(chatId, room, name, Date.now()).run();
          toast = room + " 알림 켬 ✅";
        }
      }
    }
    const menu = await roomBotMenu(env, chatId);
    await tgRoomApi(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: q.message.message_id, reply_markup: menu.reply_markup });
    await tgRoomApi(env, "answerCallbackQuery", { callback_query_id: q.id, text: toast });
    return;
  }
  /* 일반 메시지 */
  const msg = u.message;
  if (!msg || !msg.text) return;
  const chatId = String(msg.chat.id), text = msg.text.trim();
  const joinCode = env.ROOM_JOIN || env.TELEGRAM_JOIN || "";
  const authorized = await roomBotAuthorized(env, chatId);
  if (joinCode && !authorized) {
    if (!text.includes(joinCode)) {
      await tgRoomApi(env, "sendMessage", { chat_id: chatId, text: "이 봇은 반듯한정형외과 직원용입니다.\n관리자에게 받은 초대 링크(코드)로 시작해 주세요." });
      return;
    }
    const name = ((msg.from && (msg.from.first_name || "")) + " " + (msg.from && msg.from.last_name || "")).trim();
    await env.DB.prepare(`INSERT OR REPLACE INTO room_subs (chat_id, room, name, added) VALUES (?,'#auth',?,?)`).bind(chatId, name, Date.now()).run();
  }
  const menu = await roomBotMenu(env, chatId);
  await tgRoomApi(env, "sendMessage", Object.assign({ chat_id: chatId, text: menu.text }, menu.reply_markup ? { reply_markup: menu.reply_markup } : {}));
}

/* ============================================================
   대기 10분 알림 전용 봇 (2026-10-04) — 원장님이 아니라 매니저가 받는다
   · BotFather 로 새 봇 → Secrets: WAIT_BOT_TOKEN, WAIT_HOOK_SECRET(아무 긴 글자), 선택 WAIT_JOIN(가입 코드)
   · 설정 1회: 배포 후  GET /api/waitbot/setup?s=<WAIT_HOOK_SECRET>
   · 매니저: 봇에게 /start (WAIT_JOIN 을 정했으면 '/start 코드') → 구독, /stop → 해지
   · 보내는 것: 동선관리 화면 아래 '대기 10분 넘음' 알림창과 같은 것 — 새로 뜬 환자, 확인 안 하면 10분마다 두 번 더, 사유를 골라 확인하면 그 결과
   ============================================================ */
/* 2026-10-04 요청: 대기 알림 봇은 잠시 끈다(나중에 다시 켤 수 있게). true 로 바꾸고 배포하면 다시 보낸다.
   꺼도 봇 토큰·구독자·웹훅은 그대로 — /start·/stop 은 계속 받는다 */
const WAIT_BOT_ON = false;
async function tgWaitApi(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.WAIT_BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
  });
  return await res.json().catch(() => ({}));
}
async function waitBotUpdate(env, u) {
  const msg = u.message;
  if (!msg || !msg.text) return;
  const chatId = String(msg.chat.id), text = msg.text.trim();
  const name = ((msg.from && (msg.from.first_name || "")) + " " + (msg.from && msg.from.last_name || "")).trim();
  const subbed = !!(await env.DB.prepare(`SELECT 1 AS x FROM wait_subs WHERE chat_id=?`).bind(chatId).first());
  if (/^\/stop\b/i.test(text)) {
    await env.DB.prepare(`DELETE FROM wait_subs WHERE chat_id=?`).bind(chatId).run();
    await tgWaitApi(env, "sendMessage", { chat_id: chatId, text: "대기 알림을 껐습니다. 다시 받으려면 /start 를 보내세요." });
    return;
  }
  if (!subbed) {
    const code = env.WAIT_JOIN || "";
    if (code && !text.includes(code)) {
      await tgWaitApi(env, "sendMessage", { chat_id: chatId, text: "반듯한정형외과 관리자용 대기 알림 봇입니다.\n관리자에게 받은 가입 코드와 함께 보내 주세요. 예) /start 코드" });
      return;
    }
    await env.DB.prepare(`INSERT OR REPLACE INTO wait_subs (chat_id, name, added) VALUES (?,?,?)`).bind(chatId, name, Date.now()).run();
    await tgWaitApi(env, "sendMessage", { chat_id: chatId, text: "✅ 대기 알림을 받습니다.\n동선관리에서 환자가 한 방에서 10분 넘게 기다리면 알려 드리고, 직원이 사유를 골라 확인하면 그 결과도 보내 드립니다.\n끄려면 /stop" });
    return;
  }
  await tgWaitApi(env, "sendMessage", { chat_id: chatId, text: "대기 알림을 받는 중입니다. 끄려면 /stop" });
}
/* 동선관리 → 대기 알림 (POST, Firebase 로그인). kind 'alert' = 알림창에 새로 뜸/다시 알림, 'ack' = 사유 골라 확인.
   key 가 같은 알림은 화면이 여러 개여도 한 번만 보낸다(wait_sent) */
async function dongseonWaitAlert(request, env) {
  try {
    if (request.method !== "POST") return json({ error: "POST 만 지원" }, 405);
    const b = await request.json().catch(() => ({}));
    const kind = s(b.kind), key = s(b.key).slice(0, 200);
    if (!["alert", "ack"].includes(kind) || !key) return json({ error: "kind/key 필요" }, 400);
    if (!WAIT_BOT_ON || !env.WAIT_BOT_TOKEN) return json({ ok: true, sent: 0, off: true });
    const email = await fbEmailFromRequest(request);
    if (!email || !email.endsWith(FB_AUTH_SUFFIX)) return json({ error: "로그인이 필요합니다." }, 401);
    await ensureSchema(env);
    const now = Date.now();
    const ins = await env.DB.prepare(`INSERT OR IGNORE INTO wait_sent (k, at) VALUES (?,?)`).bind(kind + "|" + key, now).run();
    if (!(ins.meta && ins.meta.changes)) return json({ ok: true, sent: 0, dup: true });
    if (Math.random() < 0.05) await env.DB.prepare(`DELETE FROM wait_sent WHERE at < ?`).bind(now - 3 * 86400000).run();   // 사흘 지난 기록 정리
    const subs = (await env.DB.prepare(`SELECT chat_id FROM wait_subs`).all()).results || [];
    if (!subs.length) return json({ ok: true, sent: 0 });
    const d = new Date(now + 9 * 3600 * 1000);
    const hm = String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0");
    /* 2026-10-04 요청 형식: 환자 이름 · 차트번호 · 방 · '대기 10분 넘음 — 확인 요망' · 지금 대기 알림 환자 수 */
    const total = Number(b.total);
    const totalLine = b.total !== undefined && Number.isFinite(total) ? `
현재 대기 알림 환자: 총 ${total}명` : "";
    const text = kind === "ack"
      ? `✅ 대기 확인 완료 · ${hm}
환자: ${s(b.name)} (차트 ${s(b.mrn) || "-"})
위치: ${s(b.room)} · ${Number(b.min) || 0}분 대기
사유: ${s(b.reason) || "-"} · 확인 ${s(b.by) || "-"}` + totalLine
      : `⏰ 대기 10분 넘음 — 확인 요망${Number(b.rep) ? ` (다시 ${Number(b.rep)})` : ""} · ${hm}
환자: ${s(b.name)} (차트 ${s(b.mrn) || "-"})
위치: ${s(b.room)} · ${Number(b.min) || 10}분 대기` + totalLine;
    let sent = 0;
    for (const sub of subs) { const r = await tgWaitApi(env, "sendMessage", { chat_id: sub.chat_id, text }); if (r && r.ok) sent++; }
    return json({ ok: true, sent });
  } catch (err) {
    return json({ error: err && err.message ? err.message : String(err) }, 500);
  }
}

async function dongseonNotify(request, env, ctx) {
  try {
    if (request.method !== "POST") return json({ error: "POST 만 지원" }, 405);
    const b = await request.json().catch(() => ({}));
    const room = s(b.room), kind = s(b.kind);
    if (!room || !["in", "out", "dc", "dcundo", "floor", "wait", "route", "consult", "cmp", "docs"].includes(kind)) return json({ error: "room/kind 필요" }, 400);
    if (kind === "route") return json({ ok: true, skipped: "route alerts off (2026-10-03)" });   // 동선 변경·처방 변경 알림은 끔 — 새로고침 안 된 옛 화면이 보내도 서버에서 버린다
    if (!env.ROOM_BOT_TOKEN && !env.TELEGRAM_TOKEN) return json({ ok: true, sent: 0 });
    await ensureSchema(env);
    /* room '__all__' = 봇을 쓰는 모든 사람(어느 방을 골랐든) — 처방 D/C·동선 변경은 모두에게 (2026-10-01 요청) */
    const allRows = (await env.DB.prepare(`SELECT chat_id, room FROM room_subs`).all()).results || [];
    /* 켠 알림 종류(채널)에 맞는 사람에게만 (2026-10-21) — room '__all__' 도 이제 모두가 아니라 그 종류를 켠 사람 */
    const subs = [...new Map(allRows.filter((r) => { const c = BOT_CHANNELS.find((x) => x.key === r.room); return !!c && c.match(room, kind); })
      .map((r) => [String(r.chat_id), { chat_id: r.chat_id }])).values()];
    if (!subs.length) return json({ ok: true, sent: 0 });
    const email = await fbEmailFromRequest(request);
    if (!email || !email.endsWith(FB_AUTH_SUFFIX)) return json({ error: "로그인이 필요합니다." }, 401);
    /* 컴플레인 접수: 화면이 여러 개여도 같은 날 같은 환자는 한 번만 (wait_sent 를 같이 쓴다) */
    if (kind === "cmp") {
      const k = "cmp|" + s(b.key).slice(0, 120);
      if (!s(b.key) || !/^\d{6}$/.test(s(b.birth))) return json({ error: "key/birth 필요" }, 400);
      const ins = await env.DB.prepare(`INSERT OR IGNORE INTO wait_sent (k, at) VALUES (?,?)`).bind(k, Date.now()).run();
      if (!(ins.meta && ins.meta.changes)) return json({ ok: true, sent: 0, dup: true });
    }
    /* x-ray '나왔습니다' 20초(처음 25초) 대기를 서버에서 (2026-11-16 박재현 4562: '촬영 있습니다'는 갔는데 '나왔습니다'가 안 갔다).
       예전엔 카드를 옮긴 화면이 30초를 기다렸다 보냈다 → 그 사이 그 기기 화면이 꺼지거나 창을 닫으면 사라졌다.
       이제 화면은 바로 보내고(delay), 서버가 wait_sent 에 'xro|카드id' 를 적어 두고 20초 뒤 그대로면 보낸다.
       그 사이 같은 카드가 x-ray실로 되돌아오면(잘못 옮김) 'in' 이 그 표시를 지워 보내지 않는다 */
    const xrKey = /x-?ray/i.test(room) && s(b.pid) ? "xro|" + s(b.pid).slice(0, 80) : "";
    if (xrKey && kind === "in") await env.DB.prepare(`DELETE FROM wait_sent WHERE k=?`).bind(xrKey).run();
    const xrDelay = !!(xrKey && kind === "out" && b.delay && ctx && ctx.waitUntil);
    let xrToken = 0;
    if (xrDelay) { xrToken = Date.now(); await env.DB.prepare(`INSERT OR REPLACE INTO wait_sent (k, at) VALUES (?,?)`).bind(xrKey, xrToken).run(); }
    const who = (b.seq ? "#" + b.seq + " " : "") + s(b.name) + (s(b.mrn) ? " (" + s(b.mrn) + ")" : "");
    const d = new Date(Date.now() + 9 * 3600 * 1000);
    const hm = String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0");
    /* 처방 D/C(중지) 알림 (2026-10-01): "최다솜 5860 C-ARM D/C" — 처방내역에서 체크한 항목 */
    const dcWho = s(b.name) + (s(b.mrn) ? " " + s(b.mrn) : "");
    const dcItem = s(b.item).slice(0, 80);
    /* 비트 처방 자동 D/C 는 환자 한 명의 여러 처방을 한 알림으로 (2026-10-27: 처방을 고치면 한 환자에 십여 건씩 왔다) — b.list = 처방 이름들 */
    const dcList = Array.isArray(b.list) ? b.list.map(s).filter(Boolean).slice(0, 30) : null;
    const dcHead = dcList ? `${dcList.length}건` : dcItem, dcTail = dcList ? "\n" + dcList.map(x => "- " + x.slice(0, 60)).join("\n") : "";
    /* 3층↔4층 이동 (2026-10-01): "최다솜 5860 기본물리치료 → C-Arm 순서변동" — room = '3층 이동 알림' / '4층 이동 알림' 채널 */
    /* 대기 30분 넘음 (2026-10-01): 진행을 안 눌러 대기가 몇 시간씩 쌓이는 것을 막으려고 — 그 방 구독자에게 */
    /* 동선 변경 (2026-10-01): 누가 무엇을 바꿨는지 + 바뀐 동선 전체 */
    const routeTxt = kind === "route"
      ? `🔀 ${dcWho} 동선 변경 · ${s(b.why) || "변경"} · ${hm}${s(b.by) ? " · " + s(b.by) : ""}` +
        /* 읽기 쉽게 한 줄씩 띄운다 (2026-10-01 요청): 제목 / (빈 줄) ＋·－ 바뀐 방 / (빈 줄) → 전체 동선 */
        ((s(b.added) || s(b.removed)) ? "\n" : "") + (s(b.added) ? `\n＋ ${s(b.added)}` : "") + (s(b.removed) ? `\n－ ${s(b.removed)}` : "") +
        (s(b.to) ? `\n\n→ ${s(b.to).slice(0, 300)}` : "")
      : "";
    const dcRooms = s(b.rooms) || room;
    /* 2026-10-26 요청: 태블릿 '신청 내용' 카드와 같은 순서·문구 — 발급 대상 · 성함 · 생년월일 · 서류 · 기간 */
    const text = kind === "docs" ? `📄 서류발급 신청 · ${hm}

[신청 내용]
발급 대상: ${s(b.who) || "-"}
성함: ${s(b.name)}
생년월일: ${s(b.birth)}
서류: ${s(b.items).slice(0, 300)}
기간: ${s(b.period).slice(0, 80)}`
      : kind === "cmp" ? `⚠️ ${s(b.birth)} 접수되었습니다${s(b.clinic) ? " · " + s(b.clinic) : ""} · ${hm}`
      : kind === "consult" ? `🙅 ${(s(b.mrn) ? s(b.mrn) + "." : "") + s(b.name)}님 상담진행X ${s(b.reason).slice(0, 60)}${s(b.consultRoom) ? " · " + s(b.consultRoom) : ""}${s(b.by) ? " · " + s(b.by) : ""}`   /* 상담 시행 안 함 + 사유 (2026-10-03) */
      : kind === "route" ? routeTxt
      : kind === "wait" ? `⏰ ${room} 대기 ${Number(b.min) || 30}분 넘음 · ${who} · 진행을 눌러 주세요`
      : kind === "floor" ? `🔀 ${dcWho} ${s(b.from)} → ${s(b.to)} 순서변동 · ${hm}`
      : kind === "dc" ? `⛔ ${dcWho} ${dcHead} D/C · ${dcRooms} · ${hm}${s(b.by) ? " · " + s(b.by) : ""}${s(b.reason) ? "\n사유: " + s(b.reason).slice(0, 80) : ""}${dcTail}`
      : kind === "dcundo" ? `↩️ ${dcWho} ${dcHead} D/C 취소 · ${dcRooms} · ${hm}${s(b.by) ? " · " + s(b.by) : ""}${dcTail}`
      /* x-ray실 (2026-10-03 요청): "1234 홍길동님 x-ray촬영 있습니다" / 종결·이동으로 나가면 "1234 홍길동님 x-ray 나왔습니다" */
      : (/x-?ray/i.test(room) && kind === "in") ? `📷 ${(s(b.mrn) ? s(b.mrn) + " " : "") + s(b.name)}님 x-ray촬영 있습니다 · ${hm}`
      /* 2026-10-14 요청: 진료실도 — "22942 박경희님 x-ray 나왔습니다 - 1진료실" (진료실1 → 1진료실) */
      : (/x-?ray/i.test(room) && kind === "out") ? `✅ ${(s(b.mrn) ? s(b.mrn) + " " : "") + s(b.name)}님 x-ray 나왔습니다${s(b.clinic) ? " - " + s(b.clinic).replace(/^진료실\s*(\d+)$/, "$1진료실") : ""} · ${hm}`
      : (normRoom(room) === normRoom("진료 상담") && kind === "out") ? `✅ ${(s(b.mrn) ? s(b.mrn) + " " : "") + s(b.name)}님 상담 완료 · ${hm}${s(b.next) ? " → " + s(b.next) : ""}`
      : kind === "in"
      ? `🟢 ${room} 도착 · ${who} · ${hm}`
      : `⚪ ${room} 나감 · ${who} · ${hm}` + ((b.waitMs || b.activeMs) ? ` · 대기 ${fmtMin(b.waitMs)}${b.activeMs ? " · 진행 " + fmtMin(b.activeMs) : ""}` : "") + (s(b.next) ? ` → ${s(b.next)}` : "");
    /* 구독자에게 한꺼번에 보낸다 (2026-11-20 fix): 한 명씩 차례로 보내면 엑스레이 구독자 ~16명에 4~5초.
       '나왔습니다'는 20초를 기다린 뒤 보내는데 waitUntil 은 응답 뒤 30초까지만 살아 있어서, 목록 뒤쪽 사람은 보내기 전에 잘렸다
       (11/19~20 이주영 등 '알림이 안 온다' — tail 에 'waitUntil() tasks did not complete … cancelled') */
    const sendOne = async (sub) => {
      try {
        if (env.ROOM_BOT_TOKEN) { const r = await tgRoomApi(env, "sendMessage", { chat_id: sub.chat_id, text }); return !!(r && r.ok); }
        return !!(await tgSendTo(env, sub.chat_id, text));
      } catch (_) { return false; }
    };
    const sendAll = async () => (await Promise.all(subs.map(sendOne))).filter(Boolean).length;
    if (xrDelay) {
      ctx.waitUntil((async () => {
        await new Promise((r) => setTimeout(r, 20000));   // 30초 한도 안에 보내기까지 끝나도록 20초 (예전 25초)
        const row = await env.DB.prepare(`SELECT at FROM wait_sent WHERE k=?`).bind(xrKey).first();
        if (!row || Number(row.at) !== xrToken) return;   // 되돌아옴(in 이 지움) 또는 더 새 '나왔습니다'가 대신함
        await env.DB.prepare(`DELETE FROM wait_sent WHERE k=? AND at=?`).bind(xrKey, xrToken).run();
        await sendAll();
      })().catch(() => {}));
      return json({ ok: true, queued: true });
    }
    return json({ ok: true, sent: await sendAll() });
  } catch (err) {
    return json({ error: err && err.message ? err.message : String(err) }, 500);
  }
}

async function sendOrders(env) {
  if (!env.TELEGRAM_TOKEN) {
    return { sent: 0, error: "텔레그램이 설정되지 않았습니다 (TELEGRAM_TOKEN)." };
  }
  await pollTelegram(env);   // 방금 /start 한 사람도 포함되도록

  const subs = (await env.DB.prepare(`SELECT chat_id FROM tg_subs`).all()).results || [];
  if (!subs.length) {
    return { sent: 0, error: "구독자가 없습니다. 봇에게 /start 를 보내 구독하세요." };
  }

  const byVendor = await buildOrders(env);
  const vendors = Object.keys(byVendor);
  const d = new Date(Date.now() + 9 * 3600 * 1000); // KST
  const days = ["일", "월", "화", "수", "목", "금", "토"];
  const dateStr = `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${days[d.getUTCDay()]})`;

  const texts = vendors.length
    ? vendors.map((v) => orderMessageText(v, byVendor[v], dateStr))
    : [`[반듯한정형외과 발주] ${dateStr}\n오늘 발주할 품목이 없습니다 🎉`];

  for (const sub of subs) {
    for (const t of texts) await tgSendTo(env, sub.chat_id, t);
  }
  return { sent: texts.length * subs.length, vendors: vendors.length, subscribers: subs.length };
}

/* ============================================================
   유통기한 알림 (매일 오전 9시 KST 크론)
   재고가 남아 있는 로트 중 D-30 / D-7 / 오늘 만료를 텔레그램으로 알립니다.
   정확히 그 날짜에만 알리므로 같은 로트가 매일 반복 알림되지 않습니다.
   ============================================================ */
function kstToday() {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
function expiryDaysLeft(expiry) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiry || "");
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return Math.round((t - kstToday()) / 86400000);
}

async function sendExpiryAlerts(env) {
  if (!env.TELEGRAM_TOKEN) return { sent: 0, error: "텔레그램이 설정되지 않았습니다 (TELEGRAM_TOKEN)." };
  await pollTelegram(env);
  const subs = (await env.DB.prepare(`SELECT chat_id FROM tg_subs`).all()).results || [];
  if (!subs.length) return { sent: 0, error: "구독자가 없습니다. 봇에게 /start 를 보내 구독하세요." };

  const [lotsRaw, products] = await Promise.all([listLots(env), listProducts(env)]);
  const lots = adjustLots(products, lotsRaw);
  const pmap = {};
  for (const p of products) if (!p.hidden) pmap[p.id] = p;   // 숨긴 품목은 알리지 않는다

  /* 오늘부터 정확히 7개월 뒤 날짜 — 그날이 유통기한인 로트는 거래처 교환 요청 대상 */
  const t7 = new Date(kstToday());
  const m7date = new Date(Date.UTC(t7.getUTCFullYear(), t7.getUTCMonth() + 7, t7.getUTCDate()))
                   .toISOString().slice(0, 10);

  const buckets = { 0: [], 7: [], 30: [], m7: [] };
  for (const l of lots) {
    const p = pmap[l.pid];
    if (!p) continue;
    const line = `- ${p.name}${p.unit ? ` (${p.unit})` : ""} : ${l.qty}개 · ${l.expiry}${p.loc ? ` · ${p.loc}` : ""}`;
    const dd = expiryDaysLeft(l.expiry);
    if (dd === 0 || dd === 7 || dd === 30) buckets[dd].push(line);
    else if (l.expiry === m7date) buckets.m7.push(line);
  }
  const total = buckets[0].length + buckets[7].length + buckets[30].length + buckets.m7.length;
  if (!total) {
    return { sent: 0, vendors: 0, note: "오늘 알릴 유통기한 항목이 없습니다." };
  }

  const d = new Date(Date.now() + 9 * 3600 * 1000);
  const days = ["일", "월", "화", "수", "목", "금", "토"];
  let text = `⏰ [반듯한정형외과 유통기한 알림] ${d.getUTCMonth() + 1}/${d.getUTCDate()}(${days[d.getUTCDay()]})\n`;
  if (buckets[0].length)  text += `\n🔴 오늘 만료 — 즉시 사용 또는 폐기:\n${buckets[0].join("\n")}\n`;
  if (buckets[7].length)  text += `\n🟠 7일 남음 — 우선 사용:\n${buckets[7].join("\n")}\n`;
  if (buckets[30].length) text += `\n🟡 30일 남음:\n${buckets[30].join("\n")}\n`;
  if (buckets.m7.length)  text += `\n🔵 7개월 남음 — 거래처 교환 요청 검토:\n${buckets.m7.join("\n")}\n`;

  let ok = 0;
  for (const sub of subs) { if (await tgSendTo(env, sub.chat_id, text.trim())) ok++; }
  return { sent: ok, subscribers: subs.length, items: total };
}

/* ============================================================
   발주서 PDF 생성 + 회사 이메일 자동 전송 (매주 수요일 크론)
   필요 시크릿: RESEND_KEY (resend.com API 키), ORDER_EMAIL (받는 회사 메일)
   ============================================================ */
let FONT_CACHE = null;
async function loadKoreanFont(env) {
  if (FONT_CACHE) return FONT_CACHE;
  const res = await env.ASSETS.fetch("https://assets.local/fonts/NotoSansKR-Regular.otf");
  if (!res.ok) throw new Error("한글 폰트 파일을 찾을 수 없습니다.");
  FONT_CACHE = await res.arrayBuffer();
  return FONT_CACHE;
}

async function buildOrderPdf(env, vendor, items, dateStr) {
  const { PDFDocument, rgb } = PDFLib;
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(await loadKoreanFont(env), { subset: true });

  const W = 595.28, H = 841.89, L = 40, R = W - 40;
  const col = { idx: L, name: L + 28, alt: L + 300, unit: L + 425, qty: R - 34 };
  const ink = rgb(0.1, 0.14, 0.2), gray = rgb(0.44, 0.5, 0.57), lineC = rgb(0.78, 0.82, 0.86);

  const fit = (t, maxW, size) => {
    t = String(t || "");
    if (font.widthOfTextAtSize(t, size) <= maxW) return t;
    while (t && font.widthOfTextAtSize(t + "…", size) > maxW) t = t.slice(0, -1);
    return t + "…";
  };

  let page, y;
  const newPage = () => {
    page = doc.addPage([W, H]); y = H - 52;
    page.drawText("반듯한정형외과 발주서", { x: L, y, size: 16, font, color: ink }); y -= 20;
    page.drawText(`발주일: ${dateStr}    거래처: ${vendor}    총 ${items.length}품목`,
      { x: L, y, size: 10, font, color: gray }); y -= 20;
    page.drawText("#", { x: col.idx, y, size: 9, font, color: gray });
    page.drawText("품목", { x: col.name, y, size: 9, font, color: gray });
    page.drawText("대체품목", { x: col.alt, y, size: 9, font, color: gray });
    page.drawText("규격", { x: col.unit, y, size: 9, font, color: gray });
    page.drawText("갯수", { x: col.qty, y, size: 9, font, color: gray });
    y -= 6;
    page.drawLine({ start: { x: L, y }, end: { x: R, y }, thickness: 0.8, color: lineC });
    y -= 14;
  };
  newPage();

  items.forEach((p, i) => {
    if (y < 80) newPage();
    page.drawText(String(i + 1), { x: col.idx, y, size: 9.5, font, color: gray });
    page.drawText(fit(p.name, col.alt - col.name - 8, 9.5), { x: col.name, y, size: 9.5, font, color: ink });
    page.drawText(fit(p.alt, col.unit - col.alt - 8, 9), { x: col.alt, y, size: 9, font, color: gray });
    page.drawText(fit(p.unit, col.qty - col.unit - 8, 9), { x: col.unit, y, size: 9, font, color: gray });
    page.drawText(String(p.need), { x: col.qty, y, size: 10.5, font, color: ink });
    y -= 16;
  });

  y -= 10;
  if (y < 70) newPage();
  page.drawText("· 품절이거나 대체품 발송이 필요한 경우 회신 부탁드립니다.", { x: L, y, size: 8.5, font, color: gray });
  y -= 13;
  page.drawText("· 거래명세서는 제품에 동봉해 주세요.", { x: L, y, size: 8.5, font, color: gray });

  return await doc.save();
}

function bytesToB64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

async function sendOrderEmail(env) {
  if (!env.RESEND_KEY || !env.ORDER_EMAIL) {
    return { sent: 0, error: "이메일이 설정되지 않았습니다 (RESEND_KEY / ORDER_EMAIL 시크릿 필요)." };
  }
  const byVendor = await buildOrders(env);
  const vendors = Object.keys(byVendor).sort((a, b) => a.localeCompare(b, "ko"));

  const d = new Date(Date.now() + 9 * 3600 * 1000);
  const days = ["일", "월", "화", "수", "목", "금", "토"];
  const dateStr = `${d.getUTCFullYear()}.${d.getUTCMonth() + 1}.${d.getUTCDate()}(${days[d.getUTCDay()]})`;
  const ymd = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;

  const attachments = [];
  const toSave = [];
  for (const v of vendors) {
    const bytes = await buildOrderPdf(env, v, byVendor[v], dateStr);
    const fname = `발주서_${v}_${ymd}.pdf`;
    const b64 = bytesToB64(bytes);
    attachments.push({ filename: fname, content: b64 });
    toSave.push({ v, fname, b64 });
  }

  const listHtml = vendors.length
    ? `<ul>${vendors.map(v => `<li><b>${v}</b> — ${byVendor[v].length}품목</li>`).join("")}</ul>
       <p>첨부된 PDF를 확인 후 각 거래처(카톡)로 전달해 주세요.</p>`
    : `<p>오늘 발주할 품목이 없습니다 🎉</p>`;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.RESEND_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: "반듯한정형외과 재고 <onboarding@resend.dev>",
      /* 쉼표로 여러 주소 지정 가능: "a@x.com, b@y.com" */
      to: env.ORDER_EMAIL.split(",").map(x => x.trim()).filter(Boolean),
      subject: `[반듯한정형외과] 발주서 ${dateStr}` + (vendors.length ? ` — 거래처 ${vendors.length}곳` : " — 발주 없음"),
      html: `<h2>반듯한정형외과 발주서 · ${dateStr}</h2>${listHtml}
             <p style="color:#888;font-size:12px">재고 시스템에서 자동 발송된 메일입니다.</p>`,
      attachments
    })
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) return { sent: 0, error: "이메일 전송 실패: " + (out.message || res.status) };
  /* 전송 성공 → 발주서 보관함에 저장 (발주가 있었던 주만) */
  for (const sv of toSave) {
    await env.DB.prepare(`INSERT INTO order_pdfs (id,vendor,fname,ts,bytes) VALUES (?,?,?,?,?)`)
      .bind(uid(), sv.v, sv.fname, Date.now(), sv.b64).run();
  }
  return { sent: 1, vendors: vendors.length, saved: toSave.length };
}

/* 재고가 주문시점 이하로 "떨어지는 순간" 텔레그램 즉시 알림.
   경계를 넘는 그 한 번만 알리므로 스팸이 되지 않는다. */
async function notifyOrderCross(env, ctx, pid, prevStock, newStock) {
  try {
    if (!env.TELEGRAM_TOKEN) return;
    const p = await env.DB.prepare(
      `SELECT name, unit, min_qty AS min, par_qty AS par,
              order_unit AS ounit, order_group AS ogrp,
              COALESCE(NULLIF(vendor,''),'미지정') AS vendor
       FROM products WHERE id=?`).bind(pid).first();
    if (!p) return;
    if (!((p.par || 0) > 0 || (p.min || 0) > 0)) return;      // 둘 다 0 → 대상 아님
    const min = p.min || 0;
    if (!(prevStock > min && newStock <= min)) return;         // 경계를 막 넘었을 때만
    const subs = (await env.DB.prepare(`SELECT chat_id FROM tg_subs`).all()).results || [];
    if (!subs.length) return;
    let need = Math.max(1, (p.par || 0) - newStock);
    let moq = "";
    if (!(p.ogrp || "").trim() && (p.ounit || 0) > 1) {
      need = Math.ceil(need / p.ounit) * p.ounit;
      moq = ` [${p.ounit}개 단위]`;
    }
    const text = `📉 발주 대상 추가\n` +
      `${p.name}${p.unit ? ` (${p.unit})` : ""}\n` +
      `현재 재고 ${newStock} (주문시점 ${min}) · 주문수량 ${need}개${moq} · 거래처: ${p.vendor}` +
      ((p.ogrp || "").trim() && (p.ounit || 0) > 1
        ? `\n※ ${p.ogrp}: 사이즈 합계 ${p.ounit}개 단위로 발주` : "");
    const send = (async () => { for (const s2 of subs) await tgSendTo(env, s2.chat_id, text); })();
    if (ctx) ctx.waitUntil(send); else await send;
  } catch (_) { /* 알림 실패가 입출고를 막지 않도록 */ }
}

async function currentStock(env, pid) {
  const row = await env.DB.prepare(`
    SELECT COALESCE(SUM(CASE WHEN type='in' THEN qty ELSE -qty END),0) AS stock
    FROM movements WHERE pid = ?
  `).bind(pid).first();
  return row ? row.stock : 0;
}

/* ---------- 라우팅 ---------- */
/* 급여정보 조회 결과 캐시 (서버 인스턴스 메모리, 1시간·최대 200건) */
const BENEFIT_CACHE = createCache({ ttlMs: 3600000, max: 200 });

async function handleApi(request, env, url, ident, ctx) {
  const path = url.pathname.replace(/^\/api/, "") || "/";
  const method = request.method;
  const body = method === "POST" ? await request.json().catch(() => ({})) : {};
  const staff = ident && ident.staff;
  const access = ident && ident.me;
  /* 화면 표시용 신원 (직원이면 아이디, 관리자면 이메일) */
  const me = staff ? { email: (staff.name ? `${staff.id} (${staff.name})` : staff.id) + (staff.admin ? " 👑" : ""),
                       id: staff.id, staff: true, admin: !!staff.admin }
                   : access;
  /* 담당자 기록: 직원 아이디 > 구글 계정 > 직접 입력 */
  const actor = staff ? staff.id : (access ? access.email : s(body.who));

  /* 현황 + 로트 + 최근 기록 */
  /* 바뀐 게 있는지만 (2026-11-27) — 화면이 15초마다 이걸로 확인하고, 달라졌을 때만 /state 를 읽는다 */
  if (path === "/state/ping" && method === "GET") {
    return json({ v: await stateVersion(env) });
  }
  if (path === "/state" && method === "GET") {
    const v = await stateVersion(env);   // 기록을 읽기 전에 먼저 — 읽는 사이 생긴 변경은 다음 확인에서 잡힌다
    const [{ products, lots }, movements] = await Promise.all([loadStateData(env), listMovements(env)]);
    return json({ products, lots: adjustLots(products, lots), movements, me, serverTime: Date.now(), v });
  }

  /* 통계표(약품·물품 — 구글시트 '간호 재고파악' 틀) — 보기는 모두, 저장은 관리자만 (2026-09-27) */
  /* ═════ 통계 '통합문서' (2026-10-01): 한 달 = 한 문서 statbook_{YYYY-MM}, 안에 시트 여러 장(이름·열·행·서식·병합·메모).
     시트 탭 '+' 로 추가·이름 바꾸기. 그 달의 문서가 아직 없으면 예전 표(statsheet_drug/goods_{달} → 월 구분 전 표)를 모아 보여 준다 */
  if (path === "/statbook" && method === "GET") {
    const kst = new Date(Date.now() + 9 * 3600 * 1000);
    const cur = kst.getUTCFullYear() + "-" + String(kst.getUTCMonth() + 1).padStart(2, "0");
    const qm = s(url.searchParams.get("month"));
    const month = /^\d{4}-\d{2}$/.test(qm) ? qm : cur;
    const keys = ((await env.DB.prepare(`SELECT key FROM meta WHERE key LIKE 'statbook_%' OR key LIKE 'statsheet_%'`).all()).results || []).map((r) => r.key);
    const months = [...new Set(keys.map((k) => (k.match(/_(\d{4}-\d{2})$/) || [])[1]).filter(Boolean))].sort();
    const row = await env.DB.prepare(`SELECT value FROM meta WHERE key=?`).bind("statbook_" + month).first();
    if (row) return json({ month, current: cur, months, book: JSON.parse(row.value), from: "book" });
    /* 예전 표에서 모으기 */
    const sheets = [];
    for (const [id, name] of [["drug", "약품통계"], ["goods", "물품통계"]]) {
      let r = await env.DB.prepare(`SELECT value FROM meta WHERE key=?`).bind("statsheet_" + id + "_" + month).first();
      let legacy = false;
      if (!r && !months.length) { r = await env.DB.prepare(`SELECT value FROM meta WHERE key=?`).bind("statsheet_" + id).first(); legacy = !!r; }
      if (r) { const v = JSON.parse(r.value); sheets.push({ name, cols: v.cols, rows: v.rows, widths: v.widths, legacy }); }
    }
    return json({ month, current: cur, months, book: sheets.length ? { sheets } : null, from: sheets.length ? "old" : "none" });
  }
  if (path === "/statbook" && method === "POST") {
    if (!(staff && staff.admin)) return json({ error: "통계표 수정은 관리자만 할 수 있습니다." }, 403);
    const month = s(body.month);
    if (!/^\d{4}-\d{2}$/.test(month)) return json({ error: "달(YYYY-MM)이 필요합니다." }, 400);
    const book = body.book;
    if (!book || !Array.isArray(book.sheets) || !book.sheets.length || book.sheets.some((x) => !x || !Array.isArray(x.cols) || !Array.isArray(x.rows)))
      return json({ error: "표 내용이 올바르지 않습니다." }, 400);
    const clean = book.sheets.slice(0, 30).map((x) => ({
      name: s(x.name).slice(0, 40) || "Sheet", cols: x.cols, rows: x.rows,
      widths: Array.isArray(x.widths) ? x.widths : undefined,
      style: x.style && typeof x.style === "object" ? x.style : undefined,
      merge: x.merge && typeof x.merge === "object" ? x.merge : undefined,
      comments: x.comments && typeof x.comments === "object" ? x.comments : undefined }));
    /* 비트 처방량을 어떤 자료로 채웠는지(같은 자료로 다시 채우지 않게) — 2026-10-04 */
    const rf = book.rxFill && typeof book.rxFill === "object" ? { month: s(book.rxFill.month), at: s(book.rxFill.at), final: !!book.rxFill.final, upto: s(book.rxFill.upto) } : undefined;
    const payload = JSON.stringify({ sheets: clean, rxFill: rf, updatedAt: Date.now(), updatedBy: actor });
    if (payload.length > 1800000) return json({ error: "통합문서가 너무 큽니다(1.8MB 초과). 시트를 나누어 주세요." }, 400);
    await env.DB.prepare(`INSERT INTO meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .bind("statbook_" + month, payload).run();
    return json({ ok: true, month });
  }

  /* 2026-10-01: 달마다 따로 저장 — 키 statsheet_{id}_{YYYY-MM}. month 를 안 주면 이번 달(한국 시각).
     예전 표(월 구분 전, 키 statsheet_{id})는 저장된 달이 하나도 없을 때만 '기존 표'로 보여 준다 — 저장하면 그 달로 들어간다 */
  if (path === "/statsheet" && method === "GET") {
    const id = url.searchParams.get("id") === "goods" ? "goods" : "drug";
    const kst = new Date(Date.now() + 9 * 3600 * 1000);
    const cur = kst.getUTCFullYear() + "-" + String(kst.getUTCMonth() + 1).padStart(2, "0");
    const qm = s(url.searchParams.get("month"));
    const month = /^\d{4}-\d{2}$/.test(qm) ? qm : cur;
    const pre = "statsheet_" + id + "_";
    const keys = ((await env.DB.prepare(`SELECT key FROM meta WHERE key LIKE ?`).bind(pre + "%").all()).results || []).map((r) => r.key);
    const months = keys.map((k) => k.slice(pre.length)).filter((m) => /^\d{4}-\d{2}$/.test(m)).sort();
    const row = await env.DB.prepare(`SELECT value FROM meta WHERE key=?`).bind(pre + month).first();
    let sheet = row ? JSON.parse(row.value) : null, legacy = false;
    if (!sheet && !months.length) {
      const old = await env.DB.prepare(`SELECT value FROM meta WHERE key=?`).bind("statsheet_" + id).first();
      if (old) { sheet = JSON.parse(old.value); legacy = true; }
    }
    return json({ id, month, current: cur, months, sheet, legacy });
  }
  if (path === "/statsheet" && method === "POST") {
    if (!(staff && staff.admin)) return json({ error: "통계표 수정은 관리자만 할 수 있습니다." }, 403);
    const id = s(body.id) === "goods" ? "goods" : "drug";
    const month = s(body.month);
    if (!/^\d{4}-\d{2}$/.test(month)) return json({ error: "달(YYYY-MM)이 필요합니다." }, 400);
    const sheet = body.sheet;
    if (!sheet || !Array.isArray(sheet.cols) || !Array.isArray(sheet.rows))
      return json({ error: "표 내용이 올바르지 않습니다." }, 400);
    const payload = JSON.stringify({ cols: sheet.cols, rows: sheet.rows, widths: Array.isArray(sheet.widths) ? sheet.widths : undefined, updatedAt: Date.now(), updatedBy: actor });
    if (payload.length > 900000) return json({ error: "표가 너무 큽니다(900KB 초과)." }, 400);
    await env.DB.prepare(`INSERT INTO meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
      .bind("statsheet_" + id + "_" + month, payload).run();
    return json({ ok: true, month });
  }

  /* 품목 숨기기 / 되돌리기 — 관리자만 (2026-09-27) */
  if (path === "/product/hide" && method === "POST") {
    if (!(staff && staff.admin)) return json({ error: "관리자만 숨기거나 되돌릴 수 있습니다." }, 403);
    const pid = s(body.id);
    if (!pid) return json({ error: "품목이 없습니다." }, 400);
    await env.DB.prepare(`UPDATE products SET hidden=? WHERE id=?`).bind(body.hidden ? 1 : 0, pid).run();
    return json({ ok: true });
  }

  /* 품목 추가 / 수정 */
  if (path === "/product" && method === "POST") {
    const name = s(body.name);
    if (!name) return json({ error: "품목명이 필요합니다." }, 400);

    const ex = normExtra(body);   // 처방단가·급여구분·급여코드·자체 코드 (안 보내면 null → 기존 값 유지)
    if (body.id) {
      await env.DB.prepare(
        `UPDATE products SET name=?, cat=?, loc=?, unit=?, bar=?, min_qty=?, par_qty=?, alt=?, price=?, vendor=?, order_unit=?, order_group=?, rx_code=COALESCE(?, rx_code), kind=COALESCE(?, kind), rx_price=COALESCE(?, rx_price), pay_type=COALESCE(?, pay_type), pay_code=COALESCE(?, pay_code), own_code=COALESCE(?, own_code) WHERE id=?`
      ).bind(name, s(body.cat), s(body.loc), s(body.unit), s(body.bar),
             n(body.min), n(body.par), s(body.alt), n(body.price), s(body.vendor),
             n(body.ounit), s(body.ogrp), body.rx === undefined ? null : s(body.rx), body.kind === undefined ? null : kindVal(body.kind),
             ex.rxPrice, ex.payType, ex.payCode, ex.ownCode, s(body.id)).run();
      return json({ ok: true, id: body.id });
    }

    const id = uid();
    const stmts = [
      env.DB.prepare(
        `INSERT INTO products (id,name,cat,loc,unit,bar,min_qty,par_qty,alt,price,vendor,order_unit,order_group,rx_code,kind,alt_of,created_at,rx_price,pay_type,pay_code,own_code)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(id, name, s(body.cat), s(body.loc), s(body.unit), s(body.bar),
             n(body.min), n(body.par), s(body.alt), n(body.price), s(body.vendor),
             n(body.ounit), s(body.ogrp), s(body.rx), kindVal(body.kind), s(body.altOf), Date.now(),
             ex.rxPrice || 0, ex.payType || "", ex.payCode || "", ex.ownCode || "")
    ];
    const init = n(body.init);
    if (init > 0) {
      stmts.push(env.DB.prepare(
        `INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) VALUES (?,?,'in',?,?,?,?,'',?,?)`
      ).bind(uid(), id, init, "초기 수량", actor, normDate(body.expiry), Date.now(), normFloor(body.floor || body.loc)));
    }
    await env.DB.batch(stmts);
    return json({ ok: true, id });
  }

  /* 품목의 일부 항목만 바꾸기 (2026-11-26) — 박스당 개수(발주단위)·입고가·처방단가·급여 구분·급여코드·자체 코드 중 보낸 것만.
     /product 수정은 안 보여도 모든 항목을 보낸 값으로 덮어써서, 오래된 화면 데이터로 다른 직원이 방금 바꾼 값을 되돌릴 수 있다 → 이 경로는 보낸 항목만 건드린다 */
  /* 재고 초기화 (2026-11-26, 관리자): 고른 품목과 그 대체 품목의 재고를 0으로 — 층·유통기한 묶음별로 같은 층·같은 기한에서 '재고 초기화' 출고 기록을 남긴다(되돌리기 가능) */
  if (path === "/product/reset-stock" && method === "POST") {
    if (!(staff && staff.admin)) return json({ error: "관리자만 재고를 초기화할 수 있습니다." }, 403);
    const ids = [...new Set((Array.isArray(body.ids) ? body.ids : []).map(s).filter(Boolean))].slice(0, 500);
    if (!ids.length) return json({ error: "초기화할 품목이 없습니다." }, 400);
    const all = new Set(ids);
    for (let i = 0; i < ids.length; i += 80) {
      const part = ids.slice(i, i + 80);
      const subs = await env.DB.prepare(`SELECT id FROM products WHERE alt_of IN (${part.map(() => "?").join(",")})`).bind(...part).all();
      for (const r of subs.results || []) all.add(r.id);
    }
    const pids = [...all];
    const cells = [];
    for (let i = 0; i < pids.length; i += 80) {
      const part = pids.slice(i, i + 80);
      const rows = await env.DB.prepare(`SELECT pid, COALESCE(floor,'') AS floor, expiry, SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS qty FROM movements WHERE pid IN (${part.map(() => "?").join(",")}) GROUP BY pid, COALESCE(floor,''), expiry`).bind(...part).all();
      cells.push(...(rows.results || []));
    }
    const plan = resetPlan(cells), now = Date.now();
    const stmts = plan.map((c) => env.DB.prepare(`INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) VALUES (?,?,'out',?,?,?,?,'',?,?)`)
      .bind(uid(), c.pid, c.qty, "재고 초기화", actor, c.expiry, now, c.floor));
    if (stmts.length) await env.DB.batch(stmts);
    return json({ ok: true, products: new Set(plan.map((c) => c.pid)).size, records: stmts.length, selected: pids.length });
  }

  if (path === "/product/fields" && method === "POST") {
    const id = s(body.id), f = normFields(body), keys = Object.keys(f);
    if (!id || !keys.length) return json({ error: "품목과 바꿀 항목이 필요합니다." }, 400);
    /* 바코드는 한 품목에만 (2026-11-26): 스캔은 바코드로 품목을 찾으므로 같은 바코드가 둘이면 엉뚱한 품목이 입출고된다 */
    if (f.bar) {
      const dup = await env.DB.prepare(`SELECT name FROM products WHERE bar=? AND id<>? LIMIT 1`).bind(f.bar, id).first();
      if (dup) return json({ error: `이미 다른 품목('${dup.name}')에 쓰는 바코드입니다.` }, 409);
    }
    const r = await env.DB.prepare(`UPDATE products SET ${keys.map((k) => FIELD_COLUMNS[k] + "=?").join(", ")} WHERE id=?`)
      .bind(...keys.map((k) => f[k]), id).run();
    if (!(r.meta && r.meta.changes > 0)) return json({ error: "품목을 찾을 수 없습니다." }, 404);
    return json({ ok: true, id, fields: f });
  }

  /* 급여정보 조회 (2026-11-26): 환경변수 HIRA_API_KEY(건강보험심사평가원 약가 정보 인증키)가 있으면 화면의 [조회] 버튼이 켜진다.
     공공데이터 서비스는 키가 있는 요청에 10~18초 걸려서(실측) 대기 30초, 같은 검색은 1시간 기억한다 */
  if (path === "/benefit/status" && method === "GET") return json({ ok: true, enabled: !!env.HIRA_API_KEY });
  if (path === "/benefit/lookup" && method === "GET") {
    if (!env.HIRA_API_KEY) return json({ error: "급여정보 API 인증이 설정되지 않았습니다." }, 400);
    const code = s(url.searchParams.get("code")), name = s(url.searchParams.get("name")), maker = s(url.searchParams.get("maker"));
    if (!code && !name && !maker) return json({ error: "조회할 급여코드나 품목명이 필요합니다." }, 400);
    const cacheKey = [code, name, maker].map((v) => v.slice(0, 100).toLowerCase()).join("|");   // 키(인증키)는 넣지 않는다
    const hit = BENEFIT_CACHE.get(cacheKey);
    if (hit) return json(hit);
    try {
      /* 인증키는 여기서만 쓴다 — 응답·오류 메시지에 URL 이나 키를 넣지 않는다 */
      const r = await fetch(buildDgamtUrl({ key: env.HIRA_API_KEY, code, name, maker, rows: 20 }), { signal: AbortSignal.timeout(30000) });
      const out = parseDgamtXml(await r.text());
      if (!out.ok) return json({ error: "급여정보 조회 실패: " + (safeMessage(friendlyMessage(out.message), env.HIRA_API_KEY) || "응답 오류") }, 502);
      const body = { ok: true, total: out.total, items: out.items.slice(0, 20).map((it) => ({ ...it, warning: itemWarning(it) })) };
      BENEFIT_CACHE.set(cacheKey, body);   // 성공한 조회만 기억
      return json(body);
    } catch (_) {
      return json({ error: "급여정보 조회 실패: 서비스에 연결하지 못했습니다." }, 502);
    }
  }

  /* 여러 품목의 층(위치)·약품/물품 한꺼번에 바꾸기 — 관리자만 (2026-10-04). loc·kind 중 준 것만 바꾼다 */
  if (path === "/product/bulk-update" && method === "POST") {
    if (!(staff && staff.admin)) return json({ error: "관리자만 한꺼번에 바꿀 수 있습니다." }, 403);
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(s).filter(Boolean).slice(0, 1000);
    if (!ids.length) return json({ error: "바꿀 품목이 없습니다." }, 400);
    /* 준 것만 바꾼다: loc · kind · hidden(선택 숨기기, 2026-10-06) */
    const sets = [], vals = [];
    if (body.loc !== undefined) { sets.push("loc=?"); vals.push(s(body.loc)); }
    if (body.kind !== undefined) { sets.push("kind=?"); vals.push(kindVal(body.kind)); }
    if (body.hidden !== undefined) { sets.push("hidden=?"); vals.push(body.hidden ? 1 : 0); }
    if (!sets.length) return json({ error: "바꿀 항목(loc·kind·hidden)이 없습니다." }, 400);
    const stmts = ids.map((id) => env.DB.prepare(`UPDATE products SET ${sets.join(", ")} WHERE id=?`).bind(...vals, id));
    await env.DB.batch(stmts);
    return json({ ok: true, updated: ids.length });
  }

  /* 비트 한 달 처방 합계 (2026-10-04) — DB 에이전트(db1.4)가 bitRx/_month_YYYY-MM 에 코드별 건수(n)·총투여량(tot)을 쓴다.
     통계표의 '처방량' 칸을 처방코드로 채우는 데 쓴다. Firestore 는 서비스 계정(FIREBASE_SA)으로 읽는다 */
  if (path === "/rxmonth" && method === "GET") {
    const month = s(url.searchParams.get("month"));
    if (!/^\d{4}-\d{2}$/.test(month)) return json({ error: "month=YYYY-MM 이 필요합니다." }, 400);
    try {
      const tok = await saAccessToken(env);
      const r = await fetch(`https://firestore.googleapis.com/v1/projects/${saCache.pid}/databases/(default)/documents/bitRx/_month_${month}`, { headers: { authorization: "Bearer " + tok } });
      if (r.status === 404) return json({ ok: true, month, found: false });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return json({ error: "Firestore 읽기 실패: " + ((d.error && d.error.message) || r.status) }, 502);
      const f = d.fields || {};
      const str = (v) => (v && (v.stringValue !== undefined ? v.stringValue : v.integerValue !== undefined ? String(v.integerValue) : v.doubleValue !== undefined ? String(v.doubleValue) : "")) || "";
      const num = (v) => Number(str(v)) || 0;
      const rows = (((f.rows || {}).arrayValue || {}).values || []).map((x) => { const g = (x.mapValue || {}).fields || {}; return { cod: str(g.cod), n: num(g.n), tot: num(g.tot) }; });
      return json({ ok: true, month, found: true, final: !!(f.final && f.final.booleanValue), upto: str(f.upto), at: str(f.at), pc: str(f.pc), rows });
    } catch (e) { return json({ error: e.message || String(e) }, 500); }
  }

  /* 여러 품목 한꺼번에 삭제 — 관리자만 (2026-09-27). 입출고 기록도 함께 지운다 */
  if (path === "/product/delete-many" && method === "POST") {
    if (!(staff && staff.admin)) return json({ error: "관리자만 선택 삭제를 할 수 있습니다." }, 403);
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(s).filter(Boolean).slice(0, 1000);
    if (!ids.length) return json({ error: "삭제할 품목이 없습니다." }, 400);
    const stmts = [];
    for (const id of ids) {
      stmts.push(env.DB.prepare(`DELETE FROM movements WHERE pid=?`).bind(id));
      stmts.push(env.DB.prepare(`DELETE FROM products  WHERE id=?`).bind(id));
    }
    await env.DB.batch(stmts);
    return json({ ok: true, deleted: ids.length });
  }

  /* 품목 삭제 */
  if (path === "/product/delete" && method === "POST") {
    const id = s(body.id);
    if (!id) return json({ error: "id가 필요합니다." }, 400);
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM movements WHERE pid=?`).bind(id),
      env.DB.prepare(`DELETE FROM products  WHERE id=?`).bind(id)
    ]);
    return json({ ok: true });
  }

  /* 입출고 (화면에서 직접 입력) */
  if (path === "/movement" && method === "POST") {
    const pid = s(body.pid);
    const type = body.type === "out" ? "out" : "in";
    const qty = n(body.qty);
    if (!pid || qty <= 0) return json({ error: "품목과 수량을 확인하세요." }, 400);

    let took = [];
    /* 개수/박스 단위 (2026-09-27 세분화): unitSel='box' → 수량 = 박스 수(낱개로 환산), 'ea' → 낱개 그대로.
       unitSel 이 없으면 예전 동작(입고 = 박스, 출고 = 낱개) — 옛 화면·스캔과의 호환 */
    const prodRow = await env.DB.prepare(`SELECT unit, order_unit AS ounit FROM products WHERE id=?`).bind(pid).first();
    const bs = boxSizeOf(prodRow || {});
    const unitSel = body.unitSel === "box" ? "box" : (body.unitSel === "ea" ? "ea" : "");
    const asBox = bs > 1 && (unitSel === "box" || (!unitSel && type === "in"));
    const inQty = asBox ? qty * bs : qty, boxIn = asBox ? { boxes: qty, per: bs } : null;
    const floor = normFloor(body.floor);   // 입출고한 층 (2026-10-06)
    const gid = (await altParentOf(env, pid)) || pid;   // 대체 품목이면 본 품목 기준으로 발주 경계 판단
    const prev = await groupStock(env, gid);
    if (type === "in") {
      const memoIn = boxIn
        ? [s(body.memo), `${boxIn.boxes}박스 입고(1박스=${boxIn.per}개)`].filter(Boolean).join(" · ")
        : s(body.memo);
      await env.DB.prepare(
        `INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) VALUES (?,?,'in',?,?,?,?,?,?,?)`
      ).bind(uid(), pid, inQty, memoIn, actor, normDate(body.expiry), s(body.lot), Date.now(), floor).run();
    } else {
      const memoOut = boxIn
        ? [s(body.memo), `${boxIn.boxes}박스 출고(1박스=${boxIn.per}개)`].filter(Boolean).join(" · ")
        : s(body.memo);
      const r = await buildOutStatements(env, pid, inQty, memoOut, actor, floor);
      await env.DB.batch(r.stmts);
      took = r.took;
      await notifyOrderCross(env, ctx, gid, prev, prev - inQty);
    }
    return json({ ok: true, took, boxIn, stock: await currentStock(env, pid) });
  }

  /* 층 간 이동 (2026-11-28): 출발 층 출고 + 도착 층 입고 짝 기록을 한 번의 묶음으로 넣는다.
     동시에 두 번 옮겨도 출발 층이 마이너스가 되지 않도록 INSERT … SELECT … WHERE 보호 조건을 단다:
     ① 도착 층 입고(먼저) — "지금 출발 층 재고 ≥ qty" (입고는 출발 층 재고를 바꾸지 않아 모든 입고가 같은 결과)
     ② 출발 층 출고(나중) — "이 묶음표의 입고 기록 수 = 계획 건수" → 부족하면 입고·출고 모두 0건 */
  if (path === "/movement/transfer" && method === "POST") {
    const t = normTransfer(body, FLOORS);
    if (t.error) return json({ error: t.error }, 400);
    const prod = await env.DB.prepare(`SELECT loc FROM products WHERE id=?`).bind(t.pid).first();
    if (!prod) return json({ error: "품목을 찾을 수 없습니다." }, 404);
    const fs = await floorStockOf(env, t.pid, t.from);
    if (fs.unassigned !== 0) return json({ error: "층을 알 수 없는 재고가 있어 이동할 수 없습니다. 품목 수정에서 위치(층)를 지정해 주세요." }, 409);
    const lack = () => json({ error: "출발 층 재고가 부족합니다. (다른 곳에서 먼저 이동했을 수 있습니다)" }, 409);
    if (fs.sys < t.qty) return lack();
    const lots = ((await env.DB.prepare(`SELECT expiry, SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS qty FROM movements WHERE pid = ? AND expiry <> '' GROUP BY expiry HAVING qty > 0 ORDER BY expiry`).bind(t.pid).all()).results) || [];
    const { ins, outs } = transferPairs(planOut(lots, t.qty), t.from, t.to);
    const tag = newTransferTag(), memo = transferMemo(t.from, t.to, tag, t.memo), now = Date.now(), locFloor = floorOfLoc(prod.loc);
    const INS = `INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) SELECT ?,?,?,?,?,?,?,'',?,?`;
    const GUARD_IN = `WHERE (SELECT COALESCE(SUM(CASE WHEN type='in' THEN qty ELSE -qty END),0) FROM movements WHERE pid=? AND COALESCE(NULLIF(floor,''), ?) = ?) >= ?`;
    const GUARD_OUT = `WHERE (SELECT COUNT(*) FROM movements WHERE pid=? AND type='in' AND memo=?) = ?`;
    const stmts = [
      ...ins.map((r) => env.DB.prepare(`${INS} ${GUARD_IN}`).bind(uid(), t.pid, "in", r.qty, memo, actor, r.expiry, now, r.floor, t.pid, locFloor, t.from, t.qty)),
      ...outs.map((r) => env.DB.prepare(`${INS} ${GUARD_OUT}`).bind(uid(), t.pid, "out", r.qty, memo, actor, r.expiry, now, r.floor, t.pid, memo, ins.length)),
    ];
    const res = await env.DB.batch(stmts);
    const written = res.slice(0, ins.length).reduce((a, r) => a + ((r.meta && r.meta.changes) || 0), 0);
    if (written === 0) return lack();
    return json({ ok: true, stock: await currentStock(env, t.pid), floors: await floorsOfProduct(env, t.pid, prod.loc) });
  }

  /* 입출고 취소(되돌리기): 원본은 지우지 않고 반대 방향의 '취소' 기록을 만든다 — 감사 이력 보존 */
  if (path === "/movement/cancel" && method === "POST") {
    const mid = s(body.id);
    if (!mid) return json({ error: "기록 id가 필요합니다." }, 400);
    const orig = await env.DB.prepare(`SELECT * FROM movements WHERE id=?`).bind(mid).first();
    if (!orig) return json({ error: "기록을 찾을 수 없습니다." }, 404);
    if ((orig.memo || "").startsWith("취소:")) return json({ error: "취소 기록은 다시 취소할 수 없습니다." }, 400);
    const tm = parseTransferMemo(orig.memo);
    if (tm) {
      /* 층 이동 기록 — 같은 묶음표의 모든 기록을 역방향 이동으로 함께 취소 (보호 조건 방식은 /movement/transfer 와 같다) */
      const grp = (((await env.DB.prepare(`SELECT * FROM movements WHERE pid=? AND memo LIKE ?`).bind(orig.pid, `층 이동 (%) · ${tm.tag}%`).all()).results) || [])
        .filter((r) => { const x = parseTransferMemo(r.memo); return x && x.tag === tm.tag; });
      const ids = grp.map((r) => r.id);
      const done = await env.DB.prepare(`SELECT id FROM movements WHERE pid=? AND memo IN (${ids.map(() => "?").join(",")}) LIMIT 1`).bind(orig.pid, ...ids.map((i) => `취소:${i}`)).first();
      if (done) return json({ error: "이미 취소된 기록입니다." }, 400);
      const isAdm = !!(staff && staff.admin);
      if (!isAdm && !(orig.who === actor && Date.now() - (orig.ts || 0) <= 30 * 60 * 1000))
        return json({ error: "본인 기록은 30분 이내에만 취소할 수 있습니다. (그 외는 관리자에게 요청하세요)" }, 403);
      const prod = await env.DB.prepare(`SELECT loc FROM products WHERE id=?`).bind(orig.pid).first();
      const locFloor = floorOfLoc(prod && prod.loc);
      const gIns = grp.filter((r) => r.type === "in"), gOuts = grp.filter((r) => r.type === "out");   // 원래 입고(도착 층)·출고(출발 층)
      const need = gIns.reduce((a, r) => a + (r.qty || 0), 0), now = Date.now();
      const INS = `INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) SELECT ?,?,?,?,?,?,?,?,?,?`;
      /* 같은 묶음의 취소 기록 수 C 를 '차례표'로 쓴다 — 동시에 두 번 취소해도 한 쪽 묶음만 들어간다:
         더하는 쪽 i 번째 행은 C=i, 줄이는 쪽 j 번째 행은 C=(더하는 쪽 건수)+j 일 때만 */
      const claimed = ids.map((i) => `취소:${i}`);
      const CLAIM = `(SELECT COUNT(*) FROM movements WHERE pid=? AND memo IN (${claimed.map(() => "?").join(",")})) = ?`;
      const GUARD_IN = `WHERE (SELECT COALESCE(SUM(CASE WHEN type='in' THEN qty ELSE -qty END),0) FROM movements WHERE pid=? AND COALESCE(NULLIF(floor,''), ?) = ?) >= ? AND ${CLAIM}`;
      const GUARD_OUT = `WHERE ${CLAIM}`;
      const row = (r, type) => [uid(), r.pid, type, r.qty, `취소:${r.id}`, actor, r.expiry || "", r.lot || "", now, r.floor || ""];
      const stmts = [
        ...gOuts.map((r, i) => env.DB.prepare(`${INS} ${GUARD_IN}`).bind(...row(r, "in"), r.pid, locFloor, tm.to, need, orig.pid, ...claimed, i)),
        ...gIns.map((r, j) => env.DB.prepare(`${INS} ${GUARD_OUT}`).bind(...row(r, "out"), orig.pid, ...claimed, gOuts.length + j)),
      ];
      const res = await env.DB.batch(stmts);
      const written = res.slice(0, gOuts.length).reduce((a, r) => a + ((r.meta && r.meta.changes) || 0), 0);
      if (gOuts.length && written === 0) {
        const again = await env.DB.prepare(`SELECT id FROM movements WHERE pid=? AND memo IN (${claimed.map(() => "?").join(",")}) LIMIT 1`).bind(orig.pid, ...claimed).first();
        if (again) return json({ error: "이미 취소된 기록입니다." }, 400);
        return json({ error: "도착 층 재고가 부족해 취소할 수 없습니다." }, 409);
      }
      return json({ ok: true, stock: await currentStock(env, orig.pid) });
    }
    const dup = await env.DB.prepare(`SELECT id FROM movements WHERE memo LIKE ?`).bind(`취소:${mid}%`).first();
    if (dup) return json({ error: "이미 취소된 기록입니다." }, 400);
    const isAdm = !!(staff && staff.admin);
    const fresh = Date.now() - (orig.ts || 0) <= 30 * 60 * 1000;
    if (!isAdm && !(orig.who === actor && fresh))
      return json({ error: "본인 기록은 30분 이내에만 취소할 수 있습니다. (그 외는 관리자에게 요청하세요)" }, 403);
    await env.DB.prepare(
      `INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).bind(uid(), orig.pid, orig.type === "in" ? "out" : "in", orig.qty,
           `취소:${mid}`, actor, orig.expiry || "", orig.lot || "", Date.now(), orig.floor || "").run();   // 같은 층으로 되돌린다
    return json({ ok: true, stock: await currentStock(env, orig.pid) });
  }

  /* 로트(입고 묶음)별 유통기한 수정 — 같은 기한의 기록을 일괄 변경, 수정 이력은 0수량 기록으로 남김 */
  if (path === "/lot/expiry" && method === "POST") {
    const pid = s(body.pid), from = s(body.from), to = normDate(body.to);
    if (!pid || !from) return json({ error: "품목과 기존 유통기한이 필요합니다." }, 400);
    if (!to) return json({ error: "새 유통기한 형식이 올바르지 않습니다. (예: 2027-05-31)" }, 400);
    const r = await env.DB.prepare(`UPDATE movements SET expiry=? WHERE pid=? AND expiry=?`)
      .bind(to, pid, from).run();
    await env.DB.prepare(
      `INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts) VALUES (?,?,'in',0,?,?,?,'',?)`
    ).bind(uid(), pid, `유통기한 수정: ${from} → ${to}`, actor, to, Date.now()).run();
    return json({ ok: true, changed: (r.meta && r.meta.changes) || 0 });
  }

  /* 층별 재고 맞추기 (2026-10-06, 품목 수정 창) — {pid, floors:{"3층":5,"10층":12}}.
     지금 층별 재고와의 차이만큼 그 층에 입고/출고 기록을 남긴다(출고는 유통기한 빠른 묶음부터) */
  /* ===== 재고 실사 (2026-11-26) =====
     층별로 직원이 실제 수량을 세어 넣고(/count/line), 관리자가 확정(/count/finish)하면 차이만큼 조정 기록이 남는다.
     조정량 = 센 수량 − 센 순간의 전산 재고(서버가 계산) → 세는 동안의 입출고가 섞이지 않는다. 확정 전에는 재고가 바뀌지 않는다.
     한 층에는 진행 중인 실사가 하나뿐이다(같은 품목이 두 실사에서 두 번 조정되는 것을 막음).
     counts.rev 는 센 값이 바뀔 때마다 1씩 오르는 번호 — 확정이 "검토한 그 상태 그대로일 때만" 반영되게 한다. */
  if (path === "/count/start" && method === "POST") {
    const floor = s(body.floor), kind = ["약품", "물품"].includes(s(body.kind)) ? s(body.kind) : "";
    if (!FLOORS.includes(floor)) return json({ error: "층을 골라 주세요." }, 400);
    const findOpen = () => env.DB.prepare(`SELECT id, name, kind FROM counts WHERE status='open' AND floor=? LIMIT 1`).bind(floor).first();
    const open = await findOpen();
    if (open) return json({ ok: true, id: open.id, existing: true, name: open.name, kind: open.kind });
    const d = new Date(Date.now() + 9 * 3600 * 1000), id = uid();   // 이름 기본값은 한국 날짜
    const name = s(body.name).slice(0, 60) || `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${floor}${kind ? " " + kind : ""} 실사`;
    /* 전산 수량을 숨기는 것(블라인드)은 관리자만 끌 수 있다 */
    const blind = staff && staff.admin && (body.blind === false || body.blind === 0) ? 0 : 1;
    try {
      await env.DB.prepare(`INSERT INTO counts (id,name,floor,kind,status,blind,created_by,created_at,rev) VALUES (?,?,?,?, 'open',?,?,?,0)`)
        .bind(id, name, floor, kind, blind, actor, Date.now()).run();
    } catch (e) {   // 동시에 두 번 눌러 같은 층에 열린 실사가 이미 생겼다(유니크 인덱스) → 그것을 이어서 연다
      const again = await findOpen();
      if (again) return json({ ok: true, id: again.id, existing: true, name: again.name, kind: again.kind });
      throw e;
    }
    return json({ ok: true, id, existing: false });
  }
  if (path === "/count/list" && method === "GET") {
    const { results } = await env.DB.prepare(`SELECT c.id, c.name, c.floor, c.kind, c.status, c.blind, c.created_by AS createdBy, c.created_at AS createdAt, c.finished_at AS finishedAt,
        (SELECT COUNT(*) FROM count_lines l WHERE l.count_id = c.id) AS counted FROM counts c ORDER BY c.created_at DESC LIMIT 50`).all();
    return json({ counts: results || [] });
  }
  if (path === "/count/get" && method === "GET") {
    const id = s(url.searchParams.get("id"));
    const c = await env.DB.prepare(`SELECT id, name, floor, kind, status, blind, COALESCE(rev,0) AS rev, created_by AS createdBy, created_at AS createdAt, finished_at AS finishedAt FROM counts WHERE id=?`).bind(id).first();
    if (!c) return json({ error: "실사를 찾을 수 없습니다." }, 404);
    /* 전산 수량은 블라인드가 아니거나, 관리자가 검토할 때만 내려준다 */
    const showSys = !c.blind || (url.searchParams.get("review") === "1" && !!(staff && staff.admin));
    const products = await listProducts(env);
    await attachFloors(env, products);
    const targets = products.filter((p) => !p.hidden && ((p.floors[c.floor] || 0) !== 0 || floorOfLoc(p.loc) === c.floor))   // 마이너스 재고도 대상(실사가 꼭 필요)
      .map((p) => (showSys ? { pid: p.id, sys: p.floors[c.floor] || 0 } : { pid: p.id }));
    const { results } = await env.DB.prepare(`SELECT pid, counted, sys_at_count AS sysAtCount, counted_by AS "by", counted_at AS "at" FROM count_lines WHERE count_id=? ORDER BY counted_at DESC`).bind(id).all();
    const lines = (results || []).map((l) => (showSys ? l : { pid: l.pid, counted: l.counted, by: l.by, at: l.at }));
    return json({ count: c, targets, lines });
  }
  if (path === "/count/line" && method === "POST") {
    const id = s(body.id), pid = s(body.pid), qty = normCountQty(body.qty);
    if (qty === null) return json({ error: "수량은 0 이상의 숫자로 넣어 주세요." }, 400);
    const c = await env.DB.prepare(`SELECT floor, status, blind FROM counts WHERE id=?`).bind(id).first();
    if (!c) return json({ error: "실사를 찾을 수 없습니다." }, 404);
    if (c.status !== "open") return json({ error: "이미 끝났거나 취소된 실사입니다." }, 409);
    if (!(await env.DB.prepare(`SELECT 1 AS x FROM products WHERE id=?`).bind(pid).first())) return json({ error: "품목을 찾을 수 없습니다." }, 404);
    const fs = await floorStockOf(env, pid, c.floor);
    /* 층을 알 수 없는 재고(층도 위치의 층도 없음)가 있으면 어느 층 재고인지 몰라 조정이 어긋난다 → 위치(층)를 먼저 지정하게 한다 */
    if (fs.unassigned) return json({ error: "이 품목에는 어느 층인지 알 수 없는 재고가 있습니다. 품목 수정에서 위치(층)를 먼저 지정한 뒤 실사해 주세요." }, 409);
    const at = Date.now();
    /* 센 값 저장과 rev 올리기를 한 묶음으로 — 상태가 open 일 때만. 확정과 겹쳐도 확정된 실사에 값이 섞이지 않는다 */
    const res = await env.DB.batch([
      env.DB.prepare(`INSERT INTO count_lines (count_id,pid,counted,sys_at_count,counted_by,counted_at)
          SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM counts WHERE id=? AND status='open')
          ON CONFLICT(count_id,pid) DO UPDATE SET counted=excluded.counted, sys_at_count=excluded.sys_at_count, counted_by=excluded.counted_by, counted_at=excluded.counted_at`)
        .bind(id, pid, qty, fs.sys, actor, at, id),
      env.DB.prepare(`UPDATE counts SET rev = COALESCE(rev,0) + 1 WHERE id=? AND status='open'`).bind(id),
    ]);
    if (!(res[0].meta && res[0].meta.changes > 0)) return json({ error: "이미 끝났거나 취소된 실사입니다." }, 409);
    const line = { pid, counted: qty, by: actor, at };
    if (!c.blind) line.sysAtCount = fs.sys;
    return json({ ok: true, line });
  }
  if (path === "/count/cancel" && method === "POST") {
    if (!(staff && staff.admin)) return json({ error: "관리자만 실사를 취소할 수 있습니다." }, 403);
    const r = await env.DB.prepare(`UPDATE counts SET status='cancelled', finished_by=?, finished_at=? WHERE id=? AND status='open'`).bind(actor, Date.now(), s(body.id)).run();
    if (!(r.meta && r.meta.changes > 0)) return json({ error: "진행 중인 실사가 아닙니다." }, 409);
    return json({ ok: true });
  }
  /* 확정: 조정 기록과 '확정됨' 표시를 한 번의 묶음(원자적)으로 넣는다. 모든 문장이 "아직 open 이고 rev 가 읽은 값 그대로일 때만" 조건을 달고 있어
     동시에 두 번 확정하거나 확정 도중 새 값이 들어와도 한쪽만 반영되고, 도중에 실패하면 아무것도 남지 않는다. */
  if (path === "/count/finish" && method === "POST") {
    if (!(staff && staff.admin)) return json({ error: "관리자만 실사를 확정할 수 있습니다." }, 403);
    const id = s(body.id), excluded = (Array.isArray(body.excluded) ? body.excluded : []).map(s);
    const c = await env.DB.prepare(`SELECT name, floor, status, COALESCE(rev,0) AS rev FROM counts WHERE id=?`).bind(id).first();
    if (!c) return json({ error: "실사를 찾을 수 없습니다." }, 404);
    if (c.status !== "open") return json({ error: "이미 끝났거나 취소된 실사입니다." }, 409);
    /* 관리자가 검토한 뒤 센 값이 바뀌었으면 다시 검토하게 한다 (rev 를 보내지 않는 호출도 아래 묶음 조건으로 막힌다) */
    if (body.rev !== undefined && Number(body.rev) !== c.rev) return json({ error: "검토한 뒤 새로 입력된 값이 있습니다. 다시 검토해 주세요.", stale: true }, 409);
    const lines = ((await env.DB.prepare(`SELECT l.pid AS pid, l.counted AS counted, l.sys_at_count AS sysAtCount, l.counted_at AS at, p.name AS name, p.loc AS loc FROM count_lines l JOIN products p ON p.id = l.pid WHERE l.count_id=?`).bind(id).all()).results) || [];
    const active = lines.filter((l) => !excluded.includes(l.pid));
    /* 센 뒤에 '조정 전제'가 깨진 품목은 확정하지 않고 알린다: ① 그 층의 층별 재고 조정·입출고 취소 ② 위치(층)가 바뀌어 센 순간과 층 귀속이 달라진 것 */
    const conflicts = [];
    for (let i = 0; i < active.length; i += 80) {
      const part = active.slice(i, i + 80), ph = part.map(() => "?").join(","), pids = part.map((l) => l.pid);
      const fix = ((await env.DB.prepare(`SELECT pid, MAX(ts) AS ts FROM movements WHERE pid IN (${ph}) AND (COALESCE(floor,'')='' OR floor=?) AND (memo LIKE '층별 재고 조정%' OR memo LIKE '취소:%') GROUP BY pid`).bind(...pids, c.floor).all()).results) || [];
      const cur = ((await env.DB.prepare(`SELECT pid, COALESCE(floor,'') AS f, SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS q FROM movements WHERE pid IN (${ph}) GROUP BY pid, COALESCE(floor,'')`).bind(...pids).all()).results) || [];
      const since = ((await env.DB.prepare(`SELECT m.pid AS pid, COALESCE(m.floor,'') AS f, SUM(CASE WHEN m.type='in' THEN m.qty ELSE -m.qty END) AS q FROM movements m JOIN count_lines l ON l.pid = m.pid AND l.count_id = ? WHERE m.pid IN (${ph}) AND m.ts > l.counted_at GROUP BY m.pid, COALESCE(m.floor,'')`).bind(id, ...pids).all()).results) || [];
      for (const l of part) {
        const lf = floorOfLoc(l.loc), mine = (rows) => rows.filter((r) => r.pid === l.pid);
        const fixed = fix.find((r) => r.pid === l.pid && r.ts > l.at) && adjustment(l.counted, l.sysAtCount) !== 0;
        /* 일관성: 지금 그 층 재고 = 센 순간 전산 + 센 뒤 그 층 입출고 — 위치 변경 등으로 깨지면 충돌 */
        const moved = floorTotal(mine(cur), c.floor, lf) !== l.sysAtCount + floorTotal(mine(since), c.floor, lf);
        if (fixed || moved) conflicts.push({ pid: l.pid, name: l.name });
      }
    }
    if (conflicts.length) return json({ error: `센 뒤에 재고 조정·입출고 취소가 있었거나 위치(층)가 바뀐 품목이 있어 확정할 수 없습니다: ${conflicts.slice(0, 5).map((x) => x.name).join(", ")}${conflicts.length > 5 ? " 외 " + (conflicts.length - 5) + "개" : ""}. 다시 세거나 [제외]해 주세요.`, conflicts }, 409);
    /* 줄어드는 조정의 유통기한 묶음은 한 번에 읽는다 */
    const outPids = active.filter((l) => adjustment(l.counted, l.sysAtCount) < 0).map((l) => l.pid), lotsBy = {};
    for (let i = 0; i < outPids.length; i += 80) {
      const part = outPids.slice(i, i + 80);
      const rows = ((await env.DB.prepare(`SELECT pid, expiry, SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS qty FROM movements WHERE pid IN (${part.map(() => "?").join(",")}) AND expiry <> '' GROUP BY pid, expiry HAVING qty > 0 ORDER BY expiry`).bind(...part).all()).results) || [];
      for (const r of rows) (lotsBy[r.pid] = lotsBy[r.pid] || []).push({ expiry: r.expiry, qty: r.qty });
    }
    const GUARD = `WHERE EXISTS (SELECT 1 FROM counts WHERE id=? AND status='open' AND COALESCE(rev,0)=?)`;
    const ins = (pid, type, qty, memo, expiry, now) => env.DB.prepare(`INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) SELECT ?,?,?,?,?,?,?,'',?,? ${GUARD}`)
      .bind(uid(), pid, type, qty, memo, actor, expiry, now, c.floor, id, c.rev);
    const stmts = [], now = Date.now();
    for (const l of active) {
      const d = adjustment(l.counted, l.sysAtCount);
      if (!d) continue;
      const memo = `실사 조정 (${c.name} · ${l.sysAtCount}→${l.counted})`;
      if (d > 0) stmts.push(ins(l.pid, "in", d, memo, "", now));
      else for (const o of planOut(lotsBy[l.pid], -d)) stmts.push(ins(l.pid, "out", o.qty, memo, o.expiry, now));
    }
    stmts.push(env.DB.prepare(`UPDATE counts SET status='done', finished_by=?, finished_at=? WHERE id=? AND status='open' AND COALESCE(rev,0)=?`).bind(actor, now, id, c.rev));
    const res = await env.DB.batch(stmts);
    const last = res[res.length - 1];
    if (!(last && last.meta && last.meta.changes > 0)) return json({ error: "다른 곳에서 이미 확정했거나 그 사이 새 값이 입력됐습니다. 다시 확인해 주세요.", stale: true }, 409);
    const sm = summarize(active, []);
    return json({ ok: true, adjusted: sm.items, plus: sm.plus, minus: sm.minus });
  }

  if (path === "/product/floor-stock" && method === "POST") {
    const pid = s(body.pid);
    const want = body.floors && typeof body.floors === "object" ? body.floors : null;
    if (!pid || !want) return json({ error: "품목과 층별 수량이 필요합니다." }, 400);
    const prod = await env.DB.prepare(`SELECT loc FROM products WHERE id=?`).bind(pid).first();
    if (!prod) return json({ error: "품목을 찾을 수 없습니다." }, 404);
    const cur = {};
    const rows = (await env.DB.prepare(`SELECT COALESCE(floor,'') AS floor, SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS qty FROM movements WHERE pid=? GROUP BY COALESCE(floor,'')`).bind(pid).all()).results || [];
    for (const r of rows) { const k = r.floor || floorOfLoc(prod.loc); cur[k] = (cur[k] || 0) + (r.qty || 0); }
    const stmts = [], changed = [];
    for (const f of FLOORS) {
      if (want[f] === undefined || want[f] === null || want[f] === "") continue;
      const target = Math.max(0, n(want[f])), diff = target - (cur[f] || 0);
      if (!diff) continue;
      if (diff > 0) stmts.push(env.DB.prepare(`INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) VALUES (?,?,'in',?,?,?,'','',?,?)`)
        .bind(uid(), pid, diff, `층별 재고 조정 (${f} ${cur[f] || 0}→${target})`, actor, Date.now(), f));
      else { const r = await buildOutStatements(env, pid, -diff, `층별 재고 조정 (${f} ${cur[f] || 0}→${target})`, actor, f); stmts.push(...r.stmts); }
      changed.push(f);
    }
    if (stmts.length) await env.DB.batch(stmts);
    return json({ ok: true, changed });
  }

  /* 유통기한 나누기 (2026-10-06) — 이미 있는 재고 중 qty 개에 유통기한 to 를 붙인다. from = 지금 기한('' = 기한 없는 재고).
     총 재고는 그대로: from 묶음에서 qty 출고 + to 묶음으로 qty 입고 (층은 비워 둠 → 층별 재고도 그대로) */
  if (path === "/lot/split" && method === "POST") {
    const pid = s(body.pid), from = s(body.from), to = normDate(body.to), qty = n(body.qty);
    if (!pid || qty <= 0) return json({ error: "품목과 개수를 확인하세요." }, 400);
    if (!to) return json({ error: "유통기한 형식이 올바르지 않습니다. (예: 2027-05-31)" }, 400);
    if (from && normDate(from) === to) return json({ error: "같은 유통기한입니다." }, 400);
    const stock = await currentStock(env, pid);
    const lots = (await env.DB.prepare(`SELECT expiry, SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS qty FROM movements WHERE pid=? AND expiry<>'' GROUP BY expiry HAVING qty>0`).bind(pid).all()).results || [];
    const lotSum = lots.reduce((a, l) => a + l.qty, 0);
    const avail = from ? ((lots.find((l) => l.expiry === from) || {}).qty || 0) : Math.max(0, stock - lotSum);
    if (qty > avail) return json({ error: `${from ? from + " 묶음" : "유통기한 없는 재고"}가 ${avail}개뿐입니다.` }, 400);
    const memo = `유통기한 지정: ${qty}개 ${from || "기한 없음"} → ${to}`;
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) VALUES (?,?,'out',?,?,?,?,'',?,'')`).bind(uid(), pid, qty, memo, actor, from, Date.now()),
      env.DB.prepare(`INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) VALUES (?,?,'in',?,?,?,?,'',?,'')`).bind(uid(), pid, qty, memo, actor, to, Date.now())
    ]);
    return json({ ok: true });
  }

  /* 유통기한 정리 (2026-10-07 다시 만듦) — 이미 들어와 있는 재고를 유통기한 묶음으로 나눈다.
     body.lots = [{expiry, qty}] (유통기한 있는 묶음만, 합계 ≤ 현재 재고). 나머지는 '유통기한 없음'.
     총 재고·층별 재고는 그대로: 묶음마다 차이만큼 그 기한으로 입·출고하고, 그 합계만큼 '기한 없음'을 반대로 맞춘다(층 비움 → 층별 합 0) */
  if (path === "/lot/set" && method === "POST") {
    const pid = s(body.pid);
    if (!pid) return json({ error: "품목이 없습니다." }, 400);
    const want = {};
    for (const l of Array.isArray(body.lots) ? body.lots : []) {
      const q = Math.floor(n(l && l.qty));
      if (!(q >= 0)) return json({ error: "개수를 확인하세요." }, 400);
      if (!q) continue;
      const e = normDate(l && l.expiry);
      if (!e) return json({ error: `유통기한 형식이 올바르지 않습니다: ${s(l && l.expiry) || "(빈 칸)"} (예: 2027-05-31)` }, 400);
      want[e] = (want[e] || 0) + q;
    }
    const stock = await currentStock(env, pid);
    const wantSum = Object.values(want).reduce((a, b) => a + b, 0);
    if (wantSum > stock) return json({ error: `유통기한 묶음 합계(${wantSum}개)가 현재 재고(${stock}개)보다 많습니다.` }, 400);
    const raw = {};
    for (const l of (await env.DB.prepare(`SELECT expiry, SUM(CASE WHEN type='in' THEN qty ELSE -qty END) AS qty FROM movements WHERE pid=? AND expiry<>'' GROUP BY expiry`).bind(pid).all()).results || []) raw[l.expiry] = l.qty;
    const now = Date.now(), stmts = [], memo = "유통기한 정리";
    let net = 0;
    for (const e of new Set([...Object.keys(raw), ...Object.keys(want)])) {
      const cur = raw[e] || 0, diff = (want[e] || 0) - cur;   // 기록상 그 기한 잔량 → 원하는 개수
      if (!diff) continue;
      net += diff;
      stmts.push(env.DB.prepare(`INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) VALUES (?,?,?,?,?,?,?,'',?,'')`)
        .bind(uid(), pid, diff > 0 ? "in" : "out", Math.abs(diff), `${memo}: ${e} ${cur}→${want[e] || 0}`, actor, e, now));
    }
    if (net) stmts.push(env.DB.prepare(`INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) VALUES (?,?,?,?,?,?,'','',?,'')`)
      .bind(uid(), pid, net > 0 ? "out" : "in", Math.abs(net), `${memo}: 유통기한 없음 ${net > 0 ? "→ 기한 지정" : "← 기한 해제"} ${Math.abs(net)}개`, actor, now));
    if (stmts.length) await env.DB.batch(stmts);
    return json({ ok: true, changed: stmts.length });
  }

  /* 대체 품목 빼기 (2026-10-06) — 본 품목 수정 창에서 대체품목 이름을 지우면: 연결을 끊고 숨긴다(기록은 남김, 숨긴 목록에서 되돌릴 수 있음) */
  if (path === "/product/sub-remove" && method === "POST") {
    const id = s(body.id);
    if (!id) return json({ error: "id가 필요합니다." }, 400);
    await env.DB.prepare(`UPDATE products SET hidden=1, alt_of='' WHERE id=? AND COALESCE(alt_of,'')<>''`).bind(id).run();
    return json({ ok: true });
  }

  /* 스캐너 전용: 바코드 하나로 입고/출고 */
  if (path === "/scan" && method === "POST") {
    const raw = s(body.bar);
    const mode = body.mode === "out" ? "out" : "in";
    const qty = Math.max(1, n(body.qty) || 1);
    if (!raw) return json({ error: "바코드가 비어 있습니다." }, 400);

    const p = await findByBarcode(env, raw);
    if (!p) return json({ notFound: true, bar: raw, gs1: parseGs1(raw) });
    /* 찾기만 (2026-10-16): 스캔 출고 때 '박스/개수 · 수량'을 묻기 전에 품목·재고·박스 크기만 — 입출고는 하지 않는다 */
    if (body.lookup) return json({ ok: true, lookup: true, product: p, stock: await currentStock(env, p.id), boxSize: boxSizeOf(p) });

    /* 스캔 화면에서 선택한 보관위치: 품목에 위치가 비어 있으면 자동 저장 */
    const locSel = s(body.loc);
    if (locSel && !(p.loc || "").trim()) {
      await env.DB.prepare(`UPDATE products SET loc=? WHERE id=?`).bind(locSel, p.id).run();
      p.loc = locSel;
    }

    let took = [];
    /* 스캔 입고 = 박스 단위(박스 크기가 있으면 1스캔 = 1박스), 출고 = 낱개 */
    const bs = boxSizeOf(p);
    let appliedQty = qty, boxIn = null;
    if (mode === "in" && bs > 1 && body.unit !== "ea") { appliedQty = qty * bs; boxIn = { boxes: qty, per: bs }; }   // unit:'ea' = 개수 단위 입고(2026-10-16) — 박스로 곱하지 않음
    const floor = normFloor(body.floor || locSel);   // 이 기기의 층 = 입출고한 층 (2026-10-06)
    const gid = (await altParentOf(env, p.id)) || p.id;
    const prev = await groupStock(env, gid);
    if (mode === "in") {
      const g = parseGs1(raw);
      const expiry = normDate(body.expiry) || g.expiry;
      await env.DB.prepare(
        `INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) VALUES (?,?,'in',?,?,?,?,?,?,?)`
      ).bind(uid(), p.id, appliedQty,
             boxIn ? `스캔 입고 ${boxIn.boxes}박스(1박스=${boxIn.per}개)` : "스캔 입고",
             actor, expiry, g.lot, Date.now(), floor).run();
    } else {
      const r = await buildOutStatements(env, p.id, qty, "스캔 출고", actor, floor);
      await env.DB.batch(r.stmts);
      took = r.took;
      await notifyOrderCross(env, ctx, gid, prev, prev - qty);
    }
    return json({ ok: true, product: p, mode, qty: appliedQty, boxIn, took, stock: await currentStock(env, p.id) });
  }

  /* CSV 일괄 가져오기
     열: 품목명,카테고리,보관위치,단위,바코드,최소수량(주문시점),현재수량,단가,거래처,유통기한,필요수량,대체품목 */
  if (path === "/import" && method === "POST") {
    const rows = Array.isArray(body.rows) ? body.rows : [];
    const existing = new Set((await listProducts(env)).map((p) => p.name));
    let added = 0, skipped = 0;
    const stmts = [];
    for (const r of rows) {
      const name = s(r[0]);
      if (!name || existing.has(name)) { skipped++; continue; }
      existing.add(name);
      const id = uid();
      stmts.push(env.DB.prepare(
        `INSERT INTO products (id,name,cat,loc,unit,bar,min_qty,par_qty,alt,price,vendor,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(id, name, s(r[1]), s(r[2]), s(r[3]), s(r[4]), n(r[5]), n(r[10]), s(r[11]), n(r[7]), s(r[8]), Date.now()));
      const qty = n(r[6]);
      if (qty > 0) {
        stmts.push(env.DB.prepare(
          `INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts) VALUES (?,?,'in',?,?,?,?,'',?)`
        ).bind(uid(), id, qty, "CSV 가져오기", actor, normDate(r[9]), Date.now()));
      }
      added++;
    }
    for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
    return json({ ok: true, added, skipped });
  }

  /* 백업 / 복원 */
  if (path === "/backup" && method === "GET") {
    const [p, m] = await Promise.all([
      env.DB.prepare(`SELECT * FROM products`).all(),
      env.DB.prepare(`SELECT * FROM movements ORDER BY ts`).all()
    ]);
    return json({ products: p.results || [], movements: m.results || [], at: Date.now() });
  }

  if (path === "/restore" && method === "POST") {
    const products = Array.isArray(body.products) ? body.products : null;
    const movements = Array.isArray(body.movements) ? body.movements : null;
    if (!products || !movements) return json({ error: "백업 형식이 다릅니다." }, 400);

    const stmts = [
      env.DB.prepare(`DELETE FROM movements`),
      env.DB.prepare(`DELETE FROM products`),
      /* 진행 중인 재고 실사는 복원으로 기준이 바뀌므로 취소한다 (센 순간의 전산 값이 더 이상 맞지 않음) */
      env.DB.prepare(`UPDATE counts SET status='cancelled', finished_at=? WHERE status='open'`).bind(Date.now())
    ];
    for (const p of products) {
      stmts.push(env.DB.prepare(
        `INSERT INTO products (id,name,cat,loc,unit,bar,min_qty,par_qty,alt,price,vendor,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).bind(s(p.id) || uid(), s(p.name), s(p.cat), s(p.loc), s(p.unit), s(p.bar),
             n(p.min_qty ?? p.min), n(p.par_qty ?? p.par), s(p.alt),
             n(p.price), s(p.vendor), n(p.created_at) || Date.now()));
    }
    for (const m of movements) {
      stmts.push(env.DB.prepare(
        `INSERT INTO movements (id,pid,type,qty,memo,who,expiry,lot,ts,floor) VALUES (?,?,?,?,?,?,?,?,?,?)`
      ).bind(s(m.id) || uid(), s(m.pid), m.type === "out" ? "out" : "in",
             n(m.qty), s(m.memo), s(m.who), normDate(m.expiry), s(m.lot), n(m.ts) || Date.now(),
             s(m.floor)));   // 층 기록을 버리면 복원 뒤 모든 재고가 품목 위치 층으로 합쳐진다
    }
    for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
    return json({ ok: true, products: products.length, movements: movements.length });
  }

  /* 통계: 최근 12개월 월별 입출고·지출 + 출고 TOP + 거래처별 이번달 입고금액 */
  if (path === "/stats" && method === "GET") {
    const cutoff = Date.now() - 370 * 86400000;
    const [monthly, top, vmonth] = await Promise.all([
      env.DB.prepare(`
        SELECT strftime('%Y-%m', datetime(m.ts/1000,'unixepoch')) AS ym,
               SUM(CASE WHEN m.type='in'  THEN m.qty ELSE 0 END) AS in_qty,
               SUM(CASE WHEN m.type='out' THEN m.qty ELSE 0 END) AS out_qty,
               SUM(CASE WHEN m.type='in'  THEN m.qty * COALESCE(p.price,0) ELSE 0 END) AS in_cost
        FROM movements m LEFT JOIN products p ON p.id = m.pid
        WHERE m.ts >= ? AND ${NOT_TRANSFER_SQL}
        GROUP BY ym ORDER BY ym
      `).bind(cutoff).all(),
      env.DB.prepare(`
        SELECT p.name, p.unit, SUM(m.qty) AS q
        FROM movements m JOIN products p ON p.id = m.pid
        WHERE m.type='out' AND m.ts >= ? AND ${NOT_TRANSFER_SQL}
        GROUP BY p.id ORDER BY q DESC LIMIT 15
      `).bind(cutoff).all(),
      env.DB.prepare(`
        SELECT m.ts, m.qty, m.memo, p.name, p.unit,
               COALESCE(p.price,0) AS price,
               COALESCE(NULLIF(p.vendor,''),'미지정') AS vendor
        FROM movements m JOIN products p ON p.id = m.pid
        WHERE m.type='in' AND m.ts >= ? AND ${NOT_TRANSFER_SQL}
        ORDER BY m.ts DESC LIMIT 2000
      `).bind(cutoff).all()
    ]);
    return json({
      monthly: monthly.results || [],
      top: top.results || [],
      ins: vmonth.results || []
    });
  }

  /* 발주 문안을 텔레그램으로 지금 보내기 (수동 실행·테스트용) */
  if (path === "/order/send" && method === "POST") {
    const r = await sendOrders(env);
    if (r.error) return json({ error: r.error }, 400);
    return json({ ok: true, ...r });
  }

  /* 발주서 PDF를 회사 이메일로 지금 보내기 (수동 실행·테스트용) */
  if (path === "/order/email" && method === "POST") {
    const r = await sendOrderEmail(env);
    if (r.error) return json({ error: r.error }, 400);
    return json({ ok: true, ...r });
  }

  /* 보관된 발주서 — 목록 / PDF 다운로드 */
  if (path === "/order/pdfs" && method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT id, vendor, fname, ts, length(bytes) AS size
       FROM order_pdfs ORDER BY ts DESC LIMIT 300`).all();
    return json({ list: results || [] });
  }
  if (path === "/order/pdf" && method === "GET") {
    const row = await env.DB.prepare(`SELECT fname, bytes FROM order_pdfs WHERE id=?`)
      .bind(url.searchParams.get("id") || "").first();
    if (!row) return json({ error: "발주서를 찾을 수 없습니다." }, 404);
    const bin = atob(row.bytes);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return new Response(buf, { headers: {
      "content-type": "application/pdf",
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(row.fname || "order.pdf")}`
    }});
  }

  /* 유통기한 알림 지금 보내기 (테스트용) */
  if (path === "/expiry/send" && method === "POST") {
    const r = await sendExpiryAlerts(env);
    if (r.error) return json({ error: r.error }, 400);
    return json({ ok: true, ...r });
  }

  /* ---- 최고관리자 전용: 직원 아이디 관리 ---- */
  if (path.startsWith("/staff/")) {
    if (!staff || !staff.admin) return json({ error: "관리자만 사용할 수 있습니다." }, 403);

    if (path === "/staff/list" && method === "GET") {
      const { results } = await env.DB.prepare(
        `SELECT id, name, active FROM staff ORDER BY id`).all();
      return json({ staff: results || [] });
    }
    if (path === "/staff/add" && method === "POST") {
      const id = s(body.id).toLowerCase();
      if (!/^[a-z0-9]{2,16}$/.test(id))
        return json({ error: "아이디는 영문 소문자·숫자 2~16자로 만들어 주세요." }, 400);
      const dup = await env.DB.prepare(`SELECT id FROM staff WHERE id=?`).bind(id).first();
      if (dup) return json({ error: "이미 있는 아이디입니다: " + id }, 400);
      await env.DB.prepare(`INSERT INTO staff (id, name, active) VALUES (?,?,1)`)
        .bind(id, s(body.name)).run();
      return json({ ok: true, id });
    }
    if (path === "/staff/update" && method === "POST") {
      const id = s(body.id).toLowerCase();
      const active = body.active ? 1 : 0;
      if (id === ADMIN_ID && !active)
        return json({ error: "관리자 계정은 중지할 수 없습니다." }, 400);
      await env.DB.prepare(`UPDATE staff SET name=?, active=? WHERE id=?`)
        .bind(s(body.name), active, id).run();
      return json({ ok: true });
    }
  }

  return json({ error: "알 수 없는 요청: " + path }, 404);
}

/* ═══════ 동선관리 계정 관리 API (/api/dongseon/admin/*) — Firebase Auth 관리자 작업 ═══════
   웹의 Firebase 클라이언트 SDK 는 다른 사람의 비밀번호를 바꾸거나 계정을 지울 수 없어, 여기서 Firebase 서비스 계정으로 대신 한다.
   · 호출자: 동선관리에 로그인한 관리자. Authorization: Bearer <Firebase ID 토큰> 을 Google 에 확인한 뒤,
     Firestore acl/main 의 adminEmails / superEmails 에 그 이메일이 있어야 한다.
   · 대상: 동선관리가 만든 계정(…@bonafide.app)만. 최고관리자·본인은 거부.
   · 비밀: FIREBASE_SA = Firebase 서비스 계정 키 JSON 전체
     (Firebase 콘솔 → 프로젝트 설정 → 서비스 계정 → 새 비공개 키 생성 → 파일 내용을
      Cloudflare Worker → Settings → Variables and Secrets 에 Secret 으로 등록)
   · 재고관리의 직원 토큰/Access 인증과는 무관 — fetch() 에서 먼저 분기한다.  (2026-09-21) */
const FB_API_KEY = "AIzaSyDBj3z-Qj9DyT1ZgDNps1-Yp9ZBopeWr0w";   // 동선관리 웹 설정과 같은 공개 키(토큰 확인용)
const FB_AUTH_SUFFIX = "@bonafide.app";
const FB_PROTECTED = ["uc8feac453b1a01cc028b072a@bonafide.app", "ua18f959e9cb13bc2208d8af4@bonafide.app"];   // bitbot·sheetbot(연동용) — 재설정·삭제 불가
let saCache = { tok: "", exp: 0 };
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function saAccessToken(env) {
  if (saCache.tok && Date.now() < saCache.exp - 60000) return saCache.tok;
  if (!env.FIREBASE_SA) throw new Error("서버에 FIREBASE_SA(서비스 계정 키)가 등록되지 않았습니다. Cloudflare → Worker → Settings → Variables and Secrets 에 추가하세요.");
  /* 값은 JSON 원문 또는 그 base64(한 줄) — 대시보드에 붙여넣다 줄바꿈·따옴표가 섞여도 최대한 살린다 */
  let raw = String(env.FIREBASE_SA).replace(/^\uFEFF/, "").trim();
  if (/^["'][\s\S]*["']$/.test(raw) && !raw.startsWith("{")) raw = raw.slice(1, -1);
  let sa = null;
  try { sa = JSON.parse(raw); } catch (e) {}
  if (!sa) { try { sa = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(raw.replace(/\s+/g, "")), (c) => c.charCodeAt(0)))); } catch (e) {} }
  if (!sa || !sa.private_key || !sa.client_email) throw new Error(`FIREBASE_SA 가 올바른 JSON 이 아닙니다 (길이 ${raw.length}, 시작 문자 '${raw.slice(0, 1)}'). 서비스 계정 키 파일 내용 전체({ 부터 } 까지) 또는 그 base64 를 넣으세요.`);
  const pem = String(sa.private_key || "").replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const now = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const hdr = b64u(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const clm = b64u(enc.encode(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/cloud-platform", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })));
  const sig = b64u(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(hdr + "." + clm)));
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + hdr + "." + clm + "." + sig });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error("서비스 계정 토큰 발급 실패: " + (j.error_description || j.error || r.status));
  saCache = { tok: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000, pid: sa.project_id };
  return j.access_token;
}
async function fbAdminPost(env, path, body) {   // identitytoolkit v1 projects/{pid}/accounts:xxx
  const tok = await saAccessToken(env);
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/projects/${saCache.pid}/${path}`, { method: "POST",
    headers: { authorization: "Bearer " + tok, "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error("Firebase 인증 서버 오류: " + ((j.error && j.error.message) || r.status));
  return j;
}
/* 호출자 확인: ID 토큰 → 이메일(Google 이 검증) → acl/main 의 관리자 목록 대조 */
async function dsCaller(request, env) {
  const m = /^Bearer\s+(.+)$/.exec(request.headers.get("authorization") || "");
  if (!m) throw Object.assign(new Error("로그인이 필요합니다."), { status: 401 });
  const r = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + FB_API_KEY, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken: m[1] }) });
  const j = await r.json().catch(() => ({}));
  const email = (j.users && j.users[0] && j.users[0].email) || "";
  if (!r.ok || !email) throw Object.assign(new Error("로그인 정보가 만료되었습니다. 다시 로그인하세요."), { status: 401 });
  const tok = await saAccessToken(env);
  const a = await fetch(`https://firestore.googleapis.com/v1/projects/${saCache.pid}/databases/(default)/documents/acl/main`, { headers: { authorization: "Bearer " + tok } });
  const acl = await a.json().catch(() => ({}));
  const arr = (k) => (((acl.fields || {})[k] || {}).arrayValue || {}).values || [];
  const admins = arr("adminEmails").map((v) => v.stringValue), supers = arr("superEmails").map((v) => v.stringValue);
  const members = arr("members");
  const admin = admins.includes(email) || supers.includes(email);
  /* 주임(원장님·행정실 포함 — 동선관리 isChief 와 같음): 직원 계정만 추가·삭제 (2026-10-30 요청: 퇴사자를 관리자 혼자 다 못 지움) */
  const chief = !admin && ["chief", "doctor", "office"].includes(memRole(members.find((v) => memField(v, "email") === email)));
  /* 직원(2026-12-03 요청: 모든 직원이 새 직원 계정을 추가할 수 있게): 명단에 있는 '직원' 권한 계정은 add-member 만(새 계정 권한은 늘 '직원').
     게스트(보기 전용)·연동용 봇 계정은 안 된다. 삭제·수정·비밀번호 재설정은 그대로 관리자·주임만 */
  const staff = !admin && !chief && !FB_PROTECTED.includes(email) && memRole(members.find((v) => memField(v, "email") === email)) === "staff";
  if (!admin && !chief && !staff) throw Object.assign(new Error("이 계정은 계정 관리를 할 수 없습니다."), { status: 403 });
  return { email, super: supers.includes(email), supers, admins, admin, chief, staff, members };
}
const memField = (v, k) => (v && v.mapValue && v.mapValue.fields && v.mapValue.fields[k] && v.mapValue.fields[k].stringValue) || "";
const memRole = (v) => (v ? memField(v, "role") || "staff" : "");
const memIsPlainStaff = (v) => !!v && memRole(v) === "staff" && !(v.mapValue.fields.super && v.mapValue.fields.super.booleanValue);
async function nameEmail(name) {   // 동선관리 authEmail() 과 같은 계산 — 아이디(이름) → 내부 이메일
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("bonafide-auth|" + String(name || "").trim().toLowerCase()));
  return "u" + [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 24) + FB_AUTH_SUFFIX;
}
/* acl/main 의 members·emails(·boardEmails) 만 고친다 — 다른 필드는 그대로. 주임은 Firestore 규칙상 명단을 직접 못 써서 서버가 대신 쓴다.
   fn(d) 가 d.members(Firestore 값 그대로)·d.emails·d.board 를 고치고, false 를 돌려주면 쓰지 않는다. 겹쳐 쓰면(updateTime 다름) 다시 읽어 3번까지 */
async function aclEdit(env, fn) {
  const tok = await saAccessToken(env);
  const url = `https://firestore.googleapis.com/v1/projects/${saCache.pid}/databases/(default)/documents/acl/main`;
  const strArr = (a) => ({ arrayValue: a.length ? { values: a.map((x) => ({ stringValue: x })) } : {} });
  for (let i = 0; i < 3; i++) {
    const a = await fetch(url, { headers: { authorization: "Bearer " + tok } });
    const acl = await a.json().catch(() => ({}));
    if (!a.ok) throw new Error("계정 명단 읽기 실패: " + ((acl.error && acl.error.message) || a.status));
    const f = acl.fields || {};
    const vals = (k) => ((f[k] || {}).arrayValue || {}).values || [];
    const d = { members: vals("members").slice(), emails: vals("emails").map((v) => v.stringValue), board: f.boardEmails ? vals("boardEmails").map((v) => v.stringValue) : null };
    if (fn(d) === false) return;
    const fields = { members: { arrayValue: d.members.length ? { values: d.members } : {} }, emails: strArr(d.emails), updatedAt: { integerValue: String(Date.now()) } };
    const mask = ["members", "emails", "updatedAt"];
    if (d.board) { fields.boardEmails = strArr(d.board); mask.push("boardEmails"); }
    const q = mask.map((m) => "updateMask.fieldPaths=" + m).join("&") + "&currentDocument.updateTime=" + encodeURIComponent(acl.updateTime);
    const w = await fetch(url + "?" + q, { method: "PATCH", headers: { authorization: "Bearer " + tok, "content-type": "application/json" }, body: JSON.stringify({ fields }) });
    if (w.ok) return;
    const wj = await w.json().catch(() => ({}));
    if (![400, 409, 412].includes(w.status)) throw new Error("계정 명단 저장 실패: " + ((wj.error && wj.error.message) || w.status));
  }
  throw new Error("다른 곳에서 계정 명단을 동시에 고치고 있습니다. 잠시 후 다시 시도하세요.");
}
async function dongseonApi(request, env, url) {
  try {
    if (request.method !== "POST") return json({ error: "POST 만 지원" }, 405);
    const path = url.pathname.replace(/^\/api\/dongseon\/admin\//, "");
    const body = await request.json().catch(() => ({}));
    const me = await dsCaller(request, env);
    const target = s(body.email).toLowerCase();
    if (!target.endsWith(FB_AUTH_SUFFIX)) return json({ error: "동선관리 계정만 처리할 수 있습니다." }, 400);
    if (target === me.email) return json({ error: "본인 계정은 여기서 처리할 수 없습니다." }, 400);
    if (me.supers.includes(target)) return json({ error: "최고관리자 계정은 처리할 수 없습니다." }, 400);
    if (FB_PROTECTED.includes(target)) return json({ error: "연동용 봇 계정은 처리할 수 없습니다." }, 400);
    const found = await fbAdminPost(env, "accounts:lookup", { email: [target] });
    const uid = found.users && found.users[0] && found.users[0].localId;
    const tm = me.members.find((v) => memField(v, "email") === target);
    if (me.staff && path !== "add-member") return json({ error: "직원은 새 계정 추가만 할 수 있습니다. 삭제·수정은 관리자·주임에게 부탁하세요." }, 403);
    if (me.chief || me.staff) {   // 주임: 직원 계정만 / 직원: add-member 만(위에서 걸렀다) — 새 계정 권한은 아래에서 늘 'staff' — 관리자·주임·원장님·행정실 계정은 못 건드림. 명단도 서버가 고친다
      if (path === "add-member") {
        const name = s(body.name).trim();
        if (!name || (await nameEmail(name)) !== target) return json({ error: "이름과 계정이 맞지 않습니다." }, 400);
        if (!uid) return json({ error: "로그인 계정이 아직 없습니다. 다시 시도하세요." }, 404);
        if (tm) return json({ ok: true, existed: true });
        const team = s(body.team).trim().slice(0, 30);
        await aclEdit(env, (d) => {
          if (d.members.some((v) => memField(v, "email") === target)) return false;
          d.members.push({ mapValue: { fields: { email: { stringValue: target }, name: { stringValue: name }, role: { stringValue: "staff" }, super: { booleanValue: false }, team: { stringValue: team } } } });
          if (!d.emails.includes(target)) d.emails.push(target);
          if (d.board && !d.board.includes(target)) d.board.push(target);
        });
        return json({ ok: true });
      }
      if (path === "delete-user") {
        if (tm && !memIsPlainStaff(tm)) return json({ error: "주임은 직원 계정만 삭제할 수 있습니다(관리자·주임·원장님·행정실 계정은 관리자에게)." }, 403);
        if (uid) await fbAdminPost(env, "accounts:delete", { localId: uid });
        await aclEdit(env, (d) => {
          const n = d.members.length;
          d.members = d.members.filter((v) => memField(v, "email") !== target);
          d.emails = d.emails.filter((x) => x !== target);
          if (d.board) d.board = d.board.filter((x) => x !== target);
          if (d.members.length === n) return false;
        });
        return json({ ok: true, existed: !!uid, aclDone: true });
      }
      /* 파트·직급 수정 (2026-11-22 요청): 직원·주임 계정만, 직급은 직원 ↔ 주임만. 관리자·원장님·행정실은 관리자만 */
      if (path === "set-member") {
        if (!tm) return json({ error: "명단에 없는 계정입니다." }, 404);
        const sup = tm.mapValue.fields.super && tm.mapValue.fields.super.booleanValue;
        if (sup || me.admins.includes(target) || !["staff", "chief"].includes(memRole(tm))) return json({ error: "직원·주임 계정만 고칠 수 있습니다(관리자·원장님·행정실 계정은 관리자에게)." }, 403);
        const role = s(body.role);
        if (!["staff", "chief"].includes(role)) return json({ error: "직급은 직원·주임만 줄 수 있습니다." }, 403);
        const team = s(body.team).trim().slice(0, 30);
        await aclEdit(env, (d) => {
          const t = d.members.find((v) => memField(v, "email") === target);
          if (!t || !["staff", "chief"].includes(memRole(t))) return false;
          t.mapValue.fields.role = { stringValue: role };
          t.mapValue.fields.team = { stringValue: team };
        });
        return json({ ok: true });
      }
      return json({ error: "관리자만 할 수 있습니다." }, 403);
    }
    if (path === "reset-password") {
      const pw = String(body.password || "");
      if (pw.length < 8) return json({ error: "비밀번호는 8자 이상이어야 합니다." }, 400);
      if (!uid) return json({ error: "로그인 계정이 없는 직원입니다(계정 추가로 먼저 발급)." }, 404);
      await fbAdminPost(env, "accounts:update", { localId: uid, password: pw, validSince: String(Math.floor(Date.now() / 1000)) });   // 기존 로그인 세션도 끊김
      return json({ ok: true });
    }
    if (path === "delete-user") {
      if (uid) await fbAdminPost(env, "accounts:delete", { localId: uid });
      return json({ ok: true, existed: !!uid });
    }
    return json({ error: "알 수 없는 요청: " + path }, 404);
  } catch (err) {
    return json({ error: err && err.message ? err.message : String(err) }, (err && err.status) || 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/dongseon/nurse/")) return nurseServe(request, env);   // 간호 체크 — 직원이 올린 판이 있으면 그것 (2026-12-08)
    if (!url.pathname.startsWith("/api/")) {
      return env.ASSETS.fetch(request);
    }
    if (url.pathname.startsWith("/api/dongseon/admin/")) {   // 동선관리 계정 관리 — Firebase 로그인으로 따로 인증
      return dongseonApi(request, env, url);
    }
    if (url.pathname.startsWith("/api/waitbot/hook/")) {   // 대기 알림 봇 웹훅 (텔레그램 → 여기)
      if (!env.WAIT_HOOK_SECRET || url.pathname !== "/api/waitbot/hook/" + env.WAIT_HOOK_SECRET) return json({ error: "not found" }, 404);
      await ensureSchema(env);
      const upd = await request.json().catch(() => ({}));
      try { await waitBotUpdate(env, upd); } catch (e) { console.log("waitbot", e && e.message); }
      return json({ ok: true });
    }
    if (url.pathname === "/api/waitbot/setup") {   // 1회: 웹훅 등록 (배포 후 브라우저로 연다)
      if (!env.WAIT_HOOK_SECRET || url.searchParams.get("s") !== env.WAIT_HOOK_SECRET) return json({ error: "s(비밀값)가 다릅니다" }, 403);
      if (!env.WAIT_BOT_TOKEN) return json({ error: "WAIT_BOT_TOKEN 이 없습니다" }, 400);
      const hook = url.origin + "/api/waitbot/hook/" + env.WAIT_HOOK_SECRET;
      const r = await tgWaitApi(env, "setWebhook", { url: hook, allowed_updates: ["message"] });
      return json({ hook, telegram: r });
    }
    if (url.pathname === "/api/dongseon/waitalert") {   // 동선관리 대기 10분 알림 → 매니저 봇
      return dongseonWaitAlert(request, env);
    }
    if (url.pathname.startsWith("/api/roombot/hook/")) {   // 방 알림 봇 웹훅 (텔레그램 → 여기)
      if (!env.ROOM_HOOK_SECRET || url.pathname !== "/api/roombot/hook/" + env.ROOM_HOOK_SECRET) return json({ error: "not found" }, 404);
      if (request.method !== "POST") return json({ error: "POST" }, 405);
      await ensureSchema(env);
      const upd = await request.json().catch(() => ({}));
      try { await roomBotUpdate(env, upd); } catch (e) { console.log("roombot", e && e.message); }
      return json({ ok: true });
    }
    if (url.pathname === "/api/roombot/setup") {   // 1회: 웹훅 등록 (배포 후 브라우저로 연다)
      if (!env.ROOM_HOOK_SECRET || url.searchParams.get("s") !== env.ROOM_HOOK_SECRET) return json({ error: "s(비밀값)가 다릅니다" }, 403);
      if (!env.ROOM_BOT_TOKEN) return json({ error: "ROOM_BOT_TOKEN 이 없습니다" }, 400);
      const hook = url.origin + "/api/roombot/hook/" + env.ROOM_HOOK_SECRET;
      const r = await tgRoomApi(env, "setWebhook", { url: hook, allowed_updates: ["message", "callback_query"] });
      return json({ hook, telegram: r });
    }
    if (url.pathname === "/api/dongseon/rooms" && request.method === "POST") {   // 동선관리 → 방 목록 저장(봇 메뉴용)
      const email = await fbEmailFromRequest(request);
      if (!email || !email.endsWith(FB_AUTH_SUFFIX)) return json({ error: "로그인이 필요합니다." }, 401);
      const b = await request.json().catch(() => ({}));
      const rooms = (Array.isArray(b.rooms) ? b.rooms : []).map(s).filter(Boolean).slice(0, 60);
      if (!rooms.length) return json({ error: "rooms 필요" }, 400);
      await ensureSchema(env);
      await env.DB.prepare(`INSERT INTO meta (key,value) VALUES ('dongseon_rooms',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
        .bind(JSON.stringify(rooms)).run();
      return json({ ok: true, n: rooms.length });
    }
    if (url.pathname === "/api/dongseon/kb/admin") return dongseonKbAdmin(request, env, url);   // 고시 체크 자료 올리기 (2026-10-27)
    if (url.pathname === "/api/dongseon/readmeter") {   // Firestore 읽기 계량 (2026-11-03) — 로그인한 동선관리 화면만
      const email = await fbEmailFromRequest(request);
      if (!email || !email.endsWith(FB_AUTH_SUFFIX)) return json({ error: "로그인이 필요합니다." }, 401);
      return dongseonReadMeter(request, env, url, email);
    }
    if (url.pathname.startsWith("/api/dongseon/nurse/")) {   // 간호 체크 새 판 올리기·되돌리기 (2026-12-08) — 로그인한 직원 누구나
      const email = await fbEmailFromRequest(request);
      if (!email || !email.endsWith(FB_AUTH_SUFFIX)) return json({ error: "로그인이 필요합니다." }, 401);
      return nurseApi(request, env, url, email);
    }
    if (url.pathname.startsWith("/api/dongseon/kb/")) {   // 고시 체크 — 로그인한 직원 본인 기록만
      const email = await fbEmailFromRequest(request);
      if (!email || !email.endsWith(FB_AUTH_SUFFIX)) return json({ error: "로그인이 필요합니다." }, 401);
      return dongseonKb(request, env, url, email);
    }
    if (url.pathname === "/api/dongseon/stt" && request.method === "POST") {   // 진료 녹음 → 유료 음성인식 (2026-10-12) — 키는 여기(Secrets)에만
      const email = await fbEmailFromRequest(request);
      if (!email || !email.endsWith(FB_AUTH_SUFFIX)) return json({ error: "로그인이 필요합니다." }, 401);
      return dongseonStt(request, env);
    }
    if (url.pathname === "/api/dongseon/recsum" && request.method === "POST") {   // 초진 녹음 요약 → 특이사항 (2026-11-02)
      const email = await fbEmailFromRequest(request);
      if (!email || !email.endsWith(FB_AUTH_SUFFIX)) return json({ error: "로그인이 필요합니다." }, 401);
      return dongseonRecSum(request, env);
    }
    if (url.pathname.startsWith("/api/dongseon/files/")) {   // 환자 사진 → 병원 서버 디스크 (2026-11-15)
      return dongseonFiles(request, env, url);
    }
    if (url.pathname === "/api/dongseon/notify") {   // 동선관리 방 도착·퇴실 → 텔레그램(/room 구독자)
      return dongseonNotify(request, env, ctx);
    }

    try {
      await ensureSchema(env);

      /* ---- 로그인: 인증 없이 접근 가능한 유일한 곳 ---- */
      if (url.pathname === "/api/auth/login" && request.method === "POST") {
        const b = await request.json().catch(() => ({}));
        if (!env.STAFF_PW || !env.STAFF_PW.trim()) {
          return json({ error: "관리자가 아직 비밀번호(STAFF_PW)를 설정하지 않았습니다." }, 500);
        }
        const id = s(b.id).toLowerCase();
        const row = await env.DB.prepare(`SELECT id FROM staff WHERE id=? AND active=1`).bind(id).first();
        /* 최고관리자(snu01)는 ADMIN_PW, 일반 직원은 공용 STAFF_PW로 확인 */
        const expected = (id === ADMIN_ID)
          ? (env.ADMIN_PW || env.STAFF_PW).trim()
          : env.STAFF_PW.trim();
        if (!row || s(b.pw) !== expected) {
          return json({ error: "아이디 또는 비밀번호가 올바르지 않습니다." }, 403);
        }
        return json({ ok: true, id, token: await makeStaffToken(env, id) });
      }

      /* ---- 신원 확인: 직원 토큰 → 구글(Access) → (없으면 로그인 요구) ---- */
      const staff = await staffFromRequest(env, request);
      const me = staff ? null : authUser(request);
      if (!staff && !me) {
        return json({ error: "로그인이 필요합니다.", needLogin: true }, 401);
      }

      const resp = await handleApi(request, env, url, { staff, me }, ctx);
      /* 작업 요청(POST)마다 세션 30분 연장 — 새 토큰을 헤더로 내려준다.
         (배경 자동 새로고침 GET은 연장하지 않음 → 방치된 기기는 만료됨) */
      if (staff && request.method === "POST") {
        const r2 = new Response(resp.body, resp);
        r2.headers.set("x-staff-refresh", await makeStaffToken(env, staff.id));
        return r2;
      }
      return resp;
    } catch (err) {
      return json({ error: "서버 오류: " + (err && err.message ? err.message : String(err)) }, 500);
    }
  },

  /* 크론 3개:
     - 15분마다: /start·/stop 메시지 확인(구독 등록)
     - 매일 오전 9시(KST): 유통기한 알림 (D-30 / D-7 / 당일)
     - 매주 수요일 오전 9시(KST): 발주 문안 전송 */
  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    if (event.cron === "0 0 * * 3") {
      ctx.waitUntil(sendOrders(env).catch(() => {}));
      /* 이메일 PDF 자동 발송은 요금제 결정 전까지 임시 중단
         (무료 요금제 CPU 제한으로 1102 오류 — 유료 전환 시 아래 줄 복원)
      ctx.waitUntil(sendOrderEmail(env).catch(() => {})); */
    } else if (event.cron === "0 0 * * *") {
      ctx.waitUntil(sendExpiryAlerts(env).catch(() => {}));
      ctx.waitUntil(kbWatchRun(env).catch((e) => console.log("kbwatch", e && e.message)));   // 고시 업데이트 감시 (2026-10-28)
    } else {
      ctx.waitUntil(pollTelegram(env).catch(() => {}));
    }
  }
};
