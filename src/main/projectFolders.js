// src/main/projectFolders.js — 폴더로 된 PDF 프로젝트. electron 미의존(단위 테스트 가능).
//
//   <작업 폴더>/<하위 폴더>/<이름>.wcproj/      바깥 폴더. 트리·최근 목록·읽기 상태가 쓰는 "프로젝트 경로"다.
//     project.wcproj                           실제 프로젝트 파일(상대 경로로 아래 stash를 가리킨다)
//     stash/<sourceHash>/…                     이 프로젝트만의 논문 자료(원본·번역·ai·annotations·explanation·내부 스냅샷)
//
// 지키는 것:
//  - 프로젝트 폴더는 자기 완결이다. 자료는 복사해 들이고, 공용 stash나 다른 프로젝트의 경로를 적어 두지 않는다.
//    같은 논문을 다시 프로젝트로 만들면 메모·요약·파일이 서로 독립된 사본이 된다.
//  - 실제 폴더만 다룬다(심볼릭 링크·숨김 경로·앱 전용 폴더는 프로젝트로 보지 않는다).
//  - 새 폴더는 숨김 임시 폴더에 다 만든 뒤 한 번의 rename으로 올린다. 반쯤 만든 프로젝트는 보이지 않는다.
//  - 낱개 .wcproj를 폴더로 바꿀 때는 먼저 <작업 폴더>/.wcompare-backups 에 원본을 그대로 남기고,
//    공용 stash는 읽기만 한다(지우거나 고치지 않는다). 실패하면 낱개 파일을 제자리에 되돌린다.
//  - 변환은 작업 폴더당 하나씩만 돈다(.wcompare-backups/.lock). 다른 창·다른 Mac이 변환 중이면 기다리게 한다.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { serialize, parse, MAX_BYTES } = require('./projectFile');
const paperProjects = require('./paperProjects');
const workspaceProjects = require('./workspaceProjects');

const EXT = '.wcproj';
const INNER = 'project.wcproj';
const STASH = 'stash';
const BACKUPS = '.wcompare-backups';
const HASH = /^[a-f0-9]{64}$/;
const RESERVED_TOP = new Set(['stash', 'project-import-backups']);
const MAX_SCAN = 200;
const MAX_DEPTH = 32;
const MAX_TREE_DEPTH = 24;
const MAX_MIGRATE = 5000;
const STALE_LOCK_MS = 30 * 60 * 1000;

const lstat = (file) => { try { return fs.lstatSync(file); } catch { return null; } };
const isFile = file => !!lstat(file)?.isFile();
const isDir = file => !!lstat(file)?.isDirectory();
const within = (base, target) => {
  const relative = path.relative(base, target);
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) ? relative : null;
};
const reservedTop = name => RESERVED_TOP.has(String(name).normalize('NFC').toLowerCase());

function digest(file) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(1 << 20);
  const handle = fs.openSync(file, 'r');
  try {
    for (let size; (size = fs.readSync(handle, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, size));
  } finally { fs.closeSync(handle); }
  return hash.digest('hex');
}

function realRoot(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new Error('작업 폴더 경로가 올바르지 않습니다.');
  return paperProjects.workspaceRoot(root);
}

// 있는 데까지만 realpath로 바꾼다(아직 없는 파일의 경로도 같은 기준으로 비교하기 위해).
function realish(file) {
  let current = path.resolve(file);
  const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(current), ...rest); } catch { /* 한 단계 위에서 다시 */ }
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(file);
    rest.unshift(path.basename(current));
    current = parent;
  }
}

function isFolder(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  const name = path.basename(file);
  if (name.startsWith('.') || !name.toLowerCase().endsWith(EXT)) return false;
  return isDir(file) && isFile(path.join(file, INNER));
}

// 폴더 프로젝트면 안쪽 프로젝트 파일, 아니면(낱개 .wcproj 등) 받은 값 그대로.
function manifest(file) {
  return isFolder(file) ? path.join(path.resolve(file), INNER) : file;
}

