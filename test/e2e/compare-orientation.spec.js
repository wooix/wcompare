const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { makePdf } = require('../helpers/makePdf');

// 대조 보기의 좌우 ↔ 상하 전환(#btn-compare-orientation)을 실제 Electron에서 화면 좌표로만 확인한다.
// 버튼 글자·aria·저장 형식 같은 구현 세부에는 기대지 않는다: 두 pane이 놓인 자리와 보이는 쪽의 사각형만 본다.
// 가로로 넓은 슬라이드(960x540)라서 상하로 쌓으면 너비가 아니라 높이가 배율을 정한다.
test('compare orientation toggles side-by-side and stacked per project', async () => {
  test.setTimeout(120000);
  const papers = require('../../src/main/paperProjects');
  const catalog = require('../../src/main/workspaceProjects');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-orient-')));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  const PAGES = 5;
  const slide = { width: 960, height: 540 };
  // 쪽 크기·쪽 수는 같고 본문 줄 수만 다르다: 바이트가 같으면 같은 논문으로 합쳐져 beta가 생기지 않는다.
  // 줄 수는 화면에서 어느 프로젝트의 문서가 떠 있는지 알아보는 표시로도 쓴다(openProject).
  const LINES = { alpha: { source: 1, translation: 3 }, beta: { source: 2, translation: 4 } };
  for (const [name, lines] of Object.entries(LINES)) {
    const input = path.join(root, name + '.pdf');
    fs.writeFileSync(input, makePdf(PAGES, { ...slide, lines: lines.source }));
    const paper = papers.ensure(workspace, input);
    fs.writeFileSync(paper.translation, makePdf(PAGES, { ...slide, lines: lines.translation }));
    catalog.ensureProject(workspace, '', paper);
  }
  expect(fs.readdirSync(workspace).filter(f => f.endsWith('.wcproj')).sort()).toEqual(['alpha.wcproj', 'beta.wcproj']);
  // 예전 형식(낱개 파일)으로 시작하고, 열면 같은 이름의 프로젝트 폴더(안에 project.wcproj와 자기 stash)로 바뀐다.
  const shape = name => {
    const outer = path.join(workspace, name + '.wcproj');
    const stat = fs.lstatSync(outer);
    if (stat.isFile()) return 'file';
    const inner = p => fs.lstatSync(path.join(outer, p));
    return stat.isDirectory() && inner('project.wcproj').isFile() && inner('stash').isDirectory() ? 'folder' : 'other';
  };
  const sharedStash = () => fs.readdirSync(path.join(workspace, 'stash')).filter(name => /^[a-f0-9]{64}$/.test(name)).sort();
  const legacyStash = sharedStash();
  expect(legacyStash).toHaveLength(2);
  expect([shape('alpha'), shape('beta')]).toEqual(['file', 'file']);

  const TOL = 2; // px
  const toggle = '#btn-compare-orientation';
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  let app, win;
  const setContentSize = (w, h) => app.evaluate(
    ({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0].setContentSize(s[0], s[1]), [w, h]);
  const start = async profile => {
    app = await electron.launch({ executablePath,
      args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), '--user-data-dir=' + path.join(root, profile)],
      env: { ...process.env, WCOMPARE_STORAGE_DIR: path.join(root, 'local'), WCOMPARE_WORKSPACE_DIR: workspace,
        WCOMPARE_CONTROL_SOCKET: path.join(root, 'ipc.sock') } });
    win = await app.firstWindow();
    await win.waitForSelector('.workspace-row');
    await setContentSize(1100, 800);
    await expect.poll(() => win.evaluate(() => innerWidth)).toBe(1100);
  };
  const row = name => win.locator('.workspace-row[data-kind=project]').filter({ hasText: name + '.wcproj' });
  // 글자가 그려진 pane마다 그 문서의 본문 줄 수(가장 큰 "Line N"). 숨은 pane은 글자가 없어 빠진다.
  const shownLines = () => win.evaluate(() => [...document.querySelectorAll('.pdf-pane.loaded')]
    .map(pane => Math.max(0, ...[...pane.textContent.matchAll(/Line (\d+) of page/g)].map(m => Number(m[1]))))
    .filter(Boolean));
  // 두 프로젝트의 쪽 수가 같아서 쪽 수·loaded만으로는 앞 프로젝트의 화면과 구별되지 않는다.
  // 그려진 문서가 모두 이 프로젝트의 것(원문 또는 번역)이 될 때까지 기다린다.
  const openProject = async name => {
    const own = Object.values(LINES[name]);
    await row(name).click();
    await expect.poll(async () => {
      const lines = await shownLines();
      return lines.length > 0 && lines.every(n => own.includes(n));
    }, { timeout: 15000 }).toBe(true);
    await expect(win.locator('#pdf-total')).toHaveText(String(PAGES));
    await expect(win.locator('.pdf-pane.loaded')).toHaveCount(2);
  };
  const on = id => win.evaluate(id => document.getElementById(id).classList.contains('on'), id);
  // 대조·논문해석은 다시 누르면 원문으로 돌아가므로 꺼져 있을 때만 누른다. 원문은 항상 누른다.
  const choose = async id => {
    if (id === 'btn-layout-original' || !await on(id)) await win.click('#' + id);
    await expect(win.locator('#' + id)).toHaveClass(/\bon\b/);
  };
  const goTo = async page => {
    for (let now = Number(await win.locator('#pdf-page').inputValue()); now < page; now++) {
      await win.click('#btn-page-next');
      await expect(win.locator('#pdf-page')).toHaveValue(String(now + 1));
    }
  };

  // 화면에 보이는 pane과 그 안에 보이는 쪽의 사각형.
  const snap = () => win.evaluate(() => {
    const box = el => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
    const shown = r => r.r - r.l > 1 && r.b - r.t > 1;
    const panes = [...document.querySelectorAll('.pdf-pane')]
      .map(pane => ({ ...box(pane),
        pages: [...pane.querySelectorAll('.page')].map(p => ({ n: Number(p.dataset.pageNumber), ...box(p) })).filter(shown) }))
      .filter(shown);
    return { w: innerWidth, h: innerHeight, panes };
  });
  const inside = (a, b) => a.l >= b.l - TOL && a.t >= b.t - TOL && a.r <= b.r + TOL && a.b <= b.b + TOL;
  const overlaps = (a, b) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > TOL && Math.min(a.b, b.b) - Math.max(a.t, b.t) > TOL;
  // 두 pane이 놓인 자리: 위아래로 떨어져 있으면 stacked, 좌우로 떨어져 있으면 side.
  const arrangement = async () => {
    const { panes } = await snap();
    if (panes.length !== 2) return 'panes:' + panes.length;
    const [a, b] = panes;
    if (a.b <= b.t + TOL || b.b <= a.t + TOL) return 'stacked';
    if (a.r <= b.l + TOL || b.r <= a.l + TOL) return 'side';
    return 'overlap';
  };
  // 상하 보기에서 지켜야 할 것: pane은 창 안에, 쪽은 통째로 자기 pane 안에 있고, 두 쪽은 겹치지 않는다.
  const problems = async () => {
    const s = await snap();
    const out = [];
    const view = { l: 0, t: 0, r: s.w, b: s.h };
    s.panes.forEach((pane, i) => {
      if (!inside(pane, view)) out.push(`pane ${i} leaves the window`);
      if (pane.pages.length !== 1) out.push(`pane ${i} shows ${pane.pages.length} pages`);
      for (const page of pane.pages) if (!inside(page, pane)) out.push(`page ${page.n} of pane ${i} is clipped by its pane`);
    });
    if (s.panes.length === 2) {
      for (const p of s.panes[0].pages) for (const q of s.panes[1].pages) if (overlaps(p, q)) out.push('pages overlap');
    }
    return out;
  };
  const shownPages = async () => (await snap()).panes.map(pane => pane.pages.map(page => page.n));
  const expectPages = async n => {
    await expect(win.locator('#pdf-page')).toHaveValue(String(n));
    await expect.poll(shownPages).toEqual([[n], [n]]);
  };
  // 배율은 크기 변화 뒤에 비동기로 다시 맞춰진다 — 잠깐 지난 뒤에도 그대로인지 한 번 더 본다.
  const expectStacked = async () => {
    await expect.poll(arrangement).toBe('stacked');
    await expect.poll(problems).toEqual([]);
    await win.waitForTimeout(300);
    expect(await arrangement()).toBe('stacked');
    expect(await problems()).toEqual([]);
  };
  const expectSide = async () => {
    await expect.poll(arrangement).toBe('side');
    await win.waitForTimeout(300);
    expect(await arrangement()).toBe('side');
  };
  // 대조가 아닌 보기: 전환 버튼은 없고, 하나뿐인 PDF pane이 좌우 대조 때의 높이를 그대로 쓴다.
  const expectSinglePane = async height => {
    await expect(win.locator(toggle)).toBeHidden();
    await expect.poll(async () => (await snap()).panes.length).toBe(1);
    await expect.poll(async () => { const [pane] = (await snap()).panes; return pane ? pane.b - pane.t : 0; })
      .toBeGreaterThanOrEqual(height - TOL);
  };

  try {
    await start('one');

    // alpha: 원문 보기에는 버튼이 없고, 대조에서만 나타난다. 기본은 좌우.
    await openProject('alpha');
    expect([shape('alpha'), shape('beta')]).toEqual(['folder', 'file']);
    await choose('btn-layout-original');
    await expect(win.locator(toggle)).toBeHidden();
    await choose('btn-layout-compare');
    await expect(win.locator(toggle)).toBeVisible();
    await choose('btn-scroll-page');
    await goTo(3);
    await expectPages(3);
    await expectSide();
    const sideHeight = await snap().then(s => s.panes[0].b - s.panes[0].t);

    // 한 번 누르면 상하. 읽던 쪽은 그대로다.
    await win.click(toggle);
    await expectStacked();
    await expectPages(3);

    // 높이는 그대로 두고 창을 넓혀도 쪽이 pane 밖으로 커지지 않는다.
    const before = await snap();
    await setContentSize(1600, 800);
    await expect.poll(() => win.evaluate(() => innerWidth)).toBeGreaterThan(before.w + 200);
    expect(await win.evaluate(() => innerHeight)).toBe(before.h);
    await expectStacked();
    await expectPages(3);

    // 직접 확대해도 쪽이 통째로 보이는 크기에서 멈춘다.
    for (let i = 0; i < 4; i++) await win.click('#btn-zoom-in');
    await expectStacked();
    await expectPages(3);

    // 다른 보기는 상하 설정의 영향을 받지 않는다.
    await choose('btn-layout-original');
    await expectSinglePane(sideHeight);
    await choose('btn-layout-interpret');
    await expect(win.locator('.pdf-explanation')).toBeVisible();
    await expectSinglePane(sideHeight);
    await choose('btn-layout-compare');
    await expect(win.locator(toggle)).toBeVisible();
    await expectStacked();
    await expectPages(3);

    // beta는 alpha의 설정을 물려받지 않는다 — 기본인 좌우.
    await openProject('beta');
    await choose('btn-layout-compare');
    await expect(win.locator(toggle)).toBeVisible();
    await expectSide();

    // alpha로 돌아오면 상하와 읽던 쪽이 그대로다.
    await openProject('alpha');
    await expect(win.locator('#btn-layout-compare')).toHaveClass(/\bon\b/);
    await expectStacked();
    await expectPages(3);
    await app.close();

    // 둘 다 프로젝트 폴더가 되었고 이름은 그대로다. 공용 stash의 예전 자료는 지워지지 않았다.
    expect(fs.readdirSync(workspace).filter(f => f.endsWith('.wcproj')).sort()).toEqual(['alpha.wcproj', 'beta.wcproj']);
    expect([shape('alpha'), shape('beta')]).toEqual(['folder', 'folder']);
    expect(sharedStash()).toEqual(legacyStash);

    // 새 프로필로 다시 켜도 프로젝트마다 되살아난다(상하·좌우 설정은 각 프로젝트 폴더의 project.wcproj에 있다).
    await start('two');
    await openProject('alpha');
    await expect(win.locator('#btn-layout-compare')).toHaveClass(/\bon\b/);
    await expect(win.locator(toggle)).toBeVisible();
    await expectStacked();
    await expectPages(3);
    await openProject('beta');
    await expect(win.locator(toggle)).toBeVisible();
    await expectSide();

    // 다시 누르면 좌우로 돌아가고, 그것도 프로젝트에 남는다.
    await openProject('alpha');
    await expectStacked();
    await win.click(toggle);
    await expectSide();
    await expectPages(3);
    await win.click(toggle);
    await expectStacked();
    await expectPages(3);
    await win.click(toggle);
    await expectSide();
    await expectPages(3);
    await openProject('beta');
    await expectSide();
    await openProject('alpha');
    await expect(win.locator(toggle)).toBeVisible();
    await expectSide();
    await expectPages(3);
  } finally {
    await app?.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
