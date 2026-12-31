const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { makePdf } = require('../helpers/makePdf');
const { parse } = require('../../src/main/projectFile');

// 저장 명령 없이도 읽던 자리·Done·동영상 주소가 프로젝트(.wcproj)마다 남고,
// 프로젝트를 바꾸거나 앱을 다시 켜도 그대로 돌아오는지 실제 Electron으로 확인한다.
// Chrome은 띄우지 않는다: src/main/videoWindow.js의 openVideo만 가짜로 바꾼다.
test('reading position, Done and video URL persist per project without saving', async () => {
  test.setTimeout(90000);
  const papers = require('../../src/main/paperProjects');
  const catalog = require('../../src/main/workspaceProjects');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-reading-')));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  // 예전 형식으로 시작한다: 낱개 <이름>.wcproj 파일 + 공용 stash/<해시>.
  const legacy = {};
  for (const [name, pages] of [['alpha', 5], ['beta', 8]]) {
    const input = path.join(root, name + '.pdf');
    fs.writeFileSync(input, makePdf(pages));
    const paper = papers.ensure(workspace, input);
    fs.writeFileSync(paper.translation, makePdf(pages, { lines: 3 }));
    catalog.ensureProject(workspace, '', paper);
    legacy[name] = { hash: paper.data.sourceHash, source: paper.source, translation: paper.translation,
      original: fs.readFileSync(input), translated: fs.readFileSync(paper.translation) };
  }
  const outer = name => path.join(workspace, name + '.wcproj');
  // 열기 전에는 낱개 파일('file'), 한 번 열면 같은 자리의 프로젝트 폴더('dir')다. 링크는 어느 쪽도 아니다.
  const kind = name => {
    const stat = fs.lstatSync(outer(name));
    return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other';
  };
  // 실제로 읽고 쓰는 프로젝트 파일: 폴더면 안의 project.wcproj, 예전 형식이면 그 파일.
  const manifest = name => (kind(name) === 'dir' ? path.join(outer(name), 'project.wcproj') : outer(name));
  const project = name => parse(fs.readFileSync(manifest(name), 'utf8'), manifest(name));
  const view = name => project(name).view;
  const backups = () => {
    const dir = path.join(workspace, '.wcompare-backups');
    return fs.existsSync(dir) && fs.lstatSync(dir).isDirectory() ? fs.readdirSync(dir) : [];
  };
  // 프로젝트 폴더로 바뀐 뒤: 자기 stash에 원문·번역 사본이 있고 프로젝트 파일은 그 사본을 가리킨다.
  // 공용 stash의 예전 자료는 지우지 않고, 바꾸기 전 상태는 숨김 백업 폴더에 남긴다.
  const expectUpgraded = name => {
    const { hash, source, translation, original, translated } = legacy[name];
    const own = path.join(outer(name), 'stash', hash);
    expect(kind(name)).toBe('dir');
    expect(fs.lstatSync(path.join(outer(name), 'project.wcproj')).isFile()).toBe(true);
    for (const dir of [path.join(outer(name), 'stash'), own]) expect(fs.lstatSync(dir).isDirectory()).toBe(true);
    const files = { left: path.join(own, 'original', path.basename(source)), right: path.join(own, 'translation', path.basename(translation)) };
    expect(fs.lstatSync(files.left).isFile()).toBe(true);
    expect(fs.lstatSync(files.right).isFile()).toBe(true);
    expect(fs.readFileSync(files.left).equals(original)).toBe(true);
    expect(fs.readFileSync(files.right).equals(translated)).toBe(true);
    const saved = project(name).files;
    for (const side of ['left', 'right']) {
      expect(saved[side].missing).toBeFalsy();
      expect(path.resolve(saved[side].path)).toBe(files[side]);
    }
    expect(fs.readFileSync(source).equals(original)).toBe(true);
    expect(fs.readFileSync(translation).equals(translated)).toBe(true);
    expect(backups().length).toBeGreaterThan(0);
  };
  const urlA = 'https://video.example.test/watch?v=alpha';
  const urlB = 'https://video.example.test/watch?v=beta';

  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  let app, win;
  const start = async profile => {
    app = await electron.launch({ executablePath,
      args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), '--user-data-dir=' + path.join(root, profile)],
      env: { ...process.env, WCOMPARE_STORAGE_DIR: path.join(root, 'local'), WCOMPARE_WORKSPACE_DIR: workspace,
        WCOMPARE_CONTROL_SOCKET: path.join(root, 'ipc.sock') } });
    win = await app.firstWindow();
    await win.waitForSelector('.workspace-row');
    // 실제 Chrome 대신 호출만 기록한다. 외부로 URL을 여는 다른 길도 막고 기록한다.
    await app.evaluate(({ shell }) => {
      global.videoCalls = [];
      global.externalCalls = [];
      // evaluate 안에는 require가 없고 mainModule의 상대 경로도 통하지 않는다 —
      // 이미 올라온 ipc.js의 자리를 모듈 캐시에서 찾아 같은 폴더의 videoWindow.js를 절대 경로로 잡는다.
      // ipc.js는 부를 때마다 require('./videoWindow.js').openVideo를 읽으므로 여기서 바꾼 것이 그대로 쓰인다.
      const req = process.mainModule.require.bind(process.mainModule);
      const key = Object.keys(req('module')._cache).find(k => k.endsWith('/src/main/ipc.js'));
      req(req('path').join(req('path').dirname(key), 'videoWindow.js')).openVideo = async (owner, url) => {
        global.videoCalls.push(url);
        return { ok: true, tiled: true };
      };
      shell.openExternal = async url => { global.externalCalls.push(url); };
    });
  };
  const videoCalls = () => app.evaluate(() => global.videoCalls);
  const externalCalls = () => app.evaluate(() => global.externalCalls);
  const row = name => win.locator('.workspace-row[data-kind=project]').filter({ hasText: name + '.wcproj' });
  const openProject = async (name, pages) => {
    await row(name).click();
    await expect(win.locator('#pdf-total')).toHaveText(String(pages));
    // 원문·번역 두 파일이 모두 올라온 뒤에야 툴바 상태가 정해진다.
    // 첫 파일만 올라온 중간 상태(원문)를 보고 판단하지 않도록 두 pane을 다 기다린다.
    await expect(win.locator('.pdf-pane.loaded')).toHaveCount(2);
  };
  const on = id => win.evaluate(id => document.getElementById(id).classList.contains('on'), id);
  // 대조 버튼은 다시 누르면 원문으로 돌아가므로 꺼져 있을 때만 누른다.
  // 원문 버튼은 몇 번 눌러도 원문이므로(app.js toggleLayout) 켜져 보여도 항상 누른다 —
  // 그래야 사용자가 원문을 고른 것으로 기록된다.
  const choose = async id => {
    if (id === 'btn-layout-original' || !await on(id)) await win.click('#' + id);
    await expect(win.locator('#' + id)).toHaveClass(/\bon\b/);
  };
  const goTo = async page => {
    for (let now = Number(await win.locator('#pdf-page').inputValue()); now < page; now++) {
      await win.click('#btn-page-next');
      await expect(win.locator('#pdf-page')).toHaveValue(String(now + 1));
    }
  };
  // 동영상 창을 열어 주소 칸을 돌려준다. 열기만 해서는 Chrome을 부르지 않아야 한다.
  const videoInput = async () => {
    await win.click('#btn-video');
    const input = win.locator('#video-url');
    await expect(input).toBeVisible();
    return input;
  };
  const expectRestored = async ({ page, layout, scroll, done, url }) => {
    await expect(win.locator('#pdf-page')).toHaveValue(String(page));
    await expect(win.locator('#btn-layout-' + layout)).toHaveClass(/\bon\b/);
    await expect(win.locator('#btn-scroll-' + scroll)).toHaveAttribute('aria-pressed', 'true');
    await expect(win.locator('#btn-done')).toHaveAttribute('aria-pressed', String(done));
    const input = await videoInput();
    await expect(input).toHaveValue(url);
    await win.keyboard.press('Escape');
    await expect(input).toBeHidden();
  };

  try {
    await start('one');
    // 동영상 버튼은 보기 버튼들(마지막은 논문해석) 다음에 있다.
    expect(await win.evaluate(() => [...document.querySelectorAll('[id^="btn-layout-"], #btn-video')].slice(-2).map(button => button.id)))
      .toEqual(['btn-layout-interpret', 'btn-video']);

    // 열기 전에는 둘 다 예전 형식 그대로이고, 연 프로젝트만 프로젝트 폴더로 바뀐다. 트리에는 여전히 한 줄이다.
    expect([kind('alpha'), kind('beta')]).toEqual(['file', 'file']);
    expect(backups()).toEqual([]);

    // A: 원문 · 한 쪽 보기 · 3쪽 · Done · 동영상 주소
    await openProject('alpha', 5);
    expectUpgraded('alpha');
    expect(kind('beta')).toBe('file');
    await expect(win.locator('.workspace-row[data-kind=project]')).toHaveText([/alpha\.wcproj/, /beta\.wcproj/]);
    await choose('btn-layout-original');
    await choose('btn-scroll-page');
    await goTo(3);
    await expect(win.locator('#btn-done')).toHaveAttribute('aria-pressed', 'false');
    await expect(row('alpha')).not.toContainText('✅');
    await win.click('#btn-done');
    await expect(win.locator('#btn-done')).toHaveAttribute('aria-pressed', 'true');
    await expect(row('alpha')).toContainText('✅');
    let input = await videoInput();
    await expect(input).toHaveValue('');
    expect(await videoCalls()).toEqual([]);
    await input.fill(urlA);
    await input.press('Enter');
    await expect.poll(videoCalls).toEqual([urlA]);
    // 저장 명령을 보내지 않아도 프로젝트 파일에 남는다.
    await expect.poll(() => view('alpha'), { timeout: 10000 }).toMatchObject(
      { done: true, videoUrl: urlA, layout: 'original', scroll: 'page', page: { left: 3 } });
    expect(view('alpha').resume).toBeTruthy();

    // B로 전환: A의 Done·주소가 따라오지 않는다. 대조 · 연속 · 4쪽.
    await openProject('beta', 8);
    expectUpgraded('beta');
    await expect(win.locator('#btn-done')).toHaveAttribute('aria-pressed', 'false');
    await expect(row('beta')).not.toContainText('✅');
    await choose('btn-layout-compare');
    await choose('btn-scroll-continuous');
    await goTo(4);
    input = await videoInput();
    await expect(input).toHaveValue('');
    await input.fill(urlB);
    await input.press('Enter');
    await expect.poll(videoCalls).toEqual([urlA, urlB]);
    await expect.poll(() => view('beta'), { timeout: 10000 }).toMatchObject(
      { videoUrl: urlB, layout: 'compare', scroll: 'continuous', page: { left: 4 } });
    expect(view('beta').done).toBeFalsy();
    expect(view('beta').resume).toBeTruthy();
    // B를 만지는 동안 A의 기록은 그대로다.
    expect(view('alpha')).toMatchObject({ done: true, videoUrl: urlA, layout: 'original', scroll: 'page', page: { left: 3 } });

    // A로 되돌아가면 읽던 자리가 그대로 돌아오고, 프로젝트를 여는 것만으로는 Chrome을 띄우지 않는다.
    await openProject('alpha', 5);
    await expectRestored({ page: 3, layout: 'original', scroll: 'page', done: true, url: urlA });
    await expect(row('alpha')).toContainText('✅');
    expect(await videoCalls()).toEqual([urlA, urlB]);
    expect(await externalCalls()).toEqual([]);
    await app.close();

    // 새 프로필로 다시 켜도 프로젝트 파일만으로 복원된다. 이미 바뀐 프로젝트 폴더는 그대로 쓴다.
    expectUpgraded('alpha');
    expectUpgraded('beta');
    const converted = backups().length;
    await start('two');
    await expect(win.locator('.workspace-row[data-kind=project]')).toHaveText([/alpha\.wcproj/, /beta\.wcproj/]);
    await expect(row('alpha')).toContainText('✅'); // 열기 전에도 트리에 표시
    await expect(row('beta')).not.toContainText('✅');
    await openProject('beta', 8);
    await expectRestored({ page: 4, layout: 'compare', scroll: 'continuous', done: false, url: urlB });
    await openProject('alpha', 5);
    await expectRestored({ page: 3, layout: 'original', scroll: 'page', done: true, url: urlA });
    expect(await videoCalls()).toEqual([]);
    expect(await externalCalls()).toEqual([]);

    // 저장된 주소에서 Enter만 눌러도 다시 연다.
    input = await videoInput();
    await input.press('Enter');
    await expect.poll(videoCalls).toEqual([urlA]);

    // Done을 끄면 트리 표시와 기록이 함께 사라진다.
    await win.click('#btn-done');
    await expect(win.locator('#btn-done')).toHaveAttribute('aria-pressed', 'false');
    await expect(row('alpha')).not.toContainText('✅');
    await expect.poll(() => !!view('alpha').done, { timeout: 10000 }).toBe(false);
    expect(view('alpha')).toMatchObject({ videoUrl: urlA, layout: 'original', scroll: 'page', page: { left: 3 } });
    expect(await externalCalls()).toEqual([]);
    // 다시 열 때는 또 바꾸지 않는다: 폴더와 공용 자료는 그대로이고 백업도 늘지 않는다.
    expectUpgraded('alpha');
    expectUpgraded('beta');
    expect(backups().length).toBe(converted);
  } finally {
    await app?.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  }
});