// file을 품은(또는 file 자신인) 프로젝트 폴더의 절대경로. 작업 폴더 밖·숨김 경로·앱 전용 폴더·링크는 null.
function containing(root, file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
  let base;
  try { base = realRoot(root); } catch { return null; }
  const relative = within(base, realish(file));
  if (!relative) return null;
  const parts = relative.split(path.sep);
  if (reservedTop(parts[0])) return null;
  let current = base;
  for (const part of parts) {
    if (part.startsWith('.')) return null;
    current = path.join(current, part);
    if (part.toLowerCase().endsWith(EXT)) return isFolder(current) ? current : null;
    if (!isDir(current)) return null;
  }
  return null;
}

// ── 복사 ──

function copyExact(from, to) {
  fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  const stat = fs.statSync(from);
  if (fs.statSync(to).size !== stat.size) throw new Error(`복사한 파일을 검증하지 못했습니다: ${path.basename(from)}`);
  try { fs.utimesSync(to, stat.atime, stat.mtime); } catch { /* 시간 보존은 선택 사항 */ }
}

// 실제 파일과 폴더만 복사한다. 링크는 따라가지 않고, 쓰다 만 임시 파일은 가져오지 않는다.
function copyTree(source, destination, depth = 0) {
  if (depth > MAX_TREE_DEPTH) throw new Error('논문 자료 폴더가 너무 깊습니다.');
  fs.mkdirSync(destination);
  for (const name of fs.readdirSync(source).sort()) {
    if (name.endsWith('.tmp') || name === '.DS_Store' || name.startsWith('.work-') || name.startsWith('.units-')) continue; // .work-·.units-: 만들다 만 작업 폴더
    const from = path.join(source, name);
    const stat = lstat(from);
    if (stat?.isDirectory()) copyTree(from, path.join(destination, name), depth + 1);
    else if (stat?.isFile()) copyExact(from, path.join(destination, name));
  }
}

// '<어딘가>/stash/<hash>/original|translation/<파일>'이고 그 논문 폴더가 온전하면 그 위치를 돌려준다.
function stashHome(real) {
  const parts = real.split(path.sep);
  const [stash, hash, kind] = parts.slice(-4);
  if (parts.length < 5 || stash !== STASH || !HASH.test(hash) || !['original', 'translation'].includes(kind)) return null;
  const root = parts.slice(0, -2).join(path.sep);
  const found = paperProjects.read(root);
  return found && found.data.sourceHash === hash ? { root, hash, rest: parts.slice(-2) } : null;
}

// 프로젝트가 가리키는 PDF 하나를 임시 폴더의 stash로 들인다. 바깥 폴더 기준 경로 조각을 돌려준다.
function adopt(staging, file) {
  if (!file) return null;
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('프로젝트의 파일 경로가 올바르지 않습니다.');
  const missing = new Error(`프로젝트 자료를 찾을 수 없습니다: ${path.basename(file)}`);
  let real;
  try { real = fs.realpathSync(file); } catch { throw missing; }
  if (!fs.statSync(real).isFile()) throw missing;
  if (!/\.pdf$/i.test(real)) throw new Error('PDF가 아닌 파일은 프로젝트 폴더에 담을 수 없습니다.');
  const home = stashHome(real);
  if (home) {
    // 이미 관리되는 논문: 메모·요약·해설까지 논문 폴더를 통째로 복사한다(원래 자리는 읽기만 한다).
    const target = path.join(staging, STASH, home.hash);
    if (!lstat(target)) copyTree(home.root, target);
    if (!isFile(path.join(target, ...home.rest))) throw missing;
    return [STASH, home.hash, ...home.rest];
  }
  const paper = paperProjects.ensureIn(staging, real, null); // 예전 로컬 캐시는 나중에 열 때 가져온다
  return path.relative(staging, paperProjects.storedPath(paper)).split(path.sep);
}

