const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { makePdf } = require('../helpers/makePdf');
const papers = require('../../src/main/paperProjects');
const catalog = require('../../src/main/workspaceProjects');

const L = '.pdf-pane[data-side=left]';
const R = '.pdf-pane[data-side=right]';

// 일회용 작업 폴더와 그 밖의 원본 PDF. 실제 사용자 폴더는 건드리지 않는다.
function fixture() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-cascade-')));
  const root = path.join(home, 'workspace');
  fs.mkdirSync(path.join(root, 'Alpha'), { recursive: true });
  fs.mkdirSync(path.join(root, 'Beta'));
  fs.mkdirSync(path.join(home, 'trash'));
  const input = path.join(home, 'external', 'paper.pdf');
  fs.mkdirSync(path.dirname(input));
  fs.writeFileSync(input, makePdf(4));
  return { home, root, input, paper: papers.ensure(root, input) };
}

// 실제 앱을 띄우고 확인 창·우클릭 메뉴·휴지통을 가짜로 바꾼다. 가짜 휴지통은 작업 폴더 안의 경로만 받는다.
async function launch({ home, root }) {
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const app = await electron.launch({ executablePath,
    args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), '--user-data-dir=' + path.join(home, 'profile')],
    env: { ...process.env, WCOMPARE_STORAGE_DIR: path.join(home, 'local'), WCOMPARE_WORKSPACE_DIR: root,
      WCOMPARE_CONTROL_SOCKET: path.join(home, 'ipc.sock') } });
  const win = await app.firstWindow();
  await app.evaluate(({ Menu, shell, dialog }, home) => {
    global.prompts = [];
    global.trashed = [];
    global.answer = 0;
    Menu.prototype.popup = function ({ callback }) {
      this.items.find(item => item.label === '삭제…')?.click();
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
      fs.renameSync(file, path.join(home, 'trash', `${global.trashed.length}-${path.basename(file)}`));
      global.trashed.push(file);
    };
  }, home);
  return {
    app, win,
    row: name => win.locator('.workspace-row').filter({ hasText: name }),
    dialogs: () => app.evaluate(() => global.prompts),
    trashed: () => app.evaluate(() => global.trashed),
    answer: response => app.evaluate((_, response) => { global.answer = response; }, response),
  };
}

function listing(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? listing(path.join(dir, entry.name), `${prefix}${entry.name}/`) : [prefix + entry.name]).sort();
}

const hashDirs = root => (fs.existsSync(path.join(root, 'stash'))
  ? fs.readdirSync(path.join(root, 'stash')).filter(name => /^[a-f0-9]{64}$/.test(name)) : []);

const MATERIALS = ['original/paper.pdf', 'translation/paper.ko.pdf', 'annotations/paper-notes.json',
  'annotations/original.json', 'ai/summary.json', 'explanation/site/index.html'];

// 번역·메모·요약·해설·마커가 딸린 예전 형식 프로젝트(낱개 first.wcproj + 공용 stash/<해시>).
function legacyProject(fx) {
  const { root, paper } = fx;
  fs.writeFileSync(paper.translation, makePdf(2));
  papers.saveNotes(paper, { general: '지워질 메모', pages: { 1: '페이지 메모' } });
  papers.saveSummary(paper, { overview: '지워질 요약' }, {});
  fs.mkdirSync(path.join(paper.explanationDir, 'site'), { recursive: true });
  fs.writeFileSync(path.join(paper.explanationDir, 'site', 'index.html'), '<p>해설</p>');
  fs.mkdirSync(path.join(paper.root, 'annotations'), { recursive: true });
  fs.writeFileSync(path.join(paper.root, 'annotations', 'original.json'),
    JSON.stringify({ format: 'wcompare-markers', version: 1, path: paper.source, markers: [] }));
  const projectPath = catalog.ensureProject(root, 'Alpha', paper, { name: 'first' });
  expect(fs.lstatSync(projectPath).isFile()).toBe(true);
  const materials = listing(paper.root);
  expect(materials).toEqual(expect.arrayContaining(MATERIALS));
  return { projectPath, materials };
}

const visible = dir => fs.readdirSync(dir).filter(name => !name.startsWith('.'));

