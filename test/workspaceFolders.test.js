// 폴더형 프로젝트(<이름>.wcproj 폴더: project.wcproj + stash/<해시>/…)를 작업 폴더가 프로젝트 한 줄로 다루는지 확인한다.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const workspace = require('../src/main/workspace');
const { transfer, retargetFolder } = require('../src/main/workspaceTransfer');
const deletion = require('../src/main/workspaceDeletion');
const { serialize } = require('../src/main/projectFile');

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const PDF = '%PDF-1.4 private copy';

function setup(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-folders-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, root: workspace.openRoot(path.join(home, 'papers')) };
}

function write(file, text = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

const manifestOf = outer => path.join(outer, workspace.PROJECT_MANIFEST);
const readManifest = outer => JSON.parse(fs.readFileSync(manifestOf(outer), 'utf8'));
const privateRel = hash => `stash/${hash}/original/paper.pdf`;

// 폴더형 프로젝트 하나. abs: true면 안쪽 프로젝트 파일에 절대경로도 적는다. pdf: false면 원본이 아직 동기화되지 않은 상태.
function makeFolder(root, rel, hash, { view = {}, abs = false, pdf = true, extra = {} } = {}) {
  const outer = path.join(root, rel);
  const file = path.join(outer, privateRel(hash));
  if (pdf) write(file, PDF);
  write(path.join(outer, 'stash', hash, 'project.json'), JSON.stringify({
    format: 'wcompare-paper-project', version: 1, sourceHash: hash, name: 'paper.pdf',
  }));
  write(path.join(outer, 'stash', hash, 'annotations', 'paper-notes.json'), '{"note":"mine"}');
  write(manifestOf(outer), `${JSON.stringify({
    format: 'wcompare-project', version: 2, mode: 'pdf',
    files: { left: { rel: privateRel(hash), ...(abs && { abs: file }) }, right: null },
    view, ...extra,
  }, null, 2)}\n`);
  return outer;
}

// 공용 stash(루트 바로 아래)의 논문 하나 — 옛 형식이 쓰던 자료.
function makeShared(root, hash) {
  const dir = path.join(root, 'stash', hash);
  write(path.join(dir, 'project.json'), JSON.stringify({
    format: 'wcompare-paper-project', version: 1, sourceHash: hash, name: 'paper.pdf',
  }));
  write(path.join(dir, 'original', 'paper.pdf'), '%PDF-1.4 shared');
  return dir;
}

function makeLegacy(root, rel, left) {
  const file = path.join(root, rel);
  return write(file, serialize({ mode: 'pdf', files: { left, right: null } }, file));
}

const targetsOf = (root, ...rels) => rels.map(rel => ({ rel, before: workspace.actionTarget(root, rel) }));

function trasher(home) {
  const bin = path.join(home, 'trash');
  fs.mkdirSync(bin, { recursive: true });
  const moved = [];
  const trash = async (abs) => {
    fs.renameSync(abs, path.join(bin, `${moved.length}-${path.basename(abs)}`));
    moved.push(abs);
  };
  trash.moved = moved;
  return trash;
}

test('a .wcproj folder is one project row: done and covered come from the inner manifest', async (t) => {
  const { root } = setup(t);
  const outer = makeFolder(root, 'paper.wcproj', A, { view: { done: true } });
  makeFolder(root, 'open.wcproj', B);
  write(path.join(root, 'paper.pdf'), PDF); // 폴더 안 원본과 이름·크기가 같다
  write(path.join(root, 'other.pdf'), '%PDF-1.4 something else entirely');
  makeLegacy(root, 'legacy.wcproj', path.join(root, 'other-place.pdf'));
  fs.mkdirSync(path.join(root, 'sub'));

  const listed = await workspace.list(root, '');
  const byName = Object.fromEntries(listed.entries.map(entry => [entry.name, entry]));
  assert.deepEqual(Object.keys(byName).sort(),
    ['legacy.wcproj', 'open.wcproj', 'other.pdf', 'paper.pdf', 'paper.wcproj', 'sub']);
  assert.equal(byName['paper.wcproj'].kind, 'project');
  assert.equal(byName['paper.wcproj'].folder, true);
  assert.equal(byName['paper.wcproj'].done, true);
  assert.equal(byName['open.wcproj'].done, undefined);
  assert.equal(byName['legacy.wcproj'].kind, 'project');
  assert.equal(byName['legacy.wcproj'].folder, undefined);
  assert.equal(byName['paper.pdf'].covered, true);
  assert.equal(byName['other.pdf'].covered, undefined);
  assert.equal(byName.sub.kind, 'dir');

  const opened = await workspace.resolveOpen(root, 'paper.wcproj');
  assert.deepEqual(opened, { path: outer, kind: 'project', name: 'paper.wcproj', rel: 'paper.wcproj', folder: true });
  assert.equal(workspace.actionTarget(root, 'paper.wcproj').kind, 'project');
  assert.equal(workspace.dirRel(root, 'paper.wcproj'), '');
});

test('workspace APIs never go inside a project folder', async (t) => {
  const { home, root } = setup(t);
  makeFolder(root, 'dir/paper.wcproj', A);
  const inner = [
    'dir/paper.wcproj/project.wcproj',
    'dir/paper.wcproj/stash',
    `dir/paper.wcproj/stash/${A}/original/paper.pdf`,
  ];
  for (const rel of inner) {
    assert.throws(() => workspace.locate(root, rel), /경로가 올바르지 않습니다/);
    assert.throws(() => workspace.actionTarget(root, rel));
    await assert.rejects(workspace.resolveOpen(root, rel));
    assert.throws(() => workspace.dirRel(root, rel));
  }
  await assert.rejects(workspace.list(root, 'dir/paper.wcproj'), /폴더가 아닙니다/);
  await assert.rejects(workspace.list(root, 'dir/paper.wcproj/stash'));
  assert.throws(() => workspace.mkdir(root, 'dir/paper.wcproj', 'notes'), /폴더가 아닙니다/);
  assert.throws(() => workspace.mkdir(root, 'dir', 'x.wcproj'));
  const loose = write(path.join(home, 'in.pdf'), '%PDF-1.4');
  await assert.rejects(workspace.importPdfs(root, 'dir/paper.wcproj', [loose]), /폴더가 아닙니다/);
  await assert.rejects(transfer(root, ['dir/paper.wcproj/project.wcproj'], '', false).then((result) => {
    if (result.errors.length) throw new Error(result.errors[0]);
  }));
  await assert.rejects(transfer(root, ['dir'], 'dir/paper.wcproj', true), /폴더가 아닙니다/);

  // 안쪽 프로젝트 파일이 없거나 링크인 폴더는 열지 않고, 완료 표시도 읽지 않는다.
  fs.mkdirSync(path.join(root, 'empty.wcproj'));
  await assert.rejects(workspace.resolveOpen(root, 'empty.wcproj'), /프로젝트 폴더의 내용/);
  const elsewhere = write(path.join(home, 'elsewhere.wcproj'),
    JSON.stringify({ format: 'wcompare-project', version: 2, mode: 'pdf', files: {}, view: { done: true } }));
  fs.mkdirSync(path.join(root, 'linked.wcproj'));
  fs.symlinkSync(elsewhere, path.join(root, 'linked.wcproj', 'project.wcproj'));
  await assert.rejects(workspace.resolveOpen(root, 'linked.wcproj'), /프로젝트 폴더의 내용/);
  const listed = await workspace.list(root, '');
  assert.equal(listed.entries.find(entry => entry.name === 'linked.wcproj').done, undefined);
});

test('a PDF is not covered by another project folder or by a linked private stash', async (t) => {
  const { home, root } = setup(t);
  const other = makeFolder(root, 'other.wcproj', A);
  // 다른 프로젝트 폴더의 stash를 절대경로로 가리키는 프로젝트
  const outer = makeFolder(root, 'mine.wcproj', B, { pdf: false });
  const raw = readManifest(outer);
  raw.files.left = { rel: `../other.wcproj/${privateRel(A)}`, abs: path.join(other, privateRel(A)) };
  fs.writeFileSync(manifestOf(outer), JSON.stringify(raw));
  fs.rmSync(path.join(other, 'project.wcproj'));
  write(path.join(root, 'paper.pdf'), PDF);
  let listed = await workspace.list(root, '');
  assert.equal(listed.entries.find(entry => entry.name === 'paper.pdf').covered, undefined);

  // stash가 작업 폴더 밖을 가리키는 링크인 프로젝트
  const outside = path.join(home, 'outside');
  write(path.join(outside, A, 'original', 'paper.pdf'), PDF);
  const linked = path.join(root, 'linked.wcproj');
  fs.mkdirSync(linked);
  fs.symlinkSync(outside, path.join(linked, 'stash'));
  write(manifestOf(linked), JSON.stringify({
    format: 'wcompare-project', version: 2, mode: 'pdf', files: { left: { rel: privateRel(A) }, right: null },
  }));
  listed = await workspace.list(root, '');
  assert.equal(listed.entries.find(entry => entry.name === 'paper.pdf').covered, undefined);
});

test('renaming a project folder keeps its extension and its private pointers', (t) => {
  const { root } = setup(t);
  const outer = makeFolder(root, 'paper.wcproj', A);
  const before = fs.readFileSync(manifestOf(outer));
  const renamed = workspace.renameItem(root, 'paper.wcproj', 'renamed');
  assert.deepEqual(renamed, { rel: 'renamed.wcproj', abs: path.join(root, 'renamed.wcproj'), kind: 'project' });
  assert.ok(fs.readFileSync(manifestOf(renamed.abs)).equals(before));
  assert.equal(fs.readFileSync(path.join(renamed.abs, privateRel(A)), 'utf8'), PDF);
  makeFolder(root, 'taken.wcproj', B);
  assert.throws(() => workspace.renameItem(root, 'renamed.wcproj', 'taken'), /같은 이름의 항목/);
});

test('moving a project folder keeps private pointers relative and never falls back to the shared stash', async (t) => {
  const { root } = setup(t);
  makeShared(root, A); // 공용 stash에 같은 해시가 있어도 그쪽으로 돌려 잡지 않는다
  const outer = makeFolder(root, 'paper.wcproj', A, { pdf: false }); // 원본이 아직 동기화되지 않았다
  const before = fs.readFileSync(manifestOf(outer));
  fs.mkdirSync(path.join(root, 'box'));

  const result = await transfer(root, ['paper.wcproj'], 'box', false);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.items.map(item => [item.from, item.to]), [['paper.wcproj', 'box/paper.wcproj']]);
  const moved = path.join(root, 'box', 'paper.wcproj');
  assert.equal(fs.existsSync(outer), false);
  assert.ok(fs.readFileSync(manifestOf(moved)).equals(before)); // 바이트 그대로
  assert.equal(readManifest(moved).files.left.rel, privateRel(A));
  assert.deepEqual(fs.readdirSync(moved).sort(), ['project.wcproj', 'stash']);
});

