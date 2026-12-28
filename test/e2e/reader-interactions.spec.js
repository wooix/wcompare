const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { explanationFixture } = require('../helpers/explanationFixture');

test('reader divider and clicked highlight work in both views, including after reopening', async () => {
  test.setTimeout(90000);
  const fixture = explanationFixture();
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
    for (const layout of ['explain','interpret']) {
      await win.click('#btn-layout-' + layout);
      await win.click('.explanation-generate');
      await expect(frame().locator('#reader h1')).toBeVisible({timeout:20000});
      if (layout === 'explain') await frame().locator('.primary-button').click();
      else await win.locator('#chk-summary').check();
      const summary = win.locator('.pdf-summary');
      const oldSummaryWidth = layout === 'interpret' ? (await summary.boundingBox()).width : 0;
      const width = (await panel().boundingBox()).width;
      const dx = layout === 'explain' ? 75 : -65;
      await drag(dx);
      expect((await panel().boundingBox()).width).toBeCloseTo(width - dx, -1);
      if (layout === 'interpret') {
        expect((await summary.boundingBox()).width).toBe(oldSummaryWidth);
        await win.locator('#chk-summary').uncheck();
      }
      const block = frame().locator('#S1-p01');
      await block.scrollIntoViewIfNeeded();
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
    await expect(win.locator('#btn-layout-original')).toHaveClass(/on/);
    for (const layout of ['interpret','explain']) {
      await win.click('#btn-layout-' + layout);
      await expect(split()).toHaveAttribute('aria-valuenow', share);
      await expect(frame().locator('#S1-p01')).toBeVisible({timeout:15000});
      await expect.poll(count).toBe(1);
    }
    expect(fixture.calls()).toHaveLength(2);
  } finally {
    await app.close();
    fs.rmSync(fixture.dir, {recursive:true, force:true});
  }
});
