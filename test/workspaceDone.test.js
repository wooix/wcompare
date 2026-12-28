const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const workspace = require('../src/main/workspace');

const HASH = 'a'.repeat(64);
const COUNT = 212; // QA 재현: 200개까지만 완료 표시가 붙던 폴더
const pad = n => String(n).padStart(3, '0');
const project = extra => JSON.stringify({ format: 'wcompare-project', mode: 'pdf', ...extra });

function setup(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-done-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = workspace.openRoot(path.join(home, 'papers'));
  for (let i = 1; i <= COUNT; i += 1) {
    fs.writeFileSync(path.join(root, `p${pad(i)}.wcproj`), project({ view: { done: true } }));
  }
  return { home, root };
}

test('list는 보이는 .wcproj 전부(200개 초과 포함)에 완료 표시를 붙인다', async (t) => {
  const { root } = setup(t);
  fs.writeFileSync(path.join(root, 'q-open.wcproj'), project({ view: { done: false } }));
  fs.writeFileSync(path.join(root, 'q-noview.wcproj'), project({}));
  fs.writeFileSync(path.join(root, 'q-truthy.wcproj'), project({ view: { done: 'yes' } }));
  fs.writeFileSync(path.join(root, 'q-other.wcproj'), JSON.stringify({ format: 'something-else', view: { done: true } }));
  fs.writeFileSync(path.join(root, 'q-broken.wcproj'), '{ not json');

  const listed = await workspace.list(root, '');
  const byName = new Map(listed.entries.map(entry => [entry.name, entry]));
  const done = listed.entries.filter(entry => entry.done === true).map(entry => entry.name);
  assert.equal(done.length, COUNT);
  for (let i = 1; i <= COUNT; i += 1) assert.equal(byName.get(`p${pad(i)}.wcproj`).done, true, `p${pad(i)}`);
  for (const name of ['q-open', 'q-noview', 'q-truthy', 'q-other', 'q-broken']) {
    assert.ok(byName.has(`${name}.wcproj`), name);
    assert.equal('done' in byName.get(`${name}.wcproj`), false, name);
  }
});

test('크기 상한을 넘는 프로젝트와 심볼릭 링크는 완료 표시 대상이 아니다', async (t) => {
  const { home, root } = setup(t);
  const big = project({ view: { done: true }, pad: 'x'.repeat(2 * 1024 * 1024) });
  fs.writeFileSync(path.join(root, 'z-big.wcproj'), big);
  const outside = path.join(home, 'outside.wcproj');
  fs.writeFileSync(outside, project({ view: { done: true } }));
  fs.symlinkSync(outside, path.join(root, 'z-link.wcproj'));

  const listed = await workspace.list(root, '');
  const byName = new Map(listed.entries.map(entry => [entry.name, entry]));
  assert.equal('done' in byName.get('z-big.wcproj'), false);
  assert.equal(byName.has('z-link.wcproj'), false);
  assert.equal(listed.entries.filter(entry => entry.done === true).length, COUNT);
});

test('.wcproj는 한 번씩만, 동시에 8개 이하로 읽는다', async (t) => {
  const { root } = setup(t);
  const original = fsp.readFile;
  let active = 0;
  let peak = 0;
  const seen = [];
  fsp.readFile = async (file, ...rest) => {
    if (!String(file).endsWith('.wcproj')) return original.call(fsp, file, ...rest);
    seen.push(path.basename(String(file)));
    active += 1;
    peak = Math.max(peak, active);
    try {
      await new Promise(resolve => setImmediate(resolve));
      return await original.call(fsp, file, ...rest);
    } finally { active -= 1; }
  };
  t.after(() => { fsp.readFile = original; });

  const listed = await workspace.list(root, '');
  assert.equal(listed.entries.filter(entry => entry.done === true).length, COUNT);
  assert.equal(seen.length, COUNT);
  assert.equal(new Set(seen).size, COUNT);
  assert.ok(peak > 1 && peak <= 8, `동시 읽기 ${peak}개`);
});

test('덮인 PDF 판정은 그대로다 — 앞의 200개 프로젝트만 본다', async (t) => {
  const { root } = setup(t);
  const store = name => {
    const file = path.join(root, 'stash', HASH, 'original', name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `%PDF-1.4 ${name}`);
    fs.writeFileSync(path.join(root, name), `%PDF-1.4 ${name}`);
    return { rel: path.join('stash', HASH, 'original', name) };
  };
  // 정렬상 1번째와 212번째 프로젝트가 각각 원본을 품는다(둘 다 완료 표시는 유지).
  fs.writeFileSync(path.join(root, 'p001.wcproj'), project({ view: { done: true }, files: { left: store('first.pdf') } }));
  fs.writeFileSync(path.join(root, `p${pad(COUNT)}.wcproj`), project({ view: { done: true }, files: { left: store('last.pdf') } }));
  fs.writeFileSync(path.join(root, 'plain.pdf'), '%PDF-1.4 plain');

  const listed = await workspace.list(root, '');
  const byName = new Map(listed.entries.map(entry => [entry.name, entry]));
  assert.equal(byName.get('first.pdf').covered, true);
  assert.equal('covered' in byName.get('last.pdf'), false);
  assert.equal('covered' in byName.get('plain.pdf'), false);
  assert.equal(byName.get('p001.wcproj').done, true);
  assert.equal(byName.get(`p${pad(COUNT)}.wcproj`).done, true);
  assert.equal(listed.entries.filter(entry => entry.done === true).length, COUNT);
});
