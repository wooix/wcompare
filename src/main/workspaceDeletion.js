// src/main/workspaceDeletion.js — .wcproj를 지울 때 함께 휴지통으로 보낼 보관 자료(stash/<해시>)를 정한다.
// electron 미의존(단위 테스트 가능). 직접 지우는 일은 없다 — 모든 삭제는 넘겨받은 trash(shell.trashItem)로만 한다.
//
// 지키는 규칙:
//  - 지울 경로는 프로젝트 JSON의 경로를 그대로 쓰지 않고 언제나 <root>/stash/<64자리 해시>로 다시 만든다.
//    JSON의 경로는 "어느 해시를 가리키는가"를 알아내는 데만 쓴다(projectFile.resolveEntry와 같은 순서, stat만 한다).
//  - 보관 폴더는 링크가 아닌 일반 폴더이고, 해시가 일치하는 올바른 project.json이 있을 때만 대상이 된다.
//  - 남는 .wcproj(복사본·다른 폴더·읽을 수 없는 것 포함)가 해시를 한 번이라도 언급하면 지우지 않는다.
//    남는 쪽 판정은 일부러 느슨하게(파일 글자 안에 해시가 있으면 참조) 해서 지우는 쪽으로 틀리지 않게 한다.
//  - 확실하지 않으면 남기고 warnings에 이유를 적는다. 참조가 없는 옛 보관 자료나 따로 둔 PDF는 건드리지 않는다.
//  - execute는 확인 창 뒤에 계획을 다시 세워 서명이 같을 때만 진행하고, 보이는 항목을 옮긴 뒤 남은 참조를
//    한 번 더 확인한 다음에야 보관 폴더를 옮긴다. 확인받지 않은 자료는 어떤 경우에도 추가로 지우지 않는다.
//  - 동기화 메모 <root>/.wcompare-notes/<해시>는 같은 해시의 보관 폴더가 실제로 휴지통으로 간 뒤에만 따라간다.
//    링크·작업 폴더 밖 경로·메모 파일이 아닌 내용이 있으면 남긴다. remove/shared에는 넣지 않고 notes로 따로 알린다.
//  - 폴더형 프로젝트(<이름>.wcproj 폴더)는 자료를 전부 자기 폴더에 갖고 있다. 지울 때는 그 폴더만 휴지통으로 가고
//    공용 stash는 따라가지 않는다(안쪽 프로젝트 파일은 읽지도 않는다). 반대로 낱개 .wcproj를 지울 때, 남는 폴더형
//    프로젝트가 같은 해시를 갖고 있으면 공용 stash/<해시>는 그 프로젝트의 변환 전 원본일 수 있으므로 남긴다.
//  - 읽기(목록·프로젝트)는 동시에 몇 개씩 하지만 휴지통 이동은 언제나 하나씩 순서대로 한다.
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const workspace = require('./workspace');
const { FORMAT, VERSION, MAX_BYTES } = require('./projectFile');
const { FOLDER: NOTES } = require('./workspaceNotes');

const PAPER_FORMAT = 'wcompare-paper-project';
const HASH = /^[a-f0-9]{64}$/;
const STASH_RE = /\/stash\/([a-f0-9]{64})\/(original|translation)\/([^/]+\.pdf)$/i;
const PLACEHOLDER = /^\..+\.wcproj\.icloud$/i; // 내려받지 않은 iCloud 자리표시자 — 내용을 알 수 없는 프로젝트다
const MAX_DEPTH = 64;
const MAX_INFO_BYTES = 4 * 1024 * 1024;
const CHANGED = '확인하는 사이 프로젝트나 보관 자료가 바뀌었습니다. 목록을 새로 고친 뒤 다시 시도해 주세요.';

