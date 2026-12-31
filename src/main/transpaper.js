// src/main/transpaper.js — 외부 transpaper CLI로 PDF를 한국어로 오버레이 번역.
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isPdfEngine } = require('./localModel');

// Finder에서 띄운 .app은 셸을 거치지 않아 PATH가 /usr/bin:/bin:/usr/sbin:/sbin 뿐이다.
// transpaper는 내부에서 agy/claude CLI를 다시 spawn하므로 사용자 bin 디렉터리를 직접 얹어준다.
const EXTRA_BIN_DIRS = [
  path.join(os.homedir(), '.local', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
];

// agy/claude 모델명 형식 검증. transpaper의 --agy-model/--claude-model 값과 agy가 출력하는
// 모델 목록 파싱 양쪽에서 쓴다 — 선행 '-' 등 불량 값이 플래그로 오인되는 것을 막는다.
const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

const NOT_FOUND_HINT =
  'transpaper를 찾을 수 없습니다.\n\n' +
  '다음 중 하나로 해결하세요:\n' +
  '  1) ln -s <transpaper>/.venv/bin/transpaper ~/.local/bin/transpaper\n' +
  '  2) WCOMPARE_TRANSPAPER 환경변수에 실행 파일 절대경로 지정';

function pathDirs(env = process.env, extraDirs = EXTRA_BIN_DIRS) {
  const seen = new Set();
  return [...extraDirs, ...(env.PATH || '').split(path.delimiter)]
    .filter((d) => d && !seen.has(d) && seen.add(d));
}

function envWithPath(env = process.env) {
  // PYTHONUNBUFFERED: transpaper는 Python이라 stdout이 파이프면 블록 버퍼링(~8KB)이 걸린다.
  // 진행 줄("page N: ...")이 40바이트 남짓이라 버퍼를 못 채워, 끄면 전부 프로세스 종료 시점에
  // 몰아서 flush된다 → 실시간 진행률이 안 나온다. 켜면 페이지마다 즉시 도착한다.
  return { ...env, PATH: pathDirs(env).join(path.delimiter), PYTHONUNBUFFERED: '1' };
}

function isExec(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch { return false; }
}

// 탐색 순서: WCOMPARE_TRANSPAPER → PATH → 형제 저장소의 venv(개발 편의)
function resolveBin(env = process.env, appRoot = path.join(__dirname, '..', '..'), extraDirs = EXTRA_BIN_DIRS) {
  const explicit = env.WCOMPARE_TRANSPAPER;
  if (explicit) {
    if (isExec(explicit)) return explicit;
    throw new Error(`WCOMPARE_TRANSPAPER가 실행 가능한 파일이 아닙니다: ${explicit}`);
  }
  for (const dir of pathDirs(env, extraDirs)) {
    const cand = path.join(dir, 'transpaper');
    if (isExec(cand)) return cand;
  }
  const sibling = path.join(appRoot, '..', 'transpaper', '.venv', 'bin', 'transpaper');
  return isExec(sibling) ? sibling : null;
}

// agy CLI 탐색 — transpaper와 별개 실행 파일이라 venv sibling 폴백 없이 PATH 보강 디렉터리만 뒤진다
// (models:refresh에서 "agy models" 목록을 뽑을 때 씀).
function resolveAgyBin(env = process.env, extraDirs = EXTRA_BIN_DIRS) {
  for (const dir of pathDirs(env, extraDirs)) {
    const cand = path.join(dir, 'agy');
    if (isExec(cand)) return cand;
  }
  return null;
}

// 출력 경로는 항상 메인이 유도한다 — 렌더러가 임의 경로를 지정하면 임의 파일 쓰기가 된다.
function outputPathFor(input, tmpDir = os.tmpdir()) {
  const dir = path.dirname(input);
  const base = path.basename(input).replace(/\.pdf$/i, '');
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return path.join(dir, `${base}.ko.pdf`);
  } catch {
    return path.join(tmpDir, `${base}.ko.pdf`); // 원본 폴더가 읽기 전용이면 임시 폴더로
  }
}

// 한 원본 PDF의 번역본이 놓여 있을 수 있는 자리 전부. 삭제 기능이 쓴다.
// 한 자리가 아니라 두 자리인 이유: 출력 위치를 정하는 설정(keepTranslationsInStorage)은
// 번역을 마친 "뒤에" 바뀔 수 있다. 지금 설정이 가리키는 자리만 보면, 예전 설정으로 만든
// 번역본은 화면에서 지울 방법이 없는 유령으로 남는다.
// 원본 자신은 결과에서 뺀다 — 유도 규칙상(.pdf → .ko.pdf) 겹칠 수 없지만, 여기서 나온 경로가
// 곧 삭제 대상이므로 규칙의 안전성에 기대지 않고 못을 박아 둔다.
function translationCandidates(input, translationsDir, tmpDir = os.tmpdir()) {
  const cands = [outputPathFor(input, tmpDir)];
  if (translationsDir) {
    const base = path.basename(input).replace(/\.pdf$/i, '') + '.ko.pdf';
    cands.unshift(path.join(translationsDir, base));
  }
  const src = path.resolve(input);
  return [...new Set(cands.map((c) => path.resolve(c)))].filter((c) => c !== src);
}

