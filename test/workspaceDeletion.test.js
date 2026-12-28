const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const workspace = require('../src/main/workspace');
const { serialize } = require('../src/main/projectFile');
const deletion = require('../src/main/workspaceDeletion');

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);

function setup(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-deletion-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, root: workspace.openRoot(path.join(home, 'papers')) };
}

function write(file, text = 'x') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

const stashDir = (root, hash) => path.join(root, 'stash', hash);
const original = (root, hash) => path.join(stashDir(root, hash), 'original', 'paper.pdf');
const translation = (root, hash) => path.join(stashDir(root, hash), 'translation', 'paper.ko.pdf');

function makeStash(root, hash, data = {}) {
  write(path.join(stashDir(root, hash), 'project.json'), JSON.stringify({
    format: 'wcompare-paper-project', version: 1, sourceHash: hash, name: 'paper.pdf',
    aliases: [path.join(root, '..', 'loose.pdf')], ...data,
  }));
  write(original(root, hash), '%PDF-1.4');
  write(translation(root, hash), '%PDF-1.4');
  write(path.join(stashDir(root, hash), 'annotations', 'paper-notes.json'), '{}');
  return stashDir(root, hash);
}

function makeProject(root, rel, left, right = null) {
  const file = path.join(root, rel);
  return write(file, serialize({ mode: 'pdf', files: { left, right } }, file));
}

const rawProject = (root, rel, files) =>
  write(path.join(root, rel), JSON.stringify({ format: 'wcompare-project', version: 2, mode: 'pdf', files }));

const targetsOf = (root, ...rels) => rels.map(rel => ({ rel, before: workspace.actionTarget(root, rel) }));

// shell.trashItem 대역 — 작업 폴더 밖으로 옮긴다. hook은 옮기기 직전에 불린다(경합 재현용).
function trasher(home, hook) {
  const bin = path.join(home, 'trash');
  fs.mkdirSync(bin, { recursive: true });
  const moved = [];
  const trash = async (abs) => {
    if (hook) await hook(abs);
    fs.renameSync(abs, path.join(bin, `${moved.length}-${path.basename(abs)}`));
    moved.push(abs);
  };
  trash.moved = moved;
  return trash;
}

async function run(root, targets, options) {
  const planned = await deletion.plan(root, targets);
  return deletion.execute(root, targets, planned, options);
}

test('deleting a project trashes its stash but not external PDFs or unrelated stashes', async (t) => {
  const { home, root } = setup(t);
  makeStash(root, A);
  makeStash(root, B);
  const loose = write(path.join(home, 'loose.pdf'), '%PDF-1.4');
  write(path.join(root, 'paper.pdf'), '%PDF-1.4');
  makeProject(root, 'p.wcproj', original(root, A), translation(root, A));
  makeProject(root, 'ext.wcproj', loose);

  const targets = targetsOf(root, 'p.wcproj', 'ext.wcproj');
  const planned = await deletion.plan(root, targets);
  assert.deepEqual(planned.remove, [stashDir(root, A)]);
  assert.deepEqual(planned.shared, []);
  assert.deepEqual(planned.warnings, []);

  const trash = trasher(home);
  const changed = [];
  let checks = 0;
  assert.equal(await deletion.execute(root, targets, planned, {
    trash, changed: (rel, before) => changed.push([rel, before.abs]), check: () => { checks += 1; },
  }), true);
  assert.deepEqual(trash.moved, [path.join(root, 'p.wcproj'), path.join(root, 'ext.wcproj'), stashDir(root, A)]);
  assert.deepEqual(changed, [['p.wcproj', path.join(root, 'p.wcproj')], ['ext.wcproj', path.join(root, 'ext.wcproj')],
    [`stash/${A}`, stashDir(root, A)]]);
  assert.ok(checks >= 5);
  assert.ok(fs.existsSync(loose));
  assert.ok(fs.existsSync(path.join(root, 'paper.pdf')));
  assert.ok(fs.existsSync(stashDir(root, B)));
});