const sha = text => crypto.createHash('sha256').update(text).digest('hex');
const short = hash => `${hash.slice(0, 8)}…`;
const inside = (base, target) => target === base || target.startsWith(base + path.sep);
const relOf = (root, abs) => path.relative(root, abs).split(path.sep).join('/');
const hidden = name => !name || name.startsWith('.') || name.includes('\0') || name === 'Icon\r';
const isFile = file => fsp.stat(file).then(stat => stat.isFile(), () => false);
const isPlainDir = dir => fsp.lstat(dir).then(stat => stat.isDirectory(), () => false);

// 읽기 전용 작업을 한 번에 LIMIT개까지 돌린다(차가운 Drive 폴더는 파일 하나가 수백 ms다). 결과 순서는 입력 순서.
const LIMIT = 8;
async function pool(items, worker) {
  const out = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LIMIT, items.length) }, run));
  return out;
}

async function scanDir(root, { dir, depth }) {
  const found = { files: [], problems: [], dirs: [], folders: [] };
  let dirents;
  try { dirents = await fsp.readdir(dir, { withFileTypes: true }); }
  catch { found.problems.push(dir); return found; }
  for (const dirent of dirents) {
    const { name } = dirent;
    const abs = path.join(dir, name);
    if (PLACEHOLDER.test(name)) { found.problems.push(abs); continue; }
    if (hidden(name) || dirent.isSymbolicLink() || (dir === root && workspace.reserved(name))) continue;
    let isDirectory = dirent.isDirectory();
    let regular = dirent.isFile();
    if (!isDirectory && !regular) {
      try {
        const stat = await fsp.lstat(abs);
        isDirectory = stat.isDirectory();
        regular = stat.isFile();
      } catch { found.problems.push(abs); continue; }
    }
    if (isDirectory) {
      const kind = workspace.kindOf(name, true);
      // 폴더형 프로젝트는 잎이다 — 위치만 적어 두고 안의 프로젝트 파일은 읽지 않는다.
      if (kind === 'project') found.folders.push(abs);
      if (kind !== 'dir') continue;
      if (depth >= MAX_DEPTH) found.problems.push(abs);
      else found.dirs.push({ dir: abs, depth: depth + 1 });
    } else if (regular && workspace.kindOf(name, false) === 'project') found.files.push(abs);
  }
  return found;
}

// 트리에 보이는 모든 낱개 .wcproj 파일(예약 폴더·묶음·숨김·링크 제외). problems는 내용을 확인할 수 없었던 경로다.
// folders는 폴더형 프로젝트(<이름>.wcproj 폴더)의 위치다 — 그 안은 훑지 않는다.
async function scan(root) {
  const files = [];
  const problems = [];
  const folders = [];
  let level = [{ dir: root, depth: 0 }];
  while (level.length) {
    const results = await pool(level, item => scanDir(root, item));
    level = [];
    for (const found of results) {
      files.push(...found.files);
      problems.push(...found.problems);
      folders.push(...found.folders);
      level.push(...found.dirs);
    }
  }
  return { files: files.sort(), problems, folders: folders.sort() };
}

// 남는 폴더형 프로젝트가 자기 stash에 같은 해시의 논문을 갖고 있으면, 공용 stash/<해시>는 그 프로젝트를
// 폴더형으로 바꾸기 전의 원본(백업)일 수 있다 → 쓰이는 것으로 보고 남긴다. 폴더 이름만 보고 프로젝트 파일은 읽지 않는다.
async function held(folders, hashes) {
  const used = new Set();
  const unreadable = [];
  await pool(folders, async (folder) => {
    const stash = path.join(folder, 'stash');
    try {
      if (!(await fsp.lstat(stash)).isDirectory()) { unreadable.push(folder); return; } // 링크면 어디를 가리키는지 알 수 없다
      const names = new Set((await fsp.readdir(stash)).map(name => name.toLowerCase()));
      for (const hash of hashes) if (names.has(hash)) used.add(hash);
    } catch (error) {
      if (error.code !== 'ENOENT') unreadable.push(folder);
    }
  });
  return { used, unreadable: unreadable.sort() };
}

