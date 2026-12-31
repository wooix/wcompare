// 한눈에(예전 이름: 논문 배우기) — 원문 옆에 놓이는 고정 학습 패널. 논문해석(iframe)과는 별개다.
// 자료의 글은 모두 텍스트 노드로만 넣는다(innerHTML을 쓰지 않는다). 모델 호출과 외부 요청은 없다.
import './learningPanel.css';
import { displayShares, stagePlan, graphLevels, pointDifference } from '../shared/learningMath.js';

const VIEWS = [['home', '한눈에 보기'], ['skim', '1 훑어보기'], ['read', '2 골라 읽기']];
const OPERATIONS = ['어휘 점수', 'Softmax', '토큰 선택', '임베딩 조회'];
const INK = '#25231e', PAPER = '#f8f4e9', CARD = '#fffdf6', LINE = '#d5cdb9';
const TEAL = '#0f655d', TEAL_SOFT = '#dfeae3', ORANGE = '#b04a1a', ORANGE_SOFT = '#f6e2d0';
const errorText = error => String(error?.message || error).replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '');
const signed = value => `${value < 0 ? '−' : '+'}${Math.abs(value).toFixed(2)}`;

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'onclick') node.addEventListener('click', value);
    else if (name === 'key') node.dataset.key = value;
    else node.setAttribute(name, value === true ? '' : String(value));
  }
  node.append(...children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false));
  return node;
}

// ===== 그림 =====
const SVG = 'http://www.w3.org/2000/svg';
let hatchId = 0;
function s(tag, props = {}, ...children) {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(props)) if (value !== undefined) node.setAttribute(name, String(value));
  node.append(...children.flat(Infinity));
  return node;
}
function picture(width, height, label, className) {
  const svg = s('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': label, class: className });
  const hatches = {};
  const defs = s('defs');
  for (const [name, color] of [['orange', ORANGE], ['teal', TEAL]]) {
    const id = `wc-learn-hatch-${++hatchId}`;
    hatches[name] = `url(#${id})`;
    defs.append(s('pattern', { id, width: 5, height: 5, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' },
      s('line', { x1: 0, y1: 0, x2: 0, y2: 5, stroke: color, 'stroke-width': 1.6 })));
  }
  svg.append(defs);
  return { svg, hatches };
}
const box = (x, y, width, height, props = {}) => s('rect', { x, y, width, height, rx: 5, fill: CARD, stroke: INK, 'stroke-width': 1.5, ...props });
const label = (x, y, text, props = {}) => s('text', { x, y, 'text-anchor': 'middle', 'dominant-baseline': 'central', fill: INK, ...props }, text);
function arrow(x1, y1, x2, y2, color = INK, width = 1.5) {
  const head = width > 2 ? 11 : 6;
  const across = x1 === x2;
  const line = across ? { x1, y1, x2, y2: y2 - head } : { x1, y1, x2: x2 - head, y2 };
  const points = across ? `${x2 - head * 0.7},${y2 - head} ${x2 + head * 0.7},${y2 - head} ${x2},${y2}`
    : `${x2 - head},${y2 - head * 0.7} ${x2 - head},${y2 + head * 0.7} ${x2},${y2}`;
  return [s('line', { ...line, stroke: color, 'stroke-width': width }), s('polygon', { points, fill: color })];
}
// 양수는 진하기가 다른 실채움과 실선, 음수는 빗금과 점선이다 — 색을 구별하기 어려워도 부호가 보인다.
function cell(x, y, width, height, value, color, hatch) {
  return value >= 0
    ? s('rect', { x, y, width, height, fill: color, 'fill-opacity': 0.25 + 0.75 * value, stroke: color, 'stroke-width': 1 })
    : [s('rect', { x, y, width, height, fill: PAPER }),
      s('rect', { x, y, width, height, fill: hatch, stroke: color, 'stroke-width': 1.5, 'stroke-dasharray': '3 2' })];
}
const cells = (x, y, values, color, hatch) => values.map((value, index) => cell(x + index * 19, y, 16, 20, value, color, hatch));

const HERO_LABEL = '두 경로 비교. 두 경로 모두 같은 입력을 같은 언어 모델에 넣어 같은 은닉 상태를 얻습니다. '
  + 'CoT는 어휘 점수, Softmax, 토큰 선택, 임베딩 조회를 거쳐 고른 토큰의 임베딩을 다음 입력으로 씁니다. '
  + 'Coconut은 이 네 연산을 생략하고 은닉 상태를 그대로 다음 입력으로 씁니다.';

