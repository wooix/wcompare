// src/main/workspace.js — 작업 폴더(왼쪽 파일 트리)의 파일 시스템 계층. electron 미의존(단위 테스트 가능).
//
// 신뢰 경계: 렌더러는 절대경로를 만들지 않는다. 루트 기준 상대경로('a/b/c.pdf', 루트는 '')만 보내고,
// 실제 경로는 여기 locate()가 루트 아래로만 만들어 낸다. 지키는 규칙은 넷이다.
//  1) 조각 검사 — 빈 조각, '.'으로 시작하는 조각('.', '..', 숨김 파일), NUL, 구분자를 거부한다.
//  2) 심볼릭 링크 거부 — 조각마다 lstat으로 확인해, 링크를 타고 루트 밖으로 나가는 길을 막는다.
//  3) 마지막에 realpath가 루트 안인지 다시 확인한다(대소문자 무시 볼륨·경합 대비 이중 확인).
//  4) 쓰기는 "덮어쓰지 않는" 원자 연산만 쓴다(mkdir 비재귀, link/COPYFILE_EXCL).
//
// OS 수준 동기화(iCloud·Dropbox·Syncthing 등) 대비:
//  - 점(.)으로 시작하는 이름은 목록·감시·열기에서 전부 무시한다. 동기화 도구의 임시 파일과
//    iCloud 자리표시자(.name.pdf.icloud), .DS_Store, 그리고 우리 자신의 가져오기 임시 파일이 여기 걸린다.
//  - 가져오기는 숨김 임시 파일에 다 쓴 뒤 최종 이름으로 올린다 → 반쯤 복사된 PDF가 동기화되지 않는다.
//  - 새 이름은 다른 OS에서도 유효한 문자만 허용한다(동기화 상대가 Windows일 수 있다).
//  - 앱은 작업 폴더에 상태 파일을 두지 않는다. 폴더 내용이 곧 전부다.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { documentType, viewExtensions } = require('../shared/documentTypes');

// 볼 수 있는 문서(PDF·PowerPoint)는 트리에서 모두 'pdf' 종류로 다룬다 — 열기·이동·삭제 규칙이 같다.
// 실제 형식은 documentType(이름)으로 구분하고, PowerPoint 항목에는 type: 'powerpoint'를 붙여 알린다.
const EXT_KINDS = {
  ...Object.fromEntries(viewExtensions.map(ext => [`.${ext}`, 'pdf'])),
  '.wcbundle': 'bundle',
  '.wcproj': 'project',
};
const MAX_NATIVE_SCAN = 20; // 보관 원본 폴더 하나에서 확인하는 PowerPoint 원본 상한
const MAX_ZIP_DIRECTORY = 8 * 1024 * 1024; // .pptx 목차(central directory)를 읽는 상한
const MAX_ENTRIES = 2000; // 폴더 하나에서 렌더러로 보내는 항목 상한
const MAX_DEPTH = 32;
const MAX_IMPORT = 200;
const MAX_NAME_BYTES = 200;
const MAX_COVER_SCAN = 200; // 폴더 하나에서 "덮인 PDF" 판정을 위해 읽어 보는 .wcproj 상한
const MAX_PROJECT_BYTES = 2 * 1024 * 1024;
const PROJECT_READS = 8; // 한 번에 읽는 .wcproj 수(수백 개를 동시에 통째로 읽지 않는다)

const collator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });

const inside = (root, target) =>
  target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

function real(p) {
  try { return fs.realpathSync.native(path.resolve(p)); }
  catch { return path.resolve(p); }
}

// 두 폴더가 같거나 한쪽이 다른 쪽을 품는가.
function overlaps(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ra = real(a);
  const rb = real(b);
  return inside(ra, rb) || inside(rb, ra);
}

// 폴더형 프로젝트(<이름>.wcproj 폴더) 안의 실제 프로젝트 파일. 폴더 밖에서는 폴더 전체가 프로젝트 한 줄이다.
const PROJECT_MANIFEST = 'project.wcproj';

// 이름으로 종류를 정한다. 폴더는 .wcbundle(패키지)과 .wcproj(폴더형 프로젝트)만 잎으로 보고 나머지는 폴더다.
// 잎 폴더는 locate 계열이 지나가지 않으므로 그 안의 파일(프로젝트 파일·stash)은 어떤 API로도 드러나지 않는다.
function kindOf(name, isDirectory) {
  const kind = EXT_KINDS[path.extname(name).toLowerCase()];
  if (isDirectory) return kind === 'bundle' || kind === 'project' ? kind : 'dir';
  return kind || null;
}

// 폴더형 프로젝트의 프로젝트 파일 경로. 링크가 아닌 일반 파일일 때만 돌려준다.
function folderManifest(dir) {
  const file = path.join(dir, PROJECT_MANIFEST);
  try { return fs.lstatSync(file).isFile() ? file : null; } catch { return null; }
}

const hidden = name => !name || name.startsWith('.') || name.includes('\0') || name === 'Icon\r';