async function readText(file) {
  try {
    const stat = await fsp.lstat(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    return await fsp.readFile(file, 'utf8');
  } catch { return null; }
}

// 지워질 프로젝트가 실제로 가리키는 이 작업 폴더의 보관 해시들. 열 수 없는 프로젝트면 null.
async function references(root, file, text, warn) {
  let raw;
  try { raw = JSON.parse(text); } catch { return null; }
  if (raw?.format !== FORMAT || !Number.isInteger(raw.version) || raw.version > VERSION) return null;
  const dir = path.dirname(file);
  const usable = value => typeof value === 'string' && value && value.length <= 4096 && !value.includes('\0');
  const hashes = new Set();
  for (const side of ['left', 'right']) {
    const entry = raw.files?.[side];
    if (!entry || typeof entry !== 'object') continue;
    const candidates = [];
    if (usable(entry.rel)) candidates.push(path.resolve(dir, entry.rel));
    if (usable(entry.abs) && path.isAbsolute(entry.abs)) candidates.push(path.resolve(entry.abs));
    // 1) 실제로 열리는 파일이 있으면 그것이 전부다 — 이 작업 폴더의 보관 PDF일 때만 참조로 본다(외부 PDF는 무관).
    let opened = null;
    for (const candidate of candidates) {
      if (await isFile(candidate)) { opened = candidate; break; }
    }
    if (opened) {
      const match = opened.match(STASH_RE);
      if (match && opened.slice(0, match.index) === root) hashes.add(match[1].toLowerCase());
      continue;
    }
    // 2) 다른 Mac에서 적힌 경로: 가장 가까운 상위 폴더의 stash에서 찾는다. 그것이 작업 폴더 루트일 때만 참조다.
    for (const candidate of candidates) {
      const match = candidate.match(STASH_RE);
      if (!match) continue;
      const hash = match[1].toLowerCase();
      if (candidate.slice(0, match.index) === root) { hashes.add(hash); break; } // 이 작업 폴더의 경로, PDF만 없다
      let found = null;
      for (let base = dir; inside(root, base); base = path.dirname(base)) {
        const stash = path.join(base, 'stash');
        if (await isPlainDir(stash) && await isFile(path.join(stash, match[1], match[2], match[3]))) { found = base; break; }
        if (base === root) break;
      }
      if (found === root) hashes.add(hash);
      else warn(`${relOf(root, file)}: 보관 자료 ${short(hash)}의 위치를 확인할 수 없어 유지합니다.`);
      break;
    }
  }
  return hashes;
}

// 남는 프로젝트의 참조 판정용 — 원문 글자와(이스케이프 대비) 해석한 경로를 함께 본다.
// 글자에 해시가 없어도 프로젝트 폴더 기준으로 풀면 보관 자료에 닿는 상대경로(폴더 링크·별칭을 거치는 경로)가
// 있으므로, 이 작업 폴더의 stash 경로로 바로 보이지 않는 후보는 실제 경로(realpath)까지 본다.
async function haystack(root, file, text) {
  const extra = [];
  try {
    const files = JSON.parse(text)?.files;
    const dir = path.dirname(file);
    const stash = path.join(root, 'stash') + path.sep;
    for (const entry of [files?.left, files?.right]) {
      for (const key of ['rel', 'abs']) {
        const value = entry?.[key];
        if (typeof value !== 'string' || !value) continue;
        extra.push(value);
        if (value.length > 4096 || value.includes('\0') || (key === 'abs' && !path.isAbsolute(value))) continue;
        const resolved = key === 'rel' ? path.resolve(dir, value) : path.resolve(value);
        extra.push(resolved);
        if (resolved.startsWith(stash)) continue; // 흔한 경우 — 해시가 이미 글자에 있다
        const real = await fsp.realpath(resolved).catch(() => null);
        if (real) extra.push(real);
      }
    }
  } catch { /* 깨진 파일은 원문 글자만 본다 */ }
  return `${text}\n${extra.join('\n')}`.toLowerCase();
}

// 주어진 프로젝트들이 언급하는 해시. unreadable은 내용을 확인할 수 없었던 파일이다(있으면 지우지 않는다).
async function mentioned(root, files, hashes) {
  const used = new Set();
  const unreadable = [];
  await pool(files, async (file) => {
    if (used.size === hashes.length) return;
    const text = await readText(file);
    if (text === null) { unreadable.push(file); return; }
    const hay = await haystack(root, file, text);
    for (const hash of hashes) if (hay.includes(hash)) used.add(hash);
  });
  return { used, unreadable: unreadable.sort() };
}

// <root>/.wcompare-notes/<hash>가 함께 옮겨도 되는 동기화 메모 폴더인지 확인한다. { abs, stat, id } 또는 { reason, missing? }.
// 링크가 아닌 실제 폴더이고 작업 폴더 안의 제자리에 있으며, 메모 파일(*.json)과 숨김 임시 파일만 들어 있어야 한다.
const NOTE_FILE = /\.json$/i;
async function inspectNotes(root, hash) {
  const folder = path.join(root, NOTES);
  const dir = path.join(folder, hash);
  try {
    if (!HASH.test(hash)) return { reason: '해시가 올바르지 않습니다' };
    const parent = await fsp.lstat(folder);
    if (!parent.isDirectory()) return { reason: `${NOTES}가 일반 폴더가 아닙니다` };
    const stat = await fsp.lstat(dir);
    if (!stat.isDirectory()) return { reason: '링크이거나 폴더가 아닙니다' };
    if (await fsp.realpath(dir) !== dir || !inside(root, dir)) return { reason: '경로가 작업 폴더와 일치하지 않습니다' };
    for (const dirent of await fsp.readdir(dir, { withFileTypes: true })) {
      if (!dirent.isFile() || !(dirent.name.startsWith('.') || NOTE_FILE.test(dirent.name))) {
        return { reason: `메모가 아닌 항목(${dirent.name})이 들어 있습니다` };
      }
    }
    return { abs: dir, stat, id: `${stat.dev}:${stat.ino}` };
  } catch (error) {
    return error.code === 'ENOENT' ? { missing: true, reason: '폴더가 없습니다' } : { reason: `읽을 수 없습니다 (${error.code || error.message})` };
  }
}

// <root>/stash/<hash>가 지워도 되는 관리 폴더인지 확인한다. { abs, stat, id } 또는 { reason, missing? }.
async function inspectStash(root, hash) {
  const stash = path.join(root, 'stash');
  const dir = path.join(stash, hash);
  let stat;
  try {
    if (!HASH.test(hash) || !(await fsp.lstat(stash)).isDirectory()) return { reason: 'stash가 일반 폴더가 아닙니다' };
    stat = await fsp.lstat(dir);
  } catch (error) {
    return error.code === 'ENOENT' ? { missing: true, reason: '폴더가 없습니다' } : { reason: `읽을 수 없습니다 (${error.code || error.message})` };
  }
  if (!stat.isDirectory()) return { reason: '링크이거나 폴더가 아닙니다' };
  try {
    if (await fsp.realpath(dir) !== dir) return { reason: '경로가 작업 폴더의 stash와 일치하지 않습니다' };
    const file = path.join(dir, 'project.json');
    const info = await fsp.lstat(file);
    if (!info.isFile() || info.size > MAX_INFO_BYTES) return { reason: 'project.json을 확인할 수 없습니다' };
    const text = await fsp.readFile(file, 'utf8');
    const data = JSON.parse(text);
    if (data?.format !== PAPER_FORMAT || data.sourceHash !== hash || typeof data.name !== 'string'
      || path.basename(data.name) !== data.name || !/\.pdf$/i.test(data.name)) {
      return { reason: 'project.json이 이 보관 자료와 일치하지 않습니다' };
    }
    return { abs: dir, stat, id: `${stat.dev}:${stat.ino}:${sha(text)}` };
  } catch { return { reason: 'project.json을 확인할 수 없습니다' }; }
}

function doomedTest(root, targets) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || !Array.isArray(targets) || !targets.length
    || targets.some(target => typeof target?.rel !== 'string' || typeof target.before?.abs !== 'string'
      || target.before.abs === root || !inside(root, target.before.abs))) {
    throw new Error('삭제할 항목이 올바르지 않습니다.');
  }
  return abs => targets.some(({ before }) => abs === before.abs || (before.kind === 'dir' && abs.startsWith(before.abs + path.sep)));
}

