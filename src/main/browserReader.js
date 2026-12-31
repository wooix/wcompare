// Opens a saved reader (web explanation, paper interpretation) in the default web browser.
// Electron-free so it can be unit tested.
//
// The stored HTML and scripts are never handed to the browser: a reader may have come from someone
// else's project bundle, and a file:// page has none of the paper:// protocol's protections. The page is
// built again from this app's own template and scripts, and the stored files supply data only. Its CSP
// allows exactly those scripts and no network access. Nothing in the project folder is written.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '../..');
const SITE = path.join(ROOT, 'resources/paper-helper/assets/site');
const MANUSCRIPT = path.join(ROOT, 'resources/manuscript');
const KATEX = [path.join(ROOT, 'dist/renderer/katex.min.js'), path.join(ROOT, 'node_modules/katex/dist/katex.min.js')];
const site = name => path.join(SITE, name);
const manuscript = name => path.join(MANUSCRIPT, name);
const TEMPLATES = {
  web: {
    index: site('index.html'),
    css: ['fonts.css', 'design-tokens.css', 'styles.css', 'reading-tools.css'].map(site),
    scripts: ['reading-core.js', 'reading-tools.js', 'reading-position.js', 'app.js'].map(site),
  },
  interpretation: {
    index: manuscript('index.html'),
    css: [site('fonts.css'), manuscript('manuscript.css')],
    scripts: [site('reading-core.js'), site('reading-tools.js'), manuscript('manuscript.js')],
  },
};
const REQUIRED = ['book.json', 'originals.json', 'references.json', 'terminology.json', 'reading-index.json', 'chapters/abstract1.html'];
const OPTIONAL = ['search.json', 'reader-equations.json'];
const CHAPTER = /^chapters\/[A-Za-z0-9_.-]+\.html$/;
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' };
const FOLDER = /^[a-f0-9]{64}$/;
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
// Also the target of the web reader's own "offline copy" link, which then points at this same page.
const PAGE = 'read-offline.html';

