import { createProjectChat } from './projectChat.js';
import { createStudyPanel } from './studyPanel.js';

const TABS = ['general', 'review', 'page', 'chat', 'study'];
const TEXT_KINDS = ['general', 'review'];
const PREVIEW_CHARS = 400;
const MAX_NOTE_CHARS = 200000; // textarea의 maxlength와 같다
const LOCKED = '채팅이 답하는 동안 쪽 메모는 잠깁니다';

const pageNumber = value => (Number.isInteger(value) && value >= 1 && value <= 999999 ? value : null);
const filled = text => typeof text === 'string' && text.trim() !== '';

export function createPaperNotesPanel(host, { load, save, errorMessage, goToPage, chat = {}, exportStudy }) {
  const el = document.createElement('section');
  el.id = 'paper-notes';
  el.className = 'paper-notes';
  el.setAttribute('aria-label', '논문 메모');
  el.innerHTML = `
    <div class="paper-notes-tabs" role="tablist" aria-label="메모 종류">
      <button type="button" id="note-tab-general" class="paper-notes-tab" role="tab" aria-controls="note-editor">일반</button>
      <button type="button" id="note-tab-review" class="paper-notes-tab" role="tab" aria-controls="note-editor">리뷰</button>
      <button type="button" id="note-tab-page" class="paper-notes-tab" role="tab" aria-controls="note-editor">페이지</button>
      <button type="button" id="note-tab-chat" class="paper-notes-tab" role="tab" aria-controls="note-chat">채팅</button>
      <button type="button" id="note-tab-study" class="paper-notes-tab" role="tab" aria-controls="note-study">학습</button>
      <span class="paper-notes-status" role="status"></span>
    </div>
    <div id="note-editor" class="paper-notes-body" role="tabpanel">
      <nav class="paper-notes-toc" aria-label="메모가 있는 페이지" hidden>
        <div class="paper-notes-toc-title" aria-hidden="true">쪽</div>
        <div class="paper-notes-toc-list"></div>
      </nav>
      <div class="paper-notes-main">
        <div class="paper-notes-pagehead" hidden></div>
        <textarea maxlength="200000" disabled></textarea>
      </div>
    </div>
    <div id="paper-notes-preview" class="paper-notes-preview" role="tooltip" hidden></div>`;
  host.appendChild(el);
  const tabs = Object.fromEntries(TABS.map(kind => [kind, el.querySelector('#note-tab-' + kind)]));
  const editor = el.querySelector('#note-editor');
  const textarea = editor.querySelector('textarea');
  const status = el.querySelector('.paper-notes-status');
  const toc = el.querySelector('.paper-notes-toc');
  const tocList = el.querySelector('.paper-notes-toc-list');
  const pageHead = el.querySelector('.paper-notes-pagehead');
  const preview = el.querySelector('.paper-notes-preview');
  const topLayer = typeof preview.showPopover === 'function';
  if (topLayer) preview.setAttribute('popover', 'manual');
  const dirty = new Map();
  let projectKey = null;
  let values = null;
  let active = 'general';
  let page = null;
  let pageCount = 0;
  let shown = null; // What the textarea currently holds: { key, kind, page }.
  let composing = false;
  let deferred = false;
  let tocPages = '';
  let tocFocus = null;
  let previewFor = null;
  let saveTimer;
  let loadAttempt = null;
  let writes = Promise.resolve();
  let pendingWrites = 0; // 아직 끝나지 않은 flush 수(Sync가 저장 중에 다시 읽지 않게)
  const locked = new Set(); // 채팅 응답을 기다리는 프로젝트. 그동안 AI가 쪽 메모를 쓸 수 있다.
  let reloadWanted = false;
  let reloading = false;

  // 응답을 기다리는 동안 쪽 메모를 고치면 AI가 덧붙인 글과 서로 덮어쓴다 — 그동안만 읽기 전용으로 둔다.
  function applyLock() {
    const on = active === 'page' && locked.has(projectKey);
    textarea.readOnly = on;
    if (on) status.textContent = LOCKED;
    else if (status.textContent === LOCKED) status.textContent = '';
  }

  // 채팅이 쪽 메모를 쓴 뒤 저장본을 다시 읽는다. 쓰던 글이나 한글 조합이 있으면 그것이 끝난 뒤로 미룬다.
  async function reloadNotes(key) {
    if (key !== projectKey || !key || reloading) return;
    reloadWanted = true;
    reloading = true;
    try {
      await flush().catch(() => {});
      const current = values;
      const stale = () => key !== projectKey || current !== values || !values || composing || loadAttempt || dirty.has(key);
      if (stale()) return;
      const updated = await load(key);
      if (stale()) return;
      values = updated;
      reloadWanted = false;
      show(false);
    } catch (error) {
      if (key === projectKey) status.textContent = '동기화 실패 · ' + errorMessage(error);
    } finally {
      reloading = false;
    }
  }
  const retryReload = () => { if (reloadWanted && !reloading) reloadNotes(projectKey); };

  const chatPanel = createProjectChat(el, {
    api: chat.api,
    errorMessage,
    getPageTexts: chat.getPageTexts,
    getContext: () => ({ page, pageCount }),
    beforeSend: () => flush(),
    onBusy: (key, busy) => {
      if (busy) locked.add(key); else locked.delete(key);
      applyLock();
    },
    onWritten: key => { reloadNotes(key); },
    openPage: number => {
      setTab('page');
      setPage(number);
      try { Promise.resolve(goToPage?.(number)).catch(() => {}); } catch { /* The PDF may be closing. */ }
    },
  });
  el.insertBefore(chatPanel.el, preview);

  // 학습 탭: 메모를 읽기만 한다. 넘기는 것은 사본이라 편집 중인 값이 바뀌지 않는다.
  const snapshot = () => values && {
    general: values.general ?? '', review: values.review ?? '', pages: { ...values.pages },
  };
  const studyPanel = createStudyPanel(el, {
    openNote: (kind, number) => {
      if (!['general', 'review', 'page'].includes(kind)) return;
      setTab(kind);
      const target = kind === 'page' ? pageNumber(number) : null;
      if (target) {
        setPage(target);
        try { Promise.resolve(goToPage?.(target)).catch(() => {}); } catch { /* The PDF may be closing. */ }
      }
      if (!textarea.disabled) textarea.focus();
    },
    exportWord: async () => {
      const key = projectKey;
      const notes = snapshot();
      if (!key || !notes) throw new Error('메모를 아직 불러오지 못했습니다.');
      if (typeof exportStudy !== 'function') throw new Error('Word 내보내기를 쓸 수 없습니다.');
      return exportStudy(notes, key);
    },
  });
  const studyEl = el.querySelector('#note-study');
  if (studyEl) {
    if (!studyEl.hasAttribute('role')) studyEl.setAttribute('role', 'tabpanel');
    if (!studyEl.hasAttribute('aria-labelledby')) studyEl.setAttribute('aria-labelledby', 'note-tab-study');
  }
  function syncStudy() {
    if (active === 'study') studyPanel.show({ key: projectKey, notes: snapshot(), pageCount });
  }

  const noteFor = target => (target.kind === 'page' ? values.pages[target.page] : values[target.kind]) ?? '';

  // Shows the note for the active tab and page. The textarea is only rewritten when its text really
  // differs, so repeated page reports while scrolling leave the cursor and selection alone, and an
  // IME composition is never interrupted — the switch waits for it to end.
  function show(force) {
    if (composing && !force) { deferred = true; return; }
    deferred = false;
    const onPage = active === 'page';
    const target = !values || active === 'chat' || active === 'study' ? null : !onPage ? { kind: active } : page ? { kind: 'page', page } : null;
    const text = target ? noteFor(target) : '';
    if (textarea.value !== text) textarea.value = text;
    shown = target && { ...target, key: projectKey };
    textarea.disabled = !target;
    textarea.placeholder = !onPage ? '' : page ? `${page}쪽 메모` : 'PDF 페이지를 확인하면 메모할 수 있습니다.';
    toc.hidden = pageHead.hidden = !onPage;
    pageHead.textContent = !onPage ? '' : page ? `${page}쪽 메모${pageCount ? ` · 전체 ${pageCount}쪽` : ''}` : '페이지 없음';
    renderToc();
    applyLock();
    syncStudy();
  }

  function setTab(kind) {
    if (!TABS.includes(kind)) return;
    commit();
    active = kind;
    for (const [id, button] of Object.entries(tabs)) {
      button.classList.toggle('on', id === kind);
      button.setAttribute('aria-selected', String(id === kind));
      button.tabIndex = id === kind ? 0 : -1;
    }
    const onChat = kind === 'chat';
    const onStudy = kind === 'study';
    if (!onChat && !onStudy) {
      editor.setAttribute('aria-labelledby', tabs[kind].id);
      textarea.setAttribute('aria-labelledby', tabs[kind].id);
    }
    editor.hidden = onChat || onStudy;
    hidePreview();
    if (!onStudy) studyPanel.hide();
    show(true); // 학습 탭이면 여기서 최신 메모로 다시 그린다
    chatPanel.setActive(onChat);
  }

  function setPage(number, count) {
    const counted = pageCount;
    if (count !== undefined) pageCount = pageNumber(count) || 0;
    let next = pageNumber(number);
    if (next && pageCount) next = Math.min(next, pageCount);
    const changed = next !== page;
    page = next;
    if (pageCount !== counted) syncStudy();
    if (active !== 'page') return;
    if (!changed && !deferred) { // Only the count may have changed; never touch the text.
      if (!composing) pageHead.textContent = page ? `${page}쪽 메모${pageCount ? ` · 전체 ${pageCount}쪽` : ''}` : '페이지 없음';
      return;
    }
    show(false);
    if (changed) tocList.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' });
  }

  // Records the textarea's text against the note it was shown for (not the current tab/page, which
  // may already have moved on), and queues it for saving if it changed.
  function commit() {
    if (!shown || !values || shown.key !== projectKey) return;
    const text = textarea.value;
    if (noteFor(shown) === text) return;
    stage(shown, text);
    status.textContent = '저장 중…';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => flush().catch(() => {}), 350);
  }

  // Puts a note's new text in memory and in the pending patch of the open project.
  function stage(target, text) {
    if (!dirty.has(projectKey)) dirty.set(projectKey, {});
    const fields = dirty.get(projectKey);
    if (target.kind === 'page') {
      values.pages[target.page] = text;
      (fields.pages ||= {})[target.page] = text;
      renderToc();
    } else {
      values[target.kind] = text;
      fields[target.kind] = text;
    }
  }

  // PDF에서 고른 문장을 그 쪽 메모 끝에 덧붙이고 저장한다. 저장이 끝나야 true, 아니면 던진다.
  async function appendCitation(key, number, text) {
    const target = pageNumber(number);
    const quote = typeof text === 'string' ? text.trim() : '';
    if (!key || typeof key !== 'string' || !target || !quote) throw new Error('인용할 문장이나 페이지가 올바르지 않습니다.');
    if (key !== projectKey) throw new Error('이 PDF의 메모가 열려 있지 않습니다.');
    if (!values && loadAttempt) await loadAttempt.done;
    if (key !== projectKey || !values) throw new Error('메모를 아직 불러오지 못했습니다.');
    if (locked.has(key)) throw new Error(LOCKED + '.');
    // 조합 중인 한글을 먼저 확정해 둔다 — 아니면 조합이 끝날 때 인용 없는 글이 다시 덮어쓴다.
    if (composing) textarea.blur();
    commit();
    const before = values.pages[target] ?? '';
    const next = filled(before) ? before.trimEnd() + '\n\n' + quote : quote;
    if (next.length > MAX_NOTE_CHARS) throw new Error(`${target}쪽 메모가 너무 길어 인용을 더할 수 없습니다.`);
    stage({ kind: 'page', page: target }, next);
    show(true);
    let failure;
    try { await flush(); } catch (error) { failure = error; }
    if (dirty.get(key)?.pages?.[target] === next) {
      // 저장되지 않았다. 다시 시도할 때 인용이 겹치지 않도록 덧붙인 글을 거둔다.
      if (key === projectKey && values?.pages[target] === next) {
        stage({ kind: 'page', page: target }, before);
        show(false);
      } else {
        dirty.get(key).pages[target] = before;
      }
      throw failure || new Error('인용을 저장하지 못했습니다.');
    }
    return true;
  }

  function flush() {
    clearTimeout(saveTimer);
    commit();
    writes = writes.catch(() => {}).then(async () => {
      let failure;
      for (const [key, fields] of dirty) {
        // One patch carries every pending edit; a page cleared to '' is deleted by the store.
        const patch = { ...fields };
        if (fields.pages) patch.pages = { ...fields.pages };
        try {
          const merged = await save(key, patch);
          for (const kind of TEXT_KINDS) {
            if (Object.hasOwn(patch, kind) && fields[kind] === patch[kind]) delete fields[kind];
          }
          if (patch.pages && fields.pages) {
            for (const [number, text] of Object.entries(patch.pages)) {
              if (fields.pages[number] === text) delete fields.pages[number];
            }
            if (!Object.keys(fields.pages).length) delete fields.pages;
          }
          if (!Object.keys(fields).length) {
            dirty.delete(key);
            if (key === projectKey) {
              if (merged && !composing) { values = merged; show(false); }
              status.textContent = merged ? '다른 Mac의 메모와 병합됨' : '저장됨';
            }
          }
        } catch (error) {
          failure ||= error;
          if (key === projectKey) status.textContent = '저장 실패 · ' + errorMessage(error);
        }
      }
      if (failure) throw failure;
      if (reloadWanted && !reloading) setTimeout(retryReload);
    });
    pendingWrites += 1;
    const settle = () => { pendingWrites -= 1; };
    writes.then(settle, settle);
    return writes;
  }

  async function setProject(key = null) {
    chatPanel.setProject(key);
    if (key === projectKey && (values || !key || loadAttempt)) return;
    commit();
    if (key !== projectKey) studyPanel.reset();
    projectKey = key;
    reloadWanted = false; // 아래에서 어차피 새로 읽는다
    const ticket = loadAttempt = key ? {} : null;
    if (ticket) ticket.done = new Promise(resolve => { ticket.finish = resolve; });
    const pending = flush().catch(() => {});
    values = null;
    status.textContent = key ? '불러오는 중…' : '';
    hidePreview();
    show(true);
    if (!key) return;
    try {
      await pending;
      const saved = await load(key);
      if (loadAttempt !== ticket) return;
      const edits = dirty.get(key);
      values = { ...saved, ...edits, pages: { ...saved?.pages, ...edits?.pages } };
      status.textContent = '';
      show(true);
    } catch (error) {
      if (loadAttempt === ticket) status.textContent = '불러오기 실패 · ' + errorMessage(error);
    } finally {
      if (loadAttempt === ticket) loadAttempt = null;
      ticket.finish();
    }
  }

  // Ignore late reads and edits that started after this request, including Korean IME composition.
  // 결과: 'ok'(다시 읽어 반영함) · 'skip'(편집·저장·다른 읽기와 겹쳐 버림) · 'error'(읽기 실패).
  let refreshId = 0;
  async function reread() {
    const key = projectKey;
    const id = ++refreshId;
    const current = values;
    const queue = writes;
    const stale = () => key !== projectKey || id !== refreshId || current !== values || queue !== writes ||
      !key || !values || dirty.has(key) || composing || loadAttempt;
    if (stale()) return { status: 'skip' };
    try {
      const updated = await load(key);
      if (stale()) return { status: 'skip' };
      // 보고 있던 메모의 글이 바뀌어도 커서·선택·스크롤은 제자리에 둔다.
      const held = document.activeElement === textarea && shown
        ? { text: textarea.value, start: textarea.selectionStart, end: textarea.selectionEnd, top: textarea.scrollTop }
        : null;
      values = updated;
      show(false);
      if (held && textarea.value !== held.text && document.activeElement === textarea) {
        const max = textarea.value.length;
        textarea.setSelectionRange(Math.min(held.start, max), Math.min(held.end, max));
        textarea.scrollTop = held.top;
      }
      if (status.textContent.startsWith('동기화 실패')) status.textContent = '';
      return { status: 'ok' };
    } catch (error) {
      if (stale()) return { status: 'skip' };
      const message = errorMessage(error);
      status.textContent = '동기화 실패 · ' + message;
      return { status: 'error', message };
    }
  }
  async function refresh() { await reread(); }

  // 수동·주기 Sync: 열려 있는 프로젝트의 메모(일반·리뷰·쪽)를 디스크에서 다시 읽는다. 쓰지는 않는다.
  // 쓰던 글·저장 대기·불러오는 중·한글 조합 중이면 건드리지 않고 건너뛴다.
  let syncing = null;
  function syncNow() {
    if (!projectKey) return Promise.resolve({ status: 'none' });
    if (syncing) return syncing;
    const run = syncing = syncNotes().catch(error => ({ status: 'error', message: errorMessage(error) }))
      .finally(() => { if (syncing === run) syncing = null; });
    return run;
  }
  async function syncNotes() {
    const key = projectKey;
    const skip = why => ({ status: 'skip', message: `${why} 메모 동기화를 건너뛰었습니다.` });
    if (loadAttempt) return skip('메모를 불러오는 중이라');
    if (!values) {
      // 앞선 불러오기가 실패한 상태 — 기존 불러오기 경로로 다시 시도한다(쓰던 글이 없으니 잃을 것도 없다).
      await setProject(key);
      if (key !== projectKey) return skip('다른 프로젝트로 바뀌어');
      return values ? { status: 'ok' } : { status: 'error', message: '메모를 불러오지 못했습니다.' };
    }
    if (composing) return skip('글자를 입력하는 중이라');
    if (shown && shown.key === key && textarea.value !== noteFor(shown)) return skip('메모를 고치는 중이라');
    if (dirty.has(key) || pendingWrites) return skip('메모를 저장하는 중이라');
    if (reloading) return skip('메모를 이미 다시 읽는 중이라');
    const result = await reread();
    if (result.status !== 'skip') return result;
    if (key !== projectKey) return skip('다른 프로젝트로 바뀌어');
    return skip('읽는 동안 메모가 바뀌어');
  }

  // ----- Page list: only pages that have a note -----
  function notedPages() {
    if (!values) return [];
    return Object.keys(values.pages).filter(number => filled(values.pages[number])).map(Number).sort((a, b) => a - b);
  }

  function renderToc() {
    if (active !== 'page') return;
    const pages = notedPages();
    const signature = pages.join(',');
    if (signature !== tocPages) {
      tocPages = signature;
      const focused = tocList.contains(document.activeElement) ? Number(document.activeElement.dataset.page) : null;
      hidePreview();
      tocList.replaceChildren(...pages.map(number => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'paper-notes-toc-item';
        button.dataset.page = String(number);
        button.textContent = String(number);
        button.setAttribute('aria-label', `${number}쪽 메모로 이동`);
        return button;
      }));
      if (focused) (itemFor(focused) || tocList.firstElementChild)?.focus();
    }
    toc.classList.toggle('empty', !pages.length);
    if (!pages.includes(tocFocus)) tocFocus = null;
    const tabStop = tocFocus ?? (pages.includes(page) ? page : pages[0]);
    for (const button of tocList.children) {
      const number = Number(button.dataset.page);
      if (number === page) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
      button.tabIndex = number === tabStop ? 0 : -1;
    }
  }

  const itemFor = number => tocList.querySelector(`[data-page="${number}"]`);

  function showPreview(button) {
    const number = Number(button.dataset.page);
    const text = (values?.pages[number] ?? '').trim();
    if (!text) return;
    previewFor?.removeAttribute('aria-describedby');
    previewFor = button;
    preview.replaceChildren();
    const title = document.createElement('strong');
    title.textContent = `${number}쪽`;
    const body = document.createElement('span');
    body.textContent = text.length > PREVIEW_CHARS ? text.slice(0, PREVIEW_CHARS).trimEnd() + '…' : text;
    preview.append(title, body);
    preview.hidden = false;
    if (topLayer && !preview.matches(':popover-open')) {
      try { preview.showPopover(); } catch { /* The panel is not displayed. */ }
    }
    button.setAttribute('aria-describedby', preview.id);
    // Placed against the viewport, outside the scrolling list, so it is never clipped.
    const anchor = button.getBoundingClientRect();
    const box = preview.getBoundingClientRect();
    const gap = 8;
    let left = anchor.right + gap;
    if (left + box.width > window.innerWidth - 4) left = anchor.left - gap - box.width;
    left = Math.max(4, Math.min(left, window.innerWidth - box.width - 4));
    const top = Math.max(4, Math.min(anchor.top, window.innerHeight - box.height - 4));
    preview.style.left = `${Math.round(left)}px`;
    preview.style.top = `${Math.round(top)}px`;
  }

  function hidePreview() {
    if (!previewFor && preview.hidden) return;
    previewFor?.removeAttribute('aria-describedby');
    previewFor = null;
    if (topLayer && preview.matches(':popover-open')) {
      try { preview.hidePopover(); } catch { /* Already closed. */ }
    }
    preview.hidden = true;
  }

  const itemOf = event => event.target instanceof Element ? event.target.closest('.paper-notes-toc-item') : null;

  tocList.addEventListener('click', event => {
    const button = itemOf(event);
    if (!button) return;
    const number = Number(button.dataset.page);
    tocFocus = number;
    hidePreview();
    setPage(number);
    try { Promise.resolve(goToPage?.(number)).catch(() => {}); } catch { /* The PDF may be closing. */ }
  });
  tocList.addEventListener('keydown', event => {
    const button = itemOf(event);
    if (!button) return;
    if (event.key === 'Escape') { hidePreview(); return; }
    const items = [...tocList.children];
    const index = items.indexOf(button);
    const next = event.key === 'ArrowDown' ? items[index + 1] : event.key === 'ArrowUp' ? items[index - 1]
      : event.key === 'Home' ? items[0] : event.key === 'End' ? items.at(-1) : null;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    next?.focus();
  });
  tocList.addEventListener('focusin', event => {
    const button = itemOf(event);
    if (!button) return;
    tocFocus = Number(button.dataset.page);
    for (const item of tocList.children) item.tabIndex = item === button ? 0 : -1;
    showPreview(button);
  });
  tocList.addEventListener('focusout', event => {
    // Once focus leaves the list, Tab returns to the active page's entry.
    if (!tocList.contains(event.relatedTarget)) tocFocus = null;
    hidePreview();
  });
  tocList.addEventListener('mouseover', event => {
    const button = itemOf(event);
    if (button && button !== previewFor) showPreview(button);
  });
  tocList.addEventListener('mouseleave', () => {
    const focused = tocList.contains(document.activeElement) ? document.activeElement : null;
    if (focused && focused.matches(':focus-visible')) showPreview(focused);
    else hidePreview();
  });
  tocList.addEventListener('scroll', hidePreview, { passive: true });

  for (const [kind, button] of Object.entries(tabs)) {
    button.addEventListener('click', () => setTab(kind));
    button.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const index = TABS.indexOf(kind);
      const next = event.key === 'Home' ? TABS[0] : event.key === 'End' ? TABS.at(-1)
        : TABS[(index + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length];
      setTab(next);
      tabs[next].focus();
    });
  }
  textarea.addEventListener('input', commit);
  textarea.addEventListener('compositionstart', () => { composing = true; });
  textarea.addEventListener('compositionend', () => {
    composing = false;
    commit();
    if (deferred) show(false);
    retryReload();
  });
  textarea.addEventListener('blur', () => {
    if (!composing) return;
    composing = false;
    commit();
    if (deferred) show(false);
    retryReload();
  });
  setTab(active);
  return {
    setProject, refresh, syncNow, flush, setTab, getTab: () => active, setPage, getPage: () => page,
    refreshChat: () => chatPanel.refresh(), appendCitation,
  };
}
