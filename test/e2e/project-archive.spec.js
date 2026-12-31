const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { explanationFixture, saveLegacyReader } =require('../helpers/explanationFixture');
const papers = require('../../src/main/paperProjects');
const archive = require('../../src/main/projectArchive');

test('opens .wcbundle from the file picker, a Finder event and startup arguments', async () => {
  test.setTimeout(40000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-bundle-open-'));
  const storage = path.join(root, 'storage');
  const bundle = path.join(root, 'Received.WCBUNDLE');
  const input = path.join(root, 'input.txt');
  fs.mkdirSync(storage);
  fs.writeFileSync(input, 'Portable file open check\n');
  await archive.exportTo(bundle, { mode: 'diff', files: { left: input } }, storage, 'Portable');
  fs.unlinkSync(input);
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const start = (...files) => electron.launch({ executablePath,
    args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]),
      '--user-data-dir=' + path.join(root, 'profile'), ...files],
    env: { ...process.env, WCOMPARE_STORAGE_DIR: storage+'-local', WCOMPARE_WORKSPACE_DIR:storage, WCOMPARE_CONTROL_SOCKET: path.join(root, 'control.sock') },
  });
  const checkDocument = page => expect.poll(() => page.evaluate(() =>
    window.__wc?.editorApi.modelOf('left').getValue())).toContain('Portable file open check');
  let app;
  try {
    app = await start();
    const initial = await app.firstWindow();
    await initial.waitForFunction(() => !!window.__wc);
    await app.evaluate(({ dialog }, bundle) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [bundle] });
    }, bundle);
    const picked = app.waitForEvent('window', { timeout: 12000 });
    await initial.locator('#btn-open-left').click();
    await checkDocument(await picked);
    const fromFinder = app.waitForEvent('window');
    await app.evaluate(({ app }, bundle) => app.emit('open-file', { preventDefault() {} }, bundle), bundle);
    await checkDocument(await fromFinder);
    await app.close();
    app = await start(bundle);
    await checkDocument(await app.firstWindow());
    expect(app.windows()).toHaveLength(1);
  } finally {
    if (app) await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('exports a paper through the File menu and imports the whole saved project into a fresh profile', async () => {
  test.setTimeout(90000);
  const fixture = explanationFixture();
  fs.mkdirSync(fixture.cache,{recursive:true});
  saveLegacyReader(fixture.input, path.join(fixture.cache, 'explanations')); // 예전 버전이 만든 웹 설명
  const original = papers.ensure(fixture.cache, fixture.input);
  papers.saveSummary(original, { overview: '프로젝트에 저장된 요약' }, {});
  papers.saveSummary({ ...original, document: 'translation' }, { overview: '번역본에 저장한 요약' }, {});
  const bundle = path.join(fixture.dir, '논문.wcbundle');
  const storage = path.join(fixture.dir, 'fresh-storage');
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const launch = (profile, storageDir, files) => {
    const userData = path.join(fixture.dir, profile);
    fs.mkdirSync(userData);
    fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ workspaceDir: storageDir, storageDir:storageDir+'-local' }));
    const env = { ...fixture.env, WCOMPARE_CONTROL_SOCKET: path.join(fixture.dir, profile + '.sock') };
    if (executablePath) delete env.WCOMPARE_NODE;
    return electron.launch({ executablePath, env, args: [
      ...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]),
      '--user-data-dir=' + userData, ...files,
    ] });
  };
  const frames = win => win.frameLocator('.pdf-explanation iframe');
  const key = 'paper-reader-highlights-v1';
  const saveHighlight = async (win, id) => frames(win).locator('#reader').evaluate(async (_node, options) => {
    const book = await fetch('book.json').then(response => response.json());
    const index = await fetch('reading-index.json').then(response => response.json());
    const block = Object.keys(index.blocks || index)[0];
    const note = { id: options.id, book: book.version, createdAt: '2026-01-01', segments: [{ block, quote: '가져올 메모' }] };
    localStorage.setItem(options.key, JSON.stringify([note]));
    localStorage.setItem('paper-reader-state-v1:' + book.id, JSON.stringify({ font: 19, read: [], dark: false }));
  }, { id, key });
  let app = await launch('original', fixture.cache, [fixture.input, fixture.translated]);
  try {
    const win = await app.firstWindow();
    await expect(win.locator('.pdf-pane[data-side=right] canvas').first()).toBeVisible();
    // 두 문서는 프로젝트 폴더(<이름>.wcproj/stash/<해시>) 안의 사본으로 열린다. 마커도 창이 실제로 연 그 경로에
    // 저장해야 그 폴더의 자료가 된다(작업 폴더 밖의 처음 경로로 저장하면 공용 stash의 논문에 적힌다).
    const workspace = fs.realpathSync(fixture.cache);
    const opened = fs.readdirSync(workspace).filter(name => name.endsWith('.wcproj'))
      .map(name => papers.read(path.join(workspace, name, 'stash', original.data.sourceHash))).filter(Boolean);
    expect(opened).toHaveLength(1);
    const [own] = opened;
    expect(fs.existsSync(own.translation)).toBe(true);
    await win.evaluate(async paths => {
      const mark = (id, kind) => [{ id, kind, page: 1, rects: [{x:.05,y:.07,w:.11,h:.04}], color:'#ffd64a' }];
      await window.wcompare.markers.save(paths.left, mark('source-highlight', 'highlight'));
      await window.wcompare.markers.save(paths.right, mark('translation-underline', 'underline'));
    }, { left: own.source, right: own.translation });
    const markerIds = name => JSON.parse(fs.readFileSync(path.join(own.root, 'annotations', name), 'utf8')).markers.map(mark => mark.id);
    expect(markerIds('original.json')).toEqual(['source-highlight']);
    expect(markerIds('translation.json')).toEqual(['translation-underline']);
    await win.click('#btn-layout-interpret');
    await win.click('.explanation-legacy');
    await expect(frames(win).locator('#reader .cover h1')).toBeVisible({ timeout: 20000 });
    await saveHighlight(win, 'web-note');
    await win.click('.explanation-legacy');
    await win.click('.explanation-generate');
    await expect(frames(win).locator('.folio-bar')).toBeVisible({ timeout: 20000 });
    await expect(frames(win).locator('#reader h1')).toBeVisible({ timeout: 20000 });
    await saveHighlight(win, 'interpret-note');
    await win.locator('#chk-summary').check();
    await win.locator('#btn-paper-notes').click();
    const notes = win.locator('#paper-notes');
    const editor = notes.locator('textarea');
    await expect(editor).toBeEnabled();
    await expect(editor).toHaveValue('');
    if (process.platform === 'darwin') {
      await editor.fill('첫 줄 메모\n둘째 줄 메모');
      for (const [shortcut, selection] of [
        ['Shift+Meta+ArrowRight', [2, 6]],
        ['Shift+Meta+ArrowLeft', [0, 2]],
        ['Meta+ArrowRight', [6, 6]],
        ['Meta+ArrowLeft', [0, 0]],
      ]) {
        await editor.evaluate(el => el.setSelectionRange(2, 2));
        await editor.press(shortcut);
        expect(await editor.evaluate(el => [el.selectionStart, el.selectionEnd]), shortcut).toEqual(selection);
      }
    }
    await editor.fill('일반 메모를 묶음으로 이동');
    await notes.getByRole('tab', { name: '페이지' }).click();
    await editor.fill('묶음 페이지 메모');
    await notes.getByRole('tab', { name: '리뷰' }).click();
    await expect(editor).toHaveValue('강점\n-\n-\n-\n\n약점\n-\n-\n-\n\n제안\n-');
    const review = '강점\n- 비교가 명확함\n\n약점\n- 실험 범위가 좁음\n\n제안\n- 케이스 추가';
    await editor.fill(review);
    await expect(win.locator('.sum-pane[data-kind=overview]')).toContainText('프로젝트에 저장된 요약');
    await app.evaluate(({ dialog, Menu, BrowserWindow }, file) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
      const item = Menu.getApplicationMenu().items.find(menu => menu.label === 'File').submenu.items
        .find(menu => menu.label === '프로젝트 묶음 내보내기…');
      const win = BrowserWindow.getAllWindows()[0];
      item.click(item, win);
    }, bundle);
    await expect.poll(() => fs.existsSync(bundle), { timeout: 20000 }).toBe(true);
    await app.close();
    app = null;
    fs.rmSync(fixture.cache, { recursive: true });
    fs.unlinkSync(fixture.input);
    fs.unlinkSync(fixture.translated);
    fs.unlinkSync(fixture.env.WCOMPARE_CODEX);

    app = await launch('imported', storage, []);
    const receiver = await app.firstWindow();
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, bundle);
    const result = await receiver.evaluate(() => window.wcompare.project.importArchive());
    expect(result.missing).toEqual([]);
    const documentWindows = () => app.windows().filter(win => win !== receiver && win.url().startsWith('app://'));
    await expect.poll(() => documentWindows().length).toBe(1);
    const [restored] = documentWindows();
    await expect(frames(restored).locator('#reader h1')).toBeVisible({ timeout: 20000 });
    expect(await restored.evaluate(() => window.__wc.getLayout())).toBe('interpret');
    await expect(restored.locator('.sum-pane[data-kind=overview]')).toContainText('프로젝트에 저장된 요약');
    const restoredNotes = restored.locator('#paper-notes');
    await expect(restoredNotes.getByRole('tab', { name: '리뷰' })).toHaveAttribute('aria-selected', 'true');
    await expect(restoredNotes.locator('textarea')).toHaveValue(review);
    await restoredNotes.getByRole('tab', { name: '페이지' }).click();
    await restoredNotes.locator('.paper-notes-toc-item').click();
    await expect(restoredNotes.locator('textarea')).toHaveValue('묶음 페이지 메모');
    await restoredNotes.getByRole('tab', { name: '일반' }).click();
    await expect(restoredNotes.locator('textarea')).toHaveValue('일반 메모를 묶음으로 이동');
    // 가져온 논문은 작업 폴더의 프로젝트 폴더(<이름>.wcproj/stash/<해시>)에 담겨 열린다(여럿일 수 있다).
    const imported = fs.readdirSync(storage).filter(name => name.endsWith('.wcproj'))
      .map(name => path.join(storage, name, 'stash', original.data.sourceHash)).filter(dir => fs.existsSync(dir))
      .map(dir => papers.read(dir));
    expect(imported).not.toHaveLength(0);
    for (const paper of imported) {
      expect(papers.loadSummary({ ...paper, document: 'translation' }).parts.overview).toBe('번역본에 저장한 요약');
    }
    expect(await frames(restored).locator('body').evaluate((_node, key) => JSON.parse(localStorage.getItem(key))[0].id, key)).toBe('interpret-note');
    await restored.click('.explanation-legacy');
    await expect(frames(restored).locator('#reader .cover h1')).toBeVisible();
    expect(await frames(restored).locator('body').evaluate((_node, key) => JSON.parse(localStorage.getItem(key))[0].id, key)).toBe('web-note');
    await restored.click('#btn-layout-compare');
    await expect(restored.locator('.pdf-pane[data-side=left] .wc-mark-highlight')).toHaveCount(1);
    await expect(restored.locator('.pdf-pane[data-side=right] .wc-mark-underline')).toHaveCount(1);
    expect(fixture.calls()).toHaveLength(1);
    expect(fixture.translations()).toHaveLength(0);
  } finally {
    if (app) await app.close();
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});
