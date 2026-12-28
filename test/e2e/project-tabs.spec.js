const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { makePdf } = require('../helpers/makePdf');

// PDF 모드의 프로젝트 탭(#project-tabs)을 실제 Electron에서 확인한다.
// 탭 글자·저장 형식 같은 구현 세부에는 기대지 않는다: 탭의 순서·선택 여부와 화면에 뜬 문서만 본다.
// 프로젝트마다 쪽 수가 달라서 #pdf-total만으로 어느 프로젝트가 떠 있는지 알 수 있다.
const PAGES = { alpha: 5, beta: 8, gamma: 6 };
const NAMES = Object.keys(PAGES);
const SOLO_PAGES = 7;
const EDITOR = '#note-editor textarea';

// 일회용 작업 폴더에 번역이 딸린 프로젝트 셋(alpha·beta·gamma)을 만든다. 실제 사용자 폴더는 건드리지 않는다.
function fixture() {
  const papers = require('../../src/main/paperProjects');
  const catalog = require('../../src/main/workspaceProjects');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-tabs-')));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  for (const [name, pages] of Object.entries(PAGES)) {
    const input = path.join(root, name + '.pdf');
    fs.writeFileSync(input, makePdf(pages));
    const paper = papers.ensure(workspace, input);
    fs.writeFileSync(paper.translation, makePdf(pages, { lines: 3 }));
    catalog.ensureProject(workspace, '', paper);
  }
  // 작업 폴더 밖의 낱개 PDF: 명시적 인자로 여는 실행에 쓴다.
  const solo = path.join(root, 'solo.pdf');
  fs.writeFileSync(solo, makePdf(SOLO_PAGES, { lines: 2 }));
  return { root, workspace, solo, project: name => path.join(workspace, name + '.wcproj') };
}

