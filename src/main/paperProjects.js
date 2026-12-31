const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { serialize, parse } = require('./projectFile');
const summaryStore = require('./summaryStore');
const markerStore = require('./markerStore');
const explanation = require('./paperExplanation');
const { translationCandidates } = require('./transpaper');

const FORMAT = 'wcompare-paper-project';
const NOTE_DEFAULTS = { general: '', review: '강점\n-\n-\n-\n\n약점\n-\n-\n-\n\n제안\n-' };
const MAX_NOTE_CHARS = 200000;
const MAX_PAGE_NOTES = 5000;
const PAGE_KEY = /^[1-9]\d{0,5}$/;
const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const isFile = file => { try { return fs.lstatSync(file).isFile(); } catch { return false; } };

// Paper projects live in <workspace>/stash/<sha256>. The workspace may be a cloud folder, so the
// stash and its paper folders must be plain directories, and nothing above the stash is ever created:
// a disconnected workspace must fail instead of being silently rebuilt as an empty local folder.
const stashDir = workspaceDir => path.join(workspaceDir, 'stash');

function plainDirectory(dir) {
  let stat;
  try { stat = fs.lstatSync(dir); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (!stat.isDirectory()) throw new Error('작업 폴더의 보관 위치가 링크이거나 폴더가 아닙니다. 확인한 뒤 다시 시도해 주세요.');
  return true;
}

// Creates one level only; the parent must already exist.
function makeDirectory(dir) {
  if (!plainDirectory(dir)) {
    try { fs.mkdirSync(dir); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    plainDirectory(dir);
  }
  return dir;
}

function workspaceRoot(workspaceDir) {
  try {
    const root = fs.realpathSync(workspaceDir);
    if (fs.statSync(root).isDirectory()) return root;
  } catch {}
  throw new Error('작업 폴더를 찾을 수 없습니다. 폴더 연결 상태를 확인해 주세요.');
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n');
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function copyFile(source, destination) {
  if (path.resolve(source) === path.resolve(destination) || isFile(destination)) return;
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.${crypto.randomUUID()}.tmp`;
  try {
    fs.copyFileSync(source, temporary);
    fs.renameSync(temporary, destination);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function read(root) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'project.json'), 'utf8'));
    if (data.format !== FORMAT || !/^[a-f0-9]{64}$/.test(data.sourceHash)) return null;
    if (typeof data.name !== 'string' || path.basename(data.name) !== data.name || !/\.pdf$/i.test(data.name)) return null;
    data.aliases = (Array.isArray(data.aliases) ? data.aliases : []).filter(value =>
      typeof value === 'string' && path.isAbsolute(value)).slice(0, 1000);
    data.translationAliases = (Array.isArray(data.translationAliases) ? data.translationAliases : []).filter(value =>
      typeof value === 'string' && path.isAbsolute(value)).slice(0, 1000);
    const source = path.join(root, 'original', data.name);
    const characters = Array.from(data.name.replace(/\.pdf$/i, ''));
    while (Buffer.byteLength(characters.join('')) > 180) characters.pop();
    const base = characters.join('') || 'paper';
    return { root, data, source, translation: path.join(root, 'translation', `${base}.ko.pdf`),
      projectFile: path.join(root, `${base}.wcproj`),
      explanationDir: path.join(root, 'explanation'), interpretationDir: path.join(root, 'interpretation'), aiDir: path.join(root, 'ai') };
  } catch { return null; }
}

function managed(storageDir, input) {
  const projects = stashDir(storageDir);
  const relative = path.relative(projects, input).split(path.sep);
  if (!/^[a-f0-9]{64}$/.test(relative[0] || '')) return null;
  const root = path.join(projects, relative[0]);
  try { if (!plainDirectory(projects) || !plainDirectory(root)) return null; } catch { return null; }
  return read(root);
}

function savedSnapshot(project) {
  let previous = {};
  try { previous = parse(fs.readFileSync(project.projectFile, 'utf8'), project.projectFile); } catch {}
  const snapshot = {
    mode: 'pdf', files: { left: project.source, right: isFile(project.translation) ? project.translation : null },
    view: previous.view, markers: previous.markers,
  };
  const temporary = `${project.projectFile}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, serialize(snapshot, project.projectFile));
    fs.renameSync(temporary, project.projectFile);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function loadSummary(project) {
  return summaryStore.loadFile(path.join(project.aiDir, project.document === 'translation' ? 'translation-summary.json' : 'summary.json'));
}

const notesPath = project => path.join(project.root, 'annotations', 'paper-notes.json');

// Page notes live beside the general/review notes in the same file, keyed by 1-based page number.
// They belong to the paper, so the original and its translation share them.
function pageNotes(raw) {
  const pages = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return pages;
  const numbers = Object.keys(raw).filter(key => PAGE_KEY.test(key)).map(Number).sort((a, b) => a - b);
  for (const number of numbers.slice(0, MAX_PAGE_NOTES)) {
    const value = raw[number];
    if (typeof value === 'string' && value.trim() && value.length <= MAX_NOTE_CHARS) pages[number] = value;
  }
  return pages;
}

function loadNotes(project) {
  let data;
  try { data = JSON.parse(fs.readFileSync(notesPath(project), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return { ...NOTE_DEFAULTS, pages: {} };
    throw new Error('논문 메모를 읽을 수 없습니다.');
  }
  return { ...Object.fromEntries(Object.entries(NOTE_DEFAULTS).map(([kind, fallback]) =>
    [kind, typeof data?.[kind] === 'string' ? data[kind] : fallback])), pages: pageNotes(data?.pages) };
}

// The whole patch is validated before anything is written, and the file is replaced by rename,
// so a rejected or interrupted save never leaves a partly applied patch behind.
function saveNotes(project, patch) {
  patch = patch || {};
  const values = loadNotes(project);
  for (const kind of Object.keys(NOTE_DEFAULTS)) {
    if (!Object.hasOwn(patch, kind)) continue;
    const value = patch[kind];
    if (typeof value !== 'string' || value.length > MAX_NOTE_CHARS) throw new Error('메모는 탭당 20만 자까지 저장할 수 있습니다.');
    values[kind] = value;
  }
  if (Object.hasOwn(patch, 'pages')) {
    const pages = patch.pages;
    if (!pages || typeof pages !== 'object' || Array.isArray(pages)) throw new Error('페이지 메모 형식이 올바르지 않습니다.');
    for (const [key, value] of Object.entries(pages)) {
      if (!PAGE_KEY.test(key)) throw new Error('페이지 메모의 페이지 번호가 올바르지 않습니다.');
      if (typeof value !== 'string' || value.length > MAX_NOTE_CHARS) throw new Error('메모는 페이지당 20만 자까지 저장할 수 있습니다.');
      if (value.trim()) values.pages[Number(key)] = value;
      else delete values.pages[Number(key)];
    }
    if (Object.keys(values.pages).length > MAX_PAGE_NOTES) throw new Error('페이지 메모가 너무 많습니다.');
  }
  writeJson(notesPath(project), values);
}

function saveSummary(project, parts, meta) {
  const previous = loadSummary(project);
  const hasContent = Object.values(parts || {}).some(value => typeof value === 'string' && value);
  const merged = hasContent ? { ...previous.parts } : {};
  for (const kind of summaryStore.KINDS) if (parts?.[kind]) merged[kind] = parts[kind];
  const prefix = project.document === 'translation' ? 'translation-' : '';
  const result = summaryStore.saveFile(path.join(project.aiDir, `${prefix}summary.json`), project.source, merged,
    { ...previous.meta, ...meta, readingVersions: { ...previous.meta?.readingVersions, ...meta?.readingVersions } });
  for (const [kind, content] of Object.entries(result.parts)) {
    const file = path.join(project.aiDir, `${prefix}${kind}.md`);
    if (content) fs.writeFileSync(file, content + '\n');
    else fs.rmSync(file, { force: true });
  }
  return result;
}

function importExisting(project, storageDir) {
  if (project.data.legacyImported) return;
  const aliases = [project.source, ...(project.data.aliases || [])];
  if (!isFile(project.translation)) {
    const candidates = aliases.flatMap(input => translationCandidates(input, path.join(storageDir, 'translations')));
    const found = candidates.find(candidate => isFile(candidate) && candidate !== project.source);
    if (found) {
      copyFile(found, project.translation);
      project.data.translationAliases.push(...new Set([path.resolve(found), fs.realpathSync(found)]));
      writeJson(path.join(project.aiDir, 'translation.json'), {
        sourceHash: project.data.sourceHash, importedFrom: found,
        output: path.relative(project.root, project.translation), savedAt: new Date().toISOString(),
      });
    }
  }
  for (const document of ['original', 'translation']) {
    const target = { ...project, document };
    const summaryAliases = document === 'translation'
      ? [project.translation, ...project.data.translationAliases, ...aliases.map(alias => alias.replace(/\.pdf$/i, '.ko.pdf'))] : aliases;
    for (const alias of summaryAliases) {
      const cached = summaryStore.load(path.join(storageDir, 'summaries'), alias);
      if (cached.meta) { saveSummary(target, cached.parts, cached.meta); break; }
    }
    for (const alias of summaryAliases) {
      const markers = markerStore.load(path.join(storageDir, 'markers'), alias);
      if (markers.length) {
        markerStore.saveFile(path.join(project.root, 'annotations', `${document}.json`), alias, markers);
        break;
      }
    }
  }
  const id = explanation.identity(project.source, undefined, 'web');
  if (!explanation.load(project.explanationDir, id)) {
    const cached = explanation.load(path.join(storageDir, 'explanations'), id);
    if (cached) {
      const destination = path.join(project.explanationDir, id.key);
      fs.mkdirSync(destination, { recursive: true });
      fs.cpSync(path.dirname(cached.site), path.join(destination, cached.generation), { recursive: true });
      writeJson(path.join(destination, 'current.json'), cached);
      explanationSaved(project, { ...cached, site: path.join(destination, cached.generation, 'site') });
    }
  }
  project.data.legacyImported = true;
  writeJson(path.join(project.root, 'project.json'), project.data);
}

// storageDir is the workspace folder. legacyStorageDir is the local app storage whose earlier
// translation, summary, marker and explanation caches are imported once per paper.
function ensure(storageDir, input, legacyStorageDir = storageDir) {
  const base = privateBase(workspaceRoot(storageDir), fs.realpathSync(path.resolve(input)));
  return ensureIn(base || storageDir, input, legacyStorageDir);
}

// A PDF kept in a project folder's own stash (<name>.wcproj/stash/<sha256>/...) belongs to that
// folder alone: its paper is read and written there, and the shared workspace stash is not touched.
function privateBase(root, input) {
  const relative = path.relative(root, input);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  if (!relative.toLowerCase().includes(`.wcproj${path.sep}stash${path.sep}`)) return null;
  const outer = require('./projectFolders').containing(root, input); // lazy: projectFolders requires this module
  if (!outer) return null;
  const parts = path.relative(stashDir(outer), input).split(path.sep);
  return parts.length >= 2 && /^[a-f0-9]{64}$/.test(parts[0]) ? outer : null;
}

// ensure() for one given stash owner (the workspace, or a project folder). A null legacyStorageDir
// skips the one-time import of older local caches and leaves it for a later ensure().
function ensureIn(storageDir, input, legacyStorageDir = storageDir) {
  const requested = path.resolve(input);
  storageDir = workspaceRoot(storageDir);
  input = fs.realpathSync(requested);
  const importLegacy = project => { if (legacyStorageDir) importExisting(project, legacyStorageDir); };
  const directory = stashDir(storageDir);
  const stashed = plainDirectory(directory);
  let project = managed(storageDir, input);
  if (!project && /\.ko\.pdf$/i.test(input)) {
    for (const entry of stashed ? fs.readdirSync(directory, { withFileTypes: true }) : []) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      const candidate = read(path.join(directory, entry.name));
      if (candidate?.data.translationAliases.some(alias => alias === input || alias === requested)) {
        project = candidate;
        break;
      }
    }
  }
  if (project && (input === project.translation || project.data.translationAliases.includes(input))) {
    project.document = 'translation';
    importLegacy(project);
    return project;
  }
  // A previously generated adjacent translation belongs to the same source project.
  const original = input.replace(/\.ko\.pdf$/i, '.pdf');
  if (original !== input && isFile(original)) {
    project = ensureIn(storageDir, original, legacyStorageDir);
    copyFile(input, project.translation);
    project.data.translationAliases = [...new Set([...project.data.translationAliases, input, requested])];
    writeJson(path.join(project.root, 'project.json'), project.data);
    savedSnapshot(project);
    project.document = 'translation';
    importLegacy(project);
    return project;
  }
  const sourceHash = digest(input);
  const root = path.join(directory, sourceHash);
  project = plainDirectory(root) ? read(root) : null;
  if (!project) {
    const previousSource = findMissing(storageDir, input);
    const name = path.basename(input).replace(/[\x00-\x1f]/g, '_');
    makeDirectory(directory);
    makeDirectory(root);
    fs.mkdirSync(path.join(root, 'original'), { recursive: true });
    writeJson(path.join(root, 'project.json'), { format: FORMAT, version: 1, sourceHash,
      name, aliases: [], translationAliases: [], legacyImported: !!previousSource, createdAt: new Date().toISOString() });
    project = read(root);
  }
  copyFile(input, project.source);
  if (digest(project.source) !== sourceHash) throw new Error('프로젝트 원본의 내용이 변경되었습니다.');
  const aliases = [requested, input].filter(alias => alias !== project.source && !project.data.aliases.includes(alias));
  if (aliases.length) {
    project.data.aliases.push(...new Set(aliases));
    writeJson(path.join(root, 'project.json'), project.data);
  }
  fs.mkdirSync(project.aiDir, { recursive: true });
  fs.mkdirSync(path.dirname(project.translation), { recursive: true });
  importLegacy(project);
  if (!isFile(project.projectFile)) savedSnapshot(project);
  return project;
}

// True when input is a source PDF the workspace knows nothing about yet: not a translation, not kept
// in a project folder or under the shared stash, and with no shared stash record by content or alias.
// Opening such a PDF may seed its project folder from a throwaway paper instead of the shared stash.
// Throws when the workspace or the file cannot be read (callers then keep the shared-stash path).
function unrecorded(storageDir, input) {
  const requested = path.resolve(input);
  const root = workspaceRoot(storageDir);
  input = fs.realpathSync(requested);
  if (!/\.pdf$/i.test(input) || /\.ko\.pdf$/i.test(input) || !isFile(input)) return false;
  if (privateBase(root, input)) return false;
  const directory = stashDir(root);
  const inside = path.relative(directory, input);
  if (!inside || (!inside.startsWith('..') && !path.isAbsolute(inside))) return false;
  if (!plainDirectory(directory)) return true;
  if (fs.existsSync(path.join(directory, digest(input)))) return false;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    const project = read(path.join(directory, entry.name));
    if (project?.data.aliases.some(alias => alias === input || alias === requested)) return false;
  }
  return true;
}

function storedPath(project) {
  return project.document === 'translation' ? project.translation : project.source;
}

function attachTranslation(project, input) {
  copyFile(input, project.translation);
  project.data.translationAliases = [...new Set([...project.data.translationAliases, path.resolve(input), fs.realpathSync(input)])];
  writeJson(path.join(project.root, 'project.json'), project.data);
  if (!isFile(path.join(project.aiDir, 'translation.json'))) {
    writeJson(path.join(project.aiDir, 'translation.json'), {
      sourceHash: project.data.sourceHash, importedFrom: input,
      output: path.relative(project.root, project.translation), savedAt: new Date().toISOString(),
    });
  }
  savedSnapshot(project);
}

function findMissing(storageDir, input) {
  const projects = stashDir(storageDir);
  try { if (!plainDirectory(projects)) return null; } catch { return null; }
  for (const entry of fs.readdirSync(projects, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    const project = read(path.join(projects, entry.name));
    if (project?.data.aliases?.includes(input) && isFile(project.source)) return project.source;
    if (/\.ko\.pdf$/i.test(input) && project?.data.aliases?.includes(input.replace(/\.ko\.pdf$/i, '.pdf'))
        && isFile(project.translation)) return project.translation;
  }
  return null;
}

function translationSaved(project, meta) {
  writeJson(path.join(project.aiDir, 'translation.json'), {
    ...meta, sourceHash: project.data.sourceHash, output: path.relative(project.root, project.translation),
    savedAt: new Date().toISOString(),
  });
  saveSummary({ ...project, document: 'translation' }, {}, {});
  savedSnapshot(project);
}

// Local app caches only. Paper projects live in the workspace stash and are never copied here.
function copyStorage(from, to) {
  fs.mkdirSync(to, { recursive: true });
  to = fs.realpathSync(to);
  if (!fs.existsSync(from)) return;
  from = fs.realpathSync(from);
  if (from === to) return;
  for (const name of ['documents', 'translations', 'summaries', 'explanations', 'downloads', 'markers', 'memos']) {
    const source = path.join(from, name);
    const destination = path.join(to, name);
    if (!fs.existsSync(source)) continue;
    const relative = path.relative(fs.realpathSync(source), path.resolve(destination));
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
      throw new Error('저장 폴더를 복사할 수 있는 별도 위치를 선택해 주세요.');
    }
    fs.cpSync(source, destination, { recursive: true, force: false, errorOnExist: false });
  }
}

function explanationSaved(project, result) {
  const folder = result.kind === 'interpretation' ? 'interpretation' : 'explanation';
  const destination = path.join(project.aiDir, folder, result.generation);
  fs.mkdirSync(destination, { recursive: true });
  for (const name of ['paper.json', 'interpretation.json', 'source-inventory.json', 'prompt.txt', 'source-outline.json']) {
    const source = path.join(path.dirname(result.site), name);
    if (isFile(source)) copyFile(source, path.join(destination, name));
  }
  writeJson(path.join(project.aiDir, `${folder}.json`), {
    sourceHash: project.data.sourceHash, savedAt: result.savedAt,
    html: path.relative(project.root, path.join(result.site, 'index.html')),
    offlineHtml: path.relative(project.root, path.join(result.site, 'read-offline.html')),
    data: path.relative(project.root, destination),
  });
}

module.exports = { NOTE_DEFAULTS, stashDir, plainDirectory, makeDirectory, workspaceRoot, ensure, ensureIn, unrecorded, managed, read, storedPath, attachTranslation, findMissing, savedSnapshot, copyStorage,
  loadNotes, saveNotes, loadSummary, saveSummary, translationSaved, explanationSaved };
