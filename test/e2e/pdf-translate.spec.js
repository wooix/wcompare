// test/e2e/pdf-translate.spec.js — 번역 버튼 게이팅 + 번역 결과가 반대편 pane에 열리는지.
// 실제 transpaper(LLM 호출, 페이지당 수십 초) 대신 스텁 실행 파일을 WCOMPARE_TRANSPAPER로 주입한다.
const { test, expect, _electron: electron } = require('@playwright/test');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { makePdf } = require('../helpers/makePdf.js');

const MAIN = path.join(__dirname, '..', '..', 'src', 'main', 'main.js');

// e2e 공통: 렌더러가 localStorage에 남기는 UI 상태(보기 형태 wc-layout, Night, Dict)가
// spec 사이로 새지 않도록 userData를 이 파일 전용 임시 폴더로 격리한다. 공유 프로필을 쓰면
// 요약 패널이 열린 채로 시작해 pane 폭이 달라지고, 배율·스크롤을 재는 테스트가 실행 순서에 따라 흔들린다.
const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-ud-'));
// The fixture invokes an agy-style transpaper stub, independent of the app default.
fs.writeFileSync(path.join(USER_DATA, 'settings.json'), JSON.stringify({ translate: { engine: 'agy' }, workspaceDir: path.join(USER_DATA, 'storage') }));
test.beforeEach(() => fs.rmSync(path.join(USER_DATA, 'storage'), { recursive: true, force: true }));
// 번역본은 작업 폴더의 프로젝트 폴더(<이름>.wcproj/stash/<해시>/translation)에 저장된다.
// 같은 논문의 프로젝트 폴더가 여럿일 수 있어 실제로 있는 파일을 모두 돌려준다.
const storedTranslations = (storage, source) => {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  let names = [];
  try { names = fs.readdirSync(storage); } catch { /* 작업 폴더가 아직 없다 */ }
  return names.filter(name => name.endsWith('.wcproj'))
    .map(name => path.join(storage, name, 'stash', hash, 'translation', 'paper.ko.pdf'))
    .filter(file => fs.existsSync(file));
};
const leftC = '.pdf-pane[data-side=left] .pdf-container';
const rightC = '.pdf-pane[data-side=right] .pdf-container';

// transpaper 계약: `transpaper <input> -o <output> -v`
//   - 페이지마다 stdout에 "page N: ..." 을 흘리고
//   - <output>에 번역된 PDF를 쓰고 exit 0
function stubTranspaper(dir, delay = 0) {
  const p = path.join(dir, 'transpaper');
  fs.writeFileSync(p, [
    '#!/bin/sh',
    'input="$1"; shift',
    'out=""',
    'while [ $# -gt 0 ]; do',
    '  if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi',
    'done',
    'echo "page 0: translated 3 blocks, 0 overflowed"',
    `sleep ${delay}`,
    'echo "page 1: translated 4 blocks, 0 overflowed"',
    `sleep ${delay}`,
    'cp "$input" "$out"',
    'echo "wrote $out"',
  ].join('\n'), { mode: 0o755 });
  return p;
}

