// 끌어다 놓은 PDF 여러 개가 빠짐없이 프로젝트 폴더로 등록되는지 확인한다.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const workspace = require('../src/main/workspace');
const paperProjects = require('../src/main/paperProjects');
const { registerPdfs } = require('../src/main/workspaceRegister');

test('PDF 9개를 모두 대상 폴더에 등록하고, 중복은 재사용하며 잘못된 파일만 이유와 함께 실패한다', async (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-register-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = workspace.openRoot(path.join(home, 'papers'));
  fs.mkdirSync(path.join(root, 'dir'));
  fs.mkdirSync(path.join(home, 'in'));
  const sources = Array.from({ length: 9 }, (_, i) => {
    const file = path.join(home, 'in', `lecture ${i + 1}.pdf`);
    fs.writeFileSync(file, `%PDF-1.4 ${i}`);
    return file;
  });
  const bad = path.join(home, 'in', 'bad.pdf');
  fs.writeFileSync(bad, 'not a pdf');
  const open = (source, use) => use(paperProjects.ensure(root, source, home));

  const first = await registerPdfs(root, 'dir', [...sources, sources[0], bad], open);
  assert.equal(first.added.length, 9);
  assert.deepEqual(first.reused, [{ name: 'lecture 1.pdf', rel: first.added[0].rel }]);
  assert.deepEqual(first.failed, [{ name: 'bad.pdf', reason: 'PDF 형식이 아닙니다.' }]);
  // 첫 단어가 같으면 번호를 붙인다.
  assert.deepEqual(fs.readdirSync(path.join(root, 'dir')).sort(),
    ['lecture.wcproj', ...[2, 3, 4, 5, 6, 7, 8, 9].map(n => `lecture ${n}.wcproj`)].sort());
  assert.equal(fs.readFileSync(sources[8], 'utf8'), '%PDF-1.4 8');

  const again = await registerPdfs(root, 'dir', sources, open);
  assert.deepEqual([again.added.length, again.reused.length], [0, 9]);
  // 다른 대상 폴더에는 따로 만든다.
  assert.equal((await registerPdfs(root, '', sources.slice(0, 1), open)).added.length, 1);
});
