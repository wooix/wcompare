const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createTabSessions } = require('../src/main/tabSessions.js');

const ROOT = path.resolve('/ws');
const OTHER = path.resolve('/other');
const proj = (...parts) => path.join(ROOT, ...parts);

// 같은 파일을 다시 열면 "앱을 다시 실행한 것"이다. state.root·state.quitting을 바꿔 상황을 만든다.
function setup() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-tabs-')), 'project-tabs.json');
  const state = { root: ROOT, quitting: false };
  const launch = () => createTabSessions({ file, workspace: () => state.root, quitting: () => state.quitting });
  return { file, state, launch };
}

test('탭의 순서와 활성 탭이 다음 실행에 그대로 돌아온다', () => {
  const { file, launch } = setup();
  const paths = [proj('b.wcproj'), proj('sub', 'a.wcproj'), proj('c.wcproj')];
  launch().save(1, { paths, active: paths[1] });
  assert.deepEqual(launch().take(), [{ paths, active: paths[1] }]);
  assert.ok(!fs.existsSync(`${file}.tmp`), '임시 파일을 남기지 않는다');
});

test('중복 경로는 한 번만, 탭에 없는 활성 값은 null로 정리한다', () => {
  const { launch } = setup();
  const tabs = launch();
  tabs.save(1, { paths: [proj('a.wcproj'), proj('a.wcproj'), '', 7, null], active: proj('zzz.wcproj') });
  assert.deepEqual(tabs.get(1), { paths: [proj('a.wcproj')], active: null });
  tabs.save(1, null);
  assert.deepEqual(tabs.get(1), { paths: [], active: null });
});

test('탭 수에 상한이 없다 — 300개가 넘어도 순서와 마지막 활성 탭까지 그대로 돌아온다', () => {
  const { state, launch } = setup();
  const paths = Array.from({ length: 320 }, (_, i) => proj(`${i}.wcproj`));
  const session = { paths, active: paths.at(-1) };
  const tabs = launch();
  tabs.save(1, session);
  assert.deepEqual(tabs.get(1), session);
  state.quitting = true;
  tabs.close(1);
  state.quitting = false;
  const next = launch();
  const [restored] = next.take();
  assert.deepEqual(restored, session);
  next.assign(1, restored);
  next.close(1); // 렌더러가 다시 저장하기 전에 닫혀도 줄어들지 않는다
  assert.deepEqual(launch().take(), [session]);
});

test('`..`으로 작업 폴더를 빠져나가는 경로는 남지 않는다', () => {
  const { file, launch } = setup();
  const inside = proj('a.wcproj');
  const dotted = proj('..hidden.wcproj'); // `..`으로 시작할 뿐인 이름은 작업 폴더 안이다
  const around = `${ROOT}${path.sep}dir${path.sep}..${path.sep}b.wcproj`; // 돌아서 다시 작업 폴더 안
  const escapes = [
    `${ROOT}${path.sep}..${path.sep}evil.wcproj`,
    `${ROOT}${path.sep}dir${path.sep}..${path.sep}..${path.sep}evil.wcproj`,
    `${ROOT}${path.sep}..${path.sep}${path.basename(ROOT)}-evil${path.sep}y.wcproj`,
    `${ROOT}${path.sep}..${path.sep}..${path.sep}..${path.sep}etc${path.sep}x.wcproj`,
    `${ROOT}.wcproj`,
  ];
  launch().save(1, { paths: [...escapes, inside, dotted, around], active: escapes[1] });
  assert.deepEqual(launch().take(), [{ paths: [inside, dotted, around], active: null }]);
  // 손으로 고친 세션 파일도 같은 조건으로 거른다.
  fs.writeFileSync(file, JSON.stringify({ version: 1, workspaces: { [ROOT]: [{ paths: [...escapes, inside], active: escapes[0] }] } }));
  assert.deepEqual(launch().take(), [{ paths: [inside], active: null }]);
});

