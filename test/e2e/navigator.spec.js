// test/e2e/navigator.spec.js — PDF 화면의 왼쪽 탐색기(#pdf-workspace): 폴더/TOC 탭과 접기 버튼.
//
// 탐색기는 하나의 열이고, 위쪽 탭(#nav-tab-folder '폴더' · #nav-tab-toc 'TOC')으로 패널을 바꾼다.
// 접기 버튼(#nav-collapse)과 툴바 단축 버튼(#btn-workspace '탐색기')은 같은 열림 상태를 움직인다.
// 열림 상태는 설정(ui.workspaceOpen), 폭은 localStorage(wc-workspace-width)에 남으므로
// 테스트마다 전용 프로필·작업 폴더·보관 폴더·제어 소켓을 쓴다.
const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { makePdf } = require('../helpers/makePdf');

const L = '.pdf-pane[data-side=left]';
const R = '.pdf-pane[data-side=right]';
const WIDTH_KEY = 'wc-workspace-width';
const DEFAULT_WIDTH = 232;
const STEP = 16; // 손잡이 방향키 한 번(workspaceSplit.js)

// 전용 샌드박스. pdfs는 { 파일이름: 바이트 }이고 이름 순서대로 왼쪽·오른쪽에 연다.
// 작업 폴더에는 폴더 탭이 보여 줄 하위 폴더 하나(papers/inside.pdf)를 미리 만들어 둔다.
function sandbox(pdfs) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-nav-')));
  const root = path.join(home, 'workspace');
  fs.mkdirSync(path.join(root, 'papers'), { recursive: true });
  fs.writeFileSync(path.join(root, 'papers', 'inside.pdf'), makePdf(1));
  const files = Object.entries(pdfs).map(([name, bytes]) => {
    const file = path.join(home, name);
    fs.writeFileSync(file, bytes);
    return file;
  });
  const profile = path.join(home, 'profile');
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE; // 패키징된 앱으로도 같은 테스트를 돌린다
  let app;
  const start = async ({ width = 1280, height = 800 } = {}) => {
    app = await electron.launch({ executablePath,
      args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]),
        '--user-data-dir=' + profile, ...files],
      env: { ...process.env, WCOMPARE_STORAGE_DIR: path.join(home, 'local'), WCOMPARE_WORKSPACE_DIR: root,
        WCOMPARE_CONTROL_SOCKET: path.join(home, 'ipc.sock') } });
    const win = await app.firstWindow();
    await resize(win, width, height);
    await win.waitForSelector(`${L} .textLayer span`, { timeout: 20000 });
    return win;
  };
  const resize = async (win, width, height) => {
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), [width, height]);
    await expect.poll(() => win.evaluate(() => innerWidth)).toBe(width);
  };
  const savedOpen = () => {
    try { return JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8')).ui?.workspaceOpen; }
    catch { return undefined; }
  };
  const stop = async () => { await app?.close(); app = undefined; };
  const dispose = async () => { await stop(); fs.rmSync(home, { recursive: true, force: true }); };
  return { start, stop, dispose, resize, savedOpen };
}

const rect = (win, selector) => win.evaluate((selector) => {
  const r = document.querySelector(selector).getBoundingClientRect();
  return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
}, selector);
const overlaps = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5;
const navWidth = (win) => rect(win, '#pdf-workspace').then((r) => r.width);
const scrollTop = (win, side = L) => win.evaluate((sel) => document.querySelector(`${sel} .pdf-container`).scrollTop, side);
const pageWidth = (win) => win.locator(`${L} .pdfViewer .page`).first().evaluate((el) => el.clientWidth);
// 탭이 가리키는 패널(aria-controls) — 패널의 id는 구현에 맡기고 접근성 연결로만 찾는다.
const panelOf = async (win, tab) => win.locator('#' + await win.locator(tab).getAttribute('aria-controls'));
// 접기 버튼이 실제로 눌리는 자리에 있는가(다른 요소에 덮이지 않았는가).
const collapseIsOnTop = (win) => win.evaluate(() => {
  const button = document.getElementById('nav-collapse');
  const r = button.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return r.width > 0 && r.height > 0 && !!hit && button.contains(hit);
});
const accessibleName = (win, selector) => win.locator(selector)
  .evaluate((el) => (el.getAttribute('aria-label') || el.title || el.textContent || '').trim());

