const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { identity, load, loadForDisplay, generate } = require('../src/main/paperExplanation');
const { exposeReader, resolveReaderFile, sourceForReaderUrl } = require('../src/main/explanationProtocol');
const { explanationFixture, sampleUnits, saveLegacyReader } = require('./helpers/explanationFixture');

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const interpretationId = input => identity(input, undefined, 'interpretation');

function setup(t) {
  const s = explanationFixture();
  t.after(() => fs.rmSync(s.dir, { recursive: true, force: true }));
  s.units = sampleUnits();
  s.run = (options = {}) => generate(s.input, { dir: s.cache, env: s.env, renderImages: async () => {},
    translation: { path: s.translated, hash: sha(fs.readFileSync(s.translated)), units: s.units }, ...options });
  return s;
}

test('generation puts the translated text into the fixed reader and reuses the verified cache', async t => {
  const s = setup(t);
  const id = interpretationId(s.input);
  const result = await s.run().promise;
  assert.equal(result.report.sourceUnits, result.report.translatedUnits);
  assert.equal(result.report.sourceUnits, s.units.length);
  assert.equal(result.translationHash, sha(fs.readFileSync(s.translated)));
  assert.equal(result.placedByApp, 0);
  assert.equal(load(s.cache, id).generation, result.generation);
  assert.equal(s.calls().length, 1);
  assert.ok(s.calls()[0].args.includes('workspace-write'));
  assert.ok(!fs.existsSync(s.calls()[0].cwd));
  const chapter = name => fs.readFileSync(path.join(result.site, 'chapters', name + '.html'), 'utf8');
  assert.ok(chapter('S1').includes(s.units[0].html));
  assert.ok(chapter('S1').includes(s.units[1].html));
  assert.ok(chapter('S2').includes(s.units[2].html));
  assert.deepEqual(fs.readdirSync(s.cache), [id.key]); // 임시 폴더를 남기지 않는다
  const exposed = exposeReader(result, s.input);
  assert.equal(resolveReaderFile(exposed.url), fs.realpathSync(path.join(result.site, 'index.html')));
  assert.equal(resolveReaderFile(exposed.url.replace('index.html', '../paper.json')), null);
  assert.equal(resolveReaderFile(exposed.url.replace('index.html', '%2e%2e%2fpaper.json')), null);
  assert.equal(resolveReaderFile(exposed.url.replace('paper:', 'app:')), null);
  const sourceUrl = exposed.url.replace('index.html', 'source.pdf#page=2');
  assert.deepEqual(sourceForReaderUrl(sourceUrl), { path: s.input, page: 2, hash: id.sourceHash });
  assert.equal(sourceForReaderUrl(sourceUrl.replace('/source.pdf', '/other.pdf')), null);
  fs.appendFileSync(path.join(result.site, 'manuscript.js'), 'tampered');
  assert.equal(load(s.cache, id), null);
});

test('changed PDF bytes invalidate the reader even when its path stays the same', async t => {
  const s = setup(t);
  const id = interpretationId(s.input);
  await s.run().promise;
  fs.appendFileSync(s.input, '\n% changed');
  assert.notEqual(interpretationId(s.input).key, id.key);
  assert.equal(load(s.cache, interpretationId(s.input)), null);
  assert.ok(load(s.cache, id));
});

test('a new interpretation leaves a saved web explanation readable, and web cannot be generated', async t => {
  const s = setup(t);
  const web = saveLegacyReader(s.input, s.cache);
  const interpretation = await s.run({ instructions: '절 순서에 맞춘 해석 지시',
    sourceOutline: [{ title: '1 Introduction', depth: 1, page: 1 }] }).promise;
  assert.notEqual(web.key, interpretation.key);
  assert.equal(load(s.cache, identity(s.input)).generation, web.generation);
  assert.equal(load(s.cache, interpretationId(s.input)).generation, interpretation.generation);
  assert.match(s.calls()[0].prompt, /절 순서에 맞춘 해석 지시/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(interpretation.site, '..', 'source-outline.json')))[0].title, '1 Introduction');
  assert.throws(() => s.run({ id: identity(s.input) }), /더 이상 만들지 않습니다/);
  assert.equal(s.calls().length, 1);
});

test('generation needs a finished translation and stops when that file is not the one the units came from', async t => {
  const s = setup(t);
  assert.throws(() => s.run({ translation: undefined }), /번역본이 필요/);
  await assert.rejects(s.run({ translation: { path: s.translated, hash: 'f'.repeat(64), units: s.units } }).promise, /번역본이 바뀌었습니다/);
  assert.equal(s.calls().length, 0);
});

