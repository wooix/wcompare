// Generate a paper-helper reader from a complete PDF and publish only verified output.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const { spawn, execFile } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { buildCodexArgs } = require('./codexEngine');
const { resolveEngineBin } = require('./paperSummary');
const { envWithPath } = require('./transpaper');
const { buildPrompt, validateKind } = require('./explanationPrompts');

const TEMPLATE = path.join(__dirname, '..', '..', 'resources', 'paper-helper');
const MANUSCRIPT_BUILD = path.join(TEMPLATE, '..', 'manuscript', 'build.py');
const READING_TOOLS_HASH = require('../../resources/paper-helper/template-lock.json').files['assets/site/reading-tools.js'];
const MANUSCRIPT_LAYOUT = 'manuscript-v4';
const ROOT = path.resolve(__dirname, '../..');
const KATEX = [path.join(ROOT, 'dist/renderer/katex.min.js'), path.join(ROOT, 'node_modules/katex/dist/katex.min.js')].find(file => fs.existsSync(file));
const pendingUpgrades = new Map();
const execFileAsync = promisify(execFile);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function identity(input, template = TEMPLATE, kind = 'web') {
  validateKind(kind);
  const sourceHash = hash(fs.readFileSync(input));
  const lock = fs.readFileSync(path.join(template, 'template-lock.json'));
  const templateHash = hash(lock);
  // The URL origin also owns localStorage for highlights and reading position.
  const cacheIdentity = JSON.parse(lock).cacheIdentity || templateHash;
  return { sourceHash, templateHash, cacheIdentity, kind, key: hash(sourceHash + cacheIdentity + (kind === 'web' ? '' : kind)) };
}

function load(dir, id) {
  try {
    const root = path.join(dir, id.key);
    const meta = JSON.parse(fs.readFileSync(path.join(root, 'current.json'), 'utf8'));
    const compatible = meta.cacheIdentity === id.cacheIdentity ||
      [id.templateHash, id.cacheIdentity].includes(meta.templateHash);
    if (meta.sourceHash !== id.sourceHash || !compatible || !/^[a-f0-9-]{36}$/.test(meta.generation)) return null;
    const siteName = meta.siteName || 'site';
    if (siteName !== 'site' && !/^(?:reader|manuscript)-[a-f0-9-]{36}$/.test(siteName)) return null;
    const site = path.join(root, meta.generation, siteName);
    for (const [name, expected] of Object.entries(meta.files)) {
      const file = path.resolve(site, name);
      if (!file.startsWith(site + path.sep) || hash(fs.readFileSync(file)) !== expected) return null;
    }
    if (!meta.files['index.html'] || !meta.files['read-offline.html']) return null;
    return { ...meta, site, key: id.key };
  } catch { return null; }
}

function fileHashes(dir, prefix = '') {
  const files = {};
  for (const entry of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const name = path.join(prefix, entry.name);
    if (entry.isSymbolicLink()) throw new Error('설명 결과에 허용되지 않은 파일 링크가 있습니다.');
    if (entry.isDirectory()) Object.assign(files, fileHashes(dir, name));
    else if (entry.isFile()) files[name] = hash(fs.readFileSync(path.join(dir, name)));
  }
  return files;
}

function readerSidecar(dir, id, name) {
  const file = path.join(path.dirname(dir), 'ai', name);
  try {
    const bytes = fs.readFileSync(file);
    if (bytes.length <= 2_000_000 && JSON.parse(bytes).sourceHash === id.sourceHash) return { file, digest: hash(bytes) };
  } catch {}
  return null;
}

function readerInputs(dir, id) {
  return {
    math: readerSidecar(dir, id, 'reader-equations.json'),
    supplement: readerSidecar(dir, id, 'reader-supplement.json'),
  };
}

function readerArgs(source, output, kind, { math, supplement }) {
  const args = [MANUSCRIPT_BUILD, source, output, '--kind', kind];
  if (KATEX) args.push('--katex', KATEX);
  if (KATEX && math) args.push('--equations', math.file);
  if (supplement) args.push('--supplement', supplement.file);
  return args;
}

// Refresh an existing reader locally. Publish the new file list only after both
// HTML entry points exist, retaining the original AI result and its generation ID.
async function loadForDisplay(dir, id, env = process.env) {
  const result = load(dir, id);
  const inputs = readerInputs(dir, id);
  if (!result || hasCurrentReader(result, id, inputs)) return result;
  if (pendingUpgrades.has(result.site)) return pendingUpgrades.get(result.site);
  const upgrade = upgradeReader(dir, id, result, inputs, env);
  pendingUpgrades.set(result.site, upgrade);
  try { return await upgrade; }
  finally { pendingUpgrades.delete(result.site); }
}

