// src/main/stashMigration.js — 예전 storageDir/projects 를 workspaceDir/stash + 보이는 .wcproj 로 옮긴다.
// electron 미의존. 복사 → 검증 → (안전할 때만) 예전 폴더를 백업 이름으로 바꾸는 순서라 실패해도 예전 자료는 그대로다.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parse, MAX_BYTES } = require('./projectFile');
const paperProjects = require('./paperProjects');

const HASH = /^[a-f0-9]{64}$/;
const FOREIGN = /(?:^|\/)projects\/([a-f0-9]{64})\/(.+)$/;
const MANIFEST = '.migration.json';
const CONFLICTS = '.conflicts';
const MAX_DEPTH = 8;

const lstat = file => { try { return fs.lstatSync(file); } catch { return null; } };
const isFile = file => !!lstat(file)?.isFile();
const inside = (root, file) => {
  const relative = path.relative(root, file);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : null;
};

function digest(file) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(1 << 20);
  const handle = fs.openSync(file, 'r');
  try {
    for (let size; (size = fs.readSync(handle, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, size));
  } finally { fs.closeSync(handle); }
  return hash.digest('hex');
}

// 임시 파일로 복사해 내용을 확인한 뒤에만 제자리에 놓는다. 이미 있는 파일은 절대 덮어쓰지 않는다.
function copyVerified(source, destination, sourceDigest) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
    if (digest(temporary) !== (sourceDigest || digest(source))) throw new Error(`복사한 파일을 검증하지 못했습니다: ${source}`);
    const stat = fs.statSync(source);
    try { fs.utimesSync(temporary, stat.atime, stat.mtime); } catch { /* 시간 보존은 선택 사항 */ }
    if (lstat(destination)) throw new Error(`대상 파일이 이미 있습니다: ${destination}`);
    fs.renameSync(temporary, destination);
  } finally { fs.rmSync(temporary, { force: true }); }
}

// 없는 파일만 채운다. 같은 자리에 내용이 다른 파일이 있으면 가져온 쪽을 충돌 보관소에 따로 둔다.
function mergeTree(source, destination, conflictRoot, relative, report) {
  const existing = lstat(destination);
  if (existing && !existing.isDirectory()) throw new Error(`보관 폴더를 만들 수 없습니다: ${destination}`);
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const from = path.join(source, entry.name);
    const to = path.join(destination, entry.name);
    const rel = path.join(relative, entry.name);
    const target = lstat(to);
    if (entry.isDirectory()) {
      if (target && !target.isDirectory()) {
        report.conflicts++;
        mergeTree(from, path.join(conflictRoot, 'type-mismatch', rel), conflictRoot, rel, report);
      } else mergeTree(from, to, conflictRoot, rel, report);
    } else if (entry.isFile()) {
      if (!target) { copyVerified(from, to); continue; }
      const sum = digest(from);
      if (target.isFile() && target.size === fs.statSync(from).size && digest(to) === sum) continue;
      report.conflicts++;
      const kept = path.join(conflictRoot, sum.slice(0, 16), rel);
      const previous = lstat(kept);
      if (previous?.isFile() && digest(kept) === sum) continue;
      if (previous) throw new Error(`충돌 보관 파일을 만들 수 없습니다: ${kept}`);
      copyVerified(from, kept, sum);
    } else report.skipped++; // 심볼릭 링크 등은 따라가지 않는다. 예전 폴더(백업)에 그대로 남는다.
  }
}

function findLoose(directory, relative, depth, found) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const rel = path.join(relative, entry.name);
    if (entry.isDirectory()) {
      if ((depth === 0 && HASH.test(entry.name)) || depth >= MAX_DEPTH) continue;
      findLoose(path.join(directory, entry.name), rel, depth + 1, found);
    } else if (entry.isFile() && /\.wcproj$/i.test(entry.name)) found.push(rel);
  }
  return found;
}

function loadManifest(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data && typeof data.entries === 'object' && !Array.isArray(data.entries)) return data.entries;
  } catch { /* 처음 실행 */ }
  return {};
}

function saveManifest(file, entries) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function backupName(old) {
  const now = new Date();
  const pad = value => String(value).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  for (let index = 1; index < 100; index++) {
    const candidate = path.join(path.dirname(old), `projects-backup-${stamp}${index > 1 ? `-${index}` : ''}`);
    if (!lstat(candidate)) return candidate;
  }
  return null;
}

