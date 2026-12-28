// test/documentFormats.test.js — 문서 형식 창구(main/documentFormats.js)와 PowerPoint 어댑터.
// soffice·python·번역 CLI 대신 가짜를 끼운다. 가짜 덱은 { slides, notes, segments } JSON 파일이다.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const types = require('../src/shared/documentTypes');
const documentFormats = require('../src/main/documentFormats');
const powerpoint = require('../src/main/powerpointFormat');
const paperProjects = require('../src/main/paperProjects');

const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const DECK = {
  slides: 2,
  notes: { 1: '첫 장 노트', 2: '  ', x: 'bad' },
  segments: [
    { id: 's1/title', text: 'Hello' }, { id: 's1/body', text: '  World  ' }, { id: 's1/empty', text: ' ' },
    { id: 's2/cell', text: 'Hello' }, { id: 's2/body', text: 'Line one\nLine two' },
  ],
};

const translatedNote = text => (typeof text === 'string' && text.trim() ? `번역 노트\n${text}` : text);

function fixture(t, { answer, deck = DECK, unreadable } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-docformat-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dirs = Object.fromEntries(['workspace', 'storage', 'outside', 'tmp'].map(name => [name, path.join(root, name)]));
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir);
  const calls = { convert: [], inspect: [], rewrite: [], agent: [] };
  const officeConvert = {
    async convert(input, output, { signal } = {}) {
      signal?.throwIfAborted();
      calls.convert.push(`${path.extname(input)}>${path.extname(output)}`);
      if (path.extname(output) === '.pdf') fs.writeFileSync(output, `%PDF-1.4\n${crypto.randomUUID()}\n${fs.readFileSync(input, 'utf8')}\n%%EOF\n`);
      else fs.copyFileSync(input, output);
    },
  };
  const pptx = {
    async inspect(input) {
      assert.equal(path.extname(input), '.pptx');
      calls.inspect.push(input);
      if (unreadable?.test(path.basename(input))) throw new Error('읽을 수 없는 덱');
      return JSON.parse(fs.readFileSync(input, 'utf8'));
    },
    async rewrite(input, output, translations) {
      assert.equal(path.extname(input), '.pptx');
      calls.rewrite.push(translations);
      const source = JSON.parse(fs.readFileSync(input, 'utf8'));
      // 실제 pptx.py처럼 노트에도 번역을 쓴다(번역 아래에 원문이 남는다).
      fs.writeFileSync(output, JSON.stringify({ ...source,
        notes: Object.fromEntries(Object.entries(source.notes || {}).map(([page, text]) => [page, translatedNote(text)])),
        segments: source.segments.map(s => ({ ...s, text: translations[s.id] ?? s.text })) }), { flag: 'wx' });
    },
  };
  const runAgent = async ({ cwd, prompt, signal, translate }) => {
    signal?.throwIfAborted();
    const entries = JSON.parse(prompt.split('\n').pop());
    calls.agent.push({ cwd, entries, translate, files: fs.readdirSync(cwd) });
    return (answer || (list => JSON.stringify(Object.fromEntries(list.map(e => [e.id, `번역:${e.text.trim()}`])))))(entries, calls.agent.length);
  };
  const formats = documentFormats.create();
  formats.register(powerpoint.create({ pptx, officeConvert, runAgent, tmpdir: dirs.tmp }));
  const write = (name, content = deck) => {
    const file = path.join(dirs.outside, name);
    fs.writeFileSync(file, JSON.stringify(content));
    return file;
  };
  const options = { storageDir: dirs.storage, workspaceDir: dirs.workspace };
  const open = async (input) => {
    const prepared = await formats.prepare(input, options);
    const paper = paperProjects.ensure(dirs.workspace, prepared.path, dirs.storage);
    prepared.attach(paper);
    return { prepared, paper };
  };
  return { root, dirs, calls, formats, write, options, open };
}

test('documentTypes: 확장자로 종류를 가린다(대소문자 무시)', () => {
  assert.equal(types.documentType('/a/b.PDF'), 'pdf');
  assert.equal(types.documentType('/a/deck.PpTx'), 'powerpoint');
  assert.equal(types.documentType('C:\\a\\deck.ppt'), 'powerpoint');
  assert.equal(types.documentType('/a/pptx'), null);
  assert.equal(types.documentType('/a.pptx/readme'), null);
  assert.equal(types.documentType(null), null);
  assert.deepEqual([...types.viewExtensions], ['pdf', 'pptx', 'ppt']);
  assert.equal(types.isViewable('x.ppt'), true);
  assert.equal(types.isViewable('x.docx'), false);
  assert.equal(types.isPowerPoint('x.PPTX'), true);
  assert.equal(types.isPowerPoint('x.pdf'), false);
});

