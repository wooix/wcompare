// test/e2e/pdf-m1.spec.js — M1 quick wins + 미러 점프(3.2) + TOC(탐색기의 목차 탭).
// 미러 점프의 전제: 원문↔번역본(<이름>.pdf ↔ <이름>.ko.pdf)은 페이지 지오메트리를 공유한다.
const { test, expect, _electron: electron } = require('@playwright/test');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { makePdf } = require('../helpers/makePdf.js');

const MAIN = path.join(__dirname, '..', '..', 'src', 'main', 'main.js');

// e2e 공통: 렌더러가 localStorage에 남기는 UI 상태(보기 형태 wc-layout, Night, Dict)가
// spec 사이로 새지 않도록 userData를 이 파일 전용 임시 폴더로 격리한다. 공유 프로필을 쓰면
// 요약 패널이 열린 채로 시작해 pane 폭이 달라지고, 배율·스크롤을 재는 테스트가 실행 순서에 따라 흔들린다.
const USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-ud-'));
const L = '.pdf-pane[data-side=left]';
const R = '.pdf-pane[data-side=right]';

// transpaper 출력 규칙(<이름>.ko.pdf)을 따르는 원문/번역본 쌍
function writeKoPair(tag) {
  const a = path.join(os.tmpdir(), `wc-m1-${tag}.pdf`);
  const ko = path.join(os.tmpdir(), `wc-m1-${tag}.ko.pdf`);
  fs.writeFileSync(a, makePdf(5, { height: 900, lines: 4 }));
  fs.writeFileSync(ko, makePdf(5, { height: 900, lines: 4 }));
  return { a, ko };
}

test('야간 모드: 페이지 canvas만 반전되고 상태가 저장된다', async () => {
  const a = path.join(os.tmpdir(), `wc-m1-night-${Date.now()}.pdf`);
  fs.writeFileSync(a, makePdf(2, { height: 900 }));
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${USER_DATA}`, a] });
  const win = await app.firstWindow();
  await win.waitForSelector(`${L} canvas`, { timeout: 20000 });

  await win.click('#btn-night');
  await expect(win.locator('#pdfview')).toHaveClass(/night/);
  await expect(win.locator('#btn-night')).toHaveText('Night: ON');
  const filter = await win.locator(`${L} .pdfViewer .page canvas`).first()
    .evaluate((el) => getComputedStyle(el).filter);
  expect(filter).toContain('invert'); // canvas에만 필터 — 마커 레이어는 형제라 원색 유지

  // localStorage에 저장되어 다음 세션에도 이어진다
  expect(await win.evaluate(() => localStorage.getItem('wc-night'))).toBe('1');

  await win.click('#btn-night');
  await expect(win.locator('#pdfview')).not.toHaveClass(/night/);

  await app.close();
  fs.rmSync(a, { force: true });
});

test('미러 점프: Alt+클릭으로 반대편이 같은 위치로 이동하고 펄스가 뜬다', async () => {
  const { a, ko } = writeKoPair('jump' + Date.now());
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${USER_DATA}`, a, ko] });
  const win = await app.firstWindow();
  await win.waitForSelector(`${R} .textLayer span`, { timeout: 20000 });

  // Sync를 끄고 오른쪽을 문서 끝으로 보내 어긋난 상태를 만든다
  await win.click('#btn-sync');
  await win.evaluate((sel) => {
    const el = document.querySelector(`${sel} .pdf-container`);
    el.scrollTop = el.scrollHeight;
  }, R);
  await win.waitForTimeout(200);
  const before = await win.evaluate((sel) => document.querySelector(`${sel} .pdf-container`).scrollTop, R);
  expect(before).toBeGreaterThan(1000);

  // 왼쪽 1쪽 텍스트 위를 Alt+클릭 → 오른쪽이 1쪽 근처로 되돌아온다
  await win.locator(`${L} .textLayer span`).first().click({ modifiers: ['Alt'] });
  await expect
    .poll(() => win.evaluate((sel) => document.querySelector(`${sel} .pdf-container`).scrollTop, R), { timeout: 5000 })
    .toBeLessThan(before / 2);
  await expect(win.locator(`${R} .wc-pulse`)).toHaveCount(1); // 도착 지점 펄스

  // 이동 직전 위치가 링크 히스토리에 쌓여 뒤로가기가 활성화된다
  await expect(win.locator('#btn-back')).toBeEnabled();

  await app.close();
  fs.rmSync(a, { force: true }); fs.rmSync(ko, { force: true });
});

