const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { makePdf } = require('../helpers/makePdf');
const { parse } = require('../../src/main/projectFile');

test('focused folder, first word naming, standalone storage, sort, properties and reopening', async () => {
  test.setTimeout(50000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'wc-properties-')));
  const root = path.join(home, 'workspace'), sub = path.join(root,'Stanford','CS329Z');
  fs.mkdirSync(sub, {recursive:true});
  const full = name => path.join(home, name);
  const original = full('standford cs111.pdf');
  const lecture = full('lecture01.pdf');
  fs.writeFileSync(original,makePdf(3));
  fs.writeFileSync(lecture,makePdf(7));
  const lectureBytes=fs.readFileSync(lecture);
  const lectureHash=crypto.createHash('sha256').update(lectureBytes).digest('hex');
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const start = (profile,...files) => electron.launch({executablePath,
    args:[...(executablePath?[]:[path.resolve(__dirname,'../../src/main/main.js')]),'--user-data-dir='+full(profile),...files],
    env:{...process.env,WCOMPARE_STORAGE_DIR:full('local'),WCOMPARE_WORKSPACE_DIR:root,WCOMPARE_CONTROL_SOCKET:full('ipc.sock')}});
  let app;
  try {
    app=await start('one');
    let win=await app.firstWindow();
    const item = label => win.locator('.workspace-row').filter({hasText:label});
    const open = async file=>{
      await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]});},file);
      await win.click('#btn-open-left');
    };
    await item('Stanford').click();
    await item('CS329Z').click();
    await expect(win.locator('.workspace-dest-path')).toContainText('CS329Z');
    await open(lecture);
    await expect(item('lecture01.wcproj')).toBeVisible();
    // 새 프로젝트는 <이름>.wcproj 폴더다: 안의 project.wcproj가 자기 stash의 원문 사본을 가리킨다.
    const file=path.join(sub,'lecture01.wcproj');
    const manifest=path.join(file,'project.wcproj');
    const read=()=>parse(fs.readFileSync(manifest,'utf8'),manifest);
    const stored=dir=>path.join(dir,'stash',lectureHash,'original','lecture01.pdf');
    const expectFolder=dir=>{
      expect(fs.lstatSync(dir).isDirectory()).toBe(true);
      expect(fs.lstatSync(path.join(dir,'project.wcproj')).isFile()).toBe(true);
      expect(fs.lstatSync(path.join(dir,'stash')).isDirectory()).toBe(true);
      expect(fs.lstatSync(stored(dir)).isFile()).toBe(true);
      expect(fs.readFileSync(stored(dir)).equals(lectureBytes)).toBe(true);
    };
    expectFolder(file);
    expect(path.resolve(read().files.left.path)).toBe(stored(file));
    expect(fs.existsSync(path.join(root,'lecture01.wcproj'))).toBe(false);
    await win.locator('.workspace-dest-reset').click();
    await open(lecture);
    const rootProject=path.join(root,'lecture01.wcproj');
    await expect.poll(()=>fs.existsSync(path.join(rootProject,'project.wcproj'))).toBe(true);
    // 같은 논문을 다른 자리에서 열면 프로젝트 폴더가 따로 생기고, 원문 사본도 폴더마다 따로 있다.
    expectFolder(rootProject);
    expectFolder(file);
    expect(fs.realpathSync(stored(rootProject))).not.toBe(fs.realpathSync(stored(file)));
    const rootManifest=path.join(rootProject,'project.wcproj');
    expect(path.resolve(parse(fs.readFileSync(rootManifest,'utf8'),rootManifest).files.left.path)).toBe(stored(rootProject));
    expect(path.resolve(read().files.left.path)).toBe(stored(file));
    await item('CS329Z').click();
    await expect(item('CS329Z')).toHaveAttribute('aria-expanded','false');
    await item('CS329Z').click();
    await expect(win.locator('.workspace-dest-path')).toContainText('CS329Z');
    await open(original);
    await expect(item('standford.wcproj')).toBeVisible();
    const names = win.locator('.workspace-row[data-kind=project]');
    await expect(names).toHaveText(['lecture01.wcproj','standford.wcproj','lecture01.wcproj']);
    await win.locator('.workspace-sort-button').last().click();
    await expect(names).toHaveText(['standford.wcproj','lecture01.wcproj','lecture01.wcproj']);
    await win.locator('.workspace-sort-button').first().click();
    await item('lecture01.wcproj').first().click();
    await expect(win.locator('#pdf-total')).toHaveText('7');
    const details = win.locator('.workspace-props');
    await expect(details).toContainText('lecture01.pdf');
    await details.locator('summary').filter({hasText:'lecture01.pdf'}).first().click();
    const shownPath = details.locator('.workspace-file-path').filter({hasText:'lecture01.pdf'}).first();
    await expect(shownPath).toBeVisible();
    // 경로를 누르면 Finder에서 그 파일을 선택해 보여 준다(shell은 가짜로 바꿔 실제 Finder는 띄우지 않는다).
    await app.evaluate(({shell})=>{global.revealed=[];shell.showItemInFolder=target=>{global.revealed.push(target);};});
    const revealed=()=>app.evaluate(()=>global.revealed);
    await expect(shownPath).toHaveJSProperty('tagName','BUTTON');
    await expect(shownPath).toHaveAttribute('title','Finder에서 보기');
    const expectedPath=await shownPath.textContent();
    expect(path.isAbsolute(expectedPath)).toBe(true);
    // 보여 주는 경로는 이 프로젝트 폴더 안의 사본이다(공용 stash나 다른 프로젝트의 사본이 아니다).
    expect(expectedPath).toBe(stored(file));
    await shownPath.click();
    await expect.poll(revealed).toEqual([expectedPath]);
    await shownPath.focus();
    await win.keyboard.press('Enter');
    await expect.poll(revealed).toEqual([expectedPath,expectedPath]);
    await expect(shownPath).toBeVisible(); // 경로를 눌러도 펼친 항목은 접히지 않는다
    // 프로젝트 정보에 없는 경로는 실제로 있는 파일이어도 거절한다.
    const projectRel=await win.locator('.workspace-row.inspected').getAttribute('data-rel');
    const tryReveal=target=>win.evaluate(([rel,target])=>window.wcompare.workspace.revealFile(rel,target).then(()=>'ok',()=>'rejected'),[projectRel,target]);
    expect(await tryReveal(lecture)).toBe('rejected');
    expect(await tryReveal(path.join(expectedPath,'..','..','..','standford.wcproj'))).toBe('rejected');
    // 같은 논문이어도 다른 프로젝트 폴더의 사본·프로젝트 파일은 이 프로젝트를 통해 드러나지 않는다.
    expect(await tryReveal(stored(rootProject))).toBe('rejected');
    expect(await tryReveal(rootManifest)).toBe('rejected');
    expect(await tryReveal(path.join(sub,'standford.wcproj','project.wcproj'))).toBe('rejected');
    expect(await tryReveal(expectedPath)).toBe('ok');
    expect(await revealed()).toEqual([expectedPath,expectedPath,expectedPath]);
    await win.evaluate(target=>window.wcompare.workspace.revealFile('../outside.wcproj',target).then(()=>'ok',()=>'rejected'),expectedPath)
      .then(result=>expect(result).toBe('rejected'));
    expect(await revealed()).toHaveLength(3);
    await expect(win.locator('.workspace-row[data-kind=dir]')).toHaveCount(2);
    await win.click('#btn-page-next');
    await expect(win.locator('#pdf-page')).toHaveValue('2');
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents.send('menu:project-save'));
    await expect.poll(()=>read().view.page.left).toBe(2);
    if(process.env.WC_PROJECT_IMAGE)await win.screenshot({path:process.env.WC_PROJECT_IMAGE});
    await app.close();
    fs.unlinkSync(lecture);
    app=await start('two',original);
    win=await app.firstWindow();
    await expect(item('standford.wcproj')).toBeVisible();
    expect(fs.lstatSync(path.join(root,'standford.wcproj')).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(root,'standford.wcproj','project.wcproj')).isFile()).toBe(true);
    await item('Stanford').click();
    await item('CS329Z').click();
    await item('lecture01.wcproj').first().click();
    await expect(win.locator('#pdf-total')).toHaveText('7');
    await expect(win.locator('#pdf-page')).toHaveValue('2');
  } finally {
    await app?.close();
    fs.rmSync(home,{recursive:true,force:true});
  }
});

