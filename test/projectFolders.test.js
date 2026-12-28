const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const workspace = require('../src/main/workspace');
const papers = require('../src/main/paperProjects');
const projects = require('../src/main/workspaceProjects');
const folders = require('../src/main/projectFolders');
const { serialize, parse } = require('../src/main/projectFile');

const sha = data => crypto.createHash('sha256').update(data).digest('hex');
const MARKER = { id: 'm1', page: 1, kind: 'highlight', color: '#ffd64a', rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05 }] };

// 폴더 아래 모든 파일의 상대경로 → 내용 해시. "건드리지 않았다"를 확인하는 데 쓴다.
function tree(dir, base = dir, out = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) tree(target, base, out);
    else out[path.relative(base, target)] = sha(fs.readFileSync(target));
  }
  return out;
}

function setup(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-folders-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = workspace.openRoot(path.join(home, 'papers'));
  const source = path.join(home, 'paper one.pdf');
  fs.writeFileSync(source, '%PDF-1.4 first paper %%EOF');
  const other = path.join(home, 'other.pdf');
  fs.writeFileSync(other, '%PDF-1.4 second paper %%EOF');
  return { home, root, source, other };
}

// 공용 stash의 논문 + 그것을 가리키는 낱개 .wcproj (예전 구조).
function legacy(root, source) {
  const shared = papers.ensure(root, source);
  papers.saveNotes(shared, { general: 'shared note', pages: { 2: 'page two' } });
  fs.writeFileSync(shared.translation, '%PDF-1.4 translated %%EOF');
  papers.translationSaved(shared, { engine: 'test' });
  fs.writeFileSync(shared.projectFile, serialize({
    mode: 'pdf', files: { left: shared.source, right: shared.translation },
    view: { page: { left: 4, right: 2 }, layout: 'compare' }, markers: { left: [MARKER], right: [] },
  }, shared.projectFile));
  const flat = projects.ensureProject(root, '', shared);
  return { shared, flat };
}

test('create는 PDF를 자기 stash로 복사한 자기 완결 폴더를 겹치지 않는 이름으로 만든다', (t) => {
  const { root, source, other } = setup(t);
  const outer = folders.create(root, '', 'reading', { mode: 'pdf', files: { left: source, right: null }, view: { page: { left: 3, right: 1 } } });
  assert.equal(outer, path.join(root, 'reading.wcproj'));
  assert.equal(folders.isFolder(outer), true);
  assert.equal(folders.manifest(outer), path.join(outer, 'project.wcproj'));
  assert.equal(folders.manifest(source), source);

  const hash = sha(fs.readFileSync(source));
  const stored = path.join(outer, 'stash', hash, 'original', 'paper one.pdf');
  const project = projects.readProject(outer);
  assert.equal(project.folder, outer);
  assert.deepEqual(project.files, { left: { path: stored, missing: false }, right: null });
  assert.equal(project.view.page.left, 3);
  const raw = JSON.parse(fs.readFileSync(path.join(outer, 'project.wcproj'), 'utf8'));
  assert.equal(raw.files.left.rel, path.join('stash', hash, 'original', 'paper one.pdf'));
  assert.equal(raw.files.left.abs, stored);
  assert.equal(fs.existsSync(path.join(root, 'stash')), false); // 공용 stash를 만들지 않는다
  assert.equal(fs.readFileSync(source, 'utf8'), '%PDF-1.4 first paper %%EOF');
  assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('.')), []); // 임시 폴더가 남지 않는다

  // 내부 스냅샷도 최종 위치를 가리킨다.
  const mine = papers.read(path.join(outer, 'stash', hash));
  assert.equal(parse(fs.readFileSync(mine.projectFile, 'utf8'), mine.projectFile).files.left.path, stored);

  assert.equal(folders.containing(root, stored), outer);
  assert.equal(folders.containing(root, outer), outer);
  assert.equal(folders.containing(root, path.join(root, 'none.pdf')), null);
  assert.equal(folders.containing(root, source), null);

  // 같은 이름·같은 논문으로 다시 만들면 독립된 두 번째 폴더가 된다.
  const second = folders.create(root, '', 'reading.wcproj', { mode: 'pdf', files: { left: source, right: other } });
  assert.equal(second, path.join(root, 'reading 2.wcproj'));
  assert.equal(fs.readdirSync(path.join(second, 'stash')).length, 2);
  papers.saveNotes(papers.read(path.join(second, 'stash', hash)), { general: 'only here' });
  assert.equal(papers.loadNotes(mine).general, '');

  assert.throws(() => folders.create(root, '', 'bad', { mode: 'pdf', files: { left: path.join(root, 'gone.pdf') } }), /찾을 수 없습니다/);
  assert.deepEqual(fs.readdirSync(root).sort(), ['reading 2.wcproj', 'reading.wcproj']);
  assert.throws(() => folders.create(root, 'reading.wcproj', 'nested', { mode: 'pdf', files: { left: source } }));
});

