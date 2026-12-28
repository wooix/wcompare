const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const papers = require('../src/main/paperProjects');
const { createProjectChat, detectReview, parseReview } = require('../src/main/projectChat');

const HASH = 'a'.repeat(64);

// <tmp>/<name>.wcproj/{project.wcproj, stash/<hash>/{original,ai}} with mocked runner and settings.
function setup(t, { reply } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-project-chat-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const project = name => {
    const projectDir = path.join(dir, `${name}.wcproj`);
    const root = path.join(projectDir, 'stash', HASH);
    fs.mkdirSync(path.join(root, 'original'), { recursive: true });
    fs.mkdirSync(path.join(root, 'ai'));
    fs.writeFileSync(path.join(projectDir, 'project.wcproj'), '{}');
    fs.writeFileSync(path.join(root, 'original', 'paper.pdf'), '%PDF-1.4 %%EOF');
    return { projectDir, root, aiDir: path.join(root, 'ai'), source: path.join(root, 'original', 'paper.pdf'),
      data: { sourceHash: HASH }, document: 'original' };
  };
  const state = {
    dir, project, calls: [], held: 0, released: 0,
    settings: { translate: { engine: 'claude', model: 'm1' } },
    papers: { 'k': project('alpha') },
    reply: reply || (() => '답변입니다'),
  };
  state.paper = state.papers.k;
  state.chatFile = path.join(state.paper.aiDir, 'chat.json');
  state.chat = createProjectChat({
    papers,
    resolvePaper: (wcId, key) => {
      const paper = wcId === 1 || wcId === 2 ? state.papers[key] : null;
      if (!paper) throw new Error('권한이 없습니다.');
      return paper;
    },
    holdPaper: () => { state.held++; return () => { state.released++; }; },
    getSettings: () => state.settings,
    agentInfo: translate => ({ engine: translate.engine, model: translate.model }),
    runAgent: async args => { state.calls.push(args); return state.reply(args, state.calls.length); },
  });
  return state;
}

// Answers a review prompt with valid JSON for exactly the pages it asks for.
const requested = prompt => /요청 페이지: ([\d, ]+)/.exec(prompt)[1].split(',').map(Number);
const reviewJson = (prompt, text = page => `${page}쪽 리뷰`) =>
  JSON.stringify({ pages: requested(prompt).map(page => ({ page, text: text(page) })) });
const texts = count => Array.from({ length: count }, (_, index) => `원문 ${index + 1}쪽 본문`);