// 루트 바로 아래의 앱 전용 폴더. 논문 자료(stash/<해시>)와 가져오기 백업이 들어 있어
// 트리·생성·감시·열기·Finder 표시 어디에서도 다루지 않는다(대소문자 무시 볼륨 대비 소문자 비교).
const RESERVED_TOP = new Set(['stash', 'project-import-backups']);
const reserved = name => typeof name === 'string' && RESERVED_TOP.has(name.normalize('NFC').toLowerCase());

function segments(rel) {
  if (rel === '' || rel === undefined || rel === null) return [];
  if (typeof rel !== 'string' || rel.length > 4096) throw new Error('경로가 올바르지 않습니다.');
  const parts = rel.split('/');
  if (parts.length > MAX_DEPTH) throw new Error('폴더가 너무 깊습니다.');
  for (const part of parts) {
    if (hidden(part) || part.includes(path.sep)) throw new Error('경로가 올바르지 않습니다.');
  }
  if (reserved(parts[0])) throw new Error('앱이 관리하는 폴더는 여기서 열 수 없습니다.');
  return parts;
}

// 설정된 작업 폴더를 실제 루트(realpath)로 바꾼다. 없으면 마지막 한 단계만 만든다 —
// 기본값(~/Documents/wcompare)은 이렇게 생기고, 분리된 외장 디스크처럼 상위가 사라진 경로는
// 엉뚱한 곳에 폴더를 새로 파지 않고 오류로 알린다.
function openRoot(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('작업 폴더 경로가 올바르지 않습니다.');
  try { fs.mkdirSync(dir); } catch (error) {
    if (error.code === 'ENOENT') throw new Error('작업 폴더를 찾을 수 없습니다. 디스크 연결을 확인하거나 폴더를 다시 선택해 주세요.');
    if (error.code !== 'EEXIST') throw new Error(`작업 폴더를 열 수 없습니다 (${error.code || error.message}).`);
  }
  let root;
  try {
    root = fs.realpathSync.native(dir);
    if (!fs.statSync(root).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new Error('작업 폴더를 열 수 없습니다. 폴더를 다시 선택해 주세요.');
  }
  return root;
}

// 사용자가 dialog로 고른 폴더가 작업 폴더로 쓸 만한지 확인하고 realpath를 돌려준다.
function validateRoot(candidate, { storageDir, home = os.homedir() } = {}) {
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate)) throw new Error('작업 폴더 경로가 올바르지 않습니다.');
  let root;
  try { root = fs.realpathSync.native(candidate); } catch { throw new Error('선택한 폴더를 찾을 수 없습니다.'); }
  if (!fs.statSync(root).isDirectory()) throw new Error('폴더를 선택해 주세요.');
  const realHome = real(home);
  // 홈 폴더 자체나 그 상위(/, /Users)는 통째로 감시·노출하기에 너무 넓다.
  if (inside(root, realHome)) throw new Error('홈 폴더나 그 상위 폴더는 작업 폴더로 쓸 수 없습니다. 하위 폴더를 선택해 주세요.');
  const library = path.join(realHome, 'Library');
  const cloud = [path.join(library, 'Mobile Documents', 'com~apple~CloudDocs'), path.join(library, 'CloudStorage')];
  if (inside(library, root) && !cloud.some(base => root !== base && inside(base, root))) {
    throw new Error('라이브러리 안에서는 클라우드 드라이브의 하위 폴더를 선택해 주세요.');
  }
  if (root.split(path.sep).some(part => part.startsWith('.'))) throw new Error('숨김 폴더는 작업 폴더로 쓸 수 없습니다.');
  if (storageDir && overlaps(root, storageDir)) {
    throw new Error('작업 폴더는 보관 폴더와 겹칠 수 없습니다. 다른 폴더를 선택해 주세요.');
  }
  try { fs.accessSync(root, fs.constants.R_OK | fs.constants.W_OK); }
  catch { throw new Error('선택한 폴더를 읽거나 쓸 권한이 없습니다.'); }
  try { fs.readdirSync(root); } catch { throw new Error('선택한 폴더의 내용을 읽을 수 없습니다.'); }
  return root;
}

// 루트 기준 상대경로 → 검증된 절대경로. root는 openRoot()가 돌려준 realpath여야 한다.
function locate(root, rel) {
  const parts = segments(rel);
  let abs = root;
  let stat = null;
  for (let i = 0; i < parts.length; i += 1) {
    abs = path.join(abs, parts[i]);
    try { stat = fs.lstatSync(abs); }
    catch { throw new Error('항목을 찾을 수 없습니다. 목록을 새로 고쳐 주세요.'); }
    if (stat.isSymbolicLink()) throw new Error('심볼릭 링크는 열 수 없습니다.');
    if (i < parts.length - 1 && (!stat.isDirectory() || kindOf(parts[i], true) !== 'dir')) {
      throw new Error('경로가 올바르지 않습니다.');
    }
  }
  if (!parts.length) return { abs: root, stat: fs.statSync(root), parts };
  let resolved;
  try { resolved = fs.realpathSync.native(abs); }
  catch { throw new Error('항목을 찾을 수 없습니다. 목록을 새로 고쳐 주세요.'); }
  if (resolved === root || !inside(root, resolved)) throw new Error('작업 폴더 밖의 경로입니다.');
  return { abs: resolved, stat, parts };
}

