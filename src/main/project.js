// src/main/project.js — 프로젝트 열기/저장.
// 보안 원칙: 경로 문자열은 렌더러에서 받지 않는다.
//  - 열기: main이 dialog를 띄운다. 최근 목록은 경로가 아니라 id로 연다.
//  - 저장: 저장 대상 파일 경로는 "이번 세션에 실제로 연 파일"(allowed)이어야 한다.
const { app, dialog, BrowserWindow } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { serialize, parse, MAX_BYTES, FORMAT } = require('./projectFile.js');
const { createRecents } = require('./recentProjects.js');
const { allowed, allowPath, normalize } = require('./allowlist.js');
const { decide, writeProjectFile } = require('./projectSaveDecision.js');
const settings = require('./settings.js');
const paperProjects = require('./paperProjects');
const archive = require('./projectArchive');
const readerStorage = require('./readerStorage');
const transfer = require('./projectTransfer');
const workspace = require('./workspace.js');
const readingState = require('./readingState.js');
const folders = require('./projectFolders.js');

const EXT = 'wcproj';
const MAX_STATE_PROJECTS = 64;
const HASH = /^[a-f0-9]{64}$/;
let archiveBusy = false;
let recents = null;
let onChange = () => {};
// 현재 열린/저장된 프로젝트를 "창(webContents.id)별"로 보관한다.
// 모듈 전역 하나면 창A가 연 프로젝트가 창B의 저장 대상까지 바꿔 버린다(창 간 오염).
const currentPaths = new Map(); // wcId → 작업 폴더에 보이는 프로젝트(.wcproj) 경로
const currentFiles = new Map(); // wcId → 그 프로젝트에 속한 문서 경로 집합(같은 프로젝트인지 판정용)
const focusDirs = new Map(); // wcId → 트리에서 고른 폴더(작업 폴더 기준 상대경로). 없으면 루트.

const store = () => (recents ||= createRecents(path.join(app.getPath('userData'), 'recent-projects.json')));

const wcIdOf = (win) => win?.webContents?.id ?? null;

// 창이 파괴될 때 그 창의 현재 프로젝트 항목을 정리한다(main.js의 destroyed 훅에서 호출).
function forget(wcId) { currentPaths.delete(wcId); currentFiles.delete(wcId); focusDirs.delete(wcId); stateProjects.delete(wcId); }

function fileKey(file) {
  try { return fs.realpathSync(file); } catch { return path.resolve(file); }
}

// '<64자리 해시>/original|translation/<파일>' 꼴이면 보관(stash) 문서다 — 다른 Mac에서도 해시로 알아본다.
function stashHash(file) {
  const parts = path.resolve(file).split(path.sep);
  const [hash, kind] = parts.slice(-3);
  return parts.length >= 4 && HASH.test(hash) && ['original', 'translation'].includes(kind) ? hash : null;
}

// 논문 폴더(<해시>/이름.wcproj) 안의 내부 스냅샷인가. 사용자가 보는 프로젝트가 아니다.
const internalSnapshot = file => HASH.test(path.basename(path.dirname(path.resolve(file))));

