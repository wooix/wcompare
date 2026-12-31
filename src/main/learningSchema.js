// 학습 자료(evidence·learn·recipe·verification)의 검증. electron 미의존(단위 테스트 가능).
// 자료 파일은 프로젝트와 함께 옮겨 다니므로 신뢰하지 않는다. 화면이 쓰는 필드를 모두 확인하고,
// 모르는 필드·잘못된 쪽·깨진 근거 참조·맞지 않는 계산이 하나라도 있으면 전체를 거부한다.
const { softmax, graphLevels } = require('../shared/learningMath.js');

const VERSION = 1;
const FORMATS = {
  evidence: 'wcompare-learning-evidence', learn: 'wcompare-learning',
  recipe: 'wcompare-learning-recipe', verification: 'wcompare-learning-verification',
};
// Coconut, arXiv 2412.06769v4. 이 파일 해시로만 알아본다(제목·파일 이름은 보지 않는다).
const COCONUT = {
  sourceHash: '27db5069d4361a607f02133ab4da4d9dae601bfbff0677191b3ba7febe2f987c',
  pages: 18,
  objects: { 'Figure 1': 2, 'Figure 2': 4, 'Figure 5': 7, 'Figure 6': 8, 'Table 1': 9, 'Table 4': 17 },
  // 7쪽 본문에 적힌 두 값. 그림 5에만 있는 다른 숫자는 확인되지 않아 자료에 넣지 않는다.
  observations: { lempus: 0.33, rorpus: 0.87 },
};
const TOLERANCE = 0.001;
const LIMITS = { depth: 12, nodes: 6000, text: 1200, bytes: 512 * 1024 };
const ID = /^[a-z][a-z0-9-]{0,39}$/;
const BAD_KEYS = new Set(['__proto__', 'prototype', 'constructor', 'html', 'innerhtml', 'script', 'style', 'src', 'href', 'url', 'pdf', 'base64', 'path', 'file']);
const BAD_TEXT = [
  [/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/, '제어 문자'],
  [/%PDF-|JVBERi0/i, 'PDF 내용'],
  [/;\s*base64|[A-Za-z0-9+/_-]{160,}={0,2}/i, '인코딩된 데이터'],
  [/\b(?:javascript|vbscript|data|file|blob|https?|paper|app)\s*:/i, '주소'],
  [/<\s*[/!?a-z]/i, 'HTML 태그'],
  [/zhorpus|sterpus|gwompus|lorpus|yimpus|0\.0002|0\.00005|grimpus\D{0,12}0\.32/i, '확인되지 않은 그림 5의 값'],
];

function fail(where, message) { throw new Error(`학습 자료 검증 실패 (${where}): ${message}`); }
const plain = value => !!value && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));

function scan(root) {
  let nodes = 0;
  (function walk(value, where, depth) {
    if (++nodes > LIMITS.nodes || depth > LIMITS.depth) fail(where, '자료가 너무 크거나 깊습니다.');
    if (typeof value === 'string') {
      if (value.length > LIMITS.text) fail(where, '글이 너무 깁니다.');
      const checked = value.replace(/<(?:bot|eot)>/g, ''); // 논문이 쓰는 두 특수 토큰의 이름
      for (const [pattern, label] of BAD_TEXT) if (pattern.test(checked)) fail(where, `허용되지 않은 내용입니다: ${label}`);
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) fail(where, '숫자가 올바르지 않습니다.');
    } else if (Array.isArray(value)) value.forEach((item, index) => walk(item, `${where}[${index}]`, depth + 1));
    else if (plain(value)) {
      for (const key of Object.keys(value)) {
        if (BAD_KEYS.has(key.toLowerCase())) fail(where, `허용되지 않은 항목입니다: ${key}`);
        walk(value[key], `${where}.${key}`, depth + 1);
      }
    } else if (value !== null && typeof value !== 'boolean') fail(where, '지원하지 않는 값입니다.');
  })(root, 'data', 0);
}