function locateDir(root, rel) {
  const found = locate(root, rel);
  if (!found.stat.isDirectory() || (found.parts.length && kindOf(found.parts.at(-1), true) !== 'dir')) {
    throw new Error('폴더가 아닙니다.');
  }
  return found;
}

// 항목이 폴더면 그 폴더, 파일이면 부모 폴더의 상대경로(창별 포커스 폴더 검증용).
function dirRel(root, rel) {
  const { stat, parts } = locate(root, rel);
  const isDir = !parts.length || (stat.isDirectory() && kindOf(parts.at(-1), true) === 'dir');
  return (isDir ? parts : parts.slice(0, -1)).join('/');
}

// 같은 폴더의 .wcproj가 이미 품고 있는 원본 PDF 이름들. PDF를 해시하지 않고, 프로젝트가 가리키는
// 보관 원본(stash/<해시>/original/<이름>)과 이름·크기가 모두 같을 때만 "덮였다"고 본다.
// 확신할 수 없으면(읽기 실패·보관 폴더 밖 경로·크기 불일치) 표시하지 않는다.
// 폴더 한 단계에 보이는 .wcproj를 한 번씩 읽는다(크기 상한, 동시 읽기 PROJECT_READS개). 덮인 PDF 판정과
// 완료 표시가 함께 쓴다. 파싱한 JSON은 버리고 완료 여부와 왼쪽 파일 참조만 남긴다(마커 등은 들고 있지 않는다).
// 완료 표시는 보이는 프로젝트 전부, 덮인 PDF 판정은 앞의 MAX_COVER_SCAN개만 대상으로 한다.
async function readProjects(dir, entries, sizes) {
  const infos = new Map(); // 파일 이름 → { done, left }
  const projects = entries.filter(entry => entry.kind === 'project');
  let next = 0;
  async function worker() {
    while (next < projects.length) {
      const index = next;
      next += 1;
      const { name, folder } = projects[index];
      try {
        // 폴더형 프로젝트는 안쪽 프로젝트 파일을 읽고, 상대경로도 그 폴더를 기준으로 푼다.
        const base = folder ? path.join(dir, name) : dir;
        const file = folder ? path.join(base, PROJECT_MANIFEST) : path.join(dir, name);
        if (folder) {
          const stat = await fsp.lstat(file);
          if (!stat.isFile() || !(stat.size <= MAX_PROJECT_BYTES)) continue;
        } else if (!(sizes.get(name) <= MAX_PROJECT_BYTES)) continue;
        const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
        if (raw?.format !== 'wcompare-project') continue;
        const info = { done: raw.view?.done === true, left: null };
        const left = index < MAX_COVER_SCAN && raw.mode === 'pdf' ? raw.files?.left : null;
        if (left && typeof left === 'object') {
          info.left = {
            rel: typeof left.rel === 'string' ? left.rel : null,
            abs: typeof left.abs === 'string' ? left.abs : null,
            base,
            folder: folder === true,
          };
        }
        infos.set(name, info);
      } catch { /* 읽을 수 없는 프로젝트는 건너뛴다 */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(PROJECT_READS, projects.length) }, worker));
  return infos;
}

async function coveredPdfs(root, dir, entries, raws, sizes) {
  const covered = new Set();
  const pdfs = entries.filter(entry => entry.kind === 'pdf');
  if (!pdfs.length || !raws.size) return covered;
  const shared = path.join(root, 'stash');
  const stored = new Map(); // 원본 이름(NFC) → 보관 원본 크기들
  const remember = (name, size) => {
    const key = name.normalize('NFC');
    if (!stored.has(key)) stored.set(key, new Set());
    stored.get(key).add(size);
  };
  for (const { left } of raws.values()) {
    try {
      if (!left) continue;
      const base = left.base || dir;
      // 폴더형 프로젝트는 자기 폴더의 stash가 먼저다(다른 프로젝트 폴더의 stash는 인정하지 않는다).
      const own = left.folder ? path.join(base, 'stash') : null;
      const candidates = [];
      if (typeof left.rel === 'string' && left.rel) candidates.push(path.resolve(base, left.rel));
      if (typeof left.abs === 'string' && path.isAbsolute(left.abs)) candidates.push(path.resolve(left.abs));
      let found = false;
      for (const candidate of candidates) {
        for (const stash of own ? [own, shared] : [shared]) {
          const parts = path.relative(stash, candidate).split(path.sep);
          if (parts.length !== 3 || !/^[a-f0-9]{64}$/.test(parts[0]) || parts[1] !== 'original') continue;
          const stat = await fsp.lstat(candidate).catch(() => null);
          if (!stat?.isFile()) continue;
          // 폴더 안의 stash는 링크를 거치지 않은 실제 경로여야 한다.
          if (stash === own && await fsp.realpath(candidate).catch(() => null) !== candidate) continue;
          remember(parts[2], stat.size);
          // PowerPoint 논문은 왼쪽이 미리보기 PDF이고, 사용자가 넣은 원본(.pptx·.ppt)은 같은 폴더에 함께 있다.
          const original = path.dirname(candidate);
          const natives = (await fsp.readdir(original).catch(() => []))
            .filter(name => !hidden(name) && documentType(name) === 'powerpoint').slice(0, MAX_NATIVE_SCAN);
          for (const name of natives) {
            const native = await fsp.lstat(path.join(original, name)).catch(() => null);
            if (native?.isFile()) remember(name, native.size);
          }
          found = true;
          break;
        }
        if (found) break;
      }
    } catch { /* 읽을 수 없는 프로젝트는 건너뛴다 */ }
  }
  for (const pdf of pdfs) {
    if (stored.get(pdf.name.normalize('NFC'))?.has(sizes.get(pdf.name))) covered.add(pdf.name);
  }
  return covered;
}