// 목차의 "지금 보는 쪽" 표시(currentOutline.js) — 언제나 많아야 한 행이다.
const current = (win) => win.locator('.pdf-outline .toc-item[aria-current=location]');
const currentTitle = (win) => current(win).locator('.toc-title');
async function expectCurrent(win, title) {
  await expect(currentTitle(win)).toHaveText(title);
  await expect(current(win)).toHaveCount(1);
  await expect(win.locator('.pdf-outline [aria-current]')).toHaveCount(1);
}
async function gotoPage(win, page) {
  await win.fill('#pdf-page', String(page));
  await win.locator('#pdf-page').press('Enter');
  await expect(win.locator('#pdf-page')).toHaveValue(String(page));
}
// 표시된 행이 목차 스크롤 영역 안에 온전히 들어와 있는가.
const currentInView = (win) => win.evaluate(() => {
  const scroller = document.querySelector('.pdf-outline');
  const row = scroller.querySelector('[aria-current=location]');
  if (!row) return false;
  const box = scroller.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  return r.height > 0 && r.top >= box.top - 1 && r.bottom <= box.bottom + 1;
});

// 중첩 목차가 있는 4쪽 PDF(makePdf는 평평한 목차만 만든다):
//   Chapter 1 (1쪽) ─ Section 1.1 (2쪽) · Section 1.2 (3쪽),  Chapter 2 (4쪽)
function nestedPdf({ width = 300, height = 900 } = {}) {
  const pageObj = (i) => 4 + 2 * i; // 쪽 i(0-based)의 객체 번호. 4~11이 쪽·내용, 12~16이 목차
  const dest = (i) => `/Dest [${pageObj(i)} 0 R /XYZ 0 ${height} null]`;
  const bodies = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 12 0 R >>',
    `<< /Type /Pages /Kids [${[0, 1, 2, 3].map((i) => `${pageObj(i)} 0 R`).join(' ')}] /Count 4 >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (let i = 0; i < 4; i++) {
    const stream = `BT /F1 28 Tf 24 ${height - 60} Td (Page ${i + 1}) Tj ET`;
    bodies.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${pageObj(i) + 1} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    bodies.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }
  bodies.push(
    '<< /Type /Outlines /First 13 0 R /Last 16 0 R /Count 4 >>',
    `<< /Title (Chapter 1) /Parent 12 0 R /Next 16 0 R /First 14 0 R /Last 15 0 R /Count 2 ${dest(0)} >>`,
    `<< /Title (Section 1.1) /Parent 13 0 R /Next 15 0 R ${dest(1)} >>`,
    `<< /Title (Section 1.2) /Parent 13 0 R /Prev 14 0 R ${dest(2)} >>`,
    `<< /Title (Chapter 2) /Parent 12 0 R /Prev 13 0 R ${dest(3)} >>`,
  );
  let pdf = '%PDF-1.4\n';
  const offsets = bodies.map((body, i) => {
    const offset = pdf.length; // ASCII뿐이라 글자 수 = 바이트 수
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${bodies.length + 1}\n0000000000 65535 f \n`
    + offsets.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('')
    + `trailer\n<< /Size ${bodies.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, 'latin1');
}

async function expectTab(win, active) {
  const other = active === 'toc' ? 'folder' : 'toc';
  await expect(win.locator(`#nav-tab-${active}`)).toHaveAttribute('aria-selected', 'true');
  await expect(win.locator(`#nav-tab-${other}`)).toHaveAttribute('aria-selected', 'false');
  await expect(await panelOf(win, `#nav-tab-${active}`)).toBeVisible();
  await expect(await panelOf(win, `#nav-tab-${other}`)).toBeHidden(); // 한 번에 한 패널만 보인다
}

async function expectExpanded(win, expanded) {
  await expect(win.locator('#nav-collapse')).toHaveAttribute('aria-expanded', String(expanded));
  await expect(win.locator('#btn-workspace')).toHaveAttribute('aria-pressed', String(expanded));
  await expect(win.locator('#nav-collapse')).toBeVisible(); // 접혀 있어도 버튼은 남는다
  if (expanded) await expect(win.locator('#pdf-workspace')).toBeVisible();
  else await expect(win.locator('#pdf-workspace')).toBeHidden();
}

