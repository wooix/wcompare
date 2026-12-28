const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { serialize, parse } = require('../src/main/projectFile');
const { migrateProjects } = require('../src/main/stashMigration');

const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const temp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-stash-')));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

function unique(directory, name) {
  const extension = path.extname(name);
  const base = name.slice(0, -extension.length);
  for (let index = 1; ; index++) {
    const file = path.join(directory, index === 1 ? name : `${base} ${index}${extension}`);
    if (!fs.existsSync(file)) return file;
  }
}

// workspaceProjects 대역: 실제 모듈과 같은 계약(경로 문자열 반환)만 흉내 낸다.
function helpers(calls = []) {
  return {
    calls,
    ensureProject(root, relDir, paper) {
      calls.push(['ensure', paper.data.sourceHash]);
      const file = path.join(root, relDir, `${paper.data.name.replace(/\.pdf$/i, '').split(/\s+/)[0]}.wcproj`);
      if (!fs.existsSync(file)) {
        const saved = parse(fs.readFileSync(paper.projectFile, 'utf8'), paper.projectFile);
        write(file, serialize({ mode: 'pdf', files: { left: saved.files.left?.path, right: saved.files.right?.path },
          view: saved.view, markers: saved.markers }, file));
      }
      return file;
    },
    copyProject(root, relDir, snapshot, preferredName) {
      calls.push(['copy', preferredName]);
      const file = unique(path.join(root, relDir), preferredName);
      write(file, serialize(snapshot, file));
      return file;
    },
  };
}

function paper(storage, content, name = 'Deep learning.pdf', extra = {}) {
  const hash = sha(content);
  const root = path.join(storage, 'projects', hash);
  const base = name.replace(/\.pdf$/i, '');
  write(path.join(root, 'original', name), content);
  write(path.join(root, 'translation', `${base}.ko.pdf`), extra.translation || `ko:${content}`);
  write(path.join(root, 'ai', 'summary.json'), extra.summary || '{"a":1}');
  write(path.join(root, 'project.json'), JSON.stringify({ format: 'wcompare-paper-project', version: 1, sourceHash: hash,
    name, aliases: [], translationAliases: [], legacyImported: true, createdAt: extra.createdAt || '2026-01-01T00:00:00.000Z' }));
  const internal = path.join(root, `${base}.wcproj`);
  write(internal, serialize({ mode: 'pdf', files: { left: path.join(root, 'original', name),
    right: path.join(root, 'translation', `${base}.ko.pdf`) } }, internal));
  return { hash, root, name, base };
}

test('copies papers into the stash, creates visible projects and backs up the old folder', () => {
  const storage = temp(); const workspace = temp();
  const one = paper(storage, 'pdf-one');
  const result = migrateProjects(storage, workspace, helpers());
  assert.equal(result.count, 1);
  assert.deepEqual(result.paths, [path.join(workspace, 'Deep.wcproj')]);
  assert.equal(fs.readFileSync(path.join(workspace, 'stash', one.hash, 'original', one.name), 'utf8'), 'pdf-one');
  assert.equal(fs.readFileSync(path.join(workspace, 'stash', one.hash, 'ai', 'summary.json'), 'utf8'), '{"a":1}');
  assert.ok(/projects-backup-\d{8}-\d{6}$/.test(result.backup));
  assert.equal(fs.existsSync(path.join(storage, 'projects')), false);
  assert.equal(fs.readFileSync(path.join(result.backup, one.hash, 'original', one.name), 'utf8'), 'pdf-one');
  const visible = parse(fs.readFileSync(result.paths[0], 'utf8'), result.paths[0]);
  assert.equal(visible.files.left.path, path.join(workspace, 'stash', one.hash, 'original', one.name));
  assert.deepEqual(migrateProjects(storage, workspace, helpers()), { count: 0, backup: null, paths: [] });
});

test('keeps user-named loose projects and does not duplicate the same pair', () => {
  const storage = temp(); const workspace = temp();
  const one = paper(storage, 'pdf-one');
  const two = paper(storage, 'pdf-two', 'Other paper.pdf');
  const loose = path.join(storage, 'projects', '내 논문.wcproj');
  const text = JSON.parse(serialize({ mode: 'pdf', files: { left: path.join(one.root, 'original', one.name),
    right: path.join(one.root, 'translation', `${one.base}.ko.pdf`) },
  markers: { left: [{ id: 'm1', page: 1, kind: 'highlight', rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.1 }] }] } }, loose));
  // 다른 Mac 에서 온 파일: abs 는 그 Mac 의 경로이고 rel 은 없다.
  text.files.left = { abs: `/Users/other/Library/wcompare/projects/${one.hash}/original/${one.name}` };
  write(loose, JSON.stringify(text));
  const used = helpers();
  const result = migrateProjects(storage, workspace, used);
  assert.deepEqual(used.calls, [['copy', '내 논문.wcproj'], ['ensure', two.hash]]);
  assert.deepEqual(result.paths, [path.join(workspace, '내 논문.wcproj'), path.join(workspace, 'Other.wcproj')]);
  const visible = parse(fs.readFileSync(result.paths[0], 'utf8'), result.paths[0]);
  assert.equal(visible.files.left.path, path.join(workspace, 'stash', one.hash, 'original', one.name));
  assert.equal(visible.files.right.path, path.join(workspace, 'stash', one.hash, 'translation', `${one.base}.ko.pdf`));
  assert.equal(visible.markers.left.length, 1);
  assert.ok(result.backup);
});

