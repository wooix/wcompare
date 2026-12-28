// Sync 버튼 옆 "동기화 설정" 팝오버.
// 두 가지를 한곳에서 다루되 서로 섞지 않는다:
//   1) 원문·번역 위치 — 한 번 맞추기, 자동(= 기존 Sync ON/OFF), 자동 맞춤 간격
//   2) 작업 폴더·메모 — 이 Mac에 이미 내려온 내용을 다시 읽기(지금 / 주기적으로)
// 툴바는 가로 스크롤(overflow-x:auto)이라 안에 띄우면 잘린다 → 팝오버는 <body> 바로 아래에 두고
// position:fixed로 버튼 밑에 붙인다. 마크업은 index.html에 있고 여기서는 배선만 한다.
import './syncMenu.css';

export const PDF_SYNC_INTERVALS = [0, 100, 250, 500, 1000, 2000];
export const WORKSPACE_SYNC_INTERVALS = [0, 10000, 30000, 60000, 300000, 600000];
const PDF_KEY = 'wc-sync-pdf-interval';
const WORKSPACE_KEY = 'wc-sync-workspace-interval';
const RESULT_STATUSES = ['ok', 'skip', 'error', 'none'];

// 저장값이 없거나 목록 밖이면 기본값 0(실시간 / 자동 확인 끔). Number('')가 0이 되는 것도 걸러 낸다.
function readInterval(key, allowed) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null || !/^\d+$/.test(raw)) return 0;
    const value = Number(raw);
    return allowed.includes(value) ? value : 0;
  } catch { return 0; }
}
function writeInterval(key, value) {
  try { localStorage.setItem(key, String(value)); } catch { /* 저장 실패 무시 — 이번 창에서는 그대로 쓴다 */ }
}
// 같은 값은 다시 쓰지 않는다 — 스크롤마다 불려도 DOM이 흔들리지 않게.
function put(el, prop, value) { if (el[prop] !== value) el[prop] = value; }
const clock = () => new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

/**
 * @param {object} deps
 * @param {() => object|null} deps.getDualView      pdfDualView (없으면 null)
 * @param {() => object|null} deps.getWorkspace     작업 폴더 패널 — syncNow(): Promise<{status,message?}>
 * @param {() => object|null} deps.getNotes         논문 메모 패널 — syncNow(): Promise<{status,message?}>
 */