test('detects only clear page-by-page review requests', () => {
  const on = { page: 2, pageCount: 5 };
  assert.deepEqual(detectReview('페이지별로 리뷰 써줘', on), [1, 2, 3, 4, 5]);
  assert.deepEqual(detectReview('빠짐없이 각 페이지 리뷰를 작성해 주세요', on), [1, 2, 3, 4, 5]);
  assert.deepEqual(detectReview('Please write a page-by-page review', on), [1, 2, 3, 4, 5]);
  assert.deepEqual(detectReview('Can you write review notes for each page?', on), [1, 2, 3, 4, 5]);
  assert.deepEqual(detectReview('이 논문이 페이지별로 어떤지 리뷰 남겨줘', on), [1, 2, 3, 4, 5]);
  assert.deepEqual(detectReview('2~4페이지를 페이지별로 리뷰해줘', on), [2, 3, 4]);
  assert.deepEqual(detectReview('2페이지부터 3페이지까지 페이지별 리뷰 써줘', on), [2, 3]);
  assert.deepEqual(detectReview('write a page-by-page review of pages 4 to 9', on), [4, 5]);
  assert.deepEqual(detectReview('3페이지 리뷰를 페이지 메모에 추가해줘', on), [3]);
  assert.deepEqual(detectReview('add a review of page 5 to the page notes', on), [5]);
  assert.deepEqual(detectReview('현재 페이지 리뷰를 페이지 메모에 써줘', on), [2]);
  assert.deepEqual(detectReview('페이지별 리뷰 써줘 9페이지만', on), []);

  // Plain imperatives, with and without "page by page".
  for (const text of [
    '페이지별 리뷰를 해', '페이지별 리뷰를 해라', '페이지별 리뷰', '페이지별 리뷰해 줘', '페이지별로 리뷰해줄래?',
    '페이지별로 3~5문장씩 리뷰 써줘', 'page-by-page review',
  ]) assert.deepEqual(detectReview(text, on), [1, 2, 3, 4, 5], text);
  assert.deepEqual(detectReview('1~3쪽 리뷰해줘', on), [1, 2, 3]);
  assert.deepEqual(detectReview('2페이지만 리뷰해 줘', on), [2]);
  assert.deepEqual(detectReview('3페이지 리뷰해', on), [3]);
  assert.deepEqual(detectReview('review pages 1, 3 and 5', on), [1, 3, 5]);

  // A named scope is never widened to the whole document.
  assert.deepEqual(detectReview('1, 3, 5페이지 리뷰해줘', on), [1, 3, 5]);
  assert.deepEqual(detectReview('1쪽, 3~4쪽 리뷰해줘', on), [1, 3, 4]);
  assert.deepEqual(detectReview('3~5 페이지별 리뷰', on), [3, 4, 5]);
  assert.deepEqual(detectReview('현재 페이지만 리뷰해줘', on), [2]);
  assert.deepEqual(detectReview('현재 페이지만 리뷰해줘', { page: 0, pageCount: 5 }), []);
  assert.deepEqual(detectReview('전체 5쪽 중 2쪽만 페이지별로 리뷰해줘', on), [2]);

  for (const text of [
    '이 논문의 핵심 기여가 뭐야?', '3페이지 요약해줘', '리뷰 써줘', '페이지별 리뷰는 어떻게 써?',
    '페이지별 리뷰는 하지 마', '페이지별 리뷰 말고 요약해줘', '페이지별 리뷰가 있어?',
    'What is a page-by-page review?', "don't write a page-by-page review",
    'Do not add review notes for each page', '', null,
    // Information, or a review that already exists.
    '페이지별 리뷰가 뭔지 설명해줘', '페이지별 리뷰를 했어', '2페이지 리뷰 기록이 사라졌어', '3페이지 리뷰 해석이 이상해',
    '3페이지 리뷰 있어?', 'is the review of page 3 good', '문서 전체를 리뷰해줘',
    // Only to be shown, or not to be saved.
    '페이지별 리뷰 보여줘', '페이지별로 리뷰해서 채팅에만 보여줘', '2페이지 리뷰해서 보여줘', 'show me a page-by-page review',
    '페이지별 리뷰를 저장하지 말고 써줘',
    // A page limit that cannot be read must not become the whole document.
    '페이지별 리뷰 써줘 1~3만', '첫 페이지만 리뷰해줘', '홀수 페이지만 페이지별로 리뷰해줘', '페이지별로 리뷰해줘 마지막 쪽만',
  ]) assert.equal(detectReview(text, on), null, String(text));

  // A command followed by instructions for the content: "설명", "왜", "무엇" there are not questions.
  for (const text of [
    '페이지별 리뷰를 해줘. 페이지마다 영문을 한국어로 설명해줘.',
    '페이지별로 리뷰하고 수식 설명도 추가해줘',
    '페이지별 리뷰를 해줘. 왜 중요한지 적어줘',
    '페이지마다 영문을 한국어로 설명해줘. 페이지별 리뷰를 해줘.',
    '페이지별 리뷰 써줘. 각 페이지의 수식이 무엇을 뜻하는지 설명해 주세요',
    '페이지별 리뷰를 해 주세요.\n왜 중요한지도 적어 주세요.',
    'Write a page-by-page review. Explain why each equation matters.',
  ]) assert.deepEqual(detectReview(text, on), [1, 2, 3, 4, 5], text);
  assert.deepEqual(detectReview('3쪽을 리뷰하고 수식 설명도 추가해줘', on), [3]);
  assert.deepEqual(detectReview('2~4쪽 리뷰를 해줘. 왜 중요한지 적어줘', on), [2, 3, 4]);

  // Still questions, refusals or display only, even with a command-like phrase in them.
  for (const text of [
    '페이지별 리뷰를 해줄 수 있는지 설명해줘', '페이지별 리뷰해줘라고 하면 어떻게 돼',
    '페이지별로 리뷰하고 싶은데 왜 안 되는지 설명해줘', '페이지별로 리뷰하고 나면 뭐가 달라지는지 설명해줘',
    '페이지별 리뷰를 해줘. 그런데 리뷰가 뭐야?', '페이지별 리뷰를 해줘. 그런데 리뷰가 뭐야. 적어줘',
    '페이지별 리뷰를 했어. 왜 중요한지 적어줘', '페이지별 리뷰를 해줘. 아니, 하지 마. 왜 필요한지 설명해줘',
    '페이지별로 리뷰하고 왜 중요한지 채팅에만 보여줘', '페이지별 리뷰를 해줘. 첫 페이지만 설명해줘',
    'How do I write a page-by-page review? Explain why it matters.',
    "Don't write a page-by-page review. Explain why it matters.",
  ]) assert.equal(detectReview(text, on), null, text);

  // The button is always a request; its text only narrows the pages.
  assert.deepEqual(detectReview('', { ...on, explicit: true }), [1, 2, 3, 4, 5]);
  assert.deepEqual(detectReview('pages 2-3', { ...on, explicit: true }), [2, 3]);
  assert.deepEqual(detectReview('이 페이지만', { ...on, explicit: true }), [2]);

  // The sentences the review form sends: a page count is not a page, and the user's additional
  // request does not change the chosen scope.
  const form = (target, extra = '') => `${target} 리뷰해서 해당 쪽 메모에 저장해 줘. 이미 있는 메모는 지우지 말고 덧붙여 줘.${extra ? `\n\n추가 요청: ${extra}` : ''}`;
  const explicit = { ...on, explicit: true };
  assert.deepEqual(detectReview(form('전체 5쪽을 쪽마다'), explicit), [1, 2, 3, 4, 5]);
  assert.deepEqual(detectReview(form('문서 전체를 쪽마다'), explicit), [1, 2, 3, 4, 5]);
  assert.deepEqual(detectReview(form('3쪽을'), explicit), [3]);
  assert.deepEqual(detectReview(form('2–4쪽을 쪽마다'), explicit), [2, 3, 4]);
  assert.deepEqual(detectReview(form('3쪽을', '1쪽 수식과 비교해 줘'), explicit), [3]);
  assert.deepEqual(detectReview(form('전체 5쪽을 쪽마다', '2쪽은 자세히'), explicit), [1, 2, 3, 4, 5]);
  assert.deepEqual(detectReview(form('1, 3, 5쪽을 쪽마다'), explicit), [1, 3, 5]);
  assert.deepEqual(detectReview(form('2–4쪽을 쪽마다', '왜 중요한지 적어줘.\n1쪽 수식 설명도 추가해줘'), explicit), [2, 3, 4]);
  assert.deepEqual(detectReview(form('문서 전체를 쪽마다', '페이지마다 영문을 한국어로 설명해줘. 보여주지는 마'), explicit), [1, 2, 3, 4, 5]);
  assert.deepEqual(detectReview(form('9쪽을'), explicit), []);
});

