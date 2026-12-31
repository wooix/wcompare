// src/main/workspaceProjects.js — 작업 폴더에 보이는 .wcproj 파일. electron 미의존(단위 테스트 가능).
//
// 논문의 데이터(원본·번역·메모·요약·해설)는 <base>/stash/<sourceHash>에 있고, 그 안의 paper.projectFile은
// 내부 스냅샷이다. 여기서 만드는 것은 사용자가 트리에서 보고 이름을 바꾸거나 옮길 수 있는 별도의 .wcproj다.
//  - 동일성은 파일에 적힌 경로의 '<64자리 해시>/original|translation/<파일>' 꼴로 판단한다(추가 필드 없음).
//  - 새 파일은 "없을 때만 만드는" 연산으로 올린다. 이름이 겹치면 ' 2', ' 3'…을 붙이고 남의 프로젝트는 건드리지 않는다.
//  - 이미 있는 프로젝트는 보기 상태·마커를 그대로 두고, 비어 있거나 사라진 파일 연결만 채운다.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const workspace = require('./workspace');
const { serialize, parse, MAX_BYTES } = require('./projectFile');
const { isPowerPoint, viewExtensions } = require('../shared/documentTypes');

const HASH = /^[a-f0-9]{64}$/;
const EXT = '.wcproj';
const MAX_SCAN = 200; // 폴더 하나에서 읽어 보는 .wcproj 상한
const MAX_EXTRA = 100; // 보관 폴더 한 단계에서 나열하는 기타 항목 상한
const MAX_STEM_BYTES = 120;
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i; // 동기화 상대가 Windows일 수 있다
const LINK_UNSUPPORTED = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'ENOSYS', 'EMLINK', 'EACCES']);

// 심볼릭 링크는 종류가 없는 것으로 본다(따라가지 않는다).
function kindOf(target) {
  try {
    const stat = fs.lstatSync(target);
    return stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : null;
  } catch { return null; }
}

function safeStem(raw, fallback = 'paper') {
  // eslint-disable-next-line no-control-regex
  const cleaned = String(raw ?? '').normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/^[.\s]+/, '');
  const chars = Array.from(cleaned).slice(0, MAX_STEM_BYTES);
  while (Buffer.byteLength(chars.join('')) > MAX_STEM_BYTES) chars.pop();
  const stem = chars.join('').replace(/[.\s]+$/, '');
  if (!stem) return fallback;
  return RESERVED.test(stem) ? `${stem}_` : stem;
}

// 'lecture01.pdf' → 'lecture01', 'standford cs111.pdf' → 'standford', 'deck.pptx' → 'deck'
const VIEW_EXT = new RegExp(`\\.(?:${viewExtensions.join('|')})$`, 'i');
function defaultName(pdfName) {
  const base = String(pdfName ?? '').normalize('NFC').split(/[\\/]/).pop().replace(VIEW_EXT, '');
  return safeStem(base.trim().split(/\s+/u)[0]);
}

// 경로가 '<hash>/original|translation/<파일>'로 끝나면 보관 폴더 안의 파일이다.
function stashRef(file) {
  if (typeof file !== 'string' || !file) return null;
  const parts = path.resolve(file).split(path.sep);
  const [hash, kind] = parts.slice(-3);
  if (parts.length < 4 || !HASH.test(hash) || !['original', 'translation'].includes(kind)) return null;
  return { hash, kind };
}

// 보관 폴더가 통째로 옮겨져도 같은 파일로 알아보도록, 보관 파일은 해시 기준으로 비교한다.
function fileKey(file) {
  if (!file) return '';
  const ref = stashRef(file);
  return ref ? `${ref.hash}/${ref.kind}/${path.basename(file)}` : path.resolve(file);
}

function locateDir(root, relDir) {
  const { abs, stat, parts } = workspace.locate(root, relDir);
  if (!stat.isDirectory() || (parts.length && workspace.kindOf(parts.at(-1), true) !== 'dir')) {
    throw new Error('폴더가 아닙니다.');
  }
  return abs;
}