test('탭: 기본은 폴더, 전환해도 쪽·폭이 그대로이고 TOC로 이동하며 폴더 상태가 유지된다', async () => {
  test.setTimeout(60000);
  const box = sandbox({ 'paper.pdf': makePdf(5, { height: 900, lines: 4, outline: true }) });
  try {
    const win = await box.start();
    await expectExpanded(win, true);

    // 구조와 접근성: 탐색기 맨 위의 tablist 하나에 탭 두 개, 기본은 '폴더'.
    const tablist = win.locator('#pdf-workspace [role=tablist]');
    await expect(tablist).toHaveCount(1);
    await expect(tablist.locator('[role=tab]')).toHaveCount(2);
    await expect(tablist.locator('#nav-tab-folder')).toHaveText('폴더');
    await expect(tablist.locator('#nav-tab-toc')).toHaveText('TOC');
    expect(await win.locator('#nav-tab-folder').evaluate((el) => el.tagName)).toBe('BUTTON');
    expect(await win.locator('#nav-tab-toc').evaluate((el) => el.tagName)).toBe('BUTTON');
    await expectTab(win, 'folder');
    const folderPanel = await panelOf(win, '#nav-tab-folder');
    const tocPanel = await panelOf(win, '#nav-tab-toc');
    await expect(folderPanel).toHaveAttribute('role', 'tabpanel');
    await expect(tocPanel).toHaveAttribute('role', 'tabpanel');
    const nav = await rect(win, '#pdf-workspace');
    const tabs = await rect(win, '#pdf-workspace [role=tablist]');
    expect(tabs.top - nav.top).toBeLessThanOrEqual(8); // 탭 줄이 탐색기 맨 위에 있다
    expect(tabs.height).toBeLessThanOrEqual(44);      // 그리고 얇다

    // 목차는 탐색기 안에 하나뿐이고, 툴바 TOC 버튼은 PDF 화면에 없다. 단축 버튼은 '탐색기'.
    await expect(win.locator('.pdf-outline')).toHaveCount(1);
    await expect(tocPanel.locator('.pdf-outline')).toHaveCount(1);
    await expect(win.locator('#btn-toc')).toBeHidden();
    await expect(win.locator('#btn-workspace')).toBeVisible();
    await expect(win.locator('#btn-workspace')).toContainText('탐색기');
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(0); // 폴더 탭에서는 목차를 보여 주지 않는다

    // 폴더 탭: 하위 폴더를 펼쳐 둔다(탭을 오간 뒤에도 남아 있어야 한다).
    const papers = folderPanel.getByRole('treeitem', { name: 'papers', exact: true });
    await papers.click();
    await expect(papers).toHaveAttribute('aria-expanded', 'true');
    await expect(papers).toHaveAttribute('aria-selected', 'true');
    await expect(folderPanel.getByText('inside.pdf', { exact: true })).toBeVisible();

    // 읽던 자리를 3쪽 언저리로 옮겨 두고 탭을 바꾼다 — 쪽도, 탐색기 폭도, 페이지 폭도 움직이지 않는다.
    await win.evaluate((sel) => { document.querySelector(`${sel} .pdf-container`).scrollTop = 2000; }, L);
    await expect.poll(() => scrollTop(win)).toBeGreaterThan(1500);
    await win.waitForTimeout(300);
    const before = { top: await scrollTop(win), nav: await navWidth(win), page: await pageWidth(win),
      panes: await rect(win, '.pdf-panes'), pageNo: await win.locator('#pdf-page').inputValue() };
    const expectUnmoved = async () => {
      await win.waitForTimeout(300); // 재배치가 일어난다면 이 사이에 끝난다
      expect(await scrollTop(win)).toBeCloseTo(before.top, 0);
      expect(await navWidth(win)).toBeCloseTo(before.nav, 0);
      expect(await pageWidth(win)).toBeCloseTo(before.page, 0);
      const panes = await rect(win, '.pdf-panes');
      expect(panes.left).toBeCloseTo(before.panes.left, 0);
      expect(panes.width).toBeCloseTo(before.panes.width, 0);
      await expect(win.locator('#pdf-page')).toHaveValue(before.pageNo);
    };

    await win.click('#nav-tab-toc');
    await expectTab(win, 'toc');
    await expect(win.locator('.pdf-outline')).toBeVisible();
    await expect(win.locator('.pdf-outline .toc-item')).toHaveCount(5);
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(1);
    await expect(folderPanel.getByRole('treeitem', { name: 'papers', exact: true })).toBeHidden();
    await expectUnmoved();

    // 목차 이동은 그대로 동작하고 링크 히스토리에 쌓인다.
    await win.locator('.pdf-outline .toc-item', { hasText: 'Section 5' }).click();
    await expect(win.locator('#pdf-page')).toHaveValue('5', { timeout: 5000 });
    await expect(win.locator('#btn-back')).toBeEnabled();
    await expectTab(win, 'toc'); // 이동해도 탭은 그대로

    // 폴더 탭으로 돌아오면 펼침·선택이 남아 있고, 방금 이동한 쪽도 그대로다.
    await win.click('#nav-tab-folder');
    await expectTab(win, 'folder');
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(0);
    await expect(papers).toHaveAttribute('aria-expanded', 'true');
    await expect(papers).toHaveAttribute('aria-selected', 'true');
    await expect(folderPanel.getByText('inside.pdf', { exact: true })).toBeVisible();
    await expect(win.locator('#pdf-page')).toHaveValue('5');
    expect(await navWidth(win)).toBeCloseTo(before.nav, 0);

    // 키보드: 탭 줄 안에서 방향키로 옮겨 가고 Enter로 고른다(자동 선택 구현이어도 Enter는 같은 탭을 다시 고를 뿐이다).
    await win.locator('#nav-tab-folder').focus();
    await win.keyboard.press('ArrowRight');
    await expect(win.locator('#nav-tab-toc')).toBeFocused();
    await win.keyboard.press('Enter');
    await expectTab(win, 'toc');
    await expect(win.locator('#nav-tab-toc')).toBeFocused();
    await win.keyboard.press('ArrowLeft');
    await expect(win.locator('#nav-tab-folder')).toBeFocused();
    await win.keyboard.press('Enter');
    await expectTab(win, 'folder');
    await expect(win.locator('#pdf-page')).toHaveValue('5'); // 탭 방향키가 PDF 단축키로 새지 않는다
  } finally {
    await box.dispose();
  }
});