function migrateProjects(storageDir, workspaceDir, helpers) {
  const empty = { count: 0, backup: null, paths: [] };
  const old = path.join(path.resolve(storageDir), 'projects');
  if (!lstat(old)?.isDirectory()) return empty; // 없거나 심볼릭 링크면 건드리지 않는다.
  const oldReal = fs.realpathSync(old);
  const entries = fs.readdirSync(old, { withFileTypes: true });
  const hashes = entries.filter(entry => entry.isDirectory() && HASH.test(entry.name)).map(entry => entry.name).sort();
  const loose = findLoose(old, '', 0, []);
  if (!hashes.length && !loose.length) return empty;

  const { ensureProject, copyProject } = helpers || require('./workspaceProjects');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const root = fs.realpathSync(workspaceDir);
  if (root === oldReal || inside(oldReal, root)) throw new Error('작업 폴더는 기존 projects 폴더 밖에 있어야 합니다.');
  const stash = path.join(root, 'stash');
  const stashStat = lstat(stash);
  if (stashStat && !stashStat.isDirectory()) throw new Error('stash 폴더를 사용할 수 없습니다.');
  fs.mkdirSync(stash, { recursive: true });

  // 1) 관리 논문 자료를 stash/<sha> 로 복사·병합한다.
  const report = { conflicts: 0, skipped: 0 };
  const papers = new Map();
  for (const hash of hashes) {
    const target = path.join(stash, hash);
    if (lstat(target)?.isSymbolicLink()) throw new Error(`stash 항목을 사용할 수 없습니다: ${hash}`);
    mergeTree(path.join(old, hash), target, path.join(stash, CONFLICTS, hash), '', report);
    const paper = paperProjects.read(target);
    if (!paper || paper.data.sourceHash !== hash || !isFile(paper.source)) continue; // 자료는 보존하되 프로젝트로는 만들지 않는다.
    if (!isFile(paper.projectFile)) paperProjects.savedSnapshot(paper);
    papers.set(hash, paper);
  }

  const manifestFile = path.join(stash, MANIFEST);
  const manifest = loadManifest(manifestFile);
  const paths = [];
  const covered = new Set();
  let pinned = false; // 옮긴 프로젝트가 아직 예전 projects 안의 파일을 가리키면 폴더 이름을 바꾸지 않는다.
  const visible = (key, create) => {
    const known = typeof manifest[key] === 'string' ? path.resolve(root, manifest[key]) : null;
    let file = known && inside(root, known) && isFile(known) ? known : null;
    if (!file) {
      file = create();
      if (typeof file !== 'string' || !isFile(file)) throw new Error('프로젝트 파일을 만들지 못했습니다.');
      manifest[key] = path.relative(root, file);
      saveManifest(manifestFile, manifest);
    }
    if (!paths.includes(file)) paths.push(file);
  };

  const remap = candidates => {
    for (const candidate of candidates) {
      const local = inside(oldReal, candidate) || inside(old, candidate);
      const parts = local ? local.split(path.sep) : null;
      const foreign = candidate.replace(/\\/g, '/').match(FOREIGN);
      for (const segments of [parts, foreign && [foreign[1], ...foreign[2].split('/')]]) {
        if (!segments || segments.length < 2 || !HASH.test(segments[0])) continue;
        const target = path.join(stash, ...segments);
        if (inside(path.join(stash, segments[0]), target) && isFile(target)) return target;
      }
    }
    return null;
  };

  // 2) 사용자가 이름 붙인 낱개 프로젝트를 먼저 옮긴다.
  for (const rel of loose) {
    const file = path.join(old, rel);
    let project, raw;
    try {
      if (fs.statSync(file).size > MAX_BYTES) continue;
      const text = fs.readFileSync(file, 'utf8');
      raw = JSON.parse(text);
      project = parse(text, file);
    } catch { continue; } // 열 수 없는 파일은 예전 폴더(백업)에 그대로 둔다.
    const files = {};
    for (const side of ['left', 'right']) {
      const entry = raw.files?.[side];
      const candidates = [];
      if (typeof entry?.rel === 'string' && entry.rel) candidates.push(path.resolve(path.dirname(file), entry.rel));
      if (typeof entry?.abs === 'string' && entry.abs) candidates.push(entry.abs);
      const current = project.files[side]?.path || null;
      files[side] = remap(candidates) || current;
      if (files[side] && (inside(old, files[side]) || inside(oldReal, files[side]))) pinned = true;
    }
    const hash = files.left ? (inside(stash, files.left) || '').split(path.sep)[0] : '';
    const paper = papers.get(hash);
    if (project.mode === 'pdf' && paper && files.left === paper.source
        && (!files.right || inside(paper.root, files.right))) covered.add(hash);
    const snapshot = { mode: project.mode, files, view: project.view, markers: project.markers,
      ...(project.managedMarkers && { managedMarkers: true }) };
    const relDir = path.dirname(rel) === '.' ? '' : path.dirname(rel);
    visible(`loose:${rel.split(path.sep).join('/')}:${digest(file)}`, () => copyProject(root, relDir, snapshot, path.basename(rel)));
  }

  // 3) 낱개 프로젝트가 없는 논문만 자동 프로젝트를 만든다.
  for (const [hash, paper] of papers) {
    if (!covered.has(hash)) visible(`auto:${hash}`, () => ensureProject(root, '', paper));
  }

  // 4) 모두 성공했을 때만 예전 폴더를 백업 이름으로 바꾼다.
  let backup = null;
  if (!pinned && lstat(old)?.isDirectory()) {
    const candidate = backupName(old);
    try { if (candidate) { fs.renameSync(old, candidate); backup = candidate; } } catch { /* 다음 실행에서 다시 시도한다. */ }
  }
  return { count: paths.length, backup, paths, conflicts: report.conflicts, skipped: report.skipped };
}

module.exports = { migrateProjects };