// 같은 프로필로 앱을 여러 번 켜고 끄며 쓰는 조작 모음. 한 번에 앱 하나만 띄운다.
function session({ root, workspace }) {
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const s = { app: null, win: null };

  s.start = async (...files) => {
    s.app = await electron.launch({ executablePath,
      args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]),
        '--user-data-dir=' + path.join(root, 'profile'), ...files],
      env: { ...process.env, WCOMPARE_STORAGE_DIR: path.join(root, 'local'), WCOMPARE_WORKSPACE_DIR: workspace,
        WCOMPARE_CONTROL_SOCKET: path.join(root, 'ipc.sock') } });
    s.win = await s.app.firstWindow();
    // #pdfview는 정적 HTML에 있어 앱 스크립트보다 먼저 보인다. 탭 줄은 스크립트가 만들어 넣으므로 그것을 기다린다.
    await s.win.waitForSelector('#project-tabs', { state: 'attached' });
  };
  s.quit = async () => {
    await s.app?.close().catch(() => {});
    s.app = null;
  };
  const windows = () => s.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  s.windowCount = windows;
  // 종료가 아니라 창만 닫는다(macOS에서는 앱이 남는다). 그 뒤 앱을 내리고 평소처럼 다시 켠다.
  s.closeWindowThenQuit = async () => {
    await s.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(w => w.close())).catch(() => {});
    await expect.poll(() => windows().catch(() => 0), { timeout: 10000 }).toBe(0);
    await s.quit();
  };

  s.row = name => s.win.locator('.workspace-row[data-kind=project]').filter({ hasText: name + '.wcproj' });
  s.tab = name => s.win.locator(
    `#project-tabs .project-tab[data-path$="/${name}.wcproj"], #project-tabs .project-tab:has-text("${name}")`);
  // 탭마다 어느 프로젝트인지(경로·툴팁·글자 중 어디에 있든)와 선택 여부.
  s.tabs = () => s.win.evaluate(names => [...document.querySelectorAll('#project-tabs .project-tab')].map(tab => {
    const hay = [tab.dataset.path, tab.title, tab.textContent].filter(Boolean).join('\n');
    return { name: names.find(name => hay.includes(name)) || hay.trim(),
      selected: tab.getAttribute('aria-selected') === 'true', role: tab.getAttribute('role') };
  }), NAMES);
  // 탭 순서와 선택된 탭 하나(active가 null이면 탭이 없어야 한다), 그리고 그 프로젝트의 문서가 떠 있는지.
  s.expectTabs = async (order, active) => {
    await expect.poll(async () => (await s.tabs()).map(tab => tab.name), { timeout: 15000 }).toEqual(order);
    await expect.poll(async () => (await s.tabs()).filter(tab => tab.selected).map(tab => tab.name), { timeout: 15000 })
      .toEqual(active ? [active] : []);
    expect((await s.tabs()).every(tab => tab.role === 'tab')).toBe(true);
    if (active) await s.expectShown(active);
  };
  s.expectShown = async name => {
    await expect(s.win.locator('#pdf-total')).toHaveText(String(PAGES[name]), { timeout: 15000 });
    await expect(s.win.locator('.pdf-pane[data-side=left]')).toHaveClass(/loaded/);
  };
  s.expectEmpty = async () => {
    await expect(s.win.locator('#project-tabs .project-tab')).toHaveCount(0);
    await expect(s.win.locator('.pdf-pane.loaded')).toHaveCount(0);
  };
  // 원문과 번역을 함께 여는 프로젝트는 #pdf-total이 찬 뒤에도 몇 초 더 걸린다.
  // 탭이 선택됨으로 바뀌어야 다 열린 것이므로, 그때까지 다음 조작을 미룬다.
  s.expectSelected = name => expect(s.tab(name)).toHaveAttribute('aria-selected', 'true', { timeout: 30000 });
  s.openFromTree = async name => {
    await s.row(name).click();
    await s.expectShown(name);
    await s.expectSelected(name);
  };
  s.switchTo = async name => {
    await s.tab(name).click();
    await s.expectSelected(name);
    await s.expectShown(name);
  };
  s.closeTab = name => s.tab(name).locator('.project-tab-close').click();

  const on = id => s.win.evaluate(id => document.getElementById(id).classList.contains('on'), id);
  // 대조는 다시 누르면 원문으로 돌아가므로 꺼져 있을 때만 누른다. 원문은 항상 누른다(사용자가 고른 것으로 남게).
  s.choose = async id => {
    if (id === 'btn-layout-original' || !await on(id)) await s.win.click('#' + id);
    await expect(s.win.locator('#' + id)).toHaveClass(/\bon\b/);
  };
  // 쪽 입력 칸으로 옮긴다: ‹ › 버튼은 연속 스크롤에서는 숨겨져 있어 두 보기 방식에 다 쓸 수 없다.
  s.goTo = async page => {
    const input = s.win.locator('#pdf-page');
    await input.fill(String(page));
    await input.press('Enter');
    // 칸에는 방금 친 숫자가 남아 있으므로, 실제로 그 쪽이 화면에 왔는지도 본다.
    await expect(s.win.locator(`.pdf-pane .pdfViewer .page[data-page-number="${page}"]:visible`).first())
      .toBeInViewport({ timeout: 10000 });
    await input.blur();
    await expect(input).toHaveValue(String(page));
  };
  s.pageNotes = async () => {
    await expect(s.win.locator('#btn-paper-notes')).toBeEnabled();
    if (await s.win.locator('#paper-notes').isHidden()) await s.win.click('#btn-paper-notes');
    await expect(s.win.locator('#paper-notes')).toBeVisible();
    await s.win.click('#note-tab-page');
    await expect(s.win.locator(EDITOR)).toBeEnabled();
  };
  s.writePageNote = async (page, text) => {
    await s.pageNotes();
    await expect(s.win.locator('.paper-notes-pagehead')).toContainText(page + '쪽 메모');
    await s.win.fill(EDITOR, text);
    await expect(s.win.locator('.paper-notes-status')).toHaveText('저장됨');
  };
  s.leftPageWidth = () => s.win.evaluate(() => {
    const page = document.querySelector('.pdf-pane[data-side=left] .pdfViewer .page');
    return page ? Math.round(page.getBoundingClientRect().width) : 0;
  });
  // 그 프로젝트에서 읽던 쪽·보기·스크롤 방식과 그 쪽의 메모(다른 프로젝트의 메모는 섞이지 않는다).
  s.expectState = async ({ page, layout, scroll, note, width }) => {
    await expect(s.win.locator('#pdf-page')).toHaveValue(String(page));
    await expect(s.win.locator('#btn-layout-' + layout)).toHaveClass(/\bon\b/);
    await expect(s.win.locator('#pdfview')).toHaveClass(new RegExp('layout-' + layout));
    await expect(s.win.locator('#btn-scroll-' + scroll)).toHaveAttribute('aria-pressed', 'true');
    if (width) await expect.poll(async () => Math.abs(await s.leftPageWidth() - width), { timeout: 10000 }).toBeLessThanOrEqual(2);
    await s.pageNotes();
    await expect(s.win.locator('.paper-notes-toc-item')).toHaveText([String(page)]);
    await expect(s.win.locator('.paper-notes-pagehead')).toContainText(page + '쪽 메모');
    await expect(s.win.locator(EDITOR)).toHaveValue(note);
  };
  s.cleanup = async () => {
    await s.quit();
    fs.rmSync(root, { recursive: true, force: true });
  };
  return s;
}

