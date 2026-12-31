// 한눈에(예전 이름: 논문 배우기) 자료의 저장과 불러오기. electron 미의존. 모델 호출도 외부 요청도 하지 않는다.
//
//   <논문 폴더>/ai/learning/<key>/current.json                 지금 쓰는 세대와 파일 해시
//   <논문 폴더>/ai/learning/<key>/<세대>/{evidence,learn,verification,recipe}.json
//   <논문 폴더>/annotations/learning-state.json                 이 프로젝트에서 보던 단계와 선택
//
// 새 세대는 숨김 작업 폴더에서 다 쓰고 다시 읽어 검증한 뒤에만 current.json을 rename으로 바꾼다.
// 그 전에 멈추거나 검증이 실패하면 이전 세대가 그대로 남는다.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { softmax } = require('../shared/learningMath.js');
const { VERSION, FORMATS, COCONUT, TOLERANCE, LIMITS, CHECKS, validateBundle } = require('./learningSchema');

const SEED = path.join(__dirname, '..', '..', 'resources', 'learning', 'coconut-v4.json');
const NAMES = ['evidence', 'learn', 'verification', 'recipe'];
const CURRENT = 'wcompare-learning-current';
const STATE = 'wcompare-learning-state';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const keyFor = sourceHash => hash(`wcompare-learning-v${VERSION}\0${sourceHash}`);
const supports = sourceHash => sourceHash === COCONUT.sourceHash;

