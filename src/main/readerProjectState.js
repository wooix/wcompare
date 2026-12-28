// Web-reader settings (reading position, highlights, terminology) kept inside a project folder.
// Electron-free so it can be unit tested.
//
//   <name>.wcproj/stash/<sourceHash>/annotations/reader-state/<readerKey>.json
//
// A paper kept in a project folder's own stash gets a reader origin derived from that copy's real
// path, so two project folders holding the same paper never share localStorage. The file above is
// the copy that travels with the folder; localStorage is only a cache of it on this Mac.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FORMAT = 'wcompare-reader-state';
const HASH = /^[a-f0-9]{64}$/;
const TOKEN = /^[a-f0-9-]{36}$/;
const prefix = 'paper-reader-state-v1:';
const fixed = ['paper-reader-terminology-v1', 'paper-reader-highlights-v1'];
const MAX_KEY = 512;
const MAX_VALUE = 6_000_000;
const MAX_TOTAL = 32_000_000;
const MAX_KEYS = 2000;
const MAX_FILE = 48 * 1024 * 1024;
const MAX_TOKENS = 32;
const SCRIPT = '/.wcompare-reader-sync.js';
const ENDPOINT = '/.wcompare-reader-sync';

const validKey = key => typeof key === 'string' && key.length <= MAX_KEY && (fixed.includes(key) || key.startsWith(prefix));
const plain = value => !!value && typeof value === 'object' && !Array.isArray(value);

function sanitize(data) {
  if (!plain(data)) return {};
  return Object.fromEntries(Object.entries(data).filter(([key, value]) =>
    validKey(key) && typeof value === 'string' && value.length <= MAX_VALUE));
}

// For anything written to a project folder: refuse instead of silently dropping entries.
function checked(data) {
  if (!plain(data)) throw new Error('읽기 자료 설정 형식이 올바르지 않습니다.');
  const entries = Object.entries(data);
  let total = 0;
  for (const [key, value] of entries) {
    if (!validKey(key) || typeof value !== 'string' || value.length > MAX_VALUE) throw new Error('읽기 자료 설정 항목이 올바르지 않습니다.');
    total += key.length + value.length;
  }
  if (entries.length > MAX_KEYS || total > MAX_TOTAL) throw new Error('읽기 자료 설정이 너무 큽니다.');
  return Object.fromEntries(entries);
}