// 임시 폴더에 들인 논문 하나를 최종 위치(outer) 기준으로 정리한다: 원본 검증, 남의 프로젝트 경로 제거, 내부 스냅샷.
function settle(base, staging, outer, hash) {
  const root = path.join(staging, STASH, hash);
  const paper = paperProjects.read(root);
  if (!paper || paper.data.sourceHash !== hash || !isFile(paper.source)) throw new Error('논문 자료가 온전하지 않아 프로젝트 폴더를 만들지 못했습니다.');
  if (digest(paper.source) !== hash) throw new Error('프로젝트 원본의 내용이 변경되었습니다.');
  const foreign = alias => !!containing(base, alias); // 다른 프로젝트 폴더 안의 경로는 적어 두지 않는다
  const data = { ...paper.data,
    aliases: paper.data.aliases.filter(alias => !foreign(alias)),
    translationAliases: paper.data.translationAliases.filter(alias => !foreign(alias)) };
  fs.writeFileSync(path.join(root, 'project.json'), `${JSON.stringify(data, null, 2)}\n`);
  const final = file => path.join(outer, path.relative(staging, file));
  let previous = {};
  try { previous = parse(fs.readFileSync(paper.projectFile, 'utf8'), paper.projectFile); } catch { /* 스냅샷이 없으면 기본값 */ }
  fs.writeFileSync(paper.projectFile, serialize({
    mode: 'pdf', files: { left: final(paper.source), right: isFile(paper.translation) ? final(paper.translation) : null },
    view: previous.view, markers: previous.markers,
  }, final(paper.projectFile)));
}

// snapshot(절대경로 PDF)을 parent 안의 숨김 임시 폴더에 완성된 프로젝트 폴더로 만든다. outer는 최종 위치다.
function stage(base, parent, snapshot, outer) {
  const staging = path.join(parent, `.wcproj-${crypto.randomUUID()}.tmp`);
  fs.mkdirSync(staging);
  try {
    fs.mkdirSync(path.join(staging, STASH));
    const files = {};
    for (const side of ['left', 'right']) {
      const parts = adopt(staging, snapshot.files[side]);
      files[side] = parts ? path.join(outer, ...parts) : null;
    }
    for (const hash of fs.readdirSync(path.join(staging, STASH)).filter(name => HASH.test(name))) settle(base, staging, outer, hash);
    fs.writeFileSync(path.join(staging, INNER), serialize({
      mode: 'pdf', files, view: snapshot.view, markers: snapshot.markers,
      ...(snapshot.managedMarkers && { managedMarkers: true }),
    }, path.join(outer, INNER)), { flag: 'wx' });
    return staging;
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true }); // 우리가 만든 임시 폴더만 치운다
    throw error;
  }
}

function snapshotFiles(snapshot) {
  const pathOf = entry => (typeof entry === 'string' ? entry : entry?.path) || null;
  const files = { left: pathOf(snapshot?.files?.left), right: pathOf(snapshot?.files?.right) };
  if (!files.left || [files.left, files.right].some(file => file && (typeof file !== 'string' || !path.isAbsolute(file)))) {
    throw new Error('프로젝트의 파일 경로가 올바르지 않습니다.');
  }
  return files;
}

