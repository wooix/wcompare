const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const paperProjects = require('./paperProjects');
const { serialize } = require('./projectFile');
const { isInside } = require('./projectSaveDecision');
const reader = require('./paperExplanation');
const projectState = require('./readerProjectState');

const exec = promisify(execFile);
const EXT = 'wcbundle';
const FORMAT = 'wcompare-project-bundle';
const SIDES = ['left', 'right'];
const HASH = /^[a-f0-9]{64}$/;
const AREAS = new Set(['original', 'translation', 'annotations', 'ai', 'explanation', 'interpretation']);
const worker = path.resolve(__dirname, '../../resources/projectArchive.py');
const titleFor = value => Array.from(String(value).replace(/[\\/:*\x00-\x1f\x7f]/g, '_').trim()).slice(0, 60).join('') || 'wcompare';
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

function fileExists(file) {
  try { return fs.lstatSync(file).isFile(); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

async function zip(action, input, output) {
  try {
    await exec(process.env.WCOMPARE_PYTHON || '/usr/bin/python3', [worker, action, input, output], {
      timeout: 20 * 60 * 1000, maxBuffer: 64 * 1024,
    });
  } catch (error) {
    throw new Error(error.stderr?.trim() || '프로젝트 묶음 처리에 실패했습니다.');
  }
}

function copySaved(source, destination) {
  const stat = fs.lstatSync(source);
  if (stat.isDirectory()) {
    fs.mkdirSync(destination, { recursive: true });
    for (const name of fs.readdirSync(source)) {
      // Builds are published atomically. Do not back up their temporary workspaces.
      if (name.startsWith('.work-') || name.startsWith('.links-') || name.startsWith('.units-') || name.endsWith('.tmp')) continue;
      copySaved(path.join(source, name), path.join(destination, name));
    }
  } else if (stat.isFile()) {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL);
  } else {
    throw new Error('프로젝트에 파일 링크 또는 특수 파일이 있습니다.');
  }
}

function readerOrigins(paper) {
  if (!paper || !fileExists(paper.source)) return [];
  return ['web', 'interpretation'].map(kind => reader.identity(paper.source, undefined, kind).key);
}

const carriedState = (root, origin) => path.join(root, 'annotations', 'reader-state', `${origin}.json`);

function portablePaths(paper, document) {
  return path.posix.join('papers', paper.data.sourceHash,
    document === 'translation' ? 'translation' : 'original',
    path.basename(document === 'translation' ? paper.translation : paper.source));
}

function readJson(file, maxBytes) {
  if (fs.statSync(file).size > maxBytes) throw new Error('프로젝트 묶음의 설정 파일이 너무 큽니다.');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function collect(stage, snapshot, storageDir, name) {
  const mode = snapshot.mode === 'pdf' ? 'pdf' : 'diff';
  const files = {};
  const papers = new Map();
  for (const side of SIDES) {
    const input = snapshot.files?.[side];
    if (!input) { files[side] = null; continue; }
    if (mode === 'pdf') {
      const paper = paperProjects.ensure(storageDir, input);
      const document = paper.document || 'original';
      files[side] = portablePaths(paper, document);
      papers.set(paper.data.sourceHash, paper);
    } else {
      const extension = path.extname(input);
      files[side] = path.posix.join('documents', side,
        titleFor(path.basename(input, extension)) + Array.from(extension.replace(/[\\/:*\x00-\x1f]/g, '_')).slice(0, 12).join(''));
      fs.mkdirSync(path.join(stage, 'documents', side), { recursive: true });
      fs.copyFileSync(input, path.join(stage, files[side]), fs.constants.COPYFILE_EXCL);
    }
  }
  if (!files.left && !files.right) throw new Error('내보낼 프로젝트를 먼저 열어 주세요.');
  for (const [id, paper] of papers) {
    const root = path.join(stage, 'papers', id);
    fs.mkdirSync(root, { recursive: true });
    write(path.join(root, 'project.json'), { ...paper.data, aliases: [], translationAliases: [], legacyImported: true });
    for (const area of AREAS) {
      const source = path.join(paper.root, area);
      if (fs.existsSync(source)) copySaved(source, path.join(root, area));
    }
  }
  if (papers.size === 1 && (!files.left || !files.right)) {
    const paper = papers.values().next().value;
    const active = files.left ? 'left' : 'right';
    const missing = active === 'left' ? 'right' : 'left';
    const other = files[active] === portablePaths(paper, 'translation') ? 'original' : 'translation';
    if (fileExists(path.join(stage, portablePaths(paper, other)))) files[missing] = portablePaths(paper, other);
  }
  const manifest = { format: FORMAT, version: 1, name, mode, files, view: snapshot.view, papers: [...papers.keys()] };
  return { manifest, papers };
}

async function exportTo(archive, snapshot, storageDir, name, { readReaderState, check } = {}) {
  const destination = path.resolve(archive);
  // Anywhere in the workspace is fine except the stash, which holds only managed paper folders.
  const stash = paperProjects.stashDir(paperProjects.workspaceRoot(storageDir));
  const resolved = path.join(fs.realpathSync(path.dirname(destination)), path.basename(destination));
  if (resolved === stash || isInside(stash, resolved)) {
    throw new Error('작업 폴더의 stash 폴더 바깥에 묶음을 내보내 주세요.');
  }
  const scratch = fs.mkdtempSync(path.join(path.dirname(destination), '.wcompare-export-'));
  try {
    const stage = path.join(scratch, 'content');
    const pending = path.join(scratch, 'bundle.zip');
    fs.mkdirSync(stage);
    check?.();
    const { manifest, papers } = collect(stage, snapshot, storageDir, titleFor(name));
    const states = {};
    for (const paper of papers.values()) {
      for (const origin of readerOrigins(paper)) {
        const saved = async (address) => {
          const values = await readReaderState?.(address);
          return values && Object.keys(values).length ? values : null;
        };
        const location = projectState.locate(paper.source, origin);
        if (!location) {
          const values = await saved(origin);
          if (values) states[origin] = values;
          continue;
        }
        // A project folder's own paper carries its reader settings in the annotations area. A folder
        // whose reader has not written that file yet is read from its own reader address, and only one
        // that has never saved any falls back to the settings of the shared reader address.
        const root = fs.realpathSync(path.join(stage, 'papers', paper.data.sourceHash));
        const carried = { root, key: origin, file: carriedState(root, origin) };
        if (projectState.read(carried.file, origin)) continue;
        const values = await saved(location.host) || await saved(origin);
        if (values) projectState.write(carried, projectState.sanitize(values));
      }
    }
    write(path.join(stage, 'manifest.json'), manifest);
    write(path.join(stage, 'reader-state.json'), states);
    await zip('pack', stage, pending);
    fs.renameSync(pending, destination);
    return destination;
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const data of fs.createReadStream(file)) hash.update(data);
  return hash.digest('hex');
}

async function inspect(stage) {
  const manifest = readJson(path.join(stage, 'manifest.json'), 64 * 1024);
  if (manifest?.format !== FORMAT || manifest.version !== 1 || !['diff', 'pdf'].includes(manifest.mode)
    || !Array.isArray(manifest.papers) || manifest.papers.length > 2
    || new Set(manifest.papers).size !== manifest.papers.length) {
    throw new Error('지원하는 wcompare 프로젝트 묶음이 아닙니다.');
  }
  const papers = new Map();
  const available = new Set();
  for (const id of manifest.papers) {
    if (typeof id !== 'string' || !HASH.test(id)) throw new Error('묶음의 논문 ID가 올바르지 않습니다.');
    const root = path.join(stage, 'papers', id);
    readJson(path.join(root, 'project.json'), 4 * 1024 * 1024);
    const paper = paperProjects.read(root);
    if (!paper || paper.data.sourceHash !== id || !fileExists(paper.source) || await digest(paper.source) !== id) {
      throw new Error('묶음의 원문 PDF가 누락되었거나 내용이 손상되었습니다.');
    }
    if (fs.readdirSync(root).some(name => name !== 'project.json' && !AREAS.has(name))) {
      throw new Error('묶음의 논문 폴더 구성이 올바르지 않습니다.');
    }
    available.add(portablePaths(paper, 'original'));
    if (fileExists(paper.translation)) available.add(portablePaths(paper, 'translation'));
    papers.set(id, paper);
  }
  if (manifest.mode === 'diff' && papers.size || manifest.mode === 'pdf' && !papers.size) {
    throw new Error('묶음의 프로젝트 종류와 파일이 일치하지 않습니다.');
  }
  const files = Object.fromEntries(SIDES.map(side => {
    const value = manifest.files?.[side];
    if (value == null) return [side, null];
    const documentPath = typeof value === 'string' && value === path.posix.join('documents', side, path.posix.basename(value));
    if (manifest.mode === 'pdf' ? !available.has(value) : !documentPath || !fileExists(path.join(stage, value))) {
      throw new Error('묶음에 연결된 파일이 누락되었습니다.');
    }
    return [side, value];
  }));
  if (!files.left && !files.right) throw new Error('묶음에 연결된 파일이 없습니다.');
  const stateFile = path.join(stage, 'reader-state.json');
  const states = fileExists(stateFile) ? readJson(stateFile, 48 * 1024 * 1024) : {};
  return { manifest, papers, files, states };
}

// Turns an unpacked PDF bundle into a throwaway stash (<stage>/stash/<hash>/…) with a project file
// beside it, for projectFolders.create to copy into a project folder of its own. The shared stash and
// the shared reader addresses are not touched: reader settings stay in each paper's annotations area,
// where the new folder's reader finds them, and settings listed by an older bundle become such files.
function stagePrivate(stage, { manifest, papers, files, states }) {
  const root = fs.realpathSync(stage);
  for (const paper of papers.values()) {
    const home = fs.realpathSync(paper.root);
    for (const origin of readerOrigins(paper)) {
      const file = carriedState(home, origin);
      const carried = projectState.read(file, origin);
      if (carried && !carried.invalid) continue;
      const listed = projectState.sanitize(states && typeof states === 'object' && Object.hasOwn(states, origin) ? states[origin] : null);
      if (Object.keys(listed).length) projectState.write({ root: home, key: origin, file }, listed);
    }
    write(path.join(home, 'project.json'), { ...paper.data, aliases: [], translationAliases: [],
      portableImported: true, legacyImported: true });
  }
  fs.renameSync(path.join(root, 'papers'), path.join(root, 'stash'));
  const resolved = Object.fromEntries(SIDES.map(side =>
    [side, files[side] ? path.join(root, 'stash', files[side].slice('papers/'.length)) : null]));
  const snapshot = { mode: 'pdf', files: resolved, view: manifest.view, managedMarkers: true };
  if (papers.size === 1) {
    const live = paperProjects.read(path.join(root, 'stash', papers.keys().next().value));
    fs.writeFileSync(live.projectFile, serialize(snapshot, live.projectFile));
  }
  const projectPath = path.join(root, titleFor(manifest.name) + '.wcproj');
  fs.writeFileSync(projectPath, serialize(snapshot, projectPath), { flag: 'wx' });
  return projectPath;
}

// isolated: a PDF bundle is only unpacked and prepared in a hidden folder of the workspace, returned
// as `staging`. The caller builds a project folder from projectPath and then removes `staging`.
async function importFrom(archive, storageDir, { accessReaderState, confirmReplace, check, checkConflicts, isolated = false } = {}) {
  // The workspace must already exist; only the stash and its own subfolders are created here.
  const workspace = paperProjects.workspaceRoot(storageDir);
  const stash = () => paperProjects.makeDirectory(paperProjects.stashDir(workspace));
  let projects = isolated ? null : stash();
  const stage = fs.mkdtempSync(path.join(projects || workspace, '.wcompare-import-'));
  const token = randomUUID();
  let backup = null;
  const existing = id => paperProjects.plainDirectory(path.join(projects, id));
  const records = [];
  const previousStates = new Map();
  let newProject = null;
  const nameProject = name => path.join(newProject, titleFor(name) + '.wcproj');
  let completed = false;
  let movedProject = false;
  let changedStates = false;
  let handedOver = false;
  try {
    await zip('unpack', archive, stage);
    const { manifest, papers, files, states } = await inspect(stage);
    if (isolated && manifest.mode === 'pdf' && files.left) {
      check?.();
      const projectPath = stagePrivate(stage, { manifest, papers, files, states });
      handedOver = completed = true;
      return { projectPath, backup: null, staging: stage };
    }
    projects ||= stash();
    backup = path.join(projects, '.backups', token);
    newProject = path.join(projects, '.imported', token);
    const conflicts = [...papers.keys()].filter(existing);
    checkConflicts?.(conflicts);
    if (conflicts.length && !(await confirmReplace?.(conflicts.map(id => papers.get(id).data.name)))) return null;
    // Imported papers are installed in the shared stash, whose readers keep their settings under the
    // shared reader address. Settings a project folder carried in its annotations area go there too;
    // the carried file itself is not installed, so it can never go stale beside the shared copy.
    const incoming = new Map();
    for (const paper of papers.values()) {
      for (const origin of readerOrigins(paper)) {
        const carried = projectState.read(carriedState(paper.root, origin), origin);
        const listed = states && typeof states === 'object' && Object.hasOwn(states, origin) ? states[origin] : null;
        incoming.set(origin, listed || (carried && !carried.invalid ? carried.state : {}));
      }
    }
    const origins = [...incoming.keys()];
    for (const origin of origins) {
      if (accessReaderState) previousStates.set(origin, await accessReaderState(origin));
    }
    if (accessReaderState && origins.length) {
      changedStates = true;
      for (const origin of origins) await accessReaderState(origin, incoming.get(origin));
      for (const paper of papers.values()) {
        fs.rmSync(path.join(paper.root, 'annotations', 'reader-state'), { recursive: true, force: true }); // unpacked copy only
      }
    }
    check?.();
    if ([...papers.keys()].some(id => existing(id) !== conflicts.includes(id))) {
      throw new Error('가져오는 동안 대상 프로젝트가 바뀌었습니다. 다시 시도해 주세요.');
    }
    checkConflicts?.(conflicts);
    if (conflicts.length) {
      paperProjects.makeDirectory(path.dirname(backup));
      fs.mkdirSync(backup);
      write(path.join(backup, 'reader-state.json'), Object.fromEntries(previousStates));
    }
    for (const [id, paper] of papers) {
      const target = path.join(projects, id);
      const old = paperProjects.read(target);
      write(path.join(paper.root, 'project.json'), { ...paper.data, aliases: old?.data.aliases || [],
        translationAliases: old?.data.translationAliases || [], portableImported: true, legacyImported: true });
      const record = { target, saved: null, installed: false };
      records.push(record);
      if (conflicts.includes(id)) {
        const saved = path.join(backup, id);
        fs.renameSync(target, saved);
        record.saved = saved;
      }
      fs.renameSync(paper.root, target);
      record.installed = true;
      paperProjects.savedSnapshot(paperProjects.read(target));
    }
    const resolved = Object.fromEntries(SIDES.map(side => {
      const file = files[side];
      return [side, !file ? null : manifest.mode === 'pdf' ? path.join(projects, file.slice('papers/'.length))
        : path.join(newProject, file)];
    }));
    const snapshot = { mode: manifest.mode, files: resolved, view: manifest.view, managedMarkers: true };
    if (papers.size === 1) {
      const live = paperProjects.read(path.join(projects, papers.keys().next().value));
      fs.writeFileSync(live.projectFile, serialize(snapshot, live.projectFile));
    }
    const projectPath = nameProject(manifest.name);
    const text = serialize(snapshot, projectPath);
    paperProjects.makeDirectory(path.dirname(newProject));
    fs.mkdirSync(newProject);
    movedProject = true;
    if (manifest.mode === 'diff') fs.renameSync(path.join(stage, 'documents'), path.join(newProject, 'documents'));
    fs.writeFileSync(projectPath, text, { flag: 'wx' });
    completed = true;
    return { projectPath, backup: conflicts.length ? backup : null };
  } finally {
    if (!completed) {
      if (movedProject) fs.rmSync(newProject, { recursive: true, force: true });
      for (const { target, saved, installed } of records.reverse()) {
        if (installed) fs.rmSync(target, { recursive: true, force: true });
        if (saved) fs.renameSync(saved, target);
      }
      if (changedStates) for (const [origin, values] of previousStates) {
        try { await accessReaderState(origin, values); }
        catch (restoreError) { console.error(restoreError); }
      }
    }
    if (!handedOver) fs.rmSync(stage, { recursive: true, force: true });
  }
}

module.exports = { EXT, titleFor, exportTo, importFrom };
