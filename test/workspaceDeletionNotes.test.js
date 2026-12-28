// 마지막 프로젝트를 지울 때 동기화 메모(.wcompare-notes/<해시>)가 보관 자료와 함께 가는지,
// 그리고 확실하지 않을 때는 남는지 확인한다.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const workspace = require('../src/main/workspace');
const { FOLDER } = require('../src/main/workspaceNotes');
const deletion = require('../src/main/workspaceDeletion');

const HASH = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

function tempRoot(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-deletion-notes-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, root: workspace.openRoot(path.join(home, 'papers')) };
}

const write = (root, rel, text = 'x') => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const exists = (root, rel) => fs.existsSync(path.join(root, rel));

const projectJson = rel => `${JSON.stringify({
  format: 'wcompare-project', version: 2, mode: 'pdf', files: { left: { rel }, right: null },
}, null, 2)}\n`;

function addPaper(root, hash, name = 'a.pdf') {
  write(root, `stash/${hash}/project.json`, JSON.stringify({ format: 'wcompare-paper-project', sourceHash: hash, name }));
  write(root, `stash/${hash}/original/${name}`, '%PDF-1.4');
  write(root, `${FOLDER}/${hash}/general.json`, JSON.stringify({ format: 'wcompare-workspace-note', version: 1, text: 'memo' }));
  write(root, `${FOLDER}/${hash}/page-3.json`, JSON.stringify({ format: 'wcompare-workspace-note', version: 1, text: 'p3' }));
}

// 마지막 프로젝트 a.wcproj 하나가 HASH 논문을 쓰는 작업 폴더.
function fixture(t) {
  const { home, root } = tempRoot(t);
  addPaper(root, HASH);
  write(root, 'a.wcproj', projectJson(`stash/${HASH}/original/a.pdf`));
  const targets = [{ rel: 'a.wcproj', before: workspace.actionTarget(root, 'a.wcproj') }];
  const moved = [];
  const bin = path.join(home, 'trash');
  fs.mkdirSync(bin);
  const trash = async (abs) => {
    moved.push(path.relative(root, abs).split(path.sep).join('/'));
    fs.renameSync(abs, path.join(bin, `${moved.length}-${path.basename(abs)}`));
  };
  return { home, root, targets, moved, trash, notesRel: `${FOLDER}/${HASH}`, stashRel: `stash/${HASH}` };
}

test('마지막 프로젝트를 지우면 보관 자료 뒤에 동기화 메모 폴더도 휴지통으로 간다', async (t) => {
  const { root, targets, moved, trash, notesRel, stashRel } = fixture(t);
  addPaper(root, OTHER, 'b.pdf'); // 무관한 논문의 자료와 메모
  write(root, `${FOLDER}/keep.txt`, 'unrelated');

  const plan = await deletion.plan(root, targets);
  assert.deepEqual(plan.remove, [path.join(root, stashRel)]); // remove/shared는 여전히 보관 경로뿐이다
  assert.deepEqual(plan.shared, []);
  assert.deepEqual(plan.notes, [path.join(root, notesRel)]);
  assert.deepEqual(plan.warnings, []);

  assert.equal(await deletion.execute(root, targets, plan, { trash }), true);
  assert.deepEqual(moved, ['a.wcproj', stashRel, notesRel]);
  assert.equal(exists(root, notesRel), false);
  assert.equal(exists(root, `${FOLDER}/${OTHER}/general.json`), true);
  assert.equal(exists(root, `stash/${OTHER}/project.json`), true);
  assert.equal(exists(root, `${FOLDER}/keep.txt`), true);
});

test('메모 폴더가 없으면 계획과 서명은 예전 그대로다', async (t) => {
  const { root, targets, moved, trash, notesRel, stashRel } = fixture(t);
  fs.rmSync(path.join(root, notesRel), { recursive: true });
  const plan = await deletion.plan(root, targets);
  assert.deepEqual(plan.notes, []);
  assert.deepEqual(plan.warnings, []);
  assert.equal(await deletion.execute(root, targets, plan, { trash }), true);
  assert.deepEqual(moved, ['a.wcproj', stashRel]);
});

