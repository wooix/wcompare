const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { makePdf } = require('../helpers/makePdf');

// 메모 패널의 '채팅' 탭을 실제 Electron으로 확인한다: 보통 질문, 한국어로 청한 페이지별 리뷰가 쪽 메모에
// 덧붙는지(이미 쓴 메모는 그대로), 대화 기록이 프로젝트마다 따로 남고 다시 켜도 돌아오는지, 같은 논문으로
// 만든 두 프로젝트가 서로 다른 작업 폴더(cwd)에서 도는지. CLI는 띄우지 않는다: chatAgent를 가짜로 바꾼다.
test('project chat answers, appends page reviews to page notes and keeps history per project', async () => {
  test.setTimeout(120000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-chat-')));
  const workspace = path.join(home, 'workspace');
  fs.mkdirSync(path.join(workspace, 'box'), { recursive: true });
  const pdf = path.join(home, 'paper.pdf');
  fs.writeFileSync(pdf, makePdf(3, { lines: 2 }));
  const hash = crypto.createHash('sha256').update(fs.readFileSync(pdf)).digest('hex');

  // 작업 폴더 안의 프로젝트 폴더(<이름>.wcproj) 전부. 이름은 가정하지 않고 찾아서 쓴다.
  const projectDirs = () => {
    const found = [];
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (/\.wcproj$/i.test(entry.name)) {
          if (fs.existsSync(path.join(full, 'project.wcproj'))) found.push(fs.realpathSync(full));
        } else walk(full);
      }
    };
    walk(workspace);
    return found.sort();
  };
  const readJson = file => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null);
  const notes = dir => readJson(path.join(dir, 'stash', hash, 'annotations', 'paper-notes.json'));
  const history = dir => readJson(path.join(dir, 'stash', hash, 'ai', 'chat.json'));

  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  let app, win;
  const start = async (profile, { mock = true } = {}) => {
    app = await electron.launch({ executablePath,
      args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]), '--user-data-dir=' + path.join(home, profile)],
      env: { ...process.env, WCOMPARE_STORAGE_DIR: path.join(home, 'local'), WCOMPARE_WORKSPACE_DIR: workspace,
        WCOMPARE_CONTROL_SOCKET: path.join(home, 'ipc.sock') } });
    win = await app.firstWindow();
    await win.waitForSelector('.workspace-row');
    if (!mock) return;
    // projectChat은 부를 때마다 require('./chatAgent')의 runAgent·agentInfo를 읽는다 — 모듈 캐시의 그것을 바꾼다.
    // 리뷰 프롬프트에는 출력 형식 예시({"pages":[…]})가 한 줄로 들어 있다: 거기 적힌 쪽만큼 JSON으로 답한다.
    await app.evaluate(() => {
      const req = process.mainModule.require.bind(process.mainModule);
      const key = Object.keys(req('module')._cache).find(k => k.endsWith('/src/main/ipc.js'));
      const agent = req(req('path').join(req('path').dirname(key), 'chatAgent.js'));
      global.chatCalls = [];
      agent.agentInfo = () => ({ engine: 'mock', model: 'e2e' });
      agent.runAgent = async ({ cwd, prompt }) => {
        const format = /\{"pages":\[.*\]\}/.exec(prompt);
        const pages = format ? JSON.parse(format[0]).pages.map(item => item.page) : null;
        global.chatCalls.push({ cwd, prompt, pages });
        if (pages) return JSON.stringify({ pages: pages.map(page => ({ page, text: `모의 리뷰 ${page}쪽: 근거를 확인할 것` })) });
        return `모의 답변 ${global.chatCalls.filter(call => !call.pages).length}`;
      };
    });
  };
  const calls = () => app.evaluate(() => global.chatCalls);
  const editor = '#paper-notes textarea';
  const messages = () => win.locator('.paper-chat-msg');
  const texts = role => win.locator(`.paper-chat-msg.${role} .paper-chat-text`);
  const openProject = async rel => {
    await win.evaluate(rel => window.wcompare.workspace.open(rel).then(() => true), rel);
    await expect(win.locator('#pdf-total')).toHaveText('3');
    await expect(win.locator('.pdf-pane[data-side=left] canvas').first()).toBeVisible();
  };
  const showChat = async () => {
    await expect(win.locator('#btn-paper-notes')).toBeEnabled();
    if (await win.locator('#paper-notes').isHidden()) await win.click('#btn-paper-notes');
    await win.click('#note-tab-chat');
    await expect(win.locator('#note-tab-chat')).toHaveAttribute('aria-selected', 'true');
    await expect(win.locator('#note-chat')).toBeVisible();
    await expect(win.locator('#note-editor')).toBeHidden();
    // 배지는 기록을 읽은 뒤에야 엔진·모델을 보여 준다.
    await expect(win.locator('.paper-chat-agent')).toHaveText('mock · e2e');
  };
  // 한 번 묻고 답이 기록에 들어올 때까지 기다린다(실패하면 보낸 글이 화면에서 빠지므로 +2가 되지 않는다).
  const ask = async (text, { enter = false } = {}) => {
    const before = await messages().count();
    const input = win.locator('.paper-chat-input');
    await input.click();
    await win.keyboard.insertText(text);
    await expect(input).toHaveText(text);
    if (enter) await win.keyboard.press('Enter'); else await win.click('.paper-chat-send');
    await expect(messages()).toHaveCount(before + 2, { timeout: 20000 });
    await expect(win.locator('.paper-chat-progress')).toBeHidden();
    await expect(win.locator('.paper-chat-error')).toHaveCount(0);
    await expect(input).toHaveText('');
  };

  const question = '이 논문의 핵심 기여를 한 문장으로 알려줘';
  const reviewAsk = '각 페이지별로 리뷰해서 페이지 메모에 남겨줘';
  const otherQuestion = '두 번째 프로젝트에서만 묻는 질문';
  const followUp = '다시 켠 뒤에 이어서 묻는 질문';
  const general = '일반 메모는 그대로 둔다';
  const ownNote = '직접 쓴 2쪽 메모';
  const review = page => `모의 리뷰 ${page}쪽: 근거를 확인할 것`;

  try {
    // ── 준비: 같은 PDF로 프로젝트 둘(box 폴더 안, 작업 폴더 바로 아래)을 앱으로 만든다 ──
    await start('setup', { mock: false });
    const pick = async () => {
      await app.evaluate(({ dialog }, file) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); }, pdf);
      await win.click('#btn-open-left');
    };
    const rows = win.locator('.workspace-row[data-kind=project]');
    await win.locator('.workspace-row').filter({ hasText: 'box' }).click();
    await expect(win.locator('.workspace-dest-path')).toContainText('box');
    await pick();
    await expect(rows).toHaveCount(1);
    await win.locator('.workspace-dest-reset').click();
    await pick();
    await expect(rows).toHaveCount(2);
    await expect.poll(() => projectDirs().length).toBe(2);
    const [relOne, relTwo] = await rows.evaluateAll(items => items.map(item => item.dataset.rel));
    expect(relOne).toBeTruthy();
    expect(relTwo).toBeTruthy();
    expect(relTwo).not.toBe(relOne);
    const dirs = projectDirs();
    await app.close();

    // ── 첫 프로젝트: 보통 질문 ──
    await start('one');
    await openProject(relOne);
    await showChat();
    await expect(messages()).toHaveCount(0);
    await ask(question);
    await expect(texts('user')).toHaveText([question]);
    await expect(texts('assistant')).toHaveText(['모의 답변 1']);
    await expect(win.locator('.paper-chat-msg.assistant .paper-chat-who')).toHaveText(['mock · e2e']);
    await expect(win.locator('.paper-chat-pages')).toHaveCount(0);
    let seen = await calls();
    expect(seen).toHaveLength(1);
    expect(seen[0].pages).toBeNull();
    expect(seen[0].prompt).toContain(question);
    // 작업 폴더(cwd)는 이 프로젝트의 .wcproj 폴더다.
    const dirOne = fs.realpathSync(seen[0].cwd);
    expect(dirs).toContain(dirOne);
    const dirTwo = dirs.find(dir => dir !== dirOne);
    expect(history(dirOne)).toMatchObject({ format: 'wcompare-project-chat',
      messages: [{ role: 'user', text: question }, { role: 'assistant', text: '모의 답변 1' }] });
    expect(history(dirTwo)).toBeNull();

    // 리뷰 전에 직접 쓴 메모: 일반 탭과 2쪽.
    await win.click('#note-tab-general');
    await expect(win.locator(editor)).toBeEnabled();
    await win.fill(editor, general);
    await win.click('#note-tab-page');
    await win.click('#btn-scroll-page');
    await win.locator('#pdf-page').fill('2');
    await win.locator('#pdf-page').press('Enter');
    await expect(win.locator('.paper-notes-pagehead')).toContainText('2쪽 메모');
    await expect(win.locator(editor)).toHaveValue('');
    await win.fill(editor, ownNote);
    await expect.poll(() => notes(dirOne)).toMatchObject({ general, pages: { 2: ownNote } });

    // ── 한국어로 청한 페이지별 리뷰: 버튼 없이 글만으로, Enter로 보낸다 ──
    await win.click('#note-tab-chat');
    await ask(reviewAsk, { enter: true });
    await expect(texts('user')).toHaveText([question, reviewAsk]);
    const answer = messages().last();
    await expect(answer).toHaveClass(/\bassistant\b/);
    await expect(answer.locator('.paper-chat-text')).toContainText('덧붙였습니다');
    await expect(answer.locator('.paper-chat-pages button')).toHaveText(['1쪽', '2쪽', '3쪽']);
    seen = await calls();
    const reviews = seen.filter(call => call.pages);
    expect(seen.filter(call => !call.pages)).toHaveLength(1); // 리뷰는 보통 답변을 따로 만들지 않는다
    expect(reviews.flatMap(call => call.pages).sort()).toEqual([1, 2, 3]);
    for (const call of reviews) {
      expect(fs.realpathSync(call.cwd)).toBe(dirOne);
      expect(call.prompt).toContain(reviewAsk);
    }
    // 저장된 메모: 쪽마다 리뷰가 붙고, 직접 쓴 2쪽 메모와 일반 메모는 그대로다.
    const saved = notes(dirOne);
    expect(saved.general).toBe(general);
    expect(Object.keys(saved.pages)).toEqual(['1', '2', '3']);
    for (const page of [1, 2, 3]) {
      expect(saved.pages[page]).toContain(review(page));
      expect(saved.pages[page]).toContain('[AI 리뷰');
    }
    expect(saved.pages[2].startsWith(ownNote)).toBe(true);
    expect(saved.pages[1]).not.toContain(ownNote);
    expect(history(dirOne).messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(history(dirOne).messages[3].pages).toEqual([1, 2, 3]);
    // 화면: 답변의 '2쪽'을 누르면 페이지 탭의 그 메모가 열리고, 덧붙은 리뷰가 보인다.
    await answer.locator('.paper-chat-pages button', { hasText: '2쪽' }).click();
    await expect(win.locator('#note-tab-page')).toHaveAttribute('aria-selected', 'true');
    await expect(win.locator('.paper-notes-pagehead')).toContainText('2쪽 메모');
    await expect(win.locator(editor)).toHaveValue(new RegExp(`^${ownNote}[\\s\\S]*${review(2)}`));
    await expect(win.locator(editor)).toBeEditable(); // 답이 끝나면 쪽 메모 잠금이 풀린다
    await expect(win.locator('.paper-notes-toc-item')).toHaveText(['1', '2', '3']);
    await win.locator('.paper-notes-toc-item').first().click();
    await expect(win.locator(editor)).toHaveValue(new RegExp(review(1)));

    // ── 같은 논문의 다른 프로젝트: 기록도 메모도 작업 폴더도 따로다 ──
    await openProject(relTwo);
    await expect(messages()).toHaveCount(0);
    await showChat();
    await expect(messages()).toHaveCount(0);
    await ask(otherQuestion);
    await expect(texts('user')).toHaveText([otherQuestion]);
    seen = await calls();
    const last = seen.at(-1);
    expect(fs.realpathSync(last.cwd)).toBe(dirTwo);
    expect(dirTwo).not.toBe(dirOne);
    expect(last.prompt).toContain(otherQuestion);
    expect(last.prompt).not.toContain(question);
    expect(last.prompt).not.toContain(reviewAsk);
    await expect(texts('assistant')).toHaveText(['모의 답변 2']);
    expect(history(dirTwo).messages.map(message => message.text)).toEqual([otherQuestion, '모의 답변 2']);
    expect(history(dirOne).messages).toHaveLength(4);
    expect(history(dirTwo).sessionId).not.toBe(history(dirOne).sessionId);
    expect(notes(dirTwo)?.pages ?? {}).toEqual({});
    await win.click('#note-tab-page');
    await expect(win.locator(editor)).toBeEnabled();
    await expect(win.locator(editor)).toHaveValue('');
    await expect(win.locator('.paper-notes-toc-item')).toHaveCount(0);
    // 첫 프로젝트로 돌아가면 그 대화가 그대로 있다.
    await openProject(relOne);
    await expect(messages()).toHaveCount(4);
    await expect(texts('user')).toHaveText([question, reviewAsk]);
    expect(notes(dirOne)).toEqual(saved);
    await app.close();

    // ── 새 프로필로 다시 켠다: 기록은 프로젝트 폴더에서 돌아오고, 여는 것만으로는 AI를 부르지 않는다 ──
    await start('reopen');
    await openProject(relOne);
    await showChat();
    await expect(messages()).toHaveCount(4);
    await expect(texts('user')).toHaveText([question, reviewAsk]);
    await expect(texts('assistant').first()).toHaveText('모의 답변 1');
    await expect(messages().last().locator('.paper-chat-pages button')).toHaveText(['1쪽', '2쪽', '3쪽']);
    expect(await calls()).toEqual([]);
    // 이어서 물으면 같은 폴더에서, 앞선 대화를 실어 보낸다. 다른 프로젝트의 대화는 섞이지 않는다.
    await ask(followUp);
    seen = await calls();
    expect(seen).toHaveLength(1);
    expect(fs.realpathSync(seen[0].cwd)).toBe(dirOne);
    expect(seen[0].prompt).toContain(followUp);
    expect(seen[0].prompt).toContain(question);
    expect(seen[0].prompt).not.toContain(otherQuestion);
    expect(history(dirOne).messages).toHaveLength(6);
    expect(notes(dirOne)).toEqual(saved);
    await win.click('#note-tab-page');
    await expect(win.locator('.paper-notes-toc-item')).toHaveText(['1', '2', '3']);
    await win.click('#note-tab-chat');
    await openProject(relTwo);
    await expect(messages()).toHaveCount(2);
    await expect(texts('user')).toHaveText([otherQuestion]);
    expect(history(dirTwo).messages).toHaveLength(2);
    expect(await calls()).toHaveLength(1);
  } finally {
    await app?.close().catch(() => {});
    fs.rmSync(home, { recursive: true, force: true });
  }
});
