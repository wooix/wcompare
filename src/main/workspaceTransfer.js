// src/main/workspaceTransfer.js — 작업 폴더 안에서 파일·폴더를 옮기거나 복사한다. electron 미의존.
//
// 경로는 전부 루트 기준 상대경로로 받고 workspace.js의 locate 계열로만 절대경로를 만든다
// (숨김·예약(stash)·심볼릭 링크·루트 밖 경로는 거기서 걸린다). 지키는 규칙:
//  - 덮어쓰지 않는다. 이동은 이름이 겹치면 실패하고, 복사는 ' 2', ' 3'…을 붙인다.
//  - 폴더를 자기 자신이나 하위 폴더로 옮기거나 복사하지 않는다(문자열 + inode 이중 확인).
//  - 복사는 심볼릭 링크와 숨김 항목을 따라가지도 복사하지도 않는다. 숨김 임시 이름에 다 만든 뒤 올린다.
//  - .wcproj는 깊이가 바뀌어도 열리도록 files.left/right의 rel(과 찾은 경우 abs)만 고쳐 쓴다.
//    나머지 필드는 그대로 두고, 고칠 것이 없거나 프로젝트가 아닌 파일은 바이트를 건드리지 않는다.
//  - 폴더형 프로젝트(<이름>.wcproj 폴더)는 잎 하나로 통째로 옮기고 복사한다. 자기 stash를 가리키는 상대경로는
//    그대로 두고, 공용 stash나 다른 프로젝트 폴더로 돌려 잡지 않는다. 복사본은 원본과 파일을 나눠 쓰지 않는다.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const workspace = require('./workspace.js');

const MAX_ITEMS = 500;
const MAX_DEPTH = 32;
const MAX_COPY_ENTRIES = 20000;
const MAX_PROJECT_BYTES = 2 * 1024 * 1024;
const LINK_UNSUPPORTED = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'EXDEV', 'ENOSYS', 'EMLINK', 'EACCES']);
const STASH_RE = /[\\/]stash[\\/]([a-f0-9]{64})[\\/](original|translation)[\\/]([^\\/]+\.pdf)$/i;

const sameNode = (a, b) => a.ino === b.ino && a.dev === b.dev;
const skipped = name => !name || name.startsWith('.') || name.includes('\0') || name === 'Icon\r';
const isProject = name => path.extname(name).toLowerCase() === '.wcproj';
const isFile = (file) => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const tmpName = () => `.wctransfer-${randomUUID()}.tmp`;
const collision = () => new Error('대상 폴더에 같은 이름의 항목이 이미 있습니다.');

// from(파일 또는 폴더) 아래의 절대경로를 to 아래로 옮겨 준다. 그 밖의 경로는 그대로.
function prefixMap(from, to) {
  const prefix = from.normalize('NFC');
  return (file) => {
    const key = path.resolve(file).normalize('NFC');
    if (key === prefix) return to;
    return key.startsWith(prefix + path.sep) ? to + key.slice(prefix.length) : file;
  };
}

