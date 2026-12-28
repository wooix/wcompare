// src/renderer/workspaceSplit.js — 작업 폴더(#pdf-workspace)와 PDF 영역 사이의 세로 손잡이.
//
// 폭은 workspace.css가 읽는 --workspace-width 하나로만 바꾼다(호스트 #pdfview에 지정).
// 손잡이를 숨기는 조건(폴더 접힘 · 좁은 창 overlay)은 전부 workspaceSplit.css가 맡는다.
// 불변식은 paneSplit과 같다: 폴더를 아무리 넓혀도 PDF 쪽에 MIN_REST는 남긴다.
import { MIN_REST, MIN_SUMMARY } from './paneSplit.js';
import './workspaceSplit.css';

export const DEFAULT_WIDTH = 232; // workspace.css의 기본값과 같다
const MIN_WIDTH = 160;
const FLOOR = 120;      // 창이 아주 좁아 최소치를 못 지킬 때의 바닥
const MAX_SHARE = 0.4;  // workspace.css의 max-width:40%와 같다
const STEP = 16;
const WIDTH_KEY = 'wc-workspace-width';

/** 허용 범위 [lo, hi]. total은 호스트 폭, reserved는 폴더가 침범하면 안 되는 폭. */
export function workspaceRange(total, reserved = MIN_REST) {
  if (!(total > 0)) return { lo: MIN_WIDTH, hi: Infinity }; // 아직 레이아웃 전
  const hi = Math.max(FLOOR, Math.floor(Math.min(total * MAX_SHARE, total - reserved)));
  return { lo: Math.min(MIN_WIDTH, hi), hi };
}

export function clampWorkspaceWidth(want, total, reserved) {
  // 유한한 수는 0 이하여도(왼쪽 끝 너머로 끈 경우) 최소 폭으로 조인다. 숫자가 아니면 기본값.
  const w = typeof want === 'number' && Number.isFinite(want) ? want : DEFAULT_WIDTH;
  const { lo, hi } = workspaceRange(total, reserved);
  return Math.round(Math.min(hi, Math.max(lo, w)));
}

function readWidth() {
  try {
    const raw = localStorage.getItem(WIDTH_KEY);
    const n = raw === null ? NaN : Number(raw);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_WIDTH;
  } catch { return DEFAULT_WIDTH; }
}

/**
 * @param {HTMLElement} hostEl #pdfview (flex 컨테이너)
 * @param {HTMLElement} folder #pdf-workspace
 * @param {() => void} [onResize] 폭이 바뀐 뒤 프레임당 한 번(paneSplit 재조임 + PDF 재배치)
 */
export function createWorkspaceSplit(hostEl, folder, onResize) {
  const el = document.createElement('div');
  el.className = 'workspace-split';
  el.tabIndex = 0;
  el.setAttribute('role', 'separator');
  el.setAttribute('aria-orientation', 'vertical');
  el.setAttribute('aria-label', '작업 폴더 너비 조절');
  if (folder.id) el.setAttribute('aria-controls', folder.id);
  el.title = '드래그로 폴더 너비 조절 · 더블클릭으로 기본 너비';
  folder.after(el);

  let wanted = readWidth(); // 사용자가 고른 폭(저장값). 창이 좁아져도 잊지 않는다.
  let width = 0;            // 지금 화면에 적용된 폭

  // 폴더가 넘보면 안 되는 폭: 손잡이 + PDF 최소 폭 + 열려 있는 요약·메모 열.
  function reserved() {
    const side = hostEl.querySelector(':scope > .pdf-side-panel');
    const sideSplit = hostEl.querySelector(':scope > .pane-split');
    return el.offsetWidth + MIN_REST
      + (side?.offsetWidth ? MIN_SUMMARY + (sideSplit?.offsetWidth || 0) : 0);
  }

  let raf = 0;
  function notify() {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; onResize?.(); });
  }

  /** 저장된 폭을 현재 창에 맞춰 조여 적용한다. 바뀌었으면 true. */
  function apply() {
    const total = hostEl.clientWidth;
    const { lo, hi } = workspaceRange(total, reserved());
    const next = clampWorkspaceWidth(wanted, total, reserved());
    el.setAttribute('aria-valuemin', String(lo));
    if (Number.isFinite(hi)) el.setAttribute('aria-valuemax', String(hi));
    if (next === width) return false;
    width = next;
    hostEl.style.setProperty('--workspace-width', width + 'px');
    el.setAttribute('aria-valuenow', String(width));
    el.setAttribute('aria-valuetext', width + 'px');
    return true;
  }

  function save() {
    try {
      if (wanted === DEFAULT_WIDTH) localStorage.removeItem(WIDTH_KEY);
      else localStorage.setItem(WIDTH_KEY, String(wanted));
    } catch { /* 저장 실패 무시 */ }
  }

  function setWidth(w, { persist = true } = {}) {
    wanted = clampWorkspaceWidth(w, hostEl.clientWidth, reserved());
    if (apply()) notify();
    if (persist) save();
  }

  // 끄는 상태를 호스트에도 비춘다(.workspace-dragging). CSS가 #pdfview:has(.dragging)로
  // 읽으면 PDF.js의 레이어 변경마다 하위 트리 스타일이 무효화되어 매우 느리다.
  function setDragging(on) {
    el.classList.toggle('dragging', on);
    hostEl.classList.toggle('workspace-dragging', on);
  }

  // 손잡이의 어디를 잡았든 그 지점이 포인터를 따라오게 잡은 위치를 기억한다.
  let grab = 0;
  el.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    grab = event.clientX - folder.getBoundingClientRect().right;
    el.setPointerCapture(event.pointerId); // 포인터가 iframe·창 밖으로 나가도 계속 받는다
    setDragging(true);
  });
  el.addEventListener('pointermove', event => {
    if (!el.hasPointerCapture(event.pointerId)) return;
    setWidth(event.clientX - grab - folder.getBoundingClientRect().left, { persist: false });
  });
  // 놓기·취소(pointercancel)·capture 해제 모두 lostpointercapture로 끝난다.
  el.addEventListener('lostpointercapture', () => { setDragging(false); save(); });
  el.addEventListener('dblclick', () => setWidth(DEFAULT_WIDTH));
  el.addEventListener('keydown', event => {
    // ⌘←/→(뒤로·앞으로), ⌥→(pane 전환) 같은 앱 단축키는 건드리지 않는다.
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const { lo, hi } = workspaceRange(hostEl.clientWidth, reserved());
    const value = { ArrowLeft: width - STEP, ArrowRight: width + STEP, Home: lo, End: hi }[event.key];
    if (value === undefined || !Number.isFinite(value)) return;
    event.preventDefault();
    setWidth(value);
  });

  // 창 크기가 바뀌거나 #pdfview가 처음 보일 때 허용 범위가 달라진다 — 저장값은 두고 화면만 조인다.
  new ResizeObserver(() => { if (apply()) notify(); }).observe(hostEl);

  apply();
  return { el, apply, getWidth: () => width, reset: () => setWidth(DEFAULT_WIDTH) };
}
