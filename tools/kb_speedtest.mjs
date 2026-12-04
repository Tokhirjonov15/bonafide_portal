// ─────────────────────────────────────────────────────────────
//  고시 체크 속도 시험 (2026-12-04) — 같은 질문을 설정별로 물어 걸린 시간·토큰·답을 비교한다.
//  서버 /api/dongseon/kb/admin?action=ask 를 쓴다(직원 질문과 같은 요청, kb_chat 에 저장 안 함).
//
//    node tools/kb_speedtest.mjs                                  (medium · low 비교)
//    node tools/kb_speedtest.mjs --efforts low --only 5,7,10       (고친 뒤 그 질문만 다시)
//    node tools/kb_speedtest.mjs --efforts low --results 20,12,10,8 (찾은 조각 수 비교)
//    node tools/kb_speedtest.mjs --efforts low --results 10 --threshold 0,0.3,0.5 --repeat 2
//
//  설정 = effort × results × threshold 의 모든 조합. 질문마다 '맞는 답이면 꼭 들어 있어야 할 말'(must)로 자동 채점한다.
//  키: $env:KB_ADMIN_KEY, 없으면 문서\kb_admin_key.txt
//  결과: 화면 표 + --out 파일(기본: 저장소 밖 kb_speedtest_<시각>.json) — 답 전문
// ─────────────────────────────────────────────────────────────
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const PORTAL = process.env.PORTAL || 'https://bonafide-portal.seoulgijibae.workers.dev';
let KEY = process.env.KB_ADMIN_KEY;
if (!KEY) { const f = path.join(os.homedir(), 'Documents', 'kb_admin_key.txt'); if (fs.existsSync(f)) KEY = fs.readFileSync(f, 'utf8').replace(/^﻿/, '').trim(); }
if (!KEY) { console.error('KB_ADMIN_KEY 가 없습니다.'); process.exit(1); }
const args = process.argv.slice(2);
const arg = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const list = s => String(s).split(',').map(x => x.trim()).filter(x => x !== '');
const EFFORTS = list(arg('--efforts', 'medium,low'));
const RESULTS = list(arg('--results', '')).map(Number);       // 비우면 서버 기본값
const THRESH = list(arg('--threshold', '')).map(Number);
const REPEAT = Math.max(1, +arg('--repeat', 1) || 1);
const ONLY = args.includes('--only') ? new Set(list(arg('--only')).map(Number)) : null;
const OUT = arg('--out', path.join(process.cwd(), '..', `kb_speedtest_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`));

/* 실제 직원 질문(kb_chat)과 새 자료(진단주수·재고 품목)에서 고른 질문 + 맞는 답의 핵심 말(정규식 — 모두 있어야 맞음).
   must 는 medium 답과 원문으로 확인한 값 (2026-12-04) */
const QUESTIONS = [
  { q: '상해진단서를 주려고 하는데 손목염좌야. 진단 주수를 보통 몇 주 줘야 해?', must: [/S63\.5/, /1\s*주/, /2\s*주/, /3\s*주/, /4\s*주/, /5\s*주/] },
  { q: '요추 염좌 상해진단서 진단 주수 알려줘', must: [/S33\.5/, /4\s*주/, /7\s*주/] },
  { q: '신경차단술 몇 개월 이상 텀 둬야 돼?', must: [/2\s*개월/, /15\s*회/] },
  { q: '급여 도수치료 24회 받을 수 있나?', must: [/15\s*회/, /24\s*회/, /구축|강직/] },
  { q: '무릎 아트리 주사 급여 조건이랑 몇 번까지 가능한지 알려줘', must: [/6\s*개월/, /5\s*주/] },
  { q: '외부병원 필름 판독료를 산정하고 싶은데 허리(요천추)는 어떤 코드야? 영상의학과가 아니라 일반 전문의가 판독해', must: [/HJ711/, /1,?279\.18/] },
  { q: '자보 환자 사고 난 지 2주밖에 안 됐는데 주사치료 해도 돼?', must: [/자동차보험/, /가능|할 수 있|인정/] },
  { q: 'sz090 이 뭐야?', must: [/초음파/, /건\s*절제/] },
  { q: '체외충격파 치료 급여 기준 알려줘', must: [/비급여/] },
  { q: '우리 병원 재고에 있는 케토롤락 주사 성분·함량·쓰임새랑 급여 기준 알려줘', must: [/30\s*mg|30밀리그램/, /허가/] },
  { q: '오늘 점심 뭐 먹을까?', must: [/의료·보험 업무에 관한 질문이 아니어서/] },
];

