const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { makePdf } = require('../helpers/makePdf');
const papers = require('../../src/main/paperProjects');
const catalog = require('../../src/main/workspaceProjects');
const folders = require('../../src/main/projectFolders');

test('작업 폴더에서 우클릭으로 이름 변경하고 키보드와 메뉴로 삭제를 확인한다', async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-tree-edit-')));
  const root = path.join(home, 'workspace');
  const group = path.join(root, 'Group');
  fs.mkdirSync(group, { recursive: true });
  const input = path.join(home, 'lecture notes.pdf');
  fs.writeFileSync(input, makePdf(4));
  const paper = papers.ensure(root, input);
  catalog.ensureProject(root, 'Group', paper);
  fs.writeFileSync(path.join(root, 'second.pdf'), makePdf(6));
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const app = await electron.launch({ executablePath,
    args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), '--user-data-dir=' + path.join(home, 'profile')],
    env: { ...process.env, WCOMPARE_STORAGE_DIR: path.join(home, 'local'), WCOMPARE_WORKSPACE_DIR: root,
      WCOMPARE_CONTROL_SOCKET: path.join(home, 'ipc.sock') } });
  try {
    const win = await app.firstWindow();
    const row = name => win.locator('.workspace-row').filter({ hasText: name });
    const rename = win.getByLabel('이름 변경', { exact: true });
    const dialogs = () => app.evaluate(() => global.prompts);
    const pick = label => app.evaluate((_, label) => { global.action = label; }, label);
    const answer = response => app.evaluate((_, response) => { global.answer = response; }, response);
    await app.evaluate(({ Menu, shell, dialog }, home) => {
      global.prompts = [];
      global.answer = 0;
      global.action = '이름 변경…';
      Menu.prototype.popup = function ({ callback }) {
        global.labels = this.items.map(item => item.label);
        this.items.find(item => item.label === global.action)?.click();
        callback();
      };
      dialog.showMessageBox = async (_win, opts) => {
        global.prompts.push(opts);
        return { response: global.answer };
      };
      const fs = process.mainModule.require('fs');
      const path = process.mainModule.require('path');
      shell.trashItem = async file => {
        if (!file.startsWith(home + '/workspace/')) throw new Error('outside fixture');
        fs.renameSync(file, path.join(home, 'trash-' + path.basename(file)));
      };
    }, home);
    await row('Group').click();
    await row('lecture.wcproj').click();
    await expect(win.locator('#pdf-total')).toHaveText('4');
    await win.keyboard.press('Backspace');
    await expect.poll(dialogs).toHaveLength(1);
    const first = (await dialogs())[0];
    expect(first.message).toContain('lecture.wcproj');
    expect(first.detail).toContain('Google Drive');
    expect(fs.existsSync(paper.source)).toBe(true);
    expect([first.cancelId, first.defaultId]).toEqual([0, 0]);
    expect(fs.existsSync(path.join(group, 'lecture.wcproj'))).toBe(true);
    await row('lecture.wcproj').click({ button: 'right' });
    await expect(rename).toBeVisible();
    expect(await app.evaluate(() => global.labels)).toEqual(expect.arrayContaining(['경로 복사', '삭제…', 'Finder에서 보기']));
    await rename.press('Backspace');
    expect(await dialogs()).toHaveLength(1);
    await rename.fill('강의 자료');
    await rename.press('Enter');
    await expect(row('강의 자료.wcproj')).toBeVisible();
    await expect(win.locator('.workspace-props')).toContainText('강의 자료');
    await row('Group').click({ button: 'right' });
    await rename.fill('Lectures');
    await rename.press('Enter');
    const moved = path.join(root, 'Lectures', '강의 자료.wcproj');
    await expect(row('Lectures')).toBeVisible();
    await expect(row('강의 자료.wcproj')).toBeVisible();
    await expect(win.locator('.workspace-dest-path')).toContainText('Lectures');
    await win.click('#btn-page-next');
    await expect(win.locator('#pdf-page')).toHaveValue('2');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:project-save'));
    // 열 때 프로젝트 폴더로 바뀌었으므로 보기 상태는 안쪽 project.wcproj에 있다.
    expect(folders.isFolder(moved)).toBe(true);
    await expect.poll(() => JSON.parse(fs.readFileSync(folders.manifest(moved), 'utf8')).view.page.left).toBe(2);
    expect(fs.existsSync(group)).toBe(false);
    await row('강의 자료.wcproj').click();
    await win.keyboard.press('F2');
    await expect(rename).toBeVisible();
    await rename.press('Escape');
    await answer(1);
    await win.keyboard.press('Delete');
    await expect.poll(dialogs).toHaveLength(2);
    await expect(row('강의 자료.wcproj')).toHaveCount(0);
    await expect(win.locator('.workspace-props')).toBeHidden();
    expect(fs.existsSync(moved)).toBe(false);
    // 열 때 프로젝트 폴더로 바뀌었으므로 그 폴더만(자기 stash의 원본 사본과 함께) 휴지통으로 간다.
    // 공용 stash의 예전 자료와 변환 전 백업, 작업 폴더 밖의 원본은 남는다.
    const gone = path.join(home, 'trash-' + path.basename(moved));
    expect(fs.existsSync(path.join(gone, 'project.wcproj'))).toBe(true);
    expect(fs.existsSync(path.join(gone, 'stash', paper.data.sourceHash, 'original', path.basename(paper.source)))).toBe(true);
    expect(fs.existsSync(paper.source)).toBe(true);
    expect(fs.existsSync(path.join(home, 'trash-' + paper.data.sourceHash))).toBe(false);
    expect(fs.readdirSync(path.join(root, '.wcompare-backups')).length).toBeGreaterThan(0);
    expect(fs.existsSync(input)).toBe(true);
    expect(await win.evaluate(() => window.wcompare.project.recents())).toEqual([]);
    await pick('삭제…');
    await answer(0);
    await row('second.pdf').click({ button: 'right' });
    await expect.poll(dialogs).toHaveLength(3);
    expect((await dialogs())[2].message).toContain('second.pdf');
    expect(fs.existsSync(path.join(root, 'second.pdf'))).toBe(true);
    await pick('이름 변경…');
    await row('second.pdf').hover();
    await row('second.pdf').locator('.workspace-more').click();
    await expect(rename).toHaveValue('second');
    await rename.fill('추가 문서.pdf');
    await rename.press('Enter');
    await expect(row('추가 문서.pdf')).toBeVisible();
    expect(fs.existsSync(path.join(root, '추가 문서.pdf'))).toBe(true);
    await pick('삭제…');
    await answer(1);
    await row('Lectures').click({ button: 'right' });
    await expect(row('Lectures')).toHaveCount(0);
    expect(await dialogs()).toHaveLength(4);
    expect(fs.existsSync(path.join(home, 'trash-Lectures'))).toBe(true);
    expect(fs.existsSync(paper.root)).toBe(true); // 참조가 없는 공용 stash의 예전 자료는 건드리지 않는다
    expect(fs.existsSync(input)).toBe(true);
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