function shape(value, where, keys, optional = []) {
  if (!plain(value)) fail(where, '형식이 올바르지 않습니다.');
  for (const key of keys) if (!Object.hasOwn(value, key)) fail(where, `${key} 항목이 없습니다.`);
  for (const key of Object.keys(value)) if (!keys.includes(key) && !optional.includes(key)) fail(where, `모르는 항목입니다: ${key}`);
}
function text(value, where, max = 600) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(where, '글이 비었거나 너무 깁니다.');
}
function number(value, where, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) fail(where, '숫자가 범위를 벗어났습니다.');
}
function list(value, where, min, max, check) {
  if (!Array.isArray(value) || value.length < min || value.length > max) fail(where, '목록의 길이가 올바르지 않습니다.');
  value.forEach((item, index) => check(item, `${where}[${index}]`));
}
function ids(items, where) {
  const seen = new Set();
  for (const item of items) {
    if (typeof item.id !== 'string' || !ID.test(item.id) || seen.has(item.id)) fail(where, 'ID가 잘못되었거나 겹칩니다.');
    seen.add(item.id);
  }
  return seen;
}
function header(value, name, sourceHash) {
  if (!plain(value) || value.format !== FORMATS[name] || value.version !== VERSION) fail(name, '지원하지 않는 형식입니다.');
  if (value.sourceHash !== sourceHash) fail(name, '다른 논문의 자료입니다.');
}
const HEAD = ['format', 'version', 'sourceHash'];

function validateEvidence(evidence, paper = COCONUT) {
  scan(evidence);
  header(evidence, 'evidence', paper.sourceHash);
  shape(evidence, 'evidence', [...HEAD, 'pageCount', 'items']);
  if (evidence.pageCount !== paper.pages) fail('evidence', '원문의 쪽수가 다릅니다.');
  list(evidence.items, 'evidence.items', 1, 200, (item, where) => {
    shape(item, where, ['id', 'kind', 'page', 'label', 'note'], ['locate']);
    if (!['section', 'text', 'figure', 'table'].includes(item.kind)) fail(where, '근거의 종류가 올바르지 않습니다.');
    if (!Number.isInteger(item.page) || item.page < 1 || item.page > paper.pages) fail(where, '원문에 없는 쪽입니다.');
    text(item.label, where, 80);
    text(item.note, where, 200);
    const object = item.kind === 'figure' || item.kind === 'table';
    if (object !== Object.hasOwn(item, 'locate')) fail(where, '그림·표의 이름이 올바르지 않습니다.');
    if (object && (!Object.hasOwn(paper.objects, item.locate) || paper.objects[item.locate] !== item.page
      || item.locate.startsWith('Figure') !== (item.kind === 'figure'))) fail(where, '그림·표가 그 쪽에 있지 않습니다.');
  });
  return ids(evidence.items, 'evidence.items');
}

