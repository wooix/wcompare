const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const workspace = require('../src/main/workspace');
const { serialize, parse } = require('../src/main/projectFile');
const projects = require('../src/main/workspaceProjects');

const HASH = 'a'.repeat(64);
const MARKER = { id: 'm1', page: 1, kind: 'highlight', color: '#ffd64a', rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05 }] };
const read = file => parse(fs.readFileSync(file, 'utf8'), file);

function setup(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-projects-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = workspace.openRoot(path.join(home, 'papers'));
  const stash = path.join(home, 'store', 'stash');
  const base = path.join(stash, HASH);
  const paper = {
    root: base, data: { sourceHash: HASH, name: 'lecture01 intro.pdf' },
    source: path.join(base, 'original', 'lecture01 intro.pdf'),
    translation: path.join(base, 'translation', 'lecture01 intro.ko.pdf'),
    projectFile: path.join(base, 'lecture01 intro.wcproj'),
  };
  fs.mkdirSync(path.dirname(paper.source), { recursive: true });
  fs.mkdirSync(path.dirname(paper.translation), { recursive: true });
  fs.writeFileSync(paper.source, '%PDF-1.4 source');
  const other = path.join(home, 'other.pdf');
  fs.writeFileSync(other, '%PDF-1.4 other');
  return { home, root, stash, base, paper, other };
}

test('defaultName은 첫 단어를 파일 시스템에 안전한 이름으로 돌려준다', () => {
  assert.equal(projects.defaultName('lecture01.pdf'), 'lecture01');
  assert.equal(projects.defaultName('standford cs111.pdf'), 'standford');
  assert.equal(projects.defaultName('강의 노트.PDF'), '강의');
  assert.equal(projects.defaultName('강의'.normalize('NFD') + '.pdf'), '강의');
  assert.equal(projects.defaultName('a:b?c d.pdf'), 'a_b_c');
  assert.equal(projects.defaultName('..hidden. more.pdf'), 'hidden');
  assert.equal(projects.defaultName('.pdf'), 'paper');
  assert.equal(projects.defaultName('con.pdf'), 'con_');
  assert.ok(Buffer.byteLength(projects.defaultName(`${'가'.repeat(300)}.pdf`)) <= 120);
});

test('ensureProject는 겹치는 이름을 덮어쓰지 않고, 이름이 바뀐 프로젝트를 다시 찾아 상태를 지킨다', (t) => {
  const { root, paper, other } = setup(t);
  const unrelated = path.join(root, 'lecture01.wcproj');
  fs.writeFileSync(unrelated, serialize({ mode: 'pdf', files: { left: other, right: null } }, unrelated));
  const unrelatedText = fs.readFileSync(unrelated, 'utf8');
  fs.writeFileSync(paper.projectFile, serialize({
    mode: 'pdf', files: { left: paper.source, right: null },
    view: { page: { left: 3, right: 1 }, layout: 'compare' }, markers: { left: [MARKER], right: [] },
  }, paper.projectFile));

  const created = projects.ensureProject(root, '', paper);
  assert.equal(created, path.join(root, 'lecture01 2.wcproj'));
  assert.equal(fs.readFileSync(unrelated, 'utf8'), unrelatedText);
  const first = read(created);
  assert.deepEqual(first.files, { left: { path: paper.source, missing: false }, right: null });
  assert.equal(first.managedMarkers, true);
  assert.equal(first.view.page.left, 3);
  assert.equal(first.view.layout, 'compare');
  assert.equal(first.markers.left.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(created, 'utf8')).files.left.rel, path.relative(root, paper.source));
  assert.equal(projects.ensureProject(root, '', paper), created);

  // 사용자가 이름을 바꾸고 보기 상태를 고친 뒤에도 같은 프로젝트를 찾는다.
  const renamed = path.join(root, '내 강의.wcproj');
  fs.renameSync(created, renamed);
  fs.writeFileSync(renamed, serialize({ ...first, files: { left: paper.source, right: null },
    view: { page: { left: 7, right: 1 } } }, renamed));
  assert.equal(projects.ensureProject(root, '', paper), renamed);
  assert.deepEqual(fs.readdirSync(root).map(name => name.normalize('NFC')).sort(), ['lecture01.wcproj', '내 강의.wcproj'].sort());

  // 번역이 생기면 비어 있던 오른쪽만 채운다.
  fs.writeFileSync(paper.translation, '%PDF-1.4 translation');
  const untouched = fs.readFileSync(renamed, 'utf8');
  assert.equal(projects.ensureProject(root, '', paper, { fill: false }), renamed);
  assert.equal(fs.readFileSync(renamed, 'utf8'), untouched);
  assert.equal(projects.ensureProject(root, '', paper), renamed);
  const filled = read(renamed);
  assert.equal(filled.files.right.path, paper.translation);
  assert.equal(filled.view.page.left, 7);
  assert.equal(filled.markers.left.length, 1);
  assert.equal(filled.managedMarkers, true);
  assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('.')), []);
});

