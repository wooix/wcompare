const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const workspace = require('../src/main/workspace');
const projectFile = require('../src/main/projectFile');
const { transfer, retarget } = require('../src/main/workspaceTransfer');

const HASH = 'a'.repeat(64);

function tempRoot(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-transfer-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, root: workspace.openRoot(path.join(home, 'papers')) };
}

const write = (root, rel, text = 'x') => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const pairs = result => result.items.map(({ from, to }) => ({ from, to }));

// 다른 Mac에서 저장된 것처럼 abs는 없는 경로, rel은 저장 당시 깊이 기준인 프로젝트.
function projectJson(rel, extra = {}) {
  return `${JSON.stringify({
    format: 'wcompare-project', version: 2, mode: 'pdf',
    files: { left: { abs: `/Users/elsewhere/papers/stash/${HASH}/original/paper.pdf`, rel, note: 'keep' }, right: null },
    view: { sync: true }, custom: { keep: [1, 2, 3] }, markers: { left: [], right: [] }, ...extra,
  }, null, 2)}\n`;
}

test('moves files and folders, keeps bytes, and reports only successes', async t => {
  const { root } = tempRoot(t);
  write(root, 'a.pdf', '%PDF-a');
  write(root, 'src/b.pdf', '%PDF-b');
  write(root, 'src/deep/c.pdf', '%PDF-c');
  fs.mkdirSync(path.join(root, 'dest'));

  const result = await transfer(root, ['a.pdf', 'src', 'src/b.pdf', 'a.pdf'], 'dest', false);
  assert.deepEqual(result.errors, []);
  // 함께 고른 폴더 안의 항목(src/b.pdf)과 중복은 한 번만 처리한다.
  assert.deepEqual(pairs(result), [{ from: 'a.pdf', to: 'dest/a.pdf' }, { from: 'src', to: 'dest/src' }]);
  assert.equal(result.items[0].toAbs, path.join(root, 'dest/a.pdf'));
  assert.equal(read(root, 'dest/a.pdf'), '%PDF-a');
  assert.equal(read(root, 'dest/src/deep/c.pdf'), '%PDF-c');
  assert.equal(exists(root, 'a.pdf'), false);
  assert.equal(exists(root, 'src'), false);

  const back = await transfer(root, ['dest/src/b.pdf'], '', false);
  assert.deepEqual(pairs(back), [{ from: 'dest/src/b.pdf', to: 'b.pdf' }]);
  assert.equal(read(root, 'b.pdf'), '%PDF-b');
});

test('move never overwrites: a collision is an error and both items stay', async t => {
  const { root } = tempRoot(t);
  write(root, 'a.pdf', 'mine');
  write(root, 'dest/a.pdf', 'theirs');
  write(root, 'box/one.pdf', 'one');
  write(root, 'dest/box/two.pdf', 'two');
  write(root, 'ok.pdf', 'ok');

  const result = await transfer(root, ['a.pdf', 'box', 'ok.pdf'], 'dest', false);
  assert.deepEqual(pairs(result), [{ from: 'ok.pdf', to: 'dest/ok.pdf' }]);
  assert.equal(result.errors.length, 2);
  assert.match(result.errors[0], /^a\.pdf: .*이미 있습니다/);
  assert.match(result.errors[1], /^box: .*이미 있습니다/);
  assert.equal(read(root, 'a.pdf'), 'mine');
  assert.equal(read(root, 'dest/a.pdf'), 'theirs');
  assert.equal(read(root, 'box/one.pdf'), 'one');
  assert.deepEqual(fs.readdirSync(path.join(root, 'dest/box')), ['two.pdf']);

  const same = await transfer(root, ['dest/ok.pdf'], 'dest', false);
  assert.deepEqual(same.items, []);
  assert.match(same.errors[0], /이미 이 폴더에/);
});

