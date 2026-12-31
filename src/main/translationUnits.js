// 번역 PDF에서 뽑은 본문 단위. 논문 해석은 이 글을 그대로 쓰고, 모델은 단위의 ID만 고른다.
const fs = require('node:fs');
const path = require('node:path');
const links = require('./pdfTranslationLinks');
const { readBytes } = require('./fileService');

const VERSION = 2; // resources/pdf-links/units.py의 VERSION과 같다
const TIMEOUT = 20 * 60 * 1000;
const ID = /^p\d{2,}-[a-f0-9]{8}(?:-\d+)?$/;
const storePath = paper => path.join(paper.aiDir, 'translation-units.json');

// 저장된 번역본의 해시. 번역본이 없으면 null.
function translationHash(paper) {
  try { return fs.lstatSync(paper.translation).isFile() ? readBytes(paper.translation).sha256 : null; }
  catch { return null; }
}

// 링크·서식 보정은 번역문을 바꾸지 않고 파일의 해시만 바꾼다.
function sameTranslation(paper, recorded, current) {
  if (recorded === current) return true;
  const report = links.readJson(links.reportPath(paper));
  return report?.sourceHash === paper.data.sourceHash && report.outputHash === current
    && [report.inputHash, report.priorHash].includes(recorded);
}

// 해석이 지금의 번역본으로 만든 것이 아닌가. 번역 해시가 없는 예전 해석과, 번역본이 지워진 논문은 그대로 둔다.
function isStale(paper, meta) {
  if (!meta?.translationHash) return false;
  const current = translationHash(paper);
  return !!current && !sameTranslation(paper, meta.translationHash, current);
}

function valid(data) {
  return data?.version === VERSION && Array.isArray(data.units) && data.units.length > 0
    && new Set(data.units.map(unit => unit?.id)).size === data.units.length
    && data.units.every(unit => ID.test(unit.id) && Number.isInteger(unit.page) && unit.page > 0
      && ['text', 'visual'].includes(unit.kind) && typeof unit.html === 'string' && typeof unit.text === 'string'
      && Array.isArray(unit.rect) && unit.rect.length === 4 && unit.rect.every(Number.isFinite));
}

async function ensure(paper, { signal } = {}) {
  const outputHash = translationHash(paper);
  if (!outputHash) throw new Error('한국어 번역본을 찾을 수 없습니다.');
  const { sourceHash } = paper.data;
  const saved = links.readJson(storePath(paper));
  if (saved?.sourceHash === sourceHash && saved.outputHash === outputHash && valid(saved)) return saved;
  if (!links.supported) throw new Error('이 앱에는 번역본의 본문을 읽는 구성 요소가 없습니다. Apple Silicon용 앱에서 논문 해석을 생성해 주세요.');
  const temporary = fs.mkdtempSync(path.join(paper.aiDir, '.units-'));
  try {
    const output = path.join(temporary, 'units.json');
    const args = ['extract', paper.source, paper.translation, output];
    // 번역할 때 함께 만든 대응문은 지금 번역본의 것일 때만 쓰고, 실제 글자와 맞는 것만 반영된다.
    const pairs = links.readJson(path.join(paper.aiDir, 'sentence-pairs.json'));
    if (pairs?.sourceHash === sourceHash && pairs.outputHash === outputHash && Array.isArray(pairs.pairs)) {
      const file = path.join(temporary, 'pairs.json');
      fs.writeFileSync(file, JSON.stringify(pairs.pairs));
      args.push('--pairs', file);
    }
    await links.runPdfTool('units.py', args, signal, TIMEOUT);
    const data = { ...JSON.parse(fs.readFileSync(output, 'utf8')), sourceHash, outputHash };
    if (!valid(data)) throw new Error('번역본에서 본문을 읽지 못했습니다. 번역본을 확인해 주세요.');
    if (translationHash(paper) !== outputHash) throw new Error('본문을 읽는 동안 번역본이 바뀌었습니다. 다시 시도해 주세요.');
    links.writeJson(storePath(paper), data);
    return data;
  } catch (error) {
    if (signal?.aborted) throw new Error('설명 생성이 취소되었습니다.');
    throw error;
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
}

// 그림·표·수식 단위를 번역 PDF에서 잘라 낸다. images: [{ name, page, rect }]
async function renderImages(translation, images, directory, signal) {
  fs.mkdirSync(directory, { recursive: true });
  if (!images.length) return;
  const requests = path.join(directory, 'requests.json');
  fs.writeFileSync(requests, JSON.stringify(images));
  try { await links.runPdfTool('units.py', ['render', translation, requests, directory], signal, TIMEOUT); }
  finally { fs.rmSync(requests, { force: true }); }
}

module.exports = { ensure, renderImages, translationHash, sameTranslation, isStale, valid, VERSION };