test('a stash referenced by a surviving copy is kept; deleting every reference removes it', async (t) => {
  const { home, root } = setup(t);
  makeStash(root, A);
  makeStash(root, B);
  makeProject(root, 'p.wcproj', original(root, A));
  makeProject(root, 'deep/er/copy.wcproj', path.join(home, 'loose.pdf'), translation(root, A)); // 오른쪽만 참조
  makeProject(root, 'q.wcproj', original(root, B));

  const first = targetsOf(root, 'p.wcproj', 'q.wcproj');
  const planned = await deletion.plan(root, first);
  assert.deepEqual(planned.shared, [stashDir(root, A)]);
  assert.deepEqual(planned.remove, [stashDir(root, B)]);
  const trash = trasher(home);
  assert.equal(await deletion.execute(root, first, planned, { trash }), true);
  assert.ok(fs.existsSync(stashDir(root, A)));
  assert.ok(!fs.existsSync(stashDir(root, B)));

  assert.equal(await run(root, targetsOf(root, 'deep'), { trash }), true);
  assert.ok(!fs.existsSync(stashDir(root, A)));
});

test('folder deletion collects nested projects and paths written on another Mac', async (t) => {
  const { home, root } = setup(t);
  makeStash(root, A);
  makeStash(root, B);
  makeStash(root, C);
  makeProject(root, 'dir/a.wcproj', original(root, A));
  // 다른 Mac에서 만든 뒤 하위 폴더로 옮긴 프로젝트: rel·abs 모두 이 Mac에는 없는 경로다.
  rawProject(root, 'dir/sub/b.wcproj', { left: {
    rel: `../stash/${B}/original/paper.pdf`, abs: `/Users/other/Drive/ws/stash/${B}/original/paper.pdf` }, right: null });
  rawProject(root, 'keep.wcproj', { left: null, right: { abs: `/Users/other/Drive/ws/stash/${C}/translation/paper.ko.pdf` } });
  rawProject(root, 'dir/c.wcproj', { left: { abs: `/Users/other/Drive/ws/stash/${C}/original/paper.pdf` } });
  fs.mkdirSync(path.join(root, 'dir', 'pack.wcbundle'));
  makeProject(root, 'dir/pack.wcbundle/inner.wcproj', original(root, C)); // 묶음 안은 보지 않는다

  const targets = targetsOf(root, 'dir');
  const planned = await deletion.plan(root, targets);
  assert.deepEqual(planned.remove, [stashDir(root, A), stashDir(root, B)]);
  assert.deepEqual(planned.shared, [stashDir(root, C)]);
  assert.equal(await deletion.execute(root, targets, planned, { trash: trasher(home) }), true);
  assert.deepEqual(fs.readdirSync(path.join(root, 'stash')), [C]);
});

test('unsafe or uncertain stashes are never planned for removal', async (t) => {
  const { home, root } = setup(t);
  // 링크로 바뀐 보관 폴더
  const elsewhere = path.join(home, 'elsewhere', A);
  write(path.join(elsewhere, 'project.json'), JSON.stringify({ format: 'wcompare-paper-project', sourceHash: A, name: 'paper.pdf' }));
  write(path.join(elsewhere, 'original', 'paper.pdf'));
  fs.mkdirSync(path.join(root, 'stash'));
  fs.symlinkSync(elsewhere, stashDir(root, A));
  makeProject(root, 'link.wcproj', original(root, A));
  // project.json의 해시가 다른 폴더 / project.json이 없는 폴더
  makeStash(root, B, { sourceHash: C });
  makeProject(root, 'mismatch.wcproj', original(root, B));
  write(original(root, C));
  makeProject(root, 'bare.wcproj', original(root, C));

  const planned = await deletion.plan(root, targetsOf(root, 'link.wcproj', 'mismatch.wcproj', 'bare.wcproj'));
  assert.deepEqual(planned.remove, []);
  assert.deepEqual(planned.shared, []);
  assert.equal(planned.warnings.length, 3);
  assert.ok(planned.warnings.every(message => message.includes('유지')));
});

