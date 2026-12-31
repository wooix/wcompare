const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const { readBytes } = require('./fileService');

const scripts = path.resolve(__dirname, '../../resources/pdf-links');
const supported = fs.existsSync(path.resolve(__dirname, '../../dist/pdf-links/.version'));
const pending = new Map();
const { loadFile: loadMarkers } = require('./markerStore');
const version = 3;

async function runPdfTool(name, args, signal, timeout = 180000) {
  const result = await exec(process.env.WCOMPARE_PYTHON || '/usr/bin/python3', [path.join(scripts, name), ...args], {
    signal, timeout, maxBuffer: 12 * 1024 * 1024, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  return JSON.parse(result.stdout);
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

async function repairFile(paper, file, { hints, typography, previous, signal, backup = false } = {}) {
  if (!supported) return null;
  const before = readBytes(file).sha256;
  const temporary = fs.mkdtempSync(path.join(path.dirname(file), '.links-'));
  try {
    let output = path.join(temporary, 'repaired.pdf');
    const args = [paper.source, file, output];
    if (hints?.length) {
      const input = path.join(temporary, 'hints.json');
      writeJson(input, hints);
      args.push('--hints', input);
    }
    const stats = previous || await runPdfTool('repair.py', args, signal);
    const styled = path.join(temporary, 'styled.pdf');
    const styleArgs = [paper.source, fs.existsSync(output) ? output : file, styled];
    if (typography?.length) {
      const manifest = path.join(temporary, 'typography.json');
      writeJson(manifest, typography);
      styleArgs.push('--hints', manifest);
    }
    if (previous?.version === 2) styleArgs.push('--legacy-stroke');
    if (backup && paper.root) {
      const markers = loadMarkers(path.join(paper.root, 'annotations', 'translation.json'));
      if (markers.length) {
        const markerFile = path.join(temporary, 'marks.json');
        writeJson(markerFile, markers);
        styleArgs.push('--marks', markerFile);
      }
    }
    let style;
    try {
      style = await runPdfTool('typography.py', styleArgs, signal);
      if (fs.existsSync(styled)) output = styled;
    } catch (error) {
      signal?.throwIfAborted();
      console.warn('번역 PDF의 서식을 보정하지 못했습니다.', error.message);
      style = { skipped: 'unsupported PDF content' };
    }
    signal?.throwIfAborted();
    if (readBytes(file).sha256 !== before) throw new Error('보정 중 번역 파일이 바뀌었습니다.');
    if (fs.existsSync(output)) {
      if (backup) {
        const previous = path.join(paper.aiDir, 'translation-history', before + '.pdf');
        fs.mkdirSync(path.dirname(previous), { recursive: true });
        if (!fs.existsSync(previous)) fs.copyFileSync(file, previous, fs.constants.COPYFILE_EXCL);
      }
      fs.renameSync(output, file);
    }
    return { ...stats, version, sourceHash: paper.data.sourceHash, inputHash: previous?.inputHash || before,
      priorHash: before, outputHash: readBytes(file).sha256, typography: style };
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}

const reportPath = paper => path.join(paper.aiDir, 'translation-links.json');
function saveReport(paper, report) {
  if (report) writeJson(reportPath(paper), report);
}

async function ensureStoredLinks(paper) {
  if (!supported) return null;
  if (pending.has(paper.translation)) return pending.get(paper.translation);
  const saved = readJson(reportPath(paper));
  const currentHash = readBytes(paper.translation).sha256;
  const previous = saved?.sourceHash === paper.data.sourceHash && saved.outputHash === currentHash ? saved : null;
  if (previous?.version === version) return previous;
  const styleMap = readJson(path.join(paper.aiDir, 'translation-typography.json'));
  const typography = styleMap?.sourceHash === paper.data.sourceHash && styleMap.outputHash === currentHash
    && Array.isArray(styleMap.pairs) ? styleMap.pairs : [];
  const run = repairFile(paper, paper.translation, { backup: true, previous, typography }).then(report => {
    if (report.outputHash !== currentHash) {
      for (const name of ['sentence-pairs.json', 'translation-typography.json']) {
        const file = path.join(paper.aiDir, name);
        const data = readJson(file);
        if (data?.sourceHash === paper.data.sourceHash && data.outputHash === currentHash)
          writeJson(file, { ...data, outputHash: report.outputHash });
      }
    }
    saveReport(paper, report);
    return report;
  }).finally(() => pending.delete(paper.translation));
  pending.set(paper.translation, run);
  return run;
}

module.exports = { runPdfTool, supported, writeJson, readJson, repairFile, saveReport, ensureStoredLinks, reportPath };