// 폴더 프로젝트(<이름>.wcproj/project.wcproj)는 안쪽 파일을 읽고, 바깥 폴더를 folder에 적어 돌려준다.
// 경로 해석은 안쪽 파일 기준이라 projectPath는 안쪽 파일이다.
function readProject(file) {
  try {
    const inner = require('./projectFolders').manifest(file); // 지연 로딩: projectFolders가 이 모듈을 쓴다
    const stat = fs.lstatSync(inner);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    const project = parse(fs.readFileSync(inner, 'utf8'), inner);
    return inner === file ? project : { ...project, folder: path.resolve(file) };
  } catch { return null; }
}

// 폴더 한 단계의 낱개 .wcproj 파일만 읽는다(숨김·링크·폴더 프로젝트 제외, 개수 상한).
function projectsIn(dir) {
  let dirents;
  try { dirents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return dirents
    .filter(dirent => !dirent.name.startsWith('.') && dirent.name.toLowerCase().endsWith(EXT) && !dirent.isSymbolicLink())
    .map(dirent => dirent.name).sort().slice(0, MAX_SCAN)
    .map(name => readProject(path.join(dir, name))).filter(project => project && !project.folder);
}

// 숨김 임시 파일에 다 쓴 뒤 최종 이름을 "새로 만들 때만" 올린다(workspace.copyUnique와 같은 방식).
function writeNew(dir, stem, text) {
  const temporary = path.join(dir, `.wcproj-${randomUUID()}.tmp`);
  fs.writeFileSync(temporary, text, { flag: 'wx' });
  try {
    for (let n = 1; n <= 999; n += 1) {
      const destination = path.join(dir, `${n === 1 ? stem : `${stem} ${n}`}${EXT}`);
      try {
        fs.linkSync(temporary, destination);
        return destination;
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        if (!LINK_UNSUPPORTED.has(error.code)) throw error;
      }
      try {
        fs.copyFileSync(temporary, destination, fs.constants.COPYFILE_EXCL);
        return destination;
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        fs.rmSync(destination, { force: true }); // 우리가 만들다 만 조각만 치운다
        throw error;
      }
    }
    throw new Error('같은 이름의 프로젝트가 너무 많습니다.');
  } finally { fs.rmSync(temporary, { force: true }); }
}

function rewrite(file, snapshot) {
  const temporary = path.join(path.dirname(file), `.wcproj-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, serialize(snapshot, file), { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

// 논문(paperProjects.ensure 결과)의 보이는 프로젝트를 relDir에서 찾거나 만든다. 절대경로를 돌려준다.
// options: { name?: 새로 만들 때 쓸 이름, fill?: false면 기존 프로젝트의 파일 연결을 고치지 않는다 }
function ensureProject(root, relDir, paper, options = {}) {
  const hash = paper?.data?.sourceHash;
  if (!HASH.test(hash || '') || typeof paper.source !== 'string' || !path.isAbsolute(paper.source)) {
    throw new Error('논문 프로젝트 정보가 올바르지 않습니다.');
  }
  const dir = locateDir(root, relDir);
  const translation = typeof paper.translation === 'string' && kindOf(paper.translation) === 'file' ? paper.translation : null;

  // 왼쪽이 이 논문의 원본이고, 오른쪽이 비었거나 이 논문의 번역인 프로젝트만 같은 것으로 본다.
  // 오른쪽에 다른 파일을 둔 프로젝트는 사용자가 따로 만든 비교이므로 건드리지 않는다.
  const existing = projectsIn(dir).find((project) => {
    const left = stashRef(project.files.left?.path);
    const right = stashRef(project.files.right?.path);
    return project.mode === 'pdf' && left?.hash === hash && left.kind === 'original'
      && (!project.files.right || (right?.hash === hash && right.kind === 'translation'));
  });
  if (existing) {
    const { left, right } = existing.files;
    const files = {
      left: left.missing ? paper.source : left.path,
      right: (!right || right.missing) && translation ? translation : right?.path || null,
    };
    if (options.fill !== false && (files.left !== left.path || files.right !== (right?.path || null))) {
      rewrite(existing.projectPath, { mode: existing.mode, files, view: existing.view, markers: existing.markers,
        managedMarkers: existing.managedMarkers });
    }
    return existing.projectPath;
  }

  const initial = (typeof paper.projectFile === 'string' && readProject(paper.projectFile)) || {};
  const text = serialize({
    mode: 'pdf', files: { left: paper.source, right: translation },
    view: initial.view, markers: initial.markers, managedMarkers: true,
  }, path.join(dir, `project${EXT}`));
  return writeNew(dir, options.name ? safeStem(options.name) : defaultName(paper.data.name), text);
}

// 기존 .wcproj를 옮겨 올 때: 새 보관 폴더의 경로로 연결된 v2 스냅샷을 보이는 프로젝트로 쓴다.
// 같은 좌·우 쌍의 프로젝트가 이미 있으면 그것을 돌려준다(다시 불러도 늘어나지 않는다).
function copyProject(root, relDir, snapshot, preferredName) {
  const pathOf = entry => (typeof entry === 'string' ? entry : entry?.path) || null;
  const files = { left: pathOf(snapshot?.files?.left), right: pathOf(snapshot?.files?.right) };
  if ([files.left, files.right].some(file => file && !path.isAbsolute(file)) || (!files.left && !files.right)) {
    throw new Error('프로젝트의 파일 경로가 올바르지 않습니다.');
  }
  const dir = locateDir(root, relDir);
  const existing = projectsIn(dir).find(project => fileKey(project.files.left?.path) === fileKey(files.left)
    && fileKey(project.files.right?.path) === fileKey(files.right));
  if (existing) return existing.projectPath;

  const text = serialize({ ...snapshot, files }, path.join(dir, `project${EXT}`));
  const preferred = typeof preferredName === 'string' ? preferredName.replace(/\.wcproj$/i, '') : '';
  return writeNew(dir, safeStem(preferred, defaultName(path.basename(files.left || files.right))), text);
}

// 보관 폴더(<stashDir>/<hash>)에서 보여 줄 항목. 이름이 정해진 것과, 한 단계 안의 나머지만 나열한다.
const ASSETS = [
  ['프로젝트 정보', ['project.json']],
  ['메모', ['annotations', 'paper-notes.json']],
  ['원본 마커', ['annotations', 'original.json']],
  ['번역 마커', ['annotations', 'translation.json']],
  ['원본 요약', ['ai', 'summary.json']],
  ['번역 요약', ['ai', 'translation-summary.json']],
  ['번역 정보', ['ai', 'translation.json']],
  ['문서 형식 정보', ['ai', 'document-format.json']],
  ['번역 본문', ['ai', 'translation-units.json']],
  ['이전 웹 설명 정보', ['ai', 'explanation.json']],
  ['해석 정보', ['ai', 'interpretation.json']],
  ['이전 웹 설명 자료', ['ai', 'explanation']],
  ['해석 자료', ['ai', 'interpretation']],
  ['학습 자료', ['ai', 'learning']],
  ['이전 웹 설명', ['explanation']],
  ['해석', ['interpretation']],
];

// PowerPoint 논문의 편집 가능한 파일: original/<이름>.pptx|.ppt(사용자가 연 원본)와 translation/<이름>.ko.pptx(번역본).
// 화면에 보이는 PDF는 이 파일들의 미리보기다. 이름만 보고(lstat) 고르며 내용은 읽지 않는다.
const NATIVE_FOLDERS = [['original', '원본 PowerPoint'], ['translation', '번역 PowerPoint (편집 가능)']];

function nativeFiles(base) {
  const found = [];
  for (const [sub, label] of NATIVE_FOLDERS) {
    const dir = path.join(base, sub);
    if (kindOf(dir) !== 'dir') continue;
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names.filter(item => !item.startsWith('.') && isPowerPoint(item)).sort().slice(0, MAX_EXTRA)) {
      const target = path.join(dir, name);
      if (kindOf(target) === 'file') found.push({ label, name, path: target, missing: false });
    }
  }
  return found;
}

function assets(stashDir, hash) {
  const base = path.join(stashDir, hash);
  if (kindOf(base) !== 'dir') return [];
  const found = nativeFiles(base);
  for (const [label, parts] of ASSETS) {
    if (parts.length > 1 && kindOf(path.join(base, parts[0])) !== 'dir') continue;
    const target = path.join(base, ...parts);
    if (kindOf(target)) found.push({ label, name: parts.at(-1), path: target, missing: false });
  }
  for (const sub of ['', 'annotations', 'ai']) {
    const dir = path.join(base, sub);
    if (kindOf(dir) !== 'dir') continue;
    let dirents;
    try { dirents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    const names = dirents.map(dirent => dirent.name)
      .filter(name => !name.startsWith('.') && !name.endsWith('.tmp')
        && !(sub === '' && ['original', 'translation', 'annotations', 'ai'].includes(name)))
      .sort().slice(0, MAX_EXTRA);
    for (const name of names) {
      const target = path.join(dir, name);
      const kind = kindOf(target);
      if (!kind) continue;
      const label = kind === 'dir' ? '기타 폴더' : sub === '' && name.toLowerCase().endsWith(EXT) ? '내부 스냅샷' : '기타 파일';
      found.push({ label, name, path: target, missing: false });
    }
  }
  return found;
}

// 트리에서 고른 .wcproj가 가리키는 파일과, 그 논문의 보관 폴더에 딸린 자료 목록.
// 읽는 내용은 고른 .wcproj 하나뿐이고, 나머지는 존재 여부(lstat)만 확인한다.
// 폴더 프로젝트는 path가 바깥 폴더이고(folder: true), 자료는 그 폴더 자신의 stash에서만 찾는다 —
// 같은 논문을 다른 프로젝트나 공용 보관 폴더가 갖고 있어도 그쪽 경로는 내보내지 않는다.
function details(root, relPath, stashDir) {
  const { abs, stat, parts } = workspace.locate(root, relPath);
  const folder = stat.isDirectory() && require('./projectFolders').isFolder(abs);
  if (!parts.length || !(stat.isFile() || folder) || !abs.toLowerCase().endsWith(EXT)) throw new Error('프로젝트 파일이 아닙니다.');
  const file = folder ? path.join(abs, 'project.wcproj') : abs;
  if ((folder ? fs.lstatSync(file) : stat).size > MAX_BYTES) throw new Error('프로젝트 파일이 너무 큽니다 (2MB 초과)');
  const project = parse(fs.readFileSync(file, 'utf8'), file);
  const labels = project.mode === 'pdf' ? ['원본 PDF', '번역 PDF'] : ['왼쪽 파일', '오른쪽 파일'];
  const own = folder ? path.join(abs, 'stash') : stashDir;
  const files = [];
  const hashes = [];
  [project.files.left, project.files.right].forEach((entry, index) => {
    if (!entry) return;
    const ref = stashRef(entry.path);
    // PowerPoint 원본이 함께 보관된 논문의 PDF는 화면에 보여 주려고 만든 미리보기다.
    const preview = project.mode === 'pdf' && ref
      && nativeFiles(path.dirname(path.dirname(path.resolve(entry.path)))).some(file => file.label === NATIVE_FOLDERS[0][1]);
    const label = preview ? `${labels[index]} (PowerPoint 미리보기)` : labels[index];
    files.push({ label, name: path.basename(entry.path), path: entry.path, missing: entry.missing });
    if (ref && (!folder || path.resolve(entry.path).startsWith(path.join(own, ref.hash) + path.sep))) hashes.push(ref.hash);
  });
  if (typeof own === 'string' && path.isAbsolute(own) && kindOf(own) === 'dir') {
    for (const hash of new Set(hashes)) files.push(...assets(own, hash));
  }
  const seen = new Set();
  return {
    name: path.basename(abs).slice(0, -EXT.length),
    path: abs,
    ...(folder && { folder: true }),
    done: project.view.done === true,
    videoUrl: project.view.videoUrl || '',
    files: files.filter(item => !seen.has(item.path) && seen.add(item.path)),
  };
}

module.exports = { defaultName, ensureProject, copyProject, details, readProject, projectsIn, safeStem, stashRef, locateDir };
