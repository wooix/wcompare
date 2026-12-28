// Paper notes that travel with a PDF kept in the synced workspace folder.
//
//   <workspaceDir>/.wcompare-notes/<sourceHash>/general.json | review.json | page-<n>.json
//
// One small file per note field, so two Macs editing different fields never touch the same file.
// Each file is { format, version, text, updatedAt }; an empty text is a tombstone (the note was
// cleared) and is kept so the deletion travels too. Nothing in the shared folder holds a path.
//
// The project's own annotations/paper-notes.json stays the copy the app and exports read; every
// sync brings it up to date through the injected paperProjects.loadNotes/saveNotes
// ({ general, review, pages: { <page>: text } }).
//
// A project takes part only while its <sourceHash> folder exists, and only bind() creates it,
// for an original PDF opened from inside the workspace. Other projects are never uploaded.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FOLDER = '.wcompare-notes';
const FORMAT = 'wcompare-workspace-note';
const LEGACY = 'notes.json'; // older single-file layout: { general, review, pages }
const FIELD = /^(general|review|page-[1-9]\d{0,5})$/;
const MAX_BYTES = 4 * 1024 * 1024;
const CONFLICT = '--- 이 Mac의 메모 (동기화 충돌) ---';

const digest = text => crypto.createHash('sha256').update(text).digest('hex').slice(0, 32);
const isPage = id => id.startsWith('page-');
const valueOf = (notes, id) => (isPage(id) ? notes?.pages?.[id.slice(5)] : notes?.[id]);

function writeJson(file, value) {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

// Returns undefined when the file is absent. Symlinks and other non-files are refused.
function readJson(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  if (!stat.isFile()) throw new Error(`${path.basename(file)}은(는) 일반 파일이 아닙니다.`);
  if (stat.size > MAX_BYTES) throw new Error(`${path.basename(file)} 파일이 너무 큽니다.`);
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error(`${path.basename(file)} 파일을 읽을 수 없습니다.`); }
}

function realDirectory(target, create) {
  let stat;
  try { stat = fs.lstatSync(target); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (create) fs.mkdirSync(target);
    return create;
  }
  if (!stat.isDirectory()) throw new Error(`${path.basename(target)}은(는) 실제 폴더가 아닙니다. 심볼릭 링크는 사용할 수 없습니다.`);
  return true;
}

// The project's shared folder, or null when the project does not take part in syncing.
function sharedDir(project, workspaceDir, create = false) {
  const hash = project?.data?.sourceHash;
  if (!/^[a-f0-9]{64}$/.test(hash || '') || typeof workspaceDir !== 'string' || !workspaceDir) return null;
  let workspace;
  try { workspace = fs.realpathSync(workspaceDir); } catch { return null; }
  const folder = path.join(workspace, FOLDER);
  return realDirectory(folder, create) && realDirectory(path.join(folder, hash), create) ? path.join(folder, hash) : null;
}

function within(parent, file) {
  const relative = path.relative(parent, file);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) ? relative : null;
}

// True only for an original PDF that really lives in the workspace: not a translation, not the
// project's own stored copy (imported bundles open from there), not something under the notes folder.
function inWorkspace(project, pdfPath, workspaceDir) {
  if (!project || project.document === 'translation') return false;
  if (typeof pdfPath !== 'string' || typeof workspaceDir !== 'string' || !workspaceDir) return false;
  let file, workspace, root;
  try {
    file = fs.realpathSync(pdfPath);
    workspace = fs.realpathSync(workspaceDir);
    root = fs.realpathSync(project.root);
  } catch { return false; }
  const relative = within(workspace, file);
  return !!relative && relative.split(path.sep)[0] !== FOLDER && !within(root, file);
}

// What the other Macs have for a field: text, undefined (nothing yet) or null (not downloaded yet).
function sharedText(dir, id, legacy) {
  const data = readJson(path.join(dir, `${id}.json`));
  if (data === undefined) {
    if (fs.existsSync(path.join(dir, `.${id}.json.icloud`))) return null;
    const old = valueOf(legacy, id);
    return typeof old === 'string' ? old : undefined;
  }
  if (typeof data?.text !== 'string') throw new Error(`${id}.json 파일 형식이 올바르지 않습니다.`);
  return data.text;
}

// Decides the text both sides should end up with; undefined means there is nothing to do.
// `base` is the digest of the text this Mac last agreed on with the shared folder.
function resolve(mine, theirs, base, blank) {
  if (theirs === undefined) return blank(mine) ? undefined : mine;
  if (mine === theirs) return mine;
  if (digest(mine) === base) return theirs; // only the other Mac changed it
  if (digest(theirs) === base) return mine; // only this Mac changed it
  // Both changed, or the two were never synced: never drop a non-empty note.
  if (blank(mine)) return theirs;
  if (blank(theirs) || mine.includes(theirs)) return mine;
  if (theirs.includes(mine)) return theirs;
  return `${theirs}\n\n${CONFLICT}\n${mine}`;
}