test('copying a project folder makes an independent project that points at its own files', async (t) => {
  const { root } = setup(t);
  const outer = makeFolder(root, 'paper.wcproj', A, { abs: true });
  const original = fs.readFileSync(manifestOf(outer));

  const result = await transfer(root, ['paper.wcproj'], '', true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.items.map(item => item.to), ['paper 2.wcproj']);
  const copy = path.join(root, 'paper 2.wcproj');

  const left = readManifest(copy).files.left;
  assert.equal(left.rel, privateRel(A));
  assert.equal(left.abs, path.join(copy, privateRel(A))); // 원본 프로젝트의 파일을 가리키지 않는다
  assert.ok(fs.readFileSync(manifestOf(outer)).equals(original));

  // 같은 해시라도 파일은 따로다: 메모와 원본이 서로 다른 inode이고, 한쪽을 고쳐도 다른 쪽은 그대로다.
  for (const rel of [privateRel(A), `stash/${A}/annotations/paper-notes.json`, 'project.wcproj']) {
    const a = fs.lstatSync(path.join(outer, rel));
    const b = fs.lstatSync(path.join(copy, rel));
    assert.ok(a.isFile() && b.isFile());
    assert.notEqual(a.ino, b.ino);
  }
  fs.writeFileSync(path.join(copy, 'stash', A, 'annotations', 'paper-notes.json'), '{"note":"copy"}');
  assert.equal(fs.readFileSync(path.join(outer, 'stash', A, 'annotations', 'paper-notes.json'), 'utf8'), '{"note":"mine"}');

  const listed = await workspace.list(root, '');
  assert.deepEqual(listed.entries.map(entry => `${entry.name}:${entry.kind}:${entry.folder}`).sort(),
    ['paper 2.wcproj:project:true', 'paper.wcproj:project:true']);
});

