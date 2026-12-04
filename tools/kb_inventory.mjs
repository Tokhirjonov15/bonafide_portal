// ─────────────────────────────────────────────────────────────
//  고시 체크가 우리 재고(재고관리 품목)를 알게 하기 (2026-12-03, CEO 요청: 성분/함량/모양/쓰임새를 고시와 연결)
//
//    $env:KB_ADMIN_KEY = '<Secrets 의 KB_ADMIN_KEY>'
//    node tools/kb_inventory.mjs "C:\Users\user\Desktop\dongseon folder\txt"
//
//  1) 포털 서버에서 재고 품목 목록을 받는다 (/api/dongseon/kb/admin?action=products)
//  2) 약품은 식약처 '의약품 제품 허가정보'(성분·함량·성상·효능효과)와 심평원 약가기준정보(급여 구분·상한금액·투여경로)를
//     서버를 거쳐 찾는다 — 공공데이터 인증키(HIRA_API_KEY)는 서버에만 있다
//  3) '16_재고관리_품목_정보.txt' 로 만들어 폴더에 저장하고 고시 체크 자료에 올린다 (같은 이름의 예전 파일은 지움)
//  찾은 결과는 폴더의 kb_inv_cache.json 에 기억 — 다시 돌리면 새 품목만 찾는다 (--refresh 면 전부 다시)
//  재고 품목이 늘거나 바뀌면 다시 돌리면 된다.
// ─────────────────────────────────────────────────────────────
import fs from 'node:fs';
import path from 'node:path';