// 새 프로젝트 폴더를 relDir에 만든다. 이름이 겹치면 ' 2', ' 3'…을 붙인다. 바깥 폴더의 절대경로를 돌려준다.
function create(root, relDir, name, snapshot) {
  const base = realRoot(root);
  const files = snapshotFiles(snapshot);
  const parent = workspaceProjects.locateDir(base, relDir);
  if (containing(base, parent)) throw new Error('프로젝트 폴더 안에는 프로젝트를 만들 수 없습니다.');
  const preferred = typeof name === 'string' ? name.replace(/\.wcproj$/i, '') : '';
  const stem = workspaceProjects.safeStem(preferred, workspaceProjects.defaultName(path.basename(files.left)));
  let outer = null;
  for (let n = 1; n <= 999 && !outer; n += 1) {
    const candidate = path.join(parent, `${n === 1 ? stem : `${stem} ${n}`}${EXT}`);
    // 비재귀 mkdir로 이름을 선점한다(이미 있으면 EEXIST — 남의 항목은 건드리지 않는다).
    try { fs.mkdirSync(candidate); outer = candidate; } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  if (!outer) throw new Error('같은 이름의 프로젝트가 너무 많습니다.');
  let staging = null;
  try {
    staging = stage(base, parent, { ...snapshot, files }, outer);
    fs.renameSync(staging, outer); // 선점해 둔 빈 폴더 위로만 올라간다
    return outer;
  } catch (error) {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
    try { fs.rmdirSync(outer); } catch { /* 비어 있지 않으면 건드리지 않는다 */ }
    throw error;
  }
}

// ── 변환 잠금·백업 ──

const held = new Set();

function withLock(base, work) {
  const lock = path.join(paperProjects.makeDirectory(path.join(base, BACKUPS)), '.lock');
  if (held.has(lock)) return work();
  const owner = path.join(lock, 'owner.json');
  let mine = false;
  for (let attempt = 0; attempt < 2 && !mine; attempt += 1) {
    try { fs.mkdirSync(lock); mine = true; } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (mine) break;
    const stat = lstat(lock);
    if (!stat?.isDirectory() || Date.now() - stat.mtimeMs < STALE_LOCK_MS) break;
    fs.rmSync(owner, { force: true }); // 오래 방치된 잠금(중단된 변환)만 푼다
    try { fs.rmdirSync(lock); } catch { break; }
  }
  if (!mine) throw new Error('다른 창이나 다른 Mac에서 프로젝트를 폴더로 바꾸는 중입니다. 잠시 뒤 다시 시도해 주세요.');
  held.add(lock);
  try {
    fs.writeFileSync(owner, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`);
    return work();
  } finally {
    held.delete(lock);
    fs.rmSync(owner, { force: true });
    try { fs.rmdirSync(lock); } catch { /* 다음 실행이 오래된 잠금으로 정리한다 */ }
  }
}

function stamp() {
  const now = new Date();
  const pad = value => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

// 낱개 .wcproj의 내용을 그대로 남긴다: .wcompare-backups/<시각>-<id>/files/<작업 폴더 기준 경로> + backup.json.
function backup(base, session, relative, content) {
  if (!session.dir) {
    session.dir = path.join(paperProjects.makeDirectory(path.join(base, BACKUPS)), `${stamp()}-${crypto.randomUUID().slice(0, 8)}`);
    fs.mkdirSync(session.dir);
    session.entries = [];
  }
  const target = path.join(session.dir, 'files', relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, { flag: 'wx' });
  if (!fs.readFileSync(target).equals(content)) throw new Error('프로젝트 백업을 검증하지 못했습니다.');
  session.entries.push({ path: relative.split(path.sep).join('/'), sha256: crypto.createHash('sha256').update(content).digest('hex') });
  fs.writeFileSync(path.join(session.dir, 'backup.json'), `${JSON.stringify({
    format: 'wcompare-project-backup', version: 1, createdAt: new Date().toISOString(),
    note: 'files/ 아래의 .wcproj는 폴더로 바꾸기 전의 원본입니다. 같은 이름의 프로젝트 폴더를 치우고 제자리에 복사하면 예전 상태로 돌아갑니다(공용 stash는 그대로 있습니다).',
    projects: session.entries,
  }, null, 2)}\n`);
  return session.dir;
}

// 작업 폴더 안의 낱개 PDF 프로젝트를 같은 경로의 프로젝트 폴더로 바꾼다. 바깥 경로(= 받은 경로)를 돌려준다.
//  - 이미 폴더면 그대로, 폴더 안의 파일이면 그 폴더를 돌려준다.
//  - 비교(diff) 프로젝트, 작업 폴더 밖·숨김·앱 전용 폴더의 파일, 읽을 수 없는 파일은 손대지 않고 받은 값을 돌려준다.
//  - 가리키는 PDF가 없으면 아무것도 바꾸지 않고 오류를 던진다.
function upgrade(root, file, options = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return file;
  const resolved = path.resolve(file);
  if (isFolder(resolved)) return resolved;
  let base;
  try { base = realRoot(root); } catch { return file; }
  const enclosing = containing(base, resolved);
  if (enclosing) return enclosing;
  if (!isFile(resolved) || !resolved.toLowerCase().endsWith(EXT)) return file;
  let parent;
  try { parent = fs.realpathSync(path.dirname(resolved)); } catch { return file; }
  const actual = path.join(parent, path.basename(resolved));
  const relative = within(base, actual);
  if (!relative) return file;
  const parts = relative.split(path.sep);
  if (parts.some(part => part.startsWith('.') || part.includes('\0')) || reservedTop(parts[0])) return file;
  if (parts.slice(0, -1).some(part => /\.(wcproj|wcbundle)$/i.test(part))) return file;

  const read = () => {
    const stat = lstat(actual);
    if (!stat?.isFile() || stat.size > MAX_BYTES) return null;
    const content = fs.readFileSync(actual);
    try { return { stat, content, project: parse(content.toString('utf8'), actual) }; } catch { return null; }
  };
  const supported = ({ project }) => project.mode === 'pdf' && project.files.left
    && [project.files.left, project.files.right].every(entry => !entry || /\.pdf$/i.test(entry.path));
  const first = read();
  if (!first || !supported(first)) return file;
  for (const entry of [first.project.files.left, first.project.files.right]) {
    if (entry?.missing) throw new Error(`프로젝트 자료를 찾을 수 없어 폴더로 바꾸지 못했습니다: ${path.basename(entry.path)}`);
  }

  return withLock(base, () => {
    if (isFolder(actual)) return resolved; // 기다리는 사이 다른 쪽이 먼저 바꿨다
    const current = read();
    if (!current || !supported(current)) return file;
    const { project, content } = current;
    const staging = stage(base, parent, {
      files: { left: project.files.left.path, right: project.files.right?.path || null },
      view: project.view, markers: project.markers, managedMarkers: project.managedMarkers,
    }, actual);
    const parked = path.join(parent, `.wcproj-${crypto.randomUUID()}.legacy`);
    let moved = false;
    try {
      const now = lstat(actual);
      if (!now?.isFile() || now.ino !== current.stat.ino || now.mtimeMs !== current.stat.mtimeMs || now.size !== current.stat.size) {
        throw new Error('프로젝트 파일이 바뀌었습니다. 다시 시도해 주세요.');
      }
      backup(base, options.session || {}, relative, content);
      fs.renameSync(actual, parked);
      moved = true;
      fs.renameSync(staging, actual);
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      if (moved) {
        if (!lstat(actual)) fs.renameSync(parked, actual); // 낱개 파일을 제자리에 되돌린다
        else if (isFolder(actual)) { fs.rmSync(parked, { force: true }); return resolved; } // 같은 변환이 동기화로 먼저 도착했다
        // 그 밖의 경우 숨김 파일(.wcproj-….legacy)과 백업이 남는다.
      }
      throw error;
    }
    fs.rmSync(parked, { force: true }); // 같은 내용이 백업에 검증되어 있다
    return resolved;
  });
}

// 작업 폴더 전체의 낱개 PDF 프로젝트를 한꺼번에 폴더로 바꾼다. 하나가 실패해도 나머지는 계속한다.
function migrateAll(root) {
  const base = realRoot(root);
  const result = { converted: 0, already: 0, skipped: 0, failed: 0, projects: [], errors: [], backup: null, truncated: false };
  return withLock(base, () => {
    const session = {};
    const lock = path.join(base, BACKUPS, '.lock');
    let seen = 0;
    const walk = (dir, relative, depth) => {
      let dirents;
      try { dirents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const dirent of dirents.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const { name } = dirent;
        if (name.startsWith('.') || name.includes('\0') || dirent.isSymbolicLink() || (!depth && reservedTop(name))) continue;
        const target = path.join(dir, name);
        const rel = relative ? `${relative}/${name}` : name;
        const stat = lstat(target);
        const project = name.toLowerCase().endsWith(EXT);
        if (stat?.isDirectory()) {
          if (project) { if (isFolder(target)) result.already += 1; continue; }
          if (!/\.wcbundle$/i.test(name) && depth < MAX_DEPTH) walk(target, rel, depth + 1);
          continue;
        }
        if (!stat?.isFile() || !project) continue;
        if (seen >= MAX_MIGRATE) { result.truncated = true; return; }
        seen += 1;
        try {
          if (isFolder(upgrade(base, target, { session }))) { result.converted += 1; result.projects.push(rel); }
          else result.skipped += 1;
        } catch (error) {
          result.failed += 1;
          result.errors.push({ path: rel, reason: error.code ? `변환하지 못했습니다 (${error.code}).` : error.message });
        }
        try { const now = new Date(); fs.utimesSync(lock, now, now); } catch { /* 잠금 갱신은 선택 사항 */ }
      }
    };
    walk(base, '', 0);
    result.backup = session.dir || null;
    return result;
  });
}

// ── 찾기 ──

function foldersIn(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter(name => !name.startsWith('.') && name.toLowerCase().endsWith(EXT)).sort().slice(0, MAX_SCAN)
    .map(name => path.join(dir, name)).filter(isFolder);
}

// 왼쪽이 이 논문의 원본이고 오른쪽이 비었거나 이 논문의 번역인 프로젝트(workspaceProjects.ensureProject와 같은 기준).
function sameProject(project, hash) {
  const left = workspaceProjects.stashRef(project.files.left?.path);
  const right = workspaceProjects.stashRef(project.files.right?.path);
  return project.mode === 'pdf' && left?.hash === hash && left.kind === 'original'
    && (!project.files.right || (right?.hash === hash && right.kind === 'translation'));
}

// 폴더 프로젝트의 비어 있거나 사라진 연결만 그 폴더 자신의 자료로 채운다. 새 번역은 복사해 들인다.
function fill(outer, project, hash, translation) {
  const mine = paperProjects.read(path.join(outer, STASH, hash));
  if (!mine) return;
  if (translation && path.resolve(translation) !== mine.translation && !lstat(mine.translation)) {
    fs.mkdirSync(path.dirname(mine.translation), { recursive: true });
    const temporary = `${mine.translation}.${crypto.randomUUID()}.tmp`;
    try {
      copyExact(translation, temporary);
      if (!lstat(mine.translation)) fs.renameSync(temporary, mine.translation);
    } finally { fs.rmSync(temporary, { force: true }); }
    paperProjects.savedSnapshot(mine);
  }
  const { left, right } = project.files;
  const files = {
    left: left.missing && isFile(mine.source) ? mine.source : left.path,
    right: (!right || right.missing) && isFile(mine.translation) ? mine.translation : right?.path || null,
  };
  if (files.left === left.path && files.right === (right?.path || null)) return;
  const inner = path.join(outer, INNER);
  const temporary = path.join(outer, `.wcproj-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, serialize({ mode: project.mode, files, view: project.view, markers: project.markers,
      managedMarkers: project.managedMarkers }, inner), { flag: 'wx' });
    fs.renameSync(temporary, inner);
  } finally { fs.rmSync(temporary, { force: true }); }
}

// 논문(paperProjects.ensure 결과)의 프로젝트 폴더를 relDir에서 찾거나 만든다. 바깥 폴더의 절대경로를 돌려준다.
// 같은 논문의 낱개 프로젝트가 있으면 그것을 폴더로 바꾼다(바꾸지 못하면 낱개 파일 경로를 그대로 돌려준다).
// options: { name?: 새로 만들 때 쓸 이름, fill?: false면 기존 프로젝트의 파일 연결을 고치지 않는다 }
function ensure(root, relDir, paper, options = {}) {
  const hash = paper?.data?.sourceHash;
  if (!HASH.test(hash || '') || typeof paper.source !== 'string' || !path.isAbsolute(paper.source)) {
    throw new Error('논문 프로젝트 정보가 올바르지 않습니다.');
  }
  const base = realRoot(root);
  const dir = workspaceProjects.locateDir(base, relDir);
  const translation = typeof paper.translation === 'string' && isFile(paper.translation) ? paper.translation : null;

  for (const outer of foldersIn(dir)) {
    const project = workspaceProjects.readProject(outer);
    if (!project || !sameProject(project, hash)) continue;
    if (options.fill !== false) fill(outer, project, hash, translation);
    return outer;
  }
  const legacy = workspaceProjects.projectsIn(dir).find(project => sameProject(project, hash));
  if (legacy) {
    try { return upgrade(base, legacy.projectPath); } catch { return legacy.projectPath; }
  }
  const initial = (typeof paper.projectFile === 'string' && workspaceProjects.readProject(paper.projectFile)) || {};
  return create(base, relDir, options.name ? workspaceProjects.safeStem(options.name) : workspaceProjects.defaultName(paper.data.name), {
    mode: 'pdf', files: { left: paper.source, right: translation },
    view: initial.view, markers: initial.markers, managedMarkers: true,
  });
}

// 프로젝트 폴더(outer) 안에서 file에 해당하는 논문을 찾는다. file은 폴더 안의 PDF일 수도, 예전 보관 경로나
// 아직 들여오지 않은 바깥 PDF일 수도 있다. 해시(보관 경로·내용) → 별칭 → 이름(파일이 없을 때만) 순으로 맞춘다.
// 찾으면 { …paperProjects.read 결과, document: 'original' | 'translation' }, 아니면 null.
function paper(root, outer, file) {
  if (typeof outer !== 'string' || !path.isAbsolute(outer) || typeof file !== 'string' || !path.isAbsolute(file)) return null;
  let base;
  try { base = realRoot(root); } catch { return null; }
  const folder = containing(base, outer);
  if (!folder || folder !== realish(outer)) return null;
  const stash = path.join(folder, STASH);
  if (!isDir(stash)) return null;
  const target = realish(file);
  const as = (found, document) => ({ ...found, document });

  if (within(stash, target)) {
    const found = paperProjects.managed(folder, target);
    if (found && target === found.source) return as(found, 'original');
    if (found && target === found.translation) return as(found, 'translation');
    return null;
  }
  const papers = fs.readdirSync(stash).filter(name => HASH.test(name) && isDir(path.join(stash, name))).sort().slice(0, MAX_SCAN)
    .map(name => paperProjects.read(path.join(stash, name))).filter(found => found && found.root.endsWith(found.data.sourceHash));

  const ref = workspaceProjects.stashRef(target);
  if (ref) {
    const found = papers.find(candidate => candidate.data.sourceHash === ref.hash);
    return found ? as(found, ref.kind) : null;
  }
  const names = [path.resolve(file), target];
  for (const found of papers) {
    if (found.data.aliases.some(alias => names.includes(alias))) return as(found, 'original');
    if (found.data.translationAliases.some(alias => names.includes(alias))) return as(found, 'translation');
  }
  const stat = lstat(target);
  if (stat?.isFile()) {
    let sum = null;
    const same = (other) => {
      const size = lstat(other)?.size;
      if (size !== stat.size) return false;
      sum ||= digest(target);
      return digest(other) === sum;
    };
    for (const found of papers) {
      if (same(found.source)) return as(found, 'original');
      if (isFile(found.translation) && same(found.translation)) return as(found, 'translation');
    }
    return null; // 내용이 다른 파일은 이름이 같아도 다른 논문이다
  }
  const name = path.basename(target).normalize('NFC');
  const originals = papers.filter(found => found.data.name.normalize('NFC') === name);
  if (originals.length === 1) return as(originals[0], 'original');
  const translations = papers.filter(found => path.basename(found.translation).normalize('NFC') === name);
  return translations.length === 1 ? as(translations[0], 'translation') : null;
}

module.exports = { INNER, BACKUPS, isFolder, manifest, containing, upgrade, migrateAll, create, ensure, paper };