function hasCurrentReader(meta, id, { math, supplement }) {
  return meta.files['reading-tools.js'] === READING_TOOLS_HASH &&
    (!KATEX || (meta.files['katex.min.js'] && (meta.mathDigest || null) === (math?.digest || null))) &&
    (meta.supplementDigest || null) === (supplement?.digest || null) &&
    (id.kind !== 'interpretation' || meta.layout === MANUSCRIPT_LAYOUT);
}

async function upgradeReader(dir, id, previous, inputs, env) {
  const siteName = 'reader-' + crypto.randomUUID();
  const site = path.join(path.dirname(previous.site), siteName);
  fs.mkdirSync(site);
  let published = false;
  try {
    await execFileAsync(env.WCOMPARE_PYTHON || '/usr/bin/python3', readerArgs(previous.site, site, id.kind, inputs));
    const root = path.join(dir, id.key);
    const current = JSON.parse(fs.readFileSync(path.join(root, 'current.json'), 'utf8'));
    if (current.generation !== previous.generation || hasCurrentReader(current, id, inputs)) return loadForDisplay(dir, id, env);
    const meta = { ...current, ...id, siteName, mathDigest: inputs.math?.digest, supplementDigest: inputs.supplement?.digest, files: fileHashes(site),
      report: JSON.parse(fs.readFileSync(path.join(site, 'build-report.json'), 'utf8')) };
    if (id.kind === 'interpretation') meta.layout = MANUSCRIPT_LAYOUT;
    const pending = path.join(root, siteName + '.tmp');
    try {
      fs.writeFileSync(pending, JSON.stringify(meta));
      fs.renameSync(pending, path.join(root, 'current.json'));
      published = true;
    } finally { fs.rmSync(pending, { force:true }); }
    return { ...meta, site, key:id.key };
  } finally { if (!published) fs.rmSync(site, { recursive:true, force:true }); }
}

