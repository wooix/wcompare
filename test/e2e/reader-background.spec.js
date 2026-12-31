const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { explanationFixture } = require('../helpers/explanationFixture');
const { makePdf } = require('../helpers/makePdf');

test('reader generation continues through view switches and the active job can still be cancelled', async () => {
  test.setTimeout(90000);
  const fixture = explanationFixture();
  fs.rmSync(fixture.translated); // 번역부터 시작하는 논문
  const profile = path.join(fixture.dir, 'profile');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ workspaceDir: fixture.cache, storageDir:fixture.cache+'-local' }));
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const env = { ...fixture.env, EXPLANATION_DELAY_MS: '900', TRANSLATION_DELAY_MS: '900' };
  if (executablePath) delete env.WCOMPARE_NODE;
  const app = await electron.launch({ executablePath, env,
    args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), `--user-data-dir=${profile}`, fixture.input] });
  try {
    const win = await app.firstWindow();
    await win.waitForSelector('.pdf-pane[data-side=left] canvas');
    await win.click('#btn-layout-interpret');
    const generate = win.locator('.explanation-generate');
    const reader = win.frameLocator('.pdf-explanation iframe').locator('#reader h1');
    await expect(generate).toBeEnabled();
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
      document.querySelector('#btn-layout-learn').click();
    });
    await expect.poll(() => fixture.translations().length).toBe(1);
    await expect(generate).toBeDisabled();
    await expect(win.locator('.explanation-cancel')).toHaveAttribute('title', '논문해석 생성 취소');
    await win.click('#btn-layout-original'); // 번역 중에도, 해설 중에도 보기를 바꿀 수 있다
    await expect.poll(() => fixture.calls().length, { timeout: 20000 }).toBe(1);
    await win.click('#btn-layout-learn');
    await expect.poll(() => stored('interpretation.json').length, { timeout: 20000 }).toBeGreaterThan(0);
    const [interpretation] = stored('interpretation.json'); // 이 창의 프로젝트 폴더에 있는 파일
    await expect(generate).toBeEnabled();
    await win.click('#btn-layout-interpret');
    await expect(reader).toBeVisible();
    expect(fixture.calls()).toHaveLength(1);

    // 다시 생성해도 번역은 다시 하지 않는다. 취소하면 이전 결과가 남는다.
    const saved = fs.readFileSync(interpretation, 'utf8');
    await generate.click();
    await expect.poll(() => fixture.calls().length, { timeout: 20000 }).toBe(2);
    await win.click('#btn-layout-learn');
    await win.click('#btn-layout-interpret');
    await win.click('.explanation-cancel');
    await expect(generate).toBeEnabled();
    expect(fs.readFileSync(interpretation, 'utf8')).toBe(saved);
    await expect(reader).toBeVisible();
    expect(fixture.translations()).toHaveLength(1);

    await generate.click();
    await expect.poll(() => fixture.calls().length, { timeout: 20000 }).toBe(3);
    const other = path.join(fixture.dir, 'other.pdf');
    fs.writeFileSync(other, makePdf(2, { lines: 4 }));
    await app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, other);
    await win.click('#btn-open-left');
    await expect(generate).toBeEnabled();
    await expect(win.locator('.explanation-status')).toHaveText('저장된 논문해석이 없습니다.');
    expect(fs.readFileSync(interpretation, 'utf8')).toBe(saved);
  } finally {
    await app.close();
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});