test('upgrade는 낱개 프로젝트를 같은 경로의 폴더로 바꾸고 원본을 백업하며 공용 stash는 그대로 둔다', (t) => {
  const { root, source } = setup(t);
  const { shared, flat } = legacy(root, source);
  const flatBytes = fs.readFileSync(flat);
  const before = tree(path.join(root, 'stash'));

  const outer = folders.upgrade(root, flat);
  assert.equal(outer, flat);
  assert.equal(folders.isFolder(outer), true);
  assert.equal(folders.upgrade(root, outer), outer); // 다시 불러도 그대로
  assert.equal(folders.upgrade(root, path.join(outer, 'project.wcproj')), outer);
  assert.deepEqual(tree(path.join(root, 'stash')), before);

  // 백업: 숨김 폴더에 원본 바이트 그대로.
  const backups = path.join(root, '.wcompare-backups');
  const sessions = fs.readdirSync(backups).filter(name => name !== '.lock');
  assert.equal(sessions.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(backups, sessions[0], 'files', path.basename(flat))), flatBytes);
  const record = JSON.parse(fs.readFileSync(path.join(backups, sessions[0], 'backup.json'), 'utf8'));
  assert.deepEqual(record.projects, [{ path: path.basename(flat), sha256: sha(flatBytes) }]);
  assert.equal(fs.existsSync(path.join(backups, '.lock')), false);
  assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('.wcproj-')), []);

  // 보기 상태·마커·자료가 폴더 안으로 따라온다.
  const hash = shared.data.sourceHash;
  const project = projects.readProject(outer);
  assert.equal(project.files.left.path, path.join(outer, 'stash', hash, 'original', 'paper one.pdf'));
  assert.equal(project.files.right.path, path.join(outer, 'stash', hash, 'translation', 'paper one.ko.pdf'));
  assert.equal(project.managedMarkers, true);
  assert.equal(project.view.page.left, 4);
  assert.equal(project.markers.left.length, 1);
  // 논문 폴더는 통째로 복사된다. 경로를 담는 두 파일(project.json·내부 스냅샷)만 새로 쓴다.
  const rewritten = name => name === 'project.json' || name.endsWith('.wcproj');
  const copied = tree(path.join(outer, 'stash', hash));
  const original = tree(shared.root);
  assert.deepEqual(Object.keys(copied).sort(), Object.keys(original).sort());
  for (const name of Object.keys(original).filter(name => !rewritten(name))) assert.equal(copied[name], original[name], name);
  assert.ok(Object.keys(original).some(name => name.endsWith('paper-notes.json')));

  // 폴더 안의 PDF로 ensure하면 그 폴더의 자료를 쓰고, 공용 stash는 읽지도 쓰지도 않는다.
  const mine = papers.ensure(root, project.files.left.path);
  assert.equal(mine.root, path.join(outer, 'stash', hash));
  assert.equal(papers.ensure(root, project.files.right.path).document, 'translation');
  assert.equal(papers.loadNotes(mine).general, 'shared note');
  papers.saveNotes(mine, { general: 'private note' });
  papers.saveSummary(mine, { overview: 'private overview' }, { engine: 'test' });
  assert.equal(papers.loadNotes(shared).general, 'shared note');
  assert.deepEqual(tree(path.join(root, 'stash')), before);

  // paper(): 폴더 안 경로, 예전 공용 경로, 바깥 원본(별칭·내용), 사라진 파일(이름)로 찾는다.
  assert.equal(folders.paper(root, outer, project.files.left.path).document, 'original');
  assert.equal(folders.paper(root, outer, project.files.right.path).document, 'translation');
  assert.equal(folders.paper(root, outer, shared.source).root, mine.root);
  assert.equal(folders.paper(root, outer, shared.translation).document, 'translation');
  assert.equal(folders.paper(root, outer, source).root, mine.root);
  const copy = path.join(path.dirname(source), 'renamed copy.pdf');
  fs.copyFileSync(source, copy);
  assert.equal(folders.paper(root, outer, copy).document, 'original');
  assert.equal(folders.paper(root, outer, path.join(root, 'nowhere', 'paper one.pdf')).document, 'original');
  fs.writeFileSync(copy, '%PDF-1.4 unrelated %%EOF');
  assert.equal(folders.paper(root, outer, copy), null);
  assert.equal(folders.paper(root, path.join(outer, 'project.wcproj'), source), null);
  assert.equal(folders.paper(root, path.join(root, 'missing.wcproj'), source), null);

  // 트리의 속성 창: 바깥 폴더가 경로이고 자료는 모두 폴더 안에서만 나온다.
  const info = projects.details(root, path.basename(outer), path.join(root, 'stash'));
  assert.equal(info.path, outer);
  assert.equal(info.folder, true);
  assert.ok(info.files.length > 3);
  assert.ok(info.files.every(file => file.path.startsWith(outer + path.sep)));
});