function generate(input, { dir, template = TEMPLATE, kind = 'web', id = identity(input, template, kind), env = process.env,
  sourcePages = [], sourceOutline = [], instructions, translateSettings = {}, onProgress = () => {}, timeoutMs = 45 * 60 * 1000 } = {}) {
  validateKind(kind);
  let child = null;
  let stopped = '';
  let killTimer;
  let deadline;
  const cancel = () => stop('설명 생성이 취소되었습니다.');
  function stop(message) {
    if (stopped) return;
    stopped = message;
    if (!child?.pid) return;
    const pid = child.pid;
    try { process.kill(-pid, 'SIGTERM'); } catch {}
    killTimer = setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch {} }, 2000);
    killTimer.unref();
  }
  function checkStopped() { if (stopped) throw new Error(stopped); }
  const run = (bin, args, cwd, prompt) => new Promise((resolve, reject) => {
    try { checkStopped(); } catch (error) { reject(error); return; }
    let tail = '';
    child = spawn(bin, args, {
      cwd, env: { ...envWithPath(env), ELECTRON_RUN_AS_NODE: '1' },
      detached: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const processChild = child;
    const collect = data => { tail = (tail + data.toString()).slice(-6000); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.stdin.on('error', () => {});
    child.stdin.end(prompt || '');
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(killTimer);
      if (stopped) { try { process.kill(-processChild.pid, 'SIGKILL'); } catch {} }
      child = null;
      if (stopped) reject(new Error(stopped));
      else if (code !== 0) reject(new Error(`설명 생성 단계 실패 (exit ${code})\n${tail.slice(-2000)}`));
      else resolve(tail);
    });
  });

  const promise = (async () => {
    fs.mkdirSync(dir, { recursive: true });
    const work = fs.mkdtempSync(path.join(dir, '.work-'));
    deadline = setTimeout(() => stop('설명 생성 시간이 초과되었습니다. 다시 시도해 주세요.'), timeoutMs);
    try {
      const bin = resolveEngineBin('codex', env);
      if (!bin) throw new Error('설명 생성에 필요한 Codex CLI를 찾을 수 없습니다.');
      const python = env.WCOMPARE_PYTHON || '/usr/bin/python3';
      const node = env.WCOMPARE_NODE || process.execPath;
      const args = buildCodexArgs(translateSettings);
      args[args.indexOf('read-only')] = 'workspace-write';
      fs.copyFileSync(input, path.join(work, 'source.pdf'));
      if (!Array.isArray(sourcePages) || sourcePages.some(page => typeof page !== 'string') ||
          Buffer.byteLength(JSON.stringify(sourcePages)) > 50 * 1024 * 1024) {
        throw new Error('PDF의 전체 페이지 텍스트를 준비할 수 없습니다.');
      }
      fs.writeFileSync(path.join(work, 'source-pages.json'), JSON.stringify(sourcePages));
      if (!Array.isArray(sourceOutline) || sourceOutline.length > 1000 || sourceOutline.some(item =>
        typeof item?.title !== 'string' || item.title.length > 1000 || !Number.isInteger(item.depth) || item.depth < 1 || item.depth > 20)) {
        throw new Error('논문 목차를 읽을 수 없습니다.');
      }
      fs.writeFileSync(path.join(work, 'source-outline.json'), JSON.stringify(sourceOutline));
      if (hash(fs.readFileSync(path.join(work, 'source.pdf'))) !== id.sourceHash) {
        throw new Error('PDF 내용이 바뀌었습니다. 파일을 다시 열어 주세요.');
      }
      fs.cpSync(template, path.join(work, 'paper-helper'), { recursive: true });
      const previous = load(dir, id);
      if (previous) fs.copyFileSync(path.join(previous.site, '..', 'paper.json'), path.join(work, 'previous-paper.json'));
      const prompt = buildPrompt(id, kind, instructions);
      fs.writeFileSync(path.join(work, 'prompt.txt'), prompt);
      onProgress({ stage: 'generate', message: '논문 전체를 읽고 설명을 작성하는 중…' });
      await run(bin, args, work, prompt);
      const paperFile = path.join(work, 'paper.json');
      let site = path.join(work, 'site');
      for (let attempt = 0; ; attempt++) {
        checkStopped();
        try {
          const paper = JSON.parse(fs.readFileSync(paperFile, 'utf8'));
          const inventory = JSON.parse(fs.readFileSync(path.join(work, 'source-inventory.json'), 'utf8'));
          if (!isDeepStrictEqual(inventory, paper.sourceInventory)) {
            throw new Error('번역 전에 기록한 source-inventory.json과 paper.json의 sourceInventory가 다릅니다.');
          }
          paper.paper.id = `${kind === 'web' ? 'paper' : 'interpretation'}-${id.sourceHash.slice(0, 24)}`;
          paper.paper.version = '1';
          paper.paper.sourceUrl = `paper://${id.key}/source.pdf`;
          paper.paper.pdfUrl = paper.paper.sourceUrl;
          fs.writeFileSync(paperFile, JSON.stringify(paper, null, 2));
          onProgress({ stage: 'build', message: '설명 HTML을 만들고 원문 대응·화면 구성을 검사하는 중…' });
          await run(python, [path.join(template, 'scripts/build_site.py'), '--input', paperFile, '--output', site, '--node', node], work);
          await run(python, [path.join(template, 'scripts/verify_output.py'), '--site', site], work);
          break;
        } catch (error) {
          checkStopped();
          if (attempt >= 2) throw error;
          onProgress({ stage: 'repair', message: '검사에서 찾은 문제를 수정하는 중…' });
          await run(bin, args, work, `paper.json 검사 실패를 고치세요. 원문 전체와 기존 source-inventory.json을 보존하세요. UI 자산과 빌더를 수정하지 마세요.\n${error.message}`);
        }
      }
      const inputs = readerInputs(dir, id);
      if (kind === 'interpretation' || KATEX || inputs.supplement) {
        const prepared = path.join(work, 'reader');
        fs.mkdirSync(prepared);
        await run(python, readerArgs(site, prepared, kind, inputs), work);
        site = prepared;
      }
      checkStopped();
      if (identity(input, template).sourceHash !== id.sourceHash) throw new Error('생성 중 PDF 내용이 바뀌었습니다. 다시 생성해 주세요.');
      const report = JSON.parse(fs.readFileSync(path.join(site, 'build-report.json'), 'utf8'));
      if (!report.sourceUnits || report.sourceUnits !== report.translatedUnits || report.missing.length) {
        throw new Error('원문 대응 검사를 통과하지 못했습니다.');
      }
      const generation = crypto.randomUUID();
      const root = path.join(dir, id.key);
      fs.mkdirSync(root, { recursive: true });
      const destination = path.join(root, generation);
      fs.mkdirSync(destination);
      fs.renameSync(site, path.join(destination, 'site'));
      fs.copyFileSync(paperFile, path.join(destination, 'paper.json'));
      fs.copyFileSync(path.join(work, 'source-inventory.json'), path.join(destination, 'source-inventory.json'));
      fs.copyFileSync(path.join(work, 'prompt.txt'), path.join(destination, 'prompt.txt'));
      fs.copyFileSync(path.join(work, 'source-outline.json'), path.join(destination, 'source-outline.json'));
      const meta = { ...id, kind, mathDigest: inputs.math?.digest, supplementDigest: inputs.supplement?.digest, ...(kind === 'interpretation' ? { layout: MANUSCRIPT_LAYOUT } : {}), generation, savedAt: new Date().toISOString(), report,
        files: fileHashes(path.join(destination, 'site')) };
      const pending = path.join(root, `${generation}.tmp`);
      fs.writeFileSync(pending, JSON.stringify(meta));
      fs.renameSync(pending, path.join(root, 'current.json'));
      return { ...meta, site: path.join(destination, 'site') };
    } finally {
      clearTimeout(deadline);
      clearTimeout(killTimer);
      fs.rmSync(work, { recursive: true, force: true });
    }
  })();
  return { promise, cancel };
}

module.exports = { identity, load, loadForDisplay, generate, TEMPLATE };