// ===== 프로젝트 폴더(<이름>.wcproj/) =====
// 렌더러·최근 목록·현재 프로젝트에는 바깥 폴더(OUTER)의 절대경로만 드러내고, 읽고 쓸 때만 안의 project.wcproj로 바꾼다.
const isFolder = (file) => { try { return !!file && folders.isFolder(file) === true; } catch { return false; } };
const manifestOf = file => (isFolder(file) ? folders.manifest(file) : file);
// 아무것도 만들지 않고 작업 폴더의 실제 경로만 얻는다. 연결이 끊겼으면 null.
function workspaceReal() {
  try { return fs.realpathSync.native(settings.get().workspaceDir); } catch { return null; }
}
const inRoot = (root, file) => {
  const rel = path.relative(root, file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
};
// 파일을 품은 프로젝트 폴더(없으면 null). 폴더 안의 자료 경로가 곧 그 프로젝트를 가리킨다.
function ownerOf(root, file) {
  try { return (root && file && folders.containing(root, file)) || null; } catch { return null; }
}
const ownedBy = (root, outer, file) => {
  const owner = ownerOf(root, file);
  return !!owner && fileKey(owner) === fileKey(outer);
};
// 프로젝트 폴더의 manifest에 적힌 문서 가운데 실제로 그 폴더 안에 있는 것만.
function folderFiles(root, outer) {
  try {
    const file = folders.manifest(outer);
    if (fs.lstatSync(file).size > MAX_BYTES) return [];
    const saved = parse(fs.readFileSync(file, 'utf8'), file);
    return [saved.files.left, saved.files.right].filter(entry => entry && !entry.missing && ownedBy(root, outer, entry.path))
      .map(entry => entry.path);
  } catch { return []; }
}
// PDF 경로 → 저장에 쓸 보관 경로. 프로젝트 폴더가 있으면 그 폴더의 사본, 아니면 기존 보관(stash) 규칙.
function storedFor(root, outer, input) {
  if (outer && root) {
    try {
      const paper = folders.paper(root, outer, input);
      if (paper) return paperProjects.storedPath(paper);
    } catch (error) { console.warn('프로젝트 폴더의 문서를 찾지 못했습니다:', error.message); }
  }
  const { workspaceDir, storageDir } = settings.get();
  return paperProjects.storedPath(paperProjects.ensure(workspaceDir, input, storageDir));
}

function setCurrent(wcId, projectPath, files) {
  currentPaths.set(wcId, projectPath);
  currentFiles.set(wcId, new Set(files.filter(Boolean).map(fileKey)));
  trackState(wcId, projectPath);
}

// ===== 읽기 상태(보기 상태의 부분 저장) =====
// 렌더러는 자신이 받은 visibleProject 경로를 "어느 프로젝트인지" 고르는 표식으로만 보낸다.
// 이 창이 실제로 연 프로젝트만 기억해 두고(다른 프로젝트로 넘어간 뒤 도착하는 직전 프로젝트의 저장도 받는다),
// 쓸 때마다 작업 폴더 안의 일반 파일인지, 열 때와 같은 문서를 다루는지 다시 확인한다.
const stateProjects = new Map(); // wcId → Map(렌더러가 아는 경로 → { path: 지금 위치, ids: 연결된 문서 })

// 프로젝트에 연결된 문서의 식별자. 보관 문서는 해시로, 그 밖에는 파일 이름으로 본다(폴더째 옮겨도 같게).
function linkedIds(projectPath) {
  try {
    if (fs.lstatSync(projectPath).size > MAX_BYTES) return null;
    const saved = parse(fs.readFileSync(projectPath, 'utf8'), projectPath);
    return [saved.files.left, saved.files.right].filter(Boolean).map(({ path: file }) => {
      const hash = stashHash(file);
      return hash ? `${hash}/${path.basename(path.dirname(file))}` : path.basename(file).normalize('NFC');
    });
  } catch { return null; }
}

function trackState(wcId, projectPath) {
  const ids = wcId === null ? null : linkedIds(manifestOf(projectPath));
  if (!ids?.length) return;
  let known = stateProjects.get(wcId);
  if (!known) stateProjects.set(wcId, known = new Map());
  known.delete(projectPath);
  known.set(projectPath, { path: projectPath, ids });
  if (known.size > MAX_STATE_PROJECTS) known.delete(known.keys().next().value);
}

// 렌더러가 보낸 경로 → 지금 고쳐 써도 되는 프로젝트. 하나라도 어긋나면 null이다.
// outer는 트리에 보이는 항목(파일 또는 프로젝트 폴더), file은 실제로 읽고 쓰는 .wcproj(폴더면 안의 manifest).
function stateTarget(wcId, visibleProject) {
  if (typeof visibleProject !== 'string' || visibleProject.length > 4096) return null;
  const entry = stateProjects.get(wcId)?.get(visibleProject);
  if (!entry) return null;
  try {
    // openRoot는 없는 작업 폴더를 만들기 때문에 쓰지 않는다 — 여기서는 아무것도 만들지 않는다.
    const root = fs.realpathSync.native(settings.get().workspaceDir);
    const rel = path.relative(root, entry.path);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    // locate가 숨김·보관(stash) 경로와 심볼릭 링크를 거부하고, 사라진 파일이면 throw한다.
    const { abs, stat } = workspace.locate(root, rel.split(path.sep).join('/'));
    if (path.extname(abs).toLowerCase() !== `.${EXT}`) return null;
    let file = abs;
    if (stat.isDirectory()) {
      // 프로젝트 폴더: 바로 아래의 manifest가 링크가 아닌 일반 파일일 때만 다룬다.
      if (!isFolder(abs)) return null;
      file = folders.manifest(abs);
      if (!fs.lstatSync(file).isFile() || path.dirname(fs.realpathSync.native(file)) !== abs) return null;
    } else if (!stat.isFile()) return null;
    // 같은 자리에 다른 프로젝트가 들어섰으면(교체) 쓰지 않는다. 번역본이 새로 연결된 경우는 같은 프로젝트다.
    const ids = linkedIds(file);
    if (!ids?.length || !(ids.every(id => entry.ids.includes(id)) || entry.ids.every(id => ids.includes(id)))) return null;
    return { outer: abs, file };
  } catch { return null; }
}

// 검증된 실제 .wcproj 경로(프로젝트 폴더면 안의 manifest, 예전 형식이면 그 파일). 자격이 없으면 null.
function stateFile(wcId, visibleProject) {
  return stateTarget(wcId, visibleProject)?.file ?? null;
}

// 이 창의 현재 PDF 프로젝트 폴더(검증된 OUTER 절대경로). 폴더 프로젝트가 아니거나 자격이 없으면 null.
function currentFolder(wcId) {
  const current = currentPaths.get(wcId);
  const target = current ? stateTarget(wcId, current) : null;
  return target && target.file !== target.outer ? target.outer : null;
}

// 탭으로 열거나 탭 세션에 남겨도 되는 프로젝트의 지금 경로. 이 창이 실제로 연 프로젝트(옮겼으면 지금 위치)이거나
// 작업 폴더 트리에서 열 수 있는 프로젝트일 때만 돌려준다 — 렌더러가 임의 경로를 탭인 척 열 수 없다.
function tabProject(wcId, visibleProject) {
  if (typeof visibleProject !== 'string' || !visibleProject || visibleProject.length > 4096 || !path.isAbsolute(visibleProject)) return null;
  const known = stateProjects.get(wcId)?.get(visibleProject)?.path
    || (currentPaths.get(wcId) === visibleProject ? visibleProject : null);
  return known || (inWorkspace(visibleProject) ? visibleProject : null);
}

function readState(wcId, visibleProject) {
  const file = stateFile(wcId, visibleProject);
  return file ? readingState.read(file) : null;
}

function updateState(wcId, visibleProject, patch) {
  const file = stateFile(wcId, visibleProject);
  if (!file) return null;
  try { return readingState.patch(file, patch); }
  catch (error) {
    console.warn('읽기 상태를 저장하지 못했습니다:', error.message);
    return null;
  }
}

// ===== 창별 포커스 폴더 =====
// rel은 ipc가 workspace.dirRel로 검증한 값만 넘긴다.
function setFocus(wcId, rel) {
  if (rel) focusDirs.set(wcId, rel);
  else focusDirs.delete(wcId);
  return rel || '';
}
function clearFocus() { focusDirs.clear(); }

// 폴더 이름을 바꿔도 열려 있는 하위 프로젝트는 다음 저장 때 같은 파일을 사용한다.
function workspaceItemChanged(root, from, mapPath) {
  for (const [id, file] of currentPaths) {
    const next = mapPath(file);
    if (next) currentPaths.set(id, next);
    else { currentPaths.delete(id); currentFiles.delete(id); }
  }
  for (const [id, files] of currentFiles) {
    currentFiles.set(id, new Set([...files].map(mapPath).filter(Boolean)));
  }
  for (const [id, rel] of focusDirs) {
    const next = mapPath(path.join(root, rel));
    setFocus(id, path.relative(root, next || path.dirname(from)));
  }
  // 읽기 상태 대상도 따라 옮긴다. 렌더러가 아는 옛 경로와 새 경로 모두 같은 파일을 가리키고, 지워진 것은 자격을 잃는다.
  for (const known of stateProjects.values()) {
    for (const entry of new Set(known.values())) {
      const next = mapPath(entry.path);
      if (next === entry.path) continue;
      if (!next) {
        for (const [key, value] of known) if (value === entry) known.delete(key);
        continue;
      }
      entry.path = next;
      known.set(next, entry);
    }
  }
  if (store().remap(mapPath)) onChange();
}

// 이 창이 새 프로젝트를 만들 자리. 고른 폴더가 사라졌으면 루트로 되돌린다.
function focusTarget(wcId) {
  const root = workspace.openRoot(settings.get().workspaceDir);
  const rel = focusDirs.get(wcId) || '';
  if (rel) {
    try { return { root, rel, dir: workspace.locateDir(root, rel).abs }; }
    catch { focusDirs.delete(wcId); }
  }
  return { root, rel: '', dir: root };
}

function inWorkspace(file) {
  if (!file || path.extname(file).toLowerCase() !== '.wcproj') return false;
  try {
    const root = workspace.openRoot(settings.get().workspaceDir);
    const rel = path.relative(root, file);
    const { abs, stat } = workspace.locate(root, rel);
    return stat.isFile() || (stat.isDirectory() && isFolder(abs));
  } catch { return false; }
}

const isFile = (file) => { try { return !!file && fs.lstatSync(file).isFile(); } catch { return false; } };

// 번역본을 연 프로젝트의 비어 있는 오른쪽을 그 번역본으로 채운다. 프로젝트 폴더는 번역본을 자기 stash로
// 복사해 들인 뒤 그 사본을 적는다(공용 보관·바깥 파일의 경로는 적지 않는다 — 다른 프로젝트를 또 만들지도 않는다).
function attachTranslation(root, current, paper, opened, files) {
  let mine = paper;
  if (isFolder(current)) {
    mine = folders.paper(root, current, paper.source);
    if (!mine || mine.document !== 'original') return;
    const incoming = [paper.translation, opened].find(isFile);
    if (!isFile(mine.translation) && incoming) paperProjects.attachTranslation(mine, incoming);
    if (!isFile(mine.translation)) return;
  }
  const saved = sameDocuments(current, { mode: 'pdf', files: { left: mine.source } });
  const left = saved?.files.left;
  const right = saved?.files.right;
  if (!left || left.missing || fileKey(left.path) !== fileKey(mine.source)) return;
  // 적혀 있지만 아직 없던 자기 번역본 자리(missing)도 비어 있는 것으로 본다.
  if (right && !(right.missing && fileKey(right.path) === fileKey(mine.translation))) return;
  const file = manifestOf(current);
  writeProjectFile(file, serialize({ ...saved, files: { left: left.path, right: mine.translation } }, file));
  files.add(fileKey(mine.translation));
}

// 프로젝트를 여는 중이거나 좌우를 교체할 때는 현재 파일에 연결된 보기를 유지한다.
function visibleFor(wcId, paper, opened, { reveal = false } = {}) {
  const keys = [opened, paper.source, paper.translation].filter(Boolean).map(fileKey);
  const current = currentPaths.get(wcId);
  const files = currentFiles.get(wcId);
  const { root, rel, dir } = focusTarget(wcId);
  // 프로젝트 폴더 안의 문서는 그 폴더가 곧 보이는 프로젝트다(같은 논문의 프로젝트를 또 만들지 않는다).
  const owner = ownerOf(root, opened) || ownerOf(root, paper.source);
  const newDestination = !reveal && !owner && current && !stashHash(opened) && paper.document !== 'translation'
    && inWorkspace(current) && fileKey(path.dirname(current)) !== fileKey(dir);
  if (!newDestination && current && files && keys.some(key => files.has(key)) && fs.existsSync(current)) {
    if (paper.document === 'translation' && inWorkspace(current)) {
      try { attachTranslation(root, current, paper, opened, files); }
      catch (error) { console.warn('번역본을 프로젝트에 연결하지 못했습니다:', error.message); }
    }
    keys.forEach(key => files.add(key));
    return current;
  }
  if (owner) {
    setCurrent(wcId, owner, [...keys, ...folderFiles(root, owner)]);
    rememberPaper(owner);
    return owner;
  }
  // 작업 폴더의 일반 PDF: 포커스 폴더에서 같은 논문의 프로젝트 폴더를 찾아 쓰거나 새로 만든다.
  const visible = folders.ensure(root, rel, paper);
  setCurrent(wcId, visible, [...keys, ...folderFiles(root, visible)]);
  rememberPaper(visible);
  return visible;
}

// 저장된 프로젝트가 지금 열린 문서와 같은 문서를 다루는가. 같으면 파싱 결과를, 아니면 null을 돌려준다.
// 절대경로가 달라도(다른 Mac·옮긴 작업 폴더) 보관 문서는 해시로 맞춘다. 한쪽을 닫았거나 번역본이
// 새로 생긴 경우도 같은 프로젝트로 본다.
function sameDocuments(projectPath, snapshot) {
  let saved;
  try {
    projectPath = manifestOf(projectPath);
    if (fs.statSync(projectPath).size > MAX_BYTES) return null;
    saved = parse(fs.readFileSync(projectPath, 'utf8'), projectPath);
  } catch { return null; }
  if (saved.mode !== (snapshot.mode === 'pdf' ? 'pdf' : 'diff')) return null;
  const stored = [saved.files.left, saved.files.right].filter(Boolean).map(file => file.path);
  const paths = new Set(stored.map(fileKey));
  const hashes = new Set(stored.map(stashHash).filter(Boolean));
  const open = [snapshot.files?.left, snapshot.files?.right].filter(Boolean);
  if (!open.length || !open.every(file => paths.has(fileKey(file)) || hashes.has(stashHash(file)))) return null;
  return saved;
}

// cur 파일에 기록된 좌/우 파일 쌍(abs)만 가볍게 읽는다 — "같은 프로젝트인가" 판정용.
// parse는 rel 우선 해석이라 파일이 옮겨졌으면 다른 경로를 돌려줄 수 있어, 저장 당시의 abs를 그대로 본다.
// 읽기 실패(삭제·손상·비-wcproj)면 throw → 판정 모듈이 needName으로 떨어뜨린다.
function readPair(projectPath) {
  if (isFolder(projectPath)) {
    // 프로젝트 폴더의 manifest는 상대 연결이 기준이다 — 폴더 안에서 풀린 경로를 본다.
    const file = folders.manifest(projectPath);
    const saved = parse(fs.readFileSync(file, 'utf8'), file);
    return { left: saved.files.left?.path ?? null, right: saved.files.right?.path ?? null };
  }
  const raw = JSON.parse(fs.readFileSync(projectPath, 'utf8'));
  if (raw?.format !== FORMAT) throw new Error('wcompare 프로젝트 파일이 아닙니다');
  return { left: raw.files?.left?.abs ?? null, right: raw.files?.right?.abs ?? null };
}

// 상태줄 표기용: 홈 디렉터리 접두사를 ~로 축약한다(전체 경로를 보여주되 짧게).
function displayPath(p) {
  const home = os.homedir();
  return (p === home || p.startsWith(home + path.sep)) ? '~' + p.slice(home.length) : p;
}

// 렌더러가 아직 로딩 중이면(app.js는 12MB 번들이라 늦게 뜬다) 리스너가 없어 메시지가 조용히 유실된다.
// main.js가 open-pair에 did-finish-load 가드를 두는 것과 같은 이유.
function sendWhenReady(win, channel, payload) {
  const wc = win?.webContents;
  if (!wc) return;
  if (wc.isLoadingMainFrame()) wc.once('did-finish-load', () => wc.send(channel, payload));
  else wc.send(channel, payload);
}

function setOnChange(fn) { onChange = fn || (() => {}); }
function list() { return store().list().map(({ id, name, path: p }) => ({ id, name, path: p })); }
// 빈 화면의 최근 프로젝트: 지금 열 수 있는 것만. 없는 항목(외장 드라이브 등)은 숨길 뿐 목록에서 지우지 않는다.
function available() { return list().filter(item => fs.existsSync(item.path)); }
function clearRecents() { store().clear(); onChange(); }
// PDF를 열어 쓰게 된 프로젝트를 맨 앞으로 올린다(id는 유지). 이미 맨 앞이면 아무것도 쓰지 않는다.
function rememberPaper(projectPath) {
  if (store().list()[0]?.path === path.resolve(projectPath)) return;
  store().add(projectPath);
  onChange();
}

// send: false면 project:load를 보내지 않고 같은 payload를 돌려준다(탭 전환 — 렌더러가 직접 받아 연다).
function loadFrom(win, projectPath, { send = true } = {}) {
  projectPath = normalize(projectPath);
  const wcId = wcIdOf(win);
  const wsRoot = workspaceReal();
  if (wsRoot) {
    // 프로젝트 폴더 안의 manifest·내부 스냅샷을 골랐어도 여는 것은 그 폴더다.
    projectPath = ownerOf(wsRoot, projectPath) || projectPath;
    // 예전 형식(낱개 .wcproj + 공용 stash)은 열 때 같은 자리의 프로젝트 폴더로 바꾼다. 실패하면 예전 방식 그대로 연다.
    if (inRoot(wsRoot, projectPath) && !isFolder(projectPath) && !internalSnapshot(projectPath)) {
      try { projectPath = folders.upgrade(wsRoot, projectPath) || projectPath; }
      catch (error) { console.warn('프로젝트 폴더로 바꾸지 못해 기존 형식으로 엽니다:', error.message); }
    }
  }
  const outer = isFolder(projectPath) ? projectPath : null;
  if (outer && !(wsRoot && inRoot(wsRoot, outer))) throw new Error('프로젝트 폴더는 작업 폴더 안에서만 열 수 있습니다.');
  const manifest = outer ? folders.manifest(outer) : projectPath;
  const stat = fs.lstatSync(manifest);
  if (!stat.isFile()) throw new Error('wcompare 프로젝트가 아닙니다.');
  if (stat.size > MAX_BYTES) throw new Error('프로젝트 파일이 너무 큽니다 (2MB 초과)');
  const project = parse(fs.readFileSync(manifest, 'utf8'), manifest);

  // 프로젝트에 적힌 파일을 이 세션에서 열 수 있도록 화이트리스트에 넣는다.
  // (CLI 인자와 동일한 취급 — 사용자가 명시적으로 연 프로젝트이므로.)
  // projectName: 렌더러 이름 모달의 기본값 후보(현재는 사용 안 해도 무방).
  const payload = { projectPath, mode: project.mode, view: project.view, markers: project.markers, files: {}, missing: [],
    managedMarkers: project.managedMarkers,
    projectName: path.basename(projectPath, `.${EXT}`) };
  const { workspaceDir, storageDir } = settings.get();
  const files = [];
  const papers = [];
  for (const side of ['left', 'right']) {
    const f = project.files[side];
    if (!f) { payload.files[side] = null; continue; }
    if (outer) {
      // 프로젝트 폴더는 자기 안의 문서만 연다. 옛 절대경로가 가리키는 다른 프로젝트·공용 보관 문서로 넘어가지 않는다.
      let stored = null;
      if (!f.missing && ownedBy(wsRoot, outer, f.path)) {
        const paper = /\.pdf$/i.test(f.path) ? folders.paper(wsRoot, outer, f.path) : null;
        if (paper) { papers.push(paper); files.push(paper.source, paper.translation); }
        stored = paper ? paperProjects.storedPath(paper) : /\.pdf$/i.test(f.path) ? null : f.path;
      }
      if (!stored) { payload.files[side] = null; payload.missing.push({ side, path: path.basename(f.path) }); continue; }
      payload.files[side] = allowPath(stored);
      files.push(f.path, payload.files[side]);
      continue;
    }
    const existing = f.missing ? paperProjects.findMissing(workspaceDir, f.path) : f.path;
    if (!existing) { payload.files[side] = null; payload.missing.push({ side, path: f.path }); continue; }
    const paper = /\.pdf$/i.test(existing) && paperProjects.ensure(workspaceDir, existing, storageDir);
    payload.files[side] = allowPath(paper ? paperProjects.storedPath(paper) : existing);
    files.push(f.path, existing, payload.files[side]);
    if (paper) { papers.push(paper); files.push(paper.source, paper.translation); }
  }

  // 논문 폴더 안의 내부 스냅샷(묶음 가져오기·예전 최근 항목)을 열었으면, 사용자가 보는 프로젝트는
  // 포커스 폴더의 .wcproj다. 그 밖에는 연 파일이 곧 현재 프로젝트다(이름·위치를 그대로 지킨다).
  let current = projectPath;
  if (!outer && project.mode === 'pdf' && papers[0] && internalSnapshot(projectPath)) {
    // 공용 보관의 내부 스냅샷은 포커스 폴더의 프로젝트 폴더로 옮겨 담아(자료를 복사) 그 폴더를 연다.
    let made = null;
    try {
      const { root, rel } = focusTarget(wcId);
      made = folders.ensure(root, rel, papers[0]);
    } catch (error) { console.warn('작업 폴더 프로젝트를 준비하지 못했습니다:', error.message); }
    if (made && isFolder(made)) return loadFrom(win, made, { send });
    if (made) current = made;
  }
  payload.visibleProject = current;
  payload.projectName = path.basename(current, `.${EXT}`);

  setCurrent(wcId, current, files); // 이 창의 현재 프로젝트만 갱신
  if (!send) {
    rememberPaper(current); // 탭을 오갈 때마다 최근 목록을 다시 쓰지 않는다(이미 맨 앞이면 그대로)
    return payload;
  }
  store().add(current);
  onChange();
  sendWhenReady(win, 'project:load', payload);
  return { ok: true, path: current, missing: payload.missing };
}

async function open(win, openArchive) {
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile', 'openDirectory'], // 프로젝트 폴더(<이름>.wcproj)도 고를 수 있게
    filters: [{ name: 'wcompare 프로젝트', extensions: [EXT, archive.EXT] }],
  });
  if (res.canceled || !res.filePaths[0]) return null;
  if (isArchive(res.filePaths[0])) return openArchive(win, res.filePaths[0]);
  const picked = normalize(res.filePaths[0]);
  if (fs.statSync(picked).isDirectory() && !isFolder(picked)) throw new Error('wcompare 프로젝트 폴더가 아닙니다.');
  return loadFrom(win, res.filePaths[0]);
}