// 폴더 한 단계만 읽는다(지연 로딩 — 하위 폴더는 펼칠 때 다시 부른다).
async function list(root, rel) {
  const { abs, parts } = locateDir(root, rel);
  let dirents;
  try { dirents = await fsp.readdir(abs, { withFileTypes: true }); }
  catch (error) { throw new Error(`폴더를 읽을 수 없습니다 (${error.code || error.message}).`); }
  const entries = [];
  for (const dirent of dirents) {
    const { name } = dirent;
    if (hidden(name) || name.includes('/') || dirent.isSymbolicLink()) continue;
    if (!parts.length && reserved(name)) continue;
    let isDirectory = dirent.isDirectory();
    let isFile = dirent.isFile();
    if (!isDirectory && !isFile) {
      // 일부 네트워크 볼륨은 readdir가 종류를 알려주지 않는다 — lstat으로 직접 확인(링크는 여전히 탈락).
      try {
        const stat = await fsp.lstat(path.join(abs, name));
        isDirectory = stat.isDirectory();
        isFile = stat.isFile();
      } catch { continue; }
      if (!isDirectory && !isFile) continue;
    }
    const kind = kindOf(name, isDirectory);
    // 폴더형 프로젝트는 프로젝트 한 줄로만 보인다(folder: true). 안의 파일은 목록에 싣지 않는다.
    if (!kind) continue;
    if (isDirectory && kind === 'project') entries.push({ name, kind, folder: true });
    else if (isFile && documentType(name) === 'powerpoint') entries.push({ name, kind, type: 'powerpoint' });
    else entries.push({ name, kind });
  }
  entries.sort((a, b) => (a.kind === 'dir' ? 0 : 1) - (b.kind === 'dir' ? 0 : 1) || collator.compare(a.name, b.name));
  const shown = entries.slice(0, MAX_ENTRIES);
  const sizes = new Map();
  await Promise.all(shown.map(async (entry) => {
    try {
      const stat = await fsp.lstat(path.join(abs, entry.name));
      entry.mtimeMs = stat.mtimeMs;
      sizes.set(entry.name, stat.size);
    } catch { entry.mtimeMs = 0; }
  }));
  const raws = await readProjects(abs, shown, sizes);
  const covered = await coveredPdfs(root, abs, shown, raws, sizes).catch(() => new Set());
  for (const entry of shown) {
    if (covered.has(entry.name)) entry.covered = true;
    if (raws.get(entry.name)?.done === true) entry.done = true; // 완료 표시(읽기 상태)
  }
  return {
    rel: parts.join('/'),
    total: entries.length,
    truncated: entries.length > MAX_ENTRIES,
    entries: shown,
  };
}

// 새 폴더 이름. 동기화 상대가 다른 OS여도 깨지지 않는 이름만 받는다.
function newFolderName(raw) {
  if (typeof raw !== 'string') throw new Error('폴더 이름을 입력해 주세요.');
  const name = raw.normalize('NFC').trim();
  if (!name) throw new Error('폴더 이름을 입력해 주세요.');
  if (name.startsWith('.')) throw new Error('폴더 이름은 점(.)으로 시작할 수 없습니다.');
  // eslint-disable-next-line no-control-regex
  if (/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(name)) throw new Error('폴더 이름에 쓸 수 없는 문자가 있습니다 ( \\ / : * ? " < > | ).');
  if (name.endsWith('.')) throw new Error('폴더 이름은 점(.)으로 끝날 수 없습니다.');
  if (Buffer.byteLength(name) > MAX_NAME_BYTES) throw new Error('폴더 이름이 너무 깁니다.');
  if (EXT_KINDS[path.extname(name).toLowerCase()]) {
    throw new Error(`폴더 이름을 ${Object.keys(EXT_KINDS).join('·')}로 끝낼 수 없습니다.`);
  }
  return name;
}

function mkdir(root, rel, rawName) {
  const name = newFolderName(rawName);
  const { abs, parts } = locateDir(root, rel);
  if (parts.length + 1 > MAX_DEPTH) throw new Error('폴더가 너무 깊습니다.');
  if (!parts.length && reserved(name)) throw new Error('앱이 사용하는 이름입니다. 다른 폴더 이름을 입력해 주세요.');
  try { fs.mkdirSync(path.join(abs, name)); } // 비재귀 — 이미 있으면 EEXIST로 실패한다(덮어쓰지 않는다)
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('같은 이름의 항목이 이미 있습니다.');
    throw new Error(`폴더를 만들지 못했습니다 (${error.code || error.message}).`);
  }
  return { name, rel: [...parts, name].join('/') };
}