// .wcproj 본문을 새 위치(newDir)에 맞게 고친 텍스트. 고칠 것이 없으면 null(원본 바이트 유지).
// 찾는 순서는 projectFile.resolveEntry와 같다: rel → abs → 작업 폴더의 stash/<해시>/….
function retarget(text, oldDir, newDir, root, map = file => file) {
  let raw;
  try { raw = JSON.parse(text); } catch { return null; }
  if (raw?.format !== 'wcompare-project' || !raw.files || typeof raw.files !== 'object') return null;
  let changed = false;
  for (const side of ['left', 'right']) {
    const entry = raw.files[side];
    if (!entry || typeof entry !== 'object') continue;
    const hasRel = typeof entry.rel === 'string' && entry.rel;
    const cands = [];
    if (hasRel) cands.push(path.resolve(oldDir, entry.rel));
    if (typeof entry.abs === 'string' && path.isAbsolute(entry.abs)) cands.push(path.resolve(entry.abs));
    if (!cands.length) continue;
    let target = cands.map(map).find(isFile);
    let found = Boolean(target);
    if (!found) {
      // 폴더형 프로젝트 안의 stash(….wcproj/stash/…)는 그 프로젝트만의 것이다 — 공용 stash로 돌려 잡지 않는다.
      const match = cands.map(cand => cand.match(STASH_RE))
        .find(hit => hit && !/\.wcproj$/i.test(hit.input.slice(0, hit.index)));
      if (match) {
        // stash는 언제나 작업 폴더 루트에 하나뿐이다 — 아직 동기화되지 않았어도 그 자리를 가리킨다.
        target = path.join(root, 'stash', match[1], match[2], match[3]);
        found = isFile(target);
      } else if (hasRel) target = map(cands[0]); // 지금은 없어도 같은 자리를 계속 가리키게 한다
    }
    if (!target || (!found && !hasRel)) continue;
    const rel = path.relative(newDir, target);
    if (entry.rel !== rel) { entry.rel = rel; changed = true; }
    if (found && entry.abs !== target) { entry.abs = target; changed = true; }
  }
  return changed ? `${JSON.stringify(raw, null, 2)}\n` : null;
}

// base 아래의 경로면 base 기준 상대경로, 아니면 null.
function innerRel(base, target) {
  const rel = path.relative(base, target);
  return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel : null;
}

// 폴더형 프로젝트(<이름>.wcproj 폴더)의 안쪽 프로젝트 파일을 새 자리(newOuter)에 맞게 고친 텍스트. 고칠 것이 없으면 null.
//  - 폴더 안을 가리키는 rel(자기 stash)은 폴더와 함께 움직이므로 그대로 둔다. 파일이 아직 없어도(동기화 전)
//    공용 stash나 다른 프로젝트로 돌려 잡지 않는다. abs가 적혀 있으면 새 폴더 안의 같은 자리로만 맞춘다 —
//    복사본이 원래 프로젝트의 파일을 가리키는 일이 없게.
//  - 폴더 밖을 가리키는 rel(외부 파일)은 폴더의 깊이가 바뀐 만큼만 다시 계산한다.
function retargetFolder(text, oldOuter, newOuter, map = file => file) {
  let raw;
  try { raw = JSON.parse(text); } catch { return null; }
  if (raw?.format !== 'wcompare-project' || !raw.files || typeof raw.files !== 'object') return null;
  let changed = false;
  const set = (entry, key, value) => { if (entry[key] !== value) { entry[key] = value; changed = true; } };
  const moved = (file) => { const next = map(file); return next === file ? null : next; };
  for (const side of ['left', 'right']) {
    const entry = raw.files[side];
    if (!entry || typeof entry !== 'object') continue;
    const abs = typeof entry.abs === 'string' && path.isAbsolute(entry.abs) ? path.resolve(entry.abs) : null;
    if (typeof entry.rel === 'string' && entry.rel) {
      const target = path.resolve(oldOuter, entry.rel);
      const inner = innerRel(oldOuter, target);
      if (inner !== null) {
        if (abs) set(entry, 'abs', path.join(newOuter, inner));
        continue;
      }
      set(entry, 'rel', path.relative(newOuter, map(target)));
    }
    if (!abs) continue;
    const inner = innerRel(oldOuter, abs);
    const next = inner !== null ? path.join(newOuter, inner) : moved(abs);
    if (next) set(entry, 'abs', next);
  }
  return changed ? `${JSON.stringify(raw, null, 2)}\n` : null;
}

// 이미 새 자리에 놓인 .wcproj를 제자리에서 고친다(우리가 방금 옮기거나 복사한 파일만 대상).
// 실패해도 이동·복사를 되돌리지 않는다 — projectFile의 상위 stash 탐색이 받쳐 준다.
function retargetInPlace(file, oldDir, root, map) {
  return rewriteInPlace(file, text => retarget(text, oldDir, path.dirname(file), root, map));
}