function wideHero(hidden, embedding) {
  const { svg, hatches } = picture(1040, 264, HERO_LABEL, 'learning-hero-wide');
  svg.setAttribute('font-size', '15');
  for (const [center, title, coconut] of [[66, 'CoT · 단어를 골라 이어 생각하기', false], [198, 'Coconut · 숫자 묶음을 그대로 넘기기', true]]) {
    const top = center - 28;
    svg.append(label(1, center - 47, title, { 'text-anchor': 'start', fill: coconut ? ORANGE : TEAL, 'font-weight': 700 }),
      box(1, top, 100, 56), label(51, center, '지금 입력'), ...arrow(101, center, 121, center),
      box(121, top, 100, 56, { fill: INK }), label(171, center, '언어 모델', { fill: PAPER, 'font-weight': 600 }), ...arrow(221, center, 241, center),
      box(241, top, 112, 56, { fill: ORANGE_SOFT, stroke: ORANGE }), ...cells(251, center - 21, hidden, ORANGE, hatches.orange).flat(),
      label(297, center + 14, '은닉 상태 hₜ', { 'font-size': 13 }));
    OPERATIONS.forEach((name, index) => {
      const x = 375 + index * 105;
      if (coconut) svg.append(box(x, top, 93, 56, { fill: 'none', stroke: LINE, 'stroke-dasharray': '4 4', opacity: 0.45 }));
      else svg.append(box(x, top, 93, 56, { fill: TEAL_SOFT, stroke: TEAL }), label(x + 46.5, center, name));
      if (!coconut) svg.append(...arrow(index ? x - 12 : 353, center, x, center, TEAL));
    });
    if (coconut) {
      svg.append(...arrow(353, center, 807, center, ORANGE, 4),
        box(470, center - 36, 218, 26, { fill: PAPER, stroke: ORANGE, 'stroke-width': 1, rx: 13 }),
        label(579, center - 23, '4개 연산 생략 · 바로 전달', { fill: ORANGE, 'font-weight': 700 }));
    } else svg.append(...arrow(783, center, 807, center, TEAL));
    const color = coconut ? ORANGE : TEAL;
    svg.append(box(807, top, 232, 56, { fill: coconut ? ORANGE_SOFT : TEAL_SOFT, stroke: color, 'stroke-dasharray': '6 4' }),
      ...cells(819, center - 10, coconut ? hidden : embedding, color, coconut ? hatches.orange : hatches.teal).flat(),
      label(975, center - 10, '다음 입력', { 'font-weight': 700 }),
      label(975, center + 11, coconut ? 'hₜ 그대로' : '고른 토큰 임베딩', { 'font-size': 13 }));
  }
  return svg;
}

function tallHero(hidden, embedding) {
  const { svg, hatches } = picture(320, 448, HERO_LABEL, 'learning-hero-tall');
  svg.setAttribute('font-size', '13.5');
  for (const [x, coconut] of [[8, false], [168, true]]) {
    const middle = x + 72;
    const color = coconut ? ORANGE : TEAL;
    svg.append(label(middle, 13, coconut ? 'Coconut' : 'CoT', { fill: color, 'font-weight': 700, 'font-size': 15 }),
      box(x, 30, 144, 34), label(middle, 47, '지금 입력'), ...arrow(middle, 64, middle, 80),
      box(x, 80, 144, 34, { fill: INK }), label(middle, 97, '언어 모델', { fill: PAPER, 'font-weight': 600 }), ...arrow(middle, 114, middle, 130),
      box(x, 130, 144, 52, { fill: ORANGE_SOFT, stroke: ORANGE }), ...cells(middle - 46, 136, hidden, ORANGE, hatches.orange).flat(),
      label(middle, 170, '은닉 상태 hₜ'));
    OPERATIONS.forEach((name, index) => {
      const y = 198 + index * 38;
      if (coconut) svg.append(box(x, y, 144, 28, { fill: 'none', stroke: LINE, 'stroke-dasharray': '4 4', opacity: 0.45 }));
      else svg.append(...arrow(middle, index ? y - 10 : 182, middle, y, TEAL), box(x, y, 144, 28, { fill: TEAL_SOFT, stroke: TEAL }), label(middle, y + 14, name));
    });
    if (coconut) {
      svg.append(...arrow(middle, 182, middle, 362, ORANGE, 4),
        box(middle - 58, 246, 116, 44, { fill: PAPER, stroke: ORANGE, 'stroke-width': 1, rx: 12 }),
        label(middle, 260, '4개 연산 생략', { fill: ORANGE, 'font-weight': 700 }), label(middle, 277, '바로 전달', { fill: ORANGE }));
    } else svg.append(...arrow(middle, 340, middle, 362, TEAL));
    svg.append(box(x, 362, 144, 78, { fill: coconut ? ORANGE_SOFT : TEAL_SOFT, stroke: color, 'stroke-dasharray': '6 4' }),
      label(middle, 377, '다음 입력', { 'font-weight': 700 }),
      ...cells(middle - 46, 388, coconut ? hidden : embedding, color, coconut ? hatches.orange : hatches.teal).flat(),
      label(middle, 424, coconut ? 'hₜ 그대로' : '고른 토큰 임베딩'));
  }
  return svg;
}