function openRecent(win, id) {
  const p = store().pathOf(id);
  if (!p) throw new Error('최근 항목을 찾을 수 없습니다');
  if (!fs.existsSync(p)) {
    // 외장 드라이브 언마운트 같은 일시적 부재가 있으므로 자동 삭제하지 않고 물어본다.
    const pick = dialog.showMessageBoxSync(win, {
      type: 'warning',
      message: '프로젝트 파일을 찾을 수 없습니다',
      detail: p,
      buttons: ['목록에서 제거', '유지'],
      defaultId: 1,
    });
    if (pick === 0) { store().remove(id); onChange(); }
    return null;
  }
  return loadFrom(win, p);
}

// 옮기거나 이름을 바꾼 프로젝트의 옛 문서 경로 → 지금 경로(ipc.js가 등록한다). 모르는 경로면 null.
let resolvePath = () => null;
function setPathResolver(fn) { resolvePath = typeof fn === 'function' ? fn : () => null; }

// 렌더러가 임의 경로를 프로젝트에 심어 저장하지 못하게 한다.
// 렌더러가 아직 옮기기 전 경로를 들고 있으면 지금 경로로 바꾼 스냅샷을 돌려준다 — 바꾼 경로도
// 이 세션에서 연 파일(allowed)이어야 하고, 옛 경로는 어디에도 쓰지 않는다.
function assertOwned(snapshot) {
  let files = snapshot?.files;
  for (const side of ['left', 'right']) {
    const p = files?.[side];
    if (!p || allowed.has(normalize(p))) continue;
    let next = null;
    try { next = resolvePath(p); } catch { next = null; }
    next = typeof next === 'string' && next ? normalize(next) : null;
    if (!next || !allowed.has(next)) throw new Error('save denied: 이 세션에서 연 파일이 아닙니다');
    files = { ...files, [side]: next };
  }
  return files === snapshot?.files ? snapshot : { ...snapshot, files };
}

