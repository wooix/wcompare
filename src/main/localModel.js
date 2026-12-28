const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const MODEL = 'Index-Translate-9B · Q6_K';
const MODEL_ALIAS = 'index-translate-9b';
const location = path.join(os.homedir(), '.local', 'share', 'wcompare');
const fileName = 'Index-Translate-9B.Q6_K.gguf';
const backends = Object.fromEntries(['local', 'a100', 'onpod'].map(name => [name, {
  session: null, state: { state: 'idle', detail: '' }, jobs: 0,
}]));
const isPdfEngine = engine => Object.hasOwn(backends, engine);
let selected = null;

function remoteConfig(backend) {
  const local = backend === 'local';
  const override = local ? process.env.WCOMPARE_REMOTE_PDF_CONFIG
    : backend === 'onpod' ? process.env.WCOMPARE_ONPOD_PDF_CONFIG : undefined;
  const configPath = override || path.join(location, local ? 'remote-pdf.json' : `${backend}-pdf.json`);
  let config;
  try {
    const info = fs.statSync(configPath);
    if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077))) {
      throw new Error('소유자만 읽고 쓸 수 있는 파일이어야 합니다 (chmod 600).');
    }
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (local && !override) return null;
      if (backend === 'onpod') throw new Error('OnPod llama.cpp 서버가 아직 연결되지 않았습니다.');
    }
    throw new Error(`PDF 번역 서버 설정을 읽을 수 없습니다. ${configPath} (${error.code || (error instanceof SyntaxError ? '잘못된 JSON' : error.message)})`);
  }

  let url;
  try { url = new URL(config?.baseUrl); } catch { /* Report the configuration error below. */ }
  const loopbackHttp = url?.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((!loopbackHttp && url?.protocol !== 'https:') || url.username || url.password || url.search || url.hash) {
    throw new Error('PDF 번역 서버 baseUrl에 인증 정보와 쿼리가 없는 HTTPS 또는 로컬 HTTP 주소를 입력해 주세요.');
  }
  const key = config.apiKey ?? '';
  if (typeof config.model !== 'string' || !config.model.trim()) {
    throw new Error('PDF 번역 서버 설정에 model을 입력해 주세요.');
  }
  if (typeof key !== 'string' || /\s/.test(key) || ((!local || !loopbackHttp) && !key)) {
    throw new Error('이 PDF 번역 서버에는 유효한 apiKey가 필요합니다.');
  }
  return { baseUrl: url.href.replace(/\/+$/, ''), key, model: config.model.trim(), timeout: backend === 'a100' ? 5000 : 60000 };
}

const configuredModel = (backend = 'local') => remoteConfig(backend)?.model ?? MODEL;

function pythonRuntime(env = process.env) {
  const python = env.WCOMPARE_LOCAL_PYTHON || path.join(location, 'pdf-runtime', 'bin', 'python3');
  try {
    fs.accessSync(python, fs.constants.X_OK);
    if (fs.statSync(python).isFile()) return python;
  } catch { /* Fall through to the installation message. */ }
  throw new Error('PDF 번역용 Python 환경을 찾지 못했습니다. README의 로컬 번역 설치 방법을 확인해 주세요.');
}

async function connectRemote(remote) {
  const python = pythonRuntime();
  const headers = { 'User-Agent': 'wcompare/0.1.0' };
  if (remote.key) headers.Authorization = `Bearer ${remote.key}`;
  const response = await fetch(remote.baseUrl + '/models', {
    headers,
    redirect: 'error', signal: AbortSignal.timeout(remote.timeout),
  }).catch(error => {
    throw new Error(`PDF 번역 서버 연결 실패: ${error.cause?.code || error.message}`);
  });
  if (!response.ok) throw new Error(`PDF 번역 서버 모델 목록 조회 실패 (HTTP ${response.status})`);
  const catalog = await response.json();
  if (!Array.isArray(catalog?.data) || !catalog.data.some(item => item?.id === remote.model)) {
    throw new Error(`PDF 번역 서버에서 모델을 찾을 수 없습니다. ${remote.model}`);
  }
  return { ...remote, python, modelName: remote.model, remote: true };
}