test('copy auto-numbers on collision and duplicates in place', async t => {
  const { root } = tempRoot(t);
  write(root, 'a.pdf', 'A');
  write(root, 'box/in.pdf', 'in');
  fs.mkdirSync(path.join(root, 'pack.wcbundle'));
  write(root, 'pack.wcbundle/data.bin', 'd');

  const first = await transfer(root, ['a.pdf', 'box', 'pack.wcbundle'], '', true);
  assert.deepEqual(first.errors, []);
  assert.deepEqual(pairs(first), [
    { from: 'a.pdf', to: 'a 2.pdf' }, { from: 'box', to: 'box 2' }, { from: 'pack.wcbundle', to: 'pack 2.wcbundle' },
  ]);
  const second = await transfer(root, ['a.pdf'], '', true);
  assert.equal(second.items[0].to, 'a 3.pdf');
  assert.equal(read(root, 'a.pdf'), 'A');
  assert.equal(read(root, 'a 3.pdf'), 'A');
  assert.equal(read(root, 'box 2/in.pdf'), 'in');
  assert.equal(read(root, 'pack 2.wcbundle/data.bin'), 'd');
  // 임시 파일이 남지 않는다.
  assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('.')), []);
});

test('rejects moving or copying a folder into itself or a descendant', async t => {
  const { root } = tempRoot(t);
  write(root, 'a/b/c/x.pdf');
  for (const copy of [false, true]) {
    for (const dest of ['a', 'a/b', 'a/b/c']) {
      if (copy && dest === 'a') continue; // 부모로의 복사는 아래에서 따로 본다
      const result = await transfer(root, ['a/b'], dest, copy);
      if (!copy && dest === 'a') { assert.match(result.errors[0], /이미 이 폴더에/); continue; }
      assert.deepEqual(result.items, []);
      assert.match(result.errors[0], /자기 자신이나 그 하위 폴더/);
    }
  }
  assert.match((await transfer(root, ['a'], 'a', true)).errors[0], /자기 자신이나 그 하위 폴더/);
  assert.equal(exists(root, 'a/b/c/x.pdf'), true);
  assert.deepEqual(fs.readdirSync(path.join(root, 'a/b/c')), ['x.pdf']);

  // 대소문자를 구분하지 않는 볼륨(macOS 기본)에서는 다른 대소문자로 적은 경로도 같은 폴더다.
  if (fs.existsSync(path.join(root, 'A/B'))) {
    const result = await transfer(root, ['a/b'], 'A/B/c', false);
    assert.match(result.errors[0], /자기 자신이나 그 하위 폴더/);
  }
});

test('guards reserved, hidden, absolute, outside and symlinked paths', async t => {
  const { home, root } = tempRoot(t);
  write(root, 'a.pdf');
  write(root, 'stash/keep.pdf', 'stash');
  write(root, 'sub/stash/inner.pdf');
  write(root, '.hidden/x.pdf');
  write(root, 'notes.txt');
  write(home, 'outside/o.pdf');
  fs.symlinkSync(path.join(home, 'outside'), path.join(root, 'link'));
  fs.mkdirSync(path.join(root, 'pack.wcbundle'));

  for (const dest of ['stash', '.hidden', '..', '../outside', path.join(home, 'outside'), 'link', 'pack.wcbundle', 'missing', 'a.pdf', null]) {
    await assert.rejects(transfer(root, ['a.pdf'], dest, true), Error, String(dest));
  }
  await assert.rejects(transfer(root, [], '', false));
  await assert.rejects(transfer(root, 'a.pdf', '', false));
  await assert.rejects(transfer(root, ['a.pdf', 7], 'sub', false));

  // 함께 고르면 'stash'·'link'가 그 하위 경로를 데려가 오류 수가 줄어든다 — 하나씩 따로 확인한다.
  const bad = ['stash', 'stash/keep.pdf', '.hidden/x.pdf', '../outside/o.pdf', path.join(home, 'outside/o.pdf'), 'link', 'link/o.pdf', 'notes.txt', 'missing.pdf'];
  for (const copy of [false, true]) {
    for (const rel of bad) {
      const result = await transfer(root, [rel], 'sub', copy);
      assert.deepEqual(result.items, [], rel);
      assert.equal(result.errors.length, 1, rel);
    }
  }
  // 하위 폴더의 'stash'라는 이름을 루트로 올려 앱 전용 폴더와 섞지 않는다.
  const up = await transfer(root, ['sub/stash'], '', false);
  assert.deepEqual(up.items, []);
  assert.match(up.errors[0], /앱이 사용하는 이름/);
  assert.equal(read(root, 'stash/keep.pdf'), 'stash');
  assert.deepEqual(fs.readdirSync(path.join(root, 'stash')), ['keep.pdf']);
  assert.equal(exists(home, 'outside/o.pdf'), true);
  assert.deepEqual(fs.readdirSync(path.join(root, 'sub')), ['stash']);
});

