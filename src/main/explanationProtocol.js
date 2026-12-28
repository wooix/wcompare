const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const readerStorage = require('./readerStorage');
const projectState = require('./readerProjectState');

const readers = new Map();
const CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors app://bundle; base-uri 'none'; form-action 'none'";
const appRoot = path.resolve(__dirname, '../..');
const trustedScripts = new Map(['app.js', 'reading-core.js', 'reading-tools.js', 'reading-position.js', 'reader-math.js']
  .map(name => [name, path.join(appRoot, 'resources/paper-helper/assets/site', name)]));
trustedScripts.set('manuscript.js', path.join(appRoot, 'resources/manuscript/manuscript.js'));
trustedScripts.set('katex.min.js', path.join(appRoot, 'dist/renderer/katex.min.js'));

const MAX_SYNC_BYTES = 40 * 1024 * 1024;
const legacyTried = new Set();

// A paper in a project folder's own stash is served from an origin of its own, so its localStorage
// (and the state file in that folder) is not shared with another folder's copy of the same paper.
// The content cache key (result.key) is unchanged; other papers keep it as their origin.
function exposeReader(result, source, imported = false) {
  const project = projectState.locate(source, result.key);
  const host = project ? project.host : result.key;
  readers.set(host, { root: fs.realpathSync(result.site), files: result.files, source, sourceHash: result.sourceHash, imported,
    key: result.key, project });
  return { url: `paper://${host}/index.html`, savedAt: result.savedAt, report: result.report };
}

// Links inside a reader are written for the shared address. When that address is not open itself,
// it stands for the project copy only if exactly one copy of that reader is open.
function readerFor(host) {
  const direct = readers.get(host);
  if (direct) return direct;
  const copies = [...readers.values()].filter(reader => reader.project && reader.key === host);
  return copies.length === 1 ? copies[0] : null;
}

function sourceForReaderUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'paper:' || url.pathname !== '/source.pdf') return null;
    const reader = readerFor(url.hostname);
    if (!reader?.source) return null;
    const page = /^#page=[1-9][0-9]*$/.test(url.hash) ? Number(url.hash.slice(6)) : 1;
    return { path: reader.source, page, hash: reader.sourceHash };
  } catch { return null; }
}

const noStore = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' };

// The trusted script that restores a project reader's saved settings before the reader starts.
async function syncScript(reader) {
  const { project } = reader;
  let legacy = {};
  // Settings saved under the shared address before this paper had its own folder: offered once,
  // and only used by the page when neither the folder nor this origin has any.
  if (projectState.read(project.file, project.key) === null && !legacyTried.has(project.file)) {
    legacyTried.add(project.file);
    try { legacy = await readerStorage.access(reader.key); } catch { legacy = {}; }
  }
  return new Response(projectState.clientScript(projectState.open(project, legacy)), {
    headers: { ...noStore, 'Content-Type': 'text/javascript; charset=utf-8' },
  });
}

// Accepted only with a token handed out by syncScript() to a page of this same origin.
async function syncSave(reader, request) {
  let status = 400;
  let body = {};
  try {
    if (Number(request.headers.get('content-length') || 0) > MAX_SYNC_BYTES) status = 413;
    else {
      const text = await request.text();
      if (text.length > MAX_SYNC_BYTES) status = 413;
      else ({ status, ...body } = projectState.save(reader.project, JSON.parse(text)));
    }
  } catch (error) {
    // A page-supplied body that does not parse is a bad request; a failed write is ours.
    status = error instanceof SyntaxError ? 400 : 500;
    if (status === 500) console.error(error);
  }
  return new Response(JSON.stringify(body), { status, headers: { ...noStore, 'Content-Type': 'application/json' } });
}

function resolveReaderFile(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const reader = url.protocol === 'paper:' && readers.get(url.hostname);
    if (!reader) return null;
    if (url.pathname === '/source.pdf' && reader.source) return reader.source;
    const name = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    if (!Object.hasOwn(reader.files, name)) return null;
    if (reader.imported && /\.(?:m?js|cjs)$/i.test(name)) return trustedScripts.get(name) || null;
    const file = fs.realpathSync(path.join(reader.root, name));
    if (!file.startsWith(reader.root + path.sep)) return null;
    return file;
  } catch { return null; }
}

function handleReaderProtocol(protocol, net) {
  protocol.handle('paper', async request => {
    const url = new URL(request.url);
    const project = readers.get(url.hostname)?.project ? readers.get(url.hostname) : null;
    if (project && url.pathname === projectState.SCRIPT) {
      return request.method === 'GET' ? syncScript(project) : new Response('method not allowed', { status: 405 });
    }
    if (project && url.pathname === projectState.ENDPOINT) {
      return request.method === 'POST' ? syncSave(project, request) : new Response('method not allowed', { status: 405 });
    }
    if (url.pathname === readerStorage.page && readerStorage.validOrigin(url.hostname)) {
      return new Response('<!doctype html><meta charset="utf-8"><title>wcompare</title>', {
        headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'" },
      });
    }
    const file = resolveReaderFile(request.url);
    if (!file) return new Response('not found', { status: 404 });
    const response = await net.fetch(pathToFileURL(file).toString());
    const headers = new Headers(response.headers);
    const imported = readers.get(url.hostname)?.imported;
    headers.set('Content-Security-Policy', imported ? CSP.replace("script-src 'self' 'unsafe-inline'", "script-src 'self'") : CSP);
    headers.set('X-Content-Type-Options', 'nosniff');
    if (project && response.ok && ['/', '/index.html'].includes(url.pathname)) {
      // Same-origin script, so the reader's CSP is unchanged and imported readers stay inline-free.
      headers.delete('content-length');
      headers.delete('content-encoding');
      headers.set('Cache-Control', 'no-store');
      return new Response(projectState.inject(await response.text()), { status: response.status, headers });
    }
    return new Response(response.body, { status: response.status, headers });
  });
}

module.exports = { exposeReader, resolveReaderFile, handleReaderProtocol, sourceForReaderUrl };