function paths(env = process.env) {
  const candidates = (env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir));
  candidates.push('/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin'));
  const available = file => {
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); }
    catch { return false; }
  };
  const bin = env.WCOMPARE_LLAMA_SERVER || candidates.map(dir => path.join(dir, 'llama-server')).find(available);
  const model = env.WCOMPARE_LOCAL_GGUF || path.join(location, 'models', fileName);
  if (!bin || !available(bin)) throw new Error('llama-server를 찾지 못했습니다. brew install llama.cpp로 설치해 주세요.');
  if (!fs.existsSync(model)) throw new Error(`모델 파일을 찾지 못했습니다. ${model}`);
  return { bin, model, python: pythonRuntime(env) };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const { port } = listener.address();
      listener.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function terminate(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 2500);
  timer.unref();
  child.once('exit', () => clearTimeout(timer));
}

async function launch(backend, runtime, run) {
  const remote = remoteConfig(backend);
  if (remote) return connectRemote(remote);

  const { bin, model, python } = paths();
  const port = await freePort();
  if (runtime.session !== run) throw new Error('로컬 모델 준비가 취소되었습니다.');
  const origin = `http://127.0.0.1:${port}`;
  const key = randomBytes(24).toString('hex');
  const child = run.child = spawn(bin, [
    '--model', model, '--alias', MODEL_ALIAS, '--host', '127.0.0.1', '--port', String(port),
    '--ctx-size', '8192', '--parallel', '1', '--n-gpu-layers', '99', '--reasoning', 'off',
  ], { env: { ...process.env, LLAMA_API_KEY: key }, stdio: ['ignore', 'ignore', 'pipe'] });
  let problem = '';
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-5000); });
  child.on('error', error => { problem = error.message; });
  child.once('exit', (code, signal) => {
    problem = `llama-server가 종료되었습니다 (${signal || code}). ${stderr.trim().split('\n').slice(-4).join(' ')}`;
    if (runtime.session === run) {
      runtime.session = null;
      runtime.state = { state: 'error', detail: problem };
    }
  });
  const deadline = Date.now() + 90000;
  while (runtime.session === run && !problem && Date.now() < deadline) {
    // Check the authenticated route and alias before exposing the endpoint to the PDF worker.
    try {
      const response = await fetch(origin + '/v1/models', {
        headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(1500),
      });
      const catalog = response.ok && await response.json();
      if (catalog?.data?.some(item => item.id === MODEL_ALIAS)) {
        const health = await fetch(origin + '/health', { signal: AbortSignal.timeout(1500) });
        if (health.ok && runtime.session === run && !problem) return { origin, baseUrl: origin + '/v1', key, python, model: MODEL_ALIAS, modelName: MODEL };
      }
    } catch { /* The port is unavailable until the server is listening. */ }
    await delay(300);
  }
  throw new Error(problem || (runtime.session === run ? '로컬 모델을 불러오는 시간이 초과되었습니다.' : '로컬 모델 준비가 취소되었습니다.'));
}

function start(backend) {
  const runtime = backends[backend];
  if (runtime.session) return runtime.session.promise;
  const run = runtime.session = {};
  runtime.state = { state: 'loading', detail: '' };
  run.promise = launch(backend, runtime, run).then(connection => {
    if (runtime.session === run) {
      runtime.state = { state: 'ready', detail: '' };
      if (backend !== 'local') runtime.session = null;
    }
    return connection;
  }).catch(error => {
    terminate(run.child);
    if (runtime.session === run) {
      runtime.session = null;
      runtime.state = { state: 'error', detail: error.message };
    }
    throw error;
  });
  return run.promise;
}

function stopBackend(runtime) {
  const run = runtime.session;
  runtime.session = null;
  runtime.state = { state: 'idle', detail: '' };
  terminate(run?.child);
}

function stop() {
  for (const runtime of Object.values(backends)) stopBackend(runtime);
}

function setSelected(engine) {
  const previous = selected;
  selected = isPdfEngine(engine) ? engine : null;
  if (previous && previous !== selected && !backends[previous].jobs) stopBackend(backends[previous]);
  if (selected) start(selected).catch(() => {});
}

function acquire(backend = 'local') {
  backends[backend].jobs++;
  return start(backend);
}

function release(backend = 'local') {
  const runtime = backends[backend];
  runtime.jobs--;
  if (selected !== backend && !runtime.jobs && runtime.state.state !== 'error') stopBackend(runtime);
}

function status(backend = 'local') {
  try { return { ...backends[backend].state, model: configuredModel(backend) }; }
  catch (error) { return { state: 'error', detail: error.message }; }
}
module.exports = { MODEL, MODEL_ALIAS, acquire, configuredModel, isPdfEngine, release, setSelected, status, stop };