function setup(tag, delay = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wc-tr-${tag}-`));
  const src = path.join(dir, 'paper.pdf');
  fs.writeFileSync(src, makePdf(5, { height: 900 }));
  return { dir, src, env: { ...process.env, WCOMPARE_TRANSPAPER: stubTranspaper(dir, delay) } };
}

test('PDF 한 개만 열면 번역 버튼이 활성화된다', async () => {
  const { dir, src, env } = setup('one');
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${USER_DATA}`, src], env });
  const win = await app.firstWindow();
  await win.waitForSelector(`${leftC} canvas`, { timeout: 20000 });
  await expect(win.locator('#btn-translate')).toBeEnabled();
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('PDF 두 개를 열면 번역 버튼이 비활성화된다', async () => {
  const { dir, src, env } = setup('two');
  const b = path.join(dir, 'other.pdf');
  fs.writeFileSync(b, makePdf(5, { height: 900 }));
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${USER_DATA}`, src, b], env });
  const win = await app.firstWindow();
  await win.waitForSelector(`${rightC} canvas`, { timeout: 20000 });
  await expect(win.locator('#btn-translate')).toBeDisabled();
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('번역 중이라는 표시가 비어 있는 쪽 창에 뜬다', async () => {
  const { dir, src, env } = setup('busy', 2); // 페이지 사이 2초 지연 → 진행 중 상태를 관찰
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${USER_DATA}`, src], env });
  const win = await app.firstWindow();
  await win.waitForSelector(`${leftC} canvas`, { timeout: 20000 });

  const busy = win.locator('.pdf-pane[data-side=right] .pdf-busy');
  await expect(busy).toBeHidden(); // 시작 전에는 없다

  await win.click('#btn-translate');
  await expect(busy).toBeVisible({ timeout: 5000 });
  await expect(busy).toContainText('한국어 번역 중…');
  await expect(busy).toContainText('/ 5 페이지', { timeout: 8000 }); // 원본 쪽 페이지 수를 분모로
  // 원본이 있는 왼쪽에는 오버레이가 뜨지 않는다
  await expect(win.locator('.pdf-pane[data-side=left] .pdf-busy')).toBeHidden();
  await expect(win.locator('#btn-translate')).toHaveText('번역 취소');
  await expect(win.locator('#btn-switch')).toBeDisabled();

  // 끝나면 오버레이가 사라지고 번역본이 렌더된다
  await expect(busy).toBeHidden({ timeout: 20000 });
  await win.waitForSelector(`${rightC} canvas`, { timeout: 20000 });

  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('원문만 열고 대조를 누르면 번역부터 하고, 다시 열면 저장된 번역본을 쓴다', async () => {
  const { dir, src, env } = setup('compare');
  const profile = path.join(dir, 'profile');
  const log = path.join(dir, 'runs');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ translate: { engine: 'agy' }, workspaceDir: path.join(dir, 'storage') }));
  // 실행 횟수를 세는 껍데기
  const counted = path.join(dir, 'counted');
  fs.writeFileSync(counted, `#!/bin/sh\necho run >> "${log}"\nexec "${env.WCOMPARE_TRANSPAPER}" "$@"\n`, { mode: 0o755 });
  const runs = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0;
  const launch = () => electron.launch({ args: [MAIN, `--user-data-dir=${profile}`, src], env: { ...env, WCOMPARE_TRANSPAPER: counted } });
  let app = await launch();
  try {
    let win = await app.firstWindow();
    await win.waitForSelector(`${leftC} canvas`, { timeout: 20000 });
    await win.waitForTimeout(500);
    expect(runs()).toBe(0); // 여는 것만으로는 번역하지 않는다
    await win.click('#btn-layout-compare');
    await win.waitForSelector(`${rightC} canvas`, { timeout: 20000 });
    await expect(win.locator('#btn-layout-compare')).toHaveClass(/\bon\b/);
    expect(runs()).toBe(1);
    await app.close();
    // 엔진을 바꾸어도 저장된 번역본을 그대로 쓴다.
    const settings = JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'));
    fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ ...settings, translate: { ...settings.translate, engine: 'claude' } }));
    app = await launch();
    win = await app.firstWindow();
    await win.waitForSelector(`${leftC} canvas`, { timeout: 20000 });
    // 프로젝트가 대조까지 되살렸으면 그대로 두고, 아니면 버튼으로 연다. 어느 쪽이든 번역은 다시 하지 않는다.
    await win.waitForTimeout(1500);
    if (!await win.locator('.pdf-pane[data-side=right].loaded').count()) await win.click('#btn-layout-compare');
    await win.waitForSelector(`${rightC} canvas`, { timeout: 20000 });
    expect(runs()).toBe(1);
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('대조를 눌러 시작한 번역이 실패하면 원문 보기로 돌아온다', async () => {
  const { dir, src, env } = setup('fail');
  const broken = path.join(dir, 'broken');
  fs.writeFileSync(broken, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${USER_DATA}`, src], env: { ...env, WCOMPARE_TRANSPAPER: broken } });
  try {
    const win = await app.firstWindow();
    win.on('dialog', dialog => dialog.accept()); // '번역 실패' 알림
    await win.waitForSelector(`${leftC} canvas`, { timeout: 20000 });
    await win.click('#btn-layout-compare');
    await expect(win.locator('#btn-layout-original')).toHaveClass(/\bon\b/, { timeout: 15000 });
    await expect(win.locator('#btn-translate')).toBeEnabled();
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('한눈에에서도 완료 쪽수·%·완료 예상이 보이고, 취소하면 다음 번역이 처음부터 센다', async () => {
  const { dir, src, env } = setup('strip', 4);
  const profile = path.join(dir, 'profile'); // 보기 형태·창 크기를 바꾸므로 다른 테스트와 나눠 쓴다
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ translate: { engine: 'agy' }, workspaceDir: path.join(dir, 'storage') }));
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${profile}`, src], env });
  try {
    const win = await app.firstWindow();
    await win.waitForSelector(`${leftC} canvas`, { timeout: 20000 });
    const row = win.locator('#translate-status');
    await expect(row).toBeHidden();
    await win.click('#btn-layout-learn');
    await win.click('#btn-translate');
    await expect(win.locator('.pdf-pane[data-side=right]')).toBeHidden();
    await expect(row).toBeVisible();
    await expect(row).toContainText('1 / 5 페이지 완료 · 20%');
    await expect(row).toContainText('2 / 5 페이지 완료 · 40%', { timeout: 10000 });
    await expect(row).toContainText(/\d{2}:\d{2} 완료 예상 · [\d.]+초\/페이지/);
    // 좁은 창에서도 글이 잘리지 않는다
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(640, 600));
    await expect.poll(() => row.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    // 번역본이 들어올 창이 보이면 오버레이가 맡는다
    await win.evaluate(() => document.getElementById('btn-layout-compare').click());
    await expect(row).toBeHidden();
    await expect(win.locator('.pdf-pane[data-side=right] .pdf-busy')).toContainText('/ 5 페이지');

    await win.evaluate(() => document.getElementById('btn-translate').click()); // 취소
    await expect(win.locator('#btn-translate')).toHaveText('한국어 번역 ▶');
    await expect(win.locator('.pdf-pane[data-side=right] .pdf-busy')).toBeHidden();
    await win.evaluate(() => document.getElementById('btn-translate').click());
    const busy = win.locator('.pdf-pane[data-side=right] .pdf-busy');
    await expect(busy).toContainText(/[01] \/ 5 페이지 완료/);
    await expect(busy).not.toContainText('2 / 5');
  } finally { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('번역하면 결과가 반대편 pane에 열린다', async () => {
  const { dir, src, env } = setup('run');
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${USER_DATA}`, src], env });
  const win = await app.firstWindow();
  await win.waitForSelector(`${leftC} canvas`, { timeout: 20000 });

  await win.click('#btn-translate');

  // 우측 pane에 번역본이 렌더된다
  await win.waitForSelector(`${rightC} canvas`, { timeout: 20000 });
  // 상태바가 진행률에서 통상 표시로 복귀 + 양쪽 페이지 수가 잡힌다
  await win.waitForFunction(
    () => /L 1\/5\s+R 1\/5/.test(document.getElementById('pdf-status').textContent || ''),
    null, { timeout: 10000 },
  );
  expect(storedTranslations(path.join(USER_DATA, 'storage'), path.join(dir, 'paper.pdf'))).not.toHaveLength(0);
  // 양쪽이 다 찼으므로 버튼은 다시 비활성
  await expect(win.locator('#btn-translate')).toBeDisabled();

  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Codex direct PDF: no transpaper, model gpt-6-astra, generated PDF opens on the right',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'wc-codex-direct-ui-'));
 const src=path.join(dir,'paper.pdf'),profile=path.join(dir,'profile'),bin=path.join(dir,'codex');
 fs.mkdirSync(profile);fs.writeFileSync(src,makePdf(2));
 fs.writeFileSync(path.join(profile,'settings.json'),JSON.stringify({translate:{engine:'codex'},workspaceDir:path.join(dir,'storage')}));
 fs.writeFileSync(bin,`#!${process.execPath}\nlet text='';process.stdin.on('data',d=>text+=d);process.stdin.on('end',()=>{require('fs').writeFileSync(process.env.LOG,JSON.stringify({args:process.argv.slice(2),text}));setTimeout(()=>require('fs').writeFileSync('translated.pdf',Buffer.from(process.env.RESULT,'base64')),800);});`,{mode:0o755});
 const app=await electron.launch({args:[MAIN,'--user-data-dir='+profile,src],env:{...process.env,WCOMPARE_CODEX:bin,WCOMPARE_TRANSPAPER:'/missing/transpaper',LOG:path.join(dir,'log'),RESULT:makePdf(2,{lines:2}).toString('base64')}});
 try{
 const win=await app.firstWindow();await win.waitForSelector(`${leftC} canvas`);
 await win.click('#btn-translate');
 await expect(win.locator('.pdf-pane[data-side=right] .pdf-busy')).toContainText('PDF 전체 2페이지');
 await win.waitForSelector(`${rightC} canvas`,{timeout:15000});
 const log=JSON.parse(fs.readFileSync(path.join(dir,'log')));expect(log.args).toContain('gpt-6-astra');expect(log.text).toContain('원본과 동일한 형태');
 expect(storedTranslations(path.join(dir,'storage'),src)).not.toHaveLength(0);
 }finally{await app.close();fs.rmSync(dir,{recursive:true,force:true});}
});
