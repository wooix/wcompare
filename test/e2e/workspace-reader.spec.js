const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { makePdf } = require('../helpers/makePdf');
const { parse } = require('../../src/main/projectFile');

test('작업 폴더 PDF는 원문으로 열리고 페이지 메모로 이동하며 다시 열면 읽던 보기와 메모가 유지된다', async () => {
  test.setTimeout(60000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-reader-'));
  const workspaceDir = path.join(root, 'workspace');
  const profile = path.join(root, 'profile');
  const storageDir = path.join(root, 'storage');
  const picked = path.join(root, 'picked');
  fs.mkdirSync(picked);
  const paper = path.join(workspaceDir, '실험 논문.pdf');
  for (const directory of [profile, workspaceDir, storageDir]) fs.mkdirSync(directory);
  fs.writeFileSync(paper, makePdf(8, { height: 900, linkTo: 4 }));
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ workspaceDir, storageDir, ui: { theme: 'light' } }));
  // 새로 생길 프로젝트 폴더와 그 안의 논문 자료(<프로젝트>.wcproj/stash/<원문 해시>).
  const hash = crypto.createHash('sha256').update(fs.readFileSync(paper)).digest('hex');
  const projectDirs = () => fs.readdirSync(workspaceDir, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name.toLowerCase().endsWith('.wcproj')).map(entry => entry.name.normalize('NFC'));
  const outer = path.join(workspaceDir, '실험.wcproj');
  const own = path.join(outer, 'stash', hash);
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const start = (...files) => electron.launch({
    executablePath,
    args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), '--user-data-dir=' + profile, ...files],
    env: { ...process.env, WCOMPARE_STORAGE_DIR: storageDir, WCOMPARE_TEST_WORKSPACE_PICK: picked, WCOMPARE_TEST_WORKSPACE_IMPORT: paper, WCOMPARE_CONTROL_SOCKET: path.join(root, 'control.sock') },
  });
  let app;
  try {
    app = await start();
    let win = await app.firstWindow();
    const left = '.pdf-pane[data-side=left]';
    const right = '.pdf-pane[data-side=right]';
    const editor = '#paper-notes textarea';
    const jump = async number => {
      await win.locator('#pdf-page').fill(String(number));
      await win.locator('#pdf-page').press('Enter');
      await expect(win.locator('.paper-notes-pagehead')).toContainText(number + '쪽 메모');
    };
    await win.getByText('실험 논문.pdf', { exact: true }).first().click();
    await expect(win.locator(left + ' canvas').first()).toBeVisible();
    await expect(win.locator(right)).toBeHidden();
    // 대조는 번역본이 없으면 번역을 시작하므로 여기서 누르지 않는다(pdf-translate.spec.js가 확인한다).
    for (const layout of ['learn', 'interpret']) {
      const button = win.locator('#btn-layout-' + layout);
      await button.click();
      await expect(win.locator(layout === 'learn' ? '.learning-panel' : '.pdf-explanation')).toBeVisible();
      await button.click();
      await expect(win.locator('#pdfview')).toHaveClass(/layout-original/);
      await expect(win.locator(right)).toBeHidden();
      await expect(win.locator('.pdf-explanation')).toBeHidden();
    }
    await win.click('#btn-paper-notes');
    await win.click('#note-tab-page');
    await expect(win.locator(editor)).toBeEnabled();
    await win.fill(editor, '첫 페이지 메모');
    await win.click('#btn-scroll-page');
    await expect(win.locator(left + ' .pdfViewer .page')).toHaveCount(1);
    await win.click('#btn-page-next');
    await expect(win.locator('.paper-notes-pagehead')).toContainText('2쪽 메모');
    // 한 쪽 보기의 ↑/↓: 메모 입력 중이거나 조합키와 함께면 쪽을 넘기지 않고, 그 밖에서는 ←/→처럼 넘긴다.
    await win.locator(editor).focus();
    await win.keyboard.press('ArrowDown');
    await win.keyboard.press('ArrowUp');
    await win.evaluate(() => document.activeElement?.blur());
    await win.keyboard.press('Shift+ArrowDown');
    await expect(win.locator('#pdf-page')).toHaveValue('2');
    await win.keyboard.press('ArrowDown');
    await expect(win.locator('.paper-notes-pagehead')).toContainText('3쪽 메모');
    await expect(win.locator('#pdf-page')).toHaveValue('3');
    await win.keyboard.press('ArrowUp');
    await expect(win.locator('.paper-notes-pagehead')).toContainText('2쪽 메모');
    await win.keyboard.press('ArrowUp');
    await expect(win.locator('.paper-notes-pagehead')).toContainText('1쪽 메모');
    await expect(win.locator(editor)).toHaveValue('첫 페이지 메모');
    await jump(5);
    await expect(win.locator(left + ' .page[data-page-number="5"] canvas').first()).toBeVisible();
    await win.click('#btn-scroll-continuous');
    await expect(win.locator(left + ' .pdfViewer .page')).toHaveCount(8);
    await expect(win.locator('#pdf-page')).toHaveValue('5');
    await expect(win.locator(editor)).toHaveValue('');
    await win.fill(editor, '다섯 번째 쪽');
    const marks = win.locator('.paper-notes-toc-item');
    await expect(marks).toHaveText(['1', '5']);
    await marks.first().hover();
    await expect(win.locator('#paper-notes-preview')).toContainText('첫 페이지 메모');
    await expect(win.locator('#paper-notes-preview')).toBeVisible();
    await marks.first().click();
    await expect(win.locator('#paper-notes-preview')).toBeHidden();
    await expect(win.locator('#pdf-page')).toHaveValue('1');
    await expect(win.locator(editor)).toHaveValue('첫 페이지 메모');
    await win.fill(editor, '');
    await expect(marks).toHaveText(['5']);
    await marks.first().click();
    await expect(win.locator(editor)).toHaveValue('다섯 번째 쪽');
    await expect(win.locator('#pdf-page')).toHaveValue('5');
    await expect(win.locator('.paper-notes-status')).toHaveText('저장됨');
    // 작업 폴더의 PDF를 열면 그 논문만의 프로젝트 폴더(<첫 단어>.wcproj/)가 하나 생기고, 트리에는 한 줄로 보인다.
    expect(projectDirs()).toEqual(['실험.wcproj']);
    await expect(win.locator('#pdf-workspace .workspace-row[data-kind=project]')).toHaveText(['실험.wcproj']);
    // 폴더 안은 링크가 아닌 실제 폴더·파일이고, 원문 사본은 이 프로젝트의 stash에 따로 있다.
    for (const directory of [outer, path.join(outer, 'stash'), own, path.join(own, 'original'), path.join(own, 'annotations')]) {
      expect(fs.lstatSync(directory).isDirectory()).toBe(true);
    }
    expect(fs.lstatSync(path.join(outer, 'project.wcproj')).isFile()).toBe(true);
    const stored = path.join(own, 'original', path.basename(paper));
    expect(fs.lstatSync(stored).isFile()).toBe(true);
    expect(fs.realpathSync(stored)).toBe(path.join(fs.realpathSync(outer), 'stash', hash, 'original', path.basename(paper)));
    expect(fs.readFileSync(stored)).toEqual(fs.readFileSync(paper));
    // 프로젝트 파일은 자기 폴더 안의 사본을 가리킨다.
    const manifest = path.join(fs.realpathSync(outer), 'project.wcproj');
    const linked = parse(fs.readFileSync(manifest, 'utf8'), manifest).files.left;
    expect(linked.missing).toBeFalsy();
    expect(fs.realpathSync(linked.path)).toBe(fs.realpathSync(stored));
    // 페이지 메모는 이 프로젝트의 annotations에만 남는다(공용 동기화 폴더·공용 stash에는 쓰지 않는다).
    const notesFile = path.join(own, 'annotations', 'paper-notes.json');
    const savedNotes = () => JSON.parse(fs.readFileSync(notesFile, 'utf8'));
    await expect.poll(() => savedNotes().pages).toEqual({ 5: '다섯 번째 쪽' });
    expect(fs.existsSync(path.join(workspaceDir, '.wcompare-notes'))).toBe(false);
    expect(fs.existsSync(path.join(workspaceDir, 'stash', hash, 'annotations', 'paper-notes.json'))).toBe(false);
    // 다른 Mac에서 동기화된 것처럼 이 프로젝트의 메모 파일을 통째로 바꿔 놓는다(임시 파일 → rename).
    const incoming = savedNotes();
    const temporary = path.join(own, 'annotations', '.other-mac.tmp');
    fs.writeFileSync(temporary, JSON.stringify({ ...incoming, pages: { ...incoming.pages, 3: '다른 Mac에서 입력' } }, null, 2) + '\n');
    fs.renameSync(temporary, notesFile);
    await expect(marks).toHaveText(['3', '5']);
    await win.click('#btn-scroll-page');
    await marks.first().click();
    await expect(win.locator(editor)).toHaveValue('다른 Mac에서 입력');
    await expect(win.locator('#pdf-page')).toHaveValue('3');
    await expect(win.locator(left + ' .page[data-page-number="3"] canvas').first()).toBeVisible();
    await win.fill(editor, '');
    await expect(marks).toHaveText(['5']);
    await expect.poll(() => savedNotes().pages).toEqual({ 5: '다섯 번째 쪽' });
    // 해석 보기 · 한 쪽 보기 · 3쪽에서 닫는다 — 저장 명령 없이도 그 보기 그대로 다시 열려야 한다.
    await win.click('#btn-layout-interpret');
    await expect(win.locator('#btn-layout-interpret')).toHaveClass(/\bon\b/);
    await expect(win.locator('.pdf-explanation')).toBeVisible();
    await expect(win.locator('#pdf-page')).toHaveValue('3');
    await app.close();
    app = await start(paper);
    win = await app.firstWindow();
    await expect(win.locator(left + ' canvas').first()).toBeVisible();
    await expect(win.locator('#btn-layout-interpret')).toHaveClass(/\bon\b/);
    await expect(win.locator('#btn-layout-original')).not.toHaveClass(/\bon\b/);
    await expect(win.locator('#pdfview')).toHaveClass(/layout-interpret/);
    await expect(win.locator('.pdf-explanation')).toBeVisible();
    await expect(win.locator(right)).toBeHidden();
    await expect(win.locator('#btn-scroll-page')).toHaveAttribute('aria-pressed', 'true');
    await expect(win.locator('#pdf-page')).toHaveValue('3');
    await expect(win.locator(left + ' .pdfViewer .page')).toHaveCount(1);
    await expect(win.locator(left + ' .page[data-page-number="3"] canvas').first()).toBeVisible();
    if (await win.locator('#paper-notes').isHidden()) await win.click('#btn-paper-notes');
    await win.click('#note-tab-page');
    await expect(win.locator('.paper-notes-toc-item')).toHaveText(['5']);
    await win.click('.paper-notes-toc-item');
    await expect(win.locator(editor)).toHaveValue('다섯 번째 쪽');
    await expect(win.locator('#pdf-page')).toHaveValue('5');
    // 같은 PDF를 다시 열어도 프로젝트 폴더가 늘지 않고, 메모는 여전히 그 폴더 안에만 있다.
    expect(projectDirs()).toEqual(['실험.wcproj']);
    expect(savedNotes().pages).toEqual({ 5: '다섯 번째 쪽' });
    expect(fs.existsSync(path.join(workspaceDir, '.wcompare-notes'))).toBe(false);
    await win.click('#btn-settings');
    await win.click('#set-workspace-change');
    await expect(win.locator('#set-workspace-path')).toHaveValue(fs.realpathSync(picked));
    await win.click('#settings-close');
    const tree = win.locator('#pdf-workspace');
    await tree.getByRole('button', {name:'새 폴더'}).click();
    const folder = tree.getByLabel('새 폴더 이름');
    await folder.fill('논문 모음');
    await folder.press('Enter');
    await expect(tree.getByRole('treeitem', {name:'논문 모음',exact:true})).toBeVisible();
    await tree.getByRole('button', {name:'PDF 가져오기'}).click();
    await expect(tree.getByText('실험 논문.pdf', {exact:true})).toBeVisible();
    expect(fs.readFileSync(path.join(picked, '논문 모음', '실험 논문.pdf'))).toEqual(fs.readFileSync(paper));
    await win.click('#btn-workspace');
    await expect(tree).toBeHidden();
    await win.click('#btn-workspace');
    await expect(tree).toBeVisible();
    expect(JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'))).workspaceDir).toBe(fs.realpathSync(picked));
  } finally {
    if (app) await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