test('namesake stashes, traversal and non-stash mentions are not references', async (t) => {
  const { home, root } = setup(t);
  makeStash(root, A);
  makeStash(root, B);
  makeStash(root, C);
  // 하위 폴더의 같은 이름 stash가 더 가깝다 → 루트의 보관 자료라고 확신할 수 없다.
  write(path.join(root, 'sub', 'stash', A, 'original', 'paper.pdf'));
  rawProject(root, 'sub/near.wcproj', { left: { abs: `/Users/other/ws/stash/${A}/original/paper.pdf` } });
  // 작업 폴더 밖의 실제 파일을 가리키는 경로(다른 작업 폴더의 stash)
  write(path.join(home, 'outside', 'stash', B, 'original', 'paper.pdf'));
  rawProject(root, 'sub/out.wcproj', { left: { rel: `../../outside/stash/${B}/original/paper.pdf` } });
  // 해시가 경로 꼴이 아닌 곳에만 적힌 프로젝트, 형식이 다른 파일
  rawProject(root, 'sub/odd.wcproj', { left: { abs: `/tmp/${C}/paper.pdf` }, note: `stash/${C}/original/paper.pdf` });
  write(path.join(root, 'sub', 'fake.wcproj'), JSON.stringify({ format: 'other', files: { left: { abs: original(root, C) } } }));

  const targets = targetsOf(root, 'sub');
  const planned = await deletion.plan(root, targets);
  assert.deepEqual(planned.remove, []);
  assert.ok(planned.warnings.some(message => message.includes('near.wcproj')));
  assert.ok(planned.warnings.some(message => message.includes('fake.wcproj')));
  const trash = trasher(home);
  assert.equal(await deletion.execute(root, targets, planned, { trash }), true);
  assert.deepEqual(trash.moved, [path.join(root, 'sub')]);
  assert.deepEqual(fs.readdirSync(path.join(root, 'stash')).sort(), [A, B, C]);
  assert.ok(fs.existsSync(path.join(home, 'outside', 'stash', B, 'original', 'paper.pdf')));
});

test('corrupt or unreadable projects keep data', async (t) => {
  const { root } = setup(t);
  makeStash(root, A);
  makeStash(root, B);
  makeProject(root, 'a.wcproj', original(root, A));
  makeProject(root, 'b.wcproj', original(root, B));
  write(path.join(root, 'broken.wcproj'), `{"files": ${JSON.stringify(original(root, A))}`); // 깨졌지만 A를 언급한다
  write(path.join(root, 'doomed-broken.wcproj'), '{');

  let planned = await deletion.plan(root, targetsOf(root, 'a.wcproj', 'b.wcproj', 'doomed-broken.wcproj'));
  assert.deepEqual(planned.shared, [stashDir(root, A)]);
  assert.deepEqual(planned.remove, [stashDir(root, B)]);
  assert.ok(planned.warnings.some(message => message.includes('doomed-broken.wcproj')));

  write(path.join(root, 'other', 'huge.wcproj'), ' '.repeat(2 * 1024 * 1024 + 1)); // 읽지 않는 크기 → 알 수 없음
  planned = await deletion.plan(root, targetsOf(root, 'b.wcproj'));
  assert.deepEqual(planned.remove, []);
  assert.ok(planned.warnings.some(message => message.includes('other/huge.wcproj')));

  fs.rmSync(path.join(root, 'other'), { recursive: true });
  write(path.join(root, 'cloud', '.evicted.wcproj.icloud'));
  planned = await deletion.plan(root, targetsOf(root, 'b.wcproj'));
  assert.deepEqual(planned.remove, []);
  assert.equal(planned.warnings.length, 1);
});

test('changes between confirmation and execution cancel before anything is trashed', async (t) => {
  const { home, root } = setup(t);
  makeStash(root, A);
  makeStash(root, B);
  makeProject(root, 'p.wcproj', original(root, A));
  const targets = targetsOf(root, 'p.wcproj');
  const trash = trasher(home);

  // 1) 다른 기기에서 같은 논문을 가리키는 프로젝트가 동기화됐다.
  let planned = await deletion.plan(root, targets);
  makeProject(root, 'synced/copy.wcproj', original(root, A));
  await assert.rejects(deletion.execute(root, targets, planned, { trash }), /바뀌었습니다/);
  fs.rmSync(path.join(root, 'synced'), { recursive: true });

  // 2) 지울 프로젝트의 내용이 바뀌었다(같은 inode) — 확인받지 않은 B는 지우지 않는다.
  planned = await deletion.plan(root, targets);
  fs.writeFileSync(path.join(root, 'p.wcproj'), serialize({ mode: 'pdf', files: { left: original(root, B), right: null } },
    path.join(root, 'p.wcproj')));
  await assert.rejects(deletion.execute(root, targets, planned, { trash }), /바뀌었습니다/);

  // 3) 보관 자료의 project.json이 바뀌었다.
  planned = await deletion.plan(root, targets);
  makeStash(root, B, { name: 'renamed.pdf' });
  await assert.rejects(deletion.execute(root, targets, planned, { trash }), /바뀌었습니다/);

  // 4) check가 막으면 아무것도 하지 않는다.
  planned = await deletion.plan(root, targets);
  await assert.rejects(deletion.execute(root, targets, planned, { trash, check: () => { throw new Error('작업 중입니다'); } }), /작업 중/);
  await assert.rejects(deletion.execute(root, targets, { remove: [] }, { trash }), /계획/);
  await assert.rejects(deletion.execute(root, targets, planned, {}), /휴지통/);

  assert.deepEqual(trash.moved, []);
  assert.ok(fs.existsSync(path.join(root, 'p.wcproj')));
});