const PORTAL = process.env.PORTAL || 'https://bonafide-portal.seoulgijibae.workers.dev';
const KEY = process.env.KB_ADMIN_KEY;
if (!KEY) { console.error('KB_ADMIN_KEY 환경 변수가 없습니다.'); process.exit(1); }
const args = process.argv.slice(2);
const dir = args.find(a => !a.startsWith('--'));
if (!dir || !fs.existsSync(dir)) { console.error('텍스트 폴더를 주세요.'); process.exit(1); }
const NO_UPLOAD = args.includes('--no-upload');
const api = async (action, qs = '', init = {}) => {
  const r = await fetch(`${PORTAL}/api/dongseon/kb/admin?action=${action}${qs}`, { ...init, headers: { 'x-kb-key': KEY, ...(init.headers || {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${action}: ${j.error || r.status}`);
  return j;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* 재고 화면(public/jaego)과 같은 약품 판정 */
const DRUG_CATS = new Set(['예방주사', '독감', '골다공증', '연골주사', '교감신경흥분제', '혈압강하제', '진해거담제', '진경제', '항응고제', '소염진통', '소화기', '조영제', '항생제', '항히스타민',
  '주사MIX', '수액바탕', '수액', '멸균증류수', '수액MIX', '로션', '다이어트', '연고', '마취크림', '소독', '보톡스', '콜라겐', 'PRP', '가다실']);
const DRUG_VENDORS = new Set(['한대표님', '블루팜']);
const isDrug = p => p.kind === '약품' || (p.kind !== '물품' && (DRUG_CATS.has((p.cat || '').trim()) || DRUG_VENDORS.has((p.vendor || '').trim())));

/* 재고 품목명 → 식약처 검색어 후보: '구주디클로페낙주사액 2ml 50A' → '구주디클로페낙주사액' */
function queries(name) {
  let s = String(name).replace(/\[[^\]]*\]/g, ' ').replace(/\((회|생)\)/g, ' ').replace(/_\(.*?\)/g, ' ').replace(/무료독감|무료|유료/g, ' ').replace(/\([^)]*\)/g, ' ');
  const toks = s.trim().split(/\s+/).filter(Boolean);
  const head = []; for (const t of toks) { if (/\d/.test(t) && head.length) break; head.push(t); }
  const q1 = head.join(' ').replace(/[,/].*$/, '').trim();
  const kor = toks.find(t => /[가-힣]{2,}/.test(t) && !/^(사백신|생백신|백신|프리필드|펜주)$/.test(t));
  return [...new Set([q1, q1.replace(/\s+/g, ''), kor && kor.replace(/[^가-힣A-Za-z0-9]/g, '')].filter(x => x && x.length >= 2))];
}
const strip = s => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#\d+;/g, ' ').replace(/\s+/g, ' ').trim();
const cut = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
function pick(o, ...res) { for (const re of res) for (const k of Object.keys(o)) if (re.test(k) && o[k] != null && String(o[k]).trim()) return String(o[k]); return ''; }
function itemsOf(raw) {
  let j; try { j = JSON.parse(raw); } catch (e) { return null; }
  const b = j.body || (j.response && j.response.body); if (!b) return null;
  let it = b.items; if (it && !Array.isArray(it)) it = it.item; if (it && !Array.isArray(it)) it = [it];
  return { total: +b.totalCount || 0, items: it || [] };
}
/* MATERIAL_NAME: '총량 : 1밀리리터 중|성분명 : 케토롤락트로메타민|분량 : 30|단위 : 밀리그램|…;총량 : …' */
function material(s) {
  const out = [];
  for (const part of String(s || '').split(';')) {
    const kv = {}; for (const x of part.split('|')) { const m = /^\s*([^:]+?)\s*:\s*(.*)$/.exec(x); if (m) kv[m[1]] = m[2].trim(); }
    if (kv['성분명']) out.push(`${kv['성분명']} ${kv['분량'] || ''}${kv['단위'] || ''}${kv['총량'] ? ` (${kv['총량']})` : ''}`.replace(/\s+/g, ' ').trim());
  }
  return [...new Set(out)].slice(0, 12).join(', ');
}

/* 서비스 이름·기능 이름이 판마다 바뀌므로 맞는 것을 찾는다 */
let OP = null;
async function findOp() {
  for (const svc of ['DrugPrdtPrmsnInfoService08', 'DrugPrdtPrmsnInfoService07', 'DrugPrdtPrmsnInfoService06']) {
    for (const op of ['getDrugPrdtPrmsnDtlInq08', 'getDrugPrdtPrmsnDtlInq07', 'getDrugPrdtPrmsnDtlInq06', 'getDrugPrdtPrmsnDtlInq05', 'getDrugPrdtPrmsnDtlInq04', 'getDrugPrdtPrmsnDtlInq03']) {
      const j = await api('mfds', `&svc=${svc}&op=${op}&rows=1&name=${encodeURIComponent('타이레놀')}`).catch(e => ({ raw: String(e.message) }));
      const r = itemsOf(j.raw || '');
      if (!r && /^\s*\{"header"/.test(j.raw || '')) console.log(`  ${svc}/${op}: 응답이 너무 커서 읽지 못함 (${(j.raw || '').length}자)`);
      if (r && r.items.length) { console.log('식약처 허가정보:', svc, op); console.log('  필드:', Object.keys(r.items[0]).join(', ')); return { svc, op }; }
      if (/SERVICE_KEY_IS_NOT_REGISTERED|등록되지 않은|not registered/i.test(j.raw || '')) console.log(`  ${svc}/${op}: 인증키가 이 서비스에 등록되지 않음`);
      await sleep(150);
    }
  }
  return null;
}
async function mfds(p) {
  /* 함량 숫자만 (mg·IU·%·mcg 또는 단위 없는 숫자) — '1ml 50A' 같은 포장 숫자는 빼야 '함량 다름' 경고가 잘못 붙지 않는다 */
  const nums = [...p.name.matchAll(/(\d+(?:\.\d+)?)\s*(mg|㎎|iu|mcg|%|ml|㎖|l|a|v|pfs|백|입|ea|관|개|g)?(?![a-z])/gi)]
    .filter(x => !x[2] || /^(mg|㎎|iu|mcg|%)$/i.test(x[2])).map(x => x[1]);
  const hasNum = (s, x) => new RegExp('(^|[^0-9.])' + x.replace('.', '[.]') + '(?![0-9.])').test(s);   // '2.5' 가 '12.5' 에 걸리지 않게
  for (const q of queries(p.name)) {
    if (q.replace(/[^가-힣A-Za-z]/g, '').length < 3) continue;   // '세파' 처럼 짧은 이름은 엉뚱한 제품에 걸린다
    const j = await api('mfds', `&svc=${OP.svc}&op=${OP.op}&rows=10&name=${encodeURIComponent(q)}`);
    const r = itemsOf(j.raw || ''); await sleep(120);
    if (!r || !r.items.length) continue;
    const qn = q.replace(/\s/g, ''), nm = it => pick(it, /^ITEM_NAME$/i).replace(/\s/g, '');
    const score = it => (nm(it).startsWith(qn) ? 4 : 0) + nums.filter(x => hasNum(nm(it), x)).length * 5 - (/취소|취하|만료/.test(pick(it, /CANCEL_NAME/i)) ? 6 : 0);
    const it = r.items.slice().sort((a, b) => score(b) - score(a))[0];
    const exact = nm(it).startsWith(qn), numOk = !nums.length || !/\d/.test(nm(it)) || nums.some(x => hasNum(nm(it), x));
    return {
      q, seq: pick(it, /^ITEM_SEQ$/i), name: pick(it, /^ITEM_NAME$/i), entp: pick(it, /^ENTP_NAME$/i), etc: pick(it, /ETC_OTC/i),
      chart: strip(pick(it, /^CHART$/i)), material: material(pick(it, /MATERIAL_NAME/i)), ingr: strip(pick(it, /MAIN_ITEM_INGR|ITEM_INGR_NAME|^MAIN_INGR$/i)),
      eng: strip(pick(it, /^MAIN_INGR_ENG$/i)),   // 약제 고시는 성분 영문명으로 적혀 있다 (2026-12-04)
      ee: strip(pick(it, /EE_DOC_DATA/i, /^EE_DOC/i, /EFCY|EFFECT/i)), ud: strip(pick(it, /UD_DOC_DATA/i, /^UD_DOC/i, /USE_METHOD/i)), pack: strip(pick(it, /PACK_UNIT/i)), edi: pick(it, /EDI_CODE/i),
      cancel: pick(it, /CANCEL_NAME/i), others: r.total, exact, numOk,
    };
  }
  return null;
}
/* 허가정보 API 가 효능효과·용법용량 글을 비워 주는 제품이 많다 → 식약처 의약품안전나라 공개 문서(HTML 다운로드)에서 읽는다. 인증키 필요 없음 */
async function nedrugDoc(seq, kind) {
  if (!/^\d{6,12}$/.test(seq || '')) return '';
  try {
    const r = await fetch(`https://nedrug.mfds.go.kr/pbp/cmn/html/drb/${seq}/${kind}`, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) return '';
    return strip((await r.text()).replace(/<(script|style)[\s\S]*?<\/>/gi, '')).replace(/^(효능효과|용법용량)\s*/, '');
  } catch (e) { return ''; } finally { await sleep(300); }
}
async function dgamt(p, m) {
  const q = queries(p.name)[0] || '';
  /* 이름으로 찾기는 3글자 이상일 때만 ('세파' → 세파크로캡슐 같은 엉뚱한 짝 방지), 그리고 '이름으로 찾음' 표시 */
  const tries = [p.pay_code && [`&code=${encodeURIComponent(p.pay_code)}`, 0], m && m.edi && [`&code=${encodeURIComponent(m.edi.split(/[,\s]/)[0])}`, 0],
    q.replace(/[^가-힣A-Za-z]/g, '').length >= 3 && [`&name=${encodeURIComponent(q)}`, 1]].filter(Boolean);
  for (const [t, byName] of tries) {
    const j = await api('dgamt', t).catch(() => null); await sleep(120);
    if (j && j.ok && j.items && j.items.length) { const x = j.items.find(i => i.payType !== '삭제') || j.items[0]; return { code: x.code, name: x.name, payType: x.payType, price: x.price, route: x.route, spec: x.spec, unit: x.unit, kind: x.kind, byName }; }
  }
  return null;
}

const cacheFile = path.join(dir, '..', 'kb_inv_cache.json');
const cache = (!args.includes('--refresh') && fs.existsSync(cacheFile)) ? JSON.parse(fs.readFileSync(cacheFile, 'utf8')) : {};
const { items } = await api('products');
const drugs = items.filter(isDrug), goods = items.filter(p => !isDrug(p));
console.log(`재고 품목 ${items.length}개 (약품 ${drugs.length} · 물품 ${goods.length})`);
/* 식약처를 못 쓴 때 찾은 것, 성분 영문명(eng)을 받기 전에 찾은 것은 다시 */
const todo = drugs.filter(p => !cache[p.name] || cache[p.name].noMfds || (cache[p.name].m && cache[p.name].m.eng === undefined));
if (todo.length) {
  OP = await findOp();
  if (!OP) console.log('⚠ 식약처 허가정보를 불러오지 못했습니다 — data.go.kr 에서 "식품의약품안전처_의약품 제품 허가정보" 활용신청이 필요할 수 있습니다. 심평원 약가 정보만 붙입니다.');
}
let n = 0;
for (const p of todo) {
  const m = OP ? await mfds(p).catch(e => { console.log('  식약처 오류', p.name, e.message); return undefined; }) : undefined;
  if (m && !m.ee) m.ee = await nedrugDoc(m.seq, 'EE');
  if (m && !m.ud) m.ud = await nedrugDoc(m.seq, 'UD');
  const d = await dgamt(p, m).catch(() => null);
  if (m === undefined && (OP || !d)) continue;   // 오류(시간초과 등) — 기억하지 않고 다음에 다시 찾는다
  cache[p.name] = { m: m || null, d, at: new Date().toISOString().slice(0, 10), noMfds: !OP };
  console.log(`  ${++n}/${todo.length} ${p.name} → ${m ? m.name + (m.ee ? '' : ' (효능효과 없음)') : '식약처 없음'}${d ? ' · 약가 ' + d.payType : ''}`);
  if (n % 10 === 0) fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 1));
}
fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 1));