test('upgrade는 비교 프로젝트·작업 폴더 밖 파일을 그대로 두고, 자료가 없으면 아무것도 바꾸지 않는다', (t) => {
  const { home, root, source } = setup(t);
  for (const name of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(root, name), name);
  const diff = path.join(root, 'diff.wcproj');
  fs.writeFileSync(diff, serialize({ mode: 'diff', files: { left: path.join(root, 'a.txt'), right: path.join(root, 'b.txt') } }, diff));
  assert.equal(folders.upgrade(root, diff), diff);
  assert.equal(folders.isFolder(diff), false);
  assert.equal(folders.manifest(diff), diff);

  const outside = path.join(home, 'outside.wcproj');
  fs.writeFileSync(outside, serialize({ mode: 'pdf', files: { left: source, right: null } }, outside));
  assert.equal(folders.upgrade(root, outside), outside);
  assert.equal(fs.statSync(outside).isFile(), true);

  const broken = path.join(root, 'broken.wcproj');
  fs.writeFileSync(broken, serialize({ mode: 'pdf', files: { left: path.join(root, 'gone.pdf'), right: null } }, broken));
  const bytes = fs.readFileSync(broken);
  assert.throws(() => folders.upgrade(root, broken), /찾을 수 없어/);
  assert.deepEqual(fs.readFileSync(broken), bytes);
  assert.equal(fs.existsSync(path.join(root, '.wcompare-backups')), false);

  // 다른 쪽이 변환 중(잠금이 살아 있음)이면 기다리게 하고 파일은 그대로다.
  const { flat } = legacy(root, source);
  const flatBytes = fs.readFileSync(flat);
  fs.mkdirSync(path.join(root, '.wcompare-backups', '.lock'), { recursive: true });
  assert.throws(() => folders.upgrade(root, flat), /바꾸는 중/);
  assert.deepEqual(fs.readFileSync(flat), flatBytes);
  // 오래 방치된 잠금은 풀고 진행한다.
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(path.join(root, '.wcompare-backups', '.lock'), old, old);
  assert.equal(folders.isFolder(folders.upgrade(root, flat)), true);
});