// 방금 옮기거나 복사한 폴더형 프로젝트의 안쪽 프로젝트 파일을 고친다. 링크인 프로젝트 파일은 건드리지 않는다.
function retargetFolderInPlace(outer, oldOuter, map) {
  return rewriteInPlace(path.join(outer, workspace.PROJECT_MANIFEST), text => retargetFolder(text, oldOuter, outer, map));
}

async function rewriteInPlace(file, rewrite) {
  try {
    const stat = await fsp.lstat(file);
    if (!stat.isFile() || stat.size > MAX_PROJECT_BYTES) return;
    const next = rewriteSafe(await fsp.readFile(file), rewrite);
    if (next === null) return;
    const tmp = path.join(path.dirname(file), tmpName());
    await fsp.writeFile(tmp, next, { flag: 'wx', mode: stat.mode });
    // 읽은 뒤 동기화가 파일을 바꿨으면 덮지 않는다. 확인과 rename 사이에 await를 두지 않는다.
    try { if (unchanged(file, stat)) fs.renameSync(tmp, file); }
    finally { try { fs.unlinkSync(tmp); } catch { /* rename됐으면 이미 없다 */ } }
  } catch { /* 경로 보정은 최선 노력 */ }
}

// 읽은 바이트를 그대로 되쓸 수 있을 때만 고친 본문을 돌려준다. 깨진 UTF-8, 한도를 넘는 결과,
// 읽히던 rel/abs가 사라지는 결과는 고치지 않는다(null → 원본 바이트 유지).
function retargetSafe(buf, oldDir, newDir, root, map) {
  return rewriteSafe(buf, text => retarget(text, oldDir, newDir, root, map));
}

function rewriteSafe(buf, rewrite) {
  if (buf.length > MAX_PROJECT_BYTES) return null;
  const text = buf.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(buf)) return null;
  const next = rewrite(text);
  if (next === null || Buffer.byteLength(next) > MAX_PROJECT_BYTES) return null;
  try {
    const before = JSON.parse(text).files;
    const after = JSON.parse(next).files;
    for (const side of ['left', 'right']) {
      const was = before[side];
      if (!was || typeof was !== 'object') continue;
      const now = after?.[side];
      if (!now || typeof now !== 'object') return null;
      for (const key of ['rel', 'abs']) {
        if (typeof was[key] === 'string' && was[key] && !(typeof now[key] === 'string' && now[key])) return null;
      }
    }
  } catch { return null; }
  return next;
}

// file이 stat을 찍은 그 파일 그대로인가(같은 inode, 같은 크기·수정 시각). 동기 — 바로 뒤의 동기 연산과 묶어 쓴다.
function unchanged(file, stat) {
  try {
    const now = fs.lstatSync(file);
    return now.isFile() && sameNode(now, stat) && now.size === stat.size && now.mtimeMs === stat.mtimeMs;
  } catch { return false; }
}

// 우리가 만든 그 inode일 때만 지운다. 그사이 다른 파일로 바뀐 이름은 건드리지 않는다.
function dropOwned(file, owned) {
  try { if (owned && sameNode(fs.lstatSync(file), owned)) fs.unlinkSync(file); } catch { /* 이미 없다 */ }
}

async function retargetTree(dir, oldDir, root, map) {
  let dirents;
  try { dirents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const dirent of dirents) {
    const { name } = dirent;
    if (skipped(name) || dirent.isSymbolicLink()) continue;
    if (dirent.isDirectory()) {
      const kind = workspace.kindOf(name, true);
      if (kind === 'dir') await retargetTree(path.join(dir, name), path.join(oldDir, name), root, map);
      // 폴더형 프로젝트는 잎이다 — 안으로 내려가지 않고 그 프로젝트 파일만 폴더 기준으로 고친다.
      else if (kind === 'project') await retargetFolderInPlace(path.join(dir, name), path.join(oldDir, name), map);
    } else if (dirent.isFile() && isProject(name)) {
      await retargetInPlace(path.join(dir, name), oldDir, root, map);
    }
  }
}