// PDF는 앞부분에 '%PDF-'가 있어야 한다(규격상 첫 1024바이트 안). 0바이트 자리표시자·동기화 중인 파일도 여기서 걸린다.
async function looksLikePdf(file) {
  let handle;
  try {
    handle = await fsp.open(file, 'r');
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(1024), 0, 1024, 0);
    return buffer.subarray(0, bytesRead).includes('%PDF-');
  } catch { return false; }
  finally { await handle?.close().catch(() => {}); }
}

const OLE_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]); // .ppt (복합 문서)
const ZIP_LOCAL = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const ZIP_END = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

async function readAt(handle, length, position) {
  const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, position);
  return buffer.subarray(0, bytesRead);
}

// PowerPoint 파일의 머리(와 .pptx의 목차)를 확인한다. 확장자와 실제 형식이 다르면 거부한다.
//  - .ppt: OLE 복합 문서 서명으로 시작해야 한다.
//  - .pptx: ZIP으로 시작하고, 파일 끝의 목차에 ppt/presentation.xml이 있어야 한다. 목차는 파일 맨 뒤에 쓰이므로
//    아직 동기화 중인 파일과, 같은 ZIP 꼴의 다른 문서(.docx·.xlsx)가 여기서 걸린다.
//    ZIP64(4GB 이상·항목 65535개 이상)는 목차 위치를 여기서 읽지 않고 머리 서명만으로 받아들인다.
async function looksLikePowerPoint(file) {
  const legacy = path.extname(file).toLowerCase() === '.ppt';
  let handle;
  try {
    handle = await fsp.open(file, 'r');
    const head = await readAt(handle, 8, 0);
    if (legacy) return head.equals(OLE_MAGIC);
    if (!head.subarray(0, 4).equals(ZIP_LOCAL)) return false;
    const { size } = await handle.stat();
    const tailStart = Math.max(0, size - (22 + 0xffff)); // 끝 레코드 22바이트 + 주석 최대 65535바이트
    const tail = await readAt(handle, size - tailStart, tailStart);
    const end = tail.lastIndexOf(ZIP_END);
    if (end < 0 || end + 22 > tail.length) return false;
    const length = tail.readUInt32LE(end + 12);
    const offset = tail.readUInt32LE(end + 16);
    if (offset === 0xffffffff || length === 0xffffffff) return true;
    if (length > MAX_ZIP_DIRECTORY || offset + length > size) return false;
    return (await readAt(handle, length, offset)).includes('ppt/presentation.xml');
  } catch { return false; }
  finally { await handle?.close().catch(() => {}); }
}

// 볼 수 있는 문서의 내용이 확장자가 말하는 형식인지. 지원하지 않는 형식은 false다.
function looksLikeDocument(file) {
  const type = documentType(file);
  return type === 'pdf' ? looksLikePdf(file) : type === 'powerpoint' ? looksLikePowerPoint(file) : Promise.resolve(false);
}

const formatLabel = name => (documentType(name) === 'powerpoint' ? 'PowerPoint' : 'PDF');

// 가져온 파일의 이름. 볼 수 있는 문서는 자기 확장자(소문자)를 그대로 두고 — PowerPoint 뒤에 .pdf를 붙이지 않는다 —
// 그 밖의 이름에는 예전처럼 .pdf를 붙인다.
function importName(base) {
  // eslint-disable-next-line no-control-regex
  const name = base.normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '').trim();
  const ext = path.extname(name);
  const viewable = documentType(name) !== null;
  let stem = (viewable ? name.slice(0, -ext.length) : name).replace(/[. ]+$/, '') || 'document';
  while (Buffer.byteLength(stem) > MAX_NAME_BYTES) stem = stem.slice(0, -1);
  return `${stem}${viewable ? ext.toLowerCase() : '.pdf'}`;
}

const LINK_UNSUPPORTED = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'ENOSYS', 'EMLINK', 'EACCES']);

