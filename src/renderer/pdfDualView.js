// src/renderer/pdfDualView.js — 두 PDFViewer를 좌/우 배치 + 비율 스크롤/줌/페이지/토글 동기.
import { createPdfViewer } from './pdfViewer.js';
import { syncTargetTop, syncTargetLeft, pagePointTop } from './syncScroll.js';
import { createMarkerLayer } from './pdfMarkers.js';
import { createRecentProjects } from './recentProjects.js';
import { createCurrentOutline } from './currentOutline.js';

// 오래 걸리는 작업(번역)을 해당 pane 위에 겹쳐 보여주는 오버레이.
function createBusy(paneEl) {
  const el = document.createElement('div');
  el.className = 'pdf-busy';
  const spin = document.createElement('div'); spin.className = 'pdf-busy-spin';
  const title = document.createElement('div'); title.className = 'pdf-busy-title';
  const sub = document.createElement('div'); sub.className = 'pdf-busy-sub';
  const barWrap = document.createElement('div'); barWrap.className = 'pdf-busy-bar';
  const bar = document.createElement('i');
  barWrap.appendChild(bar);
  const hint = document.createElement('div'); hint.className = 'pdf-busy-hint';
  el.append(spin, title, sub, barWrap, hint);
  el.style.display = 'none';
  paneEl.appendChild(el);

  return (state) => {
    if (!state) { el.style.display = 'none'; return; }
    title.textContent = state.title || '';
    sub.textContent = state.sub || '';
    hint.textContent = state.hint || '';
    const known = typeof state.ratio === 'number';
    barWrap.style.visibility = known ? 'visible' : 'hidden';
    bar.style.width = known ? `${Math.round(Math.min(1, Math.max(0, state.ratio)) * 100)}%` : '0%';
    el.style.display = 'flex';
  };
}

// 문서가 없는 pane에 겹쳐 두는 "URL로 PDF 열기" 입력.
// 다운로드는 main이 하므로 여기서는 URL 문자열을 넘기고 진행/오류 표시만 맡는다.
// 표시·숨김은 CSS(.pdf-pane.loaded .pdf-url { display:none })가 처리한다 —
// 로드 상태를 JS로 이중 관리하지 않아 열기·닫기·switch 세 경로가 자동으로 일관된다.
function createUrlPanel(paneEl, submit) {
  const el = document.createElement('div');
  el.className = 'pdf-url';
  const title = document.createElement('div');
  title.className = 'pdf-url-title';
  title.textContent = 'URL로 PDF 열기';
  const row = document.createElement('div');
  row.className = 'pdf-url-row';
  const input = document.createElement('input');
  input.className = 'pdf-url-input';
  input.type = 'text';
  input.spellcheck = false;
  input.placeholder = 'https://example.com/paper.pdf';
  const go = document.createElement('button');
  go.className = 'pdf-url-go';
  go.textContent = '열기';
  go.title = '이미 받아 둔 파일이 있으면 그것을 엽니다 (⌥+클릭 = 서버에서 다시 받기)';
  row.append(input, go);
  const msg = document.createElement('div');
  msg.className = 'pdf-url-msg';
  const hint = document.createElement('div');
  hint.className = 'pdf-url-hint';
  hint.textContent = '파일을 끌어다 놓거나 Open Left로 열 수도 있습니다 · ⌥+열기 = 다시 받기';
  el.append(title, row, msg, hint);
  paneEl.appendChild(el);

  let pending = false;
  // force=true면 이미 받아 둔 파일을 무시하고 서버에서 새로 받는다(⌥+클릭).
  // 기본은 재사용 — 같은 URL을 다시 열 때마다 받으면 사본이 쌓이고 번역본까지 어긋난다.
  async function run(force = false) {
    if (pending) return; // 중복 제출 방지 (Enter 연타 / 버튼 더블클릭)
    const url = input.value.trim();
    if (!url) { input.focus(); return; }
    pending = true;
    msg.textContent = '';
    input.disabled = go.disabled = true;
    try {
      await submit(url, { force });
      input.value = ''; // 성공했을 때만 비운다 — 실패하면 고쳐서 다시 시도할 수 있게 남긴다
    } catch (e) {
      msg.textContent = e?.message || String(e);
    } finally {
      pending = false;
      input.disabled = go.disabled = false;
    }
  }
  go.addEventListener('click', (e) => run(e.altKey));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); run(e.altKey); }
    else if (e.key === 'Escape') { e.preventDefault(); input.value = ''; msg.textContent = ''; }
  });
  input.addEventListener('input', () => { msg.textContent = ''; }); // 고쳐 쓰는 중에 옛 오류가 남지 않게
  return { el, focus: () => input.focus(), reset: () => { msg.textContent = ''; } };
}