test('접기 버튼: 접고 펼치면 마지막 탭·폭이 돌아오고, 툴바 단축 버튼·키보드·재시작과 같은 상태를 쓴다', async () => {
  test.setTimeout(90000);
  const box = sandbox({ 'paper.pdf': makePdf(4, { height: 900, outline: true }) });
  try {
    let win = await box.start();
    const split = win.locator('.workspace-split');
    const collapse = win.locator('#nav-collapse');
    await expectExpanded(win, true);
    await expect.poll(() => navWidth(win)).toBeCloseTo(DEFAULT_WIDTH, 0);

    // 버튼 자체: 진짜 button, 이름이 있고, 탐색기를 가리키며, 작다.
    expect(await collapse.evaluate((el) => el.tagName)).toBe('BUTTON');
    expect(await accessibleName(win, '#nav-collapse')).not.toBe('');
    await expect(collapse).toHaveAttribute('aria-controls', 'pdf-workspace');
    expect((await rect(win, '#nav-collapse')).width).toBeLessThanOrEqual(40);
    expect(await collapseIsOnTop(win)).toBe(true);
    // 펼친 상태에서 폭 조절 손잡이를 가리지 않는다.
    expect(overlaps(await rect(win, '#nav-collapse'), await rect(win, '.workspace-split'))).toBe(false);

    // TOC 탭을 고르고 폭을 한 칸 넓혀 둔다 — 접었다 펼칠 때 돌아와야 할 상태.
    await win.click('#nav-tab-toc');
    await expect(win.locator('.pdf-outline .toc-item')).toHaveCount(4);
    await split.focus();
    await win.keyboard.press('ArrowRight');
    const wide = DEFAULT_WIDTH + STEP;
    await expect.poll(() => navWidth(win)).toBeCloseTo(wide, 0);
    expect(await win.evaluate((key) => localStorage.getItem(key), WIDTH_KEY)).toBe(String(wide));
    await win.waitForTimeout(300);
    const openPanes = await rect(win, '.pdf-panes');

    // 접기: 탐색기·손잡이·목차가 사라지고 PDF가 그만큼 넓어진다. 버튼은 남고 PDF 페이지를 가리지 않는다.
    await collapse.click();
    await expectExpanded(win, false);
    await expect(split).toBeHidden();
    await expect(win.locator('.pdf-outline')).toBeHidden();
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(0);
    await expect.poll(async () => (await rect(win, '.pdf-panes')).width).toBeGreaterThan(openPanes.width + wide - 48);
    expect(await collapseIsOnTop(win)).toBe(true);
    expect((await rect(win, '#nav-collapse')).width).toBeLessThanOrEqual(40);
    await win.waitForTimeout(300);
    expect(overlaps(await rect(win, '#nav-collapse'), await rect(win, `${L} .pdfViewer .page`))).toBe(false);
    await expect.poll(box.savedOpen).toBe(false); // 기존 설정 키(ui.workspaceOpen)에 저장된다
    expect(await win.evaluate((key) => localStorage.getItem(key), WIDTH_KEY)).toBe(String(wide)); // 접어도 폭은 잊지 않는다

    // 펼치기: 마지막 탭(TOC)과 폭이 그대로 돌아온다.
    await collapse.click();
    await expectExpanded(win, true);
    await expectTab(win, 'toc');
    await expect(win.locator('.pdf-outline .toc-item')).toHaveCount(4);
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(1);
    await expect(split).toBeVisible();
    await expect.poll(() => navWidth(win)).toBeCloseTo(wide, 0);
    await expect.poll(async () => (await rect(win, '.pdf-panes')).width).toBeCloseTo(openPanes.width, 0);
    await expect.poll(box.savedOpen).toBe(true);

    // 툴바 단축 버튼(#btn-workspace)은 같은 상태를 움직인다.
    await win.click('#btn-workspace');
    await expectExpanded(win, false);
    await win.click('#btn-workspace');
    await expectExpanded(win, true);
    await expectTab(win, 'toc');
    await expect.poll(() => navWidth(win)).toBeCloseTo(wide, 0);
    // 한쪽으로 접고 다른 쪽으로 펼쳐도 어긋나지 않는다.
    await win.click('#btn-workspace');
    await expectExpanded(win, false);
    await collapse.click();
    await expectExpanded(win, true);

    // 키보드: 버튼에 초점을 두고 Enter·Space로 접고 펼친다.
    await collapse.focus();
    await win.keyboard.press('Enter');
    await expectExpanded(win, false);
    await collapse.focus();
    await win.keyboard.press('Space');
    await expectExpanded(win, true);
    await expectTab(win, 'toc');

    // 접은 채 끝내면 다음 실행도 접힌 채 시작하고, 펼치면 저장된 폭이 돌아온다.
    await collapse.click();
    await expectExpanded(win, false);
    await expect.poll(box.savedOpen).toBe(false);
    await box.stop();
    win = await box.start();
    await win.waitForTimeout(500); // 저장된 설정이 적용될 시간 — 그 뒤에도 접혀 있어야 한다
    await expectExpanded(win, false);
    await expect(win.locator('.workspace-split')).toBeHidden();
    expect(await collapseIsOnTop(win)).toBe(true);
    await win.click('#nav-collapse');
    await expectExpanded(win, true);
    await expect.poll(() => navWidth(win)).toBeCloseTo(wide, 0);
    await expect(win.locator('#pdf-workspace [role=tab][aria-selected=true]')).toHaveCount(1);
    await expect.poll(box.savedOpen).toBe(true);
  } finally {
    await box.dispose();
  }
});

