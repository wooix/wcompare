const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { serialize, parse, viewPatch, cleanVideoUrl } = require('../src/main/projectFile.js');
const readingState = require('../src/main/readingState.js');
const workspace = require('../src/main/workspace.js');

function tmpdir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-state-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const marker = { id: 'm1', page: 2, kind: 'highlight', color: '#ffd64a', rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05 }] };

function project(dir, name, view) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, serialize({ mode: 'pdf', files: { left: path.join(dir, 'a.pdf'), right: null }, view,
    managedMarkers: true, markers: { left: [marker], right: [] } }, file));
  return file;
}

test('보기 왕복: 새 필드는 올바른 값만 남고, 없으면 생기지 않는다', t => {
  const dir = tmpdir(t);
  const file = project(dir, 'p.wcproj', {
    sync: false, page: { left: 3, right: 4 }, layout: 'compare', done: true, night: false, resume: true,
    zoom: 1.25, summaryTab: 'flow', videoUrl: 'https://example.com/watch?v=1',
  });
  assert.deepEqual(parse(fs.readFileSync(file, 'utf8'), file).view, {
    sync: false, fit: true, page: { left: 3, right: 4 }, layout: 'compare', done: true, night: false, resume: true,
    zoom: 1.25, summaryTab: 'flow', videoUrl: 'https://example.com/watch?v=1',
  });

  const bad = project(dir, 'bad.wcproj', { done: 'yes', night: 1, zoom: -2, summaryTab: 'x', resume: 'true',
    videoUrl: 'https://user:pw@example.com/' });
  assert.deepEqual(parse(fs.readFileSync(bad, 'utf8'), bad).view, { sync: true, fit: true, page: { left: 1, right: 1 } });
});

test('영상 주소: http(s)만, 계정 정보 없이, 길이 상한', () => {
  assert.equal(cleanVideoUrl('https://youtu.be/abc'), 'https://youtu.be/abc');
  assert.equal(cleanVideoUrl('http://example.com/a b'), 'http://example.com/a%20b');
  for (const value of ['', 'file:///etc/passwd', 'javascript:alert(1)', 'https://u:p@example.com/', 'https://u@example.com/',
    'not a url', `https://example.com/${'a'.repeat(3000)}`, 42, null]) {
    assert.equal(cleanVideoUrl(value), null, String(value).slice(0, 40));
  }
});

test('viewPatch: 아는 키의 올바른 값만 남긴다', () => {
  assert.deepEqual(viewPatch({ done: true, zoom: 0, page: { left: 5, right: 0.5 }, videoUrl: '', layout: 'nope',
    files: { left: '/etc/passwd' }, markers: [] }), { done: true, videoUrl: '', page: { left: 5 } });
  assert.deepEqual(viewPatch(null), {});
  assert.deepEqual(viewPatch([{ done: true }]), {});
});

test('patch: view 키만 바꾸고 나머지(파일 연결·마커·모르는 키)는 디스크 그대로', t => {
  const dir = tmpdir(t);
  const file = project(dir, 'p.wcproj', { page: { left: 3, right: 4 }, layout: 'compare' });
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw.custom = { keep: 1 };
  raw.view.future = 'x';
  fs.writeFileSync(file, JSON.stringify(raw));

  const view = readingState.patch(file, { done: true, page: { left: 9 }, videoUrl: 'https://example.com/v', zoom: 1.5,
    files: { left: '/etc/passwd' }, markers: { left: [] }, mode: 'diff' });
  assert.deepEqual(view, { sync: true, fit: true, page: { left: 9, right: 4 }, layout: 'compare', done: true, zoom: 1.5,
    videoUrl: 'https://example.com/v' });
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual({ ...after, view: null }, { ...raw, view: null });
  assert.equal(after.view.future, 'x');
  assert.deepEqual(readingState.read(file), view);
  assert.deepEqual(fs.readdirSync(dir), ['p.wcproj'], '임시 파일이 남지 않는다');

  // 빈 문자열은 주소를 지운다. 잘못된 주소는 무시하고 기존 값을 둔다.
  assert.equal(readingState.patch(file, { videoUrl: 'ftp://example.com/v' }).videoUrl, 'https://example.com/v');
  assert.equal('videoUrl' in readingState.patch(file, { videoUrl: '' }), false);
  assert.equal('videoUrl' in JSON.parse(fs.readFileSync(file, 'utf8')).view, false);
});

test('patch: 바뀐 것이 없으면 파일을 다시 쓰지 않는다', t => {
  const dir = tmpdir(t);
  const file = project(dir, 'p.wcproj', { done: true });
  const before = fs.readFileSync(file, 'utf8');
  const { ino } = fs.statSync(file);
  assert.equal(readingState.patch(file, { done: true, nonsense: 1 }).done, true);
  assert.equal(readingState.patch(file, {}).done, true);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.statSync(file).ino, ino);
});

test('patch: 없는 파일·심볼릭 링크·다른 형식은 만들지도 고치지도 않는다', t => {
  const dir = tmpdir(t);
  const missing = path.join(dir, 'gone.wcproj');
  assert.equal(readingState.patch(missing, { done: true }), null);
  assert.equal(readingState.read(missing), null);
  assert.equal(fs.existsSync(missing), false);

  const file = project(dir, 'p.wcproj', {});
  const before = fs.readFileSync(file, 'utf8');
  const link = path.join(dir, 'link.wcproj');
  fs.symlinkSync(file, link);
  assert.equal(readingState.patch(link, { done: true }), null);
  assert.equal(readingState.read(link), null);
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  const other = path.join(dir, 'other.wcproj');
  fs.writeFileSync(other, JSON.stringify({ format: 'something-else', version: 2, view: {} }));
  assert.equal(readingState.patch(other, { done: true }), null);
  const newer = path.join(dir, 'newer.wcproj');
  fs.writeFileSync(newer, JSON.stringify({ format: 'wcompare-project', version: 99, view: {} }));
  assert.equal(readingState.patch(newer, { done: true }), null);
  assert.equal(JSON.parse(fs.readFileSync(newer, 'utf8')).view.done, undefined);
});

test('keepMeta: 일반 저장은 디스크의 완료 표시·영상 주소를 잇는다', () => {
  assert.deepEqual(readingState.keepMeta({ page: { left: 2, right: 1 }, done: false, videoUrl: 'https://old.example/' },
    { done: true }), { page: { left: 2, right: 1 }, done: true });
  assert.deepEqual(readingState.keepMeta({ sync: false }, { videoUrl: 'https://example.com/v' }),
    { sync: false, videoUrl: 'https://example.com/v' });
  assert.deepEqual(readingState.keepMeta(undefined, undefined), {});
});

test('workspace.list: 완료한 프로젝트 줄에만 done이 붙는다', async t => {
  const root = tmpdir(t);
  project(root, 'done.wcproj', { done: true });
  project(root, 'open.wcproj', { done: false });
  project(root, 'plain.wcproj', {});
  fs.writeFileSync(path.join(root, 'broken.wcproj'), '{');
  const { entries } = await workspace.list(root, '');
  assert.deepEqual(entries.map(entry => [entry.name, entry.done]),
    [['broken.wcproj', undefined], ['done.wcproj', true], ['open.wcproj', undefined], ['plain.wcproj', undefined]]);
});
