// 메모 패널의 '학습' 탭 — 메모 찾아보기, 페이지 메모 복습 카드, Word 내보내기.
// 메모는 읽기만 한다. 복습 진행·표시는 세션 동안만 기억하고 메모를 고쳐 쓰지 않는다.
import './studyPanel.css';

// 리뷰 탭의 빈 양식. 손대지 않은 양식은 메모로 치지 않는다.
const REVIEW_TEMPLATE = '강점\n-\n-\n-\n\n약점\n-\n-\n-\n\n제안\n-';
const SNIPPET_CHARS = 150;
const SNIPPET_LEAD = 28;
const HINT = '페이지 메모의 첫 줄에 질문이나 핵심어를, 다음 줄부터 답을 쓰면 복습 카드가 됩니다.';

const fold = text => text.normalize('NFC').toLowerCase();
const fileName = path => String(path).split(/[\\/]/).pop();
// Electron이 IPC 오류 앞에 붙이는 영어 머리말은 떼어 낸다.
const errorText = error =>
  String(error?.message || error || '알 수 없는 오류').replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, '');

// 찾아볼 메모 목록: 일반 → 리뷰 → 페이지(번호순). 빈 메모와 손대지 않은 리뷰 양식은 뺀다.
function collectEntries(notes) {
  const entries = [];
  const add = (kind, page, label, raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    if (kind === 'review' && raw.trim() === REVIEW_TEMPLATE) return;
    const flat = raw.normalize('NFC').replace(/\s+/g, ' ').trim();
    entries.push({ id: page ? 'page-' + page : kind, kind, page, label, flat, lower: flat.toLowerCase() });
  };
  add('general', null, '일반 메모', notes.general);
  add('review', null, '리뷰 메모', notes.review);
  for (const page of notedPages(notes)) add('page', page, `${page}쪽`, notes.pages[page]);
  return entries;
}

function notedPages(notes) {
  return Object.keys(notes.pages || {})
    .map(Number)
    .filter(page => Number.isInteger(page) && page >= 1 && typeof notes.pages[page] === 'string' && notes.pages[page].trim())
    .sort((a, b) => a - b);
}

// 복습 카드: 첫 줄이 단서, 나머지가 답. 한 줄짜리 메모는 쪽 번호가 단서, 메모 전체가 답이다.
function collectCards(notes) {
  return notedPages(notes).map(page => {
    const text = notes.pages[page].trim();
    const breakAt = text.indexOf('\n');
    const answer = breakAt === -1 ? '' : text.slice(breakAt + 1).trim();
    return answer
      ? { page, cue: text.slice(0, breakAt).trim(), answer, titled: true }
      : { page, cue: `${page}쪽에 적은 메모는?`, answer: text, titled: false };
  });
}

// 일치한 곳 주변을 잘라 <mark>로 표시한다. 글자는 모두 텍스트 노드로만 넣는다.
function snippet(entry, terms) {
  const { flat, lower } = entry;
  const aligned = terms.length > 0 && lower.length === flat.length; // 소문자화로 길이가 달라지면 강조를 생략
  const first = aligned ? lower.indexOf(terms[0]) : -1;
  const start = first > SNIPPET_LEAD ? first - SNIPPET_LEAD : 0;
  const end = Math.min(flat.length, start + SNIPPET_CHARS);
  const out = document.createDocumentFragment();
  if (start) out.append('…');
  let at = start;
  while (aligned && at < end) {
    let hit = -1;
    let length = 0;
    for (const term of terms) {
      const found = lower.indexOf(term, at);
      if (found !== -1 && found < end && (hit === -1 || found < hit)) { hit = found; length = term.length; }
    }
    if (hit === -1) break;
    const mark = document.createElement('mark');
    mark.textContent = flat.slice(hit, Math.min(end, hit + length));
    out.append(flat.slice(at, hit), mark);
    at = hit + length;
  }
  if (at < end) out.append(flat.slice(at, end));
  if (end < flat.length) out.append('…');
  return out;
}