test('작업 폴더 경로가 NFC로 오든 NFD로 오든 같은 세션을 되살린다', () => {
  const { file, state, launch } = setup();
  const nfcRoot = path.resolve('/ws-한글-é');
  const nfdRoot = nfcRoot.normalize('NFD');
  assert.notEqual(nfcRoot, nfdRoot);
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8')).workspaces;

  state.root = nfdRoot;
  const first = { paths: [path.join(nfdRoot, 'a.wcproj'), path.join(nfcRoot, 'b.wcproj')], active: path.join(nfdRoot, 'a.wcproj') };
  launch().save(1, first);
  assert.deepEqual(Object.keys(read()), [nfcRoot], '키는 NFC 하나로 저장한다');
  state.root = nfcRoot;
  assert.deepEqual(launch().take(), [first], 'NFD로 저장한 세션을 NFC 실행이 되살린다');
  state.root = nfdRoot;
  assert.deepEqual(launch().take(), [first], '경로 문자열은 바꾸지 않는다');

  // 예전 실행이 NFD 키로 남긴 파일도 읽고, 다시 저장할 때 키를 하나로 합친다.
  fs.writeFileSync(file, JSON.stringify({ version: 1, workspaces: { [nfdRoot]: [first], [OTHER]: [{ paths: [path.join(OTHER, 'o.wcproj')], active: null }] } }));
  state.root = nfcRoot;
  assert.deepEqual(launch().take(), [first]);
  const second = { paths: [path.join(nfcRoot, 'c.wcproj')], active: path.join(nfcRoot, 'c.wcproj') };
  launch().save(1, second);
  assert.deepEqual(Object.keys(read()).sort(), [OTHER, nfcRoot].sort(), 'NFD 키는 남기지 않고 다른 작업 폴더는 그대로 둔다');
  state.root = nfdRoot;
  assert.deepEqual(launch().take(), [second]);
  launch().save(1, { paths: [], active: null });
  assert.deepEqual(Object.keys(read()), [OTHER], '탭이 없으면 양쪽 키 모두 지운다');

  // 한 실행 안에서 표기만 바뀌어도 닫힌 창의 세션을 잃지 않는다.
  const tabs = launch();
  tabs.save(1, second);
  tabs.close(1);
  state.root = nfcRoot;
  assert.deepEqual(tabs.take(), [second]);
});

test('작업 폴더 밖의 경로와 .wcproj가 아닌 경로는 디스크에 남지 않는다', () => {
  const { file, launch } = setup();
  const inside = proj('a.wcproj');
  launch().save(1, { paths: [path.join(OTHER, 'x.wcproj'), inside, proj('paper.pdf'), `${ROOT}-evil/y.wcproj`], active: inside });
  assert.deepEqual(launch().take(), [{ paths: [inside], active: inside }]);
  // 손으로 고친 세션 파일도 읽을 때 같은 조건으로 거른다.
  fs.writeFileSync(file, JSON.stringify({ version: 1, workspaces: { [ROOT]: [
    { paths: ['/etc/passwd', path.join(OTHER, 'x.wcproj'), inside, 'rel.wcproj'], active: '/etc/passwd' }, 'junk', { paths: 'nope' },
  ] } }));
  assert.deepEqual(launch().take(), [{ paths: [inside], active: null }]);
});

test('세션은 작업 폴더별로 따로 보관된다', () => {
  const { state, launch } = setup();
  launch().save(1, { paths: [proj('a.wcproj')], active: proj('a.wcproj') });
  state.root = OTHER;
  const there = path.join(OTHER, 'b.wcproj');
  assert.deepEqual(launch().take(), [], '다른 작업 폴더의 탭은 되살리지 않는다');
  launch().save(1, { paths: [there], active: there });
  assert.deepEqual(launch().take(), [{ paths: [there], active: there }]);
  state.root = ROOT;
  assert.deepEqual(launch().take(), [{ paths: [proj('a.wcproj')], active: proj('a.wcproj') }], '원래 작업 폴더의 탭은 그대로다');
});

test('종료할 때는 모든 창의 탭이 남는다', () => {
  const { state, launch } = setup();
  const tabs = launch();
  const first = { paths: [proj('a.wcproj')], active: proj('a.wcproj') };
  const second = { paths: [proj('b.wcproj'), proj('c.wcproj')], active: proj('c.wcproj') };
  tabs.save(1, first);
  tabs.save(2, second);
  state.quitting = true;
  tabs.close(1);
  tabs.save(2, second); // 닫히는 창의 마지막 flush가 먼저 닫힌 창의 세션을 지우지 않는다
  tabs.close(2);
  state.quitting = false;
  assert.deepEqual(launch().take(), [first, second]);
});

test('창만 닫으면 그 창의 탭은 잊고, 마지막 창의 탭은 다음 실행에 돌아온다', () => {
  const { launch } = setup();
  const tabs = launch();
  const first = { paths: [proj('a.wcproj')], active: proj('a.wcproj') };
  const second = { paths: [proj('b.wcproj')], active: proj('b.wcproj') };
  tabs.save(1, first);
  tabs.save(2, second);
  tabs.close(1);
  assert.deepEqual(launch().take(), [second]);
  tabs.close(2);
  tabs.close(3); // 세션이 없던 창(새 창·발표 창)은 아무것도 바꾸지 않는다
  assert.deepEqual(launch().take(), [second]);
});

