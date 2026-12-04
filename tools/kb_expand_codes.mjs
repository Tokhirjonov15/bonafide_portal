// ─────────────────────────────────────────────────────────────
//  수가 책의 '코드 범위' 풀어 쓰기 (2026-12-04) — 고시 체크가 HJ711 같은 코드를 못 찾던 문제.
//
//  책에는 'HJ709-HJ713 … 1,279.18점을 산정한다. (⊙ (가)09), (나)10), (다)11) …)' 처럼 범위로만 적혀 있고,
//  (다)가 '요천추'라는 것은 같은 표의 아래 줄(다음 쪽일 때도 많음)에 있다. 검색이 둘을 한 번에 못 가져오면
//  모델이 '코드 확인되지 않음'이라고 답한다(r20 에서도 2번 중 1번).
//  → 범위 바로 아래에 '[코드 풀이] … HJ709 경추 · HJ710 흉추 · HJ711 요천추 …' 줄을 넣어 코드가 글자 그대로 있게 한다.
//
//    node tools/kb_expand_codes.mjs "C:\...\txt\05_건강보험요양급여비용_2026-01.txt"            (미리보기만)
//    node tools/kb_expand_codes.mjs "C:\...\txt\05_건강보험요양급여비용_2026-01.txt" --write    (파일에 넣기)
//    그다음: node tools/kb_upload.mjs --file "<같은 파일>"   (같은 이름의 예전 것을 바꿔 올림)
//  다시 돌려도 이미 넣은 풀이는 지우고 새로 넣는다.
// ─────────────────────────────────────────────────────────────
import fs from 'node:fs';

const f = process.argv[2];
if (!f || !fs.existsSync(f)) { console.error('파일을 주세요.'); process.exit(1); }
const WRITE = process.argv.includes('--write');
const TAG = '[코드 풀이]';
const raw = fs.readFileSync(f, 'utf8');
const nl = raw.includes('\r\n') ? '\r\n' : '\n';
const L = raw.split(nl).filter(l => !l.startsWith(TAG));   // 예전에 넣은 풀이는 빼고 다시

const LETTERS = '가나다라마바사아자차카타파하';
const out = [];
let added = 0;
for (let i = 0; i < L.length; i++) {
  out.push(L[i]);
  /* 'HJ709-' 다음 줄 'HJ713' — 범위 시작 */
  /* 'HJ735-' · 'HJ738,' · 'HJ740' 처럼 범위 뒤에 코드가 더 붙기도 한다 */
  const a = /^\s*([A-Z]{2}\d)(\d{2})-\s*$/.exec(L[i]), b = a && /^\s*([A-Z]{2}\d)(\d{2}),?\s*$/.exec(L[i + 1] || '');
  if (!a || !b || a[1] !== b[1]) continue;
  let s = i + 2; while (s < L.length && /^\s*[A-Z]{2}\d{3},?\s*$/.test(L[s])) s++;
  /* 규칙 글: 범위 아래 줄부터 '(⊙ …))' 가 닫힐 때까지 (최대 15줄) */
  let j = s, rule = '';
  for (; j < Math.min(L.length, s + 15); j++) { rule += ' ' + L[j].trim(); if (/⊙/.test(rule) && /\)\)\s*$/.test(L[j].trim())) break; }
  const m = /⊙([\s\S]*?\)\))/.exec(rule);
  if (!m) continue;
  /* (가)09)  또는  (가)1)가)09)  → 가 → 09 */
  const pairs = [...m[1].matchAll(/\(([가-힣])\)(?:\d\)[가-힣]\))?(\d{2})\)/g)].map(x => ({ k: x[1], n: x[2] }));
  if (!pairs.length) continue;
  /* 표 제목: 위로 올라가며 가장 가까운 '(3) 척추' 같은 줄 */
  let title = '';
  for (let k = i; k >= Math.max(0, i - 120); k--) { const t = /^\s*\((\d+)\)\s*(\S.{0,30})$/.exec(L[k]); if (t) { title = `(${t[1]}) ${t[2].trim()}`; break; } }
  /* 항목 이름: 아래로 내려가며 '(가) 경추 Cervical Spine' 같은 줄 — 다음 '(4) …' 표가 나오면 멈춤 */
  const names = {};
  for (let k = j + 1; k < Math.min(L.length, j + 400); k++) {
    if (/^\s*\(\d+\)\s*\S/.test(L[k]) && Object.keys(names).length) break;
    const t = /^\s*\(([가-힣])\)\s*([가-힣A-Za-z][^()~]{0,40})$/.exec(L[k]);   // '(다)11), (라)12)…' 나 '(가)~(마)의…' 는 이름이 아님
    if (t && LETTERS.includes(t[1]) && !names[t[1]]) names[t[1]] = t[2].trim();
  }
  const ruleText = rule.slice(0, m.index).replace(/\s+/g, ' ').replace(/\(\s*$/, '').trim().slice(0, 160);
  const items = pairs.map(p => `${a[1]}${p.n} ${names[p.k] ? names[p.k] : `(${p.k})`}`);
  const line = `${TAG} ${title ? title + ' 표의 ' : ''}${a[1]}${a[2]}-${b[1]}${b[2]} 코드 — ${ruleText} → ${items.join(' · ')}`;
  /* 풀이는 '(⊙ …))' 가 닫힌 줄 바로 다음에 */
  for (let k = i + 1; k <= j; k++) out.push(L[k]);
  i = j;
  out.push(line);
  added++;
  if (!WRITE || added <= 40) console.log(line);
}
console.log(`\n풀이 ${added}줄${WRITE ? ' 넣음' : ' (미리보기 — 넣으려면 --write)'}`);
if (WRITE) fs.writeFileSync(f, out.join(nl));