test('a draft in the wrong order goes back for repair and the published body keeps the translated order', async t => {
  const s = setup(t);
  const result = await s.run({ env: { ...s.env, EXPLANATION_MODE: 'reverse' } }).promise;
  assert.equal(s.calls().length, 2);
  assert.match(s.calls()[1].prompt, /검사 실패[\s\S]*읽는 순서/);
  const paper = JSON.parse(fs.readFileSync(path.join(result.site, '..', 'paper.json')));
  const ids = holder => [...(holder.blocks || []).map(block => block.sourceId), ...(holder.sections || []).flatMap(ids)];
  assert.deepEqual(paper.chapters.flatMap(ids).filter(Boolean), s.units.map(unit => unit.id));
});

test('images are cut from a translation copy the model cannot change', async t => {
  const s = setup(t);
  let rendered;
  await s.run({ env: { ...s.env, EXPLANATION_MODE: 'tamper' },
    renderImages: async file => { rendered = { file, hash: sha(fs.readFileSync(file)) }; } }).promise;
  assert.equal(rendered.hash, sha(fs.readFileSync(s.translated)));
  assert.notEqual(fs.realpathSync(s.cache) + path.sep + path.basename(path.dirname(rendered.file)), s.calls()[0].cwd);
});

test('a saved legacy interpretation opens in manuscript layout without calling the AI again', async t => {
  const s = setup(t);
  // The previous interpretation pipeline used exactly this verified web site format.
  const legacy = saveLegacyReader(s.input, s.cache, { kind: 'interpretation' });
  const id = interpretationId(s.input);
  fs.unlinkSync(s.env.WCOMPARE_CODEX);
  const [a, b] = await Promise.all([loadForDisplay(s.cache, id, s.env), loadForDisplay(s.cache, id, s.env)]);
  assert.equal(a.site, b.site);
  assert.equal(a.generation, legacy.generation);
  assert.equal(a.savedAt, legacy.savedAt);
  assert.equal(a.site, load(s.cache, id).site);
  assert.equal(a.files['chapters/S1.html'], legacy.files['chapters/S1.html']);
  const page = fs.readFileSync(path.join(a.site, 'index.html'), 'utf8');
  assert.match(page, /href="manuscript.css"/);
  assert.match(page, /id="sidebar"/); // 예전 자료에도 측면 목차가 붙는다
  assert.match(fs.readFileSync(path.join(a.site, 'read-offline.html'), 'utf8'), /class="folio-bar"/);
  assert.ok(!a.files['styles.css']);
  assert.equal(s.calls().length, 0);
});

test('refreshing legacy web controls preserves the reader origin, source text and AI generation', async t => {
  const s = setup(t);
  const result = saveLegacyReader(s.input, s.cache);
  const priorTemplate = 'a856b6d328f08fe7f0461b5ceb9d004de1e84c72f62a030e3a7611bc6e84becb';
  const oldOrigin = sha(result.sourceHash + priorTemplate);
  assert.equal(result.key, oldOrigin);
  const pointer = path.join(s.cache, oldOrigin, 'current.json');
  const meta = JSON.parse(fs.readFileSync(pointer));
  const currentRuntime = meta.files['reading-tools.js'];
  const oldRuntime = '/* previous verified reader runtime */';
  fs.writeFileSync(path.join(result.site, 'reading-tools.js'), oldRuntime);
  meta.files['reading-tools.js'] = sha(oldRuntime);
  meta.templateHash = priorTemplate;
  delete meta.cacheIdentity;
  fs.writeFileSync(pointer, JSON.stringify(meta));
  const upgraded = await loadForDisplay(s.cache, identity(s.input), s.env);
  assert.equal(upgraded.key, oldOrigin);
  assert.equal(upgraded.generation, result.generation);
  assert.equal(upgraded.savedAt, result.savedAt);
  assert.equal(upgraded.files['chapters/S1.html'], result.files['chapters/S1.html']);
  assert.equal(upgraded.files['reading-tools.js'], currentRuntime);
  assert.match(fs.readFileSync(path.join(upgraded.site, 'read-offline.html'), 'utf8'), /onPassageClick/);
  assert.equal(s.calls().length, 0);
});

test('failed regeneration keeps the previously published reader', async t => {
  const s = setup(t);
  const before = await s.run().promise;
  await assert.rejects(s.run({ env: { ...s.env, EXPLANATION_MODE: 'error' } }).promise);
  assert.equal(load(s.cache, interpretationId(s.input)).generation, before.generation);
});

test('cancel and timeout stop the generator and leave no partial reader', async t => {
  const s = setup(t);
  const env = { ...s.env, EXPLANATION_MODE: 'hang' };
  const job = s.run({ env });
  const rejection = assert.rejects(job.promise, /취소/);
  setTimeout(() => job.cancel(), 150);
  await rejection;
  await assert.rejects(s.run({ env, timeoutMs: 150 }).promise, /초과/);
  assert.equal(load(s.cache, interpretationId(s.input)), null);
  assert.deepEqual(fs.readdirSync(s.cache), []);
});
