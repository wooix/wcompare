const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const { explanationFixture } = require('../helpers/explanationFixture');
const { makePdf } = require('../helpers/makePdf');
const MAIN = path.resolve(__dirname, '../../src/main/main.js');
const L = '.pdf-pane[data-side=left]';
const R = '.pdf-pane[data-side=right]';

async function launch(s, mode, files = [s.input, s.translated]) {
  const userData = path.join(s.dir, 'userData');
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ storageDir: s.cache }));
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const env = { ...s.env, EXPLANATION_MODE: mode || '' };
  if (executablePath) delete env.WCOMPARE_NODE;
  const app = await electron.launch({ executablePath,
    args: [...(executablePath ? [] : [MAIN]), `--user-data-dir=${userData}`, ...files], env });
  const win = await app.firstWindow();
  await win.waitForSelector(`${files.length > 1 ? R : L}.loaded`, { state: 'attached' });
  return { app, win };
}
const textSize = frame => frame.locator('body').evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--text-size'));

test('compare/interpretation and optional summary retain the document pair and the reader', async () => {
  const s = explanationFixture();
  const { app, win } = await launch(s);
  let closed = false;
  try {
    await expect(win.locator(L)).toBeVisible();
    await expect(win.locator(R)).toBeVisible();
    await win.locator('#chk-summary').check();
    await expect(win.locator('.pdf-summary')).toBeVisible();
    await win.click('#btn-layout-interpret');
    await expect(win.locator(L)).toBeVisible();
    await expect(win.locator(R)).toBeHidden();
    await expect(win.locator('.explanation-generate')).toBeEnabled();
    await expect(win.locator('.explanation-legacy')).toBeHidden(); // 예전 웹 설명이 없는 논문
    expect(s.calls()).toHaveLength(0);
    await win.click('.explanation-generate');
    const frame = win.frameLocator('.pdf-explanation iframe');
    await expect(frame.locator('#reader h1')).toBeVisible({ timeout: 20000 });
    expect(await frame.locator('body').evaluate(() => typeof window.wcompare)).toBe('undefined');
    await frame.locator('#font-up').click();
    const font = await textSize(frame);
    expect(font).toBe('20px');
    await win.click('#btn-switch');
    await expect(win.locator(R)).toBeVisible();
    await expect(win.locator(L)).toBeHidden();
    await expect(win.locator('.pdf-summary')).toBeVisible();
    await win.locator('#chk-summary').uncheck();
    await expect(win.locator('.pdf-summary')).toBeHidden();
    await win.click('#btn-layout-compare');
    await expect(win.locator(L)).toBeVisible();
    await expect(win.locator(R)).toBeVisible();
    await win.click('#btn-layout-interpret');
    await expect(frame.locator('#reader h1')).toBeVisible();
    expect(s.calls()).toHaveLength(1);
    expect(s.translations()).toHaveLength(0); // 열려 있던 번역본을 본문으로 쓴다
    await frame.locator('details.original footer a').first().evaluate(link => link.click());
    await expect(win.locator(L)).toBeVisible();
    await win.click('#btn-switch');
    expect(await textSize(frame)).toBe(font);
    await win.screenshot({ path: path.join(s.dir, 'explanation.png') });
    await app.close();
    closed = true;
    const again = await launch(s);
    try {
      // 마지막에 보던 논문해석이 다시 누르지 않아도 돌아온다.
      await expect(again.win.locator('#btn-layout-interpret')).toHaveClass(/\bon\b/);
      await expect(again.win.locator('.pdf-explanation')).toBeVisible();
      const restored = again.win.frameLocator('.pdf-explanation iframe');
      await expect(restored.locator('#reader h1')).toBeVisible({ timeout: 15000 });
      expect(await textSize(restored)).toBe(font);
      expect(s.calls()).toHaveLength(1);
      await expect(again.win.locator(R)).toBeVisible();
      await expect(again.win.locator('.pdf-summary')).toBeHidden();
    } finally { await again.app.close(); }
  } finally { if (!closed) await app.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('interpretation and compare share one translation, whichever asks first', async () => {
  test.setTimeout(60000);
  const s = explanationFixture();
  fs.rmSync(s.translated); // 번역본이 없는 논문
  s.env.TRANSLATION_DELAY_MS = '2500';
  const { app, win } = await launch(s, '', [s.input]);
  try {
    await win.click('#btn-layout-interpret');
    expect(s.translations()).toHaveLength(0);
    await win.click('.explanation-generate');
    await expect.poll(() => s.translations().length).toBe(1);
    expect(s.calls()).toHaveLength(0); // 해설은 번역이 끝난 뒤에 쓴다
    await win.click('#btn-layout-compare'); // 진행 중인 번역에 합류한다
    await win.waitForSelector(`${R} canvas`, { timeout: 20000 });
    await expect.poll(() => s.calls().length, { timeout: 20000 }).toBe(1);
    await win.click('#btn-layout-interpret');
    const frame = win.frameLocator('.pdf-explanation iframe');
    await expect(frame.locator('#reader h1')).toBeVisible({ timeout: 20000 });
    // 본문은 번역 PDF의 글자 그대로다.
    await expect(frame.locator('#S1 p[data-trid]').first()).toContainText('Line 1 of page 1 lorem ipsum');
    const body = await frame.locator('#reader').evaluate(node => {
      const copy = node.cloneNode(true);
      for (const original of copy.querySelectorAll('details.original')) original.remove();
      return copy.textContent;
    });
    expect(body).toContain('Line 15 of page 1 lorem ipsum');
    expect(body).not.toContain('Line 16 of page 1'); // 원문에만 있는 줄은 번역 본문에 없다
    const original = frame.locator('#S1 details.original').first();
    await expect(original).not.toHaveAttribute('open'); // 접힌 원문에는 그 줄이 있다
    await expect(original.locator('.original-inline')).toBeHidden();
    await expect(original.locator('.original-inline')).toContainText('Line 16 of page 1');
    expect(s.translations()).toHaveLength(1);
    expect(s.calls()).toHaveLength(1);
  } finally { await app.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('the compare menu translates a lone original, like the toolbar', async () => {
  const s = explanationFixture();
  fs.rmSync(s.translated);
  const { app, win } = await launch(s, '', [s.input]);
  try {
    await expect(win.locator('#btn-translate')).toBeEnabled();
    expect(s.translations()).toHaveLength(0);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('menu:layout-compare'));
    await win.waitForSelector(`${R} canvas`, { timeout: 20000 });
    await expect(win.locator('#btn-layout-compare')).toHaveClass(/\bon\b/);
    expect(s.translations()).toHaveLength(1);
  } finally { await app.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('a forced new translation marks the open interpretation as outdated without regenerating it', async () => {
  test.setTimeout(60000);
  const s = explanationFixture();
  const { app, win } = await launch(s);
  try {
    await win.click('#btn-layout-interpret');
    await win.click('.explanation-generate');
    const status = win.locator('.explanation-status');
    await expect(status).toHaveText('저장된 논문해석', { timeout: 20000 });
    await win.click('#btn-layout-compare');
    await win.click(`${R} .pdf-close`);
    fs.writeFileSync(s.env.TRANSLATION_FIXTURE, makePdf(3, { lines: 12 }));
    await win.click('#btn-translate', { modifiers: ['Alt'] });
    await expect.poll(() => s.translations().length).toBe(1);
    await win.waitForSelector(`${R} canvas`, { timeout: 20000 });
    await win.click('#btn-layout-interpret');
    await expect(status).toContainText('이전 번역본으로 만든 논문해석');
    await expect(win.frameLocator('.pdf-explanation iframe').locator('#reader h1')).toBeVisible();
    await expect(win.locator('.explanation-generate')).toHaveText('다시 생성');
    expect(s.calls()).toHaveLength(1);
  } finally { await app.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('a long inline formula scrolls by itself, and a numbered title is not numbered twice', async () => {
  const s = explanationFixture();
  s.env.EXPLANATION_TITLE = '1. Introduction';
  const long = Array.from({ length: 60 }, (_, i) => `x_{${i}}`).join('+');
  s.env.EXPLANATION_NOTES = JSON.stringify([`<p>긴 식 $${long}$ 다음의 짧은 식 $y_1$ 입니다.</p>`]);
  const { app, win } = await launch(s);
  try {
    await win.click('#btn-layout-interpret');
    await win.click('.explanation-generate');
    const frame = win.frameLocator('.pdf-explanation iframe');
    await expect(frame.locator('#reader')).toHaveAttribute('aria-busy', 'false', { timeout: 20000 });
    await expect(frame.locator('#toc a[href="#S1"] .tree-number')).toHaveText('');
    await expect(frame.locator('#toc a[href="#S1"] .toc-label')).toHaveText('1. Introduction');
    await expect(frame.locator('#toc a[href="#S2"] .tree-number')).toHaveText('02');
    const formulas = frame.locator('#S1 .paper-math');
    await expect(formulas).toHaveCount(2);
    for (const width of [390, 800]) {
      await win.locator('.pdf-explanation').evaluate((node, next) => { node.style.flex = `0 0 ${next}px`; }, width);
      await expect.poll(() => frame.locator('body').evaluate(() => innerWidth)).toBeLessThanOrEqual(width);
      await expect(formulas.first()).toHaveClass(/\bmath-scroll\b/);
      await expect(formulas.last()).not.toHaveClass(/\bmath-scroll\b/);
      await expect.poll(() => frame.locator('body').evaluate(() =>
        document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      const hidden = await formulas.first().evaluate(node => {
        node.scrollLeft = node.scrollWidth;
        return node.querySelector('math').getBoundingClientRect().right - node.getBoundingClientRect().right;
      });
      expect(hidden).toBeLessThanOrEqual(1.5); // 끝까지 밀어 볼 수 있다
    }
  } finally { await app.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('a failed translation stops before the commentary, and a retry continues', async () => {
  const s = explanationFixture();
  fs.rmSync(s.translated);
  s.env.TRANSLATION_MODE = 'error';
  const { app, win } = await launch(s, '', [s.input]);
  try {
    await win.click('#btn-layout-interpret');
    await win.click('.explanation-generate');
    await expect(win.locator('.explanation-status')).toContainText('번역본을 만들지 못해', { timeout: 15000 });
    expect(s.calls()).toHaveLength(0);
    await app.evaluate(() => { process.env.TRANSLATION_MODE = ''; });
    await win.click('.explanation-generate');
    await expect(win.frameLocator('.pdf-explanation iframe').locator('#reader h1')).toBeVisible({ timeout: 20000 });
    expect(s.calls()).toHaveLength(1);
  } finally { await app.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('the outline is a side tree that folds into a drawer, and the three kinds of notes differ in colour', async () => {
  const s = explanationFixture();
  const { app, win } = await launch(s);
  try {
    await win.click('#btn-layout-interpret');
    await win.click('.explanation-generate');
    const frame = win.frameLocator('.pdf-explanation iframe');
    await expect(frame.locator('#reader')).toHaveAttribute('aria-busy', 'false', { timeout: 20000 });
    const colours = () => frame.locator('body').evaluate(() => ['.thesis-note', '.recap-note', '.ai-block:not(.thesis-note)']
      .map(selector => getComputedStyle(document.querySelector(selector)).backgroundColor));
    expect(new Set(await colours()).size).toBe(3);
    await frame.locator('body').evaluate(() => document.documentElement.classList.add('dark'));
    expect(new Set(await colours()).size).toBe(3);
    await frame.locator('body').evaluate(() => document.documentElement.classList.remove('dark'));

    const button = frame.locator('#outline-button');
    const sidebar = frame.locator('#sidebar');
    const width = value => win.locator('.pdf-explanation').evaluate((node, next) => { node.style.flex = `0 0 ${next}px`; }, value);
    await width(480);
    await expect(sidebar).toBeHidden();
    await button.click();
    await expect(sidebar).toBeVisible();
    await expect(button).toHaveAttribute('aria-expanded', 'true');
    await frame.locator('#toc-collapse').click();
    await expect(frame.locator('#toc a[href="#S1.1"]')).toBeHidden();
    await frame.locator('#toc-expand').click();
    await expect(frame.locator('#toc a[href="#S1.1"]')).toBeVisible();
    await frame.locator('#toc a[href="#S1"]').press('Escape');
    await expect(sidebar).toBeHidden();
    await expect(button).toBeFocused();
    await button.click();
    await frame.locator('#toc a[href="#S1"]').click();
    await expect(sidebar).toBeHidden(); // 고르면 닫힌다
    await expect(frame.locator('#toc a[href="#S1"]')).toHaveAttribute('aria-current', 'location');
    await frame.locator('#S1 .read-mark').click();
    await expect(frame.locator('#read-count')).toHaveText('읽은 장 1 / 2');
  } finally { await app.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('generation can be canceled and retried, and the frame cannot read arbitrary app files', async () => {
  const s = explanationFixture();
  const { app, win } = await launch(s, 'hang');
  try {
    await win.click('#btn-layout-interpret');
    await win.click('.explanation-generate');
    await expect.poll(() => s.calls().length, { timeout: 20000 }).toBe(1);
    await win.click('.explanation-cancel');
    await expect(win.locator('.explanation-status')).toContainText('취소');
    await app.evaluate(() => { process.env.EXPLANATION_MODE = ''; });
    await win.click('.explanation-generate');
    const frame = win.frameLocator('.pdf-explanation iframe');
    await expect(frame.locator('#reader h1')).toBeVisible({ timeout: 20000 });
    const response = await frame.locator('body').evaluate(async () => (await fetch('/%2e%2e%2fpackage.json')).status);
    expect(response).toBe(404);
  } finally { await app.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('reader terminology, highlights, source comparison and reading position survive reopening', async () => {
  const s = explanationFixture();
  const { app, win } = await launch(s);
  try {
    await win.click('#btn-layout-interpret');
    await win.click('.explanation-generate');
    const frame = win.frameLocator('.pdf-explanation iframe');
    const passage = frame.locator('#S1 p[data-trid]').first();
    await expect(frame.locator('#reader')).toHaveAttribute('aria-busy', 'false', { timeout: 20000 });
    await expect(passage).toBeVisible();
    await frame.locator('#tools-button').click();
    await frame.locator('#tools [data-panel="terminology"]').click();
    await frame.locator('#term-search').fill('Queue');
    await frame.locator('[data-term-row="queue"] [data-term-toggle]').click();
    await expect(frame.locator('#reader .term-gloss[data-term-key="queue"]:not([hidden])')).toHaveCount(0);
    await frame.locator('[data-term-tab="removed"]').click();
    await frame.locator('[data-term-row="queue"] [data-term-toggle]').click();
    await frame.locator('#side-panel [data-close]').first().click();
    await frame.locator('#tools-button').click();
    await frame.locator('#original-toggle').click();
    await expect(frame.locator('.original-inline').first()).toBeVisible();
    await frame.locator('#tools-button').click();
    await frame.locator('#original-toggle').click();
    await passage.scrollIntoViewIfNeeded();
    await passage.evaluate(parent => {
      const node = document.createTreeWalker(parent, NodeFilter.SHOW_TEXT).nextNode();
      const range = document.createRange();
      range.setStart(node, 0); range.setEnd(node, Math.min(node.length, 5));
      getSelection().removeAllRanges(); getSelection().addRange(range);
    });
    await frame.locator('#save-highlight').click();
    const count = () => frame.locator('body').evaluate(() => CSS.highlights.get('paper-saved')?.size || 0);
    await expect.poll(count).toBeGreaterThan(0);
    await frame.locator('body').evaluate(() => window.dispatchEvent(new Event('pagehide')));
    const iframe = await win.locator('.pdf-explanation iframe').elementHandle();
    const embedded = await iframe.contentFrame();
    await embedded.goto(embedded.url());
    await expect(passage).toBeVisible();
    await expect.poll(count).toBeGreaterThan(0);
    expect(s.calls()).toHaveLength(1);
  } finally { await app.close(); fs.rmSync(s.dir, { recursive: true, force: true }); }
});

test('opening PDFs, changing modes and restarting never start a translation or generation', async () => {
  const s = explanationFixture();
  let app;
  try {
    let session = await launch(s, 'hang');
    app = session.app;
    await session.win.click('#btn-layout-interpret');
    await expect(session.win.locator('.explanation-generate')).toBeEnabled();
    await expect(session.win.locator('.explanation-status')).toHaveText('저장된 논문해석이 없습니다.');
    expect(s.calls()).toHaveLength(0);
    await session.win.click('#btn-layout-compare');
    await session.win.click('#btn-layout-interpret');
    await expect(session.win.locator('.explanation-generate')).toBeEnabled();
    expect(s.calls()).toHaveLength(0);
    await app.close();
    app = null;
    session = await launch(s, 'hang');
    app = session.app;
    await expect(session.win.locator('#btn-layout-interpret')).toHaveClass(/\bon\b/);
    await expect(session.win.locator('.pdf-explanation')).toBeVisible();
    await expect(session.win.locator('.explanation-generate')).toBeEnabled();
    await expect(session.win.locator('.explanation-status')).toHaveText('저장된 논문해석이 없습니다.');
    expect(s.calls()).toHaveLength(0);
    expect(s.translations()).toHaveLength(0);
  } finally {
    if (app) await app.close();
    fs.rmSync(s.dir, { recursive: true, force: true });
  }
});