// ----- 목차(TOC) — 왼쪽 탐색기(#pdf-workspace)의 'TOC' 탭 -----
// 목차는 예전의 별도 드로어(툴바 #btn-toc)가 아니라 탐색기 안의 탭이다. 탐색기 접힘 상태는 설정에,
// 폭은 localStorage에 남으므로 이 테스트들은 실행마다 전용 프로필·작업 폴더·제어 소켓을 쓴다.
async function launchWithNavigator(tag, pdfs) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `wc-m1-${tag}-`)));
  const files = pdfs.map((bytes, i) => {
    const file = path.join(home, `doc-${i}.pdf`);
    fs.writeFileSync(file, bytes);
    return file;
  });
  fs.mkdirSync(path.join(home, 'workspace'));
  const app = await electron.launch({
    args: [MAIN, `--user-data-dir=${path.join(home, 'profile')}`, ...files],
    env: { ...process.env, WCOMPARE_STORAGE_DIR: path.join(home, 'local'),
      WCOMPARE_WORKSPACE_DIR: path.join(home, 'workspace'), WCOMPARE_CONTROL_SOCKET: path.join(home, 'ipc.sock') },
  });
  const win = await app.firstWindow();
  // 좁은 창(840px 이하)에서는 탐색기가 overlay로 바뀌어 접힌 채 시작한다 — 도킹 폭을 보장한다.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 800));
  await expect.poll(() => win.evaluate(() => innerWidth)).toBeGreaterThan(1000);
  await win.waitForSelector(`${L} .textLayer span`, { timeout: 20000 });
  // 새 프로필의 기본값: 탐색기가 펼쳐져 있고 '폴더' 탭이 선택돼 있다.
  await expect(win.locator('#nav-collapse')).toHaveAttribute('aria-expanded', 'true');
  await expect(win.locator('#nav-tab-folder')).toHaveAttribute('aria-selected', 'true');
  await win.waitForTimeout(300); // 탐색기가 펼쳐진 뒤의 fit 재배치가 끝난 폭을 기준으로 잰다
  const close = async () => { await app.close(); fs.rmSync(home, { recursive: true, force: true }); };
  return { app, win, close };
}

test('TOC 탭: 목차가 뜨고 클릭하면 그 페이지로 이동하며 히스토리에 쌓인다', async () => {
  const { win, close } = await launchWithNavigator('toc', [makePdf(5, { height: 900, outline: true })]);
  try {
    const pageW = () => win.locator(`${L} .pdfViewer .page`).first().evaluate((el) => el.clientWidth);
    const before = await pageW();

    // PDF 화면에는 툴바 TOC 버튼이 없다 — 목차로 가는 길은 탐색기 탭 하나다.
    await expect(win.locator('#btn-toc')).toBeHidden();
    await expect(win.locator('.pdf-outline')).toBeHidden(); // '폴더' 탭이 기본이라 목차 패널은 가려져 있다
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(0);

    await win.click('#nav-tab-toc');
    await expect(win.locator('#nav-tab-toc')).toHaveAttribute('aria-selected', 'true');
    await expect(win.locator('.pdf-outline')).toBeVisible();
    await expect(win.locator('.pdf-outline .toc-item')).toHaveCount(5);
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(1);
    // 목차는 탐색기 안에서 폴더 자리를 대신할 뿐, 열을 더 차지하지 않는다 → 페이지 폭이 그대로다
    // (예전 드로어는 pane을 나눠 fit 폭을 좁혔다).
    await win.waitForTimeout(300);
    expect(Math.abs((await pageW()) - before)).toBeLessThanOrEqual(1);

    await win.locator('.pdf-outline .toc-item', { hasText: 'Section 4' }).click();
    await expect(win.locator('#pdf-page')).toHaveValue('4', { timeout: 5000 });
    await expect(win.locator('#btn-back')).toBeEnabled(); // goToDestination 경유 → 히스토리 자동 연동

    // 탐색기를 접으면 목차도 함께 사라지고, 그 폭만큼 fit(page-width)이 넓어진다.
    await win.click('#nav-collapse');
    await expect(win.locator('#nav-collapse')).toHaveAttribute('aria-expanded', 'false');
    await expect(win.locator('.pdf-outline')).toBeHidden();
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(0);
    await expect.poll(pageW, { timeout: 5000 }).toBeGreaterThan(before);
    await expect(win.locator('#pdf-page')).toHaveValue('4'); // 접어도 읽던 쪽은 그대로

    // 다시 펼치면 마지막 탭(TOC)과 폭이 돌아온다.
    await win.click('#nav-collapse');
    await expect(win.locator('.pdf-outline .toc-item')).toHaveCount(5);
    await expect(win.locator('.pdf-outline')).toBeVisible();
    await expect.poll(pageW, { timeout: 5000 }).toBeLessThanOrEqual(before + 1);
  } finally {
    await close();
  }
});