test('ensure는 폴더 프로젝트를 찾고, 낱개 프로젝트는 바꾸고, 없으면 독립된 사본으로 만든다', (t) => {
  const { root, source } = setup(t);
  const { shared, flat } = legacy(root, source);
  const before = tree(path.join(root, 'stash'));

  const outer = folders.ensure(root, '', shared);
  assert.equal(outer, flat); // 같은 논문의 낱개 프로젝트가 폴더로 바뀐다
  assert.equal(folders.isFolder(outer), true);
  assert.equal(folders.ensure(root, '', shared), outer);
  const mine = folders.paper(root, outer, shared.source);
  assert.equal(folders.ensure(root, '', mine), outer); // 폴더 자신의 논문으로도 같은 프로젝트

  // 다른 폴더에는 새 사본을 만든다. 메모는 그 시점의 복사본이고 이후로는 따로 간다.
  workspace.mkdir(root, '', 'week2');
  const second = folders.ensure(root, 'week2', mine, { name: '둘째' });
  assert.equal(second, path.join(root, 'week2', '둘째.wcproj'));
  const theirs = folders.paper(root, second, mine.source);
  assert.notEqual(theirs.root, mine.root);
  papers.saveNotes(theirs, { general: 'second copy' });
  assert.equal(papers.loadNotes(mine).general, 'shared note');
  assert.equal(JSON.parse(fs.readFileSync(path.join(theirs.root, 'project.json'), 'utf8')).aliases
    .some(alias => alias.startsWith(outer)), false);

  // 번역이 나중에 생기면 비어 있던 오른쪽만 자기 사본으로 채운다.
  fs.rmSync(second, { recursive: true });
  const third = folders.create(root, 'week2', 'no translation', { mode: 'pdf', files: { left: source, right: null }, managedMarkers: true });
  assert.equal(folders.ensure(root, 'week2', shared, { fill: false }), third);
  assert.equal(projects.readProject(third).files.right, null);
  assert.equal(folders.ensure(root, 'week2', shared), third);
  assert.equal(projects.readProject(third).files.right.path,
    path.join(third, 'stash', shared.data.sourceHash, 'translation', 'paper one.ko.pdf'));

  assert.deepEqual(tree(path.join(root, 'stash')), before);
  // 예전 공개 API는 폴더 프로젝트를 낱개 프로젝트로 착각하지 않는다.
  const again = projects.ensureProject(root, 'week2', shared);
  assert.equal(fs.statSync(again).isFile(), true);
});

test('migrateAll은 낱개 PDF 프로젝트를 모두 바꾸고 건너뛴 것과 실패를 따로 센다', (t) => {
  const { root, source, other } = setup(t);
  const { flat } = legacy(root, source);
  workspace.mkdir(root, '', 'sub');
  const second = projects.ensureProject(root, 'sub', papers.ensure(root, other));
  fs.writeFileSync(path.join(root, 'a.txt'), 'a');
  const diff = path.join(root, 'sub', 'diff.wcproj');
  fs.writeFileSync(diff, serialize({ mode: 'diff', files: { left: path.join(root, 'a.txt'), right: null } }, diff));
  const broken = path.join(root, 'sub', 'broken.wcproj');
  fs.writeFileSync(broken, serialize({ mode: 'pdf', files: { left: path.join(root, 'gone.pdf'), right: null } }, broken));
  const existing = folders.create(root, '', 'already', { mode: 'pdf', files: { left: source } });
  const before = tree(path.join(root, 'stash'));

  const result = folders.migrateAll(root);
  assert.equal(result.converted, 2);
  assert.equal(result.already, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.failed, 1);
  assert.deepEqual(result.projects.sort(), [path.basename(flat), `sub/${path.basename(second)}`].sort());
  assert.deepEqual(result.errors.map(error => error.path), ['sub/broken.wcproj']);
  assert.equal(folders.isFolder(flat) && folders.isFolder(second) && folders.isFolder(existing), true);
  assert.equal(fs.statSync(diff).isFile() && fs.statSync(broken).isFile(), true);
  assert.deepEqual(tree(path.join(root, 'stash')), before);
  // 한 번의 실행은 백업 폴더 하나에 모인다.
  assert.deepEqual(Object.keys(tree(path.join(result.backup, 'files'))).sort(),
    [path.basename(flat), path.join('sub', path.basename(second))].sort());

  const again = folders.migrateAll(root);
  assert.deepEqual([again.converted, again.already, again.skipped, again.failed], [0, 3, 1, 1]);
});

