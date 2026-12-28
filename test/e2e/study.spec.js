const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { makePdf } = require('../helpers/makePdf');

// 메모 패널의 '학습' 탭(#note-tab-study · #note-study)과 PDF 선택의 '페이지 메모에 인용'을 실제 Electron에서 확인한다.
// 약속된 id 밖의 DOM에는 기대지 않는다: 학습 패널은 화면에 보이는 글(innerText)로만 본다.
const PAGES = { alpha: 4, beta: 6, gamma: 5 };
const EDITOR = '#note-editor textarea';
const CITE = '페이지 메모에 인용';

// 일회용 작업 폴더에 프로젝트 셋을 만든다. 원문에는 쪽마다 본문 줄이 있어 선택해 인용할 수 있다.
function fixture() {
  const papers = require('../../src/main/paperProjects');
  const catalog = require('../../src/main/workspaceProjects');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-study-')));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  const sources = {};
  for (const [name, pages] of Object.entries(PAGES)) {
    const input = path.join(root, name + '.pdf');
    fs.writeFileSync(input, makePdf(pages, { lines: 3 }));
    const paper = papers.ensure(workspace, input);
    fs.writeFileSync(paper.translation, makePdf(pages, { lines: 2 }));
    catalog.ensureProject(workspace, '', paper);
    sources[name] = path.basename(paper.source);
  }
  return { root, workspace, sources };
}

function session({ root, workspace }) {
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  const s = { app: null, win: null };

  s.start = async () => {
    // WCOMPARE_HIDE_WINDOW 등 실행 환경 변수는 그대로 넘긴다.
    s.app = await electron.launch({ executablePath,
      args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]),
        '--user-data-dir=' + path.join(root, 'profile')],
      env: { ...process.env, WCOMPARE_STORAGE_DIR: path.join(root, 'local'), WCOMPARE_WORKSPACE_DIR: workspace,
        WCOMPARE_CONTROL_SOCKET: path.join(root, 'ipc.sock') } });
    s.win = await s.app.firstWindow();
    await s.win.waitForSelector('#project-tabs', { state: 'attached' });
  };
  s.cleanup = async () => {
    await s.app?.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  };

  const tab = name => s.win.locator(
    `#project-tabs .project-tab[data-path$="/${name}.wcproj"], #project-tabs .project-tab:has-text("${name}")`);
  const shown = async name => {
    await expect(s.win.locator('#pdf-total')).toHaveText(String(PAGES[name]), { timeout: 15000 });
    await expect(s.win.locator('.pdf-pane[data-side=left]')).toHaveClass(/loaded/);
    await expect(tab(name)).toHaveAttribute('aria-selected', 'true', { timeout: 30000 });
  };
  s.open = async name => {
    await s.win.locator('.workspace-row[data-kind=project]').filter({ hasText: name + '.wcproj' }).click();
    await shown(name);
  };
  s.switchTo = async name => {
    await tab(name).click();
    await shown(name);
  };
  s.goTo = async page => {
    const input = s.win.locator('#pdf-page');
    await input.fill(String(page));
    await input.press('Enter');
    await expect(s.win.locator(`.pdf-pane .pdfViewer .page[data-page-number="${page}"]:visible`).first())
      .toBeInViewport({ timeout: 10000 });
    await input.blur();
    await expect(input).toHaveValue(String(page));
  };

  s.panel = async () => {
    await expect(s.win.locator('#btn-paper-notes')).toBeEnabled();
    if (await s.win.locator('#paper-notes').isHidden()) await s.win.click('#btn-paper-notes');
    await expect(s.win.locator('#paper-notes')).toBeVisible();
  };
  s.noteTab = async kind => {
    await s.panel();
    await s.win.click('#note-tab-' + kind);
    await expect(s.win.locator('#note-tab-' + kind)).toHaveAttribute('aria-selected', 'true');
  };
  // 일반·리뷰·쪽 메모를 쓴다. saved=false면 저장을 기다리지 않는다(방금 친 글도 학습 탭에 반영되는지 볼 때).
  s.write = async (kind, text, saved = true) => {
    await s.noteTab(kind);
    await expect(s.win.locator(EDITOR)).toBeEnabled();
    await s.win.fill(EDITOR, text);
    if (saved) await expect(s.win.locator('.paper-notes-status')).toHaveText('저장됨');
  };
  s.writePage = async (page, text) => {
    await s.goTo(page);
    await s.noteTab('page');
    await expect(s.win.locator('.paper-notes-pagehead')).toContainText(page + '쪽 메모');
    await s.write('page', text);
  };

  s.study = async () => {
    await s.noteTab('study');
    await expect(s.win.locator('#note-study')).toBeVisible();
  };
  // 학습 패널에서 지금 눈에 보이는 글. 입력 칸의 검색어나 가려진 답은 들어가지 않는다.
  s.studyText = () => s.win.locator('#note-study').innerText();
  s.search = query => s.win.fill('#study-search', query);
  s.expectFound = text => expect.poll(s.studyText, { timeout: 10000 }).toContain(text);
  s.expectNotFound = text => expect.poll(s.studyText, { timeout: 10000 }).not.toContain(text);
  return s;
}