test('PDF는 그대로 지나간다: 경로 유지, 메타데이터·형식 번역 없음', async (t) => {
  const f = fixture(t);
  const pdf = path.join(f.dirs.outside, 'paper.pdf');
  fs.writeFileSync(pdf, '%PDF-1.4\nplain\n%%EOF\n');
  const prepared = await f.formats.prepare(pdf, f.options);
  assert.equal(prepared.path, pdf);
  const paper = paperProjects.ensure(f.dirs.workspace, pdf, f.dirs.storage);
  prepared.attach(paper);
  assert.equal(f.formats.metadata(paper), null);
  assert.equal(f.formats.summary(paper), null);
  assert.equal(f.formats.startTranslation(paper, { output: path.join(f.root, 'x.pdf') }), null);
  assert.deepEqual(f.calls.convert, []);
  await assert.rejects(f.formats.prepare(path.join(f.dirs.outside, 'a.docx'), f.options), /지원하지 않는/);
});

test('pptx: 한 번만 변환해 해시별 캐시에 두고, 논문에 원본과 기록을 들인다', async (t) => {
  const f = fixture(t);
  const deck = f.write('abc.pptx');
  const { prepared, paper } = await f.open(deck);
  const hash = sha(deck);
  assert.equal(prepared.path, path.join(f.dirs.storage, 'documents', hash, 'abc.pdf'));
  assert.ok(fs.readFileSync(prepared.path, 'utf8').endsWith(`%wcompare-native-sha256:${hash}\n`));
  assert.equal(paper.data.name, 'abc.pdf');
  assert.equal(paper.document, undefined);

  const meta = f.formats.metadata(paper);
  assert.deepEqual(meta, {
    type: 'powerpoint', name: 'abc.pptx',
    source: path.join(paper.root, 'original', 'abc.pptx'),
    translation: path.join(paper.root, 'translation', 'abc.ko.pptx'),
    notes: { 1: '첫 장 노트' },
  });
  assert.equal(sha(meta.source), hash);
  assert.deepEqual(f.formats.summary(paper), { type: 'powerpoint', name: 'abc.pptx', notes: { 1: '첫 장 노트' } });
  assert.ok(fs.existsSync(path.join(paper.aiDir, 'document-format.json')));

  // 다시 열어도, 이름만 바꾼 같은 파일을 열어도 변환하지 않고 같은 미리보기(=같은 논문)다.
  const again = await f.open(deck);
  const renamed = await f.open(f.write('renamed.pptx'));
  assert.equal(again.prepared.path, prepared.path);
  assert.equal(renamed.prepared.path, prepared.path);
  assert.equal(renamed.paper.root, paper.root);
  assert.deepEqual(f.calls.convert, ['.pptx>.pdf']);
  assert.equal(fs.readFileSync(deck, 'utf8'), JSON.stringify(DECK)); // 사용자 원본은 그대로
});

test("이름이 '.ko'로 끝나는 덱도 번역본으로 오인되지 않는다", async (t) => {
  const f = fixture(t);
  f.write('talk.pptx', { ...DECK, slides: 3 });
  const { prepared, paper } = await f.open(f.write('talk.ko.pptx'));
  assert.equal(path.basename(prepared.path), 'talk-ko.pdf');
  assert.equal(paper.document, undefined);
  assert.equal(f.formats.metadata(paper).name, 'talk.ko.pptx');
});

test('논문 폴더 안의 원본을 직접 열면 변환 없이 그 논문의 PDF를 돌려준다', async (t) => {
  const f = fixture(t);
  const { paper } = await f.open(f.write('abc.pptx'));
  fs.rmSync(path.join(f.dirs.storage, 'documents'), { recursive: true });
  const prepared = await f.formats.prepare(f.formats.metadata(paper).source, f.options);
  assert.equal(prepared.path, paper.source);
  prepared.attach(paper);
  assert.equal(f.calls.convert.length, 1);
  assert.equal(fs.existsSync(path.join(f.dirs.storage, 'documents')), false);
});

