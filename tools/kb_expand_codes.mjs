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

/* ── 2) 비급여 목록의 코드마다 '〔건강보험 비급여 …〕' (2026-12-04) ──
   '체외충격파치료 [근골격계질환] (조-84 SZ084)' 는 '제3부 행위 비급여 목록'에 있지만, 그 말은 홀수 쪽 머리글에만 있어
   쪽 가운데서 잘린 조각에는 없다 → 모델이 '건강보험 기준을 찾지 못함'이라고 답했다(r10·r12·r20 모두 가끔).
   머리글이 '…비급여 목록'(급여･비급여 아님)인 쪽 ~ 마지막 그런 쪽 사이(짝수 쪽 포함)의 코드 줄 끝에 표시를 붙인다. */
const NB = '〔건강보험 비급여';
for (let i = 0; i < out.length; i++) if (out[i].includes(NB)) out[i] = out[i].slice(0, out[i].indexOf(' ' + NB) >= 0 ? out[i].indexOf(' ' + NB) : out[i].indexOf(NB));
const pages = [];   // {start, head}
for (let i = 0; i < out.length; i++) { const m = /^=== p(\d+) ===/.exec(out[i]); if (m) pages.push({ n: +m[1], start: i, head: out.slice(i + 1, i + 4).map(s => s.trim()).find(s => s && !/^\d+$/.test(s)) || '' }); }
const isNbHead = h => /비급여\s*목록/.test(h) && !/급여\s*[･·]\s*비급여/.test(h);
/* 같은 머리글이 이어지는 묶음: 첫 '비급여' 쪽 ~ 마지막 '비급여' 쪽 (사이 쪽이 다른 '제N부' 머리글이면 끊는다) */
const groups = [];
for (let k = 0; k < pages.length; k++) {
  if (!isNbHead(pages[k].head)) continue;
  const g = groups[groups.length - 1];
  if (g && g.head === pages[k].head && k - g.last <= 2) g.last = k; else groups.push({ head: pages[k].head, first: k, last: k });
}
let tagged = 0;
for (const g of groups) {
  /* 묶음은 짝수 쪽(책 공통 머리글 '제1편 … 급여･비급여 목록 …')에서 끝날 수 있다 → 그런 쪽이 바로 뒤에 있으면 넣는다 */
  while (g.last + 1 < pages.length && /급여\s*[･·]\s*비급여\s*목록\s*및/.test(pages[g.last + 1].head)) g.last++;
  const from = pages[g.first].start, to = g.last + 1 < pages.length ? pages[g.last + 1].start : out.length;
  /* 코드 줄: 'SZ084' 만 있거나 'MZ004 이명재훈련치료 …' 처럼 이름이 같은 줄에 */
  for (let i = from; i < to; i++) if (/^\s*[A-Z]{2}\d{3}[A-Z0-9]*\*?(\s|$)/.test(out[i])) { out[i] = `${out[i].trimEnd()} ${NB} — ${g.head}〕`; tagged++; }
  console.log(`비급여 표시: p.${pages[g.first].n}~p.${pages[g.last].n} '${g.head}'`);
}
console.log(`비급여 표시 ${tagged}줄${WRITE ? ' 넣음' : ''}`);
if (WRITE) fs.writeFileSync(f, out.join(nl));

/* ── 3) --index <파일>: 비급여 행위 색인 (2026-12-04) ──
   표시를 붙여도 큰 책 속 조각은 '급여 기준' 검색에서 세부사항 책에 밀려 12개 안에 못 들 때가 있었다(체외충격파 4번 중 1번).
   → 한 줄에 행위 하나씩 '코드 (분류번호) 이름 — 건강보험 비급여' 로 모은 작은 자료를 따로 올린다. 쪽 표시는 원래 책의 쪽 */
const IDX = process.argv.includes('--index') ? process.argv[process.argv.indexOf('--index') + 1] : '';
if (IDX) {
  const isCode = s => /^\s*[A-Z]{2}\d{3}[A-Z0-9]*\*?(\s|$)/.test(s);
  const isCls = s => /^\s*[가-힣]{1,2}-\d+(-\d+)?\s*$/.test(s);
  const skip = s => !s.trim() || isCode(s) || isCls(s) || /^\s*(===|분류번호|코\s*드|분\s+류|점\s*수|주\s*:|\d+\s*$)/.test(s) || /비급여\s*목록/.test(s);
  const clean = s => s.replace(/\s*〔건강보험 비급여[^〕]*〕/, '').replace(/\s+/g, ' ').trim();
  const byPage = new Map();
  for (const g of groups) {
    for (let k = g.first; k <= g.last; k++) {
      const from = pages[k].start, to = k + 1 < pages.length ? pages[k + 1].start : out.length;
      for (let i = from; i < to; i++) {
        if (!isCode(out[i])) continue;
        const code = /^\s*([A-Z]{2}\d{3}[A-Z0-9]*\*?)/.exec(out[i])[1];
        let name = clean(out[i].replace(/^\s*[A-Z]{2}\d{3}[A-Z0-9]*\*?/, ''));
        const prev = out[i - 1] || '', next = out[i + 1] || '';
        const cls = isCls(prev) ? prev.trim() : (isCls(out[i - 2] || '') ? out[i - 2].trim() : '');
        if (!name) {   // 이름이 다음 줄 (또는 이름이 위, 세부 항목이 아래: '자가 골수 줄기세포 치료' / SZ085* / '가. 연골결손')
          if (!skip(prev) && !/^[가-힣]\.\s/.test(prev)) name = clean(prev) + (skip(next) ? '' : ' — ' + clean(next));
          else if (!skip(next)) { name = clean(next); const n2 = out[i + 2] || ''; if (!skip(n2) && /^[A-Za-z\s,.()\-\[\]]+$/.test(n2.trim())) name += ' ' + clean(n2); }
        }
        if (!name) continue;
        const line = `${code}${cls ? ` (${cls})` : ''} ${name.slice(0, 140)} — 건강보험 비급여 (${g.head})`;
        if (!byPage.has(pages[k].n)) byPage.set(pages[k].n, []);
        byPage.get(pages[k].n).push(line);
      }
    }
  }
  const head = ['건강보험 비급여 행위 색인 (건강보험요양급여비용 2026-01 책의 비급여 목록에서 자동으로 모음, tools/kb_expand_codes.mjs)',
    '여기 있는 행위는 건강보험에서 비급여다(요양급여 대상 아님). 자동차보험·산재 기준은 각 보험 자료에서 따로 찾는다. 쪽 번호는 원래 책(05_건강보험요양급여비용_2026-01)의 쪽이다.', ''];
  const body = [...byPage.entries()].map(([n, ls]) => `=== p${n} ===\n${ls.join('\n')}`).join('\n');
  fs.writeFileSync(IDX, head.join('\n') + body + '\n');
  console.log(`비급여 색인: ${[...byPage.values()].reduce((s, x) => s + x.length, 0)}개 → ${IDX}`);
}