// 덮어쓰기 확인. 실제로는 main이 dialog를 띄우지만, e2e에서 다이얼로그가 이벤트 루프를 막지 않도록
// WCOMPARE_TEST_CONFIRM('overwrite'|'cancel')이 설정되면 다이얼로그 대신 그 값을 쓴다
// (ipc.js의 WCOMPARE_DICT_FAKE와 동일한 테스트 심).
async function confirmOverwrite(win, target) {
  const forced = process.env.WCOMPARE_TEST_CONFIRM;
  if (forced === 'overwrite') return true;
  if (forced === 'cancel') return false;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    message: '이미 같은 이름의 프로젝트가 있습니다',
    detail: `"${path.basename(target)}"을(를) 덮어쓸까요? 기존 내용은 사라집니다.`,
    buttons: ['덮어쓰기', '취소'],
    defaultId: 1,
    cancelId: 1,
  });
  return response === 0;
}

// 판정(재저장/needName/confirm/거부)은 순수 모듈(projectSaveDecision)에 있다.
// 여기서는 그 계획을 받아 dialog·fs 기록만 수행한다.
async function save(win, snapshot, { saveAs = false, name } = {}) {
  snapshot = assertOwned(snapshot); // 옮긴 문서는 지금 경로로 — 아래는 모두 이 스냅샷만 쓴다
  const wcId = wcIdOf(win);
  const curPath = inWorkspace(currentPaths.get(wcId)) ? currentPaths.get(wcId) : null;
  const pdf = snapshot.mode === 'pdf';
  const wsRoot = pdf ? workspaceReal() : null;
  // 현재 프로젝트가 폴더면 문서는 그 폴더의 사본으로 저장한다(공용 보관·다른 프로젝트의 경로를 적지 않는다).
  const curFolder = pdf && wsRoot && curPath && isFolder(curPath) ? curPath : null;
  const opened = [snapshot.files?.left, snapshot.files?.right]; // 렌더러가 아는 경로 — 같은 프로젝트 판정용으로 남긴다
  if (pdf) {
    snapshot = { ...snapshot, files: Object.fromEntries(['left', 'right'].map((side) => {
      const input = snapshot.files?.[side];
      return [side, input ? storedFor(wsRoot, curFolder, input) : null];
    })) };
  }
  const openFiles = [snapshot.files?.left, snapshot.files?.right, ...opened];
  // 폴더 프로젝트의 manifest에는 그 폴더 안의 문서만 적는다.
  const selfContained = !curFolder || [snapshot.files.left, snapshot.files.right].every(file => !file || ownedBy(wsRoot, curFolder, file));

  // 일반 저장: 지금 보이는 프로젝트가 같은 문서를 다루면 어느 폴더에 있든 그 파일의 보기 상태만 갱신한다
  // (이름 모달 없음). 작업 폴더는 사용자가 보고 동기화하는 곳이라 .bak을 남기지 않는다.
  if (!saveAs && typeof name !== 'string' && curPath && selfContained) {
    const saved = sameDocuments(curPath, snapshot);
    if (saved && ['left', 'right'].every(side => !saved.files[side] || !!snapshot.files[side])) {
      const next = { ...snapshot, view: readingState.keepMeta(snapshot.view, saved.view),
        managedMarkers: snapshot.managedMarkers ?? saved.managedMarkers };
      const file = manifestOf(curPath);
      writeProjectFile(file, serialize(next, file));
      setCurrent(wcId, curPath, [...(currentFiles.get(wcId) || []), ...openFiles]);
      store().add(curPath);
      onChange();
      return { ok: true, path: curPath, display: displayPath(curPath) };
    }
  }

  // 새 이름으로 저장하는 자리는 트리에서 고른 폴더(없으면 작업 폴더 루트)다.
  const focus = focusTarget(wcId);
  const projectsDir = focus.dir;

  const plan = decide(
    { name, saveAs, curPath, snapshot, projectsDir, ext: EXT },
    { exists: fs.existsSync, readPair, norm: normalize },
  );

  if (plan.action === 'needName') return { needName: true, suggest: plan.suggest };

  let { target, backup } = plan;
  // 같은 문서를 다른 이름으로 저장할 때도 완료 표시와 영상 주소는 지금 프로젝트의 것을 잇는다.
  const prior = curPath && sameDocuments(curPath, snapshot);
  if (prior) snapshot = { ...snapshot, view: readingState.keepMeta(snapshot.view, prior.view) };

  if (pdf) {
    // PDF 프로젝트는 폴더 단위다. 현재 프로젝트면 그 manifest만 고치고, 그 밖에는 항상 새 폴더를 만든다
    // (folders.create는 겹치지 않는 이름을 쓰고 문서·메모·AI 자료를 새 폴더에 따로 담는다 — 남의 폴더는 덮어쓰지 않는다).
    const isCurrent = curPath && fileKey(target) === fileKey(curPath);
    if (isCurrent && curFolder && selfContained) {
      const file = folders.manifest(curFolder);
      writeProjectFile(file, serialize(snapshot, file));
      target = curFolder;
    } else if (!(isCurrent && !isFolder(curPath))) {
      target = folders.create(focus.root, focus.rel, path.basename(target, `.${EXT}`), snapshot);
      openFiles.push(...folderFiles(focus.root, target));
    } else {
      writeProjectFile(target, serialize(snapshot, target), { backup: true }); // 폴더로 바꾸지 못한 예전 형식
    }
    setCurrent(wcId, target, openFiles);
    store().add(target);
    onChange();
    return { ok: true, path: target, display: displayPath(target) };
  }

  if (isFolder(target) || (fs.existsSync(target) && fs.statSync(target).isDirectory())) {
    throw new Error('같은 이름의 프로젝트 폴더가 있습니다. 다른 이름을 입력해 주세요.');
  }
  if (plan.action === 'confirm') {
    if (!(await confirmOverwrite(win, target))) return { canceled: true };
    backup = true; // 확인을 받아 덮어쓰므로 반드시 백업을 남긴다
  }

  writeProjectFile(target, serialize(snapshot, target), { backup });
  setCurrent(wcId, target, openFiles); // 이 창의 현재 프로젝트만 갱신
  store().add(target);
  onChange();
  return { ok: true, path: target, display: displayPath(target) };
}