test('캐시가 사라져도 작업 폴더의 미리보기를 되살려 같은 논문으로 연다', async (t) => {
  const f = fixture(t);
  const deck = f.write('abc.pptx');
  const first = await f.open(deck);
  const bytes = fs.readFileSync(first.prepared.path);
  fs.rmSync(path.join(f.dirs.storage, 'documents'), { recursive: true });
  const second = await f.open(deck);
  assert.equal(second.prepared.path, first.prepared.path);
  assert.ok(fs.readFileSync(second.prepared.path).equals(bytes));
  assert.equal(second.paper.root, first.paper.root);
  assert.equal(f.calls.convert.length, 1);

  // 작업 폴더에도 없으면 새로 변환한다(내용이 달라지므로 다른 논문이다).
  fs.rmSync(path.join(f.dirs.storage, 'documents'), { recursive: true });
  const fresh = await f.formats.prepare(deck, { storageDir: f.dirs.storage, workspaceDir: f.dirs.tmp });
  assert.equal(f.calls.convert.length, 2);
  assert.notEqual(sha(fresh.path), first.paper.data.sourceHash);
});

test('attach: 다른 내용의 같은 이름 파일은 덮어쓰지 않고, 논문이 다르면 거부한다', async (t) => {
  const f = fixture(t);
  const deck = f.write('abc.pptx');
  const prepared = await f.formats.prepare(deck, f.options);
  const paper = paperProjects.ensure(f.dirs.workspace, prepared.path, f.dirs.storage);
  const target = path.join(paper.root, 'original', 'abc.pptx');
  fs.writeFileSync(target, 'someone else');
  assert.throws(() => prepared.attach(paper), /같은 이름의 다른 파일/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'someone else');
  assert.equal(f.formats.metadata(paper), null);

  fs.rmSync(target);
  fs.writeFileSync(deck, 'edited after opening');
  assert.throws(() => prepared.attach(paper), /변경되었습니다/);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), ['abc.pdf']);

  const pdf = path.join(f.dirs.outside, 'other.pdf');
  fs.writeFileSync(pdf, '%PDF-1.4\nother\n%%EOF\n');
  assert.throws(() => prepared.attach(paperProjects.ensure(f.dirs.workspace, pdf, f.dirs.storage)), /맞지 않아/);
});

test('ppt: pptx로 바꿔 노트를 읽고, 번역은 pptx를 거쳐 다시 ppt로 돌려준다', async (t) => {
  const f = fixture(t);
  const { paper } = await f.open(f.write('old.PPT'));
  const meta = f.formats.metadata(paper);
  assert.equal(meta.name, 'old.PPT');
  assert.equal(path.basename(meta.translation), 'old.ko.PPT');
  assert.deepEqual(meta.notes, { 1: '첫 장 노트' });
  assert.deepEqual(f.calls.convert, ['.PPT>.pdf', '.PPT>.pptx']);

  const output = path.join(path.dirname(paper.translation), '.staging.ko.pdf');
  const job = f.formats.startTranslation(paper, { output, translateSettings: { engine: 'codex' } });
  await job.promise;
  job.commit(paper.translation);
  job.cleanup();
  // 작업 폴더에 떠 둔 원본 사본을 pptx로 바꿔 번역하고, 미리보기 PDF는 중간 pptx가 아니라 되돌린 최종 ppt에서 만든다.
  assert.deepEqual(f.calls.convert.slice(2), ['.ppt>.pptx', '.pptx>.ppt', '.ppt>.pdf']);
  assert.equal(JSON.parse(fs.readFileSync(meta.translation, 'utf8')).segments[0].text, '번역:Hello');
  assert.ok(fs.readFileSync(paper.translation, 'utf8').includes(fs.readFileSync(meta.translation, 'utf8')));
  assert.equal(fs.existsSync(output), false);
});