test('an unreadable chat file is set aside, never overwritten', async t => {
  for (const broken of ['{"format":"wcompare-project-chat","messages":[{"role":"user","text":"옛 대', '{"format":"other","messages":[]}']) {
    const s = setup(t);
    fs.writeFileSync(s.chatFile, broken);
    assert.deepEqual(s.chat.load(1, 'k').messages, []);
    assert.deepEqual(fs.readdirSync(s.paper.aiDir), ['chat.json']); // reading moves nothing
    assert.equal(fs.readFileSync(s.chatFile, 'utf8'), broken);

    const result = await s.chat.send(1, 'k', { text: '안녕' });
    assert.equal(result.messages.length, 2);
    const files = fs.readdirSync(s.paper.aiDir).sort();
    assert.equal(files.length, 2);
    assert.equal(files[0], 'chat.json');
    assert.match(files[1], /^chat\.unreadable-\d{14}-[0-9a-f]{6}\.json$/);
    assert.equal(fs.readFileSync(path.join(s.paper.aiDir, files[1]), 'utf8'), broken);
    assert.equal(JSON.parse(fs.readFileSync(s.chatFile, 'utf8')).messages.length, 2);

    await s.chat.send(1, 'k', { text: '다시' });
    assert.equal(fs.readdirSync(s.paper.aiDir).length, 2); // a readable file is not moved again
    assert.equal(s.chat.load(1, 'k').messages.length, 4);
  }
});