function kind(file) {
  try {
    const stat = fs.lstatSync(file);
    return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : 'other';
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// source: the paper's original PDF. Returns where its reader state lives when the PDF is
// <outer>.wcproj/stash/<hash>/original/<file> in a real project folder, otherwise null (shared
// stash, diff projects and loose files keep the origin derived from the content alone).
function locate(source, key) {
  if (typeof source !== 'string' || !path.isAbsolute(source) || typeof key !== 'string' || !HASH.test(key)) return null;
  try {
    const real = fs.realpathSync(source); // every component below is therefore a real directory, not a link
    const parts = real.split(path.sep);
    if (parts.length < 6) return null;
    const [outerName, stash, hash, area] = parts.slice(-5);
    if (stash !== 'stash' || !HASH.test(hash) || area !== 'original') return null;
    if (outerName.startsWith('.') || !outerName.toLowerCase().endsWith('.wcproj')) return null;
    const outer = parts.slice(0, -4).join(path.sep);
    const root = parts.slice(0, -2).join(path.sep);
    if (kind(real) !== 'file' || kind(root) !== 'dir' || kind(path.join(outer, 'project.wcproj')) !== 'file') return null;
    const host = crypto.createHash('sha256').update(`wcompare-reader-origin-v1\0${real}\0${key}`).digest('hex');
    return { host, key, root, file: path.join(root, 'annotations', 'reader-state', `${key}.json`) };
  } catch { return null; }
}

// null: no file. { invalid: true }: something is there that this app did not write (it is kept).
function read(file, key) {
  const type = kind(file);
  if (!type) return null;
  try {
    if (type !== 'file' || fs.lstatSync(file).size > MAX_FILE) throw new Error('invalid');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data?.format !== FORMAT || data.version !== 1 || data.key !== key || typeof data.stamp !== 'string'
      || !TOKEN.test(data.stamp) || !Number.isSafeInteger(data.revision) || data.revision < 1) throw new Error('invalid');
    return { revision: data.revision, stamp: data.stamp, state: checked(data.state) };
  } catch { return { invalid: true }; }
}

function directory(dir) {
  if (!kind(dir)) { try { fs.mkdirSync(dir); } catch (error) { if (error.code !== 'EEXIST') throw error; } }
  if (kind(dir) !== 'dir' || fs.realpathSync(dir) !== dir) throw new Error('읽기 자료 설정을 저장할 폴더가 링크이거나 폴더가 아닙니다.');
  return dir;
}

function put(location, name, value) {
  // The paper folder must still be the real directory found by locate(); nothing above it is created.
  if (kind(location.root) !== 'dir' || fs.realpathSync(location.root) !== location.root) {
    throw new Error('논문 폴더를 찾을 수 없어 읽기 자료 설정을 저장하지 못했습니다.');
  }
  const dir = directory(path.join(directory(path.join(location.root, 'annotations')), 'reader-state'));
  const file = path.join(dir, name);
  if (file === location.file) {
    const type = kind(file);
    if (type && type !== 'file') throw new Error('읽기 자료 설정 파일이 링크이거나 파일이 아닙니다.');
    // An unreadable file is set aside, never overwritten.
    if (type && read(file, location.key).invalid) fs.renameSync(file, path.join(dir, `${location.key}.invalid-${crypto.randomUUID()}.json`));
  }
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function write(location, state) {
  const values = checked(state);
  const previous = read(location.file, location.key);
  const saved = { revision: (previous?.revision || 0) + 1, stamp: crypto.randomUUID() };
  put(location, path.basename(location.file), { format: FORMAT, version: 1, key: location.key, ...saved,
    savedAt: new Date().toISOString(), state: values });
  return saved;
}

// ── One reader's live connection to its file ──
// tokens are handed to a page when it loads; a page may save only while the file is still the one
// that page was given (or one written since through this process). A file replaced from outside
// (cloud sync from the other Mac, an import) is never overwritten by a page that has not seen it.
const sessions = new Map(); // file → { stamp, tokens: Map(token → last sequence number) }

function open(location, legacy) {
  const saved = read(location.file, location.key);
  const stamp = saved && !saved.invalid ? saved.stamp : '';
  let session = sessions.get(location.file);
  if (!session || session.stamp !== stamp) sessions.set(location.file, session = { stamp, tokens: new Map() });
  const token = crypto.randomUUID();
  session.tokens.set(token, 0);
  if (session.tokens.size > MAX_TOKENS) session.tokens.delete(session.tokens.keys().next().value);
  return { token, stamp, state: stamp ? saved.state : null, legacy: stamp ? null : sanitize(legacy),
    endpoint: ENDPOINT, sharedHost: location.key, prefix, fixed, maxKey: MAX_KEY };
}

function save(location, message) {
  const session = sessions.get(location.file);
  const { token, seq } = plain(message) ? message : {};
  if (!session || typeof token !== 'string' || !session.tokens.has(token)
    || !Number.isSafeInteger(seq) || seq <= session.tokens.get(token)) return { status: 409 };
  let values;
  try { values = checked(message.state); } catch { return { status: 413 }; }
  const saved = read(location.file, location.key);
  if ((saved && !saved.invalid ? saved.stamp : '') !== session.stamp) {
    sessions.delete(location.file);
    // Keep what the page had beside the newer file instead of losing it or overwriting the file.
    try {
      put(location, `${location.key}.unsaved-${token}.json`, { format: `${FORMAT}-unsaved`, version: 1, key: location.key,
        savedAt: new Date().toISOString(), state: values });
    } catch { /* the newer file stays authoritative either way */ }
    return { status: 409 };
  }
  session.tokens.set(token, seq);
  const written = write(location, values);
  session.stamp = written.stamp;
  return { status: 200, ...written };
}

// Runs in the reader page before the reader's own scripts. Served only from the reader's origin.
function client(config) {
  const MARK = 'wcompare-reader-sync-v1';
  let store;
  try { store = window.localStorage; } catch { return; }
  if (!store) return;
  const proto = Object.getPrototypeOf(store);
  const raw = { set: proto.setItem, remove: proto.removeItem, clear: proto.clear };
  const valid = key => typeof key === 'string' && key.length <= config.maxKey && (config.fixed.includes(key) || key.startsWith(config.prefix));
  const keys = () => Object.keys(store).filter(valid);
  const marker = () => {
    try { const value = JSON.parse(store.getItem(MARK)); return value && typeof value === 'object' ? value : {}; } catch { return {}; }
  };
  const mark = (stamp, dirty) => { try { raw.set.call(store, MARK, JSON.stringify({ stamp, dirty })); } catch { /* storage full */ } };
  const apply = (values) => {
    keys().forEach(key => raw.remove.call(store, key));
    Object.keys(values).filter(valid).forEach(key => raw.set.call(store, key, values[key]));
  };
  let version = 0;
  let acknowledged = 0;
  let seq = 0;
  let busy = false;
  let stopped = false;
  let retries = 0;
  let timer = 0;

  try {
    const current = marker();
    if (config.state) {
      // The project file wins unless this Mac has changes made on top of exactly that file.
      if (current.dirty === true && current.stamp === config.stamp) version = 1;
      else { apply(config.state); mark(config.stamp, false); }
    } else if (keys().length) {
      version = 1;
      mark('', true);
    } else if (config.legacy && Object.keys(config.legacy).length) {
      apply(config.legacy); // settings saved before this paper had a folder of its own
      version = 1;
      mark('', true);
    }
  } catch { return; } // a half-restored state must never be saved back

  const schedule = (delay) => { clearTimeout(timer); timer = setTimeout(push, delay); };
  async function push(last) {
    if (stopped || (busy && last !== true) || version === acknowledged) return;
    busy = true;
    const sent = version;
    let failed = false;
    try {
      const body = JSON.stringify({ token: config.token, seq: ++seq, state: Object.fromEntries(keys().map(key => [key, store.getItem(key)])) });
      const response = await fetch(config.endpoint, { method: 'POST', body, cache: 'no-store',
        headers: { 'Content-Type': 'text/plain' }, keepalive: last === true && body.length < 60000 });
      if (response.status >= 400 && response.status < 500) stopped = true;
      else if (!response.ok) failed = true;
      else {
        const saved = await response.json();
        acknowledged = sent;
        retries = 0;
        mark(saved.stamp, version !== sent);
      }
    } catch { failed = true; }
    busy = false;
    if (stopped) return;
    if (failed) { if (++retries <= 5) schedule(3000); } else if (version !== sent) schedule(400);
  }
  const touched = () => {
    if (stopped) return;
    version += 1;
    const stamp = marker().stamp;
    mark(typeof stamp === 'string' ? stamp : config.stamp, true);
    schedule(400);
  };
  proto.setItem = function setItem(key) {
    const result = raw.set.apply(this, arguments);
    if (this === store && valid(String(key))) touched();
    return result;
  };
  proto.removeItem = function removeItem(key) {
    const result = raw.remove.apply(this, arguments);
    if (this === store && valid(String(key))) touched();
    return result;
  };
  proto.clear = function clear() {
    const result = raw.clear.apply(this, arguments);
    if (this === store) touched();
    return result;
  };
  // Source links were written for the shared reader address; keep them inside this project's copy.
  const relink = (event) => {
    const link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
    if (!link) return;
    try {
      const url = new URL(link.href);
      if (url.protocol === 'paper:' && url.hostname === config.sharedHost && url.pathname === '/source.pdf') {
        link.href = `${location.origin}/source.pdf${url.hash}`;
      }
    } catch { /* not a URL */ }
  };
  addEventListener('click', relink, true);
  addEventListener('auxclick', relink, true);
  addEventListener('pagehide', () => push(true));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') push(true); });
  if (version) schedule(0);
}

function clientScript(config) {
  const data = JSON.stringify(config).replace(/</g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `(${client.toString()})(${data});\n`;
}

// Adds the sync script ahead of everything else in the reader's entry page.
function inject(html) {
  const tag = `<script src="${SCRIPT}"></script>`;
  const at = /<head(?:\s[^>]*)?>/i.exec(html) || /<!doctype[^>]*>/i.exec(html);
  const index = at ? at.index + at[0].length : 0;
  return html.slice(0, index) + tag + html.slice(index);
}

module.exports = { SCRIPT, ENDPOINT, prefix, fixed, validKey, sanitize, checked, locate, read, write, open, save, clientScript, inject };
