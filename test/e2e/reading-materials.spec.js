const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { explanationFixture, saveLegacyReader } = require('../helpers/explanationFixture');

test('the editable prompt, both saved readers and a two-row toolbar survive reopening', async () => {
  test.setTimeout(90000);
  const fixture = explanationFixture();
  const math = '<p>$x_1^2$</p><p>$$\\frac{1}{T}\\sum_{t=1}^{T} p_t$$</p><pre><code>$code_1$</code></pre>';
  // 첫 해설 다음에 장의 논지를 되풀이하는 해설과 수식 해설을 붙인다.
  fixture.env.EXPLANATION_NOTES = JSON.stringify([
    '<p><strong>읽기 전 안내 · AI 보조 설명</strong><br>대기열이 왜 필요한지 묻는다. (원문 PDF 1쪽부터)</p>', math]);
  // 예전 버전이 만든 웹 설명
  saveLegacyReader(fixture.input, path.join(fixture.cache + '-local', 'explanations'), { edit: paper => {
    paper.chapters[0].blocks.push({ id: 'S1-typeset-math', type: 'html', origin: 'ai', html: math });
    return paper;
  } });
  const hash = crypto.createHash('sha256').update(fs.readFileSync(fixture.input)).digest('hex');
  const root = path.join(fixture.cache, 'stash', hash);
  fs.mkdirSync(path.join(root, 'ai'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ai', 'reader-supplement.json'), JSON.stringify({
    sourceHash: hash, title: '부가자료 · 위치 인코딩', html: '<p>자리 번호와 거리를 읽는 법.</p>',
  }));
  const profile = path.join(fixture.dir, 'profile');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ workspaceDir: fixture.cache, storageDir:fixture.cache+'-local' }));
  const launch = () => {
    const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
    const env = { ...fixture.env };
    if (executablePath) delete env.WCOMPARE_NODE;
    return electron.launch({ executablePath, env,
      args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), `--user-data-dir=${profile}`, fixture.input, fixture.translated] });
  };
  let app = await launch();
  try {
    let win = await app.firstWindow();
    await win.waitForSelector('.pdf-pane[data-side=right] canvas');
    await app.evaluate(() => {
      const cache = process.mainModule.require('module')._cache;
      const engine = Object.keys(cache).find(key => key.endsWith('/src/main/codexEngine.js'));
      cache[engine].exports.modelCatalog = async () => [];
    });
    await win.click('#btn-settings');
    await win.click('#set-tab-reading');
    expect(await win.locator('#set-reading-interpretation').inputValue()).toContain('순서');
    await expect(win.locator('#set-reading-web')).toHaveCount(0);
    await win.fill('#set-reading-interpretation', '원문 절 순서대로 수식의 의미를 풀어 주세요.');
    await win.click('#settings-close');
    await expect.poll(() => win.evaluate(async () => (await window.wcompare.settings.get()).explanationPrompts.interpretation))
      .toContain('원문 절 순서대로');

    for (const width of [1280, 1024]) {
      await app.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setSize(width, 800), width);
      const rows = await win.evaluate(() => {
        const header = document.querySelector('#workspace-header').getBoundingClientRect();
        const toolbar = document.querySelector('#toolbar').getBoundingClientRect();
        const controls = [...document.querySelectorAll('#pdf-controls button')]
          .filter(button => button.getClientRects().length)
          .map(button => button.getBoundingClientRect().top);
        const element = document.querySelector('#toolbar');
        return { header: header.height, toolbar: toolbar.height, width: element.clientWidth, contentWidth: element.scrollWidth,
          positions: [...new Set(controls.map(Math.round))] };
      });
      expect(rows.header).toBeLessThanOrEqual(55);
      expect(rows.toolbar, JSON.stringify(rows)).toBeLessThanOrEqual(64);
      expect(rows.positions).toHaveLength(1);
      if (width === 1280) expect(rows.contentWidth, JSON.stringify(rows)).toBeLessThanOrEqual(rows.width);
    }
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 800));
    const frame = () => win.frameLocator('.pdf-explanation iframe');
    const outlineTo = async id => {
      const button = frame().locator('#outline-button');
      if (await button.getAttribute('aria-expanded') === 'false') await button.click();
      await frame().locator(`#toc a[href="#${id}"]`).click();
    };
    await win.click('#btn-layout-interpret');
    await expect(win.locator('.explanation-generate')).toHaveText('논문해석 생성');
    await expect(win.locator('.pdf-explanation iframe')).toBeHidden();
    expect(fixture.calls()).toHaveLength(0);
    await win.click('.explanation-generate');
    await expect(frame().locator('#reader h1')).toBeVisible({ timeout: 20000 });
    await expect(frame().locator('#reader')).toHaveAttribute('aria-busy', 'false');
    await expect(frame().locator('.folio-bar')).toContainText('논문해석');
    await expect(frame().locator('#reader')).not.toContainText(/AI (?:해설|보조 설명)/);
    await expect(frame().locator('#S1 [data-read-id="guide-S1-intro"]')).toHaveCount(0);
    const intro = frame().locator('#S1 [data-read-alias="guide-S1-intro"]');
    await expect(intro).toContainText('읽기 전 안내');
    await expect(frame().locator('#S1 .thesis-note')).toHaveCount(1); // 해설로 쓴 논지도 논지 색이다
    await expect(frame().locator('#S1 math msubsup')).toHaveCount(1);
    await expect(frame().locator('#S1 math[display="block"] mfrac')).toHaveCount(1);
    await expect(frame().locator('#S1 pre code')).toHaveText('$code_1$');
    await expect(frame().locator('#reader > section').last()).toHaveAttribute('id', 'supplement');
    await outlineTo('supplement');
    await expect(frame().locator('#supplement')).toContainText('자리 번호와 거리를 읽는 법.');

    await expect(frame().locator('link[href="styles.css"]')).toHaveCount(0);
    await expect(frame().locator('#S1, #S2')).toHaveCount(2);
    const reader = frame().locator('#reader');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(2400, 860));
    // 본문은 측면 목차를 뺀 폭을 모두 쓴다.
    await expect.poll(() => reader.evaluate(node => {
      const sidebar = document.getElementById('sidebar');
      const beside = getComputedStyle(sidebar).visibility === 'visible' ? sidebar.offsetWidth : 0;
      return (node.clientWidth + beside) / window.innerWidth;
    })).toBeGreaterThan(.96);
    const fontMetrics = () => reader.evaluate(node => [node, node.querySelector('h2')].map(el => parseFloat(getComputedStyle(el).fontSize)));
    const initial = await fontMetrics();
    await frame().getByRole('button', { name: '글자 크게' }).click();
    await expect(frame().locator('#font-size')).toHaveText((initial[0] + 2) + ' px');
    const larger = await fontMetrics();
    expect(larger[0]).toBe(initial[0] + 2);
    expect(larger[1]).toBeGreaterThan(initial[1]);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 800));
    await expect(frame().getByRole('button', { name: '글자 작게' })).toBeVisible();
    // 고정 목차가 닫힌 서랍으로 바뀐 뒤에 목차를 연다.
    await expect.poll(() => frame().locator('body').evaluate(() => matchMedia('(min-width:1180px)').matches)).toBe(false);
    await expect(frame().locator('#outline-button')).toHaveAttribute('aria-expanded', 'false');
    await expect(frame().locator('#sidebar')).toBeHidden();

    await outlineTo('S2');
    await expect(frame().locator('#current-location-label')).toHaveText('결과 읽기');
    await frame().locator('#tools-button').click();
    await frame().locator('#original-toggle').click();
    await expect(frame().locator('#S2 details.original').first()).toHaveAttribute('open', '');
    expect(fixture.calls()).toHaveLength(1);
    expect(fixture.calls()[0].prompt).toContain('원문 절 순서대로');
    // 생성한 자료는 작업 폴더의 프로젝트 폴더(<이름>.wcproj/stash/<해시>/ai)에 저장된다(여럿일 수 있다).
    const generatedIn = name => fs.readdirSync(fixture.cache).filter(entry => entry.endsWith('.wcproj'))
      .map(entry => path.join(fixture.cache, entry, 'stash', hash, 'ai', name)).filter(file => fs.existsSync(file));
    expect(generatedIn('explanation.json')).not.toHaveLength(0);
    expect(generatedIn('interpretation.json')).not.toHaveLength(0);

    // 예전 웹 설명은 생성 없이 그대로 읽는다.
    await win.click('.explanation-legacy');
    await expect(frame().locator('#reader .cover h1')).toBeVisible({ timeout: 20000 });
    await frame().locator('.cover .primary-button[href="#S1"]').click();
    await expect(frame().locator('#S1-typeset-math math[display="block"] mfrac')).toHaveCount(1);
    await frame().locator('body').evaluate(() => { location.hash = 'S2'; });
    await frame().locator('.next-chapter[href="#supplement"]').click();
    await expect(frame().locator('#supplement')).toContainText('자리 번호와 거리를 읽는 법.');
    expect(fixture.calls()).toHaveLength(1);
    await app.close();
    app = null;
    fs.unlinkSync(fixture.env.WCOMPARE_CODEX);
    app = await launch();
    win = await app.firstWindow();
    await expect(win.locator('#btn-layout-interpret')).toHaveClass(/\bon\b/, { timeout: 15000 });
    await expect(frame().locator('.folio-bar')).toBeVisible({ timeout: 15000 });
    await expect(frame().locator('#font-size')).toHaveText((initial[0] + 2) + ' px');
    await win.click('.explanation-legacy');
    await expect(frame().locator('.mobile-library')).toBeAttached({ timeout: 15000 });
    expect(fixture.calls()).toHaveLength(1);
    expect(fixture.translations()).toHaveLength(0);
  } finally {
    if (app) await app.close();
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});