test('TOC 탭은 왼쪽 문서를 따라 갱신된다: 교체하면 새 목차, 목차가 없거나 문서를 닫으면 빈 상태', async () => {
  test.setTimeout(60000);
  const box = sandbox({
    'a-outline.pdf': makePdf(3, { height: 900, outline: true }),
    'b-plain.pdf': makePdf(2, { height: 900 }),
  });
  try {
    const win = await box.start();
    await win.waitForSelector(`${R} canvas`, { timeout: 20000 });
    await expectExpanded(win, true);
    const items = win.locator('.pdf-outline .toc-item');
    const empty = win.locator('.pdf-outline .toc-empty');

    // 폴더 탭에 머문 채 문서가 열렸어도, TOC 탭을 누르면 지금 문서의 목차가 보인다.
    await win.click('#nav-tab-toc');
    await expect(items).toHaveCount(3);
    await expect(empty).toHaveCount(0);
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(1);

    await expect(currentTitle(win)).toHaveText(/^Section \d$/);

    // 좌우 교체 → 왼쪽은 목차 없는 문서. 앞 문서의 항목이 남으면 안 되고, 대신 쪽 목록(2쪽)이 나온다.
    await win.click('#btn-switch');
    await expect(empty).toBeVisible();
    await expect(empty).toHaveText('(목차 없음)');
    await expect(items).toHaveCount(2);
    await expect(win.locator('.pdf-outline')).not.toContainText('Section');
    await expect(currentTitle(win)).toHaveText(/^\d쪽$/); // 현재 위치 표시도 새 문서의 것이다
    await expect(current(win)).toHaveCount(1);
    await expectTab(win, 'toc'); // 문서가 바뀌어도 탭은 그대로

    // 폴더 탭에 있는 동안 문서가 바뀌어도, 돌아왔을 때 낡은 목차가 아니다.
    await win.click('#nav-tab-folder');
    await expectTab(win, 'folder');
    await win.click('#btn-switch'); // 다시 목차 있는 문서가 왼쪽
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(0); // 폴더 탭이므로 목차 표시 중이 아니다
    await win.click('#nav-tab-toc');
    await expect(items).toHaveCount(3);
    await expect(empty).toHaveCount(0);
    await expect(win.locator('.pdf-outline')).toHaveCount(1);
    await expect(currentTitle(win)).toHaveText(/^Section \d$/);
    await expect(current(win)).toHaveCount(1);

    // 접혀 있는 동안 바뀐 문서도 마찬가지다.
    await win.click('#nav-collapse');
    await expectExpanded(win, false);
    await win.click('#btn-switch'); // 왼쪽 = 목차 없는 문서
    await win.click('#nav-collapse');
    await expectExpanded(win, true);
    await expectTab(win, 'toc');
    await expect(empty).toBeVisible();
    await expect(items).toHaveCount(2);
    await expect(win.locator('.pdf-outline')).not.toContainText('Section');
    await win.click('#btn-switch'); // 왼쪽 = 목차 있는 문서
    await expect(items).toHaveCount(3);
    await expect(empty).toHaveCount(0);

    // 왼쪽 문서를 닫으면 항목이 사라지고 빈 상태 안내가 보인다 — 탐색기와 탭은 남는다.
    await win.click(`${L} .pdf-close`);
    await expect(win.locator(L)).not.toHaveClass(/loaded/);
    await expect(items).toHaveCount(0);
    await expect(current(win)).toHaveCount(0);
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(0); // 보여 줄 문서가 없다
    await expectTab(win, 'toc');
    const tocPanel = await panelOf(win, '#nav-tab-toc');
    await expect(tocPanel).not.toHaveText(/^\s*$/); // 빈 칸이 아니라 안내 문구가 있다
    await expect(tocPanel).not.toContainText('Section');
  } finally {
    await box.dispose();
  }
});

