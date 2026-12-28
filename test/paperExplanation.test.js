const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { identity, load, loadForDisplay, generate } = require('../src/main/paperExplanation');
const { exposeReader, resolveReaderFile, sourceForReaderUrl } = require('../src/main/explanationProtocol');
const { explanationFixture } = require('./helpers/explanationFixture');

test('generation builds the fixed reader, records whole-PDF instructions, and reuses verified cache', async t => {
  const s = explanationFixture();
  t.after(() => fs.rmSync(s.dir, { recursive: true, force: true }));
  const id = identity(s.input);
  const result = await generate(s.input, { dir: s.cache, env: s.env }).promise;
  assert.equal(result.report.sourceUnits, result.report.translatedUnits);
  assert.ok(result.report.sourceUnits > 0);
  assert.equal(load(s.cache, id).generation, result.generation);
  assert.equal(s.calls().length, 1);
  assert.ok(s.calls()[0].args.includes('workspace-write'));
  assert.match(s.calls()[0].prompt, /전체.*PDF|source\.pdf 전체/);
  assert.ok(!fs.existsSync(s.calls()[0].cwd));
  const exposed = exposeReader(result, s.input);
  assert.equal(resolveReaderFile(exposed.url), fs.realpathSync(path.join(result.site, 'index.html')));
  assert.equal(resolveReaderFile(exposed.url.replace('index.html', '../paper.json')), null);
  assert.equal(resolveReaderFile(exposed.url.replace('index.html', '%2e%2e%2fpaper.json')), null);
  assert.equal(resolveReaderFile(exposed.url.replace('paper:', 'app:')), null);
  const sourceUrl = exposed.url.replace('index.html', 'source.pdf#page=2');
  assert.deepEqual(sourceForReaderUrl(sourceUrl), { path: s.input, page: 2, hash: id.sourceHash });
  assert.equal(sourceForReaderUrl(sourceUrl.replace('/source.pdf', '/other.pdf')), null);
  fs.appendFileSync(path.join(result.site, 'app.js'), 'tampered');
  assert.equal(load(s.cache, id), null);
});

test('changed PDF bytes invalidate the reader even when its path stays the same', async t => {
  const s = explanationFixture();
  t.after(() => fs.rmSync(s.dir, { recursive: true, force: true }));
  const id = identity(s.input);
  await generate(s.input, { dir: s.cache, env: s.env }).promise;
  fs.appendFileSync(s.input, '\n% changed');
  assert.notEqual(identity(s.input).key, id.key);
  assert.equal(load(s.cache, identity(s.input)), null);
  assert.ok(load(s.cache, id));
});

test('web explanation and interpretation keep independent caches, prompts and reader identities', async t => {
  const s = explanationFixture();
  t.after(() => fs.rmSync(s.dir, { recursive: true, force: true }));
  const web = await generate(s.input, { dir: s.cache, env: s.env, instructions: '웹 설명 맞춤 지시' }).promise;
  const interpretation = await generate(s.input, { dir: s.cache, kind: 'interpretation', env: s.env,
    instructions: '절 순서에 맞춘 해석 지시', sourceOutline: [{ title: '1 Introduction', depth: 1, page: 1 }] }).promise;
  assert.notEqual(web.key, interpretation.key);
  assert.equal(load(s.cache, identity(s.input)).generation, web.generation);
  assert.equal(load(s.cache, identity(s.input, undefined, 'interpretation')).generation, interpretation.generation);
  const webPaper = JSON.parse(fs.readFileSync(path.join(web.site, '..', 'paper.json')));
  const interpretedPaper = JSON.parse(fs.readFileSync(path.join(interpretation.site, '..', 'paper.json')));
  assert.notEqual(webPaper.paper.id, interpretedPaper.paper.id);
  assert.match(s.calls()[0].prompt, /웹 설명 맞춤 지시/);
  assert.match(s.calls()[1].prompt, /절 순서에 맞춘 해석 지시/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(interpretation.site, '..', 'source-outline.json')))[0].title, '1 Introduction');
});