test('ensureProject는 오른쪽에 다른 파일을 둔 프로젝트를 건드리지 않고 경로를 검증한다', (t) => {
  const { home, root, paper, other } = setup(t);
  const { rel } = workspace.mkdir(root, '', '비교');
  const compare = path.join(root, rel, 'lecture01.wcproj');
  fs.writeFileSync(compare, serialize({ mode: 'pdf', files: { left: paper.source, right: other } }, compare));
  const before = fs.readFileSync(compare, 'utf8');
  fs.writeFileSync(paper.translation, '%PDF-1.4 translation');

  const created = projects.ensureProject(root, rel, paper);
  assert.equal(created, path.join(root, rel, 'lecture01 2.wcproj'));
  assert.equal(fs.readFileSync(compare, 'utf8'), before);
  assert.equal(read(created).files.right.path, paper.translation);
  assert.equal(projects.ensureProject(root, rel, paper), created);
  assert.equal(path.basename(projects.ensureProject(root, '', paper, { name: '세미나: 1주차' })), '세미나_ 1주차.wcproj');

  fs.symlinkSync(home, path.join(root, 'link'));
  for (const bad of ['..', 'link', '.hidden', '없는 폴더', '세미나_ 1주차.wcproj']) {
    assert.throws(() => projects.ensureProject(root, bad, paper));
  }
  assert.throws(() => projects.ensureProject(root, '', { ...paper, data: { sourceHash: 'x', name: 'a.pdf' } }));
});

test('copyProject는 같은 쌍을 한 번만 옮기고 이름이 겹치면 번호를 붙인다', (t) => {
  const { root, paper, other } = setup(t);
  fs.writeFileSync(paper.translation, '%PDF-1.4 translation');
  const snapshot = { mode: 'pdf', files: { left: paper.source, right: paper.translation },
    view: { page: { left: 2, right: 2 } }, markers: { left: [MARKER], right: [] } };

  const copied = projects.copyProject(root, '', snapshot, '내 프로젝트.wcproj');
  assert.equal(copied, path.join(root, '내 프로젝트.wcproj'));
  assert.equal(read(copied).markers.left.length, 1);
  assert.equal(read(copied).view.page.left, 2);
  assert.equal(projects.copyProject(root, '', read(copied), '다른 이름'), copied);
  assert.equal(projects.ensureProject(root, '', paper), copied);

  const second = projects.copyProject(root, '', { mode: 'pdf', files: { left: other, right: null } }, '내 프로젝트');
  assert.equal(second, path.join(root, '내 프로젝트 2.wcproj'));
  assert.equal(path.basename(projects.copyProject(root, '', { mode: 'diff', files: { left: other, right: other } })), 'other.wcproj');
  assert.equal(fs.readdirSync(root).length, 3);
  assert.throws(() => projects.copyProject(root, '', { files: { left: 'relative.pdf' } }, 'x'));
});

test('details는 이 논문의 보관 폴더 항목만 한국어 이름으로 나열한다', (t) => {
  const { home, root, stash, base, paper, other } = setup(t);
  for (const file of ['project.json', 'annotations/paper-notes.json', 'annotations/original.json', 'ai/summary.json',
    'ai/abstract.md', 'explanation/key/current.json', 'explanation/key/deep/nested.json']) {
    fs.mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
    fs.writeFileSync(path.join(base, file), '{}');
  }
  const unrelated = path.join(stash, 'b'.repeat(64));
  fs.mkdirSync(unrelated, { recursive: true });
  fs.writeFileSync(path.join(unrelated, 'project.json'), '{}');
  fs.symlinkSync(other, path.join(base, 'secret.json'));
  fs.symlinkSync(home, path.join(base, 'interpretation'));

  const created = projects.ensureProject(root, '', paper);
  fs.writeFileSync(paper.translation, '%PDF-1.4 translation');
  projects.ensureProject(root, '', paper);
  fs.rmSync(paper.translation);

  const info = projects.details(root, 'lecture01.wcproj', stash);
  assert.equal(info.name, 'lecture01');
  assert.equal(info.path, created);
  const byLabel = Object.fromEntries(info.files.map(file => [file.label, file]));
  assert.deepEqual(byLabel['원본 PDF'], { label: '원본 PDF', name: 'lecture01 intro.pdf', path: paper.source, missing: false });
  assert.equal(byLabel['번역 PDF'].path, paper.translation);
  assert.equal(byLabel['번역 PDF'].missing, true);
  for (const label of ['프로젝트 정보', '메모', '원본 마커', '원본 요약', '이전 웹 설명']) assert.equal(byLabel[label].missing, false, label);
  assert.equal(byLabel['기타 파일'].path, path.join(base, 'ai', 'abstract.md'));
  assert.equal(byLabel['해석'], undefined);
  assert.ok(info.files.every(file => file.path.startsWith(base + path.sep)));
  assert.ok(info.files.every(file => !/secret|nested|current/.test(file.path)));
  assert.equal(new Set(info.files.map(file => file.path)).size, info.files.length);

  // 보관 폴더를 주지 않으면 프로젝트가 가리키는 파일만 돌려준다.
  assert.deepEqual(projects.details(root, 'lecture01.wcproj').files.map(file => file.label), ['원본 PDF', '번역 PDF']);

  // 좌우가 같은 파일이면 한 번만 넣는다.
  const same = path.join(root, 'same.wcproj');
  fs.writeFileSync(same, serialize({ mode: 'diff', files: { left: other, right: other } }, same));
  assert.deepEqual(projects.details(root, 'same.wcproj', stash).files,
    [{ label: '왼쪽 파일', name: 'other.pdf', path: other, missing: false }]);

  fs.symlinkSync(created, path.join(root, 'linked.wcproj'));
  assert.throws(() => projects.details(root, 'linked.wcproj', stash));
  assert.throws(() => projects.details(root, '', stash));
  assert.throws(() => projects.details(root, '../store/x.wcproj', stash));
});
