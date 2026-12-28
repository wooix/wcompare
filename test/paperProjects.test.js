const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const papers = require('../src/main/paperProjects');
const summaries = require('../src/main/summaryStore');
const explanations = require('../src/main/paperExplanation');
const { parse } = require('../src/main/projectFile');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-paper-projects-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'paper.pdf');
  fs.writeFileSync(source, '%PDF-1.4 source paper %%EOF');
  const storage = path.join(dir, 'storage');
  fs.mkdirSync(storage);
  return { dir, source, storage: fs.realpathSync(storage) };
}

test('a paper project retains the source and results after the external source disappears', t => {
  const { source, storage } = setup(t);
  const paper = papers.ensure(storage, source);
  fs.writeFileSync(paper.translation, 'translated');
  papers.translationSaved(paper, { engine: 'codex' });
  papers.saveSummary(paper, { overview: 'Saved overview' }, { engine: 'codex' });
  fs.unlinkSync(source);
  assert.equal(papers.findMissing(storage, source), paper.source);
  const snapshot = parse(fs.readFileSync(paper.projectFile, 'utf8'), paper.projectFile);
  assert.equal(snapshot.files.left.path, paper.source);
  assert.equal(snapshot.files.right.path, paper.translation);
  const reopened = papers.ensure(storage, snapshot.files.left.path);
  assert.equal(papers.loadSummary(reopened).parts.overview, 'Saved overview');
  assert.equal(fs.readFileSync(path.join(paper.aiDir, 'overview.md'), 'utf8'), 'Saved overview\n');
});

test('same filenames are separated by PDF content and renamed copies reuse one project', t => {
  const { dir, source, storage } = setup(t);
  const first = papers.ensure(storage, source);
  const other = path.join(dir, 'other', 'paper.pdf');
  fs.mkdirSync(path.dirname(other));
  fs.writeFileSync(other, '%PDF-1.4 different paper %%EOF');
  assert.notEqual(papers.ensure(storage, other).root, first.root);
  const renamed = path.join(dir, 'renamed.pdf');
  fs.copyFileSync(source, renamed);
  assert.equal(papers.ensure(storage, renamed).root, first.root);
});

test('existing translation, summary and verified explanation are imported without generation', t => {
  const { source, storage } = setup(t);
  const translated = path.join(storage, 'translations', 'paper.ko.pdf');
  fs.mkdirSync(path.dirname(translated), { recursive: true });
  fs.writeFileSync(translated, 'existing translation');
  summaries.save(path.join(storage, 'summaries'), source, { overview: 'Existing summary' }, {});
  const id = explanations.identity(source);
  const generation = crypto.randomUUID();
  const root = path.join(storage, 'explanations', id.key);
  const site = path.join(root, generation, 'site');
  fs.mkdirSync(site, { recursive: true });
  const files = {};
  for (const name of ['index.html', 'read-offline.html']) {
    fs.writeFileSync(path.join(site, name), '<html>Existing explanation</html>');
    files[name] = crypto.createHash('sha256').update(fs.readFileSync(path.join(site, name))).digest('hex');
  }
  fs.writeFileSync(path.join(root, 'current.json'), JSON.stringify({ ...id, generation, files }));
  const paper = papers.ensure(storage, source);
  assert.equal(fs.readFileSync(paper.translation, 'utf8'), 'existing translation');
  assert.equal(papers.ensure(storage, translated).root, paper.root);
  assert.equal(papers.ensure(storage, translated).document, 'translation');
  assert.equal(papers.loadSummary(paper).parts.overview, 'Existing summary');
  assert.ok(explanations.load(paper.explanationDir, id));
});

test('summary parts merge independently and source and translation results stay separate', t => {
  const { source, storage } = setup(t);
  const paper = papers.ensure(storage, source);
  fs.writeFileSync(paper.translation, 'translation');
  papers.saveSummary(paper, { overview: 'overview' }, { readingVersions: { overview: 2 } });
  papers.saveSummary(paper, { flow: 'graph LR' }, { readingVersions: { flow: 2 } });
  const translated = papers.ensure(storage, paper.translation);
  papers.saveSummary(translated, { overview: 'translation overview' }, {});
  assert.equal(papers.loadSummary(paper).parts.overview, 'overview');
  assert.equal(papers.loadSummary(paper).parts.flow, 'graph LR');
  assert.deepEqual(papers.loadSummary(paper).meta.readingVersions, { overview: 2, flow: 2 });
  assert.equal(papers.loadSummary(translated).parts.overview, 'translation overview');
  papers.saveSummary(translated, {}, {});
  assert.equal(papers.loadSummary(translated).parts.overview, '');
  assert.equal(papers.loadSummary(paper).parts.overview, 'overview');
});

