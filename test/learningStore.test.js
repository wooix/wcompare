const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { COCONUT } = require('../src/main/learningSchema.js');
const store = require('../src/main/learningStore.js');
const { pdfView } = require('../src/main/projectFile.js');

const HASH = COCONUT.sourceHash;
function paper(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-learning-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, dir: path.join(root, 'ai', 'learning', store.keyFor(HASH)) };
}

test('처음에는 만들고 다시 열면 같은 세대를 쓴다', t => {
  const { root, dir } = paper(t);
  const first = store.ensure(root, HASH);
  assert.equal(first.notice, '');
  assert.deepEqual(fs.readdirSync(dir).sort(), [first.generation, 'current.json'].sort());
  assert.deepEqual(fs.readdirSync(path.join(dir, first.generation)).sort(), ['evidence.json', 'learn.json', 'recipe.json', 'verification.json']);
  assert.equal(store.ensure(root, HASH).generation, first.generation);
});

test('앱의 자료가 더 새로우면 새 세대로 바꾼다', t => {
  const { root } = paper(t);
  const old = store.seedBundle();
  old.recipe.contentVersion = 1;
  const first = store.publish(root, HASH, old);
  const next = store.ensure(root, HASH);
  assert.notEqual(next.generation, first.generation);
  assert.ok(next.recipe.contentVersion > 1);
  assert.match(next.learn.paper.released, /2025-08-27/);
});

test('다른 논문에는 아무것도 만들지 않는다', t => {
  const { root } = paper(t);
  assert.equal(store.ensure(root, 'a'.repeat(64)), null);
  assert.throws(() => store.saveState(root, 'a'.repeat(64), {}));
  assert.deepEqual(fs.readdirSync(root), []);
});

test('손상된 세대는 쓰지 않고 새로 만든다', t => {
  const { root, dir } = paper(t);
  const first = store.ensure(root, HASH);
  fs.appendFileSync(path.join(dir, first.generation, 'learn.json'), ' ');
  assert.equal(store.load(root, HASH), null);
  assert.notEqual(store.ensure(root, HASH).generation, first.generation);
});

test('검증 실패나 저장 중단이면 이전 세대가 남는다', t => {
  const { root, dir } = paper(t);
  const first = store.ensure(root, HASH);
  const bad = store.seedBundle();
  bad.evidence.items[0].page = 99;
  assert.throws(() => store.publish(root, HASH, bad), /없는 쪽/);

  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (path.basename(to) === 'current.json') throw new Error('중단');
    return rename(from, to);
  });
  assert.throws(() => store.publish(root, HASH, store.seedBundle()), /중단/);
  t.mock.restoreAll();
  assert.equal(store.load(root, HASH).generation, first.generation);
  assert.deepEqual(fs.readdirSync(dir).sort(), [first.generation, 'current.json'].sort());
});

test('링크 너머에는 쓰지 않고, 자료는 보여 주며 저장 실패를 알린다', t => {
  const { root } = paper(t);
  const outside = paper(t).root;
  fs.symlinkSync(outside, path.join(root, 'ai'));
  const result = store.ensure(root, HASH);
  assert.match(result.notice, /저장하지 못했습니다/);
  assert.equal(result.learn.paper.short, 'Coconut');
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('보던 자리는 아는 값만 저장하고 되살린다', t => {
  const { root } = paper(t);
  assert.deepEqual(store.loadState(root, HASH), {});
  store.saveState(root, HASH, { view: 'read', question: 'performance', task: 'gsm8k', calc: 2, stage: 99, route: '../x', extra: 1, scroll: { read: 120.4, home: -1 } });
  assert.deepEqual(store.loadState(root, HASH), { view: 'read', question: 'performance', task: 'gsm8k', calc: 2, scroll: { read: 120 } });
  assert.deepEqual(store.loadState(root, 'b'.repeat(64)), {});
  fs.writeFileSync(path.join(root, 'annotations', 'learning-state.json'), '{');
  assert.deepEqual(store.loadState(root, HASH), {});
});

test('프로젝트 보기 상태가 한눈에를 기억하고, 없어진 웹 설명 보기는 논문해석으로 읽는다', () => {
  assert.equal(pdfView({ layout: 'learn' }).layout, 'learn');
  assert.equal(pdfView({ layout: 'explain' }).layout, 'interpret');
  assert.equal(pdfView({ layout: 'lesson' }).layout, undefined);
});