test('번역: 보관된 원본이 없거나 바뀌었으면 분명한 오류로 끝난다', async (t) => {
  const f = fixture(t);
  const { paper } = await f.open(f.write('abc.pptx'));
  const meta = f.formats.metadata(paper);
  const output = path.join(path.dirname(paper.translation), '.staging.ko.pdf');
  const failed = async (pattern) => {
    const job = f.formats.startTranslation(paper, { output, translateSettings: {} });
    await assert.rejects(job.promise, pattern);
    assert.throws(() => job.commit(paper.translation), /들일 번역 문서가 없습니다/);
    job.cleanup();
  };
  fs.writeFileSync(meta.source, JSON.stringify({ ...DECK, slides: 5 }));
  await failed(/원본이 변경되어/);
  fs.rmSync(meta.source);
  await failed(/원본을 찾을 수 없습니다/);
  assert.deepEqual(f.calls.inspect.length, 1); // 열 때 한 번뿐 — 번역은 덱을 읽기 전에 멈췄다
  assert.deepEqual(f.calls.agent, []);
  assert.deepEqual(fs.readdirSync(path.dirname(paper.translation)), []);
  assert.deepEqual(fs.readdirSync(f.dirs.tmp), []);
});

test('번역: 번역본과 PDF는 짝으로 올리고, 도중에 실패하면 이전 짝과 고친 번역을 그대로 둔다', async (t) => {
  const f = fixture(t);
  const { paper } = await f.open(f.write('abc.pptx'));
  const meta = f.formats.metadata(paper);
  const dir = path.dirname(paper.translation);
  const output = path.join(dir, '.staging.ko.pdf');
  const marker = path.join(paper.aiDir, 'document-translation.json');
  const names = () => fs.readdirSync(dir).sort();
  const pair = [path.basename(paper.translation), 'abc.ko.pptx'].sort();
  const start = async () => {
    const job = f.formats.startTranslation(paper, { output, translateSettings: {} });
    await job.promise;
    return job;
  };

  const first = await start();
  assert.throws(() => first.commit('relative.pdf'), /경로가 올바르지 않습니다/);
  first.commit(paper.translation);
  first.cleanup();
  assert.deepEqual(names(), pair); // staging의 PDF도 commit이 옮겼다
  const oldPdf = fs.readFileSync(paper.translation);
  const record = fs.readFileSync(marker);

  // 사용자가 번역본을 고친 뒤, 기록을 쓸 수 없는 상태에서 다시 번역한다.
  const edited = JSON.stringify({ ...DECK, slides: 9 });
  fs.writeFileSync(meta.translation, edited);
  fs.rmSync(marker);
  fs.mkdirSync(marker);
  const second = await start();
  assert.throws(() => second.commit(paper.translation));
  assert.equal(fs.readFileSync(meta.translation, 'utf8'), edited);
  assert.ok(fs.readFileSync(paper.translation).equals(oldPdf));
  assert.ok(fs.existsSync(output)); // 새 PDF는 staging으로 돌아갔다
  assert.deepEqual(names().filter(name => /backup|\.old\.tmp$/.test(name)), []);

  // 원인이 사라지면 같은 작업을 다시 들일 수 있다. 고친 번역은 이름을 바꿔 남는다.
  fs.rmdirSync(marker);
  fs.writeFileSync(marker, record);
  second.commit(paper.translation);
  second.cleanup();
  const kept = names().find(name => /^abc\.ko\.backup-\d+\.pptx$/.test(name));
  assert.equal(fs.readFileSync(path.join(dir, kept), 'utf8'), edited);
  assert.deepEqual(names(), [...pair, kept].sort());
  assert.equal(JSON.parse(fs.readFileSync(meta.translation, 'utf8')).slides, 2);
  assert.equal(fs.readFileSync(paper.translation).equals(oldPdf), false);

  // 우리가 들인 짝을 새 짝으로 바꾸다 실패해도 이전 짝이 그대로다.
  const pptxBytes = fs.readFileSync(meta.translation);
  const pdfBytes = fs.readFileSync(paper.translation);
  const saved = fs.readFileSync(marker);
  const third = await start();
  assert.throws(() => third.commit(path.join(meta.source, 'under-a-file.pdf'))); // PDF를 올릴 수 없는 경로
  third.cleanup();
  assert.ok(fs.readFileSync(marker).equals(saved));
  assert.ok(fs.readFileSync(meta.translation).equals(pptxBytes));
  assert.ok(fs.readFileSync(paper.translation).equals(pdfBytes));
  assert.deepEqual(names(), ['.staging.ko.pdf', ...pair, kept].sort());
});