function lstat(file) {
  try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
// 한 단계만 만든다. 링크나 파일이 있으면 그 너머에 쓰지 않는다.
function directory(dir) {
  if (!lstat(dir)) { try { fs.mkdirSync(dir); } catch (error) { if (error.code !== 'EEXIST') throw error; } }
  if (!lstat(dir)?.isDirectory()) throw new Error('학습 자료를 저장할 위치가 링크이거나 폴더가 아닙니다.');
  return dir;
}
function readFile(file) {
  const stat = lstat(file);
  if (!stat?.isFile() || stat.size > LIMITS.bytes) throw new Error('학습 자료 파일이 없거나 너무 큽니다.');
  return fs.readFileSync(file);
}
function replaceFile(file, content) {
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, content, { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}
const encode = value => `${JSON.stringify(value, null, 2)}\n`;

// 앱에 든 고정 자료. 확률은 적어 두지 않고 어휘 점수에서 여기서 계산한다.
function seedBundle(seed = JSON.parse(fs.readFileSync(SEED, 'utf8'))) {
  const head = name => ({ format: FORMATS[name], version: VERSION, sourceHash: COCONUT.sourceHash });
  const learn = structuredClone(seed.learn);
  for (const step of learn.demo.steps) {
    const probabilities = softmax(step.choices.map(choice => choice.logit));
    step.choices = step.choices.map((choice, index) => ({ ...choice, probability: probabilities[index] }));
  }
  return {
    evidence: { ...head('evidence'), ...seed.evidence },
    learn: { ...head('learn'), ...learn },
    recipe: { ...head('recipe'), generator: 'fixed-coconut', contentVersion: seed.contentVersion, modelCalls: 0, externalRequests: 0 },
    verification: { ...head('verification'), passed: true, tolerance: TOLERANCE, checks: CHECKS },
  };
}

function readGeneration(dir, files) {
  if (!lstat(dir)?.isDirectory()) throw new Error('학습 자료 세대가 없습니다.');
  const bundle = {};
  for (const name of NAMES) {
    const bytes = readFile(path.join(dir, `${name}.json`));
    if (files && hash(bytes) !== files[`${name}.json`]) throw new Error('학습 자료 파일이 바뀌었습니다.');
    bundle[name] = JSON.parse(bytes.toString('utf8'));
  }
  return validateBundle(bundle);
}

// 저장된 자료. 없거나 하나라도 맞지 않으면 null — 잘못된 자료는 화면에 내보내지 않는다.
function load(paperRoot, sourceHash) {
  if (!supports(sourceHash)) return null;
  try {
    const key = keyFor(sourceHash);
    let root = paperRoot;
    for (const part of ['ai', 'learning', key]) {
      root = path.join(root, part);
      if (!lstat(root)?.isDirectory()) return null;
    }
    const meta = JSON.parse(readFile(path.join(root, 'current.json')).toString('utf8'));
    if (meta?.format !== CURRENT || meta.version !== VERSION || meta.sourceHash !== sourceHash || meta.key !== key
      || typeof meta.generation !== 'string' || !UUID.test(meta.generation) || !meta.files) return null;
    return { ...readGeneration(path.join(root, meta.generation), meta.files), generation: meta.generation, savedAt: String(meta.savedAt) };
  } catch { return null; }
}

function publish(paperRoot, sourceHash, bundle) {
  if (!supports(sourceHash)) throw new Error('이 논문의 학습 자료는 아직 없습니다.');
  validateBundle(bundle);
  const key = keyFor(sourceHash);
  const root = directory(path.join(directory(path.join(directory(path.join(paperRoot, 'ai')), 'learning')), key));
  const generation = crypto.randomUUID();
  const work = path.join(root, `.work-${generation}`);
  const target = path.join(root, generation);
  let published = false;
  try {
    fs.mkdirSync(work);
    const files = {};
    for (const name of NAMES) {
      const content = encode(bundle[name]);
      fs.writeFileSync(path.join(work, `${name}.json`), content, { flag: 'wx' });
      files[`${name}.json`] = hash(content);
    }
    const checked = readGeneration(work, files); // 디스크에 실제로 쓰인 내용으로 한 번 더 확인한다
    fs.renameSync(work, target);
    const savedAt = new Date().toISOString();
    replaceFile(path.join(root, 'current.json'), encode({ format: CURRENT, version: VERSION, sourceHash, key, generation, savedAt, files }));
    published = true;
    return { ...checked, generation, savedAt };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    if (!published) fs.rmSync(target, { recursive: true, force: true });
  }
}

// 저장된 자료를 다시 쓰고, 없거나 손상됐거나 앱의 고정 자료가 더 새로우면 새 세대를 만든다.
function ensure(paperRoot, sourceHash, seed) {
  if (!supports(sourceHash)) return null;
  const saved = load(paperRoot, sourceHash);
  let bundle;
  try {
    bundle = seedBundle(seed);
    if (saved && saved.recipe.contentVersion >= bundle.recipe.contentVersion) return { ...saved, notice: '' };
    validateBundle(bundle);
  } catch (error) {
    if (saved) return { ...saved, notice: '' };
    throw error;
  }
  try { return { ...publish(paperRoot, sourceHash, bundle), notice: '' }; }
  catch (error) {
    // 저장하지 못해도 읽을 수는 있다. 검증된 자료만 여기까지 온다.
    return { ...(saved || bundle), notice: `학습 자료를 프로젝트에 저장하지 못했습니다: ${error.message}` };
  }
}

// ── 보던 자리 ──
const VIEWS = ['home', 'skim', 'read'];
function sanitizeState(raw) {
  const state = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return state;
  const pick = (key, values) => { if (values.includes(raw[key])) state[key] = raw[key]; };
  pick('view', VIEWS);
  pick('route', ['cot', 'coconut']);
  pick('calc', [0, 1, 2]);
  pick('stage', [0, 1, 2, 3, 4, 5, 6]);
  pick('latents', [1, 2]);
  for (const key of ['question', 'claim', 'example', 'task']) {
    if (typeof raw[key] === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(raw[key])) state[key] = raw[key];
  }
  const scroll = {};
  for (const view of VIEWS) {
    const value = raw.scroll?.[view];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e6) scroll[view] = Math.round(value);
  }
  state.scroll = scroll;
  return state;
}
const stateFile = paperRoot => path.join(paperRoot, 'annotations', 'learning-state.json');

function loadState(paperRoot, sourceHash) {
  try {
    const data = JSON.parse(readFile(stateFile(paperRoot)).toString('utf8'));
    return data?.format === STATE && data.version === VERSION && data.sourceHash === sourceHash ? sanitizeState(data.state) : {};
  } catch { return {}; }
}
function saveState(paperRoot, sourceHash, raw) {
  if (!supports(sourceHash)) throw new Error('이 논문의 학습 자료는 아직 없습니다.');
  directory(path.join(paperRoot, 'annotations'));
  replaceFile(stateFile(paperRoot), encode({ format: STATE, version: VERSION, sourceHash, state: sanitizeState(raw) }));
}

module.exports = { SEED, keyFor, supports, seedBundle, load, publish, ensure, sanitizeState, loadState, saveState };