test('copying refuses a project folder that contains symlinks and leaves nothing behind', async (t) => {
  const { home, root } = setup(t);
  const outer = makeFolder(root, 'paper.wcproj', A);
  const outside = write(path.join(home, 'secret.pdf'), '%PDF-1.4 secret');
  fs.symlinkSync(outside, path.join(outer, 'stash', A, 'original', 'linked.pdf'));

  const direct = await transfer(root, ['paper.wcproj'], '', true);
  assert.deepEqual(direct.items, []);
  assert.match(direct.errors[0], /심볼릭 링크/);
  assert.deepEqual(fs.readdirSync(root), ['paper.wcproj']);

  // 상위 폴더째로 복사해도 마찬가지다.
  fs.mkdirSync(path.join(root, 'dir'));
  fs.renameSync(outer, path.join(root, 'dir', 'paper.wcproj'));
  const nested = await transfer(root, ['dir'], '', true);
  assert.deepEqual(nested.items, []);
  assert.match(nested.errors[0], /심볼릭 링크/);
  assert.deepEqual(fs.readdirSync(root), ['dir']);
});

test('moving or copying a parent folder carries nested project folders as leaves', async (t) => {
  const { root } = setup(t);
  makeShared(root, B);
  const outer = makeFolder(root, 'dir/sub/paper.wcproj', A, { abs: true });
  const legacy = makeLegacy(root, 'dir/legacy.wcproj', path.join(root, 'stash', B, 'original', 'paper.pdf'));
  assert.equal(JSON.parse(fs.readFileSync(legacy, 'utf8')).files.left.rel, `../stash/${B}/original/paper.pdf`);
  fs.mkdirSync(path.join(root, 'box'));

  const copied = await transfer(root, ['dir'], 'box', true);
  assert.deepEqual(copied.errors, []);
  const copy = path.join(root, 'box', 'dir', 'sub', 'paper.wcproj');
  assert.equal(readManifest(copy).files.left.rel, privateRel(A));
  assert.equal(readManifest(copy).files.left.abs, path.join(copy, privateRel(A)));
  assert.equal(readManifest(outer).files.left.abs, path.join(outer, privateRel(A)));
  // 낱개 .wcproj는 예전처럼 공용 stash를 새 깊이에서 가리킨다.
  const copiedLegacy = JSON.parse(fs.readFileSync(path.join(root, 'box', 'dir', 'legacy.wcproj'), 'utf8'));
  assert.equal(copiedLegacy.files.left.rel, `../../stash/${B}/original/paper.pdf`);

  fs.mkdirSync(path.join(root, 'far'));
  const moved = await transfer(root, ['dir'], 'far', false);
  assert.deepEqual(moved.errors, []);
  const now = path.join(root, 'far', 'dir', 'sub', 'paper.wcproj');
  assert.equal(fs.existsSync(outer), false);
  assert.equal(readManifest(now).files.left.rel, privateRel(A));
  assert.equal(readManifest(now).files.left.abs, path.join(now, privateRel(A)));
  assert.equal(fs.readFileSync(path.join(now, privateRel(A)), 'utf8'), PDF);
});