test('copying a folder skips symlinks and hidden entries', async t => {
  const { home, root } = tempRoot(t);
  write(root, 'box/a.pdf', 'A');
  write(root, 'box/.secret', 's');
  write(root, 'box/inner/b.pdf', 'B');
  write(home, 'outside/o.pdf', 'O');
  fs.symlinkSync(path.join(home, 'outside'), path.join(root, 'box/linkdir'));
  fs.symlinkSync(path.join(home, 'outside/o.pdf'), path.join(root, 'box/link.pdf'));
  fs.mkdirSync(path.join(root, 'dest'));

  const result = await transfer(root, ['box'], 'dest', true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(fs.readdirSync(path.join(root, 'dest/box')).sort(), ['a.pdf', 'inner']);
  assert.equal(read(root, 'dest/box/inner/b.pdf'), 'B');
  assert.equal(fs.lstatSync(path.join(root, 'box/linkdir')).isSymbolicLink(), true);
});

test('a moved or copied .wcproj keeps pointing at the single root stash and keeps its fields', async t => {
  const { root } = tempRoot(t);
  const pdf = write(root, `stash/${HASH}/original/paper.pdf`, '%PDF-paper');
  write(root, 'p.wcproj', projectJson(`stash/${HASH}/original/paper.pdf`));
  fs.mkdirSync(path.join(root, 'a/b'), { recursive: true });

  const moved = await transfer(root, ['p.wcproj'], 'a/b', false);
  assert.deepEqual(pairs(moved), [{ from: 'p.wcproj', to: 'a/b/p.wcproj' }]);
  const raw = JSON.parse(read(root, 'a/b/p.wcproj'));
  assert.equal(raw.files.left.rel, path.join('..', '..', 'stash', HASH, 'original', 'paper.pdf'));
  assert.equal(raw.files.left.abs, pdf);
  assert.equal(raw.files.left.note, 'keep');
  assert.deepEqual(raw.custom, { keep: [1, 2, 3] });
  assert.equal(raw.files.right, null);
  assert.deepEqual(projectFile.parse(read(root, 'a/b/p.wcproj'), path.join(root, 'a/b/p.wcproj')).files.left, { path: pdf, missing: false });

  const copied = await transfer(root, ['a/b/p.wcproj'], '', true);
  assert.equal(copied.items[0].to, 'p.wcproj');
  assert.equal(JSON.parse(read(root, 'p.wcproj')).files.left.rel, path.join('stash', HASH, 'original', 'paper.pdf'));
  assert.deepEqual(projectFile.parse(read(root, 'p.wcproj'), path.join(root, 'p.wcproj')).files.left, { path: pdf, missing: false });
  // stash는 복제되지 않는다.
  assert.deepEqual(fs.readdirSync(path.join(root, 'a/b')), ['p.wcproj']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'stash')), [HASH]);
});

test('a project saved at the wrong depth on another Mac is repaired when it moves', async t => {
  const { root } = tempRoot(t);
  const pdf = write(root, `stash/${HASH}/translation/paper.pdf`, '%PDF-ko');
  // rel은 루트 기준으로 저장됐는데 파일은 하위 폴더에 있다 → rel·abs 모두 지금은 틀렸다.
  write(root, 'x/p.wcproj', projectJson(`stash/${HASH}/translation/paper.pdf`));
  fs.mkdirSync(path.join(root, 'y/z'), { recursive: true });
  await transfer(root, ['x/p.wcproj'], 'y/z', false);
  const file = path.join(root, 'y/z/p.wcproj');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).files.left.rel, path.join('..', '..', 'stash', HASH, 'translation', 'paper.pdf'));
  assert.deepEqual(projectFile.parse(fs.readFileSync(file, 'utf8'), file).files.left, { path: pdf, missing: false });
});

