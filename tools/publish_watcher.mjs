// 감시 프로그램 자동 업데이트 배포 (2026-11-15) — tools/bitplus_watcher.ps1 을 사이트(public/dongseon/bit/)에 올릴 파일로 복사하고
// watcher.json { ver, sha256 } 을 만든다. ver 는 파일 안의 $MyVer 값. git push 로 배포되면 각 PC 의 감시 프로그램이 30분 안에 스스로 바꾼다.
// 같은 날 DB 에이전트도: tools/bit_db_agent.ps1 → bit_db_agent.ps1 + agent.json { ver = 파일 안의 $VER, sha256 } (db2.8 부터 스스로 바꾼다)
//   node tools/publish_watcher.mjs            (둘 다)
//   node tools/publish_watcher.mjs watcher    (감시만)   /   node tools/publish_watcher.mjs agent   (DB 에이전트만)   /   … capture (캡처 바만)
//   node tools/publish_watcher.mjs setup      (설치 스크립트 bitplus_install.ps1 · slip_capture_install.ps1 — 한 줄 설치용, 2026-12-07)
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const dir = path.join(root, 'public', 'dongseon', 'bit');
const only = process.argv[2] || '';
const items = [
  { key: 'watcher', src: 'bitplus_watcher.ps1', json: 'watcher.json', re: /\$MyVer = '([^']+)'/ },
  { key: 'agent', src: 'bit_db_agent.ps1', json: 'agent.json', re: /\$VER = '([^']+)'/ },
  { key: 'capture', src: 'slip_capture.ps1', json: 'capture.json', re: /\$CapVer = '([^']+)'/ },   // 진료실 캡처 바 — 감시 v4.0 이 sha256 으로 비교해 바꿔 준다 (2026-11-17)
  { key: 'rec', src: 'clinic_rec.ps1', json: 'rec.json', re: /\$RecVer = '([^']+)'/ },   // 진료 녹음 프로그램 — 감시 v4.1 이 sha256 으로 비교해 바꿔 준다 (2026-11-26)
];
fs.mkdirSync(dir, { recursive: true });
for (const it of items) {
  if (only && only !== it.key) continue;
  const buf = fs.readFileSync(path.join(root, 'tools', it.src));
  const m = it.re.exec(buf.toString('utf8'));
  if (!m) { console.error(it.src + ': 버전 표시를 찾지 못했습니다'); process.exit(1); }
  fs.writeFileSync(path.join(dir, it.src), buf);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
  fs.writeFileSync(path.join(dir, it.json), JSON.stringify({ ver: m[1], sha256, at: new Date().toISOString() }) + '\n');
  console.log('published', it.src, m[1], sha256);
}
/* 설치 스크립트 (2026-12-07, 진료실 어시 PC 한 줄 설치 assist-setup.txt): USB 없이 사이트에서 받아 쓰도록 그대로 복사 + setup.json { files: { 이름: sha256 } }.
   버전 표시가 없는 파일이라 sha256 만 — assist_install.ps1 이 받은 뒤 이 값과 맞는지 확인한다 */
if (!only || only === 'setup') {
  const files = {};
  for (const src of ['bitplus_install.ps1', 'slip_capture_install.ps1']) {
    const buf = fs.readFileSync(path.join(root, 'tools', src));
    fs.writeFileSync(path.join(dir, src), buf);
    files[src] = crypto.createHash('sha256').update(buf).digest('hex').toUpperCase();
    console.log('published', src, files[src]);
  }
  fs.writeFileSync(path.join(dir, 'setup.json'), JSON.stringify({ files, at: new Date().toISOString() }) + '\n');
}