test('처음 여는 원문은 임시 논문을 씨앗으로 프로젝트 폴더만 만들고 공용 stash를 남기지 않는다', (t) => {
  const { home, root, source, other } = setup(t);
  assert.equal(papers.unrecorded(root, source), true);
  assert.equal(fs.existsSync(path.join(root, 'stash')), false); // 확인만으로는 아무것도 만들지 않는다

  // ipc의 stagedPaper와 같은 순서: 숨김 임시 폴더에 논문을 만들고, 프로젝트 폴더로 복사한 뒤 임시 폴더만 지운다.
  const base = fs.mkdtempSync(path.join(root, '.wcompare-open-'));
  const seed = papers.ensureIn(base, source, home);
  papers.saveNotes(seed, { general: 'imported note' });
  fs.mkdirSync(path.join(seed.explanationDir, '.work-abc'), { recursive: true });
  fs.writeFileSync(path.join(seed.explanationDir, '.work-abc', 'partial.json'), '{}');
  fs.writeFileSync(path.join(seed.explanationDir, 'kept.json'), '{}');
  const outer = folders.ensure(root, '', seed);
  fs.rmSync(base, { recursive: true, force: true });

  assert.equal(folders.isFolder(outer), true);
  assert.deepEqual(fs.readdirSync(root), [path.basename(outer)]); // 공용 stash도 임시 폴더도 없다
  const mine = folders.paper(root, outer, source);
  assert.equal(mine.document, 'original');
  assert.equal(mine.root, path.join(outer, 'stash', sha(fs.readFileSync(source))));
  assert.equal(papers.loadNotes(mine).general, 'imported note');
  assert.equal(fs.existsSync(path.join(mine.explanationDir, 'kept.json')), true);
  assert.equal(fs.existsSync(path.join(mine.explanationDir, '.work-abc')), false); // 만들다 만 작업 폴더는 복사하지 않는다
  // 폴더 안 어디에도 임시 경로가 남지 않는다.
  const project = projects.readProject(outer);
  assert.equal(project.files.left.path, mine.source);
  assert.equal(parse(fs.readFileSync(mine.projectFile, 'utf8'), mine.projectFile).files.left.path, mine.source);
  assert.equal(fs.readFileSync(path.join(mine.root, 'project.json'), 'utf8').includes('.wcompare-open-'), false);
  assert.deepEqual(mine.data.aliases, [source]);

  // 폴더의 논문에 붙인 바깥 번역본은 같은 폴더의 번역으로 찾는다(새 논문이 생기지 않는다).
  const translated = path.join(home, 'legacy', 'paper one.ko.pdf');
  fs.mkdirSync(path.dirname(translated));
  fs.writeFileSync(translated, '%PDF-1.4 translated %%EOF');
  papers.attachTranslation(mine, translated);
  const attached = folders.paper(root, outer, translated);
  assert.equal(attached.document, 'translation');
  assert.equal(attached.root, mine.root);
  assert.equal(papers.storedPath(attached), mine.translation);
  assert.equal(fs.existsSync(path.join(root, 'stash')), false);

  // 이미 관리되는 문서·번역본·예전 공용 기록이 있는 원문은 임시 씨앗 대상이 아니다.
  assert.equal(papers.unrecorded(root, mine.source), false);
  assert.equal(papers.unrecorded(root, translated), false);
  assert.equal(papers.unrecorded(root, other), true);
  const shared = papers.ensure(root, other);
  assert.equal(papers.unrecorded(root, other), false);
  assert.equal(papers.unrecorded(root, shared.source), false);
  fs.writeFileSync(other, '%PDF-1.4 second paper, edited %%EOF'); // 내용이 바뀌어도 별칭 기록이 남아 있다
  assert.equal(papers.unrecorded(root, other), false);
  assert.equal(papers.unrecorded(root, source), true); // 공용 stash가 있어도 기록 없는 원문은 대상이다
  assert.throws(() => papers.unrecorded(root, path.join(home, 'gone.pdf')));
});

test('링크와 앱 전용 폴더는 프로젝트 폴더로 보지 않는다', (t) => {
  const { home, root, source } = setup(t);
  const outer = folders.create(root, '', 'real', { mode: 'pdf', files: { left: source } });
  fs.symlinkSync(outer, path.join(root, 'link.wcproj'));
  assert.equal(folders.isFolder(path.join(root, 'link.wcproj')), false);
  assert.equal(folders.containing(root, path.join(root, 'link.wcproj')), outer); // 실제 위치로 풀린다
  const elsewhere = path.join(home, 'elsewhere.wcproj');
  fs.cpSync(outer, elsewhere, { recursive: true });
  assert.equal(folders.containing(root, elsewhere), null);
  fs.symlinkSync(elsewhere, path.join(root, 'escape.wcproj'));
  assert.equal(folders.containing(root, path.join(root, 'escape.wcproj', 'project.wcproj')), null);
  fs.mkdirSync(path.join(root, 'stash'));
  fs.cpSync(outer, path.join(root, 'stash', 'hidden.wcproj'), { recursive: true });
  assert.equal(folders.containing(root, path.join(root, 'stash', 'hidden.wcproj')), null);
  fs.mkdirSync(path.join(root, 'empty.wcproj'));
  assert.equal(folders.isFolder(path.join(root, 'empty.wcproj')), false);
  assert.equal(folders.upgrade(root, path.join(root, 'empty.wcproj')), path.join(root, 'empty.wcproj'));
});