test('review output must be strict JSON for exactly the requested pages', () => {
  const ok = '{"pages":[{"page":2,"text":" 둘 "},{"page":1,"text":"하나"}]}';
  assert.deepEqual(parseReview(ok, [1, 2]), [{ page: 1, text: '하나' }, { page: 2, text: '둘' }]);
  assert.deepEqual(parseReview('```json\n' + ok + '\n```', [1, 2]).length, 2);
  assert.equal(parseReview(JSON.stringify({ pages: [{ page: 1, text: 'x'.repeat(50000) }] }), [1])[0].text.length, 6000);
  for (const bad of [
    '리뷰입니다: ' + ok, '{"pages":[{"page":1,"text":"하나"}]}',
    '{"pages":[{"page":1,"text":"a"},{"page":1,"text":"b"}]}', '{"pages":[{"page":1,"text":"a"},{"page":3,"text":"b"}]}',
    '{"pages":[{"page":1,"text":"a"},{"page":2,"text":"b"},{"page":3,"text":"c"}]}',
    '{"pages":[{"page":1,"text":"a"},{"page":2,"text":"  "}]}', '{"pages":[{"page":"1","text":"a"},{"page":2,"text":"b"}]}',
    '{"pages":[{"page":1,"text":"a","x":1},{"page":2,"text":"b"}]}', '{"pages":[],"ok":true}', '[]', 'null', '',
  ]) assert.throws(() => parseReview(bad, [1, 2]), undefined, bad);
});

test('load on a project without a chat returns an empty session and writes nothing', t => {
  const s = setup(t);
  const before = fs.readdirSync(s.paper.aiDir);
  const loaded = s.chat.load(1, 'k');
  assert.deepEqual(loaded.messages, []);
  assert.equal(loaded.busy, false);
  assert.equal(loaded.engine, 'claude');
  assert.equal(loaded.model, 'm1');
  assert.match(loaded.sessionId, /^[\w-]{8,}$/);
  assert.equal(s.chat.load(2, 'k').sessionId, loaded.sessionId);
  assert.deepEqual(fs.readdirSync(s.paper.aiDir), before);
  assert.throws(() => s.chat.load(1, 'unknown'), /권한/);
  assert.throws(() => s.chat.load(9, 'k'), /권한/);
});