test('번역: 문단 id를 지켜 같은 형식으로 쓰고, commit으로 제자리에 들인다', async (t) => {
  const f = fixture(t);
  const { paper } = await f.open(f.write('abc.pptx'));
  const meta = f.formats.metadata(paper);
  const output = path.join(path.dirname(paper.translation), '.staging.ko.pdf');
  const progress = [];
  const job = f.formats.startTranslation(paper, { output, translateSettings: { engine: 'claude' }, onProgress: d => progress.push(d) });
  const result = await job.promise;

  assert.deepEqual(result, { output, partial: false, slides: 2, segments: 4 });
  assert.ok(fs.readFileSync(output, 'utf8').startsWith('%PDF-'));
  assert.equal(fs.existsSync(meta.translation), false); // commit 전에는 보이지 않는다
  assert.deepEqual(f.calls.rewrite, [{
    's1/title': '번역:Hello', 's1/body': '  번역:World  ', 's2/cell': '번역:Hello', 's2/body': '번역:Line one\nLine two',
  }]);
  // 빈 문단은 보내지 않고 같은 문장은 한 번만 보낸다. 에이전트는 빈 임시 폴더에서 돈다.
  assert.equal(f.calls.agent.length, 1);
  assert.deepEqual(f.calls.agent[0].entries.map(e => e.text), ['Hello', '  World  ', 'Line one\nLine two']);
  assert.deepEqual(f.calls.agent[0].files, []);
  assert.ok(f.calls.agent[0].cwd.startsWith(f.dirs.tmp + path.sep));
  assert.deepEqual(f.calls.agent[0].translate, { engine: 'claude' });
  assert.deepEqual(progress, [{ done: 3, total: 3 }]);

  job.commit();
  job.cleanup();
  job.cleanup();
  assert.equal(JSON.parse(fs.readFileSync(meta.translation, 'utf8')).segments[1].text, '  번역:World  ');
  assert.deepEqual(fs.readdirSync(path.dirname(meta.translation)).sort(), ['.staging.ko.pdf', 'abc.ko.pptx']);
  assert.deepEqual(fs.readdirSync(f.dirs.tmp), []);
  assert.equal(sha(meta.source), sha(path.join(f.dirs.outside, 'abc.pptx')));

  // 들인 번역 파일을 직접 열면 그 논문의 번역 PDF다. 사용자가 고친 뒤에는 새 문서로 열린다.
  fs.renameSync(output, paper.translation);
  assert.equal((await f.formats.prepare(meta.translation, f.options)).path, paper.translation);
  fs.writeFileSync(meta.translation, JSON.stringify({ ...DECK, slides: 9 }));
  assert.notEqual((await f.formats.prepare(meta.translation, f.options)).path, paper.translation);

  // 다시 번역해도 사용자가 고친 번역 파일은 이름을 바꿔 남긴다.
  const next = f.formats.startTranslation(paper, { output, translateSettings: { engine: 'claude' } });
  await next.promise;
  next.commit();
  next.cleanup();
  const names = fs.readdirSync(path.dirname(meta.translation));
  const kept = names.find(name => /^abc\.ko\.backup-\d+\.pptx$/.test(name));
  assert.equal(JSON.parse(fs.readFileSync(path.join(path.dirname(meta.translation), kept), 'utf8')).slides, 9);
  assert.equal(JSON.parse(fs.readFileSync(meta.translation, 'utf8')).slides, 2);
});

test('숨긴 슬라이드: 1부터 세는 번호를 걸러 기록·메타데이터·요약에 싣고, 없으면 싣지 않는다', async (t) => {
  const f = fixture(t, { deck: { ...DECK, slides: 4, hidden: [4, 2, 2, 0, 9, 1.5, '3'] } });
  const { paper } = await f.open(f.write('hidden.pptx'));
  assert.deepEqual(f.formats.metadata(paper).hidden, [2, 4]);
  assert.deepEqual(f.formats.summary(paper), { type: 'powerpoint', name: 'hidden.pptx', notes: { 1: '첫 장 노트' }, hidden: [2, 4] });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(paper.aiDir, 'document-format.json'), 'utf8')).hidden, [2, 4]);

  const plain = fixture(t, { deck: { ...DECK, hidden: [] } });
  const opened = await plain.open(plain.write('plain.pptx'));
  assert.equal('hidden' in plain.formats.metadata(opened.paper), false);
  assert.equal('hidden' in JSON.parse(fs.readFileSync(path.join(opened.paper.aiDir, 'document-format.json'), 'utf8')), false);

  assert.deepEqual(powerpoint.cleanHidden([3, 1, 3]), [1, 3]);
  assert.deepEqual(powerpoint.cleanHidden({ 0: 1 }), []);
});