test('좁은 창: 탐색기는 overlay로 뜨고 접기 버튼은 계속 눌리며, 도킹 설정은 바뀌지 않는다', async () => {
  test.setTimeout(60000);
  const box = sandbox({ 'paper.pdf': makePdf(3, { height: 900, outline: true }) });
  try {
    const win = await box.start();
    await expectExpanded(win, true);
    await win.click('#nav-tab-toc');
    await expect(win.locator('.pdf-outline .toc-item')).toHaveCount(3);
    expect(box.savedOpen()).not.toBe(false);

    // 840px 이하로 줄이면 탐색기가 스스로 물러난다. 버튼은 남고, 작고, 눌리는 자리에 있다.
    await box.resize(win, 780, 700);
    await expectExpanded(win, false);
    expect(await collapseIsOnTop(win)).toBe(true);
    expect((await rect(win, '#nav-collapse')).width).toBeLessThanOrEqual(40);
    await win.waitForTimeout(300);
    expect(overlaps(await rect(win, '#nav-collapse'), await rect(win, `${L} .pdfViewer .page`))).toBe(false);
    const closedPanes = await rect(win, '.pdf-panes');

    // 펼치면 PDF 위에 뜬다(overlay) — PDF 영역의 폭은 줄지 않고, 마지막 탭(TOC)이 돌아온다.
    await win.click('#nav-collapse');
    await expectExpanded(win, true);
    await expectTab(win, 'toc');
    await expect(win.locator('.pdf-outline .toc-item')).toHaveCount(3);
    expect(await win.locator('#pdf-workspace').evaluate((el) => getComputedStyle(el).position)).toBe('absolute');
    await expect(win.locator('.workspace-split')).toBeHidden(); // overlay에서는 폭 손잡이가 없다
    expect((await rect(win, '.pdf-panes')).width).toBeCloseTo(closedPanes.width, 0);
    expect(await collapseIsOnTop(win)).toBe(true); // overlay에 덮이지 않는다

    // overlay에서도 목차 이동과 탭 전환이 된다.
    await win.locator('.pdf-outline .toc-item', { hasText: 'Section 3' }).click();
    await expect(win.locator('#pdf-page')).toHaveValue('3', { timeout: 5000 });
    await win.click('#nav-collapse');
    await expectExpanded(win, false); // 버튼 한 번에 닫힌다(바깥 클릭 닫기와 겹쳐 다시 열리지 않는다)

    // 바깥을 누르면 닫히는 기존 동작도 그대로다.
    await win.click('#nav-collapse');
    await expectExpanded(win, true);
    const panes = await rect(win, '.pdf-panes');
    await win.mouse.click(panes.right - 40, panes.top + panes.height / 2);
    await expectExpanded(win, false);

    // 좁은 창에서 여닫은 것은 도킹 설정을 바꾸지 않는다 → 넓히면 다시 도킹되어 펼쳐진다.
    expect(box.savedOpen()).not.toBe(false);
    await box.resize(win, 1280, 800);
    await expectExpanded(win, true);
    await expectTab(win, 'toc');
    expect(await win.locator('#pdf-workspace').evaluate((el) => getComputedStyle(el).position)).not.toBe('absolute');
    await expect(win.locator('.workspace-split')).toBeVisible();
    await expect.poll(() => navWidth(win)).toBeCloseTo(DEFAULT_WIDTH, 0);
  } finally {
    await box.dispose();
  }
});

