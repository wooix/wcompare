const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const papers = require('../src/main/paperProjects');
const { createWorkspaceNotes, FOLDER } = require('../src/main/workspaceNotes');

const HASH = 'a'.repeat(64);
const notes = createWorkspaceNotes(papers);

// Two Macs: each has its own local project for the same PDF, and both see one synced workspace.
function setup(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-workspace-notes-')));
  t.after(() => {
    fs.chmodSync(path.join(dir, 'workspace'), 0o755);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(path.join(workspace, 'papers'), { recursive: true });
  const pdf = path.join(workspace, 'papers', 'paper.pdf');
  fs.writeFileSync(pdf, '%PDF-1.4 %%EOF');
  const mac = name => {
    const root = path.join(dir, name, 'projects', HASH);
    fs.mkdirSync(path.join(root, 'original'), { recursive: true });
    fs.writeFileSync(path.join(root, 'original', 'paper.pdf'), '%PDF-1.4 %%EOF');
    return { root, data: { sourceHash: HASH }, source: path.join(root, 'original', 'paper.pdf'), document: 'original' };
  };
  const shared = path.join(workspace, FOLDER, HASH);
  const sharedText = id => JSON.parse(fs.readFileSync(path.join(shared, `${id}.json`), 'utf8')).text;
  return { dir, workspace, pdf, shared, sharedText, a: mac('a'), b: mac('b') };
}

test('only an original PDF inside the workspace is bound', t => {
  const { dir, workspace, pdf, a } = setup(t);
  const outside = path.join(dir, 'elsewhere.pdf');
  fs.writeFileSync(outside, '%PDF-1.4 %%EOF');
  papers.saveNotes(a, { general: '로컬 메모' });

  assert.equal(notes.bind(a, outside, workspace), false);
  assert.equal(notes.bind(a, a.source, workspace), false); // imported bundle: opens the stored copy
  assert.equal(notes.bind({ ...a, document: 'translation' }, pdf, workspace), false);
  assert.equal(notes.bind(a, pdf, ''), false);
  notes.save(a, { review: '검토' }, workspace);
  assert.equal(notes.load(a, workspace).general, '로컬 메모');
  assert.equal(fs.existsSync(path.join(workspace, FOLDER)), false);

  assert.equal(notes.bind(a, pdf, workspace), true);
});

test('notes travel to the other Mac without absolute paths', t => {
  const { dir, workspace, pdf, shared, a, b } = setup(t);
  papers.saveNotes(a, { general: '일반 메모', pages: { 3: '3쪽 메모' } });
  notes.bind(a, pdf, workspace);

  // The untouched review template is not uploaded.
  assert.deepEqual(fs.readdirSync(shared).sort(), ['general.json', 'page-3.json']);
  for (const name of fs.readdirSync(shared)) {
    assert.equal(fs.readFileSync(path.join(shared, name), 'utf8').includes(dir), false);
  }

  // Mac B never opened the PDF from the workspace in this session; the shared folder is enough.
  const loaded = notes.load(b, workspace);
  assert.equal(loaded.general, '일반 메모');
  assert.deepEqual(loaded.pages, { 3: '3쪽 메모' });
  assert.equal(loaded.review, papers.loadNotes(a).review);
  assert.deepEqual(papers.loadNotes(b), loaded); // exports read the local file
});

test('a save writes only the changed field, and clearing leaves a tombstone', t => {
  const { workspace, pdf, shared, sharedText, a, b } = setup(t);
  papers.saveNotes(a, { general: '일반', pages: { 2: '2쪽' } });
  notes.bind(a, pdf, workspace);
  notes.load(b, workspace);
  const before = fs.readFileSync(path.join(shared, 'general.json'), 'utf8');

  assert.equal(notes.save(a, { pages: { 2: '' , 7: '7쪽' } }, workspace), undefined);
  assert.equal(fs.readFileSync(path.join(shared, 'general.json'), 'utf8'), before);
  assert.equal(sharedText('page-2'), '');
  assert.equal(sharedText('page-7'), '7쪽');
  assert.deepEqual(fs.readdirSync(shared).filter(name => name.endsWith('.tmp')), []);

  assert.deepEqual(notes.load(b, workspace).pages, { 7: '7쪽' });

  notes.save(b, { general: '' }, workspace);
  assert.equal(notes.load(a, workspace).general, '');
});

test('edits made while the workspace was unavailable are uploaded later', t => {
  const { workspace, pdf, sharedText, a } = setup(t);
  papers.saveNotes(a, { general: '처음' });
  notes.bind(a, pdf, workspace);
  papers.saveNotes(a, { general: '오프라인 수정' });
  assert.equal(notes.load(a, workspace).general, '오프라인 수정');
  assert.equal(sharedText('general'), '오프라인 수정');
});

test('the first sync keeps both non-empty notes when they conflict', t => {
  const { workspace, pdf, sharedText, a, b } = setup(t);
  papers.saveNotes(a, { general: 'A의 메모', review: 'A의 검토' });
  papers.saveNotes(b, { general: 'B의 메모' });
  notes.bind(a, pdf, workspace);

  const merged = notes.load(b, workspace);
  assert.ok(merged.general.includes('A의 메모') && merged.general.includes('B의 메모'));
  assert.equal(merged.review, 'A의 검토'); // B's untouched template yields
  assert.equal(sharedText('general'), merged.general);
  assert.equal(notes.load(a, workspace).general, merged.general);
  assert.equal(notes.load(b, workspace).general, merged.general); // stable, no repeated merging
});

test('a save over an unseen edit from the other Mac merges and reports it', t => {
  const { workspace, pdf, a, b } = setup(t);
  papers.saveNotes(a, { general: '공통' });
  notes.bind(a, pdf, workspace);
  notes.load(b, workspace);

  notes.save(b, { general: 'B가 고침' }, workspace);
  const result = notes.save(a, { general: 'A가 고침' }, workspace);
  assert.ok(result.general.includes('A가 고침') && result.general.includes('B가 고침'));
  assert.equal(papers.loadNotes(a).general, result.general);
});

test('the older single-file layout is still read', t => {
  const { workspace, shared, sharedText, b } = setup(t);
  fs.mkdirSync(shared, { recursive: true });
  fs.writeFileSync(path.join(shared, 'notes.json'), JSON.stringify({ general: '예전 메모', pages: { 4: '예전 4쪽' } }));

  const loaded = notes.load(b, workspace);
  assert.equal(loaded.general, '예전 메모');
  assert.deepEqual(loaded.pages, { 4: '예전 4쪽' });

  notes.save(b, { general: '새 메모' }, workspace);
  assert.equal(sharedText('general'), '새 메모');
});

test('symlinks in the shared folder are refused', t => {
  const { dir, workspace, pdf, shared, a } = setup(t);
  papers.saveNotes(a, { general: '메모' });
  const target = path.join(dir, 'target');
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(workspace, FOLDER));
  assert.throws(() => notes.bind(a, pdf, workspace), /동기화에 실패/);
  assert.deepEqual(fs.readdirSync(target), []);

  fs.unlinkSync(path.join(workspace, FOLDER));
  fs.mkdirSync(shared, { recursive: true });
  const secret = path.join(dir, 'secret.json');
  fs.writeFileSync(secret, JSON.stringify({ text: '남의 파일' }));
  fs.symlinkSync(secret, path.join(shared, 'general.json'));
  assert.throws(() => notes.load(a, workspace), /동기화에 실패/);
  assert.throws(() => notes.save(a, { general: '덮어쓰기' }, workspace), /동기화에 실패/);
  assert.equal(JSON.parse(fs.readFileSync(secret, 'utf8')).text, '남의 파일');
  assert.equal(papers.loadNotes(a).general, '덮어쓰기'); // the local save still happened
});

test('a failed shared write is reported and retried on the next sync', { skip: process.getuid?.() === 0 }, t => {
  const { workspace, pdf, shared, sharedText, a } = setup(t);
  notes.bind(a, pdf, workspace);
  fs.chmodSync(shared, 0o555);
  assert.throws(() => notes.save(a, { general: '저장' }, workspace), /동기화에 실패/);
  assert.equal(papers.loadNotes(a).general, '저장');

  fs.chmodSync(shared, 0o755);
  assert.equal(notes.load(a, workspace).general, '저장');
  assert.equal(sharedText('general'), '저장');
});

test('an invalid patch is rejected before anything is shared', t => {
  const { workspace, pdf, shared, a } = setup(t);
  notes.bind(a, pdf, workspace);
  assert.throws(() => notes.save(a, { pages: { 0: '잘못된 쪽' } }, workspace), /페이지 번호/);
  assert.deepEqual(fs.readdirSync(shared), []);
});
