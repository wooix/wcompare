const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const workspace = require('../src/main/workspace');

function tempRoot(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-actions-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = workspace.openRoot(path.join(home, 'papers'));
  return { home, root };
}

const write = (root, rel, text = 'x') => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

test('actionTarget accepts editable items and rejects root, hidden, reserved, links and unsupported files', t => {
  const { home, root } = tempRoot(t);
  write(root, 'a.pdf');
  write(root, 'sub/p.wcproj');
  write(root, 'notes.txt');
  write(root, '.hidden.pdf');
  write(root, 'stash/x.pdf');
  fs.mkdirSync(path.join(root, 'pack.wcbundle'));
  write(home, 'outside.pdf');
  fs.symlinkSync(path.join(home, 'outside.pdf'), path.join(root, 'link.pdf'));
  fs.symlinkSync(home, path.join(root, 'linkdir'));

  const pdf = workspace.actionTarget(root, 'a.pdf');
  assert.equal(pdf.kind, 'pdf');
  assert.equal(pdf.abs, path.join(root, 'a.pdf'));
  assert.deepEqual(pdf.parts, ['a.pdf']);
  assert.ok(pdf.stat.isFile());
  assert.equal(workspace.actionTarget(root, 'sub').kind, 'dir');
  assert.equal(workspace.actionTarget(root, 'sub/p.wcproj').kind, 'project');
  assert.equal(workspace.actionTarget(root, 'pack.wcbundle').kind, 'bundle');

  for (const rel of ['', 'notes.txt', '.hidden.pdf', 'stash', 'stash/x.pdf', 'link.pdf', 'linkdir', 'linkdir/outside.pdf',
    '../outside.pdf', 'sub/../a.pdf', 'missing.pdf']) {
    assert.throws(() => workspace.actionTarget(root, rel), undefined, rel);
  }
});

test('renameItem keeps the extension, never duplicates it and blocks path injection', t => {
  const { root } = tempRoot(t);
  write(root, 'sub/a.pdf', 'A');
  write(root, 'p.wcproj', '{}');
  write(root, 'Upper.PDF', 'U');

  const renamed = workspace.renameItem(root, 'sub/a.pdf', '  새 이름 ');
  assert.deepEqual(renamed, { rel: 'sub/새 이름.pdf', abs: path.join(root, 'sub', '새 이름.pdf'), kind: 'pdf' });
  assert.equal(fs.readFileSync(renamed.abs, 'utf8'), 'A');
  assert.ok(!fs.existsSync(path.join(root, 'sub', 'a.pdf')));

  assert.equal(workspace.renameItem(root, renamed.rel, 'b.PDF').rel, 'sub/b.pdf');
  assert.equal(workspace.renameItem(root, 'sub/b.pdf', 'v1.2').rel, 'sub/v1.2.pdf');
  assert.equal(workspace.renameItem(root, 'p.wcproj', 'q.wcproj').rel, 'q.wcproj');
  assert.equal(workspace.renameItem(root, 'q.wcproj', 'r.pdf').rel, 'r.pdf.wcproj');
  assert.equal(workspace.renameItem(root, 'Upper.PDF', 'lower').rel, 'lower.PDF');
  assert.equal(workspace.renameItem(root, 'lower.PDF', 'lower').rel, 'lower.PDF'); // 변화 없음

  for (const bad of ['', '   ', '.pdf', '.x', '..', '../up', 'a/b', 'a\\b', 'a:b', 'a\0b', 'x.', 'x'.repeat(300), null, 7]) {
    assert.throws(() => workspace.renameItem(root, 'sub/v1.2.pdf', bad), undefined, String(bad));
  }
  assert.deepEqual(fs.readdirSync(path.join(root, 'sub')), ['v1.2.pdf']);
});