const archiveFilter = [{ name: 'wcompare 프로젝트 묶음', extensions: [archive.EXT] }];
const isArchive = file => typeof file === 'string' && path.extname(file).toLowerCase() === '.' + archive.EXT;

async function archiveOperation(operation) {
  if (archiveBusy) throw new Error('다른 프로젝트 묶음 작업이 진행 중입니다.');
  archiveBusy = true;
  try { return await operation(); }
  finally { archiveBusy = false; }
}

function archiveName(win, snapshot) {
  assertOwned(snapshot);
  const file = snapshot.files?.left || snapshot.files?.right;
  if (!file) throw new Error('내보낼 프로젝트를 먼저 열어 주세요.');
  const current = currentPaths.get(wcIdOf(win));
  if (current && currentFiles.get(wcIdOf(win))?.has(fileKey(file))) {
    return archive.titleFor(path.basename(current, '.wcproj'));
  }
  return archive.titleFor(path.basename(file).replace(/(?:\.ko)?\.[^.]+$/i, ''));
}

function exportArchive(win, snapshot, { check, send = false } = {}) {
  return archiveOperation(async () => {
    snapshot = assertOwned(snapshot); // 묶음에도 옮긴 뒤의 지금 경로를 담는다
    const name = archiveName(win, snapshot);
    const filename = name + '.' + archive.EXT;
    const options = { check, readReaderState: readerStorage.access };
    if (!send) {
      const result = await dialog.showSaveDialog(win, {
        title: '프로젝트 묶음 내보내기', defaultPath: filename, filters: archiveFilter,
      });
      if (result.canceled || !result.filePath) return null;
      const destination = result.filePath.toLowerCase().endsWith('.' + archive.EXT) ? result.filePath : result.filePath + '.' + archive.EXT;
      if (destination !== result.filePath && fs.existsSync(destination)) throw new Error('같은 이름의 묶음이 있습니다. 다른 이름을 선택해 주세요.');
      return { path: await archive.exportTo(destination, snapshot, settings.get().workspaceDir, name, options) };
    }

    const targets = await transfer.targets();
    if (!targets.length) throw new Error('보낼 기기가 없습니다. 두 Mac의 Tailscale 연결과 파일 전송 설정을 확인해 주세요.');
    const shown = targets.slice(0, 8);
    const choice = await dialog.showMessageBox(win, {
      type: 'question', message: '프로젝트를 어느 기기로 보낼까요?',
      detail: filename + '이 선택한 기기의 다운로드 폴더로 전송됩니다.',
      buttons: ['취소', ...shown.map(target => target.name)], cancelId: 0, defaultId: 0,
    });
    const target = shown[choice.response - 1];
    if (!target) return null;
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'wcompare-send-'));
    try {
      const file = await archive.exportTo(path.join(temp, filename), snapshot, settings.get().workspaceDir, name, options);
      await transfer.send(file, target);
      return { target: target.name };
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
  });
}