test('번역 노트: 원본에 노트가 있을 때만 번역한 덱에서 읽어 commit 때 보관하고, 못 읽으면 원본 노트만 남는다', async (t) => {
  const f = fixture(t);
  const { paper } = await f.open(f.write('abc.pptx'));
  const output = path.join(path.dirname(paper.translation), '.staging.ko.pdf');
  const marker = path.join(paper.aiDir, 'document-translation.json');
  const job = f.formats.startTranslation(paper, { output, translateSettings: {} });
  assert.deepEqual(await job.promise, { output, partial: false, slides: 2, segments: 4 }); // 노트는 결과에 싣지 않는다
  assert.deepEqual(f.calls.inspect.map(file => path.basename(file)), ['abc.pptx', 'original.pptx', 'translated.pptx']);
  assert.equal('translated' in f.formats.metadata(paper), false); // commit 전에는 보이지 않는다
  job.commit(paper.translation);
  job.cleanup();
  const notes = { 1: '번역 노트\n첫 장 노트' };
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')).details, { notes });
  assert.deepEqual(f.formats.metadata(paper).translated, { notes });
  assert.deepEqual(f.formats.metadata(paper).notes, { 1: '첫 장 노트' });
  assert.deepEqual(f.formats.summary(paper), { type: 'powerpoint', name: 'abc.pptx', notes: { 1: '첫 장 노트' }, translated: { notes } });

  // 기록이 다른 원본의 것이거나 모양이 틀리면 쓰지 않고, 값은 어댑터가 다시 거른다.
  const saved = JSON.parse(fs.readFileSync(marker, 'utf8'));
  fs.writeFileSync(marker, JSON.stringify({ ...saved, details: { notes: { 1: '가', 2: 7, x: '나' }, hidden: 'no' } }));
  assert.deepEqual(f.formats.metadata(paper).translated, { notes: { 1: '가' } });
  fs.writeFileSync(marker, JSON.stringify({ ...saved, details: ['가'] }));
  assert.equal('translated' in f.formats.metadata(paper), false);
  fs.writeFileSync(marker, JSON.stringify({ ...saved, nativeHash: 'f'.repeat(64) }));
  assert.equal('translated' in f.formats.metadata(paper), false);

  // 노트가 없는 덱은 번역한 덱을 다시 읽지 않는다.
  const bare = fixture(t, { deck: { ...DECK, notes: {} } });
  const opened = await bare.open(bare.write('bare.pptx'));
  const staging = path.join(path.dirname(opened.paper.translation), '.staging.ko.pdf');
  const plain = bare.formats.startTranslation(opened.paper, { output: staging, translateSettings: {} });
  await plain.promise;
  plain.commit(opened.paper.translation);
  plain.cleanup();
  assert.equal(bare.calls.inspect.length, 2);
  assert.equal('details' in JSON.parse(fs.readFileSync(path.join(opened.paper.aiDir, 'document-translation.json'), 'utf8')), false);
  assert.equal('translated' in bare.formats.metadata(opened.paper), false);

  // 번역한 덱의 노트를 못 읽어도 번역은 끝나고, 보관되는 번역 노트만 없다.
  const broken = fixture(t, { unreadable: /^translated\.pptx$/ });
  const third = await broken.open(broken.write('abc.pptx'));
  const out = path.join(path.dirname(third.paper.translation), '.staging.ko.pdf');
  const survivor = broken.formats.startTranslation(third.paper, { output: out, translateSettings: {} });
  await survivor.promise;
  survivor.commit(third.paper.translation);
  survivor.cleanup();
  assert.ok(fs.existsSync(broken.formats.metadata(third.paper).translation));
  assert.equal('translated' in broken.formats.metadata(third.paper), false);
  assert.deepEqual(fs.readdirSync(broken.dirs.tmp), []);
});