test('a reference appearing while items are being trashed keeps the stash', async (t) => {
  const { home, root } = setup(t);
  makeStash(root, A);
  makeProject(root, 'p.wcproj', original(root, A));
  const trash = trasher(home, (abs) => {
    if (abs.endsWith('p.wcproj')) makeProject(root, 'late.wcproj', original(root, A));
  });
  await assert.rejects(run(root, targetsOf(root, 'p.wcproj'), { trash }), /유지했습니다/);
  assert.deepEqual(trash.moved, [path.join(root, 'p.wcproj')]);
  assert.ok(fs.existsSync(original(root, A)));
});

test('a stash whose contents change during execution is kept', async (t) => {
  const { home, root } = setup(t);
  makeStash(root, A);
  makeProject(root, 'p.wcproj', original(root, A));
  const trash = trasher(home, (abs) => {
    if (abs.endsWith('p.wcproj')) makeStash(root, A, { name: 'other.pdf' });
  });
  await assert.rejects(run(root, targetsOf(root, 'p.wcproj'), { trash }), /내용이 바뀌어 유지/);
  assert.ok(fs.existsSync(stashDir(root, A)));
});

test('partial failure keeps the stash of items that stayed', async (t) => {
  const { home, root } = setup(t);
  makeStash(root, A);
  makeStash(root, B);
  makeStash(root, C);
  makeProject(root, 'a.wcproj', original(root, A), translation(root, C));
  makeProject(root, 'b.wcproj', original(root, B), translation(root, C));
  const changed = [];
  const trash = trasher(home, (abs) => {
    if (abs.endsWith('a.wcproj')) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
  });
  const targets = targetsOf(root, 'a.wcproj', 'b.wcproj');
  const planned = await deletion.plan(root, targets);
  assert.deepEqual(planned.remove, [A, B, C].map(hash => stashDir(root, hash)));
  await assert.rejects(deletion.execute(root, targets, planned, { trash, changed: rel => changed.push(rel) }),
    error => /a\.wcproj: .*EBUSY/.test(error.message) && /보관 자료 2개/.test(error.message));
  assert.deepEqual(changed, ['b.wcproj', `stash/${B}`]);
  assert.ok(fs.existsSync(path.join(root, 'a.wcproj')));
  assert.deepEqual(fs.readdirSync(path.join(root, 'stash')).sort(), [A, C]);
});

test('check stopping midway and stash trash failures leave remaining data in place', async (t) => {
  const { home, root } = setup(t);
  makeStash(root, A);
  makeStash(root, B);
  makeProject(root, 'p.wcproj', original(root, A), translation(root, B));

  // 보이는 항목을 옮긴 뒤 작업 폴더가 바뀌었다 → 보관 자료는 그대로 둔다.
  let trash = trasher(home);
  await assert.rejects(run(root, targetsOf(root, 'p.wcproj'), {
    trash, check: () => { if (trash.moved.length) throw new Error('작업 폴더가 변경되었습니다'); },
  }), /작업 폴더가 변경[\s\S]*중단/);
  assert.deepEqual(trash.moved, [path.join(root, 'p.wcproj')]);

  // 보관 폴더 하나를 휴지통으로 옮기지 못해도 나머지는 진행하고 실패를 알린다.
  makeProject(root, 'p.wcproj', original(root, A), translation(root, B));
  trash = trasher(home, (abs) => { if (abs === stashDir(root, A)) throw new Error('denied'); });
  await assert.rejects(run(root, targetsOf(root, 'p.wcproj'), { trash }), /보관 자료 aaaaaaaa…: 휴지통으로 옮기지 못했습니다 \(denied\)/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'stash')), [A]);
});

test('plan rejects malformed targets', async (t) => {
  const { home, root } = setup(t);
  await assert.rejects(deletion.plan(root, []), /올바르지/);
  await assert.rejects(deletion.plan(root, [{ rel: 'x', before: { abs: path.join(home, 'x.wcproj'), kind: 'project' } }]), /올바르지/);
  await assert.rejects(deletion.plan(root, [{ rel: '', before: { abs: root, kind: 'dir' } }]), /올바르지/);
});