/* 질문에서 제품을 알아볼 이름들 (2026-12-04): 재고 이름·식약처 제품명과, 끝의 '주/정/캡슐…'을 뗀 이름('아트리주' → '아트리').
   서버(action=alias)가 3글자 미만은 버린다 — '세파' 같은 짧은 이름이 엉뚱한 질문에 걸리지 않게 */
const GENERIC = new Set(['주사액', '주사제', '프리필드', '시린지', '백신']);
function aliasKeys(pname, mname) {
  const base = [...queries(pname), ...queries(String(mname || '').replace(/\(.*$/, ''))];
  const out = new Set();
  for (const b of base) {
    const s = b.replace(/\s+/g, '');
    out.add(s);
    const t = s.replace(/(프리필드시린지|프리필드|주사액|주사|주|정|캡슐|연고|크림|겔|액|시럽)$/, '');
    if (/[가-힣]{3,}|[A-Za-z]{4,}/.test(t)) out.add(t);
  }
  return [...out].filter(k => k.length >= 3 && !GENERIC.has(k));
}
const ALIAS = [];
/* ── 문서 만들기 ── */
const today = new Date().toISOString().slice(0, 10);
const L = [];
L.push(`재고관리 품목 정보 (반듯한정형외과 재고관리 프로그램에 등록된 품목, ${today} 기준)`);
L.push('이 자료는 우리 병원 재고에 있는 약·주사·물품 목록이다. 약품에는 식약처 의약품 제품 허가정보(성분·함량, 성상=모양, 효능효과=쓰임새)와 심평원 약가기준정보(급여 구분·상한금액·투여경로)를 붙였다.');
L.push('이 자료는 고시(급여 인정 기준)가 아니다. 급여 인정 기준·횟수·대상은 성분명으로 고시 자료(요양급여 적용기준 세부사항 약제 등)를 찾아 확인한다.');
L.push('');
L.push('■ 약품·주사 (재고 카테고리별)');
const byCat = {}; for (const p of drugs) (byCat[p.cat || '(카테고리 없음)'] ||= []).push(p);
for (const [cat, list] of Object.entries(byCat)) {
  L.push(''); L.push(`[재고 카테고리: ${cat}]`);
  for (const p of list) {
    const c = cache[p.name] || {}, m = c.m, d = c.d;
    L.push(''); L.push(`◆ 재고 품목: ${p.name}`);
    L.push(`- 재고 카테고리: ${cat}${p.unit ? ` · 단위: ${p.unit}` : ''}${p.pay_code ? ` · 재고에 적힌 급여코드: ${p.pay_code}` : ''}${p.pay_type ? ` (${p.pay_type})` : ''}`);
    if (m) {
      L.push(`- 식약처 허가 제품명: ${m.name}${m.entp ? ` · 업체: ${m.entp}` : ''}${m.etc ? ` · ${m.etc}` : ''}${m.cancel && !/정상/.test(m.cancel) ? ` · 상태: ${m.cancel}` : ''}`);
      if (m.material || m.ingr) L.push(`- 성분·함량: ${m.material || m.ingr}`);
      if (m.eng) L.push(`- 성분 영문명: ${m.eng}`);
      if (m.chart) L.push(`- 모양(성상): ${cut(m.chart, 200)}`);
      if (m.pack) L.push(`- 포장: ${cut(m.pack, 120)}`);
      if (m.ee) L.push(`- 쓰임새(허가 효능효과): ${cut(m.ee, 450)}`);
      if (m.ud) L.push(`- 용법용량(요약): ${cut(m.ud, 250)}`);
      if (!m.exact) L.push(`- 주의: 식약처에서 '${m.q}'(으)로 찾은 이름이 재고 품목 이름과 정확히 같지 않다 — 같은 성분의 다른 회사 제품일 수 있다.`);
      if (!m.numOk) L.push(`- 주의: 재고 품목 이름의 숫자(함량·용량)와 맞는 허가 제품을 찾지 못해 다른 함량 제품 정보다. 함량은 재고 품목 이름을 따른다.`);
      if (m.others > 1) L.push(`- 참고: 식약처에서 '${m.q}'(으)로 찾은 제품이 ${m.others}개여서 이름·함량이 가장 맞는 것을 골랐다. 함량이 다르면 위 정보와 다를 수 있다.`);
    } else {
      L.push(`- 식약처 의약품 허가정보에서 찾지 못함 (의료기기·화장품·키트이거나 이름이 다를 수 있음). 성분을 짐작하지 않는다.`);
    }
    if (d) L.push(`- 심평원 약가기준정보: 코드 ${d.code} (${d.name}) · 급여 구분: ${d.payType || '-'} · 상한금액 ${d.price ? d.price.toLocaleString('ko-KR') + '원' : '-'} · 투여경로: ${d.route || '-'} · 규격: ${d.spec || ''}${d.unit || ''}${d.kind ? ' · ' + d.kind : ''}${d.byName ? ` (재고 품목 이름 '${queries(p.name)[0]}'(으)로 찾은 것 — 이름이 다르면 다른 제품일 수 있다)` : ''}`);
    if (d && !m) { const ing = /\(([^)_]+)\)/.exec(d.name); if (ing && /[가-힣]/.test(ing[1])) L.push(`- 성분(심평원 약가 제품명 괄호 속): ${ing[1]}`); }
    const ingName = m && (m.material ? m.material.split(',')[0].replace(/\s[\d.].*$/, '') : m.ingr.split(/[,\]]/).pop());
    L.push(`- 고시 찾기: ${ingName ? `성분명 '${ingName.trim()}'${m.eng ? ` / '${m.eng}'` : ''}(으)로 ` : ''}'요양급여 적용기준 세부사항 약제'와 약제 청구 자료에서 찾는다.`);
    if (ingName) {
      /* 성분이 3개 넘는 복합제(수액·비타민 등)는 첫 성분만 쓰면 그 성분 단일제로 오해한다 → '등(복합제)' */
      const parts = String(m.eng || '').split('/').filter(Boolean), multi = parts.length > 2;
      ALIAS.push({ k: aliasKeys(p.name, m.name), n: p.name, ko: ingName.trim() + (multi ? ' 등(복합제)' : ''), en: multi ? parts.slice(0, 2).join('/') + ' 등' : (m.eng || ''),
        mat: multi ? '' : (m.material || '').split(',')[0].replace(/^[^\d]*/, '').trim() });
    }
  }
}
L.push(''); L.push('■ 물품 (보조기·부목·드레싱·소모품 등 — 재고 카테고리별 품목 이름)');
L.push("카테고리 이름의 '급여'·'비급여'는 재고 프로그램에 적어 둔 구분이다. 급여 치료재료(보조기·부목·드레싱 등) 산정 기준은 고시 자료(치료재료·세부사항과 심사지침)에서 찾는다.");
const gCat = {}; for (const p of goods) (gCat[p.cat || '(카테고리 없음)'] ||= []).push(p);
for (const [cat, list] of Object.entries(gCat)) L.push(`- [${cat}] ${list.map(p => p.name + (p.pay_code ? ` (급여코드 ${p.pay_code})` : '')).join(' / ')}`);
const text = L.join('\n') + '\n';
const out = path.join(dir, '16_재고관리_품목_정보.txt');
fs.writeFileSync(out, text);
console.log(`만듦: ${out} (${Math.round(Buffer.byteLength(text) / 1024)}KB)`);
fs.writeFileSync(path.join(dir, '..', 'kb_inv_alias.json'), JSON.stringify(ALIAS, null, 1));   // 서버에 넣는 '제품명 → 성분' 목록 (확인용)
if (!NO_UPLOAD) {
  const j = await api('upload', '', { method: 'POST', headers: { 'content-type': 'text/plain; charset=utf-8', 'x-name': encodeURIComponent(path.basename(out)), 'x-replace': '1' }, body: text });
  console.log(`올림 → ${j.status}${j.removed ? ` · 예전 것 ${j.removed}개 지움` : ''}`);
  const a = await api('alias', '', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ALIAS) });
  console.log(`제품명 → 성분 힌트 ${a.count}개 넣음`);
}
await new Promise(r => setTimeout(r, 300));   // Windows Node 'Assertion failed … async.c' 피하기
process.exit(0);