test('목차 없는 PDF는 TOC 탭에 (목차 없음)을 보여준다', async () => {
  const { win, close } = await launchWithNavigator('notoc', [makePdf(2, { height: 900 })]);
  try {
    await win.click('#nav-tab-toc');
    await expect(win.locator('.pdf-outline .toc-empty')).toBeVisible();
    await expect(win.locator('.pdf-outline .toc-empty')).toHaveText('(목차 없음)');
    await expect(win.locator('.pdf-outline .toc-item')).toHaveCount(0);
  } finally {
    await close();
  }
});

test('목차는 탐색기 안에 하나뿐이고 왼쪽 문서를 따른다 (양쪽에 PDF가 있어도)', async () => {
  // 왼쪽 전용 규칙은 diff 모드의 md TOC와 PDF 모드가 같아야 한다. 오른쪽은 대조 대상일 뿐 순서대로
  // 읽어 내려가는 문서가 아니다. 쪽수를 다르게 해서 '어느 문서의 목차인지'를 항목 수로 구별한다.
  const { win, close } = await launchWithNavigator('rtoc', [
    makePdf(3, { height: 900, outline: true }), makePdf(4, { height: 900, outline: true })]);
  try {
    await win.waitForSelector(`${R} canvas`, { timeout: 20000 });

    await win.click('#nav-tab-toc');
    await expect(win.locator('.pdf-outline')).toBeVisible();
    // '개수'로 센다 — toBeHidden()은 DOM에 없는 요소에도 참이라, 승격 뒤에는 감시가 죽는다.
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(1);
    await expect(win.locator('.pdf-outline')).toHaveCount(1); // 앱 전체에 하나뿐이다
    await expect(win.locator('#pdf-workspace .pdf-outline')).toHaveCount(1); // 그 하나가 탐색기 안에 있다
    await expect(win.locator(`${L} .pdf-outline`)).toHaveCount(0);
    await expect(win.locator(`${R} .pdf-outline`)).toHaveCount(0);
    await expect(win.locator('.pdf-outline .toc-item')).toHaveCount(3); // 왼쪽(3쪽) 문서의 목차

    // 목차는 두 pane '왼쪽 바깥'에 온다 — 뷰어를 가리지 않는다.
    const outline = await win.locator('.pdf-outline').boundingBox();
    const lHost = await win.locator(`${L} .pdf-viewer-host`).boundingBox();
    expect(outline.x + outline.width).toBeLessThanOrEqual(lHost.x + 1);

    // 두 뷰어 폭이 같다. 목차를 연 상태에서도 성립해야 한다.
    const lPane = await win.locator(L).boundingBox();
    const rPane = await win.locator(R).boundingBox();
    expect(Math.abs(lPane.width - rPane.width)).toBeLessThanOrEqual(2);

    // 좌우를 바꾸면 목차도 새 왼쪽(4쪽) 문서의 것으로 바뀐다 — 낡은 목차가 남지 않는다.
    await win.click('#btn-switch');
    await expect(win.locator('.pdf-outline .toc-item')).toHaveCount(4);
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(1);
    await expect(win.locator('.pdf-outline')).toHaveCount(1);
    await expect(win.locator('.pdf-outline')).toBeVisible();
    await expect(win.locator('#nav-tab-toc')).toHaveAttribute('aria-selected', 'true');
  } finally {
    await close();
  }
});

test('전체 텍스트 복사 IPC: main 경유로 클립보드에 기록된다', async () => {
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${USER_DATA}`] });
  const win = await app.firstWindow();
  await win.waitForSelector('#toolbar', { timeout: 20000 });

  await win.evaluate(() => window.wcompare.copyText('wcompare 전체 텍스트 복사 테스트'));
  const text = await app.evaluate(({ clipboard }) => clipboard.readText());
  expect(text).toBe('wcompare 전체 텍스트 복사 테스트');

  await app.close();
});

test('메뉴에 Recent Files 서브메뉴가 있고, 연 파일이 기록된다', async () => {
  const a = path.join(os.tmpdir(), `wc-m1-rf-${Date.now()}.pdf`);
  fs.writeFileSync(a, makePdf(1, { height: 900 }));
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${USER_DATA}`, a] });
  const win = await app.firstWindow();
  await win.waitForSelector(`${L} canvas`, { timeout: 20000 });

  const found = await app.evaluate(({ Menu }, base) => {
    const file = Menu.getApplicationMenu().items.find((i) => i.label === 'File');
    const recent = file.submenu.items.find((i) => i.label === 'Recent Files');
    if (!recent) return { hasMenu: false };
    return {
      hasMenu: true,
      hasEntry: recent.submenu.items.some((i) => i.label === base),
    };
  }, path.basename(a));
  expect(found.hasMenu).toBe(true);
  expect(found.hasEntry).toBe(true); // CLI로 연 파일도 file IPC를 지나며 기록된다

  await app.close();
  fs.rmSync(a, { force: true });
});