function importArchive(win, { check, checkConflicts, openWindow }, selectedFile) {
  return archiveOperation(async () => {
    if (!selectedFile) {
      const result = await dialog.showOpenDialog(win, {
        title: '프로젝트 묶음 가져오기', defaultPath: app.getPath('downloads'),
        properties: ['openFile'], filters: archiveFilter,
      });
      if (result.canceled || !result.filePaths[0]) return null;
      [selectedFile] = result.filePaths;
    }
    if (!isArchive(selectedFile)) throw new Error('.wcbundle 프로젝트 묶음을 선택해 주세요.');
    const workspaceDir = settings.get().workspaceDir;
    const focusRel = focusDirs.get(wcIdOf(win));
    // PDF 묶음은 작업 폴더의 숨김 임시 폴더에만 풀린다(공용 stash와 공용 읽기 주소는 건드리지 않는다).
    const imported = await archive.importFrom(selectedFile, workspaceDir, {
      isolated: true,
      accessReaderState: readerStorage.access, check, checkConflicts: ids => checkConflicts(ids, workspaceDir),
      confirmReplace: async names => {
        const { response } = await dialog.showMessageBox(win, {
          type: 'warning', message: '이미 저장된 원문이 있습니다.',
          detail: names.join('\n') + '\n\n가져온 묶음으로 교체합니다. 현재 프로젝트는 작업 폴더의 project-import-backups에 보관됩니다.',
          buttons: ['취소', '백업하고 가져오기'], defaultId: 0, cancelId: 0,
        });
        return response === 1;
      },
    });
    if (!imported) return null;
    // 프로젝트 폴더는 가져오기를 시작한 창이 고른 폴더에, 새 창을 열기 전에 만든다(새 창도 같은 폴더를 본다).
    let opened = null;
    try { opened = importedFolder(wcIdOf(win), imported.projectPath); }
    catch (error) {
      if (imported.staging) throw error; // 임시 자료는 곧 치우므로 대신 열 것이 없다
      console.warn('가져온 프로젝트를 프로젝트 폴더로 만들지 못했습니다:', error.message);
    } finally {
      if (imported.staging) fs.rmSync(imported.staging, { recursive: true, force: true }); // importFrom이 만든 임시 폴더만
    }
    if (!opened && imported.staging) throw new Error('가져온 묶음으로 프로젝트 폴더를 만들지 못했습니다.');
    const target = openWindow();
    if (focusRel) focusDirs.set(wcIdOf(target), focusRel);
    return { ...loadFrom(target, opened || imported.projectPath), backup: imported.backup };
  });
}

