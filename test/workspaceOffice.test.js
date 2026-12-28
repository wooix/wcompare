// 작업 폴더의 PowerPoint(.pptx·.ppt) 지원: 목록·열기·가져오기·이름 변경·덮인 원본 판정·프로젝트 정보.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const workspace = require('../src/main/workspace');
const projects = require('../src/main/workspaceProjects');

const HASH = 'b'.repeat(64);
const OLE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

// 내용이 빈 항목들로 된 최소 ZIP(무압축). 이름 목록만 다르게 해 .pptx와 다른 문서를 흉내 낸다.
function zip(names, padding = 0) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const name of names) {
    const bytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(bytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(bytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, bytes);
    centrals.push(central, bytes);
    offset += 30 + bytes.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(padding, 20);
  return Buffer.concat([...locals, directory, end, Buffer.alloc(padding, 0x20)]);
}

const PPTX = zip(['[Content_Types].xml', 'ppt/presentation.xml', 'ppt/slides/slide1.xml']);
const DOCX = zip(['[Content_Types].xml', 'word/document.xml']);
const PPT = Buffer.concat([OLE, Buffer.alloc(504)]);

function setup(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-office-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = workspace.openRoot(path.join(home, 'papers'));
  const write = (base, rel, data) => {
    const file = path.join(base, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
    return file;
  };
  return { home, root, write };
}

test('목록은 PowerPoint를 PDF와 같은 종류로 싣고 type으로 구분한다', async (t) => {
  const { root, write } = setup(t);
  write(root, 'a.pdf', '%PDF-1.4');
  write(root, 'deck.pptx', PPTX);
  write(root, 'old.PPT', PPT);
  write(root, 'notes.docx', DOCX);
  write(root, 'macro.pptm', PPTX);
  fs.mkdirSync(path.join(root, 'folder.pptx'));

  const { entries } = await workspace.list(root, '');
  const byName = Object.fromEntries(entries.map(({ mtimeMs, ...entry }) => [entry.name, entry]));
  assert.deepEqual(Object.keys(byName).sort(), ['a.pdf', 'deck.pptx', 'folder.pptx', 'old.PPT']);
  assert.deepEqual(byName['a.pdf'], { name: 'a.pdf', kind: 'pdf' });
  assert.deepEqual(byName['deck.pptx'], { name: 'deck.pptx', kind: 'pdf', type: 'powerpoint' });
  assert.deepEqual(byName['old.PPT'], { name: 'old.PPT', kind: 'pdf', type: 'powerpoint' });
  assert.deepEqual(byName['folder.pptx'], { name: 'folder.pptx', kind: 'dir' });

  assert.equal(workspace.kindOf('Deck.PPTX', false), 'pdf');
  assert.equal(workspace.kindOf('deck.pptx', true), 'dir');
  assert.equal(workspace.actionTarget(root, 'deck.pptx').kind, 'pdf');
  assert.throws(() => workspace.actionTarget(root, 'notes.docx'));
  assert.throws(() => workspace.newFolderName('slides.pptx'), /\.pptx/);
});

test('열기는 확장자와 실제 형식이 맞는 PowerPoint만 받아들인다', async (t) => {
  const { root, write } = setup(t);
  const deck = write(root, 'sub/deck.pptx', PPTX);
  write(root, 'old.ppt', PPT);
  write(root, 'commented.pptx', zip(['ppt/presentation.xml'], 300));
  write(root, 'pdf-inside.pptx', '%PDF-1.4 not a deck');
  write(root, 'word.pptx', DOCX);
  write(root, 'syncing.pptx', PPTX.subarray(0, PPTX.length - 30)); // 목차 끝이 아직 오지 않은 파일
  write(root, 'empty.pptx', '');
  write(root, 'zip.ppt', PPTX);
  write(root, 'ole.pptx', PPT);
  write(root, 'deck.pdf', PPTX);

  assert.deepEqual(await workspace.resolveOpen(root, 'sub/deck.pptx'),
    { path: deck, kind: 'pdf', name: 'deck.pptx', rel: 'sub/deck.pptx', type: 'powerpoint' });
  assert.equal((await workspace.resolveOpen(root, 'old.ppt')).type, 'powerpoint');
  assert.equal((await workspace.resolveOpen(root, 'commented.pptx')).kind, 'pdf');
  for (const rel of ['pdf-inside.pptx', 'word.pptx', 'syncing.pptx', 'empty.pptx', 'zip.ppt', 'ole.pptx']) {
    await assert.rejects(workspace.resolveOpen(root, rel), /PowerPoint/, rel);
  }
  await assert.rejects(workspace.resolveOpen(root, 'deck.pdf'), /PDF/);

  write(root, 'plain.pdf', '%PDF-1.4');
  const pdf = await workspace.resolveOpen(root, 'plain.pdf');
  assert.equal(pdf.kind, 'pdf');
  assert.equal('type' in pdf, false);
});

test('가져오기는 PowerPoint의 확장자를 그대로 두고 .pdf를 덧붙이지 않는다', async (t) => {
  const { home, root, write } = setup(t);
  const sources = [
    write(home, 'in/Talk.PPTX', PPTX),
    write(home, 'in/legacy.ppt', PPT),
    write(home, 'in/paper.pdf', '%PDF-1.4'),
    write(home, 'in/fake.pptx', 'plain text'),
    write(home, 'in/word.docx', DOCX),
    write(home, 'again/Talk.pptx', PPTX),
  ];
  const result = await workspace.importPdfs(root, '', sources);
  assert.deepEqual(result.copied.map(item => item.name), ['Talk.pptx', 'legacy.ppt', 'paper.pdf', 'Talk 2.pptx']);
  assert.deepEqual(result.skipped.map(item => item.name), ['fake.pptx', 'word.docx']);
  assert.match(result.skipped[0].reason, /PowerPoint 형식/);
  assert.ok(fs.readFileSync(path.join(root, 'Talk.pptx')).equals(PPTX));
  assert.deepEqual(fs.readdirSync(root).filter(name => /\.pdf$/i.test(name)), ['paper.pdf']);

  assert.equal(workspace.importName('deck.pptx'), 'deck.pptx');
  assert.equal(workspace.importName('Deck.PPT'), 'Deck.ppt');
  assert.equal(workspace.importName('a:b.pptx'), 'a_b.pptx');
  assert.equal(workspace.importName('paper.PDF'), 'paper.pdf');
  assert.equal(workspace.importName('notes'), 'notes.pdf');
});

test('이름 변경은 PowerPoint 확장자를 유지한다', (t) => {
  const { root, write } = setup(t);
  write(root, 'deck.pptx', PPTX);
  assert.deepEqual(workspace.renameItem(root, 'deck.pptx', '발표 자료'),
    { rel: '발표 자료.pptx', abs: path.join(root, '발표 자료.pptx'), kind: 'pdf' });
  assert.equal(workspace.renameItem(root, '발표 자료.pptx', 'final.pptx').rel, 'final.pptx');
  assert.equal(workspace.renameItem(root, 'final.pptx', 'final.pdf').rel, 'final.pdf.pptx');
  assert.ok(fs.readFileSync(path.join(root, 'final.pdf.pptx')).equals(PPTX));
});

// PowerPoint 논문의 보관 폴더: original/<원본>.pptx + 미리보기 original/<이름>.pdf (프로젝트는 PDF를 가리킨다).
function storePaper(root, write, { translated = false } = {}) {
  const base = path.join(root, 'stash', HASH);
  const paper = {
    root: base, data: { sourceHash: HASH, name: 'deck.pdf' },
    source: write(base, 'original/deck.pdf', '%PDF-1.4 preview'),
    translation: path.join(base, 'translation', 'deck.ko.pdf'),
  };
  const native = write(base, 'original/deck.pptx', PPTX);
  write(base, 'ai/document-format.json', '{}');
  if (translated) {
    write(base, 'translation/deck.ko.pdf', '%PDF-1.4 translated');
    write(base, 'translation/deck.ko.pptx', PPTX);
  }
  return { base, paper, native };
}

test('프로젝트가 품은 PowerPoint 원본은 덮인 항목으로 표시된다', async (t) => {
  const { root, write } = setup(t);
  const { paper } = storePaper(root, write);
  write(root, 'deck.pptx', PPTX);
  write(root, 'other.pptx', zip(['ppt/presentation.xml', 'ppt/slides/slide1.xml', 'ppt/slides/slide2.xml']));
  write(root, 'unrelated.pdf', '%PDF-1.4 unrelated');
  projects.ensureProject(root, '', paper);

  const { entries } = await workspace.list(root, '');
  const covered = Object.fromEntries(entries.map(entry => [entry.name, entry.covered === true]));
  assert.deepEqual(covered, { 'deck.pptx': true, 'deck.wcproj': false, 'other.pptx': false, 'unrelated.pdf': false });

  // 이름이 같아도 크기가 다르면 다른 파일이다.
  fs.writeFileSync(path.join(root, 'deck.pptx'), zip(['ppt/presentation.xml']));
  const again = await workspace.list(root, '');
  assert.equal(again.entries.find(entry => entry.name === 'deck.pptx').covered, undefined);
});

test('프로젝트 정보는 편집 가능한 PowerPoint 원본·번역본과 미리보기 PDF를 구분해 보여 준다', (t) => {
  const { root, write } = setup(t);
  const { base, paper, native } = storePaper(root, write, { translated: true });
  assert.equal(projects.defaultName('deck v2.pptx'), 'deck');
  assert.equal(projects.defaultName('Slides.PPT'), 'Slides');
  const file = projects.ensureProject(root, '', paper);
  assert.equal(path.basename(file), 'deck.wcproj');

  const details = projects.details(root, 'deck.wcproj', path.join(root, 'stash'));
  const byLabel = Object.fromEntries(details.files.map(item => [item.label, item]));
  assert.equal(byLabel['원본 PDF (PowerPoint 미리보기)'].path, paper.source);
  assert.equal(byLabel['번역 PDF (PowerPoint 미리보기)'].path, paper.translation);
  assert.deepEqual(byLabel['원본 PowerPoint'], { label: '원본 PowerPoint', name: 'deck.pptx', path: native, missing: false });
  assert.deepEqual(byLabel['번역 PowerPoint (편집 가능)'], {
    label: '번역 PowerPoint (편집 가능)', name: 'deck.ko.pptx', path: path.join(base, 'translation', 'deck.ko.pptx'), missing: false,
  });
  assert.equal(byLabel['문서 형식 정보'].name, 'document-format.json');
  assert.equal(new Set(details.files.map(item => item.path)).size, details.files.length);
});

test('PowerPoint 원본이 없는 PDF 프로젝트의 이름표는 그대로다', (t) => {
  const { root, write } = setup(t);
  const base = path.join(root, 'stash', HASH);
  const paper = {
    root: base, data: { sourceHash: HASH, name: 'paper.pdf' },
    source: write(base, 'original/paper.pdf', '%PDF-1.4'),
    translation: path.join(base, 'translation', 'paper.ko.pdf'),
  };
  projects.ensureProject(root, '', paper);
  const labels = projects.details(root, 'paper.wcproj', path.join(root, 'stash')).files.map(item => item.label);
  assert.deepEqual(labels, ['원본 PDF']);
});