function createWorkspaceNotes({ loadNotes, saveNotes, NOTE_DEFAULTS = {} }) {
  // Sync state stays local and outside annotations/, so project exports never carry it.
  const statePath = project => path.join(project.root, 'workspace-notes.json');
  const readState = project => {
    try {
      const synced = JSON.parse(fs.readFileSync(statePath(project), 'utf8')).synced;
      return synced && typeof synced === 'object' && !Array.isArray(synced) ? synced : {};
    } catch { return {}; }
  };

  // Untouched notes (empty, or the review template loadNotes returns for a new project) are not
  // worth uploading and never win over a real note.
  const blank = id => text => !text.trim() || text === NOTE_DEFAULTS[id];

  // Syncs the given fields (all of them when `only` is omitted). Returns the up-to-date local
  // notes and the fields whose local text was replaced by, or merged with, the shared one.
  function sync(project, dir, only) {
    const local = loadNotes(project);
    const legacy = readJson(path.join(dir, LEGACY));
    const state = readState(project);
    const ids = only || ['general', 'review',
      ...Object.keys(local.pages || {}).map(page => `page-${page}`),
      ...fs.readdirSync(dir).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5)),
      ...Object.keys(legacy?.pages && typeof legacy.pages === 'object' ? legacy.pages : {}).map(page => `page-${page}`)];
    const patch = { pages: {} };
    const uploads = [];
    const pulled = [];
    let stateChanged = false;
    for (const id of new Set(ids)) {
      if (!FIELD.test(id)) continue;
      const mine = valueOf(local, id) ?? '';
      const theirs = sharedText(dir, id, legacy);
      if (theirs === null) continue;
      const text = resolve(mine, theirs, state[id], blank(id));
      if (text === undefined) continue;
      if (text !== mine) {
        if (isPage(id)) patch.pages[id.slice(5)] = text;
        else patch[id] = text;
        pulled.push(id);
      }
      if (text !== theirs) uploads.push([id, text]);
      if (state[id] !== digest(text)) {
        state[id] = digest(text);
        stateChanged = true;
      }
    }
    // Local first: saveNotes validates the whole patch, so a rejected merge changes nothing anywhere.
    if (pulled.length) saveNotes(project, patch);
    const updatedAt = new Date().toISOString();
    for (const [id, text] of uploads) writeJson(path.join(dir, `${id}.json`), { format: FORMAT, version: 1, text, updatedAt });
    if (stateChanged) writeJson(statePath(project), { version: 1, synced: state });
    return { notes: pulled.length ? loadNotes(project) : local, pulled };
  }

  function guarded(action) {
    try { return action(); }
    catch (error) { throw new Error(`작업 폴더 메모 동기화에 실패했습니다: ${error.message}`, { cause: error }); }
  }

  // Call when a PDF is opened. Returns true when the project's notes now travel with the PDF.
  function bind(project, openedPdfAbsolutePath, workspaceDir) {
    if (!inWorkspace(project, openedPdfAbsolutePath, workspaceDir)) return false;
    guarded(() => sync(project, sharedDir(project, workspaceDir, true)));
    return true;
  }

  // Same result shape as loadNotes. Throws when the shared folder cannot be synced; the local
  // notes are intact then and loadNotes(project) still returns them.
  function load(project, workspaceDir) {
    return guarded(() => {
      const dir = sharedDir(project, workspaceDir);
      return dir ? sync(project, dir).notes : loadNotes(project);
    });
  }

  // Saves locally first, so a sync failure never loses the edit, then syncs only the patched
  // fields. Returns the resulting notes when another Mac's text was merged into a patched field
  // (the caller should refresh what it shows), otherwise undefined like saveNotes.
  function save(project, patch, workspaceDir) {
    saveNotes(project, patch);
    return guarded(() => {
      const dir = sharedDir(project, workspaceDir);
      if (!dir) return undefined;
      const pages = patch?.pages && typeof patch.pages === 'object' ? Object.keys(patch.pages) : [];
      const ids = [...['general', 'review'].filter(kind => Object.hasOwn(patch || {}, kind)),
        ...pages.map(page => `page-${Number(page)}`)];
      const result = sync(project, dir, ids);
      return result.pulled.length ? result.notes : undefined;
    });
  }

  return { bind, load, save };
}

module.exports = { createWorkspaceNotes, FOLDER };
