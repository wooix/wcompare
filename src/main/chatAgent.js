// src/main/chatAgent.js — 프로젝트 채팅 한 턴을 선택된 번역 엔진으로 실행한다. electron 미의존.
//
// 호출마다 독립 실행이다. 대화 이력은 backend(projectChat)가 프롬프트에 실어 보내므로 CLI의
// 전역 세션을 쓰지 않는다. 내려받은 논문 폴더는 신뢰할 수 없는 입력이라, CLI는 읽기 전용으로만
// 띄우고 프로젝트 쪽 설정·훅·MCP·PATH가 끼어들 틈을 닫는다. 쓰기는 전부 backend가 한다.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const localModel = require('./localModel');
const { resolveEngineBin } = require('./paperSummary');
const { buildCodexArgs } = require('./codexEngine');
const { pathDirs } = require('./transpaper');

const CLI_ENGINES = ['codex', 'claude', 'agy'];
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const READ_TOOLS = 'Read,Glob,Grep';
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_PROMPT_BYTES = 600 * 1024; // agy는 argv로 받는다 — ARG_MAX(1MB) 아래로 유지한다.
const MAX_ANSWER_CHARS = 200000;
const KILL_GRACE_MS = 3000;

// 자식이 cwd(신뢰할 수 없는 프로젝트)에서 코드를 주워 오게 만드는 변수와, 부모 에이전트 세션의 흔적.
const DROPPED_ENV = [
  'NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'BASH_ENV', 'ENV', 'CDPATH',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH',
  'OLDPWD', 'INIT_CWD', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_PROJECT_DIR',
];

const canceled = () => Object.assign(new Error('채팅이 취소되었습니다.'), { name: 'AbortError', code: 'ABORT_ERR' });

function stripControlChars(s) {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    out += (c < 32 && c !== 10 && c !== 9) || c === 127 || (c >= 128 && c <= 159) ? ' ' : ch;
  }
  return out;
}

// CLI가 색을 끄라는 지시를 무시하고 ANSI를 섞어 보내는 경우가 있다. 답은 textContent로 그려진다.
function cleanAnswer(raw) {
  const text = String(raw ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\r\n?/g, '\n');
  const clean = stripControlChars(text).trim();
  return clean.length > MAX_ANSWER_CHARS ? `${clean.slice(0, MAX_ANSWER_CHARS)}…` : clean;
}

const inside = (dir, target) => target === dir || target.startsWith(dir + path.sep);
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

function projectDir(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('채팅을 실행할 프로젝트 폴더가 올바르지 않습니다.');
  let dir;
  try { dir = fs.realpathSync(cwd); } catch { /* reported below */ }
  if (!dir || !fs.statSync(dir).isDirectory() || dir === path.parse(dir).root) {
    throw new Error('채팅을 실행할 프로젝트 폴더를 찾을 수 없습니다.');
  }
  return dir;
}

// 상대 경로·프로젝트 안쪽 경로를 PATH에서 빼야 프로젝트에 심어 둔 실행 파일이 잡히지 않는다.
function agentEnv(env, dir) {
  const out = { ...env };
  for (const name of DROPPED_ENV) delete out[name];
  out.PATH = pathDirs(env).filter(d => path.isAbsolute(d) && !inside(dir, real(d))).join(path.delimiter);
  out.PWD = dir;
  out.NO_COLOR = '1';
  return out;
}

function exactModel(engine, value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' || !MODEL_RE.test(value)) throw new Error(`${engine} 모델 이름을 확인해 주세요.`);
  return value;
}

// 순수 함수(단위 테스트용). 설정된 모델이 올바르지 않으면 기본 모델로 조용히 바꾸지 않고 던진다.
function buildAgentArgs(engine, translate = {}, prompt = '') {
  if (engine === 'codex') {
    const args = buildCodexArgs(translate);
    // 프로젝트의 AGENTS.md는 내려받은 자료와 함께 들어올 수 있는 지시문이다. 읽지 않게 한다.
    // 사용자 config·rules도 읽지 않는다 — 질문마다 사용자 MCP·에이전트가 재귀로 뜨지 않게.
    // 모델·effort는 buildCodexArgs가 인자로 명시하므로 그대로 유지된다.
    args.splice(args.length - 1, 0, '-c', 'project_doc_max_bytes=0', '--ignore-user-config', '--ignore-rules');
    return args;
  }
  if (engine === 'claude') {
    const model = exactModel(engine, translate.claudeModel);
    return ['-p', '--tools', READ_TOOLS, '--permission-mode', 'dontAsk', '--allowedTools', READ_TOOLS,
      '--strict-mcp-config', '--setting-sources', 'user', '--no-session-persistence', '--disable-slash-commands',
      ...(model ? ['--model', model] : [])];
  }
  if (engine === 'agy') {
    const model = exactModel(engine, translate.agyModel);
    return ['-p', prompt, '--mode', 'plan', '--sandbox', '--disable-slash-commands', ...(model ? ['--model', model] : [])];
  }
  throw new Error('지원하지 않는 채팅 엔진입니다.');
}

