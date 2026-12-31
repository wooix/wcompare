const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { explanationFixture } = require('../helpers/explanationFixture');
const summaries = require('../../src/main/summaryStore');

test('a saved paper project reopens source, translation, explanation and summary without the input files or AI executable', async () => {
  const fixture = explanationFixture();
  const profile = path.join(fixture.dir, 'profile');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ workspaceDir: fixture.cache, storageDir:fixture.cache+'-local' }));
  summaries.save(path.join(fixture.cache+'-local', 'summaries'), fs.realpathSync(fixture.input), { overview: '이전에 저장한 요약' }, {});
  const legacyTranslation = path.join(fixture.dir, 'legacy', 'paper.ko.pdf');
  fs.mkdirSync(path.dirname(legacyTranslation));
  fs.renameSync(fixture.translated, legacyTranslation);
  const launch = files => {
    const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
    const env = { ...fixture.env };
    if (executablePath) delete env.WCOMPARE_NODE;
    return electron.launch({ executablePath,
      args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), `--user-data-dir=${profile}`, ...files], env });
  };
  let app = await launch([fixture.input, legacyTranslation]);
  try {
    let win = await app.firstWindow();
    await win.waitForSelector('.pdf-pane[data-side=left] canvas');
    await win.waitForSelector('.pdf-pane[data-side=right] canvas');
    await app.evaluate(({ shell, BrowserWindow }) => {
      global.projectRevealed = null;
      shell.showItemInFolder = path => { global.projectRevealed = path; };
      BrowserWindow.getAllWindows()[0].webContents.send('menu:project-reveal');
    });
    await expect.poll(() => app.evaluate(() => global.projectRevealed)).toMatch(/\.wcproj$/);
    await win.click('#btn-layout-interpret');
    await win.click('.explanation-generate');
    await expect(win.frameLocator('.pdf-explanation iframe').locator('#reader h1')).toBeVisible({ timeout: 20000 });
    await win.locator('#chk-summary').check();
    await expect(win.locator('.sum-pane[data-kind=overview]')).toContainText('이전에 저장한 요약');
    expect(fixture.calls()).toHaveLength(1);
    await app.close();
    app = null;
    fs.unlinkSync(fixture.input);
    fs.unlinkSync(legacyTranslation);
    fs.unlinkSync(fixture.env.WCOMPARE_CODEX);
    app = await launch([]);
    win = await app.firstWindow();
    await win.waitForFunction(() => !!window.wcompare);
    await win.evaluate(async () => {
      const projects = await window.wcompare.project.recents();
      await window.wcompare.project.openRecent(projects[0].id);
    });
    // 마지막 배치('논문해석' + 요약)가 자동 복원된다 — 버튼을 누르지 않는다.
    await expect(win.locator('#btn-layout-interpret')).toHaveClass(/\bon\b/);
    await expect(win.locator('#chk-summary')).toBeChecked();
    await expect(win.locator('.pdf-pane[data-side=right]')).toHaveClass(/loaded/);
    await expect(win.frameLocator('.pdf-explanation iframe').locator('#reader h1')).toBeVisible();
    await expect(win.locator('.sum-pane[data-kind=overview]')).toContainText('이전에 저장한 요약');
    await win.click('#btn-layout-compare');
    await expect(win.locator('.pdf-pane[data-side=left] canvas').first()).toBeVisible();
    await expect(win.locator('.pdf-pane[data-side=right] canvas').first()).toBeVisible();
    expect(fixture.calls()).toHaveLength(1);
    expect(fixture.translations()).toHaveLength(0); // 이미 있던 번역본을 쓴다
  } finally {
    if (app) await app.close();
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});
