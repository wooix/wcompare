// 논문 메모의 '채팅' 탭. 대화 기록·세션·쪽 메모 쓰기는 모두 main이 맡고, 여기서는 프로젝트 키(불투명한 문자열)와
// 사용자가 쓴 글만 보낸다. 상태는 키별로 따로 들고 있어서 프로젝트를 바꿔도 쓰던 글과 늦게 온 응답이 섞이지 않는다.
const MAX_TEXT = 20000;
const WAITING = '응답을 기다리는 중…';

const pageList = pages => [...new Set((Array.isArray(pages) ? pages : [])
  .filter(n => Number.isInteger(n) && n >= 1 && n <= 999999))].sort((a, b) => a - b);
const cleanMessages = list => (Array.isArray(list) ? list : [])
  .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string')
  .map(m => ({ role: m.role, text: m.text, engine: m.engine, model: m.model, pages: pageList(m.pages) }));
const agentLabel = (engine, model) => [engine, model].filter(v => typeof v === 'string' && v.trim()).join(' · ');

export function createProjectChat(host, { api, errorMessage, getContext, getPageTexts, beforeSend, onBusy, onWritten, openPage }) {
  const el = document.createElement('div');
  el.id = 'note-chat';
  el.className = 'paper-chat';
  el.setAttribute('role', 'tabpanel');
  el.setAttribute('aria-labelledby', 'note-tab-chat');
  el.hidden = true;
  el.innerHTML = `
    <div class="paper-chat-head">
      <span class="paper-chat-agent"></span>
      <button type="button" class="paper-chat-review" aria-expanded="false" aria-controls="paper-chat-scope">페이지별 리뷰</button>
      <button type="button" class="paper-chat-new" title="이 프로젝트의 대화를 지우고 새로 시작">새 세션</button>
    </div>
    <form id="paper-chat-scope" class="paper-chat-scope" hidden>
      <fieldset>
        <legend>리뷰할 범위</legend>
        <label><input type="radio" name="paper-chat-scope" value="current"> <span data-scope="current">현재 쪽</span></label>
        <label><input type="radio" name="paper-chat-scope" value="range"> 범위
          <input type="number" class="paper-chat-from" min="1" step="1" inputmode="numeric" aria-label="시작 쪽"> –
          <input type="number" class="paper-chat-to" min="1" step="1" inputmode="numeric" aria-label="끝 쪽"> 쪽</label>
        <label><input type="radio" name="paper-chat-scope" value="all"> <span data-scope="all">전체</span></label>
      </fieldset>
      <p class="paper-chat-scope-note"></p>
      <div class="paper-chat-scope-actions">
        <button type="button" class="paper-chat-scope-close">닫기</button>
        <button type="submit" class="paper-chat-scope-run">리뷰 시작</button>
      </div>
    </form>
    <div class="paper-chat-log" role="log" aria-label="대화" tabindex="0"></div>
    <div class="paper-chat-progress" hidden>
      <span role="status"></span>
      <button type="button" class="paper-chat-cancel">취소</button>
    </div>
    <div class="paper-chat-compose">
      <div class="paper-chat-input" role="textbox" aria-multiline="true" aria-label="프로젝트에 대해 묻기"
        data-placeholder="질문이나 요청을 적으세요 · Enter 전송 · Shift+Enter 줄바꿈"></div>
      <button type="button" class="paper-chat-send">보내기</button>
    </div>`;
  host.appendChild(el);
  const q = selector => el.querySelector(selector);
  const agent = q('.paper-chat-agent');
  const reviewButton = q('.paper-chat-review');
  const newButton = q('.paper-chat-new');
  const scope = q('.paper-chat-scope');
  const scopeNote = q('.paper-chat-scope-note');
  const scopeRun = q('.paper-chat-scope-run');
  const from = q('.paper-chat-from');
  const to = q('.paper-chat-to');
  const log = q('.paper-chat-log');
  const progress = q('.paper-chat-progress');
  const progressText = progress.querySelector('span');
  const cancelButton = q('.paper-chat-cancel');
  const input = q('.paper-chat-input');
  const sendButton = q('.paper-chat-send');

  const states = new Map();
  let current = null;
  let active = false;
  let composing = false;
  let pollTimer;

  function stateOf(key) {
    if (!states.has(key)) {
      states.set(key, {
        messages: [], engine: '', model: '', sessionId: null, draft: '', progress: '', error: '',
        busy: false, pending: false, resetting: false, cancelling: false, loaded: false, epoch: 0, ticket: null,
      });
    }
    return states.get(key);
  }
  const working = st => st.pending || st.busy || st.resetting;

  const readInput = () => input.innerText.replace(/ /g, ' ').replace(/\n$/, '');
  // 보낼 글이 없으면 '보내기'는 꺼 둔다. 입력 칸이 바뀌는 모든 길(타이핑·비우기·되돌리기)에서 다시 맞춘다.
  function syncSend() {
    const st = current ? stateOf(current) : null;
    sendButton.disabled = !st || !api || working(st) || !readInput().trim();
  }
  const setInput = text => { input.textContent = text || ''; syncSend(); };

  function apply(st, data, agentOnly = false) {
    if (!data || typeof data !== 'object') return;
    st.engine = typeof data.engine === 'string' ? data.engine : '';
    st.model = typeof data.model === 'string' ? data.model : '';
    if (agentOnly) return;
    st.messages = cleanMessages(data.messages);
    st.busy = data.busy === true;
    st.sessionId = data.sessionId ?? null;
  }

  function renderStatus() {
    const st = current ? stateOf(current) : null;
    const ready = !!st && !!api;
    const busy = !!st && working(st);
    const label = !api ? '채팅을 쓸 수 없음' : !st ? '프로젝트 없음'
      : agentLabel(st.engine, st.model) || (st.loaded ? '번역 AI' : '확인 중…');
    agent.textContent = label;
    agent.title = `${label} — 위쪽 설정에서 고른 번역 AI로 답합니다`; // 좁은 창에서는 배지가 잘리므로 전체 이름을 여기에도 둔다
    const editable = ready ? 'plaintext-only' : 'false';
    if (input.getAttribute('contenteditable') !== editable) input.setAttribute('contenteditable', editable);
    input.setAttribute('aria-disabled', String(!ready));
    reviewButton.disabled = newButton.disabled = !ready || busy;
    syncSend();
    progress.hidden = !st || !(st.pending || st.busy);
    progressText.textContent = !st ? '' : st.cancelling ? '취소하는 중…' : st.progress || WAITING;
    cancelButton.disabled = !st || st.cancelling;
    if (busy && !scope.hidden) closeScope();
  }

  function renderLog(toEnd) {
    const st = current ? stateOf(current) : null;
    const stick = toEnd || log.scrollHeight - log.scrollTop - log.clientHeight < 48;
    const nodes = [];
    for (const message of st?.messages || []) {
      const item = document.createElement('div');
      item.className = `paper-chat-msg ${message.role}`;
      const who = document.createElement('div');
      who.className = 'paper-chat-who';
      who.textContent = message.role === 'user' ? '나' : agentLabel(message.engine, message.model) || 'AI';
      const body = document.createElement('div');
      body.className = 'paper-chat-text';
      body.textContent = message.text; // 응답은 언제나 글자 그대로 — HTML로 해석하지 않는다.
      item.append(who, body);
      // 쪽 버튼은 답에만 단다: 답의 pages는 실제로 쓴 쪽이고, 내 글의 pages는 요청한 쪽(건너뛴 쪽 포함)일 뿐이다.
      // 무엇을 저장했는지는 답 본문이 이미 말하므로, 여기서는 여는 버튼만 보여 준다.
      if (message.role === 'assistant' && message.pages.length) {
        const saved = document.createElement('div');
        saved.className = 'paper-chat-pages';
        const label = document.createElement('span');
        label.textContent = '메모 열기';
        saved.append(label, ...message.pages.map(number => {
          const button = document.createElement('button');
          button.type = 'button';
          button.dataset.page = String(number);
          button.textContent = `${number}쪽`;
          button.setAttribute('aria-label', `${number}쪽 메모 열기`);
          return button;
        }));
        item.append(saved);
      }
      nodes.push(item);
    }
    if (!nodes.length) {
      const empty = document.createElement('p');
      empty.className = 'paper-chat-empty';
      empty.textContent = !api ? '이 버전에서는 채팅을 쓸 수 없습니다.'
        : !st ? '논문을 열면 그 프로젝트에 대해 물을 수 있습니다.'
          : !st.loaded && !st.error ? '불러오는 중…'
            : '원문·번역·메모를 읽고 답합니다.\n‘페이지별 리뷰’는 쪽 메모 아래에 덧붙입니다.';
      nodes.push(empty);
    }
    if (st?.error) {
      const error = document.createElement('p');
      error.className = 'paper-chat-error';
      error.setAttribute('role', 'alert');
      error.textContent = st.error;
      nodes.push(error);
    }
    log.replaceChildren(...nodes);
    if (stick) log.scrollTop = log.scrollHeight;
  }

  function render(toEnd = false) {
    renderLog(toEnd);
    renderStatus();
  }

  function setBusy(key, st, pending) {
    st.pending = pending;
    try { onBusy?.(key, pending); } catch { /* The notes panel only uses this to lock its editor. */ }
  }

  // 기록과 지금 설정된 엔진·모델을 읽어 온다. 응답을 기다리는 중에는 배지만 고친다 — 기록은 곧 응답이 가져온다.
  async function load() {
    clearTimeout(pollTimer);
    const key = current;
    if (!key || !api) return;
    const st = stateOf(key);
    const ticket = st.ticket = {};
    const epoch = st.epoch;
    try {
      const data = await api.load(key);
      if (st.ticket !== ticket || st.epoch !== epoch) return;
      apply(st, data, st.pending || st.resetting);
      if (!st.loaded) st.error = '';
      st.loaded = true;
    } catch (error) {
      if (st.ticket !== ticket) return;
      if (!st.loaded) st.error = '불러오기 실패 · ' + errorMessage(error);
    }
    if (key !== current) return;
    render();
    // 이 창이 기다리지 않는 응답(예: 창을 다시 불러온 뒤)이 돌고 있으면 끝날 때까지 가끔 확인한다.
    if (active && st.busy && !st.pending) pollTimer = setTimeout(load, 2500);
  }

  async function send(text, { review = false, draft = '' } = {}) {
    const key = current;
    if (!key || !api) return;
    const st = stateOf(key);
    text = String(text || '').trim().slice(0, MAX_TEXT);
    if (!text || working(st)) return;
    const epoch = st.epoch;
    const fresh = () => st.epoch === epoch;
    st.error = '';
    st.cancelling = false;
    st.progress = '메모를 저장하는 중…';
    st.messages = [...st.messages, { role: 'user', text, pages: [] }];
    setBusy(key, st, true);
    render(true);
    const step = detail => { st.progress = detail; if (key === current) renderStatus(); };
    let written = [];
    try {
      await beforeSend?.(); // 쓰던 메모를 먼저 저장해야 AI가 그 뒤에 덧붙일 수 있다.
      const context = getContext?.(key) || {};
      step('원문을 읽는 중…');
      const pageTexts = (await getPageTexts?.(key)) || [];
      if (st.cancelling) throw new Error('cancelled');
      step(WAITING);
      const data = await api.send(key, {
        text, review: review === true, pageTexts,
        page: Number.isInteger(context.page) ? context.page : null,
        pageCount: Number.isInteger(context.pageCount) ? context.pageCount : 0,
      });
      if (!fresh()) return;
      apply(st, data);
      written = pageList(data?.writtenPages);
      const last = st.messages.at(-1);
      if (written.length && last?.role === 'assistant' && !last.pages.length) last.pages = written;
    } catch (error) {
      if (!fresh()) return;
      st.error = st.cancelling ? '요청을 취소했습니다.' : '응답 실패 · ' + errorMessage(error);
      st.busy = false;
      // main의 기록이 기준이다. 보낸 글이 거기 남지 않았으면 화면에서도 빼고 입력 칸으로 돌려준다.
      try { const data = await api.load(key); if (fresh()) apply(st, data); } catch { /* Keep what is on screen. */ }
      if (fresh() && draft && !st.messages.some(m => m.role === 'user' && m.text === text)) {
        if (key === current) { if (!readInput().trim()) setInput(draft); } else if (!st.draft.trim()) st.draft = draft;
      }
    } finally {
      st.progress = '';
      st.cancelling = false;
      setBusy(key, st, false);
      if (key === current) render(true);
      if (written.length) { try { onWritten?.(key, written); } catch { /* The notes reload on their own later. */ } }
    }
  }

  function submit() {
    if (!current || !api || working(stateOf(current))) return; // 쓰던 글은 그대로 둔다
    const text = readInput().trim();
    if (!text) return;
    setInput('');
    stateOf(current).draft = '';
    send(text, { draft: text });
  }

  async function cancel() {
    const key = current;
    if (!key || !api) return;
    const st = stateOf(key);
    if (!(st.pending || st.busy) || st.cancelling) return;
    st.cancelling = true;
    renderStatus();
    try { await api.cancel(key); } catch { /* The request ends on its own. */ }
    if (!st.pending) { st.cancelling = false; if (key === current) load(); }
  }

  async function reset() {
    const key = current;
    if (!key || !api) return;
    const st = stateOf(key);
    if (working(st)) return;
    if (st.messages.length && !confirm('이 프로젝트의 채팅 기록을 지우고 새 세션을 시작할까요?\n쪽 메모에 저장된 내용은 그대로 남습니다.')) return;
    st.epoch++;
    st.resetting = true;
    st.error = '';
    renderStatus();
    try {
      apply(st, await api.reset(key));
      st.loaded = true;
    } catch (error) {
      st.error = '새 세션 실패 · ' + errorMessage(error);
    } finally {
      st.resetting = false;
      if (key === current) render(true);
    }
  }

  // ----- 페이지별 리뷰: 범위를 고른 뒤에만 시작한다 -----
  const scopeKind = () => scope.querySelector('input[type="radio"]:checked')?.value || 'all';
  function scopeChoice() {
    const { page, pageCount } = getContext?.(current) || {};
    const count = Number.isInteger(pageCount) && pageCount > 0 ? pageCount : 0;
    const kind = scopeKind();
    if (kind === 'current') return Number.isInteger(page) && page >= 1 ? { kind, from: page, to: page, pages: 1 } : null;
    if (kind === 'range') {
      const a = Number(from.value);
      const b = Number(to.value);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a || (count && b > count)) return null;
      return { kind, from: a, to: b, pages: b - a + 1 };
    }
    return { kind: 'all', pages: count };
  }
  function renderScope() {
    const choice = scopeChoice();
    scopeRun.disabled = !choice;
    scopeRun.textContent = choice?.pages ? `${choice.pages}쪽 리뷰 시작` : '리뷰 시작';
    scopeNote.textContent = !choice ? '쪽 범위를 확인해 주세요.'
      : `${choice.pages ? `${choice.pages}쪽을` : '문서 전체를'} 읽고 쪽마다 메모를 씁니다. 이미 쓴 메모는 지우지 않고 아래에 덧붙입니다.`
        + (choice.pages === 1 ? '' : ' 쪽수가 많을수록 시간과 AI 사용량이 늘어납니다.')
        + (readInput().trim() ? ' 입력 칸에 적은 글은 추가 요청으로 함께 보냅니다.' : '');
  }
  function openScope() {
    const { page, pageCount } = getContext?.(current) || {};
    const count = Number.isInteger(pageCount) && pageCount > 0 ? pageCount : 0;
    const here = Number.isInteger(page) && page >= 1 ? page : null;
    const radio = value => scope.querySelector(`input[value="${value}"]`);
    radio('current').disabled = !here;
    scope.querySelector('[data-scope="current"]').textContent = here ? `현재 쪽 (${here}쪽)` : '현재 쪽';
    scope.querySelector('[data-scope="all"]').textContent = count ? `전체 ${count}쪽` : '전체';
    from.value = String(here || 1);
    to.value = String(here || count || 1);
    from.max = to.max = count ? String(count) : '';
    radio(here ? 'current' : 'all').checked = true;
    scope.hidden = false;
    reviewButton.setAttribute('aria-expanded', 'true');
    renderScope();
    radio(here ? 'current' : 'all').focus();
  }
  function closeScope(focus = false) {
    scope.hidden = true;
    reviewButton.setAttribute('aria-expanded', 'false');
    if (focus) reviewButton.focus();
  }
  function runReview() {
    const choice = scopeChoice();
    if (!choice || !current || working(stateOf(current))) return;
    const target = choice.kind === 'all' ? (choice.pages ? `전체 ${choice.pages}쪽을 쪽마다` : '문서 전체를 쪽마다')
      : choice.from === choice.to ? `${choice.from}쪽을` : `${choice.from}–${choice.to}쪽을 쪽마다`;
    const extra = readInput().trim();
    setInput('');
    stateOf(current).draft = '';
    closeScope();
    send(`${target} 리뷰해서 해당 쪽 메모에 저장해 줘. 이미 있는 메모는 지우지 말고 덧붙여 줘.${extra ? `\n\n추가 요청: ${extra}` : ''}`,
      { review: true, draft: extra });
  }

  reviewButton.addEventListener('click', () => (scope.hidden ? openScope() : closeScope()));
  q('.paper-chat-scope-close').addEventListener('click', () => closeScope(true));
  scope.addEventListener('submit', event => { event.preventDefault(); runReview(); });
  scope.addEventListener('input', event => {
    if (event.target === from || event.target === to) scope.querySelector('input[value="range"]').checked = true;
    renderScope();
  });
  scope.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    closeScope(true);
  });
  newButton.addEventListener('click', reset);
  cancelButton.addEventListener('click', cancel);
  sendButton.addEventListener('click', () => { submit(); input.focus(); });
  log.addEventListener('click', event => {
    const button = event.target instanceof Element ? event.target.closest('button[data-page]') : null;
    if (button) openPage?.(Number(button.dataset.page));
  });
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; });
  input.addEventListener('blur', () => { composing = false; });
  input.addEventListener('input', () => {
    if (!input.innerText.trim() && !composing) input.replaceChildren(); // 빈 칸으로 돌아와야 안내 글이 다시 보인다
    if (current) stateOf(current).draft = readInput();
    syncSend();
    if (!scope.hidden) renderScope();
  });
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey) return;
    // 한글 조합을 확정하는 Enter는 보내기가 아니다.
    if (event.isComposing || composing || event.keyCode === 229) return;
    event.preventDefault();
    submit();
  });
  api?.onProgress?.(update => {
    const st = typeof update?.key === 'string' ? states.get(update.key) : null;
    if (!st || !(st.pending || st.busy) || st.cancelling || typeof update.detail !== 'string') return;
    st.progress = update.detail.slice(0, 300);
    if (update.key === current) renderStatus();
  });

  function setProject(key = null) {
    if (key === current) return;
    if (current) stateOf(current).draft = readInput();
    clearTimeout(pollTimer);
    current = key;
    composing = false;
    setInput(key ? stateOf(key).draft : '');
    closeScope();
    render(true);
    if (active) load();
  }

  // 탭을 열 때마다 다시 읽는다 — 그사이 설정에서 바꾼 엔진·모델이 배지에 바로 보인다. 아무것도 실행하지는 않는다.
  function setActive(on) {
    if (active === on) return;
    active = on;
    el.hidden = !on;
    clearTimeout(pollTimer);
    if (!on) return;
    render(true);
    load();
  }

  render();
  return { el, setProject, setActive, refresh: () => { if (active) load(); } };
}