test('page notes are patched per page, deleted by clearing and shared with the translation', t => {
  const { source, storage } = setup(t);
  const paper = papers.ensure(storage, source);
  assert.deepEqual(papers.loadNotes(paper).pages, {});
  papers.saveNotes(paper, { pages: { 12: 'twelve', 3: 'three' } });
  papers.saveNotes(paper, { general: 'whole paper', pages: { 7: 'seven' } });
  const notes = papers.loadNotes(paper);
  assert.deepEqual(notes.pages, { 3: 'three', 7: 'seven', 12: 'twelve' });
  assert.deepEqual(Object.keys(notes.pages), ['3', '7', '12']);
  assert.equal(notes.general, 'whole paper');
  assert.match(notes.review, /강점/);

  fs.writeFileSync(paper.translation, 'translation');
  const translated = papers.ensure(storage, paper.translation);
  assert.equal(translated.document, 'translation');
  assert.equal(papers.loadNotes(translated).pages[7], 'seven');
  papers.saveNotes(translated, { pages: { 3: '', 12: ' \n', 7: 'seven, edited' } });
  assert.deepEqual(papers.loadNotes(paper).pages, { 7: 'seven, edited' });
  assert.equal(papers.loadNotes(paper).general, 'whole paper');

  const file = path.join(paper.root, 'annotations', 'paper-notes.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).pages, { 7: 'seven, edited' });
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp')), []);
});

test('an invalid page note patch is rejected as a whole', t => {
  const { source, storage } = setup(t);
  const paper = papers.ensure(storage, source);
  papers.saveNotes(paper, { general: 'kept', pages: { 2: 'kept page' } });
  for (const patch of [
    { general: 'lost', pages: { 0: 'zero' } },
    { general: 'lost', pages: { '1.5': 'fraction' } },
    { general: 'lost', pages: { '../x': 'path' } },
    { general: 'lost', pages: { 2: 5 } },
    { general: 'lost', pages: { 2: 'x'.repeat(200001) } },
    { general: 'lost', pages: ['array'] },
    { general: 'lost', pages: null },
  ]) assert.throws(() => papers.saveNotes(paper, patch));
  const notes = papers.loadNotes(paper);
  assert.equal(notes.general, 'kept');
  assert.deepEqual(notes.pages, { 2: 'kept page' });
});

test('notes files written before page notes existed still load and keep their text', t => {
  const { source, storage } = setup(t);
  const paper = papers.ensure(storage, source);
  const file = path.join(paper.root, 'annotations', 'paper-notes.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ general: 'old general', review: 'old review' }));
  assert.deepEqual(papers.loadNotes(paper), { general: 'old general', review: 'old review', pages: {} });
  papers.saveNotes(paper, { pages: { 1: 'first' } });
  assert.deepEqual(papers.loadNotes(paper), { general: 'old general', review: 'old review', pages: { 1: 'first' } });
  fs.writeFileSync(file, JSON.stringify({ general: 'g', pages: { 4: 'ok', 0: 'bad', x: 'bad', 5: 9, 6: '' } }));
  assert.deepEqual(papers.loadNotes(paper).pages, { 4: 'ok' });
  fs.writeFileSync(file, JSON.stringify({ general: 'g', pages: 'broken' }));
  assert.deepEqual(papers.loadNotes(paper).pages, {});
});

test('paper projects live in the workspace stash and import caches from a separate legacy storage', t => {
  const { dir, source, storage } = setup(t);
  const legacy = path.join(dir, 'legacy');
  const translated = path.join(legacy, 'translations', 'paper.ko.pdf');
  fs.mkdirSync(path.dirname(translated), { recursive: true });
  fs.writeFileSync(translated, 'legacy translation');
  summaries.save(path.join(legacy, 'summaries'), source, { overview: 'Legacy summary' }, {});
  const paper = papers.ensure(storage, source, legacy);
  assert.equal(paper.root, path.join(storage, 'stash', paper.data.sourceHash));
  assert.equal(paper.projectFile, path.join(paper.root, 'paper.wcproj'));
  assert.ok(fs.existsSync(paper.projectFile));
  assert.deepEqual(fs.readdirSync(storage), ['stash']);
  assert.equal(fs.readFileSync(paper.translation, 'utf8'), 'legacy translation');
  assert.equal(papers.loadSummary(paper).parts.overview, 'Legacy summary');
  const viaTranslation = papers.ensure(storage, translated, legacy);
  assert.equal(viaTranslation.root, paper.root);
  assert.equal(viaTranslation.document, 'translation');
  assert.equal(papers.managed(storage, paper.source).root, paper.root);
  assert.equal(papers.managed(storage, path.join(storage, 'projects', paper.data.sourceHash, 'original', 'paper.pdf')), null);
  assert.deepEqual(fs.readdirSync(legacy).sort(), ['summaries', 'translations']);
});

test('a missing workspace is not recreated and a linked stash or paper folder is never written through', t => {
  const { dir, source } = setup(t);
  const offline = path.join(dir, 'offline');
  assert.throws(() => papers.ensure(path.join(offline, 'workspace'), source), /작업 폴더/);
  assert.equal(fs.existsSync(offline), false);
  assert.equal(papers.findMissing(path.join(offline, 'workspace'), source), null);

  const elsewhere = path.join(dir, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const linkedStash = path.join(dir, 'linked-stash');
  fs.mkdirSync(linkedStash);
  fs.symlinkSync(elsewhere, path.join(linkedStash, 'stash'));
  assert.throws(() => papers.ensure(linkedStash, source), /링크/);
  assert.equal(papers.findMissing(linkedStash, source), null);

  const hash = crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex');
  const linkedPaper = path.join(dir, 'linked-paper');
  fs.mkdirSync(path.join(linkedPaper, 'stash'), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(linkedPaper, 'stash', hash));
  assert.throws(() => papers.ensure(linkedPaper, source), /링크/);
  assert.equal(papers.managed(linkedPaper, path.join(linkedPaper, 'stash', hash, 'original', 'paper.pdf')), null);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test('copying local storage moves app caches only, never paper projects', t => {
  const { dir, source, storage } = setup(t);
  papers.ensure(storage, source);
  fs.mkdirSync(path.join(storage, 'projects', 'old'), { recursive: true });
  summaries.save(path.join(storage, 'summaries'), source, { overview: 'cached' }, {});
  const copied = path.join(dir, 'copied');
  papers.copyStorage(storage, copied);
  assert.deepEqual(fs.readdirSync(copied), ['summaries']);
});

test('moving the workspace folder preserves project-relative documents and AI output', t => {
  const { dir, source, storage } = setup(t);
  const paper = papers.ensure(storage, source);
  papers.saveSummary(paper, { overview: 'portable' }, {});
  const moved = path.join(dir, 'moved-storage');
  fs.cpSync(storage, moved, { recursive: true });
  fs.rmSync(storage, { recursive: true });
  fs.unlinkSync(source);
  const file = path.join(moved, path.relative(storage, paper.projectFile));
  const snapshot = parse(fs.readFileSync(file, 'utf8'), file);
  const reopened = papers.ensure(moved, snapshot.files.left.path);
  assert.equal(papers.loadSummary(reopened).parts.overview, 'portable');
});

test('a changed source and an explicitly cleared summary do not reload obsolete legacy results', t => {
  const { source, storage } = setup(t);
  summaries.save(path.join(storage, 'summaries'), source, { overview: 'old result' }, {});
  const first = papers.ensure(storage, source);
  papers.saveSummary(first, {}, {});
  assert.equal(papers.loadSummary(papers.ensure(storage, source)).parts.overview, '');
  fs.writeFileSync(source, '%PDF-1.4 replaced source %%EOF');
  const changed = papers.ensure(storage, source);
  assert.notEqual(changed.root, first.root);
  assert.equal(papers.loadSummary(changed).parts.overview, '');
});