async function plan(root, targets) {
  const doomed = doomedTest(root, targets);
  const { files, problems, folders } = await scan(root);
  const warnings = new Set();
  const wanted = new Set();
  const projects = []; // 지워질 프로젝트와 내용 지문 — execute가 바뀌지 않았는지 확인한다
  const read = await pool(files.filter(doomed), async (file) => {
    const notes = [];
    const text = await readText(file);
    const hashes = text === null ? null : await references(root, file, text, message => notes.push(message));
    return { file, text, hashes, notes };
  });
  for (const { file, text, hashes, notes } of read) {
    for (const message of notes) warnings.add(message);
    projects.push([file, text === null ? null : sha(text)]);
    if (!hashes) warnings.add(`${relOf(root, file)}: 프로젝트를 읽을 수 없어 연결된 보관 자료를 유지합니다.`);
    else for (const hash of hashes) wanted.add(hash);
  }

  const remove = [];
  const shared = [];
  const stashes = {};
  const notes = []; // 함께 옮길 동기화 메모 폴더(remove에 든 해시의 것만)
  const noteIds = {};
  if (wanted.size) {
    const { used, unreadable } = await mentioned(root, files.filter(file => !doomed(file)), [...wanted]);
    const kept = await held(folders.filter(folder => !doomed(folder)), [...wanted]);
    for (const hash of kept.used) used.add(hash);
    const blockers = [...problems.filter(item => !doomed(item)), ...unreadable, ...kept.unreadable];
    let blocked = false;
    for (const hash of [...wanted].sort()) {
      const info = await inspectStash(root, hash);
      if (info.missing) continue;
      if (used.has(hash)) shared.push(path.join(root, 'stash', hash));
      else if (blockers.length) blocked = true;
      else if (info.reason) warnings.add(`보관 자료 ${short(hash)}: ${info.reason}. 유지합니다.`);
      else {
        remove.push(info.abs);
        stashes[hash] = info.id;
        const note = await inspectNotes(root, hash);
        if (note.id) { notes.push(note.abs); noteIds[hash] = note.id; }
        else if (!note.missing) warnings.add(`동기화 메모 ${short(hash)}: ${note.reason}. 유지합니다.`);
      }
    }
    if (blocked) {
      const more = blockers.length > 1 ? ` 외 ${blockers.length - 1}개` : '';
      warnings.add(`내용을 확인할 수 없는 항목(${relOf(root, blockers[0])}${more})이 있어 보관 자료를 유지합니다.`);
    }
  }
  // 메모 폴더가 없으면 서명은 예전과 같다. 있으면 그 정체(dev:ino)까지 확인받은 것으로 묶는다.
  const signed = [projects, stashes, shared];
  if (notes.length) signed.push(noteIds);
  return { remove, shared, notes, warnings: [...warnings], stashes, noteIds, signature: sha(JSON.stringify(signed)) };
}