function validateLearn(learn, known, paper = COCONUT) {
  scan(learn);
  header(learn, 'learn', paper.sourceHash);
  shape(learn, 'learn', [...HEAD, 'paper', 'hero', 'skim', 'claims', 'questions', 'demo', 'candidates', 'curriculum', 'results']);
  const refs = (value, where) => {
    list(value, where, 1, 8, (ref, at) => { if (typeof ref !== 'string' || !known.has(ref)) fail(at, '없는 근거를 가리킵니다.'); });
    if (new Set(value).size !== value.length) fail(where, '같은 근거가 두 번 있습니다.');
  };
  const texts = (value, where, min, max) => list(value, where, min, max, (item, at) => text(item, at));

  shape(learn.paper, 'paper', ['short', 'title', 'authors', 'edition', 'released']);
  for (const key of Object.keys(learn.paper)) text(learn.paper[key], `paper.${key}`, 200);
  shape(learn.hero, 'hero', ['question', 'answer', 'caption', 'refs']);
  text(learn.hero.question, 'hero.question', 120);
  texts(learn.hero.answer, 'hero.answer', 1, 3);
  text(learn.hero.caption, 'hero.caption');
  refs(learn.hero.refs, 'hero.refs');

  shape(learn.skim, 'skim', ['route', 'sections', 'summary']);
  list(learn.skim.route, 'skim.route', 1, 8, (item, where) => {
    shape(item, where, ['label', 'hint', 'ref']);
    text(item.label, where, 80);
    text(item.hint, where, 200);
    refs([item.ref], where);
  });
  list(learn.skim.sections, 'skim.sections', 1, 20, (item, where) => {
    shape(item, where, ['label', 'ref']);
    text(item.label, where, 80);
    refs([item.ref], where);
  });
  texts(learn.skim.summary, 'skim.summary', 1, 8);

  shape(learn.claims, 'claims', ['nodes', 'edges']);
  list(learn.claims.nodes, 'claims.nodes', 2, 16, (node, where) => {
    shape(node, where, ['id', 'title', 'detail', 'refs']);
    text(node.title, where, 80);
    text(node.detail, where);
    refs(node.refs, where);
  });
  ids(learn.claims.nodes, 'claims.nodes');
  list(learn.claims.edges, 'claims.edges', 1, 40, (edge, where) => {
    if (!Array.isArray(edge) || edge.length !== 2) fail(where, '연결 형식이 올바르지 않습니다.');
  });
  try { graphLevels(learn.claims.nodes.map(node => node.id), learn.claims.edges); } catch (error) { fail('claims', error.message); }

  list(learn.questions, 'questions', 1, 12, (item, where) => {
    shape(item, where, ['id', 'title', 'look', 'answer', 'limit', 'refs', 'widget']);
    text(item.title, where, 80);
    text(item.look, where);
    texts(item.answer, where, 1, 5);
    text(item.limit, where);
    refs(item.refs, where);
    if (!['none', 'demo', 'curriculum', 'candidates', 'results'].includes(item.widget)) fail(where, '모르는 도식입니다.');
  });
  ids(learn.questions, 'questions');

  const vector = (value, where) => list(value, where, 5, 5, (item, at) => number(item, at, -1, 1));
  shape(learn.demo, 'demo', ['provenance', 'problem', 'note', 'steps']);
  if (learn.demo.provenance !== 'illustrative') fail('demo', '가상 예시라는 표시가 없습니다.');
  text(learn.demo.problem, 'demo.problem');
  text(learn.demo.note, 'demo.note');
  list(learn.demo.steps, 'demo.steps', 3, 3, (step, where) => {
    shape(step, where, ['cot', 'coconut', 'hidden', 'choices', 'selected', 'embedding']);
    text(step.cot, where, 60);
    text(step.coconut, where, 60);
    vector(step.hidden, `${where}.hidden`);
    list(step.choices, `${where}.choices`, 2, 8, (choice, at) => {
      shape(choice, at, ['token', 'logit', 'probability', 'group']);
      text(choice.token, at, 20);
      number(choice.logit, at, -50, 50);
      number(choice.probability, at, 0, 1);
      if (typeof choice.group !== 'boolean') fail(at, '묶음 표시가 올바르지 않습니다.');
    });
    const { choices } = step;
    if (new Set(choices.map(choice => choice.token)).size !== choices.length) fail(where, '같은 토큰이 두 번 있습니다.');
    if (choices.filter(choice => choice.group).length !== 1) fail(where, '그 외 묶음이 하나여야 합니다.');
    const expected = softmax(choices.map(choice => choice.logit));
    choices.forEach((choice, index) => {
      if (Math.abs(choice.probability - expected[index]) > TOLERANCE) fail(where, `Softmax를 다시 계산한 값과 다릅니다: ${choice.token}`);
    });
    if (Math.abs(choices.reduce((sum, choice) => sum + choice.probability, 0) - 1) > TOLERANCE) fail(where, '확률의 합이 1이 아닙니다.');
    const best = choices[expected.indexOf(Math.max(...expected))];
    if (best.group || best.token !== step.selected) fail(where, '확률이 가장 큰 토큰을 고르지 않았습니다.');
    // 마지막 단계는 답을 내므로 다음 입력이 없다.
    if (where.endsWith('[2]')) { if (step.embedding !== null) fail(where, '마지막 단계에는 다음 입력이 없어야 합니다.'); }
    else vector(step.embedding, `${where}.embedding`);
  });

  shape(learn.candidates, 'candidates', ['provenance', 'note', 'observations']);
  if (learn.candidates.provenance !== 'observed') fail('candidates', '논문에서 확인한 값이 아닙니다.');
  text(learn.candidates.note, 'candidates.note');
  list(learn.candidates.observations, 'candidates.observations', 1, 2, (item, where) => {
    shape(item, where, ['label', 'token', 'value', 'result', 'refs']);
    text(item.label, where, 80);
    text(item.result, where, 120);
    refs(item.refs, where);
    if (!Object.hasOwn(paper.observations, item.token) || paper.observations[item.token] !== item.value) fail(where, '원문 본문에서 확인하지 않은 값입니다.');
  });

  shape(learn.curriculum, 'curriculum', ['provenance', 'note', 'examples']);
  if (learn.curriculum.provenance !== 'illustrative') fail('curriculum', '가상 예시라는 표시가 없습니다.');
  text(learn.curriculum.note, 'curriculum.note');
  list(learn.curriculum.examples, 'curriculum.examples', 1, 6, (item, where) => {
    shape(item, where, ['id', 'label', 'question', 'steps', 'answer']);
    text(item.label, where, 40);
    text(item.question, where, 200);
    text(item.answer, where, 60);
    texts(item.steps, where, 1, 6);
  });
  ids(learn.curriculum.examples, 'curriculum.examples');

  shape(learn.results, 'results', ['provenance', 'note', 'tasks']);
  if (learn.results.provenance !== 'observed') fail('results', '논문에서 확인한 값이 아닙니다.');
  text(learn.results.note, 'results.note');
  list(learn.results.tasks, 'results.tasks', 1, 6, (task, where) => {
    shape(task, where, ['id', 'label', 'kind', 'cot', 'coconut', 'withoutCurriculum', 'refs']);
    text(task.label, where, 40);
    text(task.kind, where, 60);
    refs(task.refs, where);
    number(task.withoutCurriculum, where, 0, 100);
    for (const name of ['cot', 'coconut']) {
      shape(task[name], `${where}.${name}`, ['accuracy', 'spread', 'tokens', 'seconds']);
      number(task[name].accuracy, `${where}.${name}`, 0, 100);
      number(task[name].spread, `${where}.${name}`, 0, 100);
      number(task[name].tokens, `${where}.${name}`, 0, 10000);
      number(task[name].seconds, `${where}.${name}`, 0, 10000);
    }
  });
  ids(learn.results.tasks, 'results.tasks');
}