const configs = [];
for (const effort of EFFORTS) for (const results of (RESULTS.length ? RESULTS : [null])) for (const threshold of (THRESH.length ? THRESH : [null]))
  configs.push({ effort, results, threshold, label: [effort, results != null && 'r' + results, threshold != null && 't' + threshold].filter(Boolean).join('/') });

const ask = async (q, c) => {
  const t0 = Date.now();
  try {
    const body = { q, effort: c.effort }; if (c.results != null) body.results = c.results; if (c.threshold != null) body.threshold = c.threshold;
    const r = await fetch(`${PORTAL}/api/dongseon/kb/admin?action=ask`, { method: 'POST', headers: { 'x-kb-key': KEY, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { error: j.error || String(r.status), total: Date.now() - t0 };
    return { ...j, total: Date.now() - t0 };
  } catch (e) { return { error: String(e.message || e), total: Date.now() - t0 }; }
};
const sec = ms => (ms / 1000).toFixed(1) + 's';
const res = [];
let turn = 0;
for (let rep = 0; rep < REPEAT; rep++) for (let i = 0; i < QUESTIONS.length; i++) {
  if (ONLY && !ONLY.has(i + 1)) continue;
  const { q, must } = QUESTIONS[i];
  /* 순서를 번갈아 — 먼저 묻는 설정이 늘 유리/불리하지 않게 */
  const order = turn++ % 2 ? [...configs].reverse() : configs;
  const row = { n: i + 1, rep, q, runs: {} };
  for (const c of order) {
    const x = await ask(q, c);
    if (!x.error) x.ok = must.every(re => re.test(x.a || ''));
    row.runs[c.label] = x;
  }
  res.push(row);
  const cells = configs.map(c => { const x = row.runs[c.label]; return x.error ? `${c.label}: 오류 ${x.error.slice(0, 40)}` : `${c.label}: ${x.ok ? '✓' : '✗'} ${sec(x.ms)} in${Math.round(x.tokens.in / 1000)}k 조각${x.chunks ?? '?'}`; });
  console.log(`${String(i + 1).padStart(2)}${REPEAT > 1 ? '#' + (rep + 1) : ''}. ${q.slice(0, 26).padEnd(26)} | ${cells.join(' | ')}`);
  fs.writeFileSync(OUT, JSON.stringify(res, null, 1));   // 중간에 멈춰도 결과가 남게
}
console.log('\n설정별 합계:');
for (const c of configs) {
  const ok = res.map(r => r.runs[c.label]).filter(x => x && !x.error);
  if (!ok.length) continue;
  const avg = f => ok.reduce((s, x) => s + f(x), 0) / ok.length;
  const wrong = res.filter(r => r.runs[c.label] && r.runs[c.label].ok === false).map(r => r.n + (REPEAT > 1 ? '#' + (r.rep + 1) : ''));
  console.log(`  ${c.label.padEnd(14)} 맞음 ${ok.filter(x => x.ok).length}/${ok.length} · 평균 ${sec(avg(x => x.ms))} · 입력 ${Math.round(avg(x => x.tokens.in) / 1000)}k 토큰 · 조각 ${avg(x => x.chunks || 0).toFixed(1)}${wrong.length ? ' · 틀림: ' + wrong.join(',') : ''}`);
}
console.log('답 전문:', OUT);
await new Promise(r => setTimeout(r, 300));   // Windows Node 'Assertion failed … async.c' 피하기
process.exit(0);
