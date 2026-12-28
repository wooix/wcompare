const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { explanationFixture } = require('../helpers/explanationFixture');
const { makePdf } = require('../helpers/makePdf');

test('reader generation continues through view switches and the active job can still be cancelled', async () => {
  test.setTimeout(60000);
  const fixture = explanationFixture();
  const profile = path.join(fixture.dir, 'profile');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ workspaceDir: fixture.cache, storageDir:fixture.cache+'-local' }));
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const env = { ...fixture.env, EXPLANATION_DELAY_MS: '900' };
  if (executablePath) delete env.WCOMPARE_NODE;
  const app = await electron.launch({ executablePath, env,
    args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), `--user-data-dir=${profile}`, fixture.input] });
  try {
    const win = await app.firstWindow();
    await win.waitForSelector('.pdf-pane[data-side=left] canvas');
    await win.click('#btn-layout-interpret');
    await expect(win.locator('.explanation-generate')).toBeEnabled();
    const hash = crypto.createHash('sha256').update(fs.readFileSync(fixture.input)).digest('hex');
    // 생성한 자료는 작업 폴더의 프로젝트 폴더(<이름>.wcproj/stash/<해시>/ai)에 저장된다(여럿일 수 있다).
    const stored = (name) => {
      let entries = [];
      try { entries = fs.readdirSync(fixture.cache); } catch { /* 작업 폴더가 아직 없다 */ }
      return entries.filter(entry => entry.endsWith('.wcproj'))
        .map(entry => path.join(fixture.cache, entry, 'stash', hash, 'ai', name)).filter(file => fs.existsSync(file));
    };
    // Both clicks in one task cover the asynchronous page/outline collection phase.
    await win.evaluate(() => {
      document.querySelector('.explanation-generate').click();
      document.querySelector('#btn-layout-explain').click();
    });
    await expect.poll(() => fixture.calls().length).toBe(1);
    await expect(win.locator('.explanation-status')).toHaveText('논문 해석 생성 중…');
    await expect(win.locator('.explanation-generate')).toBeDisabled();
    await expect(win.locator('.explanation-cancel')).toHaveAttribute('title', '논문 해석 생성 취소');
    await expect.poll(() => stored('interpretation.json').length, { timeout: 20000 }).toBeGreaterThan(0);
    const [interpretation] = stored('interpretation.json'); // 이 창의 프로젝트 폴더에 있는 파일
    await expect(win.locator('.explanation-generate')).toBeEnabled();
    await expect(win.locator('.explanation-status')).toHaveText('논문 해석 생성 완료');
    await win.click('#btn-layout-interpret');
    await expect(win.frameLocator('.pdf-explanation iframe').locator('#reader h1')).toBeVisible();
    expect(fixture.calls()).toHaveLength(1);

    await win.click('#btn-layout-explain');
    await win.click('.explanation-generate');
    await expect.poll(() => fixture.calls().length).toBe(2);
    await win.click('#btn-layout-interpret');
    await expect(win.frameLocator('.pdf-explanation iframe').locator('#reader h1')).toBeVisible();
    await win.click('#btn-layout-explain');
    await expect(win.frameLocator('.pdf-explanation iframe').locator('#reader h1')).toBeVisible({ timeout: 20000 });
    await expect(win.locator('.explanation-generate')).toBeEnabled();
    expect(fs.existsSync(path.join(path.dirname(interpretation), 'explanation.json'))).toBe(true);
    expect(fixture.calls()).toHaveLength(2);

    const saved = fs.readFileSync(interpretation, 'utf8');
    await win.click('#btn-layout-interpret');
    await win.click('.explanation-generate');
    await expect.poll(() => fixture.calls().length).toBe(3);
    await win.click('#btn-layout-explain');
    await win.click('.explanation-cancel');
    await expect(win.locator('.explanation-generate')).toBeEnabled();
    expect(fs.readFileSync(interpretation, 'utf8')).toBe(saved);
    await win.click('#btn-layout-interpret');
    await expect(win.frameLocator('.pdf-explanation iframe').locator('#reader h1')).toBeVisible();
    expect(fixture.calls()).toHaveLength(3);

    await win.click('.explanation-generate');
    await expect.poll(() => fixture.calls().length).toBe(4);
    const other = path.join(fixture.dir, 'other.pdf');
    fs.writeFileSync(other, makePdf(2, { lines: 4 }));
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, other);
    await win.click('#btn-open-left');
    await expect(win.locator('.explanation-generate')).toBeEnabled();
    await expect(win.locator('.explanation-status')).toHaveText('저장된 논문 해석이 없습니다.');
    expect(fs.readFileSync(interpretation, 'utf8')).toBe(saved);
  } finally {
    await app.close();
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});
