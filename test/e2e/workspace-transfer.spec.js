const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { makePdf } = require('../helpers/makePdf');
const papers = require('../../src/main/paperProjects');
const catalog = require('../../src/main/workspaceProjects');
const folders = require('../../src/main/projectFolders');

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
const names = dir => (fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => !name.startsWith('.')).sort() : []);
const same = (file, bytes) => fs.existsSync(file) && fs.statSync(file).isFile() && fs.readFileSync(file).equals(bytes);
// 이름과 무관하게, dir 안에서 bytes와 내용이 같은 파일들(except 제외)
const twins = (dir, bytes, except = []) => names(dir).filter(name => !except.includes(name) && same(path.join(dir, name), bytes));

async function launch(home, root) {
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const app = await electron.launch({ executablePath,
    args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), '--user-data-dir=' + path.join(home, 'profile')],
    env: { ...process.env, WCOMPARE_STORAGE_DIR: path.join(home, 'local'), WCOMPARE_WORKSPACE_DIR: root,
      WCOMPARE_CONTROL_SOCKET: path.join(home, 'ipc.sock') } });
  const win = await app.firstWindow();
  // 충돌 확인 창이 떠도 멈추지 않게: 언제나 취소(0)로 답한다. 휴지통은 쓰지 않는다.
  await app.evaluate(({ dialog, shell }) => {
    dialog.showMessageBox = async () => ({ response: 0 });
    shell.trashItem = async () => { throw new Error('trash is not expected here'); };
  });
  const row = rel => win.locator(`.workspace-row[data-rel="${rel}"]`);
  // 파일을 열지 않고 고른다: 트리 맨 위에서 화살표로 내려간다.
  const select = async rel => {
    await win.locator('.workspace-row').first().focus();
    await win.keyboard.press('Home');
    for (let i = 0; i < 60; i++) {
      if (await win.evaluate(() => document.activeElement?.dataset?.rel) === rel) return;
      await win.keyboard.press('ArrowDown');
    }
    throw new Error('row not reachable by keyboard: ' + rel);
  };
  const expand = async rel => {
    await expect(row(rel)).toBeVisible();
    if (await row(rel).getAttribute('aria-expanded') !== 'true') await row(rel).click();
    await expect(row(rel)).toHaveAttribute('aria-expanded', 'true');
  };
  await win.waitForSelector('.workspace-row');
  return { app, win, row, select, expand };
}