test('moving and copying a folder fixes nested projects and leaves other bytes alone', async t => {
  const { root } = tempRoot(t);
  const pdf = write(root, `stash/${HASH}/original/paper.pdf`, '%PDF-paper');
  write(root, 'box/in/stashed.wcproj', projectJson(path.join('..', '..', 'stash', HASH, 'original', 'paper.pdf')));
  write(root, 'box/in/local.pdf', '%PDF-local');
  const local = JSON.stringify({
    format: 'wcompare-project', version: 2, mode: 'pdf',
    files: { left: { abs: path.join(root, 'box/in/local.pdf'), rel: 'local.pdf' }, right: null },
  });
  write(root, 'box/in/local.wcproj', local);
  write(root, 'box/in/broken.wcproj', '{ not json');
  write(root, 'box/in/other.wcproj', '{"format":"something-else","files":{"left":{"rel":"x.pdf"}}}');
  fs.mkdirSync(path.join(root, 'deep/er'), { recursive: true });

  const copied = await transfer(root, ['box'], 'deep/er', true);
  assert.deepEqual(copied.errors, []);
  const moved = await transfer(root, ['box'], 'deep', false);
  assert.deepEqual(pairs(moved), [{ from: 'box', to: 'deep/box' }]);

  for (const dir of ['deep/er/box/in', 'deep/box/in']) {
    const abs = path.join(root, dir);
    const stashed = projectFile.parse(read(root, `${dir}/stashed.wcproj`), path.join(abs, 'stashed.wcproj'));
    assert.deepEqual(stashed.files.left, { path: pdf, missing: false }, dir);
    assert.equal(JSON.parse(read(root, `${dir}/stashed.wcproj`)).custom.keep.length, 3);
    // 함께 옮겨진 문서는 새 자리의 것을 가리킨다.
    const raw = JSON.parse(read(root, `${dir}/local.wcproj`));
    assert.deepEqual(raw.files.left, { abs: path.join(abs, 'local.pdf'), rel: 'local.pdf' });
    assert.equal(read(root, `${dir}/broken.wcproj`), '{ not json');
    assert.equal(read(root, `${dir}/other.wcproj`), '{"format":"something-else","files":{"left":{"rel":"x.pdf"}}}');
    assert.equal(read(root, `${dir}/local.pdf`), '%PDF-local');
    assert.deepEqual(fs.readdirSync(abs).filter(name => name.startsWith('.')), []);
  }
  assert.equal(exists(root, 'box'), false);
  assert.deepEqual(fs.readdirSync(path.join(root, 'stash')), [HASH]);
});

test('retarget leaves an already-correct project untouched and keeps unknown targets pointing at the same place', t => {
  const { root } = tempRoot(t);
  const pdf = write(root, `stash/${HASH}/original/paper.pdf`);
  const good = JSON.stringify({ format: 'wcompare-project', version: 2, files: { left: { abs: pdf, rel: path.join('stash', HASH, 'original', 'paper.pdf') } } });
  assert.equal(retarget(good, root, root, root), null);
  assert.equal(retarget('nope', root, root, root), null);

  // 아직 동기화되지 않은(없는) 문서: abs는 그대로 두고 rel만 같은 자리를 가리키게 고친다.
  const pending = JSON.stringify({ format: 'wcompare-project', version: 2, files: { left: { abs: '/Users/elsewhere/docs/later.pdf', rel: 'docs/later.pdf' } } });
  const next = JSON.parse(retarget(pending, root, path.join(root, 'a'), root));
  assert.deepEqual(next.files.left, { abs: '/Users/elsewhere/docs/later.pdf', rel: path.join('..', 'docs', 'later.pdf') });
});