export function createDualView(hostEl) {
  const other = (s) => (s === 'left' ? 'right' : 'left');
  const SIDES = ['left', 'right'];
  const viewers = {};
  const panes = {};
  const busy = {};
  const marks = {};
  // 목차(TOC)는 pane 안에 두지 않는다 — 앱 전체에 하나뿐이고, 왼쪽 탐색기의 TOC 탭이 받아 간다
  // (navigator.js). 탐색기와 같은 열을 쓰므로 목차를 열고 닫아도 두 pane의 폭은 변하지 않는다.
  const outlineEl = document.createElement('div');
  outlineEl.className = 'pdf-outline';
  // 두 pane을 감싸는 열. 요약 패널이 #pdfview의 형제로 들어와도 `.pdf-pane:last-child`
  // (= 오른쪽 pane을 가려내는 선택자)가 깨지지 않도록 격리하는 것이 목적이다.
  const panesWrap = document.createElement('div');
  panesWrap.className = 'pdf-panes';
  hostEl.appendChild(panesWrap);
  // URL 입력은 왼쪽 pane에만 둔다(요구사항). 배열 하나만 늘리면 오른쪽에도 그대로 생긴다.
  const URL_SIDES = ['left'];
  const urlPanels = {};
  const urlCbs = [];
  // 마커는 side가 아니라 "문서"에 묶는다 → switch 해도 마커가 문서를 따라간다.
  const markerStore = new Map(); // 문서경로 -> 마커[]
  for (const side of SIDES) {
    const pane = document.createElement('div');
    pane.className = 'pdf-pane';
    pane.dataset.side = side;
    panesWrap.appendChild(pane);
    panes[side] = pane;
    const viewerHost = document.createElement('div');
    viewerHost.className = 'pdf-viewer-host';
    pane.appendChild(viewerHost);
    const closeBtn = document.createElement('button');
    closeBtn.className = 'pdf-close';
    closeBtn.title = '이 문서 닫기';
    closeBtn.textContent = '✕';
    pane.appendChild(closeBtn);
    viewers[side] = createPdfViewer(viewerHost);
    marks[side] = createMarkerLayer(viewers[side], markerStore);
    busy[side] = createBusy(pane); // 뷰어 뒤에 붙여 위에 겹치게
    if (URL_SIDES.includes(side)) urlPanels[side] = createUrlPanel(pane, (url, opts) => openUrl(side, url, opts));
  }

  let syncEnabled = true;
  let syncing = false;
  const alignedScroll = { left: null, right: null };
  let fitWidth = true; // 최초 로드가 page-width라 켜진 상태로 시작
  let outlineOpen = false;
  // 한 쪽 보기(pdf.js ScrollMode.PAGE). 스크롤 비율 동기는 "같은 페이지 안"에서만 뜻이 있으므로
  // 이 모드에서는 페이지 번호도 따로 맞춘다(아래 onPageChange). holdPageSync는 우리가 양쪽을
  // 직접 옮기는 동안 그 맞춤이 끼어들지 않게 하는 잠금이다.
  let pageMode = false;
  let holdPageSync = false;
  const loaded = { left: false, right: false };
  const stateCbs = [];
  // "최근 프로젝트"는 앱에 하나 — 첫 URL 패널 안에 두고, 열린 문서가 하나도 없을 때만 켠다.
  // (읽기·번역 중 한쪽 pane만 빈 경우에는 보이지 않는다.)
  const recents = createRecentProjects(urlPanels[URL_SIDES[0]].el);
  const syncRecents = () => recents.setActive(!loaded.left && !loaded.right);
  syncRecents();

  // 보기 형태(요약형)에서 오른쪽 pane을 CSS로 숨기면 clientHeight/clientWidth가 0이 된다.
  // 그 상태로 비율 스크롤 동기나 page-width 계산을 돌리면 0으로 나눈 값이 흘러들어가므로,
  // 숨은 pane은 계산에서 아예 빼고 다시 드러나는 순간 재계산한다.
  const hidden = { left: false, right: false };
  const isVisible = (s) => loaded[s] && !hidden[s];
  const loadedSides = () => SIDES.filter((s) => loaded[s]);
  const visibleSides = () => SIDES.filter(isVisible);
  const bothVisible = () => isVisible('left') && isVisible('right');
  // 대조의 상하 배치. 두 pane이 모두 드러난 형태(대조)에서만 실제로 쌓인다(CSS도 같은 조건).
  let stacked = false;
  const stackedActive = () => stacked && !hidden.left && !hidden.right;
  // 배율은 반드시 "로드된" 쪽에서 읽는다 — 빈 뷰어의 기본 배율을 집으면 엉뚱한 값이 된다.
  const baseScale = () => {
    const s = visibleSides()[0] || loadedSides()[0];
    return (s && viewers[s].getScale()) || 1;
  };

  function emit() {
    syncRecents(); // 상태가 그대로면 아무 일도 하지 않는다
    const st = {
      sync: syncEnabled,
      syncInterval: syncIntervalMs,
      fit: fitWidth,
      loaded: { ...loaded },
      left: { page: viewers.left.currentPage(), count: viewers.left.pageCount() },
      right: { page: viewers.right.currentPage(), count: viewers.right.pageCount() },
      scale: baseScale(),
      canBack: hist.back.length > 0,
      canForward: hist.fwd.length > 0,
      outline: outlineOpen,
      pageMode,
      active: lastActiveSide,
      visible: { left: isVisible('left'), right: isVisible('right') },
    };
    stateCbs.forEach((cb) => cb(st));
  }

  const clampPage = (side, n) => Math.max(1, Math.min(viewers[side].pageCount() || 1, n));
  // 반대편을 같은 번호(그 문서의 쪽수 안으로 자른 값)로 옮긴다. 옮겼으면 true.
  function pageFollow(fromSide, n) {
    const to = other(fromSide);
    if (!loaded[fromSide] || !loaded[to]) return false;
    const target = clampPage(to, n);
    if (viewers[to].currentPage() === target) return false;
    holdPageSync = true;
    try { viewers[to].scrollToPage(target); } finally { holdPageSync = false; }
    return true;
  }
  // 한 쪽 보기에서 한 문서의 페이지가 바뀌면 반대편도 같은 번호로 옮긴다(Sync ON일 때).
  // 숨은 pane도 함께 옮겨 둔다 — 원문/번역을 전환했을 때 읽던 쪽이 그대로 이어지게.
  // 자동 동기 간격이 있으면 바로 옮기지 않고 그 간격에 맞춰 따라가게 맡긴다.
  function followPage(fromSide, n) {
    if (!pageMode || !syncEnabled || syncing || holdPageSync) return;
    if (syncIntervalMs > 0) {
      if (loaded.left && loaded.right && !isSwapEcho(fromSide, n)) noteMovement(fromSide);
      return;
    }
    pageFollow(fromSide, n);
  }

  // ===== 자동 동기 간격 · 수동 동기 =====
  // syncIntervalMs 0 = 실시간(기존 동작). 양수면 사용자가 움직인 pane을 기억해 두었다가 간격마다
  // 한 번만 반대편을 맞춘다: 쉬다가 움직이면 곧바로 한 번(leading), 계속 움직이면 간격이 찰 때
  // 마지막 위치로 한 번(trailing). 타이머는 밀린 움직임이 있을 때만 하나 존재한다 — 뷰 전체에
  // 하나뿐이고 문서·표시·보기 방식·Sync가 바뀌면 버리므로 탭 사이로 새지 않는다.
  let syncIntervalMs = 0;
  let pendingSide = null; // 아직 반대편에 전하지 않은, 가장 최근에 사용자가 움직인 pane
  let syncTimer = 0; // trailing 타이머
  let syncQueued = false; // leading 마이크로태스크가 걸려 있는가
  let lastSyncAt = -Infinity;
  // 우리가 옮긴 pane의 메아리는 "옮겨 놓은 좌표"(alignedScroll)로만 걸러 낸다 — 시간으로 통째로
  // 막으면 맞춘 직후 반대편을 되돌려 움직인 진짜 입력까지 삼킨다.
  // 예외는 한 쪽 보기에서 반대편의 쪽을 실제로 갈아 끼웠을 때뿐이다: 그 쪽에서 좌표가 다른
  // 스크롤·쪽 이벤트가 뒤늦게 올 수 있으므로(다시 재는 배치 등) "그 쪽 번호에 머무는 동안"만
  // 두세 프레임 걸러 낸다. 사용자가 다른 쪽으로 넘기면 곧바로 풀린다.
  const SWAP_ECHO_MS = 100;
  const swapEcho = { left: null, right: null }; // { page, until }
  function isSwapEcho(side, page) {
    const echo = swapEcho[side];
    if (!echo) return false;
    if (pageMode && echo.page === page && performance.now() < echo.until) return true;
    swapEcho[side] = null;
    return false;
  }

  // 밀린 움직임을 버린다. 이미 걸린 leading 마이크로태스크는 pendingSide가 비어 그냥 끝나고,
  // 그 전에 새 움직임이 오면 그것만 전한다. alignedScroll은 지우지 않는다 — 아직 오지 않은
  // 메아리가 사용자 입력으로 둔갑한다. swapEcho도 같은 이유로 두며, 시한이 지나면 스스로 풀린다.
  function cancelPendingSync() {
    pendingSide = null;
    if (syncTimer) { clearTimeout(syncTimer); syncTimer = 0; }
  }

  // fromSide의 지금 위치로 반대편을 한 번 맞춘다. 한 쪽 보기: 같은 쪽 번호 → 쪽 안의 스크롤.
  // 연속 스크롤: 기존 비율 대응 그대로. 무언가 맞출 수 있었으면 true.
  function syncOnce(fromSide) {
    const to = other(fromSide);
    if (!loaded[fromSide] || !loaded[to]) return false;
    const both = bothVisible();
    if (!pageMode && !both) return false;
    if (pageMode && pageFollow(fromSide, viewers[fromSide].currentPage())) {
      swapEcho[to] = { page: viewers[to].currentPage(), until: performance.now() + SWAP_ECHO_MS };
    }
    if (both) align(fromSide);
    return true;
  }

  function flushSync() {
    syncTimer = 0;
    syncQueued = false;
    const side = pendingSide;
    pendingSide = null;
    // 기다리는 사이 Sync가 꺼졌거나 우리가 양쪽을 직접 옮기는 중이면 낡은 움직임은 버린다.
    if (!side || !syncEnabled || syncIntervalMs <= 0 || syncing || holdPageSync) return;
    if (syncOnce(side)) lastSyncAt = performance.now();
  }

  // 사용자가 side를 움직였다. 입력마다 부르지만 여기서는 레이아웃을 읽지 않는다 — 기억만 한다.
  function noteMovement(side) {
    pendingSide = side; // 가장 최근에 실제로 움직인 쪽이 이긴다
    if (syncTimer || syncQueued) return;
    const wait = lastSyncAt + syncIntervalMs - performance.now();
    if (wait > 0) { syncTimer = setTimeout(flushSync, wait); return; }
    // 바로 맞추되 지금 호출 스택(pdf.js가 쪽을 갈아 끼우는 중일 수 있다)이 끝난 뒤에 한다.
    syncQueued = true;
    queueMicrotask(flushSync);
  }

  // 0 = 실시간, 양수(ms) = 그 간격으로 따라가기. 적용된 값을 돌려준다.
  function setSyncInterval(ms) {
    const n = Number(ms);
    const next = Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    if (next === syncIntervalMs) return syncIntervalMs;
    // 밀려 있던 움직임은 버리지 않고 지금 전한다 — 간격을 바꾼 순간 두 문서가 어긋난 채 남지 않게.
    const side = pendingSide;
    cancelPendingSync();
    syncIntervalMs = next;
    lastSyncAt = -Infinity;
    if (side && syncEnabled && !syncing && !holdPageSync) syncOnce(side);
    emit();
    return syncIntervalMs;
  }

  // 수동 동기 한 번. Sync가 꺼져 있어도 동작하고 Sync 상태·간격은 건드리지 않는다.
  // fromSide: 'left' | 'right'면 그쪽이 기준, 아니면 마지막으로 만진 보이는 pane.
  // 두 문서가 모두 열려 화면에 보일 때만 맞춘다 — 맞췄으면 true.
  function syncNow(fromSide) {
    if (!bothVisible() || syncing || holdPageSync) return false;
    const from = SIDES.includes(fromSide) ? fromSide : lastActiveSide;
    cancelPendingSync(); // 기다리던 자동 동기가 방금 맞춘 것을 되돌리지 않게
    if (!syncOnce(from)) return false;
    lastSyncAt = performance.now();
    emit();
    return true;
  }

  function align(fromSide) {
    const from = viewers[fromSide].el;
    const toSide = other(fromSide);
    const to = viewers[toSide].el;
    to.scrollTop = syncTargetTop(from, to);
    to.scrollLeft = syncTargetLeft(from, to); // 확대 시 생긴 가로 스크롤도 함께 맞춘다
    // 브라우저가 나중에 전달하는 이 스크롤 이벤트를 새 사용자 입력으로 되돌려 보내지 않는다.
    alignedScroll[toSide] = { top: to.scrollTop, left: to.scrollLeft };
  }

  // from: 위치의 기준이 되는 쪽. 방금 드러난 pane이 계속 보이던 pane을 끌고 가지 않게 할 때 넘긴다.
  function realign(from = 'left') {
    if (syncEnabled && bothVisible()) requestAnimationFrame(() => align(from));
  }

  function onScroll(fromSide) {
    // 메아리 판정이 먼저다 — Sync가 꺼져 있거나 맞추는 중이어도 기대 좌표는 여기서 소비해야
    // 낡은 값이 남아 나중의 진짜 움직임을 삼키지 않는다. 기대 좌표가 있을 때만 위치를 읽는다.
    const expected = alignedScroll[fromSide];
    if (expected) {
      alignedScroll[fromSide] = null;
      const from = viewers[fromSide].el;
      if (Math.abs(from.scrollTop - expected.top) < 2
          && Math.abs(from.scrollLeft - expected.left) < 2) return;
    }
    if (!syncEnabled || syncing) return;
    if (!bothVisible()) return;
    // 방금 우리가 쪽을 갈아 끼운 pane의 뒤늦은 이벤트(한 쪽 보기에서만 생긴다)
    if (pageMode && isSwapEcho(fromSide, viewers[fromSide].currentPage())) return;
    if (syncIntervalMs > 0) { noteMovement(fromSide); return; }
    syncing = true;
    align(fromSide);
    requestAnimationFrame(() => { syncing = false; });
  }

  // Sync OFF일 때 side 없이 zoom()이 호출되면(버튼·키보드) 이 side를 대상으로 삼는다.
  // pane에 마우스가 들어오거나 휠/클릭하면 갱신된다 — 기본값은 'left'.
  let lastActiveSide = 'left';

  for (const side of SIDES) {
    // 활성 pane이 바뀌면 알린다 — Sync OFF에서 "지금 보는 쪽 번호"(페이지 입력·쪽 메모)가 따라가야 한다.
    const activate = () => { if (lastActiveSide !== side) { lastActiveSide = side; emit(); } };
    panes[side].addEventListener('mouseenter', activate);
    panes[side].addEventListener('pointerdown', activate);
    viewers[side].el.addEventListener('scroll', () => onScroll(side));
    viewers[side].onPageChange((n) => {
      followPage(side, n);
      emit();
      // 상하 배치의 한 쪽 보기: 쪽마다 크기가 다를 수 있으므로 넘긴 쪽에 맞춰 다시 잰다.
      if (pageMode && stackedActive()) scheduleLayout();
    });
    // Ctrl(또는 trackpad 핀치) + 휠 → 줌. 브라우저 기본 페이지 줌 차단 위해 passive:false + preventDefault.
    viewers[side].el.addEventListener('wheel', (e) => {
      if (!e.ctrlKey) { onPageWheel(side, e); return; }
      e.preventDefault();
      lastActiveSide = side;
      zoom(e.deltaY < 0 ? 1 : -1, side);
    }, { passive: false });
  }

  // ===== 링크 이동 히스토리 =====
  // 문서 내부 링크로 튄 "직전" 스크롤 위치를 양쪽 다 기록해 두고, 뒤/앞으로 되돌린다.
  // 양쪽을 함께 기록하는 이유: Sync가 꺼져 있으면 두 pane의 위치가 서로 다르기 때문.
  const hist = { back: [], fwd: [] };
  const HIST_MAX = 50;
  // 한 쪽 보기에서는 scrollTop이 "그 페이지 안"의 위치일 뿐이라 페이지 번호도 함께 기록한다.
  const snapshot = () => ({
    left: viewers.left.el.scrollTop, right: viewers.right.el.scrollTop,
    pageMode, pages: { left: viewers.left.currentPage(), right: viewers.right.currentPage() },
  });

  function restore(pos) {
    cancelPendingSync();
    syncing = true; // 양쪽을 직접 되돌리므로 스크롤 동기가 끼어들지 않게 한다
    // 기록한 뒤 보기 방식이 바뀌었으면 scrollTop은 뜻을 잃는다 → 페이지 단위로만 되돌린다.
    const byPage = pageMode || !!pos.pageMode;
    for (const side of SIDES) {
      if (byPage && loaded[side] && pos.pages?.[side]) viewers[side].scrollToPage(clampPage(side, pos.pages[side]));
      if (!!pos.pageMode === pageMode) viewers[side].el.scrollTop = pos[side];
    }
    requestAnimationFrame(() => { syncing = false; emit(); });
  }

  for (const side of SIDES) {
    viewers[side].onLinkNav(() => {
      const snap = snapshot();
      const last = hist.back[hist.back.length - 1];
      // goToDestination이 내부에서 goToPage를 거치면 콜백이 연달아 두 번 온다
      // (스크롤 전이라 두 스냅샷이 동일) → 같은 위치는 한 번만 쌓는다.
      if (last && last.left === snap.left && last.right === snap.right
          && last.pages?.left === snap.pages.left && last.pages?.right === snap.pages.right) return;
      hist.back.push(snap);
      if (hist.back.length > HIST_MAX) hist.back.shift();
      hist.fwd.length = 0;
      emit();
    });
  }

  function goBack() {
    if (!hist.back.length) return;
    hist.fwd.push(snapshot());
    restore(hist.back.pop());
    emit();
  }
  function goForward() {
    if (!hist.fwd.length) return;
    hist.back.push(snapshot());
    restore(hist.fwd.pop());
    emit();
  }

  // ===== 문자열 검색 =====
  // 전체/좌측/우측 중 현재 선택한 pane에만 질의를 전달한다.
  let findQuery = '';
  let findScope = 'all';
  const findCounts = { left: null, right: null }; // null = 문서 없음
  const findCbs = [];
  const emitFind = () => findCbs.forEach((cb) => cb({ query: findQuery, scope: findScope, ...findCounts }));
  for (const side of SIDES) viewers[side].onFind((c) => {
    if (!findQuery || !loaded[side] || (findScope !== 'all' && findScope !== side)) return;
    findCounts[side] = c;
    emitFind();
  });

  function find(query, { prev = false, scope = findScope } = {}) {
    const q = query || '';
    const nextScope = ['all', ...SIDES].includes(scope) ? scope : 'all';
    if (!q) {
      findQuery = '';
      findScope = nextScope;
      findCounts.left = findCounts.right = null;
      for (const side of SIDES) viewers[side].findClose();
      emitFind();
      return;
    }
    const sameQuery = q === findQuery;
    const scopeChanged = nextScope !== findScope;
    const previousScope = findScope;
    findQuery = q;
    findScope = nextScope;
    for (const side of SIDES) {
      if (!loaded[side] || (findScope !== 'all' && findScope !== side)) {
        findCounts[side] = null;
        viewers[side].findClose();
      } else {
        const wasActive = previousScope === 'all' || previousScope === side;
        // 전체→한쪽처럼 이미 검색 중인 pane은 그대로 둔다. 새 검색을 걸면
        // pdf.js의 지연 타이머 때문에 바로 누른 '다음'이 첫 결과로 되돌아간다.
        if (sameQuery && scopeChanged && wasActive) continue;
        const again = sameQuery && !scopeChanged;
        if (!again) findCounts[side] = null;
        viewers[side].find(q, { again, immediate: scopeChanged, findPrevious: prev });
      }
    }
    emitFind();
  }

  // page-width는 대입 시점의 컨테이너 너비로만 계산된다 → 창이 바뀌면 다시 대입해야 한다.
  // 상하 배치에서는 Fit이 꺼져 있어도 pane보다 큰 페이지를 줄여야 하므로 그때도 다시 잰다.
  let resizeRaf = 0;
  function scheduleLayout() {
    if (!fitWidth && !stackedActive()) return;
    cancelAnimationFrame(resizeRaf);
    resizeRaf = requestAnimationFrame(() => { if (fitWidth) applyFit(); else recap(); });
  }
  window.addEventListener('resize', scheduleLayout);
  // 옆 패널·전체 화면처럼 창 크기 이벤트 없이 pane 크기만 바뀌는 경우. 페이지는 절대 배치된
  // 컨테이너 안에 있어 배율이 이 상자의 크기를 바꾸지 않으므로 되먹임이 생기지 않는다.
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => { if (stackedActive()) scheduleLayout(); }).observe(panesWrap);
  }

  // ===== 상하 배치의 배율 상한 =====
  // 페이지 하나(테두리·여백 포함)가 pane의 폭과 높이 안에 모두 들어가는 가장 큰 배율.
  // 상하 배치가 아니거나 잴 수 없으면 null — 그때는 상한이 없다.
  function capScale(side) {
    if (!stackedActive() || !isVisible(side)) return null;
    const viewer = viewers[side];
    const el = viewer.el;
    const page = viewer.pageDiv();
    // 연속 스크롤은 쪽마다 크기가 달라도 어느 쪽도 넘지 않게 가장 큰 쪽을 기준으로 한다.
    const base = viewer.pageBaseSize(!pageMode);
    if (!page || !base) return null;
    const px = (v) => Math.max(0, parseFloat(v) || 0); // 음수 여백은 공간을 벌어 주지 않는다
    const ps = getComputedStyle(page);
    const vs = getComputedStyle(page.parentElement);
    const box = el.getBoundingClientRect();
    // 상한을 지키면 가로 스크롤바는 생기지 않는다 → 높이는 스크롤바를 뺀 값이 아니라 상자 높이로 잰다
    // (지금 넘쳐 있어 스크롤바가 보이는 순간에 재도 결과가 흔들리지 않는다). 세로 스크롤바는
    // 여러 쪽을 이어 보는 동안 계속 남으므로 그때만 clientWidth를 쓴다. 가로 여백은 auto라 세지 않는다.
    const keepsVBar = !pageMode && viewer.pageCount() > 1;
    const w = (keepsVBar ? el.clientWidth : Math.floor(box.width))
      - px(ps.borderLeftWidth) - px(ps.borderRightWidth) - px(vs.paddingLeft) - px(vs.paddingRight) - 1;
    const h = Math.floor(box.height)
      - px(ps.borderTopWidth) - px(ps.borderBottomWidth) - px(ps.marginTop) - px(ps.marginBottom)
      - px(vs.paddingTop) - px(vs.paddingBottom) - 1;
    const cap = Math.min(w / base.width, h / base.height);
    return Number.isFinite(cap) && cap > 0 ? Math.max(0.1, cap) : null;
  }
  // 상한을 넘은 쪽만 줄인다(작게 보는 것은 그대로 둔다). 바뀐 것이 있으면 true.
  function enforceCap() {
    let changed = false;
    for (const side of visibleSides()) {
      const cap = capScale(side);
      if (cap && viewers[side].getScale() > cap + 1e-6) { viewers[side].setScale(cap); changed = true; }
    }
    return changed;
  }
  function recap() {
    if (enforceCap()) { realign(); emit(); }
  }
  // Fit: 좌우 배치는 폭 맞춤, 상하 배치는 폭과 높이를 모두 넘지 않는 가장 큰 배율.
  function fitScales(sides = visibleSides()) {
    for (const side of sides) {
      const cap = capScale(side);
      if (cap) viewers[side].setScale(cap);
      else viewers[side].setScaleValue(stackedActive() && isVisible(side) ? 'page-fit' : 'page-width');
    }
  }

  function applyFit(from) {
    // 숨은 pane은 폭이 0이라 page-width가 무의미한 배율을 만든다 → 드러날 때 setPaneVisible이 다시 부른다.
    fitScales();
    realign(from);
    emit();
  }

  // 좌우(false) ↔ 상하(true). 읽던 쪽을 지킨 채 배치만 바꾸고, 새 pane 크기에 배율을 맞춘다.
  function setStacked(on) {
    const next = !!on;
    if (stacked === next) return;
    const pages = { left: viewers.left.currentPage(), right: viewers.right.currentPage() };
    stacked = next;
    cancelPendingSync();
    hostEl.classList.toggle('compare-vertical', stacked);
    syncing = true;
    holdPageSync = true;
    try {
      if (fitWidth) fitScales(); else enforceCap();
      for (const side of loadedSides()) {
        if (viewers[side].currentPage() !== pages[side]) viewers[side].scrollToPage(clampPage(side, pages[side]));
      }
    } finally { holdPageSync = false; }
    requestAnimationFrame(() => { syncing = false; realign(); emit(); });
    emit();
  }

  // 보기 형태 전환에서 pane을 감추거나 되살린다. 표시 자체는 CSS(레이아웃 클래스)가 하고
  // 여기서는 "계산에서 뺀다"는 사실만 관리한다 — 다시 드러날 때 fit을 재계산해야
  // 폭 0으로 굳어 버린 배율이 남지 않는다.
  function setPaneVisible(side, on) {
    setPaneVisibility({ [side]: on });
  }
  function setPaneVisibility(visibility) {
    const sides = SIDES.filter(side => typeof visibility[side] === 'boolean');
    if (sides.every(side => hidden[side] === !visibility[side])) return;
    // 계속 보이던 쪽이 기준이다 — 숨어 있던 pane은 낡은 위치를 들고 드러나므로 그쪽이 따라온다.
    const stays = SIDES.find(side => isVisible(side) && visibility[side] !== false);
    const revealed = sides.filter(side => loaded[side] && hidden[side] && visibility[side]);
    const pages = { left: viewers.left.currentPage(), right: viewers.right.currentPage() };
    for (const side of sides) hidden[side] = !visibility[side];
    cancelPendingSync(); // 표시가 바뀌기 전의 움직임이 새 배치를 끌고 가지 않게
    holdPageSync = true;
    try {
      if (fitWidth) applyFit(stays); else { enforceCap(); realign(stays); refreshVisible(); }
      // 숨은 사이 스크롤 위치를 잃은 pane이 다시 재는 동안 다른 쪽으로 밀렸으면 되돌린다.
      for (const side of revealed) {
        if (viewers[side].currentPage() !== pages[side]) viewers[side].scrollToPage(clampPage(side, pages[side]));
      }
    } finally { holdPageSync = false; }
    emit();
  }
  // 수동 배율에서는 page-width 재대입이 없어 숨은 채 로드된 pane이 드러나도 캔버스가 그려지지
  // 않는다 → 보이는 쪽의 렌더를 직접 깨운다.
  function refreshVisible() {
    for (const side of visibleSides()) viewers[side].refresh();
  }

  async function openSide(side, { bytes, path, sha256, hideOccludedText, isCurrent }) {
    cancelPendingSync(); // 이전 문서(탭)의 움직임을 새 문서에 전하지 않는다
    if (await viewers[side].load(bytes, hideOccludedText ? { path, sha256 } : null, isCurrent) === false) return;
    cancelPendingSync();
    loaded[side] = true;
    hist.back.length = 0; // 뒤로/앞으로 위치는 밀려난 문서의 것이다
    hist.fwd.length = 0;
    syncRecents();
    panes[side].classList.add('loaded'); // ✕ 닫기 버튼은 문서가 로드된 pane에만 보인다
    marks[side].setDoc(path || null); // 재렌더가 이전 문서 마커를 그리지 않도록 동기 갱신
    // fit이 꺼져 있으면 반대편이 쓰던 배율에 맞춘다 (자기 배율을 읽으면 방금 적용된 page-width가 나온다).
    if (fitWidth) applyFit();
    else {
      if (loaded[other(side)]) viewers[side].setScale(viewers[other(side)].getScale());
      enforceCap();
    }
    // 한 쪽 보기에서 새로 연 문서(예: 방금 끝난 번역본)는 읽고 있던 쪽 번호에서 시작한다.
    if (pageMode && syncEnabled && !syncing && loaded[other(side)]) {
      const target = clampPage(side, viewers[other(side)].currentPage());
      if (target > 1) {
        holdPageSync = true;
        try { viewers[side].scrollToPage(target); } finally { holdPageSync = false; }
      }
    }
    if (side === TOC_SIDE) syncOutline(true);
    refind();
    emit();
  }

  // 파일 갱신은 PDF 객체를 새로 파싱하되 읽던 위치와 배율을 되돌린다. 좌우를 모두
  // 교체한 뒤 복원해야 Sync가 한쪽의 초기 위치를 다른 쪽에 전파하지 않는다.
  async function reloadSides(entries) {
    const state = Object.fromEntries(entries.map(({ side }) => {
      const viewer = viewers[side];
      const el = viewer.el;
      const page = viewer.pageDiv();
      return [side, {
        page: viewer.currentPage(), scale: viewer.getScale(), anchor: readAnchor(side),
        vertical: page?.offsetHeight
          ? (el.scrollTop + el.clientHeight / 2 - page.offsetTop) / page.offsetHeight : null,
      }];
    }));
    syncing = true;
    try {
      for (const entry of entries) await openSide(entry.side, entry);
      hist.back.length = 0;
      hist.fwd.length = 0;
    } finally {
      for (const { side } of entries) {
        // 한 쪽 보기에서는 비율 동기가 페이지를 옮겨 주지 않으므로 각자 읽던 쪽을 되찾는다.
        if (!pageMode && syncEnabled && side !== 'left' && loaded.left) continue;
        const viewer = viewers[side];
        const saved = state[side];
        if (!fitWidth && Number.isFinite(saved.scale)) viewer.setScale(saved.scale);
        viewer.scrollToPage(Math.max(1, Math.min(viewer.pageCount() || 1, saved.page)));
      }
      // 숨겨진 창에서는 RAF가 정지할 수 있으므로 제한 시간 뒤에도 복원을 끝낸다.
      await new Promise(resolve => {
        let done = false;
        const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
        const timer = setTimeout(finish, 250);
        requestAnimationFrame(() => requestAnimationFrame(finish));
      });
      for (const { side } of entries) {
        if (syncEnabled && side !== 'left' && loaded.left) continue;
        const viewer = viewers[side];
        const saved = state[side];
        const page = viewer.pageDiv();
        if (page?.offsetHeight && Number.isFinite(saved.vertical)) {
          viewer.el.scrollTop = page.offsetTop + saved.vertical * page.offsetHeight - viewer.el.clientHeight / 2;
        }
        applyAnchor(side, saved.anchor);
      }
      if (syncEnabled && bothVisible()) align('left');
      syncing = false;
      emit();
    }
  }

  // 등록된 핸들러(app.js)가 다운로드(main IPC)와 열기를 맡는다. 진행 중에는 번역과 같은
  // busy 오버레이로 pane을 덮어 상태를 알리고, 오류는 그대로 던져 URL 패널이 표시하게 둔다.
  async function openUrl(side, url, opts) {
    if (!urlCbs.length) throw new Error('URL 열기 준비가 되지 않았습니다');
    busy[side]({ title: 'PDF 다운로드 중…', sub: url, hint: '받는 즉시 이 화면에 표시됩니다' });
    try {
      for (const cb of urlCbs) await cb(side, url, opts);
    } finally {
      busy[side](null);
    }
  }

  function setSync(on) {
    syncEnabled = on;
    cancelPendingSync();
    // 기준은 보이는 문서다 — 숨은 pane의 쪽 번호가 읽고 있는 문서를 옮기지 않게 한다.
    const from = visibleSides()[0] || 'left';
    // 켜는 순간의 맞춤은 자동 동기 간격과 무관하게 바로 한다.
    if (on && pageMode && !syncing && !holdPageSync) pageFollow(from, viewers[from].currentPage());
    if (on && bothVisible()) align('left');
    emit();
  }

  // ===== 연속 스크롤 ↔ 한 쪽 보기 =====
  // 전환은 pdf.js가 현재 페이지와 배율을 지킨 채 처리한다. 여기서는 양쪽 뷰어를 함께 바꾸고,
  // 스크롤바 유무로 달라진 폭에 맞춰 page-width를 다시 계산한다.
  function setPageMode(on) {
    const next = !!on;
    if (pageMode === next) return;
    const pages = { left: viewers.left.currentPage(), right: viewers.right.currentPage() };
    pageMode = next;
    cancelPendingSync();
    hostEl.classList.toggle('page-mode', pageMode);
    syncing = true;
    holdPageSync = true;
    try {
      for (const side of SIDES) {
        viewers[side].setPageMode(pageMode);
        if (loaded[side] && viewers[side].currentPage() !== pages[side]) viewers[side].scrollToPage(clampPage(side, pages[side]));
      }
    } finally { holdPageSync = false; }
    requestAnimationFrame(() => {
      syncing = false;
      if (fitWidth) applyFit(); else { enforceCap(); realign(); emit(); }
    });
    emit();
  }

  // 이전/다음 쪽. 기준은 마지막으로 만진 보이는 pane이고, Sync가 켜져 있으면 양쪽이 함께 넘어간다.
  // toEnd=true면 도착한 쪽의 맨 아래를 보여 준다(휠로 위로 넘길 때 읽던 흐름이 이어지게).
  function stepPage(delta, side, { toEnd = false } = {}) {
    const base = [side, lastActiveSide, ...visibleSides()].find((s) => s && isVisible(s)) || loadedSides()[0];
    if (!base) return false;
    const n = viewers[base].currentPage() + delta;
    if (n < 1 || n > viewers[base].pageCount()) return false;
    // 자동 동기 간격이 있으면 기준 문서만 바로 넘기고, 반대편은 그 간격에 맞춰 따라온다.
    const delayed = syncEnabled && syncIntervalMs > 0;
    const targets = syncEnabled && !delayed ? loadedSides() : [base];
    holdPageSync = true;
    try {
      for (const s of targets) viewers[s].scrollToPage(clampPage(s, n));
    } finally { holdPageSync = false; }
    if (delayed && loaded[other(base)]) noteMovement(base);
    if (toEnd) {
      requestAnimationFrame(() => {
        for (const s of targets) if (isVisible(s)) viewers[s].el.scrollTop = viewers[s].el.scrollHeight;
      });
    }
    emit();
    return true;
  }

  // 한 쪽 보기에서는 스크롤이 페이지 끝에서 멈춘다. 끝에 닿은 채 같은 방향으로 더 굴리면
  // 다음/이전 쪽으로 넘긴다. 트랙패드 관성이 여러 쪽을 한꺼번에 넘기지 않도록 넘긴 직후에는 잠시 잠근다.
  let wheelAcc = 0;
  let wheelAt = 0;
  let wheelLock = 0;
  function onPageWheel(side, e) {
    if (!pageMode || !loaded[side] || e.shiftKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    const now = performance.now();
    if (now < wheelLock) { e.preventDefault(); return; }
    const el = viewers[side].el;
    const down = e.deltaY > 0;
    const atEdge = down ? el.scrollTop + el.clientHeight >= el.scrollHeight - 2 : el.scrollTop <= 1;
    if (!atEdge) { wheelAcc = 0; return; }
    if (now - wheelAt > 250 || Math.sign(wheelAcc) !== Math.sign(e.deltaY)) wheelAcc = 0;
    wheelAt = now;
    wheelAcc += e.deltaY;
    if (Math.abs(wheelAcc) < 80) return;
    wheelAcc = 0;
    lastActiveSide = side;
    if (!stepPage(down ? 1 : -1, side, { toEnd: !down })) return;
    e.preventDefault();
    wheelLock = now + 700;
  }

  function setFit(on) {
    fitWidth = on;
    if (on) applyFit(); else emit();
  }

  // 저장해 둔 배율을 되살린다(프로젝트 다시 열기). 사용자가 직접 정했던 배율이므로 fit은 꺼진다.
  function setZoom(scale) {
    if (!Number.isFinite(scale) || scale <= 0) return;
    fitWidth = false;
    const wanted = Math.max(0.25, Math.min(5, scale));
    for (const s of loadedSides()) {
      const cap = capScale(s); // 상하 배치에서는 저장된 배율이 커도 pane 안에 들어오게 한다
      viewers[s].setScale(cap ? Math.min(wanted, cap) : wanted);
    }
    realign();
    emit();
  }

  // side 생략 시(버튼·키보드) lastActiveSide를 대상으로 삼는다.
  // Sync ON  → 기존처럼 로드된 양쪽 모두. side 인자는 무시된다.
  // Sync OFF → 지정된(또는 lastActiveSide) 한쪽만.
  // 각 side는 항상 "자기" 현재 배율에서 한 스텝 움직인다 — Sync OFF에서 각자 줌한 뒤 다시
  // Sync를 켠 경우처럼 두 배율이 이미 달랐어도, 이 함수가 그걸 하나로 맞추지는 않는다.
  function zoom(delta, side) {
    const wasFit = fitWidth;
    fitWidth = false; // 사용자가 배율을 직접 정했으므로 fit 해제 (전역 상태)
    const targets = syncEnabled ? loadedSides() : [side || lastActiveSide].filter((s) => loaded[s]);
    if (!targets.length) return;

    const factor = delta > 0 ? 1.1 : 1 / 1.1;
    const next = {};
    for (const s of targets) {
      next[s] = Math.max(0.25, Math.min(5, viewers[s].getScale() * factor));
      // 상하 배치: pane을 넘는 확대는 상한에서 멈춘다(축소는 자유롭다).
      const cap = capScale(s);
      if (cap) next[s] = Math.min(next[s], cap);
    }
    if (targets.every((s) => Math.abs(next[s] - viewers[s].getScale()) < 1e-6)) { // 전부 경계라 변화 없음
      // 상하 배치의 Fit은 이미 상한이다 — 더 키울 수 없는 확대가 Fit만 조용히 끄지 않게 한다.
      if (stackedActive()) fitWidth = wasFit;
      return;
    }

    // 가로 중앙 기준 확대/축소 (readAnchor/applyAnchor 주석 참고).
    const anchor = {};
    for (const s of targets) anchor[s] = readAnchor(s);

    for (const s of targets) viewers[s].setScale(next[s]);

    for (const s of targets) applyAnchor(s, anchor[s]);
    realign();
    emit();
  }

  // ===== 가로 위치 기억/복원 =====
  // 배율이나 문서가 바뀌면 컨테이너 스크롤 좌표는 의미를 잃는다: 페이지가 컨테이너보다 넓어지는
  // 순간 .pdfViewer .page의 margin:auto가 0으로 접혀 페이지가 왼쪽에 붙고, 좁을 땐 가운데 정렬돼
  // 원점이 움직인다. 그래서 "페이지 안에서의 위치(0~1)"로 기억한다 — 줌과 좌우 교체가 함께 쓴다.
  function readAnchor(side) {
    const el = viewers[side].el;
    const page = viewers[side].pageDiv();
    if (!page?.offsetWidth) return null;
    return (el.scrollLeft + el.clientWidth / 2 - page.offsetLeft) / page.offsetWidth;
  }
  function applyAnchor(side, a) {
    if (a === null || a === undefined) return;
    const el = viewers[side].el;
    const page = viewers[side].pageDiv();
    if (!page?.offsetWidth) return;
    // 범위를 벗어난 값은 브라우저가 [0, 최대] 로 알아서 클램프한다.
    el.scrollLeft = page.offsetLeft + a * page.offsetWidth - el.clientWidth / 2;
  }

  // only를 주면 그 문서가 기준이다: Sync가 꺼져 있으면 그쪽만, 켜져 있으면 예전처럼 양쪽을 옮긴다.
  function gotoPage(n, only) {
    cancelPendingSync(); // 명시적인 이동이 우선이다 — 밀려 있던 자동 동기가 되돌리지 않게
    const targets = only && !syncEnabled && loaded[only] ? [only] : loadedSides();
    for (const side of targets) {
      const cnt = viewers[side].pageCount() || 1;
      viewers[side].scrollToPage(Math.max(1, Math.min(cnt, n)));
    }
    emit();
  }

  // 한쪽 문서를 닫는다. switch와 달리 더는 참조가 없으므로 워커·메모리를 해제한다.
  // pdf.js v6의 PDFDocumentProxy에는 destroy가 없다 → loadingTask.destroy()로 워커까지 정리한다.
  async function closeSide(side) {
    if (!loaded[side]) return;
    cancelPendingSync();
    const prev = await viewers[side].setDoc(null);
    prev?.loadingTask?.destroy();
    loaded[side] = false;
    cancelPendingSync();
    marks[side].setDoc(null);
    panes[side].classList.remove('loaded');
    // 목차는 TOC_SIDE 문서의 것이다 — 그 문서를 닫으면 보여줄 목차가 없다(반대편을 닫는 것은 무관).
    if (side === TOC_SIDE) syncOutline(true);
    hist.back.length = 0; // 히스토리 위치는 문서 기준이라 무효 (switch와 동일)
    hist.fwd.length = 0;
    urlPanels[side]?.reset(); // 다시 드러나는 URL 패널에 지난 오류가 남지 않게
    refind();
    emit();
  }

  // 좌우 교체 — 파싱된 문서 객체만 맞바꾼다(재파싱 없음). 한쪽만 열려 있으면 반대편으로 옮긴다.
  async function switchSides() {
    // 문서를 맞바꾸는 동안에는 한 쪽 보기의 페이지 맞춤이 끼어들면 안 된다 — 각 문서는 자기가
    // 읽히던 쪽 번호를 들고 반대편으로 건너간다.
    cancelPendingSync();
    holdPageSync = true;
    try { await swapDocs(); } finally { holdPageSync = false; cancelPendingSync(); }
  }
  async function swapDocs() {
    const pages = { left: viewers.left.currentPage(), right: viewers.right.currentPage() };
    const docs = { left: viewers.left.getDoc(), right: viewers.right.getDoc() };
    // setDocument가 배율을 초기화하므로 교체 전에 "양쪽 각각의" 배율을 읽어둔다.
    // 문서가 좌우로 맞바뀌므로 배율도 그 문서를 따라간다 — Sync OFF로 두 배율이 서로
    // 달랐어도 여기서 하나로 합치지 않는다.
    const scales = fitWidth ? null : { left: viewers.left.getScale(), right: viewers.right.getScale() };
    // 가로 위치도 배율처럼 문서를 따라가야 한다. 안 그러면 확대해서 가운데를 보고 있다가
    // 교체하는 순간 새 pane의 scrollLeft가 0이라 페이지 왼쪽 끝에 붙어 나타난다.
    const anchors = { left: readAnchor('left'), right: readAnchor('right') };
    if (!docs.left && !docs.right) return;

    const keys = { left: marks.left.getDoc(), right: marks.right.getDoc() };
    await viewers.left.setDoc(docs.right);
    await viewers.right.setDoc(docs.left);
    loaded.left = !!docs.right;
    loaded.right = !!docs.left;
    for (const s of SIDES) panes[s].classList.toggle('loaded', loaded[s]); // ✕ 버튼도 문서를 따라간다
    marks.left.setDoc(keys.right); // 마커도 문서를 따라 반대편으로
    marks.right.setDoc(keys.left);

    if (fitWidth) {
      fitScales(loadedSides());
    } else {
      // 원래 left 문서(이제 right에 있음)는 scales.left를, 원래 right 문서(이제 left)는
      // scales.right를 그대로 물려받는다 — 배율이 side가 아니라 문서를 따라간다.
      if (loaded.left) viewers.left.setScale(scales.right);
      if (loaded.right) viewers.right.setScale(scales.left);
      enforceCap();
    }

    for (const side of loadedSides()) {
      const p = pages[other(side)];
      if (p > 1) viewers[side].scrollToPage(Math.min(viewers[side].pageCount() || 1, p));
      // 세로 위치를 잡은 뒤에 가로를 복원한다 — 순서가 바뀌면 scrollToPage가 가로를 되돌린다.
      applyAnchor(side, anchors[other(side)]);
    }
    hist.back.length = 0; // 문서가 바뀌었으므로 링크 히스토리는 무효
    hist.fwd.length = 0;
    syncOutline(true); // 좌우를 바꾸면 TOC_SIDE에 놓인 문서가 달라진다 → 목차도 새 문서의 것으로 갈아 끼운다.
    refind();
    realign();
    emit();
  }

  // 문서가 교체되면 findController가 초기화된다 → 활성 질의가 있으면 다시 건다.
  function refind() {
    if (!findQuery) return;
    const q = findQuery;
    findQuery = '';
    find(q, { scope: findScope });
  }

  // ===== 마커 (형광펜/밑줄) =====
  // 우클릭 시점에 선택 영역을 "동기적으로" 캡처해 둔다 — 메뉴를 띄우는 동안 선택이 사라질 수 있다.
  let pending = null;

  // 사용자 조작으로 마커가 실제로 바뀌면(추가·삭제, 색상은 새 마커 추가로 취급) 알린다.
  // side가 아니라 "문서 키(경로)"를 넘긴다 → switch로 side가 바뀌어도 저장 대상이 어긋나지 않는다.
  // 복원(setMarkers)은 여기를 거치지 않으므로 불필요한 재저장을 유발하지 않는다.
  const markersChangedCbs = [];
  const markerEditCbs = [];
  function notifyMarkersChanged(side) {
    const key = marks[side].getDoc();
    if (key) markersChangedCbs.forEach((cb) => cb(key));
  }

  function contextInfo(side, clientX, clientY) {
    pending = { side, capture: marks[side].captureSelection(panes[side]), text: window.getSelection()?.toString(), doc: marks[side].getDoc() };
    return {
      hasSelection: !!pending.capture,
      markerId: marks[side].markerAt(clientX, clientY),
      hasDoc: !!loaded[side],
      // 미러 점프 가능: 반대편이 열려 있고, 커서가 렌더된 페이지 위일 때
      canMirror: !!loaded[other(side)] && !!marks[side].locate(clientX, clientY),
    };
  }
  // 우클릭 시점에 잡아 둔 선택의 글과 쪽 범위 — 쪽은 커서 위치가 아니라 선택 영역이 실제로 놓인 쪽에서 읽는다.
  // 문서가 그사이 바뀌었으면 null (다른 문서의 글을 인용하지 않는다).
  function pendingSelection() {
    if (!pending?.capture || pending.doc !== marks[pending.side].getDoc()) return null;
    const pages = [...pending.capture.keys()].sort((a, b) => a - b);
    const text = String(pending.text || '').trim();
    if (!pages.length || !text) return null;
    return { side: pending.side, doc: pending.doc, text, page: pages[0], endPage: pages[pages.length - 1] };
  }
  // 우클릭 메뉴 경로: contextInfo()가 미리 잡아 둔 캡처를 쓴다.
  function addMarker(kind, color) {
    if (!pending?.capture) return markSelection(kind, color);
    const side = pending.side;
    if (pending.doc !== marks[side].getDoc()) return false;
    const text = pending.text;
    const made = marks[side].add(pending.capture, kind, color);
    window.getSelection()?.removeAllRanges();
    pending = null;
    if (made.length) {
      notifyMarkersChanged(side);
      markerEditCbs.forEach(cb => cb(marks[side].getDoc(), { made, text }));
    }
    return true;
  }

  // 단축키 경로: 지금 살아 있는 선택을 그 자리에서 캡처한다. 어느 pane인지도 선택에서 알아낸다.
  function markSelection(kind, color) {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.anchorNode) return false;
    const side = SIDES.find((s) => panes[s].contains(sel.anchorNode));
    if (!side) return false;
    const capture = marks[side].captureSelection(panes[side]);
    if (!capture) return false;
    const text = sel.toString();
    const made = marks[side].add(capture, kind, color);
    sel.removeAllRanges();
    if (made.length) {
      notifyMarkersChanged(side);
      markerEditCbs.forEach(cb => cb(marks[side].getDoc(), { made, text }));
    }
    return true;
  }

  function removeMarker(side, id) {
    if (id && marks[side].remove(id)) {
      notifyMarkersChanged(side);
      markerEditCbs.forEach(cb => cb(marks[side].getDoc(), { removed: id }));
    }
  }

  // ===== 미러 점프 =====
  // Alt+클릭한 지점과 "같은 페이지·같은 위치"로 반대편을 스크롤하고 도착점을 펄스로 표시한다.
  // 좌표 동형성(오버레이 번역)이 전제. 이동 직전 위치는 링크 히스토리에 쌓여 ⌘←로 복귀한다.
  function jumpMirror(side, clientX, clientY) {
    const at = marks[side].locate(clientX, clientY);
    const to = other(side);
    if (!at || !loaded[to]) return false;
    const tv = viewers[to];
    const page = Math.min(tv.pageCount() || 1, at.page);

    hist.back.push(snapshot());
    if (hist.back.length > HIST_MAX) hist.back.shift();
    hist.fwd.length = 0;

    tv.scrollToPage(page);
    // scrollToPage 직후 대상 페이지는 미렌더일 수 있다 → 항상 존재하는 pageDiv 기준으로 보정
    // (textLayer는 화면 밖에서 파괴된다). 1px border 오차는 무시 가능.
    requestAnimationFrame(() => {
      const pd = tv.pageDivOf(page);
      if (pd) {
        tv.el.scrollTop = pd.offsetTop + at.y * pd.offsetHeight - tv.el.clientHeight / 2;
        const pulse = document.createElement('div');
        pulse.className = 'wc-pulse';
        pulse.style.left = `${at.x * 100}%`;
        pulse.style.top = `${at.y * 100}%`;
        pd.appendChild(pulse); // 일회성 — reset()에 지워져도 애니메이션 수명(1.5s)이면 충분
        setTimeout(() => pulse.remove(), 1600);
      }
      emit();
    });
    return true;
  }

  // ===== 학습 패널의 근거 보기 =====
  // 근거로 옮기기 직전의 자리를 쪽 안의 비율로 기억한다 — 그사이 배율이나 pane 폭이 바뀌어도 같은 곳으로 돌아간다.
  function capturePosition(side) {
    if (!isVisible(side)) return null;
    const viewer = viewers[side];
    const page = viewer.currentPage();
    const div = viewer.pageDivOf(page);
    return { page, offset: div?.offsetHeight ? (viewer.el.scrollTop - div.offsetTop) / div.offsetHeight : 0, anchor: readAnchor(side) };
  }
  // 한쪽만 옮긴다. 옮기는 동안의 스크롤·쪽 이벤트가 반대편을 끌고 가지 않게 막는다.
  function moveAlone(side, page, settle) {
    const viewer = viewers[side];
    cancelPendingSync();
    syncing = true;
    holdPageSync = true;
    try {
      viewer.scrollToPage(page);
      const div = viewer.pageDivOf(page);
      if (div) settle(viewer.el, div);
    } finally { holdPageSync = false; }
    requestAnimationFrame(() => { syncing = false; emit(); });
  }
  function restorePosition(side, position) {
    evidenceRun += 1; // 아직 자리를 찾던 근거 이동이 뒤늦게 끼어들지 않게
    evidencePulse?.remove();
    if (!isVisible(side) || !position) return false;
    moveAlone(side, clampPage(side, position.page), (el, div) => {
      el.scrollTop = div.offsetTop + position.offset * div.offsetHeight;
      applyAnchor(side, position.anchor);
    });
    return true;
  }
  let evidenceRun = 0;
  let evidencePulse = null; // 지금 근거의 표시 하나. 다른 근거를 열거나 돌아가면 지운다
  // 근거 쪽을 연다. caption('Figure 5' 등)을 찾으면 그 자리까지 옮긴다. 옮기지 못했으면 null.
  async function showEvidence(side, page, caption) {
    const run = ++evidenceRun;
    evidencePulse?.remove();
    const viewer = viewers[side];
    if (!isVisible(side) || page < 1 || page > viewer.pageCount()) return null;
    const doc = viewer.getDoc();
    const at = caption ? await viewer.locateCaption(page, caption).catch(() => null) : null;
    if (run !== evidenceRun || !isVisible(side) || viewer.getDoc() !== doc) return null;
    moveAlone(side, page, (el, div) => {
      if (!at) return;
      // 그림은 캡션 위에 있으므로 캡션을 화면 아래쪽에, 표는 가운데에 둔다.
      const rest = caption.startsWith('Figure') ? 0.82 : 0.5;
      el.scrollTop = pagePointTop(div, el.clientHeight, at.y, rest);
      const pulse = evidencePulse = document.createElement('div');
      pulse.className = 'wc-pulse';
      pulse.style.left = `${at.x * 100}%`;
      pulse.style.top = `${at.y * 100}%`;
      div.appendChild(pulse);
      setTimeout(() => pulse.remove(), 1600);
    });
    return { located: !!at };
  }

  // ===== 목차 (TOC) =====
  // 목차는 하나뿐이고 언제나 TOC_SIDE 문서의 것이다. 항목을 누르면 그 문서로 이동하므로
  // renderOutlineItems에도 같은 side를 넘긴다 — 여기서 side가 갈리면 "왼쪽 목차를 눌렀는데
  // 오른쪽이 움직이는" 어긋남이 난다.
  // await 사이에 문서가 바뀔 수 있어 세대 토큰으로 낡은 결과를 버린다(뒤늦게 도착한 옛 문서의
  // 목차가 새 문서 위에 그려지는 것을 막는다).
  let outlineToken = 0;
  let outlineStale = true; // 그려 둔 목차가 지금 TOC_SIDE 문서의 것이 아니다
  function outlineEmpty(text) {
    const d = document.createElement('div');
    d.className = 'toc-empty';
    d.textContent = text;
    outlineEl.appendChild(d);
  }
  async function refreshOutline() {
    const token = ++outlineToken;
    const side = TOC_SIDE;
    outlineStale = false;
    outlineEl.replaceChildren();
    if (!loaded[side]) { outlineEmpty('열린 문서가 없습니다'); return; }
    let items = null;
    try { items = await viewers[side].getOutline(); } catch { /* 목차 없음으로 취급 */ }
    if (token !== outlineToken) return; // 기다리는 사이에 문서가 바뀌었다
    const entries = [];
    if (!items?.length) {
      // 책갈피가 없는 문서(가져온 슬라이드 등)도 쪽 단위로는 이동할 수 있게 한다.
      outlineEmpty('(목차 없음)');
      outlineEl.appendChild(renderPageList(side, entries));
      currentOutline.set(entries, outlinePageNow());
      return;
    }
    outlineEl.appendChild(renderOutlineItems(items, side, entries, null));
    // 목적지 → 쪽 번호는 여기서 한 번만 푼다. 이후 현재 위치 표시는 이 값만 쓴다.
    const pages = await Promise.all(entries.map(e => (e.dest ? viewers[side].destToPage(e.dest) : null)));
    if (token !== outlineToken) return;
    entries.forEach((e, i) => { e.page = pages[i]; });
    currentOutline.set(entries, outlinePageNow()); // 기다리는 사이에 바뀐 쪽까지 반영한다
  }
  // 목차 없는 문서의 쪽 목록. 큰 문서에서 쪽마다 행을 만들지 않도록 행 수에 상한을 두고
  // 넘치면 구간으로 묶는다.
  const PAGE_LIST_MAX = 200;
  function renderPageList(side, entries) {
    const frag = document.createDocumentFragment();
    const count = viewers[side].pageCount();
    const step = Math.max(1, Math.ceil(count / PAGE_LIST_MAX));
    for (let first = 1; first <= count; first += step) {
      const last = Math.min(count, first + step - 1);
      const row = document.createElement('div');
      row.className = 'toc-item';
      const tog = document.createElement('span');
      tog.className = 'toc-toggle';
      const title = document.createElement('span');
      title.className = 'toc-title';
      title.textContent = last > first ? `${first}–${last}쪽` : `${first}쪽`;
      row.append(tog, title);
      const entry = { row, page: first, parent: null, kids: null };
      entries.push(entry);
      row.addEventListener('click', () => { currentOutline.pick(entry); viewers[side].scrollToPage(first); });
      frag.appendChild(row);
    }
    return frag;
  }
  // 목차 표시를 지금 상태에 맞춘다. docChanged: TOC_SIDE의 문서가 바뀌었다(열기·닫기·좌우 교체).
  // 바뀐 문서의 목차는 TOC 탭이 보일 때 한 번만 다시 읽는다 — 탭을 오가는 것만으로는 접어 둔
  // 항목과 스크롤 위치를 잃지 않는다. 낡은 목차는 그 자리에서 비워 옛 문서로 이동하는 일을 막는다.
  function syncOutline(docChanged = false) {
    if (docChanged) {
      outlineStale = true;
      outlineToken++;
      outlineEl.replaceChildren();
      currentOutline.clear();
      outlinePage = 0; // 옛 문서의 쪽 — 새 상태가 오기 전에는 뷰어의 쪽을 쓴다
    }
    hostEl.classList.toggle('outline-open', outlineOpen && loaded[TOC_SIDE]);
    currentOutline.setVisible(outlineOpen);
    if (outlineOpen && outlineStale) refreshOutline();
  }

  // entries: 현재 위치 표시(currentOutline)에 넘길 항목을 문서 순서대로 모은다.
  function renderOutlineItems(items, side, entries, parent) {
    const frag = document.createDocumentFragment();
    for (const it of items) {
      const entry = { row: null, dest: it.dest || null, page: null, parent, kids: null };
      entries.push(entry);
      const row = document.createElement('div');
      entry.row = row;
      row.className = 'toc-item';
      const tog = document.createElement('span');
      tog.className = 'toc-toggle';
      const title = document.createElement('span');
      title.className = 'toc-title';
      title.textContent = it.title || '(제목 없음)';
      row.append(tog, title);
      if (it.dest) {
        // goToDestination은 pdfViewer의 몽키패치를 지난다 → 뒤로/앞으로 히스토리 자동 연동
        row.addEventListener('click', () => { currentOutline.pick(entry); viewers[side].goToDest(it.dest); });
      } else {
        // dest 없이 url(외부 링크)/action만 있는 항목도 흔하다 — 보안상 열지 않고 표시만.
        row.classList.add('disabled');
        if (it.url) row.title = '외부 링크: ' + it.url;
      }
      frag.appendChild(row);
      if (it.items?.length) {
        const kids = document.createElement('div');
        kids.className = 'toc-kids';
        entry.kids = kids;
        kids.appendChild(renderOutlineItems(it.items, side, entries, entry));
        frag.appendChild(kids);
        tog.textContent = '▾';
        tog.addEventListener('click', (e) => {
          e.stopPropagation(); // 행 클릭(페이지 이동)과 분리
          tog.textContent = kids.classList.toggle('collapsed') ? '▸' : '▾';
          currentOutline.refresh(); // 접힌 안쪽이 현재 위치면 표시를 보이는 상위 행으로 옮긴다
        });
      }
    }
    return frag;
  }

  // 목차는 어느 쪽 문서의 것을 보여줄지 하나로 정한다(diff 모드의 md TOC와 같은 규칙).
  // 오른쪽은 대조 대상일 뿐 순서대로 읽어 내려가는 문서가 아니다.
  // TOC_SIDE로 이름을 붙여 두는 이유: 네 곳(setOutline/문서 로드/문서 닫기/좌우 교체)이 같은
  // 판단을 되풀이하는데, 한 곳만 고치면 "열었는데 문서를 바꾸니 어긋나는" 상태가 생긴다.
  const TOC_SIDE = 'left';

  // 현재 위치 표시. 쪽의 출처는 앱이 쪽 입력(#pdf-page)에 쓰는 것과 같은 값이다 — 상태(emit)를
  // 받은 app.js가 setOutlinePage로 넘긴다. 왼쪽 뷰어의 쪽 이벤트만 들으면 번역본만 보는 중이거나
  // Sync를 끄고 오른쪽을 읽는 동안 표시가 쪽 입력과 어긋난다. 스크롤마다가 아니라 상태가 바뀔 때만
  // 오고, 같은 쪽이면 currentOutline이 바로 돌아간다. 목차가 가려져 있어도 받아 둔다.
  const currentOutline = createCurrentOutline(outlineEl);
  let outlinePage = 0; // 마지막으로 받은 쪽 — 목차를 비동기로 다시 그린 뒤에도 이 값으로 표시한다
  const outlinePageNow = () => outlinePage || viewers[TOC_SIDE].currentPage();
  function setOutlinePage(n) {
    outlinePage = Number.isInteger(n) && n > 0 ? n : 0;
    if (outlinePage) currentOutline.setPage(outlinePage);
  }

  // on: 탐색기의 TOC 탭이 화면에 보이는가. 목차는 탐색기 열 안에 있어 뷰어 폭을 바꾸지 않으므로
  // 배율도 읽던 자리도 건드리지 않는다.
  function setOutline(on) {
    if (outlineOpen === !!on) return;
    outlineOpen = !!on;
    syncOutline();
    emit();
  }
  // 프로젝트 저장/복원용 — side 기준으로 주고받는다(경로 해석 결과가 달라도 안전).
  function getMarkers() {
    return { left: [...marks.left.markers()], right: [...marks.right.markers()] };
  }
  function setMarkers(side, list) {
    const key = marks[side].getDoc();
    if (!key) return;
    markerStore.set(key, Array.isArray(list) ? list : []);
    marks[side].renderAll();
  }
  // 자동 저장용 — 경로(문서 키)로 마커를 직접 읽는다. side가 아니라 경로 기준이라
  // switch로 side가 바뀌어도 항상 그 문서의 현재 마커를 돌려준다.
  function getMarkersByPath(key) {
    return [...(markerStore.get(key) || [])];
  }

  return {
    openSide,
    reloadSides,
    closeSide,
    // URL 열기 핸들러 등록 — cb(side, url)이 던진 오류 메시지가 그대로 URL 패널에 표시된다.
    onOpenUrl: (cb) => urlCbs.push(cb),
    focusUrl: (side = 'left') => urlPanels[side]?.focus(),
    // 빈 화면으로 돌아왔을 때(모드 전환 등) 최근 프로젝트 목록을 다시 읽는다. 문서가 열려 있으면 무동작.
    refreshRecents: () => recents.refresh(),
    setSync,
    // 수동 동기 한 번(Sync OFF에서도). 'left' | 'right'를 주면 그쪽 기준, 아니면 마지막으로 만진 pane.
    syncNow,
    // 자동 동기 간격(ms). 0 = 실시간, 양수 = 그 간격으로 따라가기.
    setSyncInterval,
    getSyncInterval: () => syncIntervalMs,
    setFit,
    zoom,
    setZoom,
    gotoPage,
    setPageMode,
    isPageMode: () => pageMode,
    stepPage,
    activeSide: () => lastActiveSide,
    // history: false — 읽던 자리 복원처럼 사용자의 이동이 아닌 경우. 뒤로/앞으로에 남기지 않는다.
    jumpToSource: (side, page, { history = true } = {}) => {
      const viewer = viewers[side];
      if (!loaded[side] || !Number.isInteger(page) || page < 1 || page > viewer.pageCount()) return false;
      const partner = other(side);
      const linked = pageMode && syncEnabled && loaded[partner];
      // 한 쪽 보기 + Sync에서는 두 문서가 같은 쪽을 본다. 숨은 문서로의 이동은 보이는 문서를
      // 옮기지 않고 그 쪽 번호에 맞추기만 한다(저장된 지 오래된 숨은 쪽 번호가 끼어들지 않게).
      const led = linked && !isVisible(side) && isVisible(partner);
      if (history && !led) {
        hist.back.push(snapshot());
        if (hist.back.length > HIST_MAX) hist.back.shift();
        hist.fwd.length = 0;
      }
      cancelPendingSync();
      syncing = true;
      holdPageSync = true;
      try {
        if (led) viewer.scrollToPage(clampPage(side, viewers[partner].currentPage()));
        else {
          viewer.scrollToPage(page);
          if (linked) viewers[partner].scrollToPage(clampPage(partner, page));
        }
      } finally { holdPageSync = false; }
      requestAnimationFrame(() => { syncing = false; emit(); });
      return true;
    },
    switchSides,
    find,
    onFind: (cb) => findCbs.push(cb),
    goBack,
    goForward,
    contextInfo,
    pendingSelection,
    addMarker,
    markSelection,
    removeMarker,
    getMarkers,
    setMarkers,
    getMarkersByPath,
    onMarkerEdit: cb => markerEditCbs.push(cb),
    updatePairedMarkers(key, change, original) {
      const list = getMarkersByPath(key);
      const next = change.remove ? list.filter(m => m.id !== change.remove && !m.id.startsWith('sl~' + change.remove + '~'))
        : original ? [...list.filter(m => !change.original.some(row => row.id === m.id)), ...change.original] : list;
      markerStore.set(key, next);
      for (const side of SIDES) if (marks[side].getDoc() === key) marks[side].renderAll();
    },
    onMarkersChanged: (cb) => markersChangedCbs.push(cb),
    jumpMirror,
    capturePosition,
    restorePosition,
    showEvidence,
    setOutline,
    setOutlinePage,
    isOutline: () => outlineOpen,
    outlineEl,
    getFullText: (side) => viewers[side].getFullText(),
    // 발표용 슬라이드 이미지(JPEG data URL). 화면의 배율·보이는 쪽·숨김 여부와 무관하게 따로 그린다.
    renderPage: (side, page, width) => {
      if (!loaded[side]) return Promise.reject(new Error('문서가 닫혔습니다.'));
      return viewers[side].renderPage(page, width);
    },
    // 요약 재료 — 페이지별 텍스트·제목·목차를 한 side에서 뽑는다. dest→페이지 변환은 pdf.js
    // 문서 객체가 있어야 하므로 뷰어를 지나 노출한다(app.js가 목차를 페이지 범위로 환산할 때 쓴다).
    getPageTexts: (side) => viewers[side].getPageTexts(),
    getTitle: (side) => viewers[side].getTitle(),
    getOutlineOf: (side) => viewers[side].getOutline(),
    destToPage: (side, dest) => viewers[side].destToPage(dest),
    setPaneVisible,
    setPaneVisibility,
    // 바깥에서 열 폭을 바꿨을 때(요약 스플리터 드래그) 페이지 배율을 다시 맞춘다.
    // fit이 꺼져 있으면 사용자가 고른 배율을 지켜야 하므로 아무것도 하지 않는다.
    // 상하 배치만은 예외다 — pane보다 커진 페이지는 Fit이 꺼져 있어도 줄인다.
    relayout: () => { if (fitWidth) applyFit(); else { recap(); refreshVisible(); } },
    setStacked,
    isStacked: () => stacked,
    setBusy: (side, state) => busy[side](state),
    onState: (cb) => stateCbs.push(cb),
    isSync: () => syncEnabled,
    isFit: () => fitWidth,
  };
}