test('열지 않은 예전 형식의 마지막 프로젝트를 지우면 stash의 논문 자료가 통째로 휴지통으로 가고 되살아나지 않는다', async () => {
  const fx = fixture();
  const { home, root, input, paper } = fx;
  const hash = paper.data.sourceHash;
  const original = fs.readFileSync(input);
  const { projectPath, materials } = legacyProject(fx);
  const { app, win, row, dialogs, trashed, answer } = await launch(fx);
  try {
    await row('Alpha').click();
    await expect(row('first.wcproj')).toHaveCount(1);

    // 취소가 기본값이고, 취소하면 아무것도 옮기지 않는다. 열지 않았으므로 예전 형식 그대로다.
    await row('first.wcproj').click({ button: 'right' });
    await expect.poll(dialogs).toHaveLength(1);
    const prompt = (await dialogs())[0];
    expect(`${prompt.message}\n${prompt.detail}`).toContain('first.wcproj');
    expect(`${prompt.message}\n${prompt.detail}`).toContain('Google Drive');
    expect([prompt.cancelId, prompt.defaultId]).toEqual([0, 0]);
    expect(await trashed()).toEqual([]);
    expect(fs.lstatSync(projectPath).isFile()).toBe(true);
    expect(listing(paper.root)).toEqual(materials);
    expect(fs.existsSync(path.join(root, '.wcompare-backups'))).toBe(false);

    await answer(1);
    await row('first.wcproj').click({ button: 'right' });
    await expect.poll(dialogs).toHaveLength(2);
    await expect(row('first.wcproj')).toHaveCount(0);
    const moved = await trashed();
    expect(moved).toHaveLength(2);
    expect(moved).toEqual(expect.arrayContaining([projectPath, paper.root]));
    expect(listing(path.join(home, 'trash', `${moved.indexOf(paper.root)}-${hash}`))).toEqual(expect.arrayContaining(materials));
    expect(fs.lstatSync(path.join(home, 'trash', `${moved.indexOf(projectPath)}-first.wcproj`)).isFile()).toBe(true);
    expect(fs.existsSync(paper.root)).toBe(false);
    expect(original.equals(fs.readFileSync(input))).toBe(true);

    // 뒤늦은 저장이 보관 폴더나 프로젝트를 다시 만들지 않는다.
    await win.waitForTimeout(1500);
    expect(hashDirs(root)).toEqual([]);
    expect(visible(path.join(root, 'Alpha'))).toEqual([]);
    expect(fs.existsSync(input)).toBe(true);
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('열어서 프로젝트 폴더로 바뀐 프로젝트를 지우면 그 폴더만 휴지통으로 가고 공용 stash의 예전 자료는 남는다', async () => {
  const fx = fixture();
  const { home, root, input, paper } = fx;
  const hash = paper.data.sourceHash;
  const original = fs.readFileSync(input);
  const { projectPath, materials } = legacyProject(fx);
  const own = path.join(projectPath, 'stash', hash); // 프로젝트 폴더 자신의 논문 자료
  const { app, win, row, dialogs, trashed, answer } = await launch(fx);
  try {
    await row('Alpha').click();
    await row('first.wcproj').click();
    await expect(win.locator('#pdf-total')).toHaveText('4');
    await expect(win.locator(R)).toHaveClass(/loaded/);
    await expect.poll(() => win.evaluate(() => window.wcompare.project.recents())).not.toEqual([]);

    // 열면 같은 자리의 프로젝트 폴더로 바뀐다: 논문 자료를 자기 stash로 복사하고, 예전 자료는 지우지 않고, 백업을 남긴다.
    expect(fs.lstatSync(projectPath).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(projectPath, 'project.wcproj')).isFile()).toBe(true);
    expect(fs.lstatSync(own).isDirectory()).toBe(true);
    expect(listing(own)).toEqual(expect.arrayContaining(MATERIALS));
    expect(fs.readFileSync(path.join(own, 'original', 'paper.pdf')).equals(original)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(own, 'annotations', 'paper-notes.json'), 'utf8')))
      .toMatchObject({ general: '지워질 메모', pages: { 1: '페이지 메모' } });
    expect(listing(paper.root)).toEqual(expect.arrayContaining(materials));
    expect(visible(path.join(root, 'Alpha'))).toEqual(['first.wcproj']);
    expect(fs.lstatSync(path.join(root, '.wcompare-backups')).isDirectory()).toBe(true);
    expect(listing(path.join(root, '.wcompare-backups')).length).toBeGreaterThan(0);
    const kept = listing(paper.root);
    const backups = listing(path.join(root, '.wcompare-backups'));

    // 취소가 기본값이고, 취소하면 아무것도 옮기지 않는다.
    await win.keyboard.press('Delete');
    await expect.poll(dialogs).toHaveLength(1);
    const prompt = (await dialogs())[0];
    expect(`${prompt.message}\n${prompt.detail}`).toContain('first.wcproj');
    expect(`${prompt.message}\n${prompt.detail}`).toContain('Google Drive');
    expect([prompt.cancelId, prompt.defaultId]).toEqual([0, 0]);
    expect(await trashed()).toEqual([]);
    expect(fs.lstatSync(projectPath).isDirectory()).toBe(true);
    const before = listing(projectPath);
    expect(before).toEqual(expect.arrayContaining(['project.wcproj', ...MATERIALS.map(file => `stash/${hash}/${file}`)]));

    await answer(1);
    await row('first.wcproj').click();
    await win.keyboard.press('Delete');
    await expect.poll(dialogs).toHaveLength(2);
    await expect(row('first.wcproj')).toHaveCount(0);
    // 휴지통으로 가는 것은 프로젝트 폴더 하나뿐이다 — 그 안의 논문 자료가 함께 간다.
    const moved = await trashed();
    expect(moved).toEqual([projectPath]);
    expect(listing(path.join(home, 'trash', '0-first.wcproj'))).toEqual(expect.arrayContaining(before));
    expect(fs.existsSync(projectPath)).toBe(false);
    // 공용 stash의 예전 자료와 백업, 작업 폴더 밖의 원본은 그대로다.
    expect(listing(paper.root)).toEqual(expect.arrayContaining(kept));
    expect(fs.readFileSync(paper.source).equals(original)).toBe(true);
    expect(listing(path.join(root, '.wcompare-backups'))).toEqual(expect.arrayContaining(backups));
    expect(original.equals(fs.readFileSync(input))).toBe(true);

    // 열려 있던 양쪽 문서는 닫히고, 뒤늦은 자동 저장이 프로젝트 폴더를 다시 만들지 않는다.
    await expect(win.locator(L)).not.toHaveClass(/loaded/);
    await expect(win.locator(R)).not.toHaveClass(/loaded/);
    await expect(win.locator('.workspace-props')).toBeHidden();
    await win.waitForTimeout(1500);
    expect(visible(path.join(root, 'Alpha'))).toEqual([]);
    expect(hashDirs(root)).toEqual([hash]);
    expect(listing(paper.root)).toEqual(expect.arrayContaining(kept));
    expect(await trashed()).toEqual([projectPath]);
    expect(await win.evaluate(() => window.wcompare.project.recents())).toEqual([]);
    expect(fs.existsSync(input)).toBe(true);
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('같은 논문을 쓰는 프로젝트가 남아 있으면 자료를 지키고, 마지막 프로젝트가 든 폴더를 지우면 함께 지운다', async () => {
  const fx = fixture();
  const { home, root, input, paper } = fx;
  const first = catalog.ensureProject(root, 'Alpha', paper, { name: 'first' });
  catalog.ensureProject(root, 'Beta', paper, { name: 'second' });
  const { app, win, row, dialogs, trashed, answer } = await launch(fx);
  try {
    await answer(1);
    await row('Alpha').click();
    await row('first.wcproj').click({ button: 'right' });
    await expect(row('first.wcproj')).toHaveCount(0);
    expect(await trashed()).toEqual([first]);
    expect(fs.existsSync(paper.source)).toBe(true);

    await row('Beta').click({ button: 'right' });
    await expect(row('Beta')).toHaveCount(0);
    const prompts = await dialogs();
    expect(prompts).toHaveLength(2);
    expect(`${prompts[1].message}\n${prompts[1].detail}`).toContain('Google Drive');
    expect([prompts[1].cancelId, prompts[1].defaultId]).toEqual([0, 0]);
    const moved = await trashed();
    expect(moved).toHaveLength(3);
    expect(moved).toEqual(expect.arrayContaining([path.join(root, 'Beta'), paper.root]));
    expect(fs.existsSync(paper.root)).toBe(false);
    expect(fs.existsSync(path.join(root, 'Alpha'))).toBe(true);
    expect(fs.existsSync(input)).toBe(true);
    await win.waitForTimeout(500);
    expect(hashDirs(root)).toEqual([]);
  } finally {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