// transpaper -v 는 페이지마다 "page N: translated K blocks, M overflowed"를 stdout에 찍는다.
const PROGRESS_RE = /^page\s+\d+:/;
const isProgressLine = (line) => PROGRESS_RE.test(line.trim());
// 끝난 쪽의 번호. 진행률은 번호가 아니라 "서로 다른 쪽이 몇 개 끝났나"로 센다 — 같은 쪽이 두 번 찍히거나
// 순서가 섞여도 맞다. 끝났다고 분명히 적힌 줄만 받는다: 시작·대기·재시도나 모르는 문구는 완료가 아니다.
const FINISHED_RE = /^page\s+(\d+):\s*(?:translated\s+\d+\s+blocks?\b|translation failed\b.*\bkeeping original\b|skipped\b)/i;
function finishedPage(line) {
  const match = FINISHED_RE.exec(line.trim());
  return match ? Number(match[1]) : null;
}

// 스트림을 줄 단위로 잘라 콜백. 마지막 조각은 다음 chunk와 이어 붙인다.
function onLines(stream, cb) {
  let tail = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    const lines = (tail + chunk).split('\n');
    tail = lines.pop();
    lines.forEach(cb);
  });
}

// "agy models" stdout 파싱 — 줄 단위로 trim하고, 빈 줄과 MODEL_NAME_RE에 안 맞는 줄은 버린다.
function parseModelList(stdout) {
  return String(stdout || '').split('\n').map((l) => l.trim()).filter((l) => l && MODEL_NAME_RE.test(l));
}

// translate()의 CLI 인자 구성 — 순수 함수로 분리해 단위 테스트한다.
// engine이 'agy'|'claude'면 --engine을 붙이고(그 외 값·미지정은 생략 = transpaper 기본 agy),
// agyModel/claudeModel은 MODEL_NAME_RE를 통과할 때만 붙인다(빈 값·불량 값은 조용히 생략).
function buildTranslateArgs(input, outPath, translateSettings = {}) {
  const args = [input, '-o', outPath, '-v'];
  const { engine, agyModel, claudeModel } = translateSettings || {};
  if (['agy', 'claude'].includes(engine)) args.push('--engine', engine);
  if (typeof agyModel === 'string' && MODEL_NAME_RE.test(agyModel)) args.push('--agy-model', agyModel);
  if (typeof claudeModel === 'string' && MODEL_NAME_RE.test(claudeModel)) args.push('--claude-model', claudeModel);
  return args;
}

/**
 * transpaper를 띄우고 진행 상황을 스트리밍한다.
 * @param {string} input 원본 PDF 절대경로
 * @param {object} [opts]
 * @param {(d:{done:number})=>void} [opts.onProgress] 페이지마다 호출
 * @param {string} [opts.output] 출력 경로를 직접 지정(없으면 outputPathFor로 유도). main이 유도한 값만 넘긴다.
 * @param {object} [opts.translateSettings] settings.get().translate — engine/agyModel/claudeModel.
 * @returns {{ promise: Promise<{output,partial,pages}>, cancel: () => void, output: string }}
 */
function translate(input, { onProgress, output, env = process.env, translateSettings } = {}) {
  if (translateSettings?.engine === 'codex') return require('./codexPdf').translatePdf(input, { onProgress, output, env, translateSettings });
  if (isPdfEngine(translateSettings?.engine)) {
    return require('./localPdf').translateLocalPdf(input, { output: output || outputPathFor(input),
      onProgress, backend: translateSettings.engine });
  }
  const bin = resolveBin(env);
  if (!bin) return { promise: Promise.reject(new Error(NOT_FOUND_HINT)), cancel() {}, output: null };

  const outPath = output || outputPathFor(input);
  // detached: 자신만의 프로세스 그룹을 갖게 해, 취소 시 transpaper가 띄운 agy/claude까지 함께 정리한다.
  let executable = bin;
  let args = buildTranslateArgs(input, outPath, translateSettings);
  const childEnv = envWithPath(env);
  const child = spawn(executable, args, {
    env: childEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });

  const finished = new Set();
  let canceled = false;
  const errTail = [];

  onLines(child.stdout, (line) => {
    const page = finishedPage(line);
    if (page === null || finished.has(page)) return;
    finished.add(page);
    onProgress?.({ done: finished.size });
  });
  onLines(child.stderr, (line) => { errTail.push(line); if (errTail.length > 40) errTail.shift(); });

  const promise = new Promise((resolve, reject) => {
    child.on('error', (e) => reject(new Error(`transpaper 실행 실패: ${e.message}`)));
    child.on('close', (code) => {
      if (canceled) return reject(new Error('번역이 취소되었습니다.'));
      // 0=성공, 2=일부 페이지는 번역 실패해 원문 유지, 그 외=오류
      if (code === 0 || code === 2) return resolve({ output: outPath, partial: code === 2, pages: finished.size });
      reject(new Error(`transpaper 오류 (exit ${code})\n${errTail.join('\n').slice(-600)}`));
    });
  });

  function cancel() {
    canceled = true;
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGTERM'); } catch { /* 이미 종료됨 */ }
  }

  return { promise, cancel, output: outPath };
}

module.exports = {
  translate, resolveBin, resolveAgyBin, outputPathFor, translationCandidates, isProgressLine, finishedPage, pathDirs, envWithPath,
  buildTranslateArgs, parseModelList, MODEL_NAME_RE, NOT_FOUND_HINT,
};
