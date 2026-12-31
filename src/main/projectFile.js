// src/main/projectFile.js — .wcproj 직렬화/파싱/검증. electron 미의존(단위 테스트 가능).
const path = require('node:path');
const fs = require('node:fs');

const FORMAT = 'wcompare-project';
const VERSION = 2; // v2로 저장된 기존 파일 호환을 위해 버전은 유지 (미러 필드는 도입 후 제거됨). v1도 그대로 열린다.
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_MARKERS = 5000;
const MAX_RECTS = 500;
const KINDS = new Set(['highlight', 'underline']);

const clamp01 = (n) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);
const MAX_URL = 2048;
const MAX_ZOOM = 64;
const MAX_PAGE = 1000000;
const VIEW_ENUMS = {
  layout: ['original', 'learn', 'compare', 'interpret'],
  orientation: ['horizontal', 'vertical'], // 대조의 좌우/상하 배치. 없으면 좌우

  scroll: ['continuous', 'page'],
  notesTab: ['general', 'review', 'page', 'chat', 'study'],
  representative: ['left', 'right'],
  summaryTab: ['overview', 'narrative', 'sections', 'flow'],
};
// resume: 렌더러가 자동 저장한 보기 상태라는 표시. 없으면 저장된 값은 기본값일 뿐이라 다시 열 때 강제하지 않는다.
const VIEW_BOOLEANS = ['summary', 'notes', 'done', 'night', 'resume'];

// 강의 영상 주소. http(s)만, 계정 정보가 들어 있지 않은 것만 받는다. 통과하면 정규화한 주소, 아니면 null.
function cleanVideoUrl(value) {
  if (typeof value !== 'string' || !value || value.length > MAX_URL) return null;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return null;
    return url.href.length <= MAX_URL ? url.href : null;
  } catch { return null; }
}

// 있어도 되고 없어도 되는 보기 필드. 값이 올바른 것만 옮긴다.
function optionalView(view) {
  const out = {};
  if (!view || typeof view !== 'object') return out;
  if (view.layout === 'explain') view = { ...view, layout: 'interpret' }; // 예전 웹 설명 보기
  for (const [key, values] of Object.entries(VIEW_ENUMS)) if (values.includes(view[key])) out[key] = view[key];
  for (const key of VIEW_BOOLEANS) if (typeof view[key] === 'boolean') out[key] = view[key];
  if (typeof view.zoom === 'number' && Number.isFinite(view.zoom) && view.zoom > 0 && view.zoom <= MAX_ZOOM) out.zoom = view.zoom;
  const videoUrl = cleanVideoUrl(view.videoUrl);
  if (videoUrl) out.videoUrl = videoUrl;
  return out;
}

const pdfView = view => ({
  sync: view?.sync !== false,
  fit: view?.fit !== false,
  page: { left: view?.page?.left || 1, right: view?.page?.right || 1 },
  ...optionalView(view),
});

// 부분 갱신(patch)에서 받아들이는 키와 값. 기본값을 채우지 않고, 올바른 키만 남긴다.
// videoUrl ''은 "지운다"는 뜻이다.
function viewPatch(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  const out = optionalView(patch);
  for (const key of ['sync', 'fit']) if (typeof patch[key] === 'boolean') out[key] = patch[key];
  if (patch.videoUrl === '') out.videoUrl = '';
  if (patch.page && typeof patch.page === 'object') {
    const page = {};
    for (const side of ['left', 'right']) {
      if (Number.isSafeInteger(patch.page[side]) && patch.page[side] >= 1 && patch.page[side] <= MAX_PAGE) page[side] = patch.page[side];
    }
    if (Object.keys(page).length) out.page = page;
  }
  return out;
}

// 프로젝트 파일은 "신뢰할 수 없는 데이터"다(메일·git으로 유통된다) → 전부 다시 만든다.
function sanitizeMarkers(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_MARKERS).flatMap((m) => {
    if (!m || !KINDS.has(m.kind)) return [];
    const page = Number.isInteger(m.page) && m.page >= 1 ? m.page : null;
    if (!page) return [];
    const rects = (Array.isArray(m.rects) ? m.rects : []).slice(0, MAX_RECTS)
      .map((r) => ({ x: clamp01(r?.x), y: clamp01(r?.y), w: clamp01(r?.w), h: clamp01(r?.h) }))
      .filter((r) => r.w > 0 && r.h > 0);
    if (!rects.length) return [];
    return [{
      id: typeof m.id === 'string' ? m.id.slice(0, 64) : `mk${page}`,
      page,
      kind: m.kind,
      color: typeof m.color === 'string' ? m.color.slice(0, 32) : '#ffd64a',
      rects,
    }];
  });
}