const sha = (bytes, encoding = 'hex') => crypto.createHash('sha256').update(bytes).digest(encoding);
const folderName = (paperRoot, key) => sha(`${paperRoot}\0${key}`);
const dataUri = (type, bytes) => `data:${type};base64,${bytes.toString('base64')}`;
const decodeEntities = value => value.replace(/&(?:amp|lt|gt|quot|#39|#x27);/g, entity =>
  ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' })[entity] || "'");

// A stored file is used only while it is still the one the reader was published with.
function storedFile(result, root, name) {
  if (!Object.hasOwn(result.files, name)) return null;
  const file = fs.realpathSync(path.join(root, name));
  if (!file.startsWith(root + path.sep)) throw new Error('저장된 자료가 허용되지 않은 위치를 가리킵니다.');
  const bytes = fs.readFileSync(file);
  if (sha(bytes) !== result.files[name]) throw new Error('저장된 자료의 내용이 바뀌어 열지 않았습니다.');
  return bytes;
}

// Runs in the page before the reader's scripts. Paper content can only be markup to read: elements
// that navigate, embed or load something by themselves are shown as text, and links lead to the web,
// to a place in this page or to this paper's own PDF.
function guard(source) {
  const active = /<(?=(?:base|embed|form|frame|frameset|iframe|link|meta|object|script)[\s/>])/gi;
  const inert = value => String(value ?? '').replace(active, '&lt;');
  const inner = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
  Object.defineProperty(Element.prototype, 'innerHTML', { ...inner, set(value) { inner.set.call(this, inert(value)); } });
  const insert = Element.prototype.insertAdjacentHTML;
  Element.prototype.insertAdjacentHTML = function insertAdjacentHTML(position, value) { return insert.call(this, position, inert(value)); };
  const follow = event => {
    const link = event.target?.closest?.('a');
    const address = link && (link.getAttribute('href') ?? link.getAttribute('xlink:href'));
    if (address == null) return;
    let url;
    try { url = new URL(address, location.href); } catch { /* not an address */ }
    const base = url?.href.split('#')[0];
    if (base === source) {
      const page = /^#page(?:=|%3D)([1-9][0-9]*)$/i.exec(url.hash);
      link.setAttribute('href', source + (page ? '#page=' + page[1] : ''));
    } else if (!url || (!['http:', 'https:'].includes(url.protocol) && base !== location.href.split('#')[0])) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  addEventListener('click', follow, true);
  addEventListener('auxclick', follow, true);
}

// result: a reader returned by paperExplanation.load(). source: the paper's original PDF.
function render(result, kind, source) {
  const template = TEMPLATES[kind];
  if (!template) throw new Error('지원하지 않는 설명 자료 종류입니다.');
  const root = fs.realpathSync(result.site);
  // & and ' are legal in a URL but not inside every piece of markup the address may land in.
  const sourceUrl = pathToFileURL(source).href.replace(/&/g, '%26').replace(/'/g, '%27');

  const images = new Map();
  const image = name => {
    if (!images.has(name)) {
      const type = IMAGE_TYPES[path.extname(name).toLowerCase()];
      const bytes = type && storedFile(result, root, name);
      images.set(name, bytes ? dataUri(type, bytes) : null);
    }
    return images.get(name);
  };
  const files = {};
  for (const name of [...REQUIRED, ...OPTIONAL, ...Object.keys(result.files).filter(item => CHAPTER.test(item))]) {
    if (Object.hasOwn(files, name)) continue;
    const bytes = storedFile(result, root, name);
    if (!bytes) {
      if (REQUIRED.includes(name)) throw new Error('저장된 자료에 필요한 파일이 없습니다.');
      continue;
    }
    const text = bytes.toString('utf8');
    files[name] = name.endsWith('.json') ? JSON.parse(text)
      : text.replace(/(\ssrc=")(media\/[^"]+)(?=")/g, (whole, before, value) => {
        const uri = image(decodeEntities(value));
        return uri ? before + uri : whole;
      });
  }
  // "<" never appears in the script, so no content can end it early.
  const payload = JSON.stringify(files)
    .replace(/paper:\/\/[a-f0-9]{64}\/source\.pdf/g, () => sourceUrl)
    .replace(/</g, '\\u003c');

  const katex = KATEX.find(file => fs.existsSync(file));
  // Browsers normalize line ends before checking a script's hash.
  const read = file => fs.readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
  const own = file => read(file).replace(/<\/script/gi, '<\\/script');
  const first = `(${guard.toString().replace(/\r\n?/g, '\n')})(${JSON.stringify(sourceUrl).replace(/</g, '\\u003c')});`;
  const scripts = [`window.PAPER_OFFLINE=${payload};`,
    ...[...(katex ? [katex, site('reader-math.js')] : []), ...template.scripts].map(own)];
  const css = [...template.css, ...(katex ? [site('reader-math.css')] : [])].map(read).join('\n')
    .replace(/fonts\/([A-Za-z0-9_-]+\.(woff2|ttf))/g, (_whole, name, type) => dataUri(`font/${type}`, fs.readFileSync(site(`fonts/${name}`))));
  const policy = ["default-src 'none'", `script-src ${[first, ...scripts].map(text => `'sha256-${sha(text, 'base64')}'`).join(' ')}`,
    "style-src 'unsafe-inline'", 'img-src data:', 'font-src data:', "base-uri 'none'", "form-action 'none'"].join('; ');
  const tag = text => `<script>${text}</script>`;
  return read(template.index)
    .replace(/[ \t]*<link rel="stylesheet" href="[^"]+">\n?/g, '')
    .replace(/[ \t]*<script src="[^"]+" defer><\/script>\n?/g, '')
    .replace('<meta charset="utf-8">', () => `<meta charset="utf-8">\n  <meta http-equiv="Content-Security-Policy" content="${policy}">\n  <meta name="referrer" content="no-referrer">\n  ${tag(first)}`)
    .replace('</head>', () => `<style>${css}</style></head>`)
    .replace('</body>', () => `${scripts.map(tag).join('\n')}</body>`);
}

function plainFolder(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('브라우저용 자료를 저장할 위치가 폴더가 아닙니다.');
  return dir;
}

// base is an app-owned folder outside the workspace. One page per reader, replaced on every opening;
// pages not opened for a week are removed.
function publish(html, base, name, now = Date.now()) {
  if (!FOLDER.test(name)) throw new Error('브라우저용 자료의 이름이 올바르지 않습니다.');
  plainFolder(base);
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (entry.name === name || !entry.isDirectory() || !FOLDER.test(entry.name)) continue;
    const old = path.join(base, entry.name);
    try { if (now - fs.statSync(old).mtimeMs > KEEP_MS) fs.rmSync(old, { recursive: true, force: true }); } catch { /* tried again next time */ }
  }
  const dir = plainFolder(path.join(base, name));
  const file = path.join(dir, PAGE);
  const temporary = path.join(dir, `${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, html, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
  return pathToFileURL(file).href;
}

// On macOS a file:// address goes to the default app for .html files, which may be an editor.
// The app registered for https is the default browser, so the page is opened with that app.
async function openUrl(url, { platform = process.platform, browserFor, openExternal, run = promisify(execFile) }) {
  if (platform !== 'darwin') return void await openExternal(url);
  let browser = '';
  try { browser = (await browserFor('https://'))?.path || ''; } catch { /* reported below */ }
  if (!path.isAbsolute(browser)) throw new Error('기본 웹 브라우저를 찾지 못했습니다. macOS 설정에서 기본 웹 브라우저를 확인해 주세요.');
  try { await run('/usr/bin/open', ['-a', browser, url], { timeout: 15000 }); }
  catch { throw new Error('기본 웹 브라우저를 열지 못했습니다. 다시 시도해 주세요.'); }
}

module.exports = { render, publish, openUrl, folderName, guard };
