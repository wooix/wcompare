const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { explanationFixture } = require('../helpers/explanationFixture');

test('editable prompts, independent readers and a two-row toolbar survive reopening', async () => {
  test.setTimeout(60000);
  const fixture = explanationFixture();
  const generated = JSON.parse(fs.readFileSync(fixture.env.EXPLANATION_FIXTURE, 'utf8'));
  const intro = generated.chapters[0].guide.intro;
  generated.chapters[0].blocks.unshift({
    id: 'S1-duplicated-intro', type: 'html', origin: 'ai',
    html: `<p><strong>읽기 전 안내 · AI 보조 설명</strong><br>${intro} (원문 PDF 1쪽부터)</p>`,
  });
  generated.chapters[0].blocks.push({
    id: 'S1-typeset-math', type: 'html', origin: 'ai',
    html: '<p>\$x_1^2\$</p><p>\$\$\\frac{1}{T}\\sum_{t=1}^{T} p_t\$\$</p><pre><code>$code_1$</code></pre>',
  });
  fixture.env.EXPLANATION_FIXTURE = path.join(fixture.dir, 'with-intro.json');
  fs.writeFileSync(fixture.env.EXPLANATION_FIXTURE, JSON.stringify(generated));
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
    await win.fill('#set-reading-web', '웹 설명은 구체적 예시를 중심으로 작성하세요.');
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
    await win.click('#btn-layout-explain');
    await win.click('.explanation-generate');
    await expect(frame().locator('#reader h1')).toBeVisible({ timeout: 20000 });
    await win.click('#btn-layout-interpret');
    await expect(win.locator('.explanation-generate')).toHaveText('논문 해석 생성');
    await expect(win.locator('.pdf-explanation iframe')).toBeHidden();
    expect(fixture.calls()).toHaveLength(1);
    await win.click('.explanation-generate');
    await expect(frame().locator('#reader h1')).toBeVisible({ timeout: 20000 });
    await expect(frame().locator('#reader')).toHaveAttribute('aria-busy', 'false');
    await expect(frame().locator('.folio-bar')).toContainText('본문 해석');
    await expect(frame().locator('#reader')).not.toContainText(/AI (?:해설|보조 설명)/);
    await expect(frame().locator('#S1 [data-read-id="guide-S1-intro"]')).toHaveCount(0);
    await expect(frame().locator('#S1-duplicated-intro')).toHaveAttribute('data-read-alias', 'guide-S1-intro');
    await expect(frame().locator('#S1-duplicated-intro')).toContainText('읽기 전 안내');
    await expect(frame().locator('#S1-typeset-math math msubsup')).toHaveCount(1);
    await expect(frame().locator('#S1-typeset-math math[display="block"] mfrac')).toHaveCount(1);
    await expect(frame().locator('#S1-typeset-math code')).toHaveText('$code_1$');
    await expect(frame().locator('#reader > section').last()).toHaveAttribute('id', 'supplement');
    await frame().locator('#outline-button').click();
    await frame().locator('#toc a[href="#supplement"]').click();
    await expect(frame().locator('#supplement')).toContainText('자리 번호와 거리를 읽는 법.');

    await expect(frame().locator('link[href="styles.css"]')).toHaveCount(0);
    await expect(frame().locator('#reader > section.ltx_section')).toHaveCount(3);
    const reader = frame().locator('#reader');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(2400, 860));
    await expect.poll(() => reader.evaluate(node => node.clientWidth / window.innerWidth)).toBeGreaterThan(.96);
    const fontMetrics = () => reader.evaluate(node => [node, node.querySelector('h2')].map(el => parseFloat(getComputedStyle(el).fontSize)));
    const initial = await fontMetrics();
    await frame().getByRole('button', { name: '글자 크게' }).click();
    await expect(frame().locator('#font-size')).toHaveText((initial[0] + 2) + ' px');
    const larger = await fontMetrics();
    expect(larger[0]).toBe(initial[0] + 2);
    expect(larger[1]).toBeGreaterThan(initial[1]);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1280, 800));
    await expect(frame().getByRole('button', { name: '글자 작게' })).toBeVisible();

    await frame().locator('#outline-button').click();
    await frame().locator('#toc a[href="#S2"]').click();
    await expect(frame().locator('#current-location-label')).toHaveText('수식과 표를 함께 읽기');
    await frame().locator('#tools-button').click();
    await frame().locator('#original-toggle').click();
    await expect(frame().locator('#S2 details.original').first()).toHaveAttribute('open', '');
    expect(fixture.calls()).toHaveLength(2);
    expect(fixture.calls()[0].prompt).toContain('구체적 예시를 중심');
    expect(fixture.calls()[1].prompt).toContain('원문 절 순서대로');
    // 생성한 자료는 작업 폴더의 프로젝트 폴더(<이름>.wcproj/stash/<해시>/ai)에 저장된다(여럿일 수 있다).
    const generatedIn = name => fs.readdirSync(fixture.cache).filter(entry => entry.endsWith('.wcproj'))
      .map(entry => path.join(fixture.cache, entry, 'stash', hash, 'ai', name)).filter(file => fs.existsSync(file));
    expect(generatedIn('explanation.json')).not.toHaveLength(0);
    expect(generatedIn('interpretation.json')).not.toHaveLength(0);
    await win.click('#btn-layout-explain');
    await expect(frame().locator('#reader .cover h1')).toBeVisible();
    await frame().locator('.cover .primary-button[href="#S1"]').click();
    await expect(frame().locator('#S1-typeset-math math[display="block"] mfrac')).toHaveCount(1);
    await frame().locator('body').evaluate(() => { location.hash = 'S2'; });
    await frame().locator('.next-chapter[href="#supplement"]').click();
    await expect(frame().locator('#supplement')).toContainText('자리 번호와 거리를 읽는 법.');
    expect(fixture.calls()).toHaveLength(2);
    await app.close();
    app = null;
    fs.unlinkSync(fixture.env.WCOMPARE_CODEX);
    app = await launch();
    win = await app.firstWindow();
    await expect(win.locator('#btn-layout-original')).toHaveClass(/on/);
    await win.click('#btn-layout-explain');
    await expect(frame().locator('#reader h1')).toBeVisible();
    await win.click('#btn-layout-interpret');
    await expect(frame().locator('#reader h1')).toBeVisible();
    await expect(frame().locator('#font-size')).toHaveText((initial[0] + 2) + ' px');
    expect(fixture.calls()).toHaveLength(2);
  } finally {
    if (app) await app.close();
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
});