// 가져온 PDF 프로젝트는 묶음에 적힌 그대로(좌우 문서·보기·마커) 새 프로젝트 폴더로 만든다. 같은 논문의
// 기존 폴더를 재사용하지 않고(오래된 자료가 섞이지 않게), 서로 다른 두 논문의 대조도 양쪽 모두 담는다.
// 논문 자료(메모·요약·채팅·읽기 설정 파일)는 projectPath가 가리키는 보관 폴더에서 통째로 복사된다.
// PDF 프로젝트가 아니거나 왼쪽 문서가 없으면 null, 만들다 실패하면 예외 — 무엇을 대신 열지는 부르는 쪽이 정한다.
function importedFolder(wcId, projectPath) {
  const saved = parse(fs.readFileSync(projectPath, 'utf8'), projectPath);
  if (saved.mode !== 'pdf') return null;
  const pathOf = entry => (entry && !entry.missing ? entry.path : null);
  const files = { left: pathOf(saved.files.left), right: pathOf(saved.files.right) };
  if (!files.left) return null;
  const { root, rel } = focusTarget(wcId);
  return folders.create(root, rel, path.basename(projectPath, `.${EXT}`), {
    mode: 'pdf', files, view: saved.view, markers: saved.markers, managedMarkers: saved.managedMarkers,
  });
}

// 작업 폴더의 예전 형식 프로젝트를 한꺼번에 프로젝트 폴더로 바꾼다(사용자가 명시적으로 시킬 때만).
// 묶음 가져오기·내보내기와 겹치지 않게 같은 잠금을 쓴다. 두 Mac에서 동시에 돌리지 않는 것은 호출하는 쪽이 안내한다.
function migrateAll() {
  return archiveOperation(async () => {
    const result = await folders.migrateAll(workspace.openRoot(settings.get().workspaceDir));
    onChange();
    return result;
  });
}

module.exports = { loadFrom, open, openRecent, save, exportArchive, importArchive, isArchive, list, available, clearRecents, rememberPaper, setOnChange, forget,
  setPathResolver, setFocus, clearFocus, workspaceItemChanged, visibleFor, readState, updateState, stateFile, currentFolder, tabProject, migrateAll, EXT };
