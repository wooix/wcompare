const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { explanationFixture, saveLegacyReader } = require('../helpers/explanationFixture');

test('reader divider and clicked highlight work in both readers, including after reopening', async () => {
  test.setTimeout(90000);
  const fixture = explanationFixture();
  saveLegacyReader(fixture.input, path.join(fixture.cache, 'explanations')); // 예전 버전이 만든 웹 설명
  const profile = path.join(fixture.dir, 'profile');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ storageDir: fixture.cache }));
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const env = { ...fixture.env };
  if (executablePath) delete env.WCOMPARE_NODE;
  const launch = () => electron.launch({ executablePath, env,
    args:[...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), '--user-data-dir=' + profile, fixture.input] });
  let app = await launch();
  try {
    let win = await app.firstWindow();
    const panel = () => win.locator('.pdf-explanation');
    const split = () => win.getByRole('separator', { name:'PDF와 읽기 자료 너비 조절' });
    const frame = () => win.frameLocator('.pdf-explanation iframe');
    async function drag(dx) {
      const box = await split().boundingBox();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      await win.mouse.move(x, y); await win.mouse.down();
      await win.mouse.move(x + dx, y, {steps:6}); await win.mouse.up();
    }
    const count = () => frame().locator('body').evaluate(() => CSS.highlights.get('paper-saved')?.size || 0);
    const passage = () => frame().locator('#S1 p[data-trid]').first();
    await win.waitForSelector('.pdf-pane[data-side=left].loaded', { state: 'attached' });
    await win.click('#btn-layout-interpret');
    for (const kind of ['web','interpretation']) {
      await win.click('.explanation-legacy'); // 이전 웹 설명을 열고, 다시 누르면 논문해석으로 돌아온다
      if (kind === 'interpretation') await win.click('.explanation-generate');
      await expect(frame().locator(kind === 'web' ? '#reader .cover h1' : '.folio-bar')).toBeVisible({timeout:20000});
      if (kind === 'web') await frame().locator('.primary-button').click();
      else await win.locator('#chk-summary').check();
      const summary = win.locator('.pdf-summary');
      const oldSummaryWidth = kind === 'interpretation' ? (await summary.boundingBox()).width : 0;
      const width = (await panel().boundingBox()).width;
      const dx = kind === 'web' ? 75 : -65;
      await drag(dx);
      expect((await panel().boundingBox()).width).toBeCloseTo(width - dx, -1);
      if (kind === 'interpretation') {
        expect((await summary.boundingBox()).width).toBe(oldSummaryWidth);
        await win.locator('#chk-summary').uncheck();
      }
      const block = passage();
      // 장을 그리고 용어를 감싸는 일이 끝난 문단이어야 선택이 유지된다.
      await expect(block).toHaveClass(/\breading-block\b/, { timeout: 15000 });
      await expect(block).toHaveAttribute('data-terms-prepared', 'true');
      if (kind === 'interpretation') await expect(frame().locator('#reader')).toHaveAttribute('aria-busy', 'false');
      // 예전 화면은 부드럽게 스크롤하고, 스크롤하면 선택 도구를 닫는다 → 바로 옮기고 멈춘 뒤에 선택한다.
      await block.evaluate(async node => {
        node.scrollIntoView({ block: 'start', behavior: 'instant' });
        for (let still = 0, last = NaN; still < 10;) {
          await new Promise(requestAnimationFrame);
          const { top } = node.getBoundingClientRect();
          still = top === last ? still + 1 : 0;
          last = top;
        }
      });
      await expect(block).toBeInViewport();
      for (const start of [1, 9]) {
        await block.evaluate((el, start) => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let node;
          while ((node = walker.nextNode())) if (node.length >= 18 && !node.parentElement.closest('button')) break;
          const range = document.createRange();
          range.setStart(node,start); range.setEnd(node,start+4);
          getSelection().removeAllRanges(); getSelection().addRange(range);
        },start);
        await frame().locator('#save-highlight').click();
      }
      await expect.poll(count).toBe(2);
      // Click the actual painted glyph, not the enclosing paragraph or a button in the list.
      const [rect] = await frame().locator('body').evaluate(() => [...CSS.highlights.get('paper-saved')].map(range => {
        const box = range.getClientRects()[0]; return {x:box.x+box.width/2,y:box.y+box.height/2};
      }));
      const iframe = await win.locator('.pdf-explanation iframe').boundingBox();
      await win.mouse.click(iframe.x + rect.x, iframe.y + rect.y);
      const remove = frame().getByRole('button', { name:'하이라이트 삭제', exact:true });
      await expect(remove).toBeVisible();
      await remove.click();
      await expect.poll(count).toBe(1);
      await expect(frame().locator('#side-panel')).not.toBeVisible();
    }
    const share = await split().getAttribute('aria-valuenow');
    await app.close();
    app = await launch();
    win = await app.firstWindow();
    await expect(win.locator('#btn-layout-interpret')).toHaveClass(/\bon\b/, {timeout:15000});
    for (const kind of ['interpretation','web']) {
      if (kind === 'web') await win.click('.explanation-legacy');
      await expect(split()).toHaveAttribute('aria-valuenow', share);
      await expect(frame().locator(kind === 'web' ? '.mobile-library' : '.folio-bar')).toBeAttached({timeout:15000});
      await expect(passage()).toBeVisible({timeout:15000});
      await expect.poll(count).toBe(1);
    }
    expect(fixture.calls()).toHaveLength(1);
  } finally {
    await app.close();
    fs.rmSync(fixture.dir, {recursive:true, force:true});
  }
});
