const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const archive = require('../src/main/projectArchive');
const projectFile = require('../src/main/projectFile');
const paperProjects = require('../src/main/paperProjects');
const { makePdf } = require('./helpers/makePdf');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-portable-'));
  const storage = path.join(root, 'storage');
  fs.mkdirSync(storage);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, storage, bundle: path.join(root, 'backup.wcbundle') };
}

test('portable comparison includes both saved files even after the inputs are deleted', async t => {
  const { root, storage, bundle } = workspace(t);
  const left = path.join(root, '여러 줄.md');
  const right = path.join(root, '변경본.md');
  fs.writeFileSync(left, 'Before\n');
  fs.writeFileSync(right, 'After\n');
  await archive.exportTo(bundle, { mode: 'diff', files: { left, right } }, storage, '비교');
  fs.unlinkSync(left);
  fs.unlinkSync(right);
  const { projectPath } = await archive.importFrom(bundle, storage);
  const project = projectFile.parse(fs.readFileSync(projectPath, 'utf8'), projectPath);
  assert.equal(project.mode, 'diff');
  assert.equal(fs.readFileSync(project.files.left.path, 'utf8'), 'Before\n');
  assert.equal(fs.readFileSync(project.files.right.path, 'utf8'), 'After\n');
});

test('portable paper conflict leaves existing files until confirmed and preserves the previous data as a backup', async t => {
  const { root, storage, bundle } = workspace(t);
  const source = path.join(root, 'paper.pdf');
  fs.writeFileSync(source, makePdf(2));
  const paper = paperProjects.ensure(storage, source);
  const note = path.join(paper.aiDir, 'reader-supplement.json');
  fs.writeFileSync(note, 'incoming');
  await archive.exportTo(bundle, { mode: 'pdf', files: { left: source } }, storage, '논문');
  fs.writeFileSync(note, 'existing');
  assert.equal(await archive.importFrom(bundle, storage, { confirmReplace: () => false }), null);
  assert.equal(fs.readFileSync(note, 'utf8'), 'existing');
  const { backup, projectPath } = await archive.importFrom(bundle, storage, { confirmReplace: () => true });
  assert.equal(fs.readFileSync(note, 'utf8'), 'incoming');
  assert.equal(fs.readFileSync(path.join(backup, paper.data.sourceHash, 'ai', 'reader-supplement.json'), 'utf8'), 'existing');
  assert.ok(fs.existsSync(projectPath));
});

test('rejects an archive containing a traversal entry before creating a project', async t => {
  const { storage, bundle } = workspace(t);
  execFileSync(process.env.WCOMPARE_PYTHON || '/usr/bin/python3',
    ['-c', "import sys, zipfile; z=zipfile.ZipFile(sys.argv[1], 'w'); z.writestr('../escaped', 'no'); z.close()", bundle]);
  await assert.rejects(archive.importFrom(bundle, storage), /파일 경로/);
  assert.deepEqual(fs.readdirSync(storage), ['stash']);
  assert.deepEqual(fs.readdirSync(path.join(storage, 'stash')), []);
});

test('bundles export into the workspace but not into the stash, and import backups stay under the stash', async t => {
  const { root, storage } = workspace(t);
  const source = path.join(root, 'paper.pdf');
  fs.writeFileSync(source, makePdf(1));
  const paper = paperProjects.ensure(storage, source);
  const stash = path.join(fs.realpathSync(storage), 'stash');
  assert.equal(paper.root, path.join(stash, paper.data.sourceHash));
  const snapshot = { mode: 'pdf', files: { left: source } };
  await assert.rejects(archive.exportTo(path.join(stash, 'in.wcbundle'), snapshot, storage, '논문'), /stash/);
  await assert.rejects(archive.exportTo(path.join(paper.root, 'in.wcbundle'), snapshot, storage, '논문'), /stash/);
  const bundle = path.join(storage, 'inside.wcbundle');
  await archive.exportTo(bundle, snapshot, storage, '논문');
  const { backup, projectPath } = await archive.importFrom(bundle, storage, { confirmReplace: () => true });
  assert.equal(path.dirname(backup), path.join(stash, '.backups'));
  assert.equal(path.relative(stash, projectPath).split(path.sep)[0], '.imported');
  assert.deepEqual(fs.readdirSync(storage).sort(), ['inside.wcbundle', 'stash']);
  assert.equal(fs.existsSync(path.join(storage, 'projects')), false);
});

test('import refuses a missing workspace and a linked stash or paper folder without writing through them', async t => {
  const { root, storage, bundle } = workspace(t);
  const source = path.join(root, 'paper.pdf');
  fs.writeFileSync(source, makePdf(1));
  const paper = paperProjects.ensure(storage, source);
  await archive.exportTo(bundle, { mode: 'pdf', files: { left: source } }, storage, '논문');

  const missing = path.join(root, 'offline', 'workspace');
  await assert.rejects(archive.importFrom(bundle, missing), /작업 폴더/);
  assert.equal(fs.existsSync(path.join(root, 'offline')), false);

  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const linkedStash = path.join(root, 'linked-stash');
  fs.mkdirSync(linkedStash);
  fs.symlinkSync(elsewhere, path.join(linkedStash, 'stash'));
  await assert.rejects(archive.importFrom(bundle, linkedStash), /링크/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);

  const linkedPaper = path.join(root, 'linked-paper');
  fs.mkdirSync(path.join(linkedPaper, 'stash'), { recursive: true });
  fs.symlinkSync(elsewhere, path.join(linkedPaper, 'stash', paper.data.sourceHash));
  await assert.rejects(archive.importFrom(bundle, linkedPaper, { confirmReplace: () => true }), /링크/);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.deepEqual(fs.readdirSync(path.join(linkedPaper, 'stash')), [paper.data.sourceHash]);
});