test('renameItem never overwrites an existing file, folder or symlink', t => {
  const { home, root } = tempRoot(t);
  write(root, 'a.pdf', 'A');
  write(root, 'b.pdf', 'B');
  write(root, 'dir1/in.pdf', '1');
  write(root, 'dir2/keep.pdf', '2');
  fs.mkdirSync(path.join(root, 'empty'));
  fs.mkdirSync(path.join(root, 'd.pdf'));
  write(home, 'outside.pdf', 'O');
  fs.symlinkSync(path.join(home, 'outside.pdf'), path.join(root, 'link.pdf'));
  fs.symlinkSync(path.join(root, 'nowhere'), path.join(root, 'dangling.pdf'));
  fs.symlinkSync(home, path.join(root, 'linkdir'));
  fs.linkSync(path.join(root, 'a.pdf'), path.join(root, 'hard.pdf'));

  for (const name of ['b', 'd', 'link', 'dangling', 'hard']) {
    assert.throws(() => workspace.renameItem(root, 'a.pdf', name), /이미 있습니다/, name);
  }
  for (const name of ['dir2', 'empty', 'linkdir']) {
    assert.throws(() => workspace.renameItem(root, 'dir1', name), /이미 있습니다/, name);
  }
  assert.equal(fs.readFileSync(path.join(root, 'a.pdf'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(path.join(root, 'b.pdf'), 'utf8'), 'B');
  assert.equal(fs.readFileSync(path.join(home, 'outside.pdf'), 'utf8'), 'O');
  assert.ok(fs.lstatSync(path.join(root, 'dangling.pdf')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(root, 'linkdir')).isSymbolicLink());
  assert.ok(fs.existsSync(path.join(root, 'dir1', 'in.pdf')));
  assert.ok(fs.existsSync(path.join(root, 'dir2', 'keep.pdf')));
  assert.ok(fs.statSync(path.join(root, 'empty')).isDirectory());
  assert.throws(() => workspace.renameItem(root, 'link.pdf', 'z'));
  assert.throws(() => workspace.renameItem(root, '', 'z'));
});

test('renameItem renames folders and bundles, including case-only changes', t => {
  const { root } = tempRoot(t);
  write(root, 'dir/in.pdf', '1');
  write(root, 'pack.wcbundle/inner.json', '{}');
  write(root, 'case.pdf', 'C');

  const dir = workspace.renameItem(root, 'dir', '논문');
  assert.deepEqual(dir, { rel: '논문', abs: path.join(root, '논문'), kind: 'dir' });
  assert.equal(fs.readFileSync(path.join(root, '논문', 'in.pdf'), 'utf8'), '1');
  assert.ok(!fs.existsSync(path.join(root, 'dir')));
  for (const bad of ['stash', 'Project-Import-Backups', 'x.pdf', 'x.wcbundle', '.git', 'a/b']) {
    assert.throws(() => workspace.renameItem(root, '논문', bad), undefined, bad);
  }

  const bundle = workspace.renameItem(root, 'pack.wcbundle', 'box');
  assert.deepEqual(bundle, { rel: 'box.wcbundle', abs: path.join(root, 'box.wcbundle'), kind: 'bundle' });
  assert.ok(fs.existsSync(path.join(root, 'box.wcbundle', 'inner.json')));

  assert.equal(workspace.renameItem(root, '논문', 'Papers').rel, 'Papers');
  assert.equal(workspace.renameItem(root, 'Papers', 'papers').rel, 'papers');
  assert.equal(workspace.renameItem(root, 'case.pdf', 'CASE').rel, 'CASE.pdf');
  const names = fs.readdirSync(root);
  assert.ok(names.includes('papers') && !names.includes('Papers'));
  assert.ok(names.includes('CASE.pdf') && !names.includes('case.pdf'));
  assert.equal(fs.readFileSync(path.join(root, 'CASE.pdf'), 'utf8'), 'C');
  assert.equal(fs.readFileSync(path.join(root, 'papers', 'in.pdf'), 'utf8'), '1');
});

test('trashItem re-validates the confirmed target and only calls the injected trash', async t => {
  const { home, root } = tempRoot(t);
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const calls = [];
  const trash = async (abs) => { calls.push(abs); fs.renameSync(abs, path.join(bin, path.basename(abs))); };

  write(root, 'a.pdf', 'A');
  write(root, 'dir/in.pdf', '1');
  const file = workspace.actionTarget(root, 'a.pdf');
  assert.deepEqual(await workspace.trashItem(root, 'a.pdf', file, trash), { rel: 'a.pdf', abs: file.abs, kind: 'pdf' });
  const dir = workspace.actionTarget(root, 'dir');
  assert.equal((await workspace.trashItem(root, 'dir', dir, trash)).kind, 'dir');
  assert.deepEqual(calls, [file.abs, dir.abs]);
  assert.equal(fs.readFileSync(path.join(bin, 'a.pdf'), 'utf8'), 'A'); // 지우지 않고 옮겼다
  assert.ok(fs.existsSync(path.join(bin, 'dir', 'in.pdf')));

  // 확인하는 사이 같은 경로가 다른 항목으로 바뀜
  write(root, 'b.pdf', 'old');
  const stale = workspace.actionTarget(root, 'b.pdf');
  fs.renameSync(path.join(root, 'b.pdf'), path.join(root, 'moved.pdf'));
  write(root, 'b.pdf', 'new');
  await assert.rejects(workspace.trashItem(root, 'b.pdf', stale, trash), /바뀌었습니다/);
  // 사라짐 / 링크로 바뀜 / expected 누락·다른 항목 / 루트
  const gone = workspace.actionTarget(root, 'moved.pdf');
  fs.renameSync(path.join(root, 'moved.pdf'), path.join(home, 'elsewhere.pdf'));
  await assert.rejects(workspace.trashItem(root, 'moved.pdf', gone, trash));
  fs.symlinkSync(path.join(home, 'elsewhere.pdf'), path.join(root, 'moved.pdf'));
  await assert.rejects(workspace.trashItem(root, 'moved.pdf', gone, trash));
  const current = workspace.actionTarget(root, 'b.pdf');
  await assert.rejects(workspace.trashItem(root, 'b.pdf', null, trash));
  await assert.rejects(workspace.trashItem(root, 'b.pdf', { abs: current.abs, kind: 'pdf' }, trash));
  await assert.rejects(workspace.trashItem(root, 'b.pdf', current, null));
  await assert.rejects(workspace.trashItem(root, '', current, trash));
  assert.equal(calls.length, 2);

  // 휴지통 실패·아무 일도 하지 않은 휴지통은 오류, 항목은 그대로
  await assert.rejects(workspace.trashItem(root, 'b.pdf', current, async () => { throw new Error('denied'); }), /denied/);
  await assert.rejects(workspace.trashItem(root, 'b.pdf', current, async () => {}), /옮기지 못했습니다/);
  assert.equal(fs.readFileSync(path.join(root, 'b.pdf'), 'utf8'), 'new');
});