export function createSyncMenu({ getDualView, getWorkspace, getNotes }) {
  const $ = id => document.getElementById(id);
  const menu = $('sync-menu');
  const split = $('sync-split');
  const syncButton = $('btn-sync');
  const menuButton = $('btn-sync-menu');
  const leftNow = $('sync-left-now');
  const rightNow = $('sync-right-now');
  const auto = $('sync-pdf-auto');
  const pdfSelect = $('sync-pdf-interval');
  const pdfStatus = $('sync-pdf-status');
  const workspaceNow = $('sync-workspace-now');
  const workspaceSelect = $('sync-workspace-interval');
  const workspaceStatus = $('sync-workspace-status');
  const workspaceLast = $('sync-workspace-last');

  let pdfInterval = readInterval(PDF_KEY, PDF_SYNC_INTERVALS);
  let workspaceInterval = readInterval(WORKSPACE_KEY, WORKSPACE_SYNC_INTERVALS);
  let active = false;        // PDF 화면일 때만 주기 확인이 돈다
  let lastState = null;      // dualView가 마지막으로 알려 준 상태
  let pdfKey = '';           // 메뉴에 그려 둔 PDF 상태 — 같으면 다시 그리지 않는다
  let pdfNote = '';          // 한 번 맞추기의 결과 문구
  let running = false;       // 작업 폴더·메모 반영이 진행 중(겹쳐 돌지 않게 하는 문지기)
  let timer = 0;
  let lastSuccess = '';

  // ===== 1) 원문·번역 위치 =====
  function applyPdfInterval() {
    try { getDualView()?.setSyncInterval(pdfInterval); }
    catch (error) { console.warn('Sync 간격 적용 실패:', error?.message || error); }
  }
  function setPdfInterval(value, persist) {
    pdfInterval = value;
    put(pdfSelect, 'value', String(value));
    if (persist) writeInterval(PDF_KEY, value);
    applyPdfInterval();
  }
  function paintPdf() {
    const ready = !!getDualView();
    const sync = !!lastState?.sync;
    const both = ready && !!(lastState?.visible?.left && lastState?.visible?.right
      && lastState?.loaded?.left && lastState?.loaded?.right);
    const key = `${ready}|${sync}|${both}|${pdfNote}`;
    if (key === pdfKey) return;
    pdfKey = key;
    put(auto, 'checked', sync);
    put(auto, 'disabled', !ready);
    put(leftNow, 'disabled', !both);
    put(rightNow, 'disabled', !both);
    // 못 쓰는 이유 > 방금 한 일의 결과 > (자동이 꺼졌을 때만) 한 줄 안내. 그 밖에는 비워서 줄을 접는다.
    const reason = !ready ? 'PDF 화면이 준비되면 쓸 수 있습니다.'
      : !both ? '원문과 번역이 둘 다 보여야 맞출 수 있습니다.' : '';
    put(pdfStatus, 'textContent', reason || pdfNote || (sync ? '' : '자동 맞춤을 꺼도 한 번씩 맞출 수 있습니다.'));
    pdfStatus.classList.toggle('warn', !!reason);
  }
  // dualView 상태가 바뀔 때마다 불린다(스크롤 포함) — 버튼 문구는 app.js가, 메뉴 안은 여기서 맞춘다.
  function render(st) {
    if (st) {
      const was = lastState;
      lastState = st;
      // 보이는 문서 구성이 달라지면 앞선 결과 문구는 더는 사실이 아니다.
      if (pdfNote && (was?.visible?.left !== st.visible?.left || was?.visible?.right !== st.visible?.right)) pdfNote = '';
    }
    paintPdf();
  }
  function syncOnce(side) {
    const from = side === 'left' ? '왼쪽' : '오른쪽';
    const to = side === 'left' ? '오른쪽' : '왼쪽';
    let done = false;
    try { done = getDualView()?.syncNow(side) === true; }
    catch (error) { console.warn('한 번 맞추기 실패:', error?.message || error); }
    pdfNote = done ? `${from} 기준으로 ${to}을 맞췄습니다 · ${clock()}` : '맞추지 못했습니다 — 두 문서가 모두 보이는지 확인하세요.';
    paintPdf();
  }
  leftNow.addEventListener('click', () => syncOnce('left'));
  rightNow.addEventListener('click', () => syncOnce('right'));
  auto.addEventListener('change', () => {
    const view = getDualView();
    if (view) view.setSync(auto.checked); // 상태 알림이 돌아와 버튼·체크박스를 함께 맞춘다
    pdfKey = '';
    paintPdf(); // 알림이 없었거나 view가 없으면 실제 상태로 되돌린다
  });
  pdfSelect.addEventListener('change', () => {
    const value = Number(pdfSelect.value);
    setPdfInterval(PDF_SYNC_INTERVALS.includes(value) ? value : 0, true);
  });

  // ===== 2) 작업 폴더·메모 =====
  function paintWorkspace(kind, text) {
    if (running) workspaceNow.setAttribute('aria-disabled', 'true'); else workspaceNow.removeAttribute('aria-disabled');
    if (text !== undefined) {
      put(workspaceStatus, 'textContent', text);
      workspaceStatus.dataset.kind = kind;
    }
    // 성공한 판은 상태 줄이 이미 시각을 말한다 — 마지막 성공 시각은 그 뒤 판이 성공이 아닐 때만 따로 보인다.
    const stale = !!lastSuccess && !['ok', 'busy'].includes(workspaceStatus.dataset.kind);
    put(workspaceLast, 'textContent', stale ? `마지막 반영 ${lastSuccess}` : '');
  }
  // 패널 하나를 부르고 결과를 약속된 모양으로 좁힌다. 던지거나 엉뚱한 값을 주면 성공으로 치지 않는다.
  async function callPanel(panel) {
    if (!panel) return { status: 'skip', message: 'PDF 화면이 아직 준비되지 않았습니다' };
    if (typeof panel.syncNow !== 'function') return { status: 'error', message: '이 패널은 다시 읽기를 지원하지 않습니다' };
    try {
      const result = await panel.syncNow();
      if (!result || !RESULT_STATUSES.includes(result.status)) return { status: 'error', message: '결과를 확인하지 못했습니다' };
      return { status: result.status, message: typeof result.message === 'string' ? result.message.trim() : '' };
    } catch (error) {
      return { status: 'error', message: String(error?.message || error) };
    }
  }
  // 잘 된 쪽은 말하지 않는다 — 안 된 쪽만 무엇이 왜 안 됐는지 적는다.
  function describe(label, result, noneText) {
    const why = result.message ? ` (${result.message})` : '';
    if (result.status === 'ok') return '';
    if (result.status === 'none') return noneText;
    if (result.status === 'skip') return `${label} 건너뜀${why}`;
    return `${label} 실패${why}`;
  }
  function summarize(folder, notes) {
    const results = [folder, notes];
    const count = status => results.filter(r => r.status === status).length;
    const oks = count('ok'), errors = count('error'), skips = count('skip');
    if (oks && !errors && !skips) return { kind: 'ok', text: '' }; // 문구는 runWorkspace가 시각과 함께 붙인다
    const detail = [describe('작업 폴더', folder, '작업 폴더 없음'), describe('메모', notes, '열린 메모 없음')]
      .filter(Boolean).join(' · ');
    if (oks) return { kind: 'partial', text: `일부만 반영 — ${detail}` };
    if (errors) return { kind: 'error', text: `반영 실패 — ${detail}` };
    return { kind: 'skip', text: `반영하지 않음 — ${detail}` };
  }
  // 한 번에 한 판만 돈다. 두 패널은 서로의 실패와 무관하게 각자 부른다.
  async function runWorkspace() {
    if (running) return;
    running = true;
    clearTimeout(timer); timer = 0; // 수동 반영이 끼어들면 주기는 끝난 뒤부터 다시 센다
    paintWorkspace('busy', '다시 읽는 중…');
    let outcome = { kind: 'error', text: '반영 실패 — 결과를 확인하지 못했습니다' };
    try {
      const [folder, notes] = await Promise.all([callPanel(getWorkspace()), callPanel(getNotes())]);
      outcome = summarize(folder, notes);
      if (outcome.kind === 'ok') {
        lastSuccess = clock();
        outcome.text = `반영했습니다 · ${lastSuccess}`;
      }
    } finally {
      running = false;
      paintWorkspace(outcome.kind, outcome.text);
      schedule();
    }
  }
  // 재귀 setTimeout — 한 판이 끝난 뒤에야 다음 판을 건다(느린 디스크에서도 겹치지 않는다).
  function schedule() {
    clearTimeout(timer); timer = 0;
    if (!active || !workspaceInterval || running) return;
    timer = setTimeout(() => { timer = 0; if (active) runWorkspace(); }, workspaceInterval);
  }
  function setWorkspaceInterval(value, persist) {
    workspaceInterval = value;
    put(workspaceSelect, 'value', String(value));
    if (persist) writeInterval(WORKSPACE_KEY, value);
    schedule();
  }
  workspaceNow.addEventListener('click', () => { runWorkspace(); });
  workspaceSelect.addEventListener('change', () => {
    const value = Number(workspaceSelect.value);
    setWorkspaceInterval(WORKSPACE_SYNC_INTERVALS.includes(value) ? value : 0, true);
  });
  // 다른 창에서 간격을 바꾸면 이 창도 따른다(받은 값은 다시 저장하지 않는다).
  window.addEventListener('storage', event => {
    if (event.key !== null && event.key !== PDF_KEY && event.key !== WORKSPACE_KEY) return;
    if (event.key !== WORKSPACE_KEY) setPdfInterval(readInterval(PDF_KEY, PDF_SYNC_INTERVALS), false);
    if (event.key !== PDF_KEY) setWorkspaceInterval(readInterval(WORKSPACE_KEY, WORKSPACE_SYNC_INTERVALS), false);
  });

  // ===== 팝오버 열기·닫기 =====
  const isOpen = () => !menu.hidden;
  function place() {
    const anchor = split.getBoundingClientRect();
    const margin = 8;
    const top = Math.max(margin, anchor.bottom + 6);
    menu.style.maxHeight = `${Math.max(160, window.innerHeight - top - margin)}px`;
    const width = menu.offsetWidth;
    menu.style.top = `${top}px`;
    menu.style.left = `${Math.max(margin, Math.min(anchor.left, window.innerWidth - width - margin))}px`;
  }
  function open() {
    if (isOpen()) return;
    paintPdf();
    paintWorkspace();
    menu.hidden = false;
    menuButton.setAttribute('aria-expanded', 'true');
    place();
    menu.querySelector('button:not(:disabled), input:not(:disabled), select:not(:disabled)')?.focus();
  }
  function close({ restoreFocus = false } = {}) {
    if (!isOpen()) return;
    menu.hidden = true;
    menuButton.setAttribute('aria-expanded', 'false');
    // 키보드로 닫을 때만 펼침 버튼으로 돌아간다 — 바깥 클릭·Tab은 사용자가 고른 자리를 빼앗지 않는다.
    if (restoreFocus) menuButton.focus();
  }
  menuButton.addEventListener('click', () => { if (isOpen()) close({ restoreFocus: true }); else open(); });
  menuButton.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' && !isOpen()) { event.preventDefault(); open(); }
  });
  syncButton.addEventListener('contextmenu', event => { event.preventDefault(); open(); });
  // Escape는 창 단계에서 먼저 잡는다 — 열려 있는 동안에는 집중 모드 해제 같은 다른 Escape보다 메뉴 닫기가 먼저다.
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !isOpen()) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    close({ restoreFocus: true });
  }, true);
  window.addEventListener('pointerdown', event => {
    if (!isOpen() || menu.contains(event.target) || split.contains(event.target)) return;
    close();
  }, true);
  // Tab으로 메뉴 밖에 나가면 닫는다. relatedTarget이 없는 경우(창 전환 등)는 그대로 둔다.
  menu.addEventListener('focusout', event => {
    const next = event.relatedTarget;
    if (next && !menu.contains(next) && !split.contains(next)) close();
  });
  window.addEventListener('resize', () => { if (isOpen()) place(); });
  // 툴바가 가로로 밀리면 버튼도 움직인다 — 따라가되, 버튼이 화면 밖으로 나가면 닫는다.
  // scroll은 버블링하지 않으므로 툴바 자신에만 건다 — PDF 스크롤은 여기를 거치지 않는다(매 스크롤 레이아웃 강제 방지).
  let placeFrame = 0;
  split.closest('#toolbar')?.addEventListener('scroll', () => {
    if (!isOpen() || placeFrame) return;
    placeFrame = requestAnimationFrame(() => {
      placeFrame = 0;
      if (!isOpen()) return;
      const anchor = split.getBoundingClientRect();
      if (anchor.right < 0 || anchor.left > window.innerWidth) close(); else place();
    });
  }, { passive: true });

  // 처음 한 번 — 저장해 둔 간격을 선택 상자에 올린다. dualView가 이미 있으면 거기에도 알린다.
  put(pdfSelect, 'value', String(pdfInterval));
  put(workspaceSelect, 'value', String(workspaceInterval));
  applyPdfInterval();
  paintPdf();
  paintWorkspace('idle', ''); // 아직 한 일이 없으면 상태 줄은 비워 둔다

  return {
    render,
    applyPdfInterval, // dualView가 나중에 만들어졌을 때 저장된 간격을 넘긴다
    // PDF 화면을 떠나면 메뉴를 닫고 주기 타이머를 걷는다. 돌던 한 판은 끝까지 가되 다음 판은 걸리지 않는다.
    setActive(on) {
      active = !!on;
      if (!active) close();
      schedule();
    },
    close,
  };
}