function agentInfo(translate) {
  const engine = typeof translate?.engine === 'string' ? translate.engine : '';
  let model = '';
  if (localModel.isPdfEngine(engine)) {
    try { model = localModel.configuredModel(engine); } catch { /* 설정 오류는 실행 시점에 알린다 */ }
  } else if (engine === 'codex') model = [translate.codexModel, translate.codexEffort].filter(Boolean).join(' · ');
  else if (engine === 'claude') model = translate.claudeModel || '';
  else if (engine === 'agy') model = translate.agyModel || '';
  return { engine, model: String(model) };
}

function runCli(engine, prompt, { dir, translate, env, signal, progress, timeoutMs, maxOutputBytes, killGraceMs }) {
  const childEnv = agentEnv(env, dir);
  const bin = resolveEngineBin(engine, childEnv);
  if (!bin) throw new Error(`${engine} CLI를 찾을 수 없습니다. 설치 상태를 확인해 주세요.`);
  if (!path.isAbsolute(bin) || inside(dir, real(bin))) throw new Error(`${engine} CLI 경로를 신뢰할 수 없습니다.`);
  const args = buildAgentArgs(engine, translate, prompt);
  const viaStdin = engine !== 'agy';

  return new Promise((resolve, reject) => {
    // detached: 자기 프로세스 그룹을 갖게 해 CLI가 띄운 자식까지 함께 정리한다.
    const child = spawn(bin, args, {
      cwd: dir, env: childEnv, detached: true, shell: false, windowsHide: true,
      stdio: [viaStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    let bytes = 0;
    let settled = false;
    let closed = false;
    let killTimer = null;
    let announced = false;

    const signalGroup = (name) => {
      if (!child.pid) return;
      try { process.kill(-child.pid, name); } catch { try { child.kill(name); } catch { /* already gone */ } }
    };
    const kill = () => {
      if (closed || killTimer) return;
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => { if (!closed) signalGroup('SIGKILL'); }, killGraceMs);
      killTimer.unref?.();
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error); else resolve(value);
    };
    // close를 기다리지 않고 끝낸다 — SIGTERM을 무시하는 CLI 앞에서 UI가 갇히지 않게.
    const abort = (error) => { kill(); finish(error); };
    const onAbort = () => abort(canceled());
    const timer = timeoutMs > 0
      ? setTimeout(() => abort(new Error(`${engine} 응답 시간이 초과되어 중단했습니다 (${Math.round(timeoutMs / 1000)}초).`)), timeoutMs)
      : null;
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxOutputBytes) return abort(new Error(`${engine} 응답이 너무 길어 중단했습니다.`));
      chunks.push(chunk);
      if (!announced) { announced = true; progress('답변을 받는 중'); }
    });
    child.stderr.resume(); // CLI 로그에는 경로·계정·토큰 조각이 섞인다. 읽어서 버리고 화면에 올리지 않는다.
    child.on('error', (error) => finish(new Error(`${engine} 실행 실패 (${error.code || 'spawn'})`)));
    child.on('close', (code, sig) => {
      closed = true;
      clearTimeout(killTimer);
      signalGroup('SIGKILL'); // 리더가 끝난 뒤 그룹에 남은 프로세스 정리
      if (settled) return;
      if (code !== 0) return finish(new Error(`${engine} 응답 실패 (${sig || `exit ${code}`}). CLI 로그인 상태와 모델 설정을 확인해 주세요.`));
      const answer = cleanAnswer(Buffer.concat(chunks).toString('utf8'));
      if (!answer) return finish(new Error(`${engine} 응답이 비어 있습니다. 다시 시도해 주세요.`));
      finish(null, answer);
    });

    if (viaStdin) {
      child.stdin.on('error', () => {}); // 일찍 끝난 CLI는 close/error가 알린다.
      child.stdin.end(prompt);
    }
    progress(`${engine} 응답을 기다리는 중`);
    if (signal?.aborted) onAbort();
  });
}