test('a saved legacy interpretation opens in manuscript layout without calling the AI again', async t => {
  const s = explanationFixture();
  t.after(() => fs.rmSync(s.dir, { recursive:true, force:true }));
  // The previous interpretation pipeline used exactly this verified web site format.
  const legacy = await generate(s.input, { dir:s.cache, env:s.env }).promise;
  const id = identity(s.input, undefined, 'interpretation');
  const root = path.join(s.cache, id.key);
  fs.renameSync(path.join(s.cache, legacy.key), root);
  const pointer = path.join(root, 'current.json');
  const meta = JSON.parse(fs.readFileSync(pointer, 'utf8'));
  fs.writeFileSync(pointer, JSON.stringify({ ...meta, ...id }));
  fs.unlinkSync(s.env.WCOMPARE_CODEX);
  const [a, b] = await Promise.all([loadForDisplay(s.cache, id, s.env), loadForDisplay(s.cache, id, s.env)]);
  assert.equal(a.site, b.site);
  assert.equal(a.generation, legacy.generation);
  assert.equal(a.savedAt, legacy.savedAt);
  assert.equal(a.site, load(s.cache, id).site);
  assert.equal(a.files['chapters/S1.html'], legacy.files['chapters/S1.html']);
  assert.match(fs.readFileSync(path.join(a.site, 'index.html'), 'utf8'), /href="manuscript.css"/);
  assert.match(fs.readFileSync(path.join(a.site, 'read-offline.html'), 'utf8'), /class="folio-bar"/);
  assert.ok(!a.files['styles.css']);
  assert.equal(s.calls().length, 1);
});

test('refreshing legacy web controls preserves the reader origin, source text and AI generation', async t => {
  const s = explanationFixture();
  t.after(() => fs.rmSync(s.dir, { recursive: true, force: true }));
  const result = await generate(s.input, { dir: s.cache, env: s.env }).promise;
  const sha = value => require('node:crypto').createHash('sha256').update(value).digest('hex');
  const priorTemplate = 'a856b6d328f08fe7f0461b5ceb9d004de1e84c72f62a030e3a7611bc6e84becb';
  const oldOrigin = sha(result.sourceHash + priorTemplate);
  assert.equal(result.key, oldOrigin);
  const pointer = path.join(s.cache, oldOrigin, 'current.json');
  const meta = JSON.parse(fs.readFileSync(pointer));
  const oldRuntime = '/* previous verified reader runtime */';
  fs.writeFileSync(path.join(result.site, 'reading-tools.js'), oldRuntime);
  meta.files['reading-tools.js'] = sha(oldRuntime);
  meta.templateHash = priorTemplate;
  delete meta.cacheIdentity;
  fs.writeFileSync(pointer, JSON.stringify(meta));
  fs.unlinkSync(s.env.WCOMPARE_CODEX);
  const upgraded = await loadForDisplay(s.cache, identity(s.input), s.env);
  assert.equal(upgraded.key, oldOrigin);
  assert.equal(upgraded.generation, result.generation);
  assert.equal(upgraded.savedAt, result.savedAt);
  assert.equal(upgraded.files['chapters/S1.html'], result.files['chapters/S1.html']);
  assert.equal(upgraded.files['reading-tools.js'], result.files['reading-tools.js']);
  assert.match(fs.readFileSync(path.join(upgraded.site, 'read-offline.html'), 'utf8'), /onPassageClick/);
  assert.equal(s.calls().length, 1);
});

test('failed regeneration keeps the previously published reader', async t => {
  const s = explanationFixture();
  t.after(() => fs.rmSync(s.dir, { recursive: true, force: true }));
  const before = await generate(s.input, { dir: s.cache, env: s.env }).promise;
  await assert.rejects(generate(s.input, { dir: s.cache, env: { ...s.env, EXPLANATION_MODE: 'error' } }).promise);
  assert.equal(load(s.cache, identity(s.input)).generation, before.generation);
});

test('cancel and timeout stop the generator and leave no partial reader', async t => {
  const s = explanationFixture();
  t.after(() => fs.rmSync(s.dir, { recursive: true, force: true }));
  const options = { dir: s.cache, env: { ...s.env, EXPLANATION_MODE: 'hang' } };
  const job = generate(s.input, options);
  const rejection = assert.rejects(job.promise, /취소/);
  setTimeout(() => job.cancel(), 150);
  await rejection;
  await assert.rejects(generate(s.input, { ...options, timeoutMs: 150 }).promise, /초과/);
  assert.equal(load(s.cache, identity(s.input)), null);
  assert.deepEqual(fs.readdirSync(s.cache), []);
});