// 덮어쓰지 않는 복사. 숨김 임시 파일에 전부 쓴 뒤 하드 링크로 최종 이름을 "새로 만들 때만" 올린다
// (link는 대상이 있으면 EEXIST로 실패하므로 확인과 생성 사이에 틈이 없다). 이름이 겹치면 ' 2', ' 3'…을 붙인다.
async function copyUnique(source, dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  const tmp = path.join(dir, `.wcimport-${randomUUID()}.tmp`);
  await fsp.copyFile(source, tmp, fs.constants.COPYFILE_EXCL);
  try {
    for (let n = 1; n <= 999; n += 1) {
      const candidate = n === 1 ? name : `${stem} ${n}${ext}`;
      const dest = path.join(dir, candidate);
      try {
        await fsp.link(tmp, dest);
        return candidate;
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        if (!LINK_UNSUPPORTED.has(error.code)) throw error;
      }
      // 하드 링크가 안 되는 볼륨(exFAT·일부 네트워크 볼륨): 배타 생성 복사로 대신한다.
      try {
        await fsp.copyFile(tmp, dest, fs.constants.COPYFILE_EXCL);
        return candidate;
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        await fsp.rm(dest, { force: true }).catch(() => {}); // 우리가 만들다 만 조각만 치운다
        throw error;
      }
    }
    throw new Error('같은 이름의 파일이 너무 많습니다.');
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
}

// sources는 main이 dialog에서 받은 절대경로 목록이다(렌더러가 넘긴 값이 아니다).
async function importPdfs(root, rel, sources) {
  const { abs, parts } = locateDir(root, rel);
  const copied = [];
  const skipped = [];
  const files = (Array.isArray(sources) ? sources : []).filter(source => typeof source === 'string' && path.isAbsolute(source));
  for (const source of files.slice(0, MAX_IMPORT)) {
    const base = path.basename(source);
    try {
      const stat = await fsp.stat(source);
      if (!stat.isFile() || !documentType(base)) throw new Error('PDF·PowerPoint 파일이 아닙니다.');
      if (!(await looksLikeDocument(source))) throw new Error(`${formatLabel(base)} 형식이 아닙니다.`);
      if (path.dirname(await fsp.realpath(source)) === abs) throw new Error('이미 이 폴더에 있습니다.');
      const name = await copyUnique(source, abs, importName(base));
      copied.push({ name, rel: [...parts, name].join('/') });
    } catch (error) {
      skipped.push({ name: base, reason: error.code ? `복사하지 못했습니다 (${error.code}).` : error.message });
    }
  }
  for (const source of files.slice(MAX_IMPORT)) {
    skipped.push({ name: path.basename(source), reason: `한 번에 ${MAX_IMPORT}개까지 가져올 수 있습니다.` });
  }
  return { rel: parts.join('/'), copied, skipped };
}

// 트리에서 클릭한 항목을 열 수 있는지 확인하고 절대경로를 돌려준다.
async function resolveOpen(root, rel) {
  const { abs, stat, parts } = locate(root, rel);
  if (!parts.length) throw new Error('열 수 없는 항목입니다.');
  const name = parts.at(-1);
  const kind = kindOf(name, stat.isDirectory());
  if (!kind || kind === 'dir' || (!stat.isFile() && !stat.isDirectory())) throw new Error('열 수 없는 항목입니다.');
  const powerpoint = kind === 'pdf' && documentType(name) === 'powerpoint';
  if (kind === 'pdf' && !(stat.isFile() && await looksLikeDocument(abs))) {
    throw new Error(`올바른 ${formatLabel(name)} 파일이 아닙니다. 아직 동기화 중이거나 손상된 파일일 수 있습니다.`);
  }
  // 폴더형 프로젝트는 바깥 폴더 경로가 곧 프로젝트 경로다(안쪽 파일 경로는 돌려주지 않는다).
  if (kind === 'project' && stat.isDirectory()) {
    if (!folderManifest(abs)) throw new Error('프로젝트 폴더의 내용을 찾을 수 없습니다. 아직 동기화 중이거나 손상된 프로젝트일 수 있습니다.');
    return { path: abs, kind, name, rel: parts.join('/'), folder: true };
  }
  return { path: abs, kind, name, rel: parts.join('/'), ...(powerpoint && { type: 'powerpoint' }) };
}

// 이름 바꾸기·삭제 대상. 루트 자신, 숨김·예약·심볼릭 링크(locate가 거부), 트리에 보이지 않는 종류는 다루지 않는다.
function actionTarget(root, rel) {
  const { abs, stat, parts } = locate(root, rel);
  if (!parts.length) throw new Error('작업 폴더 자체는 바꾸거나 삭제할 수 없습니다.');
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('지원하지 않는 항목입니다.');
  const kind = kindOf(parts.at(-1), stat.isDirectory());
  if (!kind) throw new Error('지원하지 않는 항목입니다.');
  return { abs, stat, kind, parts };
}

// 파일(및 .wcbundle)의 새 이름. 확장자는 기존 것을 그대로 두고, 사용자가 같은 확장자를 붙여 입력했으면 한 번만 쓴다.
function renamedFileName(raw, ext) {
  if (typeof raw !== 'string') throw new Error('이름을 입력해 주세요.');
  let stem = raw.normalize('NFC').trim();
  if (!stem) throw new Error('이름을 입력해 주세요.');
  // eslint-disable-next-line no-control-regex
  if (/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(stem)) throw new Error('이름에 쓸 수 없는 문자가 있습니다 ( \\ / : * ? " < > | ).');
  if (stem.toLowerCase().endsWith(ext.toLowerCase())) stem = stem.slice(0, -ext.length).trimEnd();
  if (!stem) throw new Error('이름을 입력해 주세요.');
  if (stem.startsWith('.')) throw new Error('이름은 점(.)으로 시작할 수 없습니다.');
  if (stem.endsWith('.')) throw new Error('이름은 점(.)으로 끝날 수 없습니다.');
  if (Buffer.byteLength(stem) > MAX_NAME_BYTES) throw new Error('이름이 너무 깁니다.');
  return stem + ext;
}

const sameNode = (a, b) => a.ino === b.ino && a.dev === b.dev;

// 같은 폴더 안에서 이름만 바꾼다. 이미 있는 항목(파일·폴더·링크)은 어떤 경우에도 덮어쓰지 않는다.
//  - 파일: 하드 링크로 새 이름을 "새로 만들 때만" 올린 뒤 옛 이름을 뗀다(link는 대상이 있으면 EEXIST).
//  - 폴더: 비재귀 mkdir로 새 이름을 선점한 뒤 그 빈 폴더 위로 rename한다(대상이 비어 있지 않으면 실패).
//  - 대소문자·정규화만 다른 이름(같은 디렉터리 항목)은 그대로 rename한다.
function renameItem(root, rel, rawName) {
  const { abs, stat, kind, parts } = actionTarget(root, rel);
  const isDir = stat.isDirectory();
  const current = path.basename(abs); // 디스크에 저장된 실제 이름
  const name = kind === 'dir' ? newFolderName(rawName) : renamedFileName(rawName, path.extname(current));
  if (parts.length === 1 && reserved(name)) throw new Error('앱이 사용하는 이름입니다. 다른 이름을 입력해 주세요.');
  const parent = path.dirname(abs);
  const dest = path.join(parent, name);
  const result = { rel: [...parts.slice(0, -1), name].join('/'), abs: dest, kind: kindOf(name, isDir) };
  if (name === current) return result;
  const exists = new Error('같은 이름의 항목이 이미 있습니다.');
  const fail = error => new Error(`이름을 바꾸지 못했습니다 (${error.code || error.message}).`);

  let occupant = null;
  try { occupant = fs.lstatSync(dest); } catch (error) { if (error.code !== 'ENOENT') throw fail(error); }
  if (occupant) {
    // 대소문자 무시 볼륨에서는 새 이름이 자기 자신을 가리킨다. 두 이름이 따로 있으면(하드 링크) 다른 항목이다.
    const names = fs.readdirSync(parent);
    if (!sameNode(occupant, stat) || (names.includes(current) && names.includes(name))) throw exists;
    try { fs.renameSync(abs, dest); } catch (error) { throw fail(error); }
    return result;
  }

  if (isDir) {
    try { fs.mkdirSync(dest); } catch (error) { throw error.code === 'EEXIST' ? exists : fail(error); }
    try { fs.renameSync(abs, dest); } catch (error) {
      try { fs.rmdirSync(dest); } catch { /* 비어 있지 않으면 건드리지 않는다 */ }
      throw ['ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes(error.code) ? exists : fail(error);
    }
    return result;
  }

  try {
    fs.linkSync(abs, dest);
  } catch (error) {
    if (error.code === 'EEXIST') throw exists;
    if (!LINK_UNSUPPORTED.has(error.code)) throw fail(error);
    // 하드 링크가 안 되는 볼륨: 배타 생성으로 이름을 선점한 뒤 그 빈 파일 위로 옮긴다.
    let placeholder;
    try {
      const fd = fs.openSync(dest, 'wx');
      placeholder = fs.fstatSync(fd);
      fs.closeSync(fd);
    } catch (inner) { throw inner.code === 'EEXIST' ? exists : fail(inner); }
    try { fs.renameSync(abs, dest); } catch (inner) {
      try {
        const now = fs.lstatSync(dest);
        if (sameNode(now, placeholder) && now.size === 0) fs.unlinkSync(dest); // 우리가 만든 빈 자리만 치운다
      } catch { /* 무시 */ }
      throw fail(inner);
    }
    return result;
  }
  try { fs.unlinkSync(abs); } catch (error) {
    try { fs.unlinkSync(dest); } catch { /* 무시 */ } // 방금 만든 두 번째 이름을 되돌린다(원본은 그대로)
    throw fail(error);
  }
  return result;
}

// 휴지통으로 보낸다(직접 지우지 않는다). expected는 확인 창을 띄우기 전의 actionTarget() 결과 —
// 사용자가 확인하는 사이 같은 경로가 다른 항목으로 바뀌었으면 거부한다. trash는 main이 넘기는 shell.trashItem.
async function trashItem(root, rel, expected, trash) {
  if (typeof trash !== 'function') throw new Error('휴지통을 사용할 수 없습니다.');
  const target = actionTarget(root, rel);
  const before = expected?.stat;
  if (!before || expected.abs !== target.abs || expected.kind !== target.kind || !sameNode(before, target.stat)
    || before.isDirectory?.() !== target.stat.isDirectory()) {
    throw new Error('항목이 바뀌었습니다. 목록을 새로 고친 뒤 다시 시도해 주세요.');
  }
  try { await trash(target.abs); }
  catch (error) { throw new Error(`휴지통으로 옮기지 못했습니다 (${error?.code || error?.message || error}).`); }
  const left = await fsp.lstat(target.abs).catch(() => null);
  if (left && sameNode(left, target.stat)) throw new Error('휴지통으로 옮기지 못했습니다.');
  return { rel: target.parts.join('/'), abs: target.abs, kind: target.kind };
}

// 외부 변경 감시. macOS의 재귀 fs.watch(FSEvents) 하나로 트리 전체를 본다.
// 바뀐 항목의 "부모 폴더" 상대경로를 모아 debounce 후 한 번에 알린다. 숨김 경로의 변경은 버린다 —
// 동기화 도구의 임시 파일이 끝없이 새로 고침을 일으키지 않게.
function createWatcher(notify, { delay = 350 } = {}) {
  let watcher = null;
  let watched = null;
  let timer = null;
  let all = false;
  const dirs = new Set();
  const notes = new Set();
  const projectNotes = new Map();

  function flush() {
    timer = null;
    const change = { dirs: all ? null : [...dirs] };
    if (notes.size) change.notes = [...notes];
    // 프로젝트 폴더 안의 메모: { project: 루트 기준 상대경로, hash }. 받는 쪽(ipc)이 창별 토큰으로 바꾼다 — 렌더러로 그대로 보내지 않는다.
    if (projectNotes.size) change.projectNotes = [...projectNotes.values()];
    notes.clear();
    projectNotes.clear();
    all = false;
    dirs.clear();
    try { notify(change); } catch { /* 알림 실패가 감시를 죽이지 않게 */ }
  }
  function queue(filename) {
    if (typeof filename !== 'string' || !filename) all = true;
    else {
      const parts = filename.split(path.sep);
      if (parts[0] === '.wcompare-notes' && /^[0-9a-f]{64}$/.test(parts[1]) && parts[2]?.endsWith('.json')) {
        notes.add(parts[1]);
        timer ||= setTimeout(flush, delay);
        return;
      }
      if (reserved(parts[0])) {
        // 보관 폴더는 트리에 없다. 다른 기기에서 동기화된 논문 메모만 알린다.
        if (parts.length === 4 && /^[0-9a-f]{64}$/.test(parts[1]) && parts[2] === 'annotations' && parts[3] === 'paper-notes.json') {
          notes.add(parts[1]);
          timer ||= setTimeout(flush, delay);
        }
        return;
      }
      if (parts.slice(0, -1).some(part => part.startsWith('.'))) return;
      // 폴더형 프로젝트 안의 변경은 그 프로젝트 한 줄의 변경이다 — 안쪽 경로는 알리지 않고 프로젝트의 부모 폴더만 알린다.
      const leaf = parts.findIndex((part, index) => index < parts.length - 1 && kindOf(part, true) === 'project');
      const last = parts.at(-1);
      // <프로젝트>.wcproj/stash/<해시>/annotations/paper-notes.json — 그 프로젝트의 그 논문 메모만 바뀐 것이다.
      // 다른 기기의 원자적 교체(숨김 임시 파일 → rename)는 임시 이름으로만 보고될 수 있어 숨김 이름도 같은 신호로 본다.
      const inner = leaf >= 0 ? parts.slice(leaf + 1) : [];
      const note = inner.length === 4 && inner[0] === 'stash' && /^[0-9a-f]{64}$/.test(inner[1])
        && inner[2] === 'annotations' && (last === 'paper-notes.json' || last.startsWith('.'));
      if (note) {
        const project = parts.slice(0, leaf + 1).join('/');
        projectNotes.set(`${project}\n${inner[1]}`, { project, hash: inner[1] });
      }
      if (last.startsWith('.')) {
        if (note) timer ||= setTimeout(flush, delay);
        return; // 숨김 파일은 트리를 다시 읽게 하지 않는다
      }
      dirs.add(parts.slice(0, leaf >= 0 ? leaf : -1).join('/').normalize('NFC'));
      if (dirs.size > 200) all = true;
    }
    timer ||= setTimeout(flush, delay);
  }
  function close() {
    try { watcher?.close(); } catch { /* 이미 닫힘 */ }
    watcher = null;
    watched = null;
    notes.clear();
    projectNotes.clear();
    clearTimeout(timer);
    timer = null;
    all = false;
    dirs.clear();
  }
  function watch(root) {
    if (watcher && watched === root) return true;
    close();
    try {
      watcher = fs.watch(root, { recursive: true, persistent: false }, (_event, filename) => queue(filename));
      // 루트가 사라지면(디스크 분리·삭제) 감시를 접고 한 번 알린다 — 다음 목록 요청 때 다시 건다.
      watcher.on('error', () => { close(); try { notify({ dirs: null }); } catch { /* 무시 */ } });
      watched = root;
      return true;
    } catch {
      watcher = null; // 감시가 안 되는 볼륨이어도 수동 새로 고침·창 포커스 갱신으로 동작한다
      return false;
    }
  }
  return { watch, close, queue }; // queue는 fs.watch 없이 경로 분류를 시험하기 위한 것이다
}

module.exports = {
  openRoot, validateRoot, overlaps, locate, locateDir, dirRel, list, mkdir, importPdfs, resolveOpen, createWatcher,
  actionTarget, renameItem, trashItem,
  reserved, kindOf, newFolderName, importName, looksLikeDocument, MAX_ENTRIES, PROJECT_MANIFEST,
};
