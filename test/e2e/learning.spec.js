const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { explanationFixture } = require('../helpers/explanationFixture');
const { makePdf } = require('../helpers/makePdf');
const MAIN = path.resolve(__dirname, '../../src/main/main.js');

test('한눈에에서 옆에 연 다른 논문은 번역본으로 치지 않는다', async () => {
  const s = explanationFixture();
  const userData = path.join(s.dir, 'userData');
  const other = path.join(s.dir, 'another.pdf');
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ storageDir: s.cache }));
  fs.writeFileSync(other, makePdf(2, { lines: 7 }));
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${userData}`, s.input, other], env: s.env });
  try {
    const win = await app.firstWindow();
    await win.waitForSelector('.pdf-pane[data-side=right].loaded', { state: 'attached' });
    await win.click('#btn-layout-learn');
    await expect(win.locator('.learning-panel')).toBeVisible();
    await expect(win.locator('#btn-switch')).toBeDisabled();
    await win.click('#btn-layout-interpret');
    await expect(win.locator('#btn-switch')).toBeEnabled(); // 다른 보기의 전환은 그대로다
  } finally { await app.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('두 번째 PDF가 열리는 동안에는 ⇄가 잠기고, 다 열리면 저절로 풀린다', async () => {
  const s = explanationFixture();
  const userData = path.join(s.dir, 'userData');
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ storageDir: s.cache }));
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${userData}`, s.input], env: s.env });
  try {
    const win = await app.firstWindow();
    const button = win.locator('#btn-switch');
    await win.waitForSelector('.pdf-pane[data-side=left].loaded', { state: 'attached' });
    // MCP set_view로 보기만 바꾼다. 대조 버튼과 메뉴는 번역본이 없으면 번역까지 시작한다.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents
      .send('control:request', { id: 'view-only', action: 'view', params: { layout: 'compare' } }));
    await expect(win.locator('#btn-layout-compare')).toHaveClass(/\bon\b/);
    await expect(button).toBeEnabled();
    expect(s.translations()).toHaveLength(0);
    // 다음 PDF 읽기를 붙잡아 "여는 중"을 길게 만든다
    await app.evaluate(({ ipcMain, BrowserWindow }, file) => {
      const read = ipcMain._invokeHandlers.get('file:readBytes');
      ipcMain.removeHandler('file:readBytes');
      ipcMain.handle('file:readBytes', async (...args) => {
        await new Promise(resolve => { globalThis.releaseRead = resolve; });
        return read(...args);
      });
      BrowserWindow.getAllWindows()[0].webContents.send('open-files', [file]);
    }, s.translated);
    await expect.poll(() => app.evaluate(() => typeof globalThis.releaseRead)).toBe('function');
    await expect(button).toBeDisabled();
    await app.evaluate(() => globalThis.releaseRead());
    await win.waitForSelector('.pdf-pane[data-side=right].loaded', { state: 'attached' });
    await expect(button).toBeEnabled();
    await win.click('#btn-layout-learn');
    await expect(win.locator('.pdf-pane[data-side=left]')).toBeVisible();
    await win.click('#btn-switch');
    await expect(win.locator('.pdf-pane[data-side=right]')).toBeVisible();
  } finally { await app.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

// 실제 논문 PDF는 저장소에 넣지 않는다. 여기서는 지원하지 않는 논문의 안내와 전환만 확인한다.
test('한눈에는 따로 켜고 끄며, 자료가 없는 논문에는 안내만 보인다', async () => {
  const s = explanationFixture();
  const userData = path.join(s.dir, 'userData');
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ storageDir: s.cache }));
  const app = await electron.launch({ args: [MAIN, `--user-data-dir=${userData}`, s.input, s.translated], env: s.env });
  try {
    const win = await app.firstWindow();
    await win.waitForSelector('.pdf-pane[data-side=right].loaded', { state: 'attached' });
    expect(await win.evaluate(() => [...document.querySelectorAll('[id^="btn-layout-"], #btn-video')].map(button => button.textContent.trim())))
      .toEqual(['원문', '한눈에', '대조', '논문해석', '동영상']);
    await expect(win.locator('.learning-panel')).toBeHidden();

    // 대조는 배치 버튼까지 보이는 가장 긴 툴바다. 1280 이상에서는 가로 스크롤 없이 모두 보인다.
    await expect(win.locator('#btn-layout-compare')).toHaveClass(/\bon\b/);
    for (const width of [1280, 1321, 1366, 1440, 1541, 1600, 1761]) {
      const actual = await app.evaluate(({ BrowserWindow }, value) => {
        const window = BrowserWindow.getAllWindows()[0];
        window.setContentSize(value, 924);
        return window.getContentSize()[0];
      }, width);
      await expect.poll(() => win.evaluate(() => innerWidth)).toBe(actual);
      await expect.poll(() => win.evaluate(() => {
        const toolbar = document.getElementById('toolbar');
        return toolbar.scrollWidth - toolbar.clientWidth;
      }), { message: `창 폭 ${width}` }).toBeLessThanOrEqual(0);
    }

    await win.click('#btn-layout-learn');
    await expect(win.locator('.learning-panel')).toContainText('이 논문의 학습 자료는 아직 없습니다');
    await expect(win.locator('.pdf-pane[data-side=left]')).toBeVisible();
    await expect(win.locator('.pdf-pane[data-side=right]')).toBeHidden();
    await expect(win.locator('.pdf-explanation')).toBeHidden();
    expect(s.calls()).toHaveLength(0);

    // 같은 논문의 번역본이 열려 있으므로 ⇄로 오간다. 읽던 쪽이 이어지고 학습 패널은 그대로다.
    const left = win.locator('.pdf-pane[data-side=left]');
    const right = win.locator('.pdf-pane[data-side=right]');
    await left.locator('.pdf-container').evaluate(el => { el.scrollTop = el.querySelector('.page[data-page-number="3"]').offsetTop; });
    await expect(win.locator('#pdf-page')).toHaveValue('3');
    await expect(win.locator('#btn-switch')).toBeEnabled();
    await win.click('#btn-switch');
    await expect(right).toBeVisible();
    await expect(left).toBeHidden();
    await expect(win.locator('.learning-panel')).toBeVisible();
    await expect(win.locator('#pdf-page')).toHaveValue('3');
    await win.click('#btn-switch');
    await expect(left).toBeVisible();
    await expect(right).toBeHidden();
    await expect(win.locator('#pdf-page')).toHaveValue('3');

    await win.click('#btn-layout-interpret');
    await expect(win.locator('.pdf-explanation')).toBeVisible();
    await expect(win.locator('.learning-panel')).toBeHidden();
    await win.click('#btn-layout-learn');
    await win.click('#btn-layout-learn');
    await expect(win.locator('#btn-layout-original')).toHaveClass(/\bon\b/);
    await expect(win.locator('.learning-panel')).toBeHidden();
  } finally { await app.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});