test('chat runs in the project folder with the current settings and continues the session', async t => {
  const s = setup(t);
  papers.saveNotes(s.paper, { general: '일반 메모 내용', pages: { 2: '2쪽 기존 메모' } });
  const progress = [];
  const first = await s.chat.send(1, 'k', { text: '  이 논문의 기여는?  ', page: 2, pageCount: 3, pageTexts: texts(3) },
    detail => progress.push(detail));

  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].cwd, path.dirname(path.dirname(s.paper.root)));
  assert.deepEqual(s.calls[0].translate, { engine: 'claude', model: 'm1' });
  assert.ok(s.calls[0].signal instanceof AbortSignal);
  const prompt = s.calls[0].prompt;
  for (const part of ['project.wcproj', `stash/${HASH}/original/paper.pdf`, '원문 2쪽 본문', '일반 메모 내용', '2쪽 기존 메모', '이 논문의 기여는?']) {
    assert.ok(prompt.includes(part), part);
  }
  assert.equal(prompt.includes('원문 1쪽 본문'), false);
  assert.equal(prompt.includes(s.dir), false); // no absolute paths
  assert.ok(progress.length > 0);
  assert.deepEqual(first.messages, [
    { role: 'user', text: '이 논문의 기여는?' },
    { role: 'assistant', text: '답변입니다', engine: 'claude', model: 'm1' },
  ]);
  assert.equal(first.busy, false);
  assert.equal(first.writtenPages, undefined);
  assert.equal(s.held, 1);
  assert.equal(s.released, 1);

  // Settings are read again at the next prompt, and the history travels in the prompt.
  s.settings = { translate: { engine: 'codex', model: 'm2' } };
  s.reply = () => '두 번째 답변';
  const second = await s.chat.send(2, 'k', { text: '더 자세히' });
  assert.deepEqual(s.calls[1].translate, { engine: 'codex', model: 'm2' });
  assert.ok(s.calls[1].prompt.includes('이 논문의 기여는?'));
  assert.ok(s.calls[1].prompt.includes('답변입니다'));
  assert.equal(second.messages.length, 4);
  assert.equal(second.messages[3].engine, 'codex');
  assert.equal(second.sessionId, first.sessionId);

  const saved = JSON.parse(fs.readFileSync(s.chatFile, 'utf8'));
  assert.equal(saved.format, 'wcompare-project-chat');
  assert.equal(saved.sessionId, first.sessionId);
  assert.equal(saved.messages.length, 4);
  assert.deepEqual(fs.readdirSync(s.paper.aiDir), ['chat.json']); // no temporary file left
  assert.deepEqual(papers.loadNotes(s.paper).pages, { 2: '2쪽 기존 메모' }); // chat never touches notes
  await assert.rejects(s.chat.send(1, 'k', { text: '   ' }), /내용/);
});

test('questions and refusals about reviews never write notes', async t => {
  const s = setup(t);
  for (const text of ['페이지별 리뷰는 어떻게 써?', '페이지별 리뷰는 하지 마']) {
    const result = await s.chat.send(1, 'k', { text, page: 1, pageCount: 2, pageTexts: texts(2) });
    assert.equal(result.writtenPages, undefined);
  }
  assert.equal(s.calls.every(call => !call.prompt.includes('요청 페이지:')), true);
  assert.deepEqual(papers.loadNotes(s.paper).pages, {});
});

test('a page-by-page review is appended to page notes in batches', async t => {
  const s = setup(t, { reply: ({ prompt }) => reviewJson(prompt) });
  papers.saveNotes(s.paper, { general: '일반', review: '내 리뷰', pages: { 2: '내가 쓴 2쪽 메모' } });
  const progress = [];
  const result = await s.chat.send(1, 'k', { text: '페이지별로 리뷰 써줘', page: 1, pageCount: 5, pageTexts: texts(5) },
    detail => progress.push(detail));

  assert.deepEqual(s.calls.map(call => requested(call.prompt)), [[1, 2, 3, 4], [5]]);
  assert.ok(s.calls[0].prompt.includes('원문 3쪽 본문'));
  assert.equal(s.calls[0].prompt.includes('원문 5쪽 본문'), false);
  assert.deepEqual(result.writtenPages, [1, 2, 3, 4, 5]);
  assert.deepEqual(result.messages[0], { role: 'user', text: '페이지별로 리뷰 써줘', pages: [1, 2, 3, 4, 5] });
  assert.deepEqual(result.messages[1].pages, [1, 2, 3, 4, 5]);
  assert.ok(progress.some(line => line.includes('5')));

  const notes = papers.loadNotes(s.paper);
  assert.equal(notes.general, '일반');
  assert.equal(notes.review, '내 리뷰');
  assert.equal(notes.pages[2], '내가 쓴 2쪽 메모\n\n[AI 리뷰 · claude m1]\n2쪽 리뷰');
  assert.equal(notes.pages[5], '[AI 리뷰 · claude m1]\n5쪽 리뷰');

  // The same review again adds nothing.
  const again = await s.chat.send(1, 'k', { review: true, text: '', pageCount: 5, pageTexts: texts(5) });
  assert.deepEqual(again.writtenPages, []);
  assert.deepEqual(papers.loadNotes(s.paper), notes);
});

