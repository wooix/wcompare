// src/main/readingState.js — 이미 있는 .wcproj의 보기(view) 키만 고쳐 쓴다. electron 미의존(단위 테스트 가능).
//
// 어느 파일을 고쳐도 되는지는 호출하는 쪽(project.js)이 정한다. 여기서 지키는 것은 다음뿐이다.
//  - 파일을 만들거나 되살리지 않는다. 일반 파일(심볼릭 링크 아님)이고 wcompare 프로젝트일 때만 다룬다.
//  - patch에 들어 있는 올바른 view 키만 바꾸고, 파일의 나머지(파일 연결·마커·모르는 키)는 디스크 내용 그대로 둔다.
//  - 숨김 임시 파일에 다 쓴 뒤 rename한다. 읽은 뒤 파일이 바뀌었으면(삭제·교체) 쓰지 않는다.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pdfView, viewPatch, FORMAT, VERSION, MAX_BYTES } = require('./projectFile.js');

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function readRaw(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw?.format !== FORMAT || !Number.isInteger(raw.version) || raw.version > VERSION) return null;
    return { raw, stat };
  } catch { return null; }
}

// 저장된 보기 상태. 읽을 수 없으면 null.
function read(file) {
  const found = readRaw(file);
  return found ? pdfView(found.raw.view) : null;
}

// 보기 상태의 일부만 바꾼다. 바뀐 뒤의 보기 상태를, 다룰 수 없는 파일이면 null을 돌려준다. 쓰기 실패는 throw한다.
function patch(file, input) {
  const found = readRaw(file);
  if (!found) return null;
  const change = viewPatch(input);
  const current = isObject(found.raw.view) ? found.raw.view : {};
  const view = { ...current, ...change };
  if (change.page) view.page = { ...(isObject(current.page) ? current.page : {}), ...change.page };
  if (change.videoUrl === '') delete view.videoUrl;
  // 바뀐 것이 없으면 쓰지 않는다 — 동기화 폴더에 쓸데없는 변경을 만들지 않는다.
  if (JSON.stringify(view) === JSON.stringify(current)) return pdfView(view);

  const text = `${JSON.stringify({ ...found.raw, view }, null, 2)}\n`;
  if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) return null;
  const temporary = path.join(path.dirname(file), `.wcproj-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, text, { flag: 'wx' });
    const now = fs.lstatSync(file); // 사라졌으면 여기서 throw — 되살리지 않는다
    const { stat } = found;
    if (!now.isFile() || now.ino !== stat.ino || now.dev !== stat.dev || now.size !== stat.size || now.mtimeMs !== stat.mtimeMs) return null;
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
  return pdfView(view);
}

// 일반 저장은 렌더러의 스냅샷으로 view를 통째로 다시 쓴다. 완료 표시와 영상 주소는 patch로만 바뀌므로
// 디스크에 있던 값을 그대로 잇는다(스냅샷의 오래된 값이 지운 주소를 되살리지 않게).
function keepMeta(view, savedView) {
  const { done, videoUrl, ...rest } = isObject(view) ? view : {};
  const saved = pdfView(savedView);
  return { ...rest, ...(saved.done !== undefined && { done: saved.done }), ...(saved.videoUrl && { videoUrl: saved.videoUrl }) };
}

module.exports = { read, patch, keepMeta };