// 대상이 없을 때만 새 이름을 만든다(있으면 EEXIST). 하드 링크가 안 되는 볼륨은 배타 생성 복사로 대신한다.
async function linkNew(source, dest) {
  try { await fsp.link(source, dest); return; }
  catch (error) { if (error.code === 'EEXIST' || !LINK_UNSUPPORTED.has(error.code)) throw error; }
  // 실패해도 dest를 지우지 않는다 — 오류만으로는 그 이름이 우리가 만든 것인지 알 수 없다
  // (잠긴 기존 파일은 EEXIST가 아니라 EPERM으로 실패하기도 한다).
  await fsp.copyFile(source, dest, fs.constants.COPYFILE_EXCL);
}

function numbered(name, kind, n) {
  if (n === 1) return name;
  const ext = kind === 'dir' ? '' : path.extname(name);
  return `${name.slice(0, name.length - ext.length)} ${n}${ext}`;
}

// 폴더가 품은 가장 깊은 항목까지의 단계 수(폴더 자신이 1).
async function height(dir, budget = { left: MAX_COPY_ENTRIES }) {
  let deepest = 1;
  for (const dirent of await fsp.readdir(dir, { withFileTypes: true })) {
    if (skipped(dirent.name) || dirent.isSymbolicLink()) continue;
    if ((budget.left -= 1) < 0) return MAX_DEPTH + 1;
    // 폴더형 프로젝트는 트리에서 잎 하나다 — 안쪽 stash의 깊이는 세지 않는다.
    const branch = dirent.isDirectory() && workspace.kindOf(dirent.name, true) !== 'project';
    deepest = Math.max(deepest, 1 + (branch ? await height(path.join(dir, dirent.name), budget) : 1));
    if (deepest > MAX_DEPTH) break;
  }
  return deepest;
}

// strict(폴더형 프로젝트의 안쪽): 심볼릭 링크를 조용히 빼면 반쪽짜리 프로젝트가 생기므로 복사 자체를 거부한다.
async function copyTree(source, dest, state, strict = false) {
  for (const dirent of await fsp.readdir(source, { withFileTypes: true })) {
    const { name } = dirent;
    if (skipped(name)) continue;
    const from = path.join(source, name);
    const stat = await fsp.lstat(from);
    if (stat.isSymbolicLink() && strict) throw new Error('프로젝트 폴더 안에 심볼릭 링크가 있어 복사할 수 없습니다.');
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) continue;
    if ((state.count += 1) > MAX_COPY_ENTRIES) throw new Error('폴더에 항목이 너무 많아 복사할 수 없습니다.');
    const to = path.join(dest, name);
    if (stat.isDirectory()) {
      await fsp.mkdir(to);
      await copyTree(from, to, state, strict || workspace.kindOf(name, true) === 'project');
    } else await fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL);
  }
}

async function projectText(file, stat, oldDir, newDir, root, map) {
  if (!isProject(file) || stat.size > MAX_PROJECT_BYTES) return null;
  try { return retargetSafe(await fsp.readFile(file), oldDir, newDir, root, map); } catch { return null; }
}

const sourceChanged = () => new Error('옮기는 동안 원본이 바뀌었습니다. 다시 시도해 주세요.');