// docx(zip)에서 본문 글만 꺼낸다. 문단마다 한 줄.
function docxText(file) {
  const zip = fs.readFileSync(file);
  expect(zip.subarray(0, 2).toString('latin1')).toBe('PK');
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  expect(end).toBeGreaterThan(0);
  let at = zip.readUInt32LE(end + 16);
  for (let i = zip.readUInt16LE(end + 10); i > 0; i--) {
    const nameLength = zip.readUInt16LE(at + 28);
    if (zip.toString('utf8', at + 46, at + 46 + nameLength) === 'word/document.xml') {
      const local = zip.readUInt32LE(at + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const data = zip.subarray(start, start + zip.readUInt32LE(at + 20));
      const xml = (zip.readUInt16LE(at + 10) ? zlib.inflateRawSync(data) : data).toString('utf8');
      return xml.replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    }
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  throw new Error('word/document.xml이 없습니다');
}

test('study tab searches only the current project, follows edits, and exports them to Word', async () => {
  test.setTimeout(180000);
  const fx = fixture();
  const s = session(fx);
  const out = path.join(fx.root, 'export', 'study.docx');
  fs.mkdirSync(path.dirname(out));
  try {
    await s.start();
    // 저장 대화상자는 main에서 가로챈다: 고른 경로만 흉내 내고, 받은 옵션을 적어 둔다.
    await s.app.evaluate(({ dialog }, file) => {
      global.studySaves = [];
      global.studyAnswer = { canceled: false, filePath: file };
      dialog.showSaveDialog = async (...args) => {
        global.studySaves.push(args.at(-1));
        return global.studyAnswer;
      };
    }, out);
    const saves = () => s.app.evaluate(() => global.studySaves);

    await s.open('alpha');
    await s.write('general', 'alphaonly 일반 메모 초안');
    await s.writePage(2, 'alpha 이쪽 첫 줄\nalpha 이쪽 근거 줄');

    // 학습 탭: 약속된 조작부가 있고, 검색어에 맞는 메모만 보인다.
    await s.study();
    for (const id of ['study-word', 'study-search', 'study-review']) await expect(s.win.locator('#' + id)).toBeVisible();
    await s.search('alphaonly');
    await s.expectFound('alphaonly 일반 메모 초안');
    await s.expectNotFound('alpha 이쪽 근거 줄');
    await s.search('근거');
    await s.expectFound('alpha 이쪽 근거 줄');
    await s.expectNotFound('alphaonly 일반 메모 초안');

    // 보기 상태는 프로젝트마다 따로다: 처음 여는 beta는 alpha의 학습 탭·열린 메모 패널을 물려받는다고
    // 가정하지 않고, 메모 패널과 학습 탭을 직접 연다. 학습 탭은 그 프로젝트의 메모만 찾는다.
    await s.open('beta');
    await s.write('general', 'betaonly 일반 메모');
    await s.study();
    await s.search('betaonly');
    await s.expectFound('betaonly 일반 메모');
    await s.search('alphaonly');
    await s.expectNotFound('alphaonly 일반 메모 초안');
    await s.expectNotFound('betaonly 일반 메모');

    // 돌아오면 손대지 않아도 alpha가 보던 그대로다: 메모 패널이 열려 있고 학습 탭이 골라져 있으며, alpha의 메모만 찾는다.
    // 방금 고친 글은 저장을 기다리지 않아도 검색과 내보내기에 들어간다.
    await s.switchTo('alpha');
    await expect(s.win.locator('#paper-notes')).toBeVisible();
    await expect(s.win.locator('#note-tab-study')).toHaveAttribute('aria-selected', 'true');
    await expect(s.win.locator('#note-study')).toBeVisible();
    await s.search('alphaonly');
    await s.expectFound('alphaonly 일반 메모 초안');
    await s.search('betaonly');
    await s.expectNotFound('betaonly 일반 메모');
    await s.write('general', 'alphaonly 일반 메모 고침본', false);
    await s.study();
    await s.search('고침본');
    await s.expectFound('alphaonly 일반 메모 고침본');
    await s.search('');

    // Word 내보내기: 저장 위치는 대화상자가 정하고, 문서에는 이 프로젝트의 최신 메모만 들어간다.
    await s.win.click('#study-word');
    await expect.poll(() => fs.existsSync(out), { timeout: 30000 }).toBe(true);
    const [options] = await saves();
    expect(String(options.defaultPath || '')).toMatch(/\.docx$/i);
    expect((options.filters || []).flatMap(filter => filter.extensions)).toContain('docx');
    await expect(s.win.locator('#study-word')).toBeEnabled({ timeout: 10000 });
    const text = docxText(out);
    expect(text).toContain('alphaonly 일반 메모 고침본');
    expect(text).toContain('alpha 이쪽 첫 줄');
    expect(text).toContain('alpha 이쪽 근거 줄');
    expect(text).not.toContain('초안');
    expect(text).not.toContain('betaonly');
    // 손대지 않은 리뷰 틀은 내보내지 않고, 렌더러의 경로도 문서에 새지 않는다.
    expect(text).not.toContain('강점');
    expect(text).not.toContain(fx.root);
    expect(fs.readdirSync(path.dirname(out))).toEqual(['study.docx']);

    // 대화상자를 취소하면 아무 파일도 쓰지 않는다.
    fs.rmSync(out);
    await s.app.evaluate(() => { global.studyAnswer = { canceled: true }; });
    await s.win.click('#study-word');
    await expect.poll(async () => (await saves()).length, { timeout: 30000 }).toBe(2);
    await expect(s.win.locator('#study-word')).toBeEnabled({ timeout: 10000 });
    expect(fs.readdirSync(path.dirname(out))).toEqual([]);
  } finally {
    await s.cleanup();
  }
});

test('review hides the answer of a multi-line page note until it is revealed', async () => {
  test.setTimeout(120000);
  const fx = fixture();
  const s = session(fx);
  try {
    await s.start();
    await s.open('gamma');
    await s.writePage(3, '삼쪽 핵심 질문\n둘째 줄 근거\n셋째 줄 결론');
    await s.study();

    await s.win.click('#study-review');
    const reveal = s.win.locator('#study-reveal');
    await expect(reveal).toBeVisible();
    await expect(reveal).toBeEnabled();
    expect(await s.studyText()).not.toContain('셋째 줄 결론');

    // 답을 보면 메모의 나머지 줄이 줄바꿈 그대로 나온다.
    await reveal.click();
    await expect.poll(s.studyText, { timeout: 10000 }).toMatch(/둘째 줄 근거[ \t]*\n\s*셋째 줄 결론/);
  } finally {
    await s.cleanup();
  }
});

test('PDF selection context menu appends a quote to that page\'s note', async () => {
  test.setTimeout(120000);
  const fx = fixture();
  const s = session(fx);
  const quote = 'Line 2 of page 2 lorem ipsum';
  try {
    await s.start();
    // 네이티브 메뉴는 뜨면 테스트가 멈춘다: 항목만 적어 두고 인용을 고른 것으로 한다.
    await s.app.evaluate(({ Menu }, label) => {
      global.menuLabels = null;
      Menu.prototype.popup = function ({ callback } = {}) {
        global.menuLabels = this.items.map(item => item.label);
        this.items.find(item => item.label === label)?.click();
        callback?.();
      };
    }, CITE);

    await s.open('alpha');
    await s.writePage(2, '기존 이쪽 메모');
    // 일반 탭으로 옮기고 패널을 닫아 둔다: 인용하면 패널이 열리고 쪽 메모로 와야 한다.
    await s.noteTab('general');
    await s.win.click('#btn-paper-notes');
    await expect(s.win.locator('#paper-notes')).toBeHidden();

    const span = s.win.locator('.pdf-pane[data-side=left] .page[data-page-number="2"] .textLayer span')
      .filter({ hasText: quote }).first();
    await expect(span).toBeVisible({ timeout: 20000 });
    await span.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await span.click({ button: 'right' });
    await expect.poll(() => s.app.evaluate(() => global.menuLabels), { timeout: 10000 }).toContain(CITE);

    await expect(s.win.locator('#paper-notes')).toBeVisible();
    await expect(s.win.locator('#note-tab-page')).toHaveAttribute('aria-selected', 'true');
    await expect(s.win.locator('.paper-notes-pagehead')).toContainText('2쪽 메모');
    const editor = s.win.locator(EDITOR);
    await expect(editor).toHaveValue(new RegExp(quote));
    // 있던 메모 뒤에 한 번만 덧붙고, 출처(파일 이름)가 따라온다.
    const note = await editor.inputValue();
    expect(note.indexOf('기존 이쪽 메모')).toBe(0);
    expect(note.split(quote)).toHaveLength(2);
    expect(note).toContain(fx.sources.alpha);
    expect(note).not.toContain(fx.root);

    // 저장된 메모다: 탭을 오가도 남아 있고, 학습 탭에서도 찾을 수 있다.
    await s.noteTab('general');
    await s.noteTab('page');
    await expect(editor).toHaveValue(note);
    await s.study();
    await s.search('lorem');
    await s.expectFound(quote);
  } finally {
    await s.cleanup();
  }
});