const CHECKS = ['source', 'pages', 'references', 'softmax', 'graph', 'content'];

function validateRecipe(recipe, paper = COCONUT) {
  scan(recipe);
  header(recipe, 'recipe', paper.sourceHash);
  shape(recipe, 'recipe', [...HEAD, 'generator', 'contentVersion', 'modelCalls', 'externalRequests']);
  if (recipe.generator !== 'fixed-coconut' || !Number.isSafeInteger(recipe.contentVersion) || recipe.contentVersion < 1
    || recipe.modelCalls !== 0 || recipe.externalRequests !== 0) fail('recipe', '만든 방법이 올바르지 않습니다.');
}

function validateVerification(verification, paper = COCONUT) {
  scan(verification);
  header(verification, 'verification', paper.sourceHash);
  shape(verification, 'verification', [...HEAD, 'passed', 'tolerance', 'checks']);
  if (verification.passed !== true || verification.tolerance !== TOLERANCE
    || !Array.isArray(verification.checks) || verification.checks.join() !== CHECKS.join()) fail('verification', '검증 기록이 올바르지 않습니다.');
}

function validateBundle({ evidence, learn, recipe, verification } = {}, paper = COCONUT) {
  validateLearn(learn, validateEvidence(evidence, paper), paper);
  validateRecipe(recipe, paper);
  validateVerification(verification, paper);
  return { evidence, learn, recipe, verification };
}

module.exports = { VERSION, FORMATS, COCONUT, TOLERANCE, LIMITS, CHECKS, validateEvidence, validateLearn, validateBundle };