export function createStudyPanel(host, { openNote, exportWord }) {
  const el = document.createElement('div');
  el.id = 'note-study';
  el.className = 'study-panel';
  el.setAttribute('role', 'tabpanel');
  el.setAttribute('aria-labelledby', 'note-tab-study');
  el.hidden = true;
  el.innerHTML = `
    <div class="study-head">
      <input type="search" id="study-search" class="study-search" placeholder="메모 검색" aria-label="메모 검색"
        autocomplete="off" spellcheck="false" />
      <button type="button" id="study-review" class="study-btn" aria-pressed="false">복습</button>
      <button type="button" id="study-word" class="study-btn" title="메모와 요약을 Word 문서(.docx)로 저장">Word 내보내기</button>
    </div>
    <div class="study-status" role="status"></div>
    <div class="study-browse">
      <div class="study-count"></div>
      <div class="study-list" role="list" aria-label="메모 목록"></div>
      <p class="study-empty" hidden></p>
    </div>
    <div class="study-deck" role="group" aria-label="복습 카드" hidden>
      <div class="study-deck-bar">
        <span class="study-progress" aria-live="polite"></span>
        <button type="button" id="study-only" class="study-btn" aria-pressed="false">표시한 카드만</button>
      </div>
      <div class="study-card">
        <div class="study-card-meta">
          <span class="study-card-page"></span>
          <button type="button" id="study-source" class="study-btn study-link">메모 열기</button>
        </div>
        <div class="study-cue"></div>
        <div id="study-answer" class="study-answer" aria-live="polite" hidden></div>
        <p class="study-deck-empty" hidden></p>
      </div>
      <div class="study-actions">
        <button type="button" id="study-prev" class="study-btn" aria-label="이전 카드">‹ 이전</button>
        <button type="button" id="study-reveal" class="study-btn study-primary" aria-controls="study-answer" aria-expanded="false">답 보기</button>
        <button type="button" id="study-next" class="study-btn" aria-label="다음 카드">다음 ›</button>
        <button type="button" id="study-mark" class="study-btn" aria-pressed="false" title="이 카드를 다시 볼 카드로 표시">다시 보기</button>
      </div>
      <p class="study-hint"></p>
    </div>`;
  host.appendChild(el);

  const $ = selector => el.querySelector(selector);
  const search = $('#study-search');
  const reviewButton = $('#study-review');
  const wordButton = $('#study-word');
  const status = $('.study-status');
  const browse = $('.study-browse');
  const count = $('.study-count');
  const list = $('.study-list');
  const empty = $('.study-empty');
  const deckEl = $('.study-deck');
  const progress = $('.study-progress');
  const onlyButton = $('#study-only');
  const cardEl = $('.study-card');
  const cardPage = $('.study-card-page');
  const sourceButton = $('#study-source');
  const cue = $('.study-cue');
  const answer = $('#study-answer');
  const deckEmpty = $('.study-deck-empty');
  const prevButton = $('#study-prev');
  const revealButton = $('#study-reveal');
  const nextButton = $('#study-next');
  const markButton = $('#study-mark');
  $('.study-hint').textContent = HINT;

  let key = null;
  let notes = null;
  let reviewing = false;
  let cardPageNumber = null; // 지금 보는 카드의 쪽
  let revealed = false;
  let onlyMarked = false;
  const marked = new Set();
  let listSignature = null;
  let exporting = null; // 진행 중인 내보내기 표식. reset되면 결과를 버린다.

  function clearState() {
    reviewing = revealed = onlyMarked = false;
    cardPageNumber = null;
    marked.clear();
    listSignature = null;
    search.value = '';
    status.textContent = '';
    status.classList.remove('error');
    exporting = null;
  }

  function jump(kind, page) {
    try { Promise.resolve(openNote?.(kind, page)).catch(() => {}); } catch { /* 문서가 닫히는 중일 수 있다. */ }
  }

  // ----- 목록 -----
  function renderList(cards) {
    const terms = fold(search.value).split(/\s+/).filter(Boolean);
    const entries = notes ? collectEntries(notes) : [];
    const matches = terms.length ? entries.filter(entry => terms.every(term => entry.lower.includes(term))) : entries;
    count.textContent = !notes || !entries.length ? ''
      : (terms.length ? `${matches.length} / ${entries.length}개 일치` : `메모 ${entries.length}개`) + ` · 복습 카드 ${cards.length}장`;

    empty.hidden = matches.length > 0;
    if (!matches.length) {
      empty.textContent = !key ? 'PDF를 열면 메모를 찾아보고 복습할 수 있습니다.'
        : !notes ? '메모를 불러오는 중입니다…'
        : entries.length ? `‘${search.value.trim()}’와(과) 일치하는 메모가 없습니다.`
        : '아직 메모가 없습니다.\n일반·리뷰·페이지 탭에 메모를 쓰면 여기에서 찾아보고 복습할 수 있습니다.\n\n' + HINT;
    }

    const signature = terms.join(' ') + '\u0000' + matches.map(entry => entry.id + '\u0001' + entry.flat).join('\u0000');
    if (signature === listSignature) return;
    listSignature = signature;
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    list.replaceChildren(...matches.map(entry => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'study-item';
      button.setAttribute('role', 'listitem');
      button.dataset.id = entry.id;
      button.dataset.kind = entry.kind;
      if (entry.page) button.dataset.page = String(entry.page);
      const label = document.createElement('span');
      label.className = 'study-item-label';
      label.textContent = entry.label;
      const text = document.createElement('span');
      text.className = 'study-item-text';
      text.append(snippet(entry, terms));
      button.append(label, text);
      return button;
    }));
    if (focused) [...list.children].find(item => item.dataset.id === focused)?.focus();
  }

  // ----- 복습 -----
  function renderDeck(cards) {
    const pages = new Set(cards.map(card => card.page));
    for (const page of marked) if (!pages.has(page)) marked.delete(page);
    if (!marked.size) onlyMarked = false;
    const deck = onlyMarked ? cards.filter(card => marked.has(card.page)) : cards;

    let index = deck.findIndex(card => card.page === cardPageNumber);
    if (index === -1) {
      // 보던 카드가 사라졌다 — 그 뒤의 가장 가까운 카드로 옮기고, 답은 다시 가린다.
      index = deck.findIndex(card => card.page > (cardPageNumber ?? 0));
      if (index === -1) index = deck.length - 1;
      revealed = false;
    }
    const card = deck[index] || null;
    cardPageNumber = card ? card.page : null;

    const had = document.activeElement;
    progress.textContent = card ? `${index + 1} / ${deck.length}${onlyMarked ? ' · 표시한 카드' : ''}` : '';
    onlyButton.textContent = marked.size ? `표시한 카드만 (${marked.size})` : '표시한 카드만';
    onlyButton.setAttribute('aria-pressed', String(onlyMarked));
    onlyButton.disabled = !marked.size;

    cardEl.classList.toggle('blank', !card);
    deckEmpty.hidden = !!card;
    if (!card) deckEmpty.textContent = '복습할 페이지 메모가 없습니다.\n' + HINT;
    cardPage.textContent = card ? `${card.page}쪽` : '';
    sourceButton.hidden = !card;
    cue.textContent = card ? card.cue : '';
    cue.classList.toggle('untitled', !!card && !card.titled);
    // 가린 답은 DOM에도 두지 않는다.
    const open = !!card && revealed;
    answer.textContent = open ? card.answer : '';
    answer.hidden = !open;
    revealButton.textContent = open ? '답 숨기기' : '답 보기';
    revealButton.setAttribute('aria-expanded', String(open));
    revealButton.disabled = !card;
    prevButton.disabled = index <= 0;
    nextButton.disabled = !card || index >= deck.length - 1;
    const isMarked = !!card && marked.has(card.page);
    markButton.textContent = isMarked ? '★ 다시 보기' : '☆ 다시 보기';
    markButton.setAttribute('aria-pressed', String(isMarked));
    markButton.disabled = !card;
    // 누른 버튼이 비활성화되어 포커스를 잃으면 '답 보기'로 옮긴다.
    if (had && deckEl.contains(had) && had.disabled && !revealButton.disabled) revealButton.focus();
    return deck;
  }

  function render() {
    const cards = notes ? collectCards(notes) : [];
    if (reviewing && !notes) reviewing = false;
    browse.hidden = reviewing;
    deckEl.hidden = !reviewing;
    search.hidden = reviewing;
    reviewButton.textContent = reviewing ? '목록' : '복습';
    reviewButton.setAttribute('aria-pressed', String(reviewing));
    reviewButton.title = reviewing ? '메모 목록으로 돌아가기'
      : cards.length ? `페이지 메모 ${cards.length}장으로 복습 시작` : '복습할 페이지 메모가 없습니다';
    reviewButton.disabled = !reviewing && !cards.length;
    wordButton.disabled = !notes || !!exporting;
    search.disabled = !notes;
    if (reviewing) renderDeck(cards);
    else renderList(cards);
  }

  function step(delta) {
    if (!notes) return;
    const cards = collectCards(notes);
    const deck = onlyMarked ? cards.filter(card => marked.has(card.page)) : cards;
    const next = deck[deck.findIndex(card => card.page === cardPageNumber) + delta];
    if (!next) return;
    cardPageNumber = next.page;
    revealed = false;
    render();
  }

  search.addEventListener('input', render);
  search.addEventListener('keydown', event => {
    if (event.key === 'Escape' && search.value) { event.preventDefault(); search.value = ''; render(); }
  });
  list.addEventListener('click', event => {
    const item = event.target instanceof Element ? event.target.closest('.study-item') : null;
    if (item) jump(item.dataset.kind, item.dataset.page ? Number(item.dataset.page) : undefined);
  });
  reviewButton.addEventListener('click', () => {
    reviewing = !reviewing;
    revealed = false;
    listSignature = null;
    render();
    if (reviewing) revealButton.focus();
  });
  revealButton.addEventListener('click', () => { revealed = !revealed; render(); });
  prevButton.addEventListener('click', () => step(-1));
  nextButton.addEventListener('click', () => step(1));
  markButton.addEventListener('click', () => {
    if (cardPageNumber === null) return;
    if (!marked.delete(cardPageNumber)) marked.add(cardPageNumber);
    render();
  });
  onlyButton.addEventListener('click', () => {
    onlyMarked = !onlyMarked;
    render();
  });
  sourceButton.addEventListener('click', () => { if (cardPageNumber !== null) jump('page', cardPageNumber); });
  deckEl.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'ArrowLeft') { event.preventDefault(); step(-1); }
    else if (event.key === 'ArrowRight') { event.preventDefault(); step(1); }
  });

  wordButton.addEventListener('click', async () => {
    if (exporting || !notes) return;
    const ticket = exporting = {};
    status.classList.remove('error');
    status.textContent = 'Word 문서를 만드는 중…';
    status.removeAttribute('title');
    wordButton.disabled = true;
    try {
      const result = await exportWord();
      if (exporting !== ticket) return;
      if (!result || result.canceled) status.textContent = '내보내기를 취소했습니다.';
      else {
        status.textContent = `저장됨 · ${fileName(result.path)}`;
        status.title = String(result.path);
      }
    } catch (error) {
      if (exporting !== ticket) return;
      status.classList.add('error');
      status.textContent = '내보내기 실패 · ' + errorText(error);
    } finally {
      if (exporting === ticket) {
        exporting = null;
        wordButton.disabled = !notes;
      }
    }
  });

  render();
  return {
    show({ key: nextKey = null, notes: nextNotes = null } = {}) {
      if (nextKey !== key) { clearState(); key = nextKey; }
      notes = nextNotes && typeof nextNotes === 'object' ? nextNotes : null;
      el.hidden = false;
      render();
    },
    hide() { el.hidden = true; },
    reset() {
      clearState();
      key = null;
      notes = null;
      render();
    },
  };
}