test('같은 논문을 쓰는 프로젝트가 남아 있으면 메모도 남긴다', async (t) => {
  const { root, targets, moved, trash, notesRel, stashRel } = fixture(t);
  write(root, 'sub/b.wcproj', projectJson(`../stash/${HASH}/original/a.pdf`));

  const plan = await deletion.plan(root, targets);
  assert.deepEqual(plan.remove, []);
  assert.deepEqual(plan.shared, [path.join(root, stashRel)]);
  assert.deepEqual(plan.notes, []);

  assert.equal(await deletion.execute(root, targets, plan, { trash }), true);
  assert.deepEqual(moved, ['a.wcproj']);
  assert.equal(exists(root, `${notesRel}/general.json`), true);
  assert.equal(exists(root, `${stashRel}/project.json`), true);
});

test('해시가 글자에 없어도 폴더 링크를 거쳐 보관 자료에 닿는 남은 프로젝트는 참조로 센다', async (t) => {
  const { root, targets, moved, trash, notesRel, stashRel } = fixture(t);
  fs.mkdirSync(path.join(root, 'sub'));
  fs.symlinkSync(path.join(root, stashRel), path.join(root, 'sub', 'paper'));
  write(root, 'sub/b.wcproj', projectJson('paper/original/a.pdf'));

  const plan = await deletion.plan(root, targets);
  assert.deepEqual(plan.remove, []);
  assert.deepEqual(plan.shared, [path.join(root, stashRel)]);
  assert.deepEqual(plan.notes, []);

  assert.equal(await deletion.execute(root, targets, plan, { trash }), true);
  assert.deepEqual(moved, ['a.wcproj']);
  assert.equal(exists(root, `${stashRel}/original/a.pdf`), true);
  assert.equal(exists(root, `${notesRel}/general.json`), true);
});

test('메모 폴더가 심볼릭 링크이면 건드리지 않는다', async (t) => {
  const { home, root, targets, moved, trash, notesRel, stashRel } = fixture(t);
  const outside = path.join(home, 'outside');
  fs.renameSync(path.join(root, notesRel), outside);
  fs.symlinkSync(outside, path.join(root, notesRel));

  const plan = await deletion.plan(root, targets);
  assert.deepEqual(plan.remove, [path.join(root, stashRel)]);
  assert.deepEqual(plan.notes, []);
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0], /동기화 메모/);

  assert.equal(await deletion.execute(root, targets, plan, { trash }), true);
  assert.deepEqual(moved, ['a.wcproj', stashRel]);
  assert.equal(fs.lstatSync(path.join(root, notesRel)).isSymbolicLink(), true);
  assert.equal(fs.existsSync(path.join(outside, 'general.json')), true);
});

test('.wcompare-notes 자체가 링크이면 건드리지 않는다', async (t) => {
  const { home, root, targets, moved, trash, stashRel } = fixture(t);
  const outside = path.join(home, 'outside-notes');
  fs.renameSync(path.join(root, FOLDER), outside);
  fs.symlinkSync(outside, path.join(root, FOLDER));

  const plan = await deletion.plan(root, targets);
  assert.deepEqual(plan.notes, []);
  assert.equal(await deletion.execute(root, targets, plan, { trash }), true);
  assert.deepEqual(moved, ['a.wcproj', stashRel]);
  assert.equal(fs.existsSync(path.join(outside, HASH, 'general.json')), true);
});

test('메모가 아닌 항목이 섞여 있으면 메모 폴더를 남긴다', async (t) => {
  const { root, targets, moved, trash, notesRel, stashRel } = fixture(t);
  write(root, `${notesRel}/extra/thesis.pdf`, 'mine');

  const plan = await deletion.plan(root, targets);
  assert.deepEqual(plan.notes, []);
  assert.match(plan.warnings.join('\n'), /동기화 메모/);
  assert.equal(await deletion.execute(root, targets, plan, { trash }), true);
  assert.deepEqual(moved, ['a.wcproj', stashRel]);
  assert.equal(exists(root, `${notesRel}/extra/thesis.pdf`), true);
});