test('the review button honours a page scope and skips pages without text', async t => {
  const s = setup(t, { reply: ({ prompt }) => reviewJson(prompt) });
  const pageTexts = ['하나', '', '셋', '넷'];
  const result = await s.chat.send(1, 'k', { review: true, text: '2~3페이지', pageCount: 4, pageTexts });
  assert.deepEqual(s.calls.map(call => requested(call.prompt)), [[3]]);
  assert.deepEqual(result.writtenPages, [3]);
  assert.match(result.messages[1].text, /2쪽/);
  assert.deepEqual(Object.keys(papers.loadNotes(s.paper).pages), ['3']);

  await assert.rejects(s.chat.send(1, 'k', { review: true, text: '9페이지', pageCount: 4, pageTexts }), /범위/);
  await assert.rejects(s.chat.send(1, 'k', { review: true, text: '2페이지', pageCount: 4, pageTexts }), /텍스트/);
  assert.equal(s.calls.length, 1);
});

test('malformed review output is retried once and then fails without writing', async t => {
  const s = setup(t, { reply: ({ prompt }, call) => (call === 1 ? '리뷰를 썼습니다!' : reviewJson(prompt)) });
  const fixed = await s.chat.send(1, 'k', { text: '페이지별 리뷰 써줘', pageCount: 2, pageTexts: texts(2) });
  assert.equal(s.calls.length, 2);
  assert.ok(s.calls[1].prompt.includes('형식이 맞지 않아'));
  assert.deepEqual(fixed.writtenPages, [1, 2]);

  const bad = setup(t, { reply: () => '{"pages":[{"page":1,"text":"하나"},{"page":7,"text":"엉뚱한 쪽"}]}' });
  await assert.rejects(bad.chat.send(1, 'k', { text: '페이지별 리뷰 써줘', pageCount: 2, pageTexts: texts(2) }), /형식/);
  assert.equal(bad.calls.length, 2);
  assert.deepEqual(papers.loadNotes(bad.paper).pages, {});
  assert.equal(fs.existsSync(bad.chatFile), false);
  assert.deepEqual(bad.chat.load(1, 'k').messages, []);
  assert.equal(bad.released, 1);
});

test('a failure after some batches reports only what was really saved', async t => {
  const s = setup(t, { reply: ({ prompt }, call) => { if (call > 1) throw new Error('엔진 오류'); return reviewJson(prompt); } });
  const result = await s.chat.send(1, 'k', { text: '페이지별 리뷰 써줘', pageCount: 5, pageTexts: texts(5) });
  assert.deepEqual(result.writtenPages, [1, 2, 3, 4]);
  assert.match(result.messages[1].text, /실패/);
  assert.deepEqual(Object.keys(papers.loadNotes(s.paper).pages), ['1', '2', '3', '4']);
});