test('TOC 현재 위치: aria-current=location이 쪽 이동을 따라가고, TOC를 다시 열면 그 행이 보인다', async () => {
  test.setTimeout(90000);
  const pages = 80; // 목차가 패널보다 길어 스크롤되어야 "행을 보이게 들이기"를 볼 수 있다
  const box = sandbox({ 'paper.pdf': makePdf(pages, { height: 400, outline: true }) });
  try {
    const win = await box.start();
    await expect(current(win)).toHaveCount(0); // 폴더 탭에서는 아직 목차를 그리지 않았다

    await win.click('#nav-tab-toc');
    await expect(win.locator('.pdf-outline .toc-item')).toHaveCount(pages);
    await expectCurrent(win, 'Section 1');
    expect(await win.evaluate(() => {
      const s = document.querySelector('.pdf-outline');
      return s.scrollHeight > s.clientHeight;
    })).toBe(true);

    // 쪽 입력으로 이동 → 표시가 따라간다. 항목은 다시 그려지지 않는다.
    await gotoPage(win, 3);
    await expectCurrent(win, 'Section 3');
    await expect(win.locator('.pdf-outline .toc-item')).toHaveCount(pages);

    // 목차 항목을 눌러 이동해도 같은 표시가 그 행으로 옮겨 간다.
    await win.locator('.pdf-outline .toc-item', { hasText: /^Section 7$/ }).click();
    await expect(win.locator('#pdf-page')).toHaveValue('7', { timeout: 5000 });
    await expectCurrent(win, 'Section 7');

    // 멀리 이동하면 표시된 행이 목차 스크롤 안으로 들어온다(마우스는 목차 밖에 둔다).
    await win.locator('#pdf-page').hover();
    await gotoPage(win, 70);
    await expectCurrent(win, 'Section 70');
    await expect.poll(() => currentInView(win)).toBe(true);

    // 폴더 탭에 있는 동안 쪽이 바뀌어도, TOC로 돌아오면 지금 쪽이 표시되고 보이는 자리에 있다.
    await win.click('#nav-tab-folder');
    await expectTab(win, 'folder');
    await gotoPage(win, 2);
    await win.click('#nav-tab-toc');
    await expectTab(win, 'toc');
    await expectCurrent(win, 'Section 2');
    await win.locator('#pdf-page').hover();
    await expect.poll(() => currentInView(win)).toBe(true);

    // 탐색기를 접어 둔 동안 바뀐 쪽도 마찬가지다.
    await win.click('#nav-collapse');
    await expectExpanded(win, false);
    await gotoPage(win, 75);
    await win.click('#nav-collapse');
    await expectExpanded(win, true);
    await expectTab(win, 'toc');
    await expectCurrent(win, 'Section 75');
    await win.locator('#pdf-page').hover();
    await expect.poll(() => currentInView(win)).toBe(true);
    await expect(win.locator('#pdf-page')).toHaveValue('75'); // 표시가 PDF의 자리를 움직이지 않는다
  } finally {
    await box.dispose();
  }
});