async function execute(root, targets, planned, { trash, changed, check } = {}) {
  if (typeof trash !== 'function') throw new Error('휴지통을 사용할 수 없습니다.');
  if (!planned || typeof planned.signature !== 'string') throw new Error('삭제 계획이 올바르지 않습니다.');
  const guard = () => { if (typeof check === 'function') check(); };
  const notify = (rel, before) => { try { changed?.(rel, before); } catch { /* 파일 변경은 이미 끝났다 */ } };

  guard();
  const fresh = await plan(root, targets);
  guard();
  if (fresh.signature !== planned.signature) throw new Error(CHANGED);

  const errors = [];
  let stopped = false;
  for (const target of targets) {
    try { guard(); } catch (error) { errors.push(error.message); stopped = true; break; }
    try { await workspace.trashItem(root, target.rel, target.before, trash); }
    catch (error) { errors.push(`${path.basename(target.before.abs)}: ${error.message}`); continue; }
    notify(target.rel, target.before);
  }

  let kept = 0;
  if (fresh.remove.length && !stopped) {
    // 지금 디스크에 남아 있는 모든 프로젝트(옮기지 못한 것, 그 사이 동기화된 것 포함)를 다시 본다.
    const { files, problems, folders } = await scan(root);
    let used = new Set();
    let uncertain = problems.length > 0;
    if (!uncertain) {
      const seen = await mentioned(root, files, Object.keys(fresh.stashes));
      const kept = await held(folders, Object.keys(fresh.stashes));
      used = new Set([...seen.used, ...kept.used]);
      uncertain = seen.unreadable.length > 0 || kept.unreadable.length > 0;
    }
    for (const dir of fresh.remove) {
      const hash = path.basename(dir);
      if (uncertain || used.has(hash)) { kept += 1; continue; }
      const info = await inspectStash(root, hash);
      if (info.id !== fresh.stashes[hash]) { errors.push(`보관 자료 ${short(hash)}: 내용이 바뀌어 유지했습니다.`); continue; }
      try { guard(); } catch (error) { errors.push(error.message); stopped = true; break; }
      try { await trash(info.abs); }
      catch (error) { errors.push(`보관 자료 ${short(hash)}: 휴지통으로 옮기지 못했습니다 (${error?.code || error?.message || error}).`); continue; }
      const left = await fsp.lstat(info.abs).catch(() => null);
      if (left && left.ino === info.stat.ino && left.dev === info.stat.dev) {
        errors.push(`보관 자료 ${short(hash)}: 휴지통으로 옮기지 못했습니다.`);
        continue;
      }
      notify(`stash/${hash}`, { abs: info.abs, stat: info.stat, kind: 'dir' });

      // 보관 폴더가 실제로 간 뒤에만 같은 해시의 동기화 메모를 옮긴다. 확인받은 그 폴더(dev:ino)일 때만.
      const expected = fresh.noteIds?.[hash];
      if (!expected) continue;
      const note = await inspectNotes(root, hash);
      if (note.missing) continue; // 그 사이 다른 기기에서 이미 지워졌다
      if (note.id !== expected) { errors.push(`동기화 메모 ${short(hash)}: 내용이 바뀌어 유지했습니다.`); continue; }
      try { guard(); } catch (error) { errors.push(error.message); stopped = true; break; }
      try { await trash(note.abs); }
      catch (error) { errors.push(`동기화 메모 ${short(hash)}: 휴지통으로 옮기지 못했습니다 (${error?.code || error?.message || error}).`); continue; }
      const stays = await fsp.lstat(note.abs).catch(() => null);
      if (stays && stays.ino === note.stat.ino && stays.dev === note.stat.dev) {
        errors.push(`동기화 메모 ${short(hash)}: 휴지통으로 옮기지 못했습니다.`);
      }
    }
  }
  if (kept) errors.push(`보관 자료 ${kept}개는 아직 참조하는 프로젝트가 있거나 확인할 수 없어 유지했습니다.`);
  if (stopped && fresh.remove.length) errors.push('삭제를 중단했습니다. 남은 보관 자료는 유지했습니다.');
  if (errors.length) throw new Error(errors.join('\n'));
  return true;
}

module.exports = { plan, execute };