test('cancel aborts the request and records nothing', async t => {
  let started;
  const running = new Promise(resolve => { started = resolve; });
  const s = setup(t, { reply: ({ signal }) => { started(signal); return new Promise(() => {}); } });
  const pending = s.chat.send(1, 'k', { text: '페이지별 리뷰 써줘', pageCount: 2, pageTexts: texts(2) });
  const signal = await running;
  assert.equal(s.chat.load(1, 'k').busy, true);
  await assert.rejects(s.chat.send(2, 'k', { text: '안녕' }), /답변 중/);
  assert.equal(s.chat.cancel(1, 'other'), false);
  assert.equal(s.chat.cancel(2, 'k'), false);
  assert.equal(s.chat.cancel(1, 'k'), true);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(signal.aborted, true);
  assert.equal(s.chat.load(1, 'k').busy, false);
  assert.equal(fs.existsSync(s.chatFile), false);
  assert.deepEqual(papers.loadNotes(s.paper).pages, {});
  assert.equal(s.released, 1);

  const next = s.chat.send(1, 'k', { text: '안녕' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.chat.cancelForWebContents(2), false);
  assert.equal(s.chat.cancelForWebContents(1), true);
  await assert.rejects(next, { name: 'AbortError' });
  const last = s.chat.send(1, 'k', { text: '안녕' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.chat.cancelAll(), true);
  await assert.rejects(last, { name: 'AbortError' });
  assert.equal(s.chat.cancelAll(), false);
});

test('reset starts a new session and projects stay independent', async t => {
  const s = setup(t);
  s.papers.other = s.project('beta');
  await s.chat.send(1, 'k', { text: '알파 질문' });
  const other = await s.chat.send(1, 'other', { text: '베타 질문' });
  assert.equal(s.calls[1].cwd, s.papers.other.projectDir);
  assert.equal(s.calls[1].prompt.includes('알파 질문'), false);
  const before = s.chat.load(1, 'k');
  assert.notEqual(before.sessionId, other.sessionId);

  const fresh = s.chat.reset(1, 'k');
  assert.deepEqual(fresh.messages, []);
  assert.notEqual(fresh.sessionId, before.sessionId);
  assert.equal(fs.existsSync(s.chatFile), false);
  assert.equal(s.chat.load(1, 'k').sessionId, fresh.sessionId);
  assert.equal(s.chat.load(1, 'other').messages.length, 2);

  await s.chat.send(1, 'k', { text: '새 질문' });
  assert.equal(s.calls[2].prompt.includes('알파 질문'), false);
  assert.equal(s.chat.load(1, 'k').sessionId, fresh.sessionId);
});

test('reset during a request cancels it and discards its answer', async t => {
  let started;
  const running = new Promise(resolve => { started = resolve; });
  const s = setup(t, { reply: () => { started(); return new Promise(() => {}); } });
  const pending = s.chat.send(1, 'k', { text: '안녕' });
  await running;
  assert.equal(s.chat.reset(1, 'k').busy, false);
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(fs.existsSync(s.chatFile), false);
});

test('linked or malformed project folders are refused before the agent starts', async t => {
  const s = setup(t);
  const real = s.project('real');
  const link = path.join(s.dir, 'link.wcproj');
  fs.symlinkSync(real.projectDir, link);
  const linkedRoot = path.join(link, 'stash', HASH);
  s.papers.linked = { ...real, root: linkedRoot, aiDir: path.join(linkedRoot, 'ai') };

  const plain = path.join(s.dir, 'plain', 'stash', HASH);
  fs.mkdirSync(path.join(plain, 'ai'), { recursive: true });
  s.papers.plain = { root: plain, aiDir: path.join(plain, 'ai') };

  const noFile = s.project('nofile');
  fs.rmSync(path.join(noFile.projectDir, 'project.wcproj'));
  s.papers.nofile = noFile;

  const linkedNotes = s.project('notes');
  fs.symlinkSync(s.dir, path.join(linkedNotes.root, 'annotations'));
  s.papers.notes = linkedNotes;

  const linkedChat = s.project('chat');
  fs.writeFileSync(path.join(s.dir, 'outside.json'), '{}');
  fs.symlinkSync(path.join(s.dir, 'outside.json'), path.join(linkedChat.aiDir, 'chat.json'));
  s.papers.chat = linkedChat;

  s.papers.elsewhere = { ...real, aiDir: s.dir };

  for (const key of ['linked', 'plain', 'nofile', 'notes', 'chat', 'elsewhere']) {
    assert.throws(() => s.chat.load(1, key), /프로젝트 폴더/, key);
    await assert.rejects(s.chat.send(1, key, { text: '안녕' }), /프로젝트 폴더/, key);
    assert.throws(() => s.chat.reset(1, key), /프로젝트 폴더/, key);
  }
  assert.equal(s.calls.length, 0);
  assert.equal(s.held, 0);
  assert.equal(fs.readFileSync(path.join(s.dir, 'outside.json'), 'utf8'), '{}');
});

test('links inside the project are left out of the file list', async t => {
  const s = setup(t);
  fs.writeFileSync(path.join(s.dir, 'secret.txt'), 'x');
  fs.symlinkSync(path.join(s.dir, 'secret.txt'), path.join(s.paper.root, 'original', 'linked-secret.txt'));
  fs.writeFileSync(path.join(s.paper.root, 'original', '.hidden'), 'x');
  await s.chat.send(1, 'k', { text: '안녕' });
  assert.equal(s.calls[0].prompt.includes('linked-secret'), false);
  assert.equal(s.calls[0].prompt.includes('.hidden'), false);
  assert.ok(s.calls[0].prompt.includes('paper.pdf'));
});