// 확인과 원본 제거(또는 rename) 사이에는 await를 두지 않는다 — 동기화가 그 틈에 끼어들 수 없다.
async function moveFile(target, dest, name, root) {
  const to = path.join(dest.abs, name);
  const text = await projectText(target.abs, target.stat, path.dirname(target.abs), dest.abs, root, prefixMap(target.abs, to));
  if (text !== null) {
    // 고쳐 쓴 사본을 새 자리에 만든 뒤, 원본이 읽기 전 그대로일 때만 원본을 지운다.
    const tmp = path.join(dest.abs, tmpName());
    await fsp.writeFile(tmp, text, { flag: 'wx', mode: target.stat.mode });
    let owned = null;
    try {
      await linkNew(tmp, to);
      owned = fs.lstatSync(to);
    } finally { await fsp.unlink(tmp).catch(() => {}); }
    try {
      if (!unchanged(target.abs, target.stat)) throw sourceChanged();
      fs.unlinkSync(target.abs);
    } catch (error) {
      dropOwned(to, owned); // 우리가 만든 사본만 되돌린다(원본·새 버전은 그대로)
      throw error;
    }
    return name;
  }
  try { await fsp.link(target.abs, to); }
  catch (error) {
    if (error.code === 'EEXIST' || !LINK_UNSUPPORTED.has(error.code)) throw error;
    // 하드 링크가 안 되는 볼륨: 배타 생성으로 이름을 선점한 뒤 그 빈 파일 위로 옮긴다.
    const handle = await fsp.open(to, 'wx');
    let placeholder;
    try { placeholder = await handle.stat(); } finally { await handle.close(); }
    const stillOurs = () => {
      try { const now = fs.lstatSync(to); return now.isFile() && sameNode(now, placeholder) && now.size === 0; }
      catch { return false; }
    };
    try {
      if (!stillOurs()) throw collision(); // 그사이 다른 파일이 들어왔으면 덮지 않는다
      fs.renameSync(target.abs, to);
    } catch (inner) {
      if (stillOurs()) { try { fs.unlinkSync(to); } catch { /* 그대로 둔다 */ } }
      throw inner;
    }
    return name;
  }
  try {
    // 새 이름이 가리키는 inode가 지금의 원본과 같을 때만 원본 이름을 지운다.
    if (!sameNode(fs.lstatSync(to), fs.lstatSync(target.abs))) throw sourceChanged();
    fs.unlinkSync(target.abs);
  } catch (error) {
    dropOwned(to, target.stat); // 우리가 건 링크(처음 확인한 원본)일 때만 되돌린다
    throw error;
  }
  return name;
}

// 폴더(일반 폴더·폴더형 프로젝트·묶음)가 차지하는 단계 수. 폴더형 프로젝트는 잎 하나다.
const levels = target => (target.kind === 'project' ? 1 : height(target.abs));

// 새 자리에 놓인 폴더 안의 프로젝트 경로를 고친다. 폴더형 프로젝트는 자기 프로젝트 파일 하나만 본다.
async function settle(target, to, root) {
  const map = prefixMap(target.abs, to);
  if (target.kind === 'dir') await retargetTree(to, target.abs, root, map);
  else if (target.kind === 'project') await retargetFolderInPlace(to, target.abs, map);
}

async function moveDir(target, dest, name, root) {
  if (dest.parts.length + await levels(target) > MAX_DEPTH) throw new Error('폴더가 너무 깊습니다.');
  const to = path.join(dest.abs, name);
  await fsp.mkdir(to); // 비재귀 — 이미 있으면 EEXIST. 빈 폴더 위로만 rename한다.
  try { await fsp.rename(target.abs, to); }
  catch (error) {
    await fsp.rmdir(to).catch(() => {}); // 비어 있지 않으면 건드리지 않는다
    throw ['ENOTEMPTY', 'ENOTDIR'].includes(error.code) ? collision() : error;
  }
  await settle(target, to, root);
  return name;
}