test('retargetFolder recomputes only pointers that leave the folder', () => {
  const oldOuter = '/ws/a/paper.wcproj';
  const newOuter = '/ws/b/c/paper.wcproj';
  const text = JSON.stringify({
    format: 'wcompare-project', version: 2, mode: 'pdf',
    files: {
      left: { rel: privateRel(A), abs: `/Users/other/ws/a/paper.wcproj/${privateRel(A)}` },
      right: { rel: '../loose/right.pdf', abs: '/ws/a/loose/right.pdf' },
    },
  });
  const next = JSON.parse(retargetFolder(text, oldOuter, newOuter));
  assert.deepEqual(next.files.left, { rel: privateRel(A), abs: `${newOuter}/${privateRel(A)}` });
  assert.deepEqual(next.files.right, { rel: '../../../a/loose/right.pdf', abs: '/ws/a/loose/right.pdf' });
  // 폴더 안만 가리키고 abs가 없으면 고칠 것이 없다.
  assert.equal(retargetFolder(JSON.stringify({
    format: 'wcompare-project', version: 2, files: { left: { rel: privateRel(A) }, right: null },
  }), oldOuter, newOuter), null);
  assert.equal(retargetFolder('not json', oldOuter, newOuter), null);
});

test('deleting a project folder trashes only that folder', async (t) => {
  const { home, root } = setup(t);
  const shared = makeShared(root, A); // 변환 전 원본으로 남아 있는 공용 stash
  const outer = makeFolder(root, 'paper.wcproj', A);
  const kept = makeFolder(root, 'dir/keep.wcproj', A);

  const targets = targetsOf(root, 'paper.wcproj');
  const planned = await deletion.plan(root, targets);
  assert.deepEqual(planned.remove, []);
  assert.deepEqual(planned.shared, []);
  assert.deepEqual(planned.notes, []);
  assert.deepEqual(planned.warnings, []);

  const trash = trasher(home);
  assert.equal(await deletion.execute(root, targets, planned, { trash }), true);
  assert.deepEqual(trash.moved, [outer]);
  assert.ok(fs.existsSync(path.join(shared, 'original', 'paper.pdf')));
  assert.ok(fs.existsSync(path.join(kept, privateRel(A))));
});

