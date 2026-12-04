// ─────────────────────────────────────────────────────────────
//  고시 체크 속도 시험 (2026-12-04) — 같은 질문을 생각 깊이(effort) 별로 물어 걸린 시간과 답을 비교한다.
//  서버 /api/dongseon/kb/admin?action=ask 를 쓴다(직원 질문과 같은 요청, kb_chat 에 저장 안 함).
//
//    node tools/kb_speedtest.mjs                     (medium · low 비교)
//    node tools/kb_speedtest.mjs --efforts low,minimal
//    node tools/kb_speedtest.mjs --efforts low --only 5,7,10   (고친 뒤 그 질문만 다시)
//
//  키: $env:KB_ADMIN_KEY, 없으면 문서\kb_admin_key.txt
//  결과: 화면 표 + tools 밖의 kb_speedtest_<시각>.json (답 전문 — 둘을 나란히 읽고 맞는지 확인)
// ─────────────────────────────────────────────────────────────
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const PORTAL = process.env.PORTAL || 'https://bonafide-portal.seoulgijibae.workers.dev';
let KEY = process.env.KB_ADMIN_KEY;
if (!KEY) { const f = path.join(os.homedir(), 'Documents', 'kb_admin_key.txt'); if (fs.existsSync(f)) KEY = fs.readFileSync(f, 'utf8').replace(/^﻿/, '').trim(); }
if (!KEY) { console.error('KB_ADMIN_KEY 가 없습니다.'); process.exit(1); }
const args = process.argv.slice(2);
const ef = args.includes('--efforts') ? args[args.indexOf('--efforts') + 1] : 'medium,low';
const EFFORTS = ef.split(',').map(s => s.trim()).filter(Boolean);
const OUT = args.includes('--out') ? args[args.indexOf('--out') + 1] : path.join(process.cwd(), '..', `kb_speedtest_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`);

/* 실제 직원 질문(kb_chat)과 새 자료(진단주수·재고 품목)에서 고른 질문. 이어지는 질문은 혼자서도 뜻이 통하게 고쳐 씀 */
const QUESTIONS = [
  '상해진단서를 주려고 하는데 손목염좌야. 진단 주수를 보통 몇 주 줘야 해?',
  '요추 염좌 상해진단서 진단 주수 알려줘',
  '신경차단술 몇 개월 이상 텀 둬야 돼?',
  '급여 도수치료 24회 받을 수 있나?',
  '무릎 아트리 주사 급여 조건이랑 몇 번까지 가능한지 알려줘',
  '외부병원 필름 판독료를 산정하고 싶은데 허리(요천추)는 어떤 코드야? 영상의학과가 아니라 일반 전문의가 판독해',
  '자보 환자 사고 난 지 2주밖에 안 됐는데 주사치료 해도 돼?',
  'sz090 이 뭐야?',
  '체외충격파 치료 급여 기준 알려줘',
  '우리 병원 재고에 있는 케토롤락 주사 성분·함량·쓰임새랑 급여 기준 알려줘',
  '오늘 점심 뭐 먹을까?',
];

/* --only 5,7,10 — 그 번호의 질문만 (고친 뒤 다시 확인할 때) */
const ONLY = args.includes('--only') ? new Set(args[args.indexOf('--only') + 1].split(',').map(Number)) : null;
const ask = async (q, effort) => {
  const t0 = Date.now();
  try {
    const r = await fetch(`${PORTAL}/api/dongseon/kb/admin?action=ask`, { method: 'POST', headers: { 'x-kb-key': KEY, 'content-type': 'application/json' }, body: JSON.stringify({ q, effort }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { effort, error: j.error || String(r.status), total: Date.now() - t0 };
    return { ...j, total: Date.now() - t0 };
  } catch (e) { return { effort, error: String(e.message || e), total: Date.now() - t0 }; }
};
const sec = ms => (ms / 1000).toFixed(1) + 's';
const res = [];
for (let i = 0; i < QUESTIONS.length; i++) {
  const q = QUESTIONS[i];
  if (ONLY && !ONLY.has(i + 1)) continue;
  /* 순서를 번갈아 — 먼저 묻는 쪽이 늘 불리/유리하지 않게 */
  const order = i % 2 ? [...EFFORTS].reverse() : EFFORTS;
  const row = { q, runs: {} };
  for (const e of order) row.runs[e] = await ask(q, e);
  res.push(row);
  const cells = EFFORTS.map(e => { const x = row.runs[e]; return x.error ? `${e}: 오류 ${x.error}` : `${e}: ${sec(x.ms)} 검색${x.searches.length} 생각${x.tokens.think}`; });
  console.log(`${String(i + 1).padStart(2)}. ${q.slice(0, 34).padEnd(34)} | ${cells.join(' | ')}`);
  fs.writeFileSync(OUT, JSON.stringify(res, null, 1));   // 중간에 멈춰도 결과가 남게
}
console.log('\n평균 시간:');
for (const e of EFFORTS) {
  const ok = res.map(r => r.runs[e]).filter(x => x && !x.error);
  if (ok.length) console.log(`  ${e}: ${sec(ok.reduce((s, x) => s + x.ms, 0) / ok.length)} (${ok.length}개)`);
}
console.log('답 전문:', OUT);
await new Promise(r => setTimeout(r, 300));   // Windows Node 'Assertion failed … async.c' 피하기
process.exit(0);