async function copyFile(target, dest, name, root) {
  const tmp = path.join(dest.abs, tmpName());
  const text = await projectText(target.abs, target.stat, path.dirname(target.abs), dest.abs, root);
  if (text !== null) await fsp.writeFile(tmp, text, { flag: 'wx', mode: target.stat.mode });
  else await fsp.copyFile(target.abs, tmp, fs.constants.COPYFILE_EXCL);
  try {
    for (let n = 1; n <= 999; n += 1) {
      const candidate = numbered(name, target.kind, n);
      try { await linkNew(tmp, path.join(dest.abs, candidate)); return candidate; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    throw new Error('같은 이름의 항목이 너무 많습니다.');
  } finally { await fsp.unlink(tmp).catch(() => {}); } // 우리 임시 파일만
}

async function copyDir(target, dest, name, root) {
  if (dest.parts.length + await levels(target) > MAX_DEPTH) throw new Error('폴더가 너무 깊습니다.');
  const tmp = path.join(dest.abs, tmpName());
  await fsp.mkdir(tmp);
  try {
    // 폴더형 프로젝트는 stash까지 통째로 독립된 파일로 복사한다(하드 링크·심볼릭 링크 없음).
    await copyTree(target.abs, tmp, { count: 0 }, target.kind === 'project');
    for (let n = 1; n <= 999; n += 1) {
      const candidate = numbered(name, target.kind, n);
      const to = path.join(dest.abs, candidate);
      try { await fsp.mkdir(to); }
      catch (error) { if (error.code === 'EEXIST') continue; throw error; }
      try { await fsp.rename(tmp, to); }
      catch (error) { await fsp.rmdir(to).catch(() => {}); throw error; }
      await settle(target, to, root);
      return candidate;
    }
    throw new Error('같은 이름의 항목이 너무 많습니다.');
  } finally { await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {}); } // 우리 임시 폴더만
}

// dest가 dir 자신이거나 그 아래인가. 대소문자 무시 볼륨·하드 링크 대비로 inode도 따라 올라가며 본다.
async function within(dir, stat, destAbs, root) {
  if (destAbs === dir || destAbs.startsWith(dir + path.sep)) return true;
  for (let current = destAbs; ; current = path.dirname(current)) {
    const now = await fsp.lstat(current).catch(() => null);
    if (now && sameNode(now, stat)) return true;
    if (current === root || current === path.dirname(current)) return false;
  }
}

// rels: 루트 기준 상대경로 배열, destRel: 대상 폴더(''은 루트). → { items: [{ from, to, fromAbs, toAbs }], errors }
// 항목별 실패는 errors(문자열)에 담고 나머지는 계속한다. 입력·대상 폴더가 잘못되면 throw한다.
async function transfer(root, rels, destRel, copy) {
  if (!Array.isArray(rels) || !rels.length) throw new Error('옮길 항목을 선택해 주세요.');
  if (rels.length > MAX_ITEMS) throw new Error(`한 번에 ${MAX_ITEMS}개까지 옮길 수 있습니다.`);
  if (typeof destRel !== 'string' || rels.some(rel => typeof rel !== 'string' || !rel)) throw new Error('경로가 올바르지 않습니다.');
  const dest = workspace.locateDir(root, destRel);
  const verb = copy ? '복사' : '이동';
  const unique = [...new Set(rels)];
  // 함께 고른 폴더 안의 항목은 그 폴더가 데려간다.
  const tops = unique.filter(rel => !unique.some(other => other !== rel && rel.startsWith(`${other}/`)));
  const items = [];
  const errors = [];
  for (const rel of tops) {
    let label = rel.split('/').at(-1);
    try {
      const target = workspace.actionTarget(root, rel);
      const name = path.basename(target.abs); // 디스크에 저장된 실제 이름
      label = name;
      const isDir = target.stat.isDirectory();
      if (!dest.parts.length && workspace.reserved(name)) throw new Error('앱이 사용하는 이름이라 작업 폴더 바로 아래에 둘 수 없습니다.');
      if (dest.parts.length + 1 > MAX_DEPTH) throw new Error('폴더가 너무 깊습니다.');
      if (isDir && await within(target.abs, target.stat, dest.abs, root)) {
        throw new Error(`폴더를 자기 자신이나 그 하위 폴더로 ${verb}할 수 없습니다.`);
      }
      let placed;
      if (copy) placed = await (isDir ? copyDir : copyFile)(target, dest, name, root);
      else {
        if (path.dirname(target.abs) === dest.abs) throw new Error('이미 이 폴더에 있습니다.');
        placed = await (isDir ? moveDir : moveFile)(target, dest, name, root);
      }
      items.push({
        from: target.parts.join('/'), to: [...dest.parts, placed].join('/'),
        fromAbs: target.abs, toAbs: path.join(dest.abs, placed),
      });
    } catch (error) {
      const reason = error.code === 'EEXIST' ? collision().message
        : error.code ? `${verb}하지 못했습니다 (${error.code}).` : error.message;
      errors.push(`${label}: ${reason}`);
    }
  }
  return { items, errors };
}

module.exports = { transfer, retarget, retargetFolder, MAX_ITEMS };
