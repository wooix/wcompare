const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const workspace = require('../src/main/workspace');
const { makePdf } = require('./helpers/makePdf');

function tempHome(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-home-')));
  t.after(() => fs.rmSync(home, { recursive:true, force:true }));
  return home;
}

test('workspace picker accepts iCloud Drive subfolders and keeps project storage separate', t => {
  const home = tempHome(t);
  const drive = path.join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
  const cloud = path.join(drive, 'wcompare');
  fs.mkdirSync(cloud, {recursive:true});
  assert.equal(workspace.validateRoot(cloud, {home}), cloud);
  for (const dir of [home, path.join(home, 'Library'), drive]) {
    assert.throws(() => workspace.validateRoot(dir, {home}));
  }
  assert.throws(() => workspace.validateRoot(cloud, {home, storageDir:path.join(cloud, 'projects')}));
});

test('workspace tree imports valid PDFs without overwriting and rejects hidden paths and links', async t => {
  const home = tempHome(t);
  const root = workspace.openRoot(path.join(home, 'papers'));
  const source = path.join(home, 'document.pdf');
  const invalid = path.join(home, 'broken.pdf');
  fs.writeFileSync(source, makePdf(2));
  fs.writeFileSync(invalid, 'not a PDF');
  fs.symlinkSync(source, path.join(root, 'outside.pdf'));
  fs.mkdirSync(path.join(root, '.wcompare-notes'));
  const {rel} = workspace.mkdir(root, '', '읽기');
  const result = await workspace.importPdfs(root, rel, [source,invalid]);
  assert.equal(result.skipped.length, 1);
  await workspace.importPdfs(root, rel, [source]);
  assert.deepEqual((await workspace.list(root, '')).entries.map(e=>e.name.normalize()), ['읽기']);
  assert.deepEqual((await workspace.list(root, rel)).entries.map(e=>e.name).sort(), ['document 2.pdf','document.pdf']);
  assert.equal((await workspace.resolveOpen(root, rel + '/document.pdf')).kind, 'pdf');
  for (const bad of ['../document.pdf', 'outside.pdf', '.wcompare-notes']) {
    assert.throws(()=>workspace.locate(root, bad));
  }
});