// 0 기준선 위아래로 자라는 막대 다섯 개와, 바로 아래 줄을 맞춘 숫자.
function vectorFigure(values, latent, name) {
  const color = latent ? ORANGE : TEAL;
  const { svg, hatches } = picture(164, 76, `${name}: ${values.map(signed).join(', ')}`, 'learning-vector');
  values.forEach((value, index) => {
    const x = 4 + index * 32;
    const height = Math.max(2, Math.abs(value) * 24);
    svg.append(...[cell(x, value >= 0 ? 28 - height : 28, 28, height, value, color, latent ? hatches.orange : hatches.teal)].flat(),
      label(x + 14, 66, signed(value), { 'font-size': 10.5 }));
  });
  svg.append(s('line', { x1: 0, y1: 28, x2: 164, y2: 28, stroke: INK, 'stroke-width': 1 }));
  return svg;
}

export function createLearningPanel(host, bridge) {
  const api = window.wcompare.learning;
  const root = h('section', { class: 'learning-panel', 'aria-label': '한눈에' });
  const nav = h('nav', { class: 'learning-nav', 'aria-label': '학습 단계' });
  const status = h('p', { class: 'learning-status', role: 'status' });
  const back = h('button', { type: 'button', class: 'learning-return', hidden: true, onclick: () => goBack() });
  const body = h('div', { class: 'learning-scroll', tabindex: '0', role: 'region', 'aria-label': '학습 내용' });
  root.append(nav, back, status, body);
  host.append(root);

  let active = false;
  let current = null; // { key, path }
  let data = null; // { evidence, learn, source }
  let evidence = new Map();
  let state = null;
  let pending = null; // 근거를 보는 중 — 돌아갈 자리
  let departing = null; // 근거로 옮겨 가는 중 — 도착하면 pending이 된다
  let run = 0;
  let evidenceRun = 0;
  let sourceTried = false;
  let timer = 0;

  const setStatus = text => { status.textContent = text; status.hidden = !text; };

  // ===== 보던 자리 =====
  function save() {
    clearTimeout(timer);
    timer = 0;
    const ticket = run;
    if (data) api.saveState(current.path, state).catch(error => { if (ticket === run) setStatus('보던 자리를 저장하지 못했습니다: ' + errorText(error)); });
  }
  function touch() { clearTimeout(timer); timer = setTimeout(save, 400); }
  function flush() { if (timer) save(); }
  window.addEventListener('pagehide', () => { if (timer && data) { clearTimeout(timer); api.flushState(current.path, state); } });
  body.addEventListener('scroll', () => {
    if (!active || !data || !body.clientHeight) return;
    state.scroll[state.view] = Math.round(body.scrollTop);
    touch();
  }, { passive: true });

  const focusKey = key => { if (key) [...root.querySelectorAll('[data-key]')].find(node => node.dataset.key === key)?.focus({ preventScroll: true }); };
  function update(patch, focus = document.activeElement?.dataset?.key) {
    const top = body.scrollTop;
    Object.assign(state, patch);
    render();
    body.scrollTop = top;
    focusKey(focus);
    touch();
  }
  function go(view, patch = {}) {
    state.scroll[state.view] = Math.round(body.scrollTop);
    Object.assign(state, patch, { view });
    render();
    body.scrollTop = state.scroll[view] || 0;
    focusKey(`nav:${view}`);
    touch();
  }
  function openQuestion(id) {
    Object.assign(state, { view: 'read', question: id });
    render();
    const article = body.querySelector('.learning-answer');
    body.scrollTop += article.getBoundingClientRect().top - body.getBoundingClientRect().top - 12;
    focusKey('question');
    touch();
  }

  // ===== 근거 보기와 돌아오기 =====
  async function openEvidence(id, key) {
    const item = evidence.get(id);
    const ticket = run;
    const request = ++evidenceRun;
    const alive = () => ticket === run && request === evidenceRun && active;
    // 돌아갈 자리(학습 상태·포커스·PDF 위치)는 처음 떠난 곳 하나다. 근거를 이어서 눌러도 바꾸지 않는다.
    const origin = pending || departing || (departing = {
      key, position: null, snapshot: { ...structuredClone(state), scroll: { ...state.scroll, [state.view]: Math.round(body.scrollTop) } },
    });
    await bridge.settled();
    if (!alive()) return;
    if (!bridge.hasSource()) {
      sourceTried = false;
      await ensureSource();
      await bridge.settled();
      if (!alive()) return;
      if (!bridge.hasSource()) {
        departing = null;
        if (status.hidden) setStatus('다른 작업이 끝난 뒤 다시 눌러 주세요. 원문을 아직 열 수 없습니다.');
        return;
      }
    }
    if (bridge.sourceHash() !== data.evidence.sourceHash) {
      departing = null;
      setStatus('열린 원문의 내용이 학습 자료의 논문과 달라 근거를 표시하지 않습니다.');
      return;
    }
    origin.position ||= bridge.capture();
    const shown = origin.position && await bridge.show(item.page, item.locate);
    if (!alive()) return;
    departing = null;
    if (!shown) {
      if (!pending && origin.position) bridge.restore(origin.position); // 원문으로 바꾸기만 하고 멈췄으면 보던 문서로 되돌린다
      setStatus('원문에서 이 근거를 열지 못했습니다. 원문 PDF가 열려 있는지 확인해 주세요.');
      return;
    }
    pending = origin;
    back.textContent = `← 읽던 자리로 돌아가기 (Esc) · 지금 ${item.page}쪽 ${item.label}`;
    back.hidden = false;
    setStatus(item.locate && !shown.located ? `${item.label}의 정확한 위치를 찾지 못해 ${item.page}쪽 처음을 열었습니다.` : '');
  }
  function clearReturn() {
    evidenceRun += 1;
    pending = departing = null;
    back.hidden = true;
  }
  function goBack() {
    if (!pending) return false;
    const { position, snapshot, key } = pending;
    clearReturn();
    setStatus(bridge.restore(position) ? '' : '원문이 바뀌어 PDF 위치는 되돌리지 못했습니다.');
    state = snapshot;
    render();
    body.scrollTop = state.scroll[state.view] || 0;
    focusKey(key);
    touch();
    return true;
  }
  function sources(refs, scope) {
    return h('div', { class: 'learning-refs' }, refs.map(id => {
      const item = evidence.get(id);
      const key = `ev:${scope}:${id}`;
      return h('button', { type: 'button', class: 'learning-ref', key, title: item.note, onclick: () => openEvidence(id, key) }, `${item.page}쪽 ${item.label}`);
    }));
  }

  // ===== 화면 조각 =====
  const badge = (text, kind) => h('span', { class: `learning-badge ${kind}` }, text);
  const illustrative = () => badge('설명용 가상 예시', 'virtual');
  function choices(name, items, selected, field) {
    return h('div', { class: 'learning-choices', role: 'group', 'aria-label': name }, items.map(([value, text]) =>
      h('button', { type: 'button', key: `${field}:${value}`, 'aria-pressed': String(value === selected), onclick: () => update({ [field]: value }) }, text)));
  }

  function home() {
    const { paper, hero, demo } = data.learn;
    const first = demo.steps[0];
    return h('div', { class: 'learning-home' },
      h('div', { class: 'learning-lead' },
        h('p', { class: 'learning-meta' }, h('strong', {}, paper.short), ` · ${paper.authors} · ${paper.edition} · ${paper.released}`, h('br'), h('span', { lang: 'en' }, paper.title)),
        h('h2', {}, hero.question),
        hero.answer.map(text => h('p', {}, text)),
        sources(hero.refs, 'hero'),
        h('button', { type: 'button', class: 'learning-primary', key: 'start', onclick: () => go('skim') }, '훑어보기 시작')),
      h('figure', { class: 'learning-hero' }, illustrative(), wideHero(first.hidden, first.embedding), tallHero(first.hidden, first.embedding),
        h('figcaption', {}, hero.caption)));
  }

  function claimMap() {
    const { nodes, edges } = data.learn.claims;
    const byId = new Map(nodes.map(node => [node.id, node]));
    const levels = graphLevels(nodes.map(node => node.id), edges);
    const center = (level, id) => (levels[level].indexOf(id) + 0.5) * 100 / levels[level].length;
    const rows = levels.flatMap((level, index) => {
      const row = h('div', { class: 'learning-claims' }, level.map(id => h('button', {
        type: 'button', key: `claim:${id}`, 'aria-pressed': String(state.claim === id), onclick: () => update({ claim: id }),
      }, byId.get(id).title)));
      if (!index) return [row];
      const lines = edges.filter(([from, to]) => level.includes(to) && levels[index - 1].includes(from)).map(([from, to]) =>
        s('line', { x1: center(index - 1, from), y1: 0, x2: center(index, to), y2: 20, stroke: INK, 'stroke-width': 1.5, 'vector-effect': 'non-scaling-stroke' }));
      return [s('svg', { viewBox: '0 0 100 20', preserveAspectRatio: 'none', class: 'learning-links', 'aria-hidden': 'true' }, lines), row];
    });
    const node = byId.get(state.claim);
    const near = (from, to) => edges.filter(edge => edge[from] === node.id).map(edge => byId.get(edge[to]).title).join(', ');
    const before = near(1, 0);
    const after = near(0, 1);
    return h('div', {}, rows, h('div', { class: 'learning-card' },
      h('h4', {}, node.title), h('p', {}, node.detail),
      h('p', { class: 'learning-small' }, [before && `앞선 주장: ${before}`, after && `이어지는 주장: ${after}`].filter(Boolean).join(' · ')),
      sources(node.refs, 'claim')));
  }

  function skim() {
    const { route, sections, summary } = data.learn.skim;
    const stops = route.map((item, index) => h('li', {},
      h('div', {}, h('strong', {}, item.label), h('p', {}, item.hint)), sources([item.ref], `route${index}`)));
    // 절 제목은 마지막 자리인 결론 바로 앞에서 살핀다.
    stops.splice(-1, 0, h('li', { class: 'learning-outline' },
      h('div', {}, h('strong', {}, '목차·절 제목'), h('p', {}, '제목만 차례로 읽으며 글의 순서를 파악하세요.')),
      h('div', { class: 'learning-sections' }, sections.map((item, index) => {
        const key = `ev:section${index}:${item.ref}`;
        return h('button', { type: 'button', key, onclick: () => openEvidence(item.ref, key) },
          h('span', {}, item.label), h('span', {}, `${evidence.get(item.ref).page}쪽`));
      }))));
    return h('div', {},
      h('h2', {}, '먼저 전체를 훑어보세요'),
      h('p', {}, '아래 순서대로 읽으면 논문의 뼈대가 잡힙니다. 쪽을 누르면 왼쪽 원문이 그곳으로 이동합니다.'),
      h('ol', { class: 'learning-route' }, stops),
      h('h3', {}, '쉬운 요약'),
      h('ol', { class: 'learning-summary' }, summary.map(text => h('li', {}, text))),
      h('h3', {}, '핵심 주장의 흐름'),
      h('p', {}, '주장을 누르면 내용과 근거가 나옵니다.'),
      claimMap(),
      h('button', { type: 'button', class: 'learning-primary', key: 'to-read', onclick: () => go('read') }, '질문을 골라 읽기'));
  }

  function shareTable(step) {
    const shares = displayShares(step.choices.map(choice => choice.probability));
    const total = shares.reduce((sum, share) => sum + Number(share), 0).toFixed(2); // 화면에 보이는 값의 합
    return h('table', { class: 'learning-shares' },
      h('caption', {}, '어휘 점수를 확률로 바꾸는 Softmax: 각 점수 z로 eᶻ를 구하고, 그 합으로 나눕니다.'),
      h('thead', {}, h('tr', {}, ['토큰', '점수 z', 'eᶻ', '확률'].map(text => h('th', { scope: 'col' }, text)))),
      h('tbody', {}, step.choices.map((choice, index) => h('tr', { class: choice.token === step.selected ? 'chosen' : choice.group ? 'rest' : '' },
        h('th', { scope: 'row' }, choice.token, choice.token === step.selected && ' ✓'),
        h('td', {}, signed(choice.logit)), h('td', {}, Math.exp(choice.logit).toFixed(2)),
        h('td', {}, h('span', { class: 'learning-bar' }, h('i', { style: `width:${choice.probability * 100}%` })), shares[index])))),
      h('tfoot', {}, h('tr', {}, h('th', { scope: 'row', colspan: '3' }, '합'), h('td', {}, total))));
  }

  function demoWidget() {
    const { demo } = data.learn;
    const step = demo.steps[state.calc];
    const coconut = state.route === 'coconut';
    const last = state.calc === demo.steps.length - 1;
    const skips = coconut && !last;
    const move = (delta, key, text) => h('button', { type: 'button', key, 'aria-disabled': String(!demo.steps[state.calc + delta]),
      onclick: () => { if (demo.steps[state.calc + delta]) update({ calc: state.calc + delta }); } }, text);
    const operations = last ? OPERATIONS.slice(0, 3) : OPERATIONS;
    let next;
    if (last) next = h('p', { class: 'learning-output' }, '최종 답 ', h('strong', {}, step.selected));
    else if (coconut) next = [vectorFigure(step.hidden, true, '다음 입력'), h('p', {}, '왼쪽과 숫자와 무늬가 같습니다. 그대로 복사했습니다.')];
    else next = [vectorFigure(step.embedding, false, '다음 입력'), h('p', {}, `‘${step.selected}’의 임베딩으로 바뀌었습니다.`)];
    return h('section', { class: 'learning-widget' },
      h('header', {}, h('h4', {}, '계산 한 단계씩 따라가기'), illustrative()),
      h('p', { class: 'learning-problem' }, demo.problem),
      choices('경로', [['cot', 'CoT'], ['coconut', 'Coconut']], state.route, 'route'),
      choices('계산 단계', demo.steps.map((item, index) => [index, `${index + 1}. ${coconut ? item.coconut : item.cot}`]), state.calc, 'calc'),
      h('div', { class: `learning-flow ${skips ? 'direct' : ''}` },
        h('div', { class: 'learning-card' }, h('h5', {}, '은닉 상태'), vectorFigure(step.hidden, true, '은닉 상태'), h('p', {}, '언어 모델의 마지막 층에서 나왔습니다.')),
        h('ol', { class: 'learning-ops', 'aria-label': skips ? '생략한 연산' : '거치는 연산' }, operations.map(name => h('li', {}, name)),
          skips && h('li', { class: 'learning-direct' }, '4개 연산 생략 · 바로 전달 →')),
        h('div', { class: 'learning-card' }, h('h5', {}, last ? '출력' : '다음 입력'), next)),
      skips
        ? h('p', {}, '이 단계에서는 확률을 구하지 않고 단어도 고르지 않습니다. 앞 단계의 은닉 상태가 있어야 다음 은닉 상태를 구할 수 있습니다.')
        : [coconut && h('p', {}, '<eot>에서 잠재 구간이 끝나고 다시 단어를 고릅니다. 이때는 CoT와 같은 계산을 합니다.'), shareTable(step)],
      h('div', { class: 'learning-steps' }, move(-1, 'calc:prev', '← 이전 계산'), move(1, 'calc:next', '다음 계산 →')),
      h('p', { class: 'learning-small' }, demo.note));
  }

  function curriculumWidget() {
    const { examples, note } = data.learn.curriculum;
    const example = examples.find(item => item.id === state.example);
    const plan = stagePlan(example.steps, state.stage, state.latents);
    const chip = (text, kind) => h('li', { class: kind }, text);
    return h('section', { class: 'learning-widget' },
      h('header', {}, h('h4', {}, '훈련 단계를 바꿔 보기'), illustrative()),
      choices('과제', examples.map(item => [item.id, item.label]), example.id, 'example'),
      choices('훈련 단계', Array.from({ length: example.steps.length + 1 }, (_, index) => [index, `${index}단계`]), plan.stage, 'stage'),
      choices('풀이 하나를 대신하는 잠재 단계 수', [[1, 'c = 1'], [2, 'c = 2']], state.latents, 'latents'),
      h('ol', { class: 'learning-sequence', 'aria-label': '이 단계의 훈련 입력' },
        chip(example.question, 'question'),
        plan.latents > 0 && [chip('<bot>', 'mark'), Array.from({ length: plan.latents }, (_, index) => chip(`잠재 ${index + 1}`, 'latent')), chip('<eot>', 'mark')],
        plan.remaining.map(text => chip(text, 'written')), chip(`답: ${example.answer}`, 'answer')),
      h('p', {}, plan.stage
        ? `앞의 글 풀이 ${plan.stage}개를 잠재 단계 ${plan.stage} × ${state.latents} = ${plan.latents}개로 바꿨습니다. 글 풀이는 ${plan.remaining.length}개 남았습니다.`
        : '아직 모든 풀이를 글로 보여 줍니다.'),
      plan.replaced.length > 0 && h('p', { class: 'learning-small' }, '글에서 빠진 풀이: ', h('s', {}, plan.replaced.join(' / '))),
      h('p', { class: 'learning-small' }, note));
  }

  const meter = (name, value, text, kind) => h('div', { class: `learning-meter ${kind}` },
    h('span', {}, name), h('span', { class: 'learning-track' }, h('i', { style: `width:${value}%` })), h('strong', {}, text));

  function candidatesWidget() {
    const { observations, note } = data.learn.candidates;
    return h('section', { class: 'learning-widget' },
      h('header', {}, h('h4', {}, 'Alex 사례에서 본문에 적힌 두 값'), badge('원문 관측값', 'observed')),
      observations.map((item, index) => h('div', { class: 'learning-card' },
        h('h5', {}, item.label), meter(item.token, item.value * 100, item.value.toFixed(2), 'latent'),
        h('p', {}, item.result), sources(item.refs, `candidate${index}`))),
      h('p', { class: 'learning-small' }, note));
  }

  function resultsWidget() {
    const { tasks, note } = data.learn.results;
    const task = tasks.find(item => item.id === state.task);
    const { cot, coconut } = task;
    const percent = item => `${item.accuracy.toFixed(1)} ± ${item.spread.toFixed(1)}%`;
    return h('section', { class: 'learning-widget' },
      h('header', {}, h('h4', {}, '과제별 결과'), badge('원문 관측값', 'observed')),
      choices('과제', tasks.map(item => [item.id, item.label]), task.id, 'task'),
      h('p', { class: 'learning-small' }, task.kind),
      h('h5', {}, '정확도'),
      meter('CoT', cot.accuracy, percent(cot), 'words'),
      meter('Coconut', coconut.accuracy, percent(coconut), 'latent'),
      meter('단계적 훈련 없이', task.withoutCurriculum, `${task.withoutCurriculum.toFixed(1)}%`, 'without'),
      h('p', { class: 'learning-difference' }, 'Coconut − CoT ', h('strong', {}, pointDifference(cot.accuracy, coconut.accuracy)), ' ', badge('앱 계산값', 'derived')),
      h('table', { class: 'learning-shares' },
        h('thead', {}, h('tr', {}, ['', 'CoT', 'Coconut'].map(text => h('th', { scope: 'col' }, text)))),
        h('tbody', {},
          h('tr', {}, h('th', { scope: 'row' }, '생성 토큰'), h('td', {}, cot.tokens.toFixed(1)), h('td', {}, coconut.tokens.toFixed(1))),
          h('tr', {}, h('th', { scope: 'row' }, '문제당 시간'), h('td', {}, `${cot.seconds.toFixed(2)}초`), h('td', {}, `${coconut.seconds.toFixed(2)}초`)))),
      sources(task.refs, 'task'),
      h('p', { class: 'learning-small' }, note));
  }

  const WIDGETS = { none: () => null, demo: demoWidget, curriculum: curriculumWidget, candidates: candidatesWidget, results: resultsWidget };

  function read() {
    const { questions } = data.learn;
    const question = questions.find(item => item.id === state.question);
    return h('div', {},
      h('h2', {}, '궁금한 것부터 골라 읽으세요'),
      h('div', { class: 'learning-questions', role: 'group', 'aria-label': '질문' }, questions.map(item => h('button', {
        type: 'button', key: `question:${item.id}`, 'aria-pressed': String(item === question), onclick: () => openQuestion(item.id),
      }, item.title))),
      h('article', { class: 'learning-answer' },
        h('h3', { tabindex: '-1', key: 'question' }, question.title),
        h('div', { class: 'learning-look' }, h('h4', {}, '원문에서 볼 곳'), h('p', {}, question.look), sources(question.refs, 'question')),
        h('h4', {}, '쉬운 답'), question.answer.map(text => h('p', {}, text)),
        WIDGETS[question.widget](),
        h('div', { class: 'learning-limit' }, h('h4', {}, '한계'), h('p', {}, question.limit))));
  }

  function render() {
    nav.replaceChildren(...(data ? VIEWS.map(([id, text]) => h('button', {
      type: 'button', key: `nav:${id}`, 'aria-current': state.view === id ? 'step' : null, onclick: () => go(id),
    }, text)) : []));
    if (data) body.replaceChildren({ home, skim, read }[state.view]());
  }
  function message(title, text) { body.replaceChildren(h('div', { class: 'learning-empty' }, h('h2', {}, title), h('p', {}, text))); }

  // 저장된 선택 가운데 지금 자료에 있는 것만 되살린다.
  function restoreState(saved) {
    const { learn } = data;
    const known = (items, id) => (items.some(item => item.id === id) ? id : items[0].id);
    return {
      view: saved.view || 'home', route: saved.route || 'cot', calc: saved.calc || 0, stage: saved.stage || 0, latents: saved.latents || 1,
      question: known(learn.questions, saved.question), claim: known(learn.claims.nodes, saved.claim),
      example: known(learn.curriculum.examples, saved.example), task: known(learn.results.tasks, saved.task),
      scroll: { ...saved.scroll },
    };
  }

  // 번역본만 열려 있어도 근거는 원문에서 본다 — 같은 논문의 원문을 빈 자리에 연다.
  async function ensureSource() {
    if (!active || !data || sourceTried || bridge.hasSource() || !bridge.canOpen()) return;
    sourceTried = true;
    const ticket = run;
    setStatus('원문을 여는 중입니다.');
    try {
      await bridge.openSource(data.source, () => ticket === run && active);
      if (ticket === run) setStatus('');
    } catch (error) { if (ticket === run) setStatus('원문을 열지 못했습니다: ' + errorText(error)); }
  }

  async function load(doc) {
    flush(); // 앞 논문의 자리를 먼저 남긴다
    const ticket = ++run;
    clearReturn();
    current = doc;
    data = null;
    sourceTried = false;
    setStatus('');
    render();
    if (!doc) { message('한눈에', 'PDF를 열면 이곳에서 학습 자료를 볼 수 있습니다.'); return; }
    message('한눈에', '학습 자료를 불러오는 중입니다.');
    try {
      const result = await api.load(doc.path);
      if (ticket !== run) return;
      if (result.status !== 'ready') {
        message('이 논문의 학습 자료는 아직 없습니다', '지금은 Coconut 논문(arXiv 2412.06769v4)만 배울 수 있습니다. 원문은 왼쪽에서 그대로 읽을 수 있습니다.');
        return;
      }
      data = result;
      evidence = new Map(result.evidence.items.map(item => [item.id, item]));
      state = restoreState(result.state);
      render();
      body.scrollTop = state.scroll[state.view] || 0;
      setStatus(result.notice);
      await ensureSource();
    } catch (error) {
      if (ticket !== run) return;
      data = null;
      render();
      message('학습 자료를 열지 못했습니다', errorText(error));
    }
  }

  return {
    el: root,
    // 학습 보기가 켜져 있는 동안 배치가 바뀔 때마다 부른다. 같은 논문이면 다시 읽지 않는다.
    show(doc) {
      const reopened = !active;
      active = true;
      if ((doc?.key || null) !== (current?.key || null) || !body.hasChildNodes() || (reopened && !data)) { load(doc); return; }
      if (doc) current = doc; // 같은 논문의 번역본을 닫고 원문만 남았을 수 있다
      if (reopened && data) body.scrollTop = state.scroll[state.view] || 0;
      ensureSource();
    },
    hide() {
      if (!active) return;
      active = false;
      flush();
      clearReturn();
    },
    goBack,
    isReturning: () => active && !!pending,
  };
}
