const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { makePdf } = require('../helpers/makePdf');
const projects = require('../../src/main/paperProjects');
const links = require('../../src/main/pdfTranslationLinks');

test('translated text owns its link, paired highlights and underlines follow the source sentence after reopening', async () => {
  test.skip(!links.supported, 'PDF runtime is bundled in the Apple Silicon build');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-sentence-test-'));
  const storage = path.join(dir, 'papers');
  const user = path.join(dir, 'profile');
  fs.mkdirSync(user);
  const original = path.join(dir, 'paper.pdf');
  fs.writeFileSync(original, makePdf(4, { linkTo: 4, linkText: 'Source text.' }));
  const paper = projects.ensure(storage, original);
  fs.writeFileSync(paper.translation, makePdf(4, { linkTo: 4, linkText: 'Target text.', linkX: 105, linkOffset: 202 }));
  const report = await links.repairFile(paper, paper.translation, { hints: [{ page: 1, link: 1, text: 'Target text.' }] });
  expect(report.moved).toBe(1);
  links.saveReport(paper, report);
  links.writeJson(path.join(paper.aiDir, 'sentence-pairs.json'), {
    sourceHash: paper.data.sourceHash, outputHash: report.outputHash,
    pairs: [{ sourcePage: 1, source: 'Source text.', translationPage: 1, translation: 'Target text.' }],
  });
  fs.writeFileSync(path.join(user, 'settings.json'), JSON.stringify({ storageDir: storage }));
  const launch = () => electron.launch({
    args: [path.resolve(__dirname, '../../src/main/main.js'), '--user-data-dir=' + user, paper.source, paper.translation],
    env: { ...process.env, WCOMPARE_STORAGE_DIR: storage },
  });
  let app;
  try {
    app = await launch();
    let win = await app.firstWindow();
    const pane = side => `.pdf-pane[data-side=${side}]`;
    const translated = win.locator(pane('right') + ' .textLayer span').filter({ hasText: 'Target text.' }).first();
    const source = win.locator(pane('left') + ' .textLayer span').filter({ hasText: 'Source text.' }).first();
    await expect(translated).toBeVisible();
    const link = win.locator(pane('right') + ' .linkAnnotation a').first();
    const bbox = await translated.boundingBox();
    const hit = await link.boundingBox();
    expect(hit.x + hit.width/2).toBeGreaterThan(bbox.x);
    expect(hit.x + hit.width/2).toBeLessThan(bbox.x + bbox.width);
    await win.mouse.click(hit.x + hit.width/2, hit.y + hit.height/2);
    await expect(win.locator('#pdf-status')).toContainText('R 4/4');
    await win.click('#btn-back');
    for (const [kind,key] of [['highlight','H'],['underline','U']]) {
      await translated.evaluate(span => {
        const range = document.createRange();
        range.setStart(span.firstChild, 0);
        range.setEnd(span.firstChild, 6);
        const sel = getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      });
      await win.evaluate(key => window.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey: true, metaKey: true, ctrlKey: true, bubbles: true })), key);
      const mirror = win.locator(pane('left') + ' .wc-mark-' + kind).first();
      await expect(mirror).toBeVisible();
      const mark = await mirror.boundingBox();
      const text = await source.boundingBox();
      expect(Math.abs(mark.x-text.x)).toBeLessThan(5);
      expect(Math.abs(mark.width-text.width)).toBeLessThan(6);
      await expect(win.locator(pane('right') + ' .wc-mark-' + kind)).toHaveCount(1);
    }
    await expect.poll(() => fs.existsSync(path.join(paper.root, 'annotations/translation.json'))).toBe(true);
    await app.close();
    app = await launch();
    win = await app.firstWindow();
    await expect(win.locator(pane('left') + ' .wc-mark-underline')).toHaveCount(1);
    await expect(win.locator(pane('right') + ' .wc-mark-underline')).toHaveCount(1);
    const mirror = win.locator(pane('left') + ' .wc-mark-highlight').first();
    const id = await mirror.getAttribute('data-id');
    await win.evaluate(([file,id]) => window.wcompare.markers.unlink(file,id), [paper.source,id]);
    await expect(win.locator(pane('left') + ' .wc-mark-highlight')).toHaveCount(0);
    await expect(win.locator(pane('right') + ' .wc-mark-highlight')).toHaveCount(0);
    await expect(win.locator(pane('right') + ' .wc-mark-underline')).toHaveCount(1);
  } finally {
    await app?.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