test('탭을 모두 닫고 창을 닫으면 되살릴 것이 없다', () => {
  const { launch } = setup();
  const tabs = launch();
  tabs.save(1, { paths: [proj('a.wcproj')], active: proj('a.wcproj') });
  tabs.save(1, { paths: [], active: null });
  tabs.close(1);
  assert.deepEqual(launch().take(), []);
});

test('되살린 세션은 렌더러가 다시 저장하지 않아도 사라지지 않는다', () => {
  const { launch } = setup();
  const session = { paths: [proj('a.wcproj'), proj('b.wcproj')], active: proj('b.wcproj') };
  launch().save(1, session);
  const tabs = launch();
  const [restored] = tabs.take();
  assert.deepEqual(tabs.take(), [], '한 번만 꺼낸다');
  tabs.assign(7, restored);
  assert.deepEqual(tabs.get(7), session);
  tabs.close(7); // 드라이브가 빠져 아무 탭도 열지 못한 채 닫혔다
  assert.deepEqual(launch().take(), [session]);
});

test('명시적으로 연 창이 탭을 저장하면 지난 세션을 대신한다', () => {
  const { launch } = setup();
  launch().save(1, { paths: [proj('old.wcproj')], active: proj('old.wcproj') });
  const idle = launch(); // 파일 인자로 실행: 되살리지 않고, 탭도 만들지 않은 채 끝났다
  idle.close(1);
  assert.equal(launch().take().length, 1, '건드리지 않은 지난 세션은 남아 있다');
  const next = { paths: [proj('new.wcproj')], active: proj('new.wcproj') };
  launch().save(1, next);
  assert.deepEqual(launch().take(), [next]);
});

test('이름 변경·이동·삭제를 열린 창과 닫힌 창의 세션이 모두 따라간다', () => {
  const { launch } = setup();
  const tabs = launch();
  const mapper = (from, to) => (item) => {
    if (item !== from && !item.startsWith(from + path.sep)) return item;
    return to ? to + item.slice(from.length) : null;
  };
  tabs.save(1, { paths: [proj('dir', 'a.wcproj'), proj('b.wcproj'), proj('c.wcproj')], active: proj('dir', 'a.wcproj') });
  assert.equal(tabs.remap(mapper(proj('nothing'), proj('else'))), false);
  assert.equal(tabs.remap(mapper(proj('dir'), proj('moved'))), true); // 폴더째 옮기기
  assert.deepEqual(tabs.get(1), { paths: [proj('moved', 'a.wcproj'), proj('b.wcproj'), proj('c.wcproj')], active: proj('moved', 'a.wcproj') });
  assert.equal(tabs.remap(mapper(proj('moved'), null)), true); // 활성 탭이 지워졌다
  assert.deepEqual(tabs.get(1), { paths: [proj('b.wcproj'), proj('c.wcproj')], active: null });
  tabs.close(1);
  assert.equal(tabs.remap(mapper(proj('b.wcproj'), proj('renamed.wcproj'))), true);
  assert.deepEqual(launch().take(), [{ paths: [proj('renamed.wcproj'), proj('c.wcproj')], active: null }]);
  tabs.remap(mapper(ROOT, null));
  assert.deepEqual(launch().take(), []);
});

test('깨진 세션 파일·알 수 없는 작업 폴더·쓰기 실패에도 예외를 던지지 않는다', () => {
  const { file, state, launch } = setup();
  fs.writeFileSync(file, '{ not json');
  assert.deepEqual(launch().take(), []);
  launch().save(1, { paths: [proj('a.wcproj')], active: null });
  assert.equal(launch().take().length, 1, '깨진 파일은 새 세션으로 덮어쓴다');
  state.root = null;
  const unknown = launch();
  assert.deepEqual(unknown.take(), []);
  unknown.save(1, { paths: [proj('a.wcproj')], active: null });
  unknown.close(1);
  state.root = ROOT;
  assert.equal(launch().take().length, 1, '작업 폴더를 모를 때는 디스크를 건드리지 않는다');
  const blocked = createTabSessions({ file: path.join(file, 'under-a-file.json'), workspace: () => ROOT });
  const warn = console.warn;
  console.warn = () => {};
  try { assert.doesNotThrow(() => blocked.save(1, { paths: [proj('a.wcproj')], active: null })); }
  finally { console.warn = warn; }
});