test('deleting loose projects keeps the shared stash a remaining project folder was converted from', async (t) => {
  const { home, root } = setup(t);
  const sharedA = makeShared(root, A);
  const sharedB = makeShared(root, B);
  // 안쪽 프로젝트 파일이 B를 글자로 언급해도 읽지 않는다 — 폴더가 실제로 가진 해시(A)만 센다.
  makeFolder(root, 'dir/paper.wcproj', A, { extra: { note: `stash/${B}/original/paper.pdf` } });
  makeLegacy(root, 'old-a.wcproj', path.join(sharedA, 'original', 'paper.pdf'));
  makeLegacy(root, 'old-b.wcproj', path.join(sharedB, 'original', 'paper.pdf'));

  const targets = targetsOf(root, 'old-a.wcproj', 'old-b.wcproj');
  const planned = await deletion.plan(root, targets);
  assert.deepEqual(planned.remove, [sharedB]);
  assert.deepEqual(planned.shared, [sharedA]);

  const trash = trasher(home);
  assert.equal(await deletion.execute(root, targets, planned, { trash }), true);
  assert.deepEqual(trash.moved, [path.join(root, 'old-a.wcproj'), path.join(root, 'old-b.wcproj'), sharedB]);
  assert.ok(fs.existsSync(sharedA));

  // 그 프로젝트 폴더까지 함께 지우면 더는 붙잡지 않는다.
  makeLegacy(root, 'old-a.wcproj', path.join(sharedA, 'original', 'paper.pdf'));
  const both = await deletion.plan(root, targetsOf(root, 'old-a.wcproj', 'dir'));
  assert.deepEqual(both.remove, [sharedA]);
});

test('watcher reports changes inside a project folder as a change to its parent folder', async (t) => {
  const changes = [];
  const watcher = workspace.createWatcher(change => changes.push(change), { delay: 5 });
  t.after(() => watcher.close());
  const p = (...parts) => parts.join(path.sep);
  watcher.queue(p('a', 'paper.wcproj', 'project.wcproj'));
  watcher.queue(p('a', 'paper.wcproj', 'stash', A, 'original', 'paper.pdf'));
  watcher.queue(p('a', 'paper.wcproj', 'stash', A, 'annotations', 'paper-notes.json'));
  watcher.queue(p('a', 'paper.wcproj', '.wctransfer-1.tmp'));
  watcher.queue(p('b', 'paper.wcproj')); // 프로젝트 폴더 자체(또는 낱개 파일)
  watcher.queue('top.wcproj');
  await new Promise(resolve => setTimeout(resolve, 40));
  // 프로젝트 폴더 안의 메모는 해시만이 아니라 프로젝트와 함께 알린다(ipc가 그 프로젝트를 연 창의 토큰으로 바꾼다).
  assert.deepEqual(changes, [{ dirs: ['a', 'b', ''], projectNotes: [{ project: 'a/paper.wcproj', hash: A }] }]);
  // 다른 기기의 원자적 교체: 숨김 임시 파일만 보고돼도 메모 변경으로 알리고, 트리는 다시 읽지 않는다.
  changes.length = 0;
  watcher.queue(p('a', 'paper.wcproj', 'stash', A, 'annotations', '.other-mac.tmp'));
  watcher.queue(p('a', 'paper.wcproj', 'stash', A, 'original', '.sync.tmp'));
  watcher.queue(p('a', '.hidden', 'paper.wcproj', 'stash', A, 'annotations', 'paper-notes.json'));
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(changes, [{ dirs: [], projectNotes: [{ project: 'a/paper.wcproj', hash: A }] }]);
});