async function readCapped(response, max) {
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    bytes += value.length;
    if (bytes > max) {
      await reader.cancel().catch(() => {});
      throw new Error('로컬 모델 응답이 너무 길어 중단했습니다.');
    }
    chunks.push(Buffer.from(value));
  }
}

// 로컬·사설 서버 엔진. 실패해도 클라우드 CLI로 넘어가지 않는다 — 사용자가 고른 엔진 밖으로
// 논문 내용이 나가면 안 된다.
async function runLocal(backend, prompt, { signal, progress, timeoutMs, maxOutputBytes }) {
  const controller = new AbortController();
  let timedOut = false;
  const stop = () => controller.abort();
  signal?.addEventListener('abort', stop, { once: true });
  const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; stop(); }, timeoutMs) : null;
  const aborted = new Promise((_, reject) => controller.signal.addEventListener('abort', () => reject(canceled()), { once: true }));
  aborted.catch(() => {});
  progress('로컬 모델을 준비하는 중');
  try {
    const pending = localModel.acquire(backend);
    pending.catch(() => {});
    const connection = await Promise.race([pending, aborted]);
    progress('로컬 모델 응답을 기다리는 중');
    const headers = { 'Content-Type': 'application/json' };
    if (connection.key) headers.Authorization = `Bearer ${connection.key}`;
    const response = await fetch(`${connection.baseUrl}/chat/completions`, {
      method: 'POST', headers, redirect: 'error', signal: controller.signal,
      body: JSON.stringify({ model: connection.model, stream: false, messages: [{ role: 'user', content: prompt }] }),
    }).catch((error) => {
      if (controller.signal.aborted) throw error;
      throw new Error(`로컬 모델 요청 실패: ${error.cause?.code || error.message}`);
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`로컬 모델 응답 실패 (HTTP ${response.status})`);
    }
    let content;
    try { content = JSON.parse(await readCapped(response, maxOutputBytes))?.choices?.[0]?.message?.content; }
    catch (error) {
      if (controller.signal.aborted || /너무 길어/.test(error.message)) throw error;
      throw new Error('로컬 모델 응답 형식이 올바르지 않습니다.');
    }
    const answer = cleanAnswer(typeof content === 'string' ? content.replace(/^\s*<think>[\s\S]*?<\/think>/, '') : '');
    if (!answer) throw new Error('로컬 모델 응답이 비어 있습니다. 다시 시도해 주세요.');
    return answer;
  } catch (error) {
    if (signal?.aborted) throw canceled();
    if (timedOut) throw new Error(`로컬 모델 응답 시간이 초과되어 중단했습니다 (${Math.round(timeoutMs / 1000)}초).`);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    localModel.release(backend);
  }
}

/**
 * 채팅 한 턴을 실행하고 답의 평문을 돌려준다.
 * env·timeoutMs·maxOutputBytes·killGraceMs는 테스트용 seam이다.
 * @returns {Promise<string>}
 */
async function runAgent({
  cwd, translate, prompt, signal, onProgress, env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS, maxOutputBytes = MAX_OUTPUT_BYTES, killGraceMs = KILL_GRACE_MS,
} = {}) {
  const engine = translate?.engine;
  const text = stripControlChars(typeof prompt === 'string' ? prompt : '');
  if (!text.trim()) throw new Error('질문 내용이 없습니다.');
  if (Buffer.byteLength(text) > MAX_PROMPT_BYTES) throw new Error('질문과 첨부한 본문이 너무 깁니다. 범위를 줄여 다시 시도해 주세요.');
  if (signal?.aborted) throw canceled();
  const progress = (detail) => { try { onProgress?.(detail); } catch { /* 진행 표시는 실패해도 답에 영향이 없다 */ } };
  const options = { translate, env, signal, progress, timeoutMs, maxOutputBytes, killGraceMs };
  if (localModel.isPdfEngine(engine)) return runLocal(engine, text, options);
  if (!CLI_ENGINES.includes(engine)) throw new Error('지원하지 않는 채팅 엔진입니다.');
  return runCli(engine, text, { ...options, dir: projectDir(cwd) });
}

module.exports = { runAgent, agentInfo, buildAgentArgs, cleanAnswer, agentEnv };
