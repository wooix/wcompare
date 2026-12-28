// 동기화·잠금 경합에서 남의 파일을 지우지 않는지 확인한다(workspaceTransfer 데이터 손실 회귀).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const workspace = require('../src/main/workspace');
const { transfer } = require('../src/main/workspaceTransfer');

function tempRoot(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-transfer-safety-')));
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
const leftovers = dir => fs.readdirSync(dir).filter(name => name.startsWith('.wctransfer-'));

const projectJson = (rel, extra = {}) => `${JSON.stringify({
  format: 'wcompare-project', version: 2, mode: 'pdf',
  files: { left: { rel }, right: null }, ...extra,
}, null, 2)}\n`;

// fsp의 메서드를 잠시 바꾸고 끝나면 반드시 되돌린다.
async function withMocks(mocks, run) {
  const saved = {};
  for (const key of Object.keys(mocks)) { saved[key] = fsp[key]; fsp[key] = mocks[key](saved[key].bind(fsp)); }
  try { return await run(); }
  finally { for (const key of Object.keys(saved)) fsp[key] = saved[key]; }
}

const fail = (code) => Object.assign(new Error(code), { code });

// 클라우드 볼륨: 하드 링크는 ENOTSUP, 잠긴 기존 파일 위로의 복사는 EEXIST가 아니라 EPERM.
const cloudMocks = {
  link: () => async () => { throw fail('ENOTSUP'); },
  copyFile: original => async (source, dest, mode) => {
    if (fs.existsSync(dest)) throw fail('EPERM');
    return original(source, dest, mode);
  },
};

test('A: link ENOTSUP + copyFile EPERM on an existing destination keeps that file (copy)', async t => {
  const { root } = tempRoot(t);
  write(root, 'a.pdf', '%PDF-new');
  write(root, 'dest/a.pdf', '%PDF-KEEP');

  const result = await withMocks(cloudMocks, () => transfer(root, ['a.pdf'], 'dest', true));

  assert.equal(read(root, 'dest/a.pdf'), '%PDF-KEEP');
  assert.equal(read(root, 'a.pdf'), '%PDF-new');
  assert.deepEqual(result.items, []);
  assert.equal(result.errors.length, 1);
  assert.deepEqual(leftovers(path.join(root, 'dest')), []);
});

test('A: same failure while moving a retargeted .wcproj keeps both files', async t => {
  const { root } = tempRoot(t);
  write(root, 'paper.pdf', '%PDF');
  const source = projectJson('paper.pdf');
  write(root, 'p.wcproj', source);
  write(root, 'dest/p.wcproj', 'KEEP');

  const result = await withMocks(cloudMocks, () => transfer(root, ['p.wcproj'], 'dest', false));

  assert.equal(read(root, 'dest/p.wcproj'), 'KEEP');
  assert.equal(read(root, 'p.wcproj'), source);
  assert.deepEqual(result.items, []);
  assert.equal(result.errors.length, 1);
  assert.deepEqual(leftovers(path.join(root, 'dest')), []);
});

test('A: plain move on a no-hard-link volume still works and never overwrites', async t => {
  const { root } = tempRoot(t);
  write(root, 'a.pdf', '%PDF-a');
  write(root, 'b.pdf', '%PDF-b');
  write(root, 'dest/b.pdf', '%PDF-KEEP');

  const result = await withMocks(cloudMocks, () => transfer(root, ['a.pdf', 'b.pdf'], 'dest', false));

  assert.deepEqual(result.items.map(item => item.to), ['dest/a.pdf']);
  assert.equal(read(root, 'dest/a.pdf'), '%PDF-a');
  assert.equal(fs.existsSync(path.join(root, 'a.pdf')), false);
  assert.equal(read(root, 'dest/b.pdf'), '%PDF-KEEP');
  assert.equal(read(root, 'b.pdf'), '%PDF-b');
  assert.equal(result.errors.length, 1);
});

test('B: a .wcproj replaced by sync during the move survives and the move reports an error', async t => {
  const { home, root } = tempRoot(t);
  write(root, 'paper.pdf', '%PDF');
  const source = write(root, 'p.wcproj', projectJson('paper.pdf'));
  fs.mkdirSync(path.join(root, 'dest'));
  const newer = projectJson('paper.pdf', { note: 'newer version from sync' });
  let replaced = 0;

  const result = await withMocks({
    writeFile: original => async (file, ...rest) => {
      const done = await original(file, ...rest);
      if (path.basename(String(file)).startsWith('.wctransfer-')) {
        // 동기화 도구처럼 새 inode를 원본 이름 위로 원자적으로 올린다.
        const side = path.join(home, `incoming-${replaced += 1}`);
        fs.writeFileSync(side, newer);
        fs.renameSync(side, source);
      }
      return done;
    },
  }, () => transfer(root, ['p.wcproj'], 'dest', false));

  assert.equal(replaced, 1);
  assert.equal(fs.readFileSync(source, 'utf8'), newer);
  assert.deepEqual(result.items, []);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /^p\.wcproj: /);
  // 낡은 내용으로 만든 사본과 임시 파일은 남기지 않는다.
  assert.deepEqual(fs.readdirSync(path.join(root, 'dest')), []);
});

test('moving a retargeted .wcproj still succeeds when nothing interferes', async t => {
  const { root } = tempRoot(t);
  write(root, 'paper.pdf', '%PDF');
  write(root, 'p.wcproj', projectJson('paper.pdf', { custom: { keep: [1, 2] } }));
  fs.mkdirSync(path.join(root, 'dest'));

  const result = await transfer(root, ['p.wcproj'], 'dest', false);

  assert.deepEqual(result.errors, []);
  assert.equal(fs.existsSync(path.join(root, 'p.wcproj')), false);
  const moved = JSON.parse(read(root, 'dest/p.wcproj'));
  assert.equal(moved.files.left.rel, path.join('..', 'paper.pdf'));
  assert.deepEqual(moved.custom, { keep: [1, 2] });
  assert.deepEqual(leftovers(path.join(root, 'dest')), []);
});

test('a .wcproj with invalid UTF-8 is moved byte for byte instead of being rewritten', async t => {
  const { root } = tempRoot(t);
  write(root, 'paper.pdf', '%PDF');
  // 잘못된 바이트 하나만 빼면 멀쩡한 JSON — 문자열로 읽어 되쓰면 그 바이트가 U+FFFD로 바뀐다.
  const bytes = Buffer.from(projectJson('paper.pdf', { note: 'A@B' }));
  bytes[bytes.indexOf('@')] = 0xff;
  fs.writeFileSync(path.join(root, 'p.wcproj'), bytes);
  fs.mkdirSync(path.join(root, 'dest'));

  const result = await transfer(root, ['p.wcproj'], 'dest', false);

  assert.deepEqual(result.errors, []);
  assert.ok(fs.readFileSync(path.join(root, 'dest/p.wcproj')).equals(bytes));
});
