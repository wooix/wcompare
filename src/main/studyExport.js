// 학습 노트(메모 + 요약)를 Word(.docx)로 내보낸다. 문서 조립은 resources/study_export.py가 한다:
// JSON을 stdin으로 받아 docx 바이트를 stdout으로 돌려준다. 여기서는 렌더러가 보낸 값을 검문하고,
// 워커를 돌리고, 사용자가 고른 자리에 안전하게 쓰는 일만 한다.
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { sanitizeFileNamePart } = require('./summaryExport.js');

const worker = path.resolve(__dirname, '../../resources/study_export.py');
const FAILED = 'Word 문서를 만들지 못했습니다.';
const EMPTY = '내보낼 내용이 없습니다. 메모나 요약을 먼저 작성해 주세요.';
const INVALID = '내보낼 학습 자료의 형식이 올바르지 않습니다.';
const MAX_TEXT_CHARS = 200000; // 메모 탭·페이지·요약 파트 하나의 상한(paperProjects·summaryStore와 같다)
const MAX_PAGES = 5000;
const MAX_TOTAL_CHARS = 4 * 1024 * 1024;
const MAX_NAME_CHARS = 200;
const MAX_DOCX_BYTES = 64 * 1024 * 1024;
const NOTE_KEYS = ['general', 'review'];
const SUMMARY_KEYS = ['overview', 'narrative', 'sections'];
// 리뷰 탭의 빈 양식. 손대지 않은 양식은 내용으로 치지 않는다(워커도 같은 양식을 건너뛴다).
const REVIEW_TEMPLATE = '강점\n-\n-\n-\n\n약점\n-\n-\n-\n\n제안\n-';

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function text(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(INVALID);
  if (value.length > MAX_TEXT_CHARS) throw new Error('내보낼 항목이 너무 깁니다(항목당 20만 자까지).');
  return value;
}

// 표시용 이름. 경로가 섞여 와도 파일 이름만 남긴다.
function name(value) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new Error(INVALID);
  // eslint-disable-next-line no-control-regex
  return path.basename(value.replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_NAME_CHARS);
}

const hasText = value => value.trim() !== '';
const hasReview = value => hasText(value) && value.replace(/\r\n?/g, '\n').trim() !== REVIEW_TEMPLATE;

// 렌더러가 보낸 값 -> 워커에 넘길 값. 모르는 필드는 버리고, 형식·크기가 어긋나거나 내용이 없으면 거부한다.
function normalize(data) {
  if (!isRecord(data) || !isRecord(data.notes ?? {}) || !isRecord(data.summary ?? {})) throw new Error(INVALID);
  const rawNotes = data.notes ?? {};
  const rawSummary = data.summary ?? {};
  const rawPages = rawNotes.pages ?? {};
  if (!isRecord(rawPages)) throw new Error(INVALID);
  const pageEntries = Object.entries(rawPages);
  if (pageEntries.length > MAX_PAGES) throw new Error('페이지 메모가 너무 많습니다.');

  const notes = Object.fromEntries(NOTE_KEYS.map(key => [key, text(rawNotes[key])]));
  const summary = Object.fromEntries(SUMMARY_KEYS.map(key => [key, text(rawSummary[key])]));
  const pages = {};
  for (const [page, value] of pageEntries) {
    if (!/^[1-9]\d{0,5}$/.test(page)) throw new Error(INVALID);
    const note = text(value);
    if (hasText(note)) pages[page] = note;
  }
  notes.pages = pages;

  const parts = [notes.general, notes.review, ...Object.values(pages), ...Object.values(summary)];
  if (parts.reduce((sum, part) => sum + part.length, 0) > MAX_TOTAL_CHARS) throw new Error('내보낼 내용이 너무 큽니다.');
  const filled = hasText(notes.general) || hasReview(notes.review) || Object.keys(pages).length > 0
    || Object.values(summary).some(hasText);
  if (!filled) throw new Error(EMPTY);

  return { title: name(data.title), source: name(data.source), notes, summary };
}

// 워커를 돌려 docx 바이트를 받는다. 실패 사유는 워커가 stderr에 쓴 짧은 한국어 문장만 그대로 전한다.
function render(payload, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.env.WCOMPARE_PYTHON || '/usr/bin/python3', ['-I', worker], {
      signal, encoding: 'buffer', timeout: 60 * 1000, maxBuffer: MAX_DOCX_BYTES,
    }, (error, stdout, stderr) => {
      if (error) {
        if (error.name === 'AbortError' || error.code === 'ABORT_ERR') return reject(error);
        if (error.code === 'ENOENT') return reject(new Error('Word 내보내기에 필요한 Python 3을 찾지 못했습니다.'));
        const message = String(stderr || '').trim();
        return reject(new Error(message && message.length < 300 && !message.includes('Traceback') ? message : FAILED));
      }
      // docx는 zip이다. 다른 것이 나왔으면 저장하지 않는다.
      if (!Buffer.isBuffer(stdout) || stdout.length < 4 || stdout.readUInt32LE(0) !== 0x04034b50) {
        return reject(new Error(FAILED));
      }
      resolve(stdout);
    });
    child.stdin?.on('error', () => {}); // 워커가 입력을 다 읽기 전에 끝날 수 있다
    child.stdin?.end(JSON.stringify(payload), 'utf8');
  });
}

function defaultFileName(payload) {
  const stem = sanitizeFileNamePart(payload.title) || sanitizeFileNamePart(payload.source.replace(/\.[^.]+$/, '')) || '논문';
  return `${stem}-학습노트.docx`;
}

// 사용자가 저장 창에서 고른 자리에 쓴다. 임시 파일에 쓴 뒤 바꿔치기해, 실패해도 반쪽 파일이 남지 않는다.
// 확장자가 .docx가 아니면 붙이는데, 그 이름은 저장 창이 덮어쓰기를 묻지 않았으므로 있는 파일은 덮지 않는다.
async function write(chosenPath, docx) {
  if (typeof chosenPath !== 'string' || !path.isAbsolute(chosenPath)) throw new Error('저장할 위치가 올바르지 않습니다.');
  const chosen = path.extname(chosenPath).toLowerCase() === '.docx';
  const target = chosen ? chosenPath : `${chosenPath}.docx`;
  const temp = path.join(path.dirname(target), `.${randomUUID()}.docx.tmp`);
  try {
    await fs.promises.writeFile(temp, docx, { flag: 'wx' });
    if (chosen) await fs.promises.rename(temp, target);
    else {
      await fs.promises.link(temp, target); // 이미 있으면 EEXIST
      await fs.promises.unlink(temp);
    }
  } catch (error) {
    await fs.promises.unlink(temp).catch(() => {});
    if (error.code === 'EEXIST') throw new Error('같은 이름의 파일이 이미 있습니다. 다른 이름으로 저장해 주세요.');
    throw new Error(`Word 문서를 저장하지 못했습니다(${error.code || '알 수 없는 오류'}).`);
  }
  return target;
}

module.exports = { normalize, render, defaultFileName, write, REVIEW_TEMPLATE };
