// test/e2e/recent-home.spec.js — 빈 PDF 홈 화면의 최근 프로젝트 목록(.recent-projects).
// 프로필·보관 폴더·작업 폴더를 모두 임시 폴더로 격리하고, 최근 목록은 userData에 미리 심어 둔다.
const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makePdf } = require('../helpers/makePdf');
const { serialize } = require('../../src/main/projectFile');

const LEFT = '.pdf-pane[data-side=left]';
const LIST = '.recent-projects:visible';
const ITEMS = `${LIST} button.recent-project`;
const URL_INPUT = `${LEFT} .pdf-url-input`;
const pagesOf = index => index + 2; // 프로젝트마다 쪽수가 달라 어느 것이 열렸는지 가려낸다

// 최근 목록(최신이 앞)을 심는다. 각 항목은 작업 폴더 밖의 낱개 .wcproj이고 자기 PDF 하나를 왼쪽에 연다.
// missing에 든 순번은 목록에만 있고 파일은 없다(지워졌거나 드라이브가 빠진 프로젝트).
function setup(names, missing = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-recent-home-'));
  const dirs = Object.fromEntries(['profile', 'storage', 'workspace', 'projects'].map(name => [name, path.join(root, name)]));
  for (const directory of Object.values(dirs)) fs.mkdirSync(directory);
  fs.writeFileSync(path.join(dirs.profile, 'settings.json'),
    JSON.stringify({ workspaceDir: dirs.workspace, storageDir: dirs.storage, ui: { theme: 'light' } }));
  const recents = names.map((name, index) => {
    const project = path.join(dirs.projects, name + '.wcproj');
    if (!missing.includes(index)) {
      const paper = path.join(dirs.projects, name + '.pdf');
      fs.writeFileSync(paper, makePdf(pagesOf(index), { height: 900 }));
      fs.writeFileSync(project, serialize({ mode: 'pdf', files: { left: paper, right: null } }, project));
    }
    return { id: 'recent-' + index, path: project, name, openedAt: new Date(Date.UTC(2026, 0, 31 - index)).toISOString() };
  });
  fs.writeFileSync(path.join(dirs.profile, 'recent-projects.json'), JSON.stringify(recents, null, 2) + '\n');
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const start = () => electron.launch({
    executablePath,
    args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), '--user-data-dir=' + dirs.profile],
    env: { ...process.env, WCOMPARE_STORAGE_DIR: dirs.storage, WCOMPARE_WORKSPACE_DIR: dirs.workspace,
      WCOMPARE_CONTROL_SOCKET: path.join(root, 'control.sock') },
  });
  return { root, start };
}

const exactly = name => new RegExp(`(^|[^\\w-])${name}([^\\w-]|$)`);

test('빈 PDF 홈에 최근 프로젝트 5개가 최신순으로 보이고, 누르면 그 프로젝트가 열리며 닫으면 목록이 돌아온다', async () => {
  test.setTimeout(60000);
  const names = ['paper-1', 'paper-2', 'paper-3', 'paper-4', 'paper-5', 'paper-6', 'paper-7'];
  const { root, start } = setup(names, [1]); // 두 번째(paper-2)는 파일이 없다
  let app;
  try {
    app = await start();
    const win = await app.firstWindow();
    const items = win.locator(ITEMS);
    // 없는 프로젝트는 건너뛰고, 남은 것 중 최신 5개만 보인다.
    await expect(items).toHaveText(['paper-1', 'paper-3', 'paper-4', 'paper-5', 'paper-6'].map(exactly), { timeout: 20000 });
    await expect(win.locator(LEFT)).not.toHaveClass(/loaded/);
    // URL 입력은 목록과 함께 그대로 쓸 수 있다.
    const url = 'https://example.org/draft.pdf';
    await expect(win.locator(URL_INPUT)).toBeVisible();
    await win.fill(URL_INPUT, url);

    const target = 2; // paper-3
    await items.filter({ hasText: exactly(names[target]) }).click();
    await expect(win.locator(LEFT)).toHaveClass(/loaded/, { timeout: 20000 });
    await expect(win.locator(LEFT + ' canvas').first()).toBeVisible({ timeout: 20000 });
    await expect(win.locator('#pdf-status')).toContainText('1/' + pagesOf(target), { timeout: 20000 });
    await expect(win.locator(LIST)).toHaveCount(0);

    // 마지막 문서를 닫으면 홈으로 돌아오고, 방금 연 프로젝트가 맨 앞이다. 입력해 둔 주소는 남아 있다.
    await win.click(LEFT + ' .pdf-close');
    await expect(win.locator(LEFT)).not.toHaveClass(/loaded/);
    await expect(win.locator(LIST)).toBeVisible();
    await expect(items).toHaveCount(5);
    await expect(items.first()).toHaveText(exactly(names[target]));
    await expect(win.locator(URL_INPUT)).toBeVisible();
    await expect(win.locator(URL_INPUT)).toHaveValue(url);
  } finally {
    if (app) await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('최근 프로젝트가 5개보다 적으면 있는 것만 보이고, 열 수 있는 것이 없으면 항목 없이 URL 입력만 남는다', async () => {
  test.setTimeout(60000);
  for (const [names, missing, shown] of [
    [['only-1', 'only-2', 'only-3'], [0], ['only-2', 'only-3']],
    [['gone-1', 'gone-2'], [0, 1], []],
  ]) {
    const { root, start } = setup(names, missing);
    let app;
    try {
      app = await start();
      const win = await app.firstWindow();
      await expect(win.locator(URL_INPUT)).toBeVisible({ timeout: 20000 });
      await expect(win.locator(ITEMS)).toHaveText(shown.map(exactly), { timeout: 20000 });
      await expect(win.locator(LEFT)).not.toHaveClass(/loaded/);
    } finally {
      if (app) await app.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