test('folder navigator opens projects in tabs; each tab keeps its own view and notes, and the session survives quit and window close', async () => {
  test.setTimeout(180000);
  const fx = fixture();
  const s = session(fx);
  const alpha = { page: 3, layout: 'original', scroll: 'page', note: 'alpha 3쪽 메모' };
  const beta = { page: 4, layout: 'compare', scroll: 'continuous', note: 'beta 4쪽 메모' };
  try {
    await s.start();
    // 탭 줄은 #pdfview 바로 앞에 있고, 아직 연 프로젝트가 없으면 탭도 없다.
    expect(await s.win.evaluate(() => document.getElementById('project-tabs')?.nextElementSibling?.id)).toBe('pdfview');
    await s.expectEmpty();

    // alpha: 원문 · 한 쪽 보기 · 3쪽 · 확대 두 번 · 3쪽 메모.
    await s.openFromTree('alpha');
    await s.expectTabs(['alpha'], 'alpha');
    await expect(s.win.locator('#project-tabs')).toBeVisible();
    await s.choose('btn-layout-original');
    await s.choose('btn-scroll-page');
    await s.goTo(alpha.page);
    const fitted = await s.leftPageWidth();
    for (let i = 0; i < 2; i++) await s.win.click('#btn-zoom-in');
    await expect.poll(s.leftPageWidth).toBeGreaterThan(fitted + 2);
    await s.win.waitForTimeout(300);
    alpha.width = await s.leftPageWidth();
    await s.writePageNote(alpha.page, alpha.note);

    // beta는 alpha를 대신하지 않고 새 탭으로 열린다: 대조 · 연속 · 4쪽 · 4쪽 메모.
    await s.openFromTree('beta');
    await s.expectTabs(['alpha', 'beta'], 'beta');
    await s.choose('btn-layout-compare');
    await s.choose('btn-scroll-continuous');
    await s.goTo(beta.page);
    await s.writePageNote(beta.page, beta.note);

    // 탭으로 오가도 프로젝트마다 읽던 자리·보기·배율·메모가 그대로다.
    await s.switchTo('alpha');
    await s.expectTabs(['alpha', 'beta'], 'alpha');
    await s.expectState(alpha);
    await s.switchTo('beta');
    await s.expectTabs(['alpha', 'beta'], 'beta');
    await s.expectState(beta);

    // 이미 열린 프로젝트를 탐색기에서 다시 고르면 탭이 늘지 않고 그 탭으로 간다.
    await s.openFromTree('alpha');
    await s.expectTabs(['alpha', 'beta'], 'alpha');
    await s.expectState(alpha);
    await s.openFromTree('alpha');
    await s.expectTabs(['alpha', 'beta'], 'alpha');

    // 세 번째 프로젝트는 끝에 붙는다. 탭이 늘어도 창은 하나뿐이다(탭마다 숨은 창을 만들지 않는다).
    await s.openFromTree('gamma');
    await s.expectTabs(['alpha', 'beta', 'gamma'], 'gamma');
    expect(await s.windowCount()).toBe(1);
    // 머리줄의 조작은 탭이 있어도 그대로 쓸 수 있다.
    await s.goTo(2);

    // 종료 → 인자 없이 다시 켜면 탭 전부와 순서, 보던 탭이 돌아온다.
    await s.switchTo('beta');
    await s.expectState(beta);
    await s.quit();
    await s.start();
    await s.expectTabs(['alpha', 'beta', 'gamma'], 'beta');
    expect(await s.windowCount()).toBe(1);
    await s.expectState(beta);
    // 아직 열어 보지 않은 탭도 누르면 그 프로젝트가 읽던 그대로 열린다.
    await s.switchTo('alpha');
    await s.expectTabs(['alpha', 'beta', 'gamma'], 'alpha');
    await s.expectState(alpha);
    await s.switchTo('gamma');
    await expect(s.win.locator('#pdf-page')).toHaveValue('2');

    // 창만 닫고(종료가 아님) 평소처럼 다시 켜도 마지막 탭 상태가 돌아온다.
    await s.switchTo('alpha');
    await s.closeWindowThenQuit();
    await s.start();
    await s.expectTabs(['alpha', 'beta', 'gamma'], 'alpha');
    await s.expectState(alpha);
    await s.switchTo('beta');
    await s.expectState(beta);
  } finally {
    await s.cleanup();
  }
});