test('끌어서 폴더·파일을 다른 폴더와 맨 위로 옮기고, 옮긴 프로젝트를 그대로 저장한다', async () => {
  test.setTimeout(60000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-transfer-drag-')));
  const root = path.join(home, 'workspace');
  const at = (...parts) => path.join(root, ...parts);
  fs.mkdirSync(at('Alpha'), { recursive: true });
  fs.mkdirSync(at('Beta'));
  const input = path.join(home, 'lecture notes.pdf');
  fs.writeFileSync(input, makePdf(4));
  const paper = papers.ensure(root, input);
  catalog.ensureProject(root, 'Alpha', paper);
  const loose = makePdf(6);
  fs.writeFileSync(at('loose.pdf'), loose);
  const source = fs.readFileSync(paper.source);
  const stash = names(at('stash'));
  const { app, win, row, expand } = await launch(home, root);
  try {
    const paths = () => app.evaluate(() => {
      const cache = process.mainModule.require('module')._cache;
      const project = Object.values(cache).find(m => m.filename.endsWith('/main/project.js'))?.exports;
      return project?.list ? project.list().map(item => item.path) : null; // 묶인 빌드에서는 null
    });
    const recents = () => win.evaluate(() => window.wcompare.project.recents());
    await row('Alpha').click();
    await row('Alpha/lecture.wcproj').click();
    await expect(win.locator('#pdf-total')).toHaveText('4');
    const before = await recents();

    // 파일 → 다른 폴더
    await row('loose.pdf').dragTo(row('Beta'));
    await expect.poll(() => same(at('Beta', 'loose.pdf'), loose)).toBe(true);
    expect(fs.existsSync(at('loose.pdf'))).toBe(false);

    // 열린 프로젝트가 든 폴더 → 다른 폴더
    await row('Alpha').dragTo(row('Beta'));
    const moved = at('Beta', 'Alpha', 'lecture.wcproj');
    await expect.poll(() => fs.existsSync(moved)).toBe(true);
    expect(fs.existsSync(at('Alpha'))).toBe(false);
    await expect(row('Alpha')).toHaveCount(0);
    await expect(win.locator('#pdf-total')).toHaveText('4');

    // 옮긴 뒤의 일반 저장은 새 위치에 쓰고, 옛 위치를 되살리지 않는다.
    await win.click('#btn-page-next');
    await expect(win.locator('#pdf-page')).toHaveValue('2');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:project-save'));
    // 열 때 프로젝트 폴더로 바뀌었으므로 보기 상태는 안쪽 project.wcproj에 있다.
    expect(folders.isFolder(moved)).toBe(true);
    await expect.poll(() => JSON.parse(fs.readFileSync(folders.manifest(moved), 'utf8')).view.page.left).toBe(2);
    expect(fs.existsSync(folders.manifest(at('Alpha', 'lecture.wcproj')))).toBe(false);
    expect(fs.existsSync(at('Alpha'))).toBe(false);
    expect((await recents()).map(item => item.name)).toEqual(before.map(item => item.name));
    const listed = await paths();
    if (listed) {
      expect(listed).toContain(moved);
      expect(listed).not.toContain(at('Alpha', 'lecture.wcproj'));
    }

    // 파일 → 맨 위(제목 줄)
    await expand('Beta');
    await row('Beta/loose.pdf').dragTo(win.locator('.workspace-title'));
    await expect.poll(() => same(at('loose.pdf'), loose)).toBe(true);
    expect(fs.existsSync(at('Beta', 'loose.pdf'))).toBe(false);

    // 폴더 → 맨 위(트리의 빈 곳, 빈 곳이 없으면 제목 줄)
    await expand('Beta');
    const blank = await win.evaluate(() => {
      const tree = document.querySelector('.workspace-tree').getBoundingClientRect();
      const last = [...document.querySelectorAll('.workspace-tree > *')].pop().getBoundingClientRect();
      return tree.bottom - last.bottom > 24 ? { x: tree.width / 2, y: tree.height - 6 } : null;
    });
    if (blank) await row('Beta/Alpha').dragTo(win.locator('.workspace-tree'), { targetPosition: blank });
    else await row('Beta/Alpha').dragTo(win.locator('.workspace-title'));
    await expect.poll(() => fs.existsSync(at('Alpha', 'lecture.wcproj'))).toBe(true);
    expect(fs.existsSync(at('Beta', 'Alpha'))).toBe(false);
    await expect(row('Alpha')).toBeVisible();
    expect(names(at('Beta'))).toEqual([]);

    // stash는 옮기기와 무관하다.
    expect(names(at('stash'))).toEqual(stash);
    expect(same(paper.source, source)).toBe(true);
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('키보드로 잘라내기·복사·붙여넣기·복제하고 같은 이름을 덮어쓰지 않는다', async () => {
  test.setTimeout(60000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-transfer-keys-')));
  const root = path.join(home, 'workspace');
  const at = (...parts) => path.join(root, ...parts);
  for (const dir of ['Alpha', 'Beta', 'Gamma']) fs.mkdirSync(at(dir), { recursive: true });
  const [inner, one, two, kept] = [2, 3, 5, 7].map(pages => makePdf(pages));
  fs.writeFileSync(at('Alpha', 'inner.pdf'), inner);
  fs.writeFileSync(at('one.pdf'), one);
  fs.writeFileSync(at('two.pdf'), two);
  fs.writeFileSync(at('Beta', 'one.pdf'), kept); // 같은 이름, 다른 내용
  const { app, win, row, select } = await launch(home, root);
  try {
    // 폴더 잘라내기 → 다른 폴더에 붙여넣기
    await select('Alpha');
    await win.keyboard.press(mod + '+x');
    await row('Gamma').click();
    await win.keyboard.press(mod + '+v');
    await expect.poll(() => same(at('Gamma', 'Alpha', 'inner.pdf'), inner)).toBe(true);
    expect(fs.existsSync(at('Alpha'))).toBe(false);
    await expect(row('Alpha')).toHaveCount(0);

    // Command-클릭으로 둘을 고르고 복사 → 같은 이름이 있는 폴더에 붙여넣기
    await select('one.pdf');
    await row('two.pdf').click({ modifiers: [mod] });
    await win.keyboard.press(mod + '+c');
    await row('Beta').click();
    await win.keyboard.press(mod + '+v');
    await expect.poll(() => same(at('Beta', 'two.pdf'), two)).toBe(true);
    await expect.poll(() => twins(at('Beta'), one, ['one.pdf'])).toHaveLength(1); // 번호 등 새 이름으로 들어온다
    expect(same(at('Beta', 'one.pdf'), kept)).toBe(true); // 덮어쓰지 않았다
    expect(same(at('one.pdf'), one)).toBe(true); // 복사이므로 원본은 그대로
    expect(same(at('two.pdf'), two)).toBe(true);

    // 복제: 같은 폴더에 다른 이름으로 하나 더
    await select('two.pdf');
    await win.keyboard.press(mod + '+d');
    await expect.poll(() => twins(root, two, ['two.pdf'])).toHaveLength(1);
    expect(same(at('two.pdf'), two)).toBe(true);

    // 잘라낸 파일을 같은 이름이 있는 곳에 붙여도 어느 쪽도 잃지 않는다(거절이든 새 이름이든).
    await select('one.pdf');
    await win.keyboard.press(mod + '+x');
    await row('Beta').click();
    await win.keyboard.press(mod + '+v');
    await win.waitForTimeout(700);
    expect(same(at('Beta', 'one.pdf'), kept)).toBe(true);
    expect(same(at('one.pdf'), one) || twins(at('Beta'), one, ['one.pdf']).length === 2).toBe(true);
    expect(same(at('Gamma', 'Alpha', 'inner.pdf'), inner)).toBe(true);
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