test('merges the same paper from two Macs without overwriting either version', () => {
  const first = temp(); const second = temp(); const workspace = temp();
  const one = paper(first, 'pdf-one', 'Deep learning.pdf', { summary: '{"mac":"a"}' });
  paper(second, 'pdf-one', 'Deep learning.pdf', { summary: '{"mac":"b"}', createdAt: '2026-02-02T00:00:00.000Z' });
  write(path.join(second, 'projects', one.hash, 'annotations', 'paper-notes.json'), '{"general":"b"}');
  write(path.join(second, 'projects', one.hash, 'original', 'renamed.pdf'), 'pdf-one');
  const a = migrateProjects(first, workspace, helpers());
  const used = helpers();
  const b = migrateProjects(second, workspace, used);
  const stash = path.join(workspace, 'stash', one.hash);
  assert.equal(fs.readFileSync(path.join(stash, 'ai', 'summary.json'), 'utf8'), '{"mac":"a"}');
  assert.equal(fs.readFileSync(path.join(stash, 'annotations', 'paper-notes.json'), 'utf8'), '{"general":"b"}');
  assert.equal(fs.readFileSync(path.join(stash, 'original', 'renamed.pdf'), 'utf8'), 'pdf-one');
  const kept = sha('{"mac":"b"}').slice(0, 16);
  assert.equal(fs.readFileSync(path.join(workspace, 'stash', '.conflicts', one.hash, kept, 'ai', 'summary.json'), 'utf8'), '{"mac":"b"}');
  assert.ok(b.conflicts >= 2); // summary.json + project.json(+ 내부 wcproj)
  assert.deepEqual(b.paths, a.paths); // 보이는 프로젝트는 하나뿐이다.
  assert.deepEqual(used.calls, []);
  assert.deepEqual(fs.readdirSync(workspace).filter(name => name.endsWith('.wcproj')), ['Deep.wcproj']);
  assert.ok(b.backup);
});

test('is idempotent while the old folder stays and protects text projects', () => {
  const storage = temp(); const workspace = temp(); const outside = temp();
  paper(storage, 'pdf-one');
  write(path.join(outside, 'a.md'), '# a');
  write(path.join(storage, 'projects', 'notes', 'b.md'), '# b');
  const loose = path.join(storage, 'projects', 'notes', '비교.wcproj');
  write(loose, serialize({ mode: 'diff', files: { left: path.join(outside, 'a.md'),
    right: path.join(storage, 'projects', 'notes', 'b.md') } }, loose));
  const first = migrateProjects(storage, workspace, helpers());
  assert.equal(first.backup, null); // 예전 폴더 안의 Markdown 을 가리키므로 이름을 바꾸지 않는다.
  assert.equal(first.count, 2);
  assert.equal(first.paths[0], path.join(workspace, 'notes', '비교.wcproj'));
  const visible = parse(fs.readFileSync(first.paths[0], 'utf8'), first.paths[0]);
  assert.equal(visible.mode, 'diff');
  assert.equal(visible.files.left.path, path.join(outside, 'a.md'));
  assert.equal(visible.files.right.path, path.join(storage, 'projects', 'notes', 'b.md'));
  assert.equal(fs.existsSync(path.join(workspace, 'stash', 'a.md')), false);
  const used = helpers();
  const second = migrateProjects(storage, workspace, used);
  assert.deepEqual(second.paths, first.paths);
  assert.deepEqual(used.calls, []);
  assert.equal(fs.existsSync(path.join(workspace, 'notes', '비교 2.wcproj')), false);
});

test('a failed helper leaves the old projects untouched and a rerun finishes', () => {
  const storage = temp(); const workspace = temp();
  const one = paper(storage, 'pdf-one');
  assert.throws(() => migrateProjects(storage, workspace, { ensureProject() { throw new Error('boom'); }, copyProject() {} }), /boom/);
  assert.equal(fs.readFileSync(path.join(one.root, 'original', one.name), 'utf8'), 'pdf-one');
  const result = migrateProjects(storage, workspace, helpers());
  assert.equal(result.count, 1);
  assert.ok(result.backup);
});

test('ignores a symlinked projects folder', { skip: process.platform === 'win32' }, () => {
  const storage = temp(); const real = temp(); const workspace = temp();
  paper(real, 'pdf-one');
  fs.symlinkSync(path.join(real, 'projects'), path.join(storage, 'projects'));
  assert.deepEqual(migrateProjects(storage, workspace, helpers()), { count: 0, backup: null, paths: [] });
  assert.equal(fs.existsSync(path.join(workspace, 'stash')), false);
});