test('번역: 빠지거나 빈 id만 다시 요청하고, 끝내 못 받으면 아무것도 남기지 않는다', async (t) => {
  const reply = (entries, skip) => `\`\`\`json\n${JSON.stringify(Object.fromEntries(entries.filter(e => e.id !== skip)
    .map(e => [e.id, `ko:${e.text.trim()}`]).concat([['99', 'unknown'], ...(skip ? [[skip, '  ']] : [])])))}\n\`\`\``;
  const ok = fixture(t, { answer: (entries, call) => (call === 1 ? reply(entries, '2') : call === 2 ? 'not json' : reply(entries)) });
  const { paper } = await ok.open(ok.write('abc.pptx'));
  const output = path.join(path.dirname(paper.translation), '.staging.ko.pdf');
  const job = ok.formats.startTranslation(paper, { output, translateSettings: {} });
  await job.promise;
  job.cleanup();
  assert.deepEqual(ok.calls.agent.map(call => call.entries.map(e => e.id)), [['1', '2', '3'], ['2'], ['2']]);
  assert.equal(ok.calls.rewrite[0]['s1/body'], '  ko:World  ');

  const bad = fixture(t, { answer: entries => reply(entries, '1') });
  const opened = await bad.open(bad.write('abc.pptx'));
  const staging = path.join(path.dirname(opened.paper.translation), '.staging.ko.pdf');
  const failing = bad.formats.startTranslation(opened.paper, { output: staging, translateSettings: {} });
  await assert.rejects(failing.promise, /문단 1개/);
  assert.equal(bad.calls.agent.length, 3);
  assert.deepEqual(bad.calls.rewrite, []);
  assert.throws(() => failing.commit(), /들일 번역 문서가 없습니다/);
  failing.cleanup();
  assert.deepEqual(fs.readdirSync(path.dirname(opened.paper.translation)), []);
  assert.deepEqual(fs.readdirSync(bad.dirs.tmp), []);
});

test('번역: 취소하면 멈추고 임시 파일을 치운다. 문단 id가 겹치면 거부한다', async (t) => {
  let cancel;
  const f = fixture(t, { answer: () => { cancel(); return '{}'; } });
  const { paper } = await f.open(f.write('abc.pptx'));
  const output = path.join(path.dirname(paper.translation), '.staging.ko.pdf');
  const job = f.formats.startTranslation(paper, { output, translateSettings: {} });
  cancel = job.cancel;
  await assert.rejects(job.promise, { name: 'AbortError' });
  assert.equal(f.calls.agent.length, 1);
  assert.deepEqual(fs.readdirSync(f.dirs.tmp), []);
  assert.deepEqual(fs.readdirSync(path.dirname(paper.translation)), []);

  const dup = fixture(t, { deck: { slides: 1, notes: {}, segments: [{ id: 'a', text: 'x' }, { id: 'a', text: 'y' }] } });
  const opened = await dup.open(dup.write('dup.pptx'));
  const failing = dup.formats.startTranslation(opened.paper, { output, translateSettings: {} });
  await assert.rejects(failing.promise, /문단 정보가 올바르지 않습니다/);
  assert.deepEqual(dup.calls.agent, []);
});

test('문단 묶기: 순서를 지키고 한도를 넘는 문단은 혼자 묶인다', () => {
  const items = ['a'.repeat(4), 'b'.repeat(4), 'c'.repeat(20), 'd'].map((text, id) => ({ id: String(id), text }));
  assert.deepEqual(powerpoint.batches(items, 10, 5).map(batch => batch.map(item => item.id)), [['0', '1'], ['2'], ['3']]);
  assert.deepEqual(powerpoint.batches(items, 1000, 3).map(batch => batch.length), [3, 1]);
  assert.deepEqual(powerpoint.parseAnswer('[{"id":1,"text":"가"}]'), { 1: '가' });
  assert.equal(powerpoint.parseAnswer('죄송합니다'), null);
});

test('번역 프롬프트: pptx.py의 서식 표시(<rN>…</rN>, <xN/>)를 지키라고 알리고 글은 그대로 넘긴다', () => {
  const text = 'See <r1>bold</r1> and <x1/> here';
  const prompt = powerpoint.buildPrompt([{ key: '1', text }]);
  for (const mark of ['<rN>...</rN>', '<xN/>', '</rN>']) assert.ok(prompt.includes(mark), mark);
  assert.match(prompt, /Keep every mark/);
  assert.deepEqual(JSON.parse(prompt.split('\n').pop()), [{ id: '1', text }]);
});