test('확인하는 사이 메모 폴더가 다른 폴더로 바뀌면 아무것도 옮기지 않는다', async (t) => {
  const { home, root, targets, moved, trash, notesRel, stashRel } = fixture(t);
  const plan = await deletion.plan(root, targets);
  assert.equal(plan.notes.length, 1);

  fs.renameSync(path.join(root, notesRel), path.join(home, 'old-notes'));
  write(root, `${notesRel}/general.json`, '{"text":"new"}');

  await assert.rejects(deletion.execute(root, targets, plan, { trash }), /바뀌었습니다/);
  assert.deepEqual(moved, []);
  assert.equal(exists(root, 'a.wcproj'), true);
  assert.equal(exists(root, `${stashRel}/project.json`), true);
  assert.equal(exists(root, `${notesRel}/general.json`), true);
});

test('보관 자료를 옮기는 도중 메모 폴더가 바뀌면 메모는 남기고 알린다', async (t) => {
  const { home, root, targets, moved, trash, notesRel, stashRel } = fixture(t);
  const plan = await deletion.plan(root, targets);
  const swapping = async (abs) => {
    await trash(abs);
    if (abs !== path.join(root, stashRel)) return;
    fs.renameSync(path.join(root, notesRel), path.join(home, 'old-notes'));
    write(root, `${notesRel}/general.json`, '{"text":"new"}');
  };

  await assert.rejects(deletion.execute(root, targets, plan, { trash: swapping }), /동기화 메모 .*유지했습니다/);
  assert.deepEqual(moved, ['a.wcproj', stashRel]);
  assert.equal(exists(root, `${notesRel}/general.json`), true);
});

test('보관 자료를 휴지통으로 옮기지 못하면 메모도 남긴다', async (t) => {
  const { root, targets, moved, trash, notesRel, stashRel } = fixture(t);
  const plan = await deletion.plan(root, targets);
  const failing = async (abs) => {
    if (abs === path.join(root, stashRel)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    await trash(abs);
  };

  await assert.rejects(deletion.execute(root, targets, plan, { trash: failing }), /보관 자료 .*옮기지 못했습니다/);
  assert.deepEqual(moved, ['a.wcproj']);
  assert.equal(exists(root, `${stashRel}/project.json`), true);
  assert.equal(exists(root, `${notesRel}/general.json`), true);
});

test('메모 폴더만 옮기지 못하면 부분 실패로 알린다', async (t) => {
  const { root, targets, moved, trash, notesRel, stashRel } = fixture(t);
  const plan = await deletion.plan(root, targets);
  const failing = async (abs) => {
    if (abs === path.join(root, notesRel)) return; // 옮긴 척만 한다
    await trash(abs);
  };

  await assert.rejects(deletion.execute(root, targets, plan, { trash: failing }), /동기화 메모 .*옮기지 못했습니다/);
  assert.deepEqual(moved, ['a.wcproj', stashRel]);
  assert.equal(exists(root, stashRel), false);
  assert.equal(exists(root, `${notesRel}/general.json`), true);
});

test('읽을 수 없는 남은 프로젝트가 있으면 보관 자료와 메모를 모두 남긴다', async (t) => {
  const { root, targets, moved, trash, notesRel, stashRel } = fixture(t);
  write(root, 'sub/.c.wcproj.icloud', ''); // 내려받지 않은 프로젝트 — 내용을 알 수 없다

  const plan = await deletion.plan(root, targets);
  assert.deepEqual(plan.remove, []);
  assert.deepEqual(plan.notes, []);
  assert.equal(plan.warnings.length, 1);

  assert.equal(await deletion.execute(root, targets, plan, { trash }), true);
  assert.deepEqual(moved, ['a.wcproj']);
  assert.equal(exists(root, `${stashRel}/project.json`), true);
  assert.equal(exists(root, `${notesRel}/general.json`), true);
});
