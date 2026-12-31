// '브라우저에서 보기' — 실제 브라우저는 띄우지 않는다(WCOMPARE_BROWSER_FAKE로 main이 주소만 기록).
// 만들어진 페이지는 앱 권한이 없는 숨긴 Electron 창에서 file://로 열어 확인한다.
const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { explanationFixture, saveLegacyReader } = require('../helpers/explanationFixture');

test('saved readers open once in the browser as working offline pages, and only while shown', async () => {
  test.setTimeout(120000);
  const s = explanationFixture();
  saveLegacyReader(s.input, path.join(s.cache, 'explanations')); // 예전 버전이 만든 웹 설명
  const userData = path.join(s.dir, 'userData');
  fs.mkdirSync(userData);
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ storageDir: s.cache }));
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const env = { ...s.env, WCOMPARE_BROWSER_FAKE: '1' };
  if (executablePath) delete env.WCOMPARE_NODE;
  const app = await electron.launch({ executablePath, env,
    args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), `--user-data-dir=${userData}`, s.input] });
  try {
    const win = await app.firstWindow();
    await win.waitForSelector('.pdf-pane[data-side=left].loaded', { state: 'attached' });
    const button = win.locator('.explanation-browser');
    const status = win.locator('.explanation-status');
    const urls = () => app.evaluate(() => global.__wcBrowserUrls || []);
    const fake = value => app.evaluate((_electron, next) => { process.env.WCOMPARE_BROWSER_FAKE = next; }, value);

    async function checkPage(url, kind) {
      expect(url).toMatch(/^file:\/\/.*\/browser-readers\/[a-f0-9]{64}\/read-offline\.html$/);
      // 먼저 뜬 다른 창이 아니라, 이 주소를 실제로 불러온 창만 고른다.
      const opened = app.waitForEvent('window', page =>
        page.waitForURL(current => current.href.split('#')[0] === url).then(() => true, () => false));
      await app.evaluate(({ BrowserWindow }, address) => {
        const view = new BrowserWindow({ show: false, width: 1200, height: 800, webPreferences: { sandbox: true, contextIsolation: true } });
        view.loadURL(address);
      }, url);
      const page = await opened;
      try {
        await expect(page.locator('#reader h1')).toBeVisible({ timeout: 20000 });
        await expect(page.locator('#toc a[href="#S1"]')).toHaveCount(1);
        const state = await page.evaluate(async () => {
          const attempt = async address => { try { await fetch(address); return true; } catch { return false; } };
          await document.fonts.load("16px 'Noto Sans KR'", '가');
          const script = document.createElement('script');
          script.textContent = 'window.__injected = true';
          document.body.append(script);
          return { bridge: typeof window.wcompare, math: typeof window.PaperMath, file: await attempt('book.json'),
            injected: window.__injected === true, font: document.fonts.check("16px 'Noto Sans KR'", '가') };
        });
        expect(state).toEqual({ bridge: 'undefined', math: 'object', file: false, injected: false, font: true });
        if (kind === 'web') {
          await page.locator('.primary-button').click();
          const href = await page.locator('#original-pdf').getAttribute('href');
          expect(fs.existsSync(fileURLToPath(href.split('#')[0]))).toBe(true);
        } else {
          // 넓은 화면에서는 목차가 본문 옆에 있고, 접으면 본문이 넓어진다.
          await expect(page.locator('#sidebar')).toBeVisible();
          const width = () => page.locator('#reader').evaluate(node => node.getBoundingClientRect().width);
          const beside = await width();
          await page.locator('#outline-button').click();
          await expect(page.locator('#sidebar')).toBeHidden();
          expect(await width()).toBeGreaterThan(beside);
        }
        await expect(page.locator('#S1 p[data-trid]').first()).toBeVisible();
      } finally { await page.close(); }
    }

    await win.click('#btn-layout-interpret');
    await expect(status).toHaveText('저장된 논문해석이 없습니다.');
    await expect(button).toBeHidden();
    await win.click('.explanation-legacy');
    await expect(button).toBeVisible({ timeout: 20000 });
    await expect(win.locator('.explanation-generate')).toBeHidden(); // 예전 자료는 읽기만 한다

    await button.evaluate(node => { node.click(); node.click(); });
    await expect(status).toHaveText('기본 브라우저에서 열었습니다.', { timeout: 15000 });
    expect(await urls()).toHaveLength(1);
    await checkPage((await urls())[0], 'web');

    // 종류를 바꾸면 그 종류의 자료가 있을 때만 다시 나타난다.
    await win.click('.explanation-legacy');
    await expect(status).toHaveText('저장된 논문해석이 없습니다.');
    await expect(button).toBeHidden();
    await win.click('.explanation-generate');
    await expect(button).toBeVisible({ timeout: 20000 });
    await button.click();
    await expect(status).toHaveText('기본 브라우저에서 열었습니다.', { timeout: 15000 });
    const both = await urls();
    expect(both).toHaveLength(2);
    expect(both[1]).not.toBe(both[0]);
    await checkPage(both[1], 'interpretation');

    // 실패는 알리고, 다시 누를 수 있다.
    await fake('error');
    await button.click();
    await expect(status).toHaveText('기본 웹 브라우저를 열지 못했습니다. 다시 시도해 주세요.', { timeout: 15000 });
    await expect(button).toBeEnabled();
    await fake('1');

    // 렌더러가 고른 경로·종류나 화면과 다른 자료는 열지 않는다.
    const refused = await win.evaluate(async input => {
      const attempts = [['/etc/passwd', 'web', ''], [input, '../web', ''], [input, 'web', 'stale'], [input, 'web', undefined]];
      return Promise.all(attempts.map(args => window.wcompare.explanation.openBrowser(...args).then(() => false, () => true)));
    }, s.input);
    expect(refused).toEqual([true, true, true, true]);
    expect(await urls()).toHaveLength(2);

    // 좁은 폭에서 다시 생성하는 동안에도 버튼이 겹치거나 잘리지 않고, 보던 자료를 열 수 있다.
    await app.evaluate(() => { process.env.EXPLANATION_MODE = 'hang'; });
    await win.click('.explanation-generate');
    await expect(win.locator('.explanation-cancel')).toBeVisible();
    await win.locator('.pdf-explanation').evaluate(node => { node.style.flex = '0 0 260px'; });
    const layout = await win.locator('.explanation-header').evaluate(header => {
      const box = node => { const { left, right, top, bottom } = node.getBoundingClientRect(); return { left, right, top, bottom }; };
      return { header: box(header), buttons: [...header.querySelectorAll('button:not([hidden])')].map(box) };
    });
    expect(layout.buttons).toHaveLength(4); // 이전 웹 설명, 브라우저에서 보기, 다시 생성, 취소
    for (const [index, a] of layout.buttons.entries()) {
      expect(a.right).toBeGreaterThan(a.left);
      expect(a.left).toBeGreaterThanOrEqual(layout.header.left);
      expect(a.right).toBeLessThanOrEqual(layout.header.right);
      for (const b of layout.buttons.slice(index + 1)) {
        expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top).toBe(true);
      }
    }
    await button.click();
    await expect.poll(async () => (await urls()).length, { timeout: 15000 }).toBe(3);
    await win.click('.explanation-cancel');
    await expect(status).toContainText('취소');
    await expect(button).toBeEnabled();
  } finally {
    await app.close();
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});