test('TOC 현재 위치: 접힌 하위 항목은 보이는 상위 행에 표시하고, 접어 둔 것을 펼치지 않는다', async () => {
  test.setTimeout(60000);
  const box = sandbox({ 'nested.pdf': nestedPdf() });
  try {
    const win = await box.start();
    await win.click('#nav-tab-toc');
    const items = win.locator('.pdf-outline .toc-item');
    await expect(items).toHaveCount(4);
    const chapter1 = items.filter({ hasText: 'Chapter 1' });
    const toggle = chapter1.locator('.toc-toggle');
    const kids = win.locator('.pdf-outline .toc-kids');
    const section12 = items.filter({ hasText: 'Section 1.2' });
    await expect(kids).toHaveCount(1);
    await expect(kids).not.toHaveClass(/collapsed/);
    await expectCurrent(win, 'Chapter 1');

    await gotoPage(win, 3);
    await expectCurrent(win, 'Section 1.2');

    // 현재 항목이 든 묶음을 접으면 표시가 상위 행으로 옮겨 간다. 접기는 쪽을 옮기지 않는다.
    await toggle.click();
    await expect(kids).toHaveClass(/collapsed/);
    await expect(section12).toBeHidden();
    await expectCurrent(win, 'Chapter 1');
    await expect(win.locator('#pdf-page')).toHaveValue('3');

    // 접힌 묶음 안에서 쪽이 바뀌어도 상위 행에 머물고, 저절로 펼쳐지지 않는다.
    await gotoPage(win, 2);
    await expectCurrent(win, 'Chapter 1');
    await expect(kids).toHaveClass(/collapsed/);
    await gotoPage(win, 4);
    await expectCurrent(win, 'Chapter 2');
    await gotoPage(win, 3);
    await expectCurrent(win, 'Chapter 1');

    // 탭을 오가도 접어 둔 상태와 표시가 남는다(목차를 다시 그리지 않는다).
    await win.click('#nav-tab-folder');
    await expectTab(win, 'folder');
    await win.click('#nav-tab-toc');
    await expect(kids).toHaveClass(/collapsed/);
    await expectCurrent(win, 'Chapter 1');

    // 펼치면 표시가 실제 항목으로 돌아간다.
    await toggle.click();
    await expect(kids).not.toHaveClass(/collapsed/);
    await expect(section12).toBeVisible();
    await expectCurrent(win, 'Section 1.2');

    // 하위 항목을 눌러 이동한다.
    await items.filter({ hasText: 'Section 1.1' }).click();
    await expect(win.locator('#pdf-page')).toHaveValue('2', { timeout: 5000 });
    await expectCurrent(win, 'Section 1.1');
  } finally {
    await box.dispose();
  }
});

test('TOC 쪽 목록: 책갈피가 없는 문서는 쪽 단위로 이동하고, 큰 문서는 구간으로 묶는다', async () => {
  test.setTimeout(120000);
  const small = sandbox({ 'plain.pdf': makePdf(3, { height: 900 }) });
  try {
    const win = await small.start();
    await win.click('#nav-tab-toc');
    const items = win.locator('.pdf-outline .toc-item');
    await expect(win.locator('.pdf-outline .toc-empty')).toHaveText('(목차 없음)');
    await expect(items.locator('.toc-title')).toHaveText(['1쪽', '2쪽', '3쪽']);
    await expect(win.locator('.pdf-outline .toc-item.disabled')).toHaveCount(0);
    await expect(win.locator('#pdfview.outline-open')).toHaveCount(1);
    await expectCurrent(win, '1쪽');

    await items.filter({ hasText: '3쪽' }).click();
    await expect(win.locator('#pdf-page')).toHaveValue('3', { timeout: 5000 });
    await expectCurrent(win, '3쪽');
    await gotoPage(win, 2);
    await expectCurrent(win, '2쪽');

    // TOC를 다시 열어도 쪽 목록과 표시가 그대로다.
    await win.click('#nav-tab-folder');
    await gotoPage(win, 1);
    await win.click('#nav-tab-toc');
    await expect(items).toHaveCount(3);
    await expectCurrent(win, '1쪽');
  } finally {
    await small.dispose();
  }

  // 401쪽 → 행 수 상한(200) 때문에 3쪽씩 묶인다: 1–3쪽 … 400–401쪽.
  const large = sandbox({ 'slides.pdf': makePdf(401, { height: 200 }) });
  try {
    const win = await large.start();
    await win.click('#nav-tab-toc');
    const titles = win.locator('.pdf-outline .toc-item .toc-title');
    await expect(titles).toHaveCount(134);
    await expect(titles.first()).toHaveText('1–3쪽');
    await expect(titles.last()).toHaveText('400–401쪽');
    await expectCurrent(win, '1–3쪽');

    // 구간 한가운데 쪽도 그 구간에 표시된다.
    await gotoPage(win, 5);
    await expectCurrent(win, '4–6쪽');
    await titles.filter({ hasText: /^100–102쪽$/ }).click();
    await expect(win.locator('#pdf-page')).toHaveValue('100', { timeout: 5000 });
    await expectCurrent(win, '100–102쪽');
  } finally {
    await large.dispose();
  }
});