test('a slow translation cannot replace the right page of a newer project', async () => {
  const papers = require('../../src/main/paperProjects');
  const catalog = require('../../src/main/workspaceProjects');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-switch-')));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  for (const [name, pages] of [['slow', 3], ['fast', 6]]) {
    const input = path.join(root, name + '.pdf');
    fs.writeFileSync(input, makePdf(pages));
    const paper = papers.ensure(workspace, input);
    fs.writeFileSync(paper.translation, makePdf(pages, { lines: 3 }));
    catalog.ensureProject(workspace, '', paper);
  }
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const app = await electron.launch({ executablePath,
    args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), '--user-data-dir=' + path.join(root, 'profile')],
    env: { ...process.env, WCOMPARE_STORAGE_DIR: path.join(root, 'local'), WCOMPARE_WORKSPACE_DIR: workspace,
      WCOMPARE_CONTROL_SOCKET: path.join(root, 'ipc.sock') } });
  try {
    const win = await app.firstWindow();
    await win.waitForSelector('.workspace-row');
    await app.evaluate(() => {
      const modules = process.mainModule.require('module')._cache;
      const links = Object.values(modules).find(m => m.filename.endsWith('/pdfTranslationLinks.js')).exports;
      links.ensureStoredLinks = paper => paper.data.name === 'slow.pdf'
        ? new Promise(resolve => { global.releaseTranslation = () => resolve(null); }) : null;
    });
    const open = name => win.evaluate(name => window.wcompare.workspace.open(name + '.wcproj'), name);
    await open('slow');
    await expect.poll(() => app.evaluate(() => !!global.releaseTranslation)).toBe(true);
    await open('fast');
    const pages = side => win.locator('.pdf-pane[data-side=' + side + '] .pdfViewer .page');
    await expect(pages('left')).toHaveCount(6);
    await expect(pages('right')).toHaveCount(6);
    await app.evaluate(() => global.releaseTranslation());
    await win.waitForTimeout(850);
    await expect(pages('right')).toHaveCount(6, { timeout: 1000 });
    await expect(win.locator('.workspace-props')).toContainText('fast.pdf');
  } finally {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