function serialize(snapshot, projectPath) {
  const dir = path.dirname(path.resolve(projectPath));
  const fileEntry = (abs) => (abs ? { abs, rel: path.relative(dir, abs) } : null);
  const text = `${JSON.stringify({
    format: FORMAT,
    version: VERSION,
    savedAt: new Date().toISOString(),
    mode: snapshot.mode === 'pdf' ? 'pdf' : 'diff',
    files: {
      left: fileEntry(snapshot.files?.left),
      right: fileEntry(snapshot.files?.right),
    },
    view: pdfView(snapshot.view),
    ...(snapshot.managedMarkers && { managedMarkers: true }),
    markers: {
      left: sanitizeMarkers(snapshot.markers?.left),
      right: sanitizeMarkers(snapshot.markers?.right),
    },
  }, null, 2)}\n`;
  // parse가 MAX_BYTES를 거부하므로 여기서 막지 않으면 "저장은 되는데 다시 열 수 없는" 파일이 생긴다.
  // 열기 쪽 1차 관문은 stat.size(바이트)라 length가 아니라 byteLength로 재야 한다.
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) {
    throw new Error('프로젝트가 너무 커서 저장할 수 없습니다 (2MB 초과). 마커를 줄여 주세요.');
  }
  return text;
}

// 프로젝트와 파일이 함께 옮겨간 경우(git repo, 외장 드라이브)를 살리기 위해 rel을 먼저 시도한다.
function resolveEntry(entry, dir) {
  if (!entry) return null;
  const cands = [];
  if (typeof entry.rel === 'string' && entry.rel) cands.push(path.resolve(dir, entry.rel));
  if (typeof entry.abs === 'string' && entry.abs) cands.push(entry.abs);
  for (const c of cands) {
    try { if (fs.statSync(c).isFile()) return { path: c, missing: false }; } catch { /* 다음 후보 */ }
  }
  // 다른 Mac에서 .wcproj만 하위 폴더로 옮기면 rel의 깊이와 abs의 홈 경로가 모두 달라진다.
  // 이 경우에만 고정된 stash 형식의 PDF를 가장 가까운 상위 작업 폴더에서 찾는다.
  for (const c of cands) {
    const match = c.match(/\/stash\/([a-f0-9]{64})\/(original|translation)\/([^/]+\.pdf)$/i);
    if (!match) continue;
    for (let base = dir; base !== path.dirname(base); base = path.dirname(base)) {
      const stash = path.join(base, 'stash');
      const file = path.join(stash, match[1], match[2], match[3]);
      try {
        if (fs.lstatSync(stash).isDirectory() && fs.statSync(file).isFile()
            && fs.realpathSync(file) === path.join(fs.realpathSync(base), path.relative(base, file))) {
          return { path: file, missing: false };
        }
      } catch { /* 다음 상위 폴더 */ }
    }
  }
  return cands.length ? { path: cands[cands.length - 1], missing: true } : null;
}

function parse(text, projectPath) {
  if (text.length > MAX_BYTES) throw new Error('프로젝트 파일이 너무 큽니다 (2MB 초과)');
  let raw;
  try { raw = JSON.parse(text); }
  catch { throw new Error('프로젝트 파일을 읽을 수 없습니다 (JSON 형식 오류)'); }

  if (raw?.format !== FORMAT) throw new Error('wcompare 프로젝트 파일이 아닙니다');
  if (!Number.isInteger(raw.version)) throw new Error('프로젝트 파일에 version이 없습니다');
  // 관대하게 열면 모르는 필드가 조용히 유실된다 → 상위 버전은 열지 않는다.
  if (raw.version > VERSION) throw new Error(`더 새로운 버전의 프로젝트입니다 (v${raw.version}). 앱을 업데이트하세요.`);

  const dir = path.dirname(path.resolve(projectPath));
  const left = resolveEntry(raw.files?.left, dir);
  const right = resolveEntry(raw.files?.right, dir);

  return {
    projectPath: path.resolve(projectPath),
    mode: raw.mode === 'pdf' ? 'pdf' : 'diff',
    files: { left, right }, // { path, missing } | null
    view: pdfView(raw.view),
    managedMarkers: raw.managedMarkers === true,
    markers: {
      left: sanitizeMarkers(raw.markers?.left),
      right: sanitizeMarkers(raw.markers?.right),
    },
  };
}

module.exports = { serialize, parse, sanitizeMarkers, pdfView, viewPatch, cleanVideoUrl, FORMAT, VERSION, MAX_BYTES };