test('closing tabs moves to a neighbour, and closing the last one leaves an empty PDF view', async () => {
  test.setTimeout(120000);
  const fx = fixture();
  const s = session(fx);
  try {
    await s.start();
    for (const name of NAMES) await s.openFromTree(name);
    await s.expectTabs(['alpha', 'beta', 'gamma'], 'gamma');

    // 보고 있지 않은 탭을 닫으면 보던 프로젝트는 그대로다.
    await s.closeTab('beta');
    await s.expectTabs(['alpha', 'gamma'], 'gamma');

    // 보던 탭을 닫으면 남은 이웃 탭이 열린다.
    await s.closeTab('gamma');
    await s.expectTabs(['alpha'], 'alpha');

    // 마지막 탭을 닫으면 탭도 문서도 없다. 탭을 닫는 것은 프로젝트를 지우는 것이 아니다.
    await s.closeTab('alpha');
    await s.expectEmpty();
    for (const name of NAMES) expect(fs.existsSync(fx.project(name))).toBe(true);
    await expect(s.win.locator('.workspace-row[data-kind=project]')).toHaveCount(NAMES.length);

    // 빈 상태에서도 탐색기로 다시 열 수 있고, 닫았던 프로젝트가 새 탭으로 돌아온다.
    await s.openFromTree('beta');
    await s.expectTabs(['beta'], 'beta');
    await s.openFromTree('alpha');
    await s.expectTabs(['beta', 'alpha'], 'alpha');

    // 닫은 탭은 다시 켜도 돌아오지 않는다.
    await s.quit();
    await s.start();
    await s.expectTabs(['beta', 'alpha'], 'alpha');

    // 전부 닫고 끄면 다음 실행은 빈 상태로 시작한다.
    await s.closeTab('alpha');
    await s.expectTabs(['beta'], 'beta');
    await s.closeTab('beta');
    await s.expectEmpty();
    await s.quit();
    await s.start();
    await s.win.waitForSelector('.workspace-row');
    await s.expectEmpty();
  } finally {
    await s.cleanup();
  }
});

test('a missing project does not block restore, and explicit arguments are not overlaid by the previous session', async () => {
  test.setTimeout(120000);
  const fx = fixture();
  const s = session(fx);
  try {
    await s.start();
    for (const name of NAMES) await s.openFromTree(name);
    await s.expectTabs(['alpha', 'beta', 'gamma'], 'gamma');
    await s.quit();

    // 앱이 꺼진 사이 보던 프로젝트가 사라졌다: 남은 프로젝트 가운데 하나가 열리고, 없는 프로젝트는 선택되지 않는다.
    fs.rmSync(fx.project('gamma'), { recursive: true, force: true });
    await s.start();
    await expect.poll(async () => (await s.tabs()).filter(tab => tab.selected).map(tab => tab.name), { timeout: 20000 })
      .toHaveLength(1);
    const [fallback] = (await s.tabs()).filter(tab => tab.selected).map(tab => tab.name);
    expect(['alpha', 'beta']).toContain(fallback);
    await s.expectShown(fallback);
    // 남은 탭들은 순서를 지키고 서로 오갈 수 있다.
    expect((await s.tabs()).map(tab => tab.name).filter(name => name !== 'gamma')).toEqual(['alpha', 'beta']);
    const other = fallback === 'alpha' ? 'beta' : 'alpha';
    await s.switchTo(other);
    await s.switchTo(fallback);
    await s.quit();

    // 파일을 인자로 주고 켜면 그 파일만 연다. 지난 탭들을 덧씌우지 않는다.
    await s.start(fx.solo);
    await expect(s.win.locator('#pdf-total')).toHaveText(String(SOLO_PAGES), { timeout: 15000 });
    await s.win.waitForTimeout(500);
    expect((await s.tabs()).map(tab => tab.name).filter(name => NAMES.includes(name))).toEqual([]);
    await expect(s.win.locator('#pdf-total')).toHaveText(String(SOLO_PAGES));
  } finally {
    await s.cleanup();
  }
});
