// presenter.js — 슬라이드 쇼(발표) 모드. 메인 창 위에 오버레이로 뜬다.
//   · 듀얼: 이 창 = 발표자 도구(현재/다음/노트/타이머), 청중 창 = 슬라이드와 잉크만.
//   · 단일: 이 창 = 슬라이드만, 컨트롤은 마우스를 움직일 때만 나타난다.
// 청중 창에는 api.send(frame)으로만 말한다. frame에는 슬라이드 이미지·잉크·포인터·빈 화면·확대만
// 담기고 노트·타이머 같은 발표자 전용 정보는 절대 넣지 않는다(push() 한 곳에서만 보낸다).
// 잉크는 쇼가 끝나면 사라지는 임시 데이터다(문서에 저장하지 않는다).
import './presenter.css';
import { createSlideSurface } from './slideSurface.js';

const RENDER_WIDTH = 2200;
const THUMB_WIDTH = 360;
const COLORS = ['#ff3b30', '#ffcc00', '#34c759', '#0a84ff', '#ffffff', '#111111'];
const COLOR_NAMES = ['빨강', '노랑', '초록', '파랑', '흰색', '검정'];
const PEN_WIDTH = 0.004;         // 슬라이드 너비 대비
const HIGHLIGHT_WIDTH = 0.022;
const ERASE_RADIUS = 0.018;
const MIN_STEP = 0.0015;         // 이보다 촘촘한 점은 버린다(프레임 크기 억제)
const MAX_ZOOM = 4;
const IDLE_MS = 2600;

const svg = (d) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  prev: svg('<path d="M15 5l-7 7 7 7"/>'),
  next: svg('<path d="M9 5l7 7-7 7"/>'),
  cursor: svg('<path d="M5 3l14 8-6 2-2 6z"/>'),
  laser: svg('<circle cx="12" cy="12" r="3" fill="currentColor"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/>'),
  pen: svg('<path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 013 3L8 19z"/><path d="M14 7l3 3"/>'),
  highlighter: svg('<path d="M8 13l8-9 4 4-9 8z"/><path d="M8 13l-2 5 5-2M3 21h18"/>'),
  eraser: svg('<path d="M8 20l-4-4a2 2 0 010-2.8L13.2 4a2 2 0 012.8 0l4 4a2 2 0 010 2.8L11 20z"/><path d="M9 9l6 6M8 20h12"/>'),
  undo: svg('<path d="M9 4L4 9l5 5"/><path d="M4 9h10a5 5 0 010 10h-4"/>'),
  clear: svg('<path d="M4 7h16M10 3h4M6 7l1 13h10l1-13M10 11v6M14 11v6"/>'),
  black: svg('<rect x="3" y="5" width="18" height="14" rx="2" fill="currentColor"/>'),
  white: svg('<rect x="3" y="5" width="18" height="14" rx="2"/>'),
  zoomIn: svg('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5M11 8v6M8 11h6"/>'),
  zoomOut: svg('<circle cx="11" cy="11" r="6.5"/><path d="M16 16l5 5M8 11h6"/>'),
  grid: svg('<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>'),
  help: svg('<circle cx="12" cy="12" r="9"/><path d="M9.5 9.5a2.5 2.5 0 114 2c-.9.6-1.5 1.2-1.5 2.3M12 17h.01"/>'),
  exit: svg('<path d="M6 6l12 12M18 6L6 18"/>'),
  pause: svg('<path d="M8 5v14M16 5v14"/>'),
  play: svg('<path d="M7 4l13 8-13 8z"/>'),
  reset: svg('<path d="M4 12a8 8 0 108-8H7"/><path d="M10 1L7 4l3 3"/>'),
  screen: svg('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>'),
};

const SHORTCUTS = [
  ['→ ↓ Space PgDn Enter', '다음 슬라이드'],
  ['← ↑ PgUp Backspace', '이전 슬라이드'],
  ['Home / End', '처음 / 마지막 슬라이드'],
  ['숫자 + Enter', '해당 슬라이드로 이동'],
  ['G', '모든 슬라이드 보기'],
  ['L / P / H / E', '레이저 / 펜 / 형광펜 / 지우개'],
  ['⌘Z · Ctrl+Z / C', '잉크 실행 취소 / 모두 지우기'],
  ['B / W', '검은 화면 / 흰 화면'],
  ['+ / − / 0', '확대 / 축소 / 원래 크기 (확대 중 드래그로 이동)'],
  ['T / R', '타이머 일시정지 / 재설정'],
  ['[ / ]', '노트 글자 작게 / 크게'],
  ['Esc', '도구 해제 → 쇼 마치기'],
];

// 작은 DOM 헬퍼. html은 이 파일의 정적 문자열(아이콘)에만 쓴다 — 사용자 텍스트는 항상 text로.
function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  node.append(...kids.filter((x) => x != null && x !== false));
  return node;
}

function iconButton({ id, icon, label, key, onClick, cls = '' }) {
  const b = el('button', {
    type: 'button', id, class: `pz-btn ${cls}`.trim(), html: ICON[icon],
    'aria-label': label, 'data-tip': key ? `${label} (${key})` : label,
  });
  // 클릭 뒤 포커스를 남기지 않는다: 남기면 다음 Space가 이 버튼을 또 누른다.
  b.addEventListener('click', () => { b.blur(); onClick(); });
  return b;
}

const pad = (n) => String(n).padStart(2, '0');
function formatElapsed(ms) {
  const t = Math.floor(ms / 1000);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(t % 60)}` : `${pad(m)}:${pad(t % 60)}`;
}
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
function clampCenter(zoom, [x, y]) {
  const half = 0.5 / zoom;
  return [clamp(x, half, 1 - half), clamp(y, half, 1 - half)];
}

// 점 p와 선분 ab의 거리(슬라이드 너비 단위). y는 종횡비로 보정한다.
function segmentDistance(p, a, b, aspect) {
  const ax = a[0], ay = a[1] / aspect, bx = b[0], by = b[1] / aspect, px = p[0], py = p[1] / aspect;
  const dx = bx - ax, dy = by - ay;
  const len = dx * dx + dy * dy;
  const t = len ? clamp(((px - ax) * dx + (py - ay) * dy) / len, 0, 1) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function strokeHit(stroke, p, aspect) {
  const pts = stroke.points;
  const reach = ERASE_RADIUS + stroke.width / 2;
  if (pts.length === 1) return segmentDistance(p, pts[0], pts[0], aspect) <= reach;
  for (let i = 1; i < pts.length; i++) {
    if (segmentDistance(p, pts[i - 1], pts[i], aspect) <= reach) return true;
  }
  return false;
}

export function createPresenter({ api }) {
  let cfg = null;        // start()에 넘어온 설정
  let setup = null;      // 시작 대화상자 상태
  let show = null;       // 진행 중인 쇼 상태
  let lastFocus = null;

  const restoreFocus = () => { try { lastFocus?.focus?.(); } catch { /* 사라진 요소 */ } lastFocus = null; };

  // ───────────────────────── 시작 대화상자 ─────────────────────────
  async function openSetup() {
    const my = (setup = { root: null, begin: null });
    let info = null;
    try { info = await api?.displays?.(); } catch { /* 화면 정보를 못 얻으면 단일 화면만 제안 */ }
    if (setup !== my) return;

    const displays = Array.isArray(info?.displays) ? info.displays : [];
    const current = displays.find((d) => d.id === info?.current);
    const others = displays.filter((d) => d !== current);
    const screens = [];
    if (displays.length > 1) {
      for (const d of others) {
        screens.push({ value: `d:${d.id}`, title: `발표자 도구 사용 · 청중 화면: ${d.label}`,
          desc: `${d.width}×${d.height} 화면에 슬라이드를, 이 화면에 발표자 도구를 표시합니다.` });
      }
      if (current) {
        screens.push({ value: `d:${current.id}`, title: `화면 바꾸기 · 청중 화면: ${current.label}`,
          desc: '이 화면에 슬라이드를, 다른 화면에 발표자 도구를 표시합니다.' });
      }
    }
    screens.push({ value: 'single', title: '단일 화면',
      desc: '이 화면에 슬라이드만 전체 화면으로 표시합니다. 컨트롤은 마우스를 움직이면 나타납니다.' });
    screens.push({ value: 'rehearsal', title: '리허설',
      desc: '청중 화면 없이 발표자 도구(다음 슬라이드·노트·타이머)로 연습합니다.' });
    const defaultScreen = screens[0].value; // 화면이 둘 이상이면 발표자 도구, 아니면 단일 화면

    const option = (name, value, title, desc, checked) => el('label', { class: 'pz-opt' },
      el('input', { type: 'radio', name, value, checked }),
      el('span', { class: 'pz-opt-body' }, el('b', { text: title }), el('small', { text: desc })));

    const error = el('p', { class: 'pz-error', role: 'alert' });
    const startBtn = el('button', { type: 'submit', id: 'present-start', class: 'pz-primary', text: '쇼 시작' });
    const form = el('form', { class: 'pz-dialog', novalidate: true },
      el('header', { class: 'pz-dialog-head' },
        el('span', { class: 'pz-dialog-icon', html: ICON.screen }),
        el('div', {},
          el('h2', { id: 'pz-setup-title', text: '슬라이드 쇼' }),
          el('p', { class: 'pz-dialog-sub',
            text: `${cfg.title || '제목 없음'} · ${cfg.side === 'right' ? '오른쪽' : '왼쪽'} 문서 · ${cfg.count}장` }))),
      el('fieldset', {},
        el('legend', { text: '시작 위치' }),
        option('pz-from', 'current', `현재 슬라이드부터 (${cfg.page} / ${cfg.count})`, '지금 보고 있는 쪽에서 시작합니다.', true),
        option('pz-from', 'first', '처음부터', '첫 슬라이드에서 시작합니다.', false)),
      el('fieldset', {},
        el('legend', { text: '화면' }),
        ...screens.map((s) => option('pz-screen', s.value, s.title, s.desc, s.value === defaultScreen))),
      error,
      el('footer', { class: 'pz-dialog-foot' },
        el('span', { class: 'pz-hint', text: 'Enter 시작 · Esc 취소 · 쇼 중 ? 로 단축키 보기' }),
        el('button', { type: 'button', class: 'pz-ghost pz-cancel', text: '취소', onclick: () => cancelSetup() }),
        startBtn));

    my.begin = async () => {
      if (my.busy) return;
      my.busy = true;
      startBtn.disabled = true;
      error.textContent = '';
      const mode = form.elements['pz-screen'].value;
      const from = form.elements['pz-from'].value;
      const audienceId = mode.startsWith('d:') ? Number(mode.slice(2)) : null;
      let dual = false;
      try {
        dual = !!(await api?.start?.({ audienceId }))?.dual;
      } catch {
        if (setup === my) {
          my.busy = false;
          startBtn.disabled = false;
          error.textContent = '슬라이드 쇼를 시작하지 못했습니다. 화면 연결을 확인한 뒤 다시 시도하세요.';
        }
        return;
      }
      if (setup !== my) { stopMain(); return; } // 기다리는 사이 취소됨
      closeSetup();
      openShow({
        dual,
        layout: dual || mode === 'rehearsal' ? 'presenter' : 'single',
        page: from === 'first' ? 1 : cfg.page,
      });
    };
    form.addEventListener('submit', (e) => { e.preventDefault(); my.begin(); });

    my.root = el('div', { id: 'present-setup', class: 'pz-setup', role: 'dialog', 'aria-modal': 'true',
      'aria-labelledby': 'pz-setup-title' }, form);
    my.root.addEventListener('pointerdown', (e) => { if (e.target === my.root) cancelSetup(); });
    document.body.append(my.root);
    startBtn.focus();
  }

  function closeSetup() {
    setup?.root?.remove();
    setup = null;
  }
  function cancelSetup() {
    if (!setup) return;
    closeSetup();
    restoreFocus();
  }
  function stopMain() {
    try { Promise.resolve(api?.stop?.()).catch(() => {}); } catch { /* 이미 닫힘 */ }
  }

  // ───────────────────────── 쇼 ─────────────────────────
  function openShow({ dual, layout, page }) {
    const count = cfg.count;
    const s = {
      dual, layout,
      page: clamp(page, 1, count),
      tool: 'none', color: COLORS[0],
      blank: null, ended: false,
      zoom: 1, center: [0.5, 0.5], aspect: 16 / 9,
      ink: new Map(),      // page → { strokes, undo }  (strokes 배열은 불변으로 다룬다)
      live: null,          // 긋는 중인 획
      drag: null,
      cache: new Map(),    // page → Promise<dataURL>
      thumbs: new Map(),   // page → dataURL
      seq: 0,              // 늦게 도착한 렌더를 버리기 위한 세대 번호
      pending: null, raf: 0,
      noteScale: 1,
      timer: { acc: 0, since: Date.now(), running: true },
      digits: '', digitTimer: 0, idleTimer: 0, toastTimer: 0,
      overlay: null, overlayKey: null, overlayClose: null,
    };
    const alive = () => show === s;

    // ── DOM ──
    const stage = el('div', { class: 'pz-stage' });
    const badge = el('div', { class: 'pz-badge', 'aria-hidden': 'true' });
    const ended = el('div', { class: 'pz-ended' },
      el('b', { text: '슬라이드 쇼가 끝났습니다' }),
      el('span', { text: '한 번 더 넘기면 쇼를 마칩니다. 이전 키로 돌아갈 수 있습니다.' }));
    const stageWrap = el('section', { class: 'pz-current', 'aria-label': '현재 슬라이드' }, stage, badge, ended);

    const nextImg = el('img', { class: 'pz-next-img', alt: '다음 슬라이드 미리 보기', draggable: 'false' });
    const nextEmpty = el('div', { class: 'pz-next-empty', text: '마지막 슬라이드입니다' });
    const nextLabel = el('h3', { text: '다음 슬라이드' });
    const nextBox = el('div', { class: 'pz-next-box' }, nextImg, nextEmpty);
    const notesBody = el('div', { class: 'pz-notes-body', tabindex: '0', 'aria-label': '발표자 노트' });
    const side = el('aside', { class: 'pz-side' },
      el('section', { class: 'pz-panel pz-next' }, nextLabel, nextBox),
      el('section', { class: 'pz-panel pz-notes' },
        el('div', { class: 'pz-panel-head' },
          el('h3', { text: '발표자 노트' }),
          el('button', { type: 'button', class: 'pz-text-btn', text: '가−', 'aria-label': '노트 글자 작게', 'data-tip': '글자 작게 ([)', onclick: () => noteZoom(-1) }),
          el('button', { type: 'button', class: 'pz-text-btn', text: '가+', 'aria-label': '노트 글자 크게', 'data-tip': '글자 크게 (])', onclick: () => noteZoom(1) })),
        notesBody));

    const elapsedEl = el('span', { class: 'pz-elapsed', role: 'timer', 'aria-label': '경과 시간', text: '00:00' });
    const clockEl = el('span', { class: 'pz-clock', 'aria-label': '현재 시각' });
    const pauseBtn = iconButton({ icon: 'pause', label: '타이머 일시정지', key: 'T', onClick: () => toggleTimer(), cls: 'pz-small pz-tip-down' });
    const top = el('header', { class: 'pz-top' },
      el('div', { class: 'pz-title', text: cfg.title || '슬라이드 쇼' }),
      el('div', { class: 'pz-timer' }, elapsedEl, pauseBtn,
        iconButton({ icon: 'reset', label: '타이머 재설정', key: 'R', onClick: () => resetTimer(), cls: 'pz-small pz-tip-down' })),
      clockEl);

    const toolBtns = {
      none: iconButton({ icon: 'cursor', label: '커서', key: 'Esc', onClick: () => setTool('none') }),
      laser: iconButton({ icon: 'laser', label: '레이저 포인터', key: 'L', onClick: () => setTool('laser') }),
      pen: iconButton({ id: 'present-pen', icon: 'pen', label: '펜', key: 'P', onClick: () => setTool('pen') }),
      highlighter: iconButton({ icon: 'highlighter', label: '형광펜', key: 'H', onClick: () => setTool('highlighter') }),
      eraser: iconButton({ icon: 'eraser', label: '획 지우개', key: 'E', onClick: () => setTool('eraser') }),
    };
    const swatches = COLORS.map((c, i) => el('button', {
      type: 'button', class: 'pz-swatch', style: `--pz-swatch:${c}`, role: 'radio',
      'aria-label': `잉크 색: ${COLOR_NAMES[i]}`, 'data-tip': COLOR_NAMES[i],
      onclick: (e) => { e.currentTarget.blur(); s.color = c; chrome(); },
    }));
    const undoBtn = iconButton({ icon: 'undo', label: '잉크 실행 취소', key: '⌘Z', onClick: () => undo() });
    const clearBtn = iconButton({ icon: 'clear', label: '이 슬라이드 잉크 모두 지우기', key: 'C', onClick: () => clearInk() });
    const prevBtn = iconButton({ id: 'present-prev', icon: 'prev', label: '이전 슬라이드', key: '←', onClick: () => prev() });
    const nextBtn = iconButton({ id: 'present-next', icon: 'next', label: '다음 슬라이드', key: '→', onClick: () => next(), cls: 'pz-accent' });
    const countBtn = el('button', { type: 'button', id: 'present-count', class: 'pz-count',
      'aria-label': '모든 슬라이드 보기', 'data-tip': '모든 슬라이드 (G)', onclick: (e) => { e.currentTarget.blur(); openGrid(); } });
    const blackBtn = iconButton({ icon: 'black', label: '검은 화면', key: 'B', onClick: () => setBlank('black') });
    const whiteBtn = iconButton({ icon: 'white', label: '흰 화면', key: 'W', onClick: () => setBlank('white') });
    const zoomBtn = el('button', { type: 'button', class: 'pz-zoom', 'aria-label': '원래 크기로',
      'data-tip': '원래 크기 (0)', onclick: (e) => { e.currentTarget.blur(); setView(1, [0.5, 0.5]); } });
    const bar = el('footer', { class: 'pz-bar', role: 'toolbar', 'aria-label': '슬라이드 쇼 도구' },
      el('div', { class: 'pz-group pz-tools' },
        ...Object.values(toolBtns),
        el('div', { class: 'pz-swatches', role: 'radiogroup', 'aria-label': '잉크 색' }, ...swatches),
        undoBtn, clearBtn),
      el('div', { class: 'pz-group pz-nav' }, prevBtn, countBtn, nextBtn),
      el('div', { class: 'pz-group pz-screen' },
        blackBtn, whiteBtn,
        iconButton({ icon: 'zoomOut', label: '축소', key: '−', onClick: () => zoomBy(1 / 1.25) }),
        zoomBtn,
        iconButton({ icon: 'zoomIn', label: '확대', key: '+', onClick: () => zoomBy(1.25) }),
        iconButton({ icon: 'grid', label: '모든 슬라이드', key: 'G', onClick: () => openGrid() }),
        iconButton({ icon: 'help', label: '단축키', key: '?', onClick: () => openHelp() }),
        iconButton({ id: 'present-exit', icon: 'exit', label: '쇼 마치기', key: 'Esc', onClick: () => finish(true), cls: 'pz-danger' })));

    const toast = el('div', { class: 'pz-toast', role: 'status' });
    const live = el('div', { class: 'pz-sr', 'aria-live': 'polite' });
    const root = el('div', { id: 'presenter', class: 'pz-root', tabindex: '-1', role: 'application',
      'aria-label': '슬라이드 쇼', 'data-layout': layout },
      top, el('main', { class: 'pz-main' }, stageWrap, side), bar, toast, live);
    document.body.append(root);
    root.focus({ preventScroll: true });

    const surface = createSlideSurface(stage);

    // ── 프레임 전송: 청중에게 나가는 유일한 통로 ──
    // 발표자 도구에서는 빈 화면이어도 발표자가 슬라이드를 계속 볼 수 있게 blank를 로컬에 적용하지 않는다.
    function push(frame) {
      if (!alive()) return;
      // 직접 보낸 값이 대기 중인 같은 항목보다 새것이다: 늦은 플러시가 되돌리지 못하게 지운다.
      if (s.pending) for (const k of Object.keys(frame)) delete s.pending[k];
      if (layout === 'presenter' && 'blank' in frame) {
        const { blank: _private, ...local } = frame;
        surface.update(local);
      } else {
        surface.update(frame);
      }
      if (s.dual) { try { api.send(frame); } catch { /* 청중 창이 닫히는 중 */ } }
    }
    // 포인터·잉크·확대처럼 자주 바뀌는 값은 프레임당 한 번으로 합쳐 보낸다.
    function queue(frame) {
      s.pending = Object.assign(s.pending || {}, frame);
      if (s.raf) return;
      s.raf = requestAnimationFrame(() => {
        s.raf = 0;
        const f = s.pending;
        s.pending = null;
        if (f) push(f);
      });
    }

    // ── 슬라이드 ──
    function load(page) {
      let p = s.cache.get(page);
      if (!p) {
        p = Promise.resolve().then(() => cfg.render(page, RENDER_WIDTH));
        // 실패(거부·빈 결과)는 캐시에 남기지 않는다: 같은 슬라이드를 다시 시도할 수 있어야 한다.
        const evict = () => { if (s.cache.get(page) === p) s.cache.delete(page); };
        p.then((url) => { if (!url) evict(); }, evict);
        s.cache.set(page, p);
      }
      return p;
    }
    function prune() {
      for (const k of s.cache.keys()) if (k < s.page - 1 || k > s.page + 2) s.cache.delete(k);
    }
    const inkOf = (page) => {
      let ink = s.ink.get(page);
      if (!ink) s.ink.set(page, (ink = { strokes: [], undo: [] }));
      return ink;
    };

    // 청중에게 나가는 빈 화면 상태. 쇼가 끝났거나 슬라이드를 못 그렸으면 항상 검은 화면이다.
    const outBlank = () => (s.ended || s.failed ? 'black' : s.blank);

    async function display() {
      const token = ++s.seq;
      const page = s.page;
      s.live = null;
      s.pending = null; // 이전 슬라이드에 대한 대기 중 갱신은 버린다
      chrome();
      let url = null;
      try { url = await load(page); } catch { /* 아래에서 알림 */ }
      if (!alive() || token !== s.seq) return; // 그 사이 다른 슬라이드로 넘어감
      s.failed = !url;
      if (!url) {
        // 이전 슬라이드를 이 슬라이드인 것처럼 보여 주지 않는다.
        push({ blank: 'black', pointer: null });
        say('슬라이드를 불러오지 못했습니다');
        return;
      }
      // 이미지는 슬라이드가 바뀔 때만 보낸다. 같은 프레임에 그 슬라이드의 잉크·상태를 실어 깜빡임을 막는다.
      push({ image: url, strokes: inkOf(page).strokes, pointer: null, blank: outBlank(), zoom: s.zoom, center: s.center });
      measure(url);
      prune();
      showNext(token);
      if (page > 1) load(page - 1).catch(() => {});
    }
    async function showNext(token) {
      const has = s.page < count;
      nextBox.classList.toggle('pz-empty', !has);
      if (!has) { nextImg.removeAttribute('src'); return; }
      let url = null;
      try { url = await load(s.page + 1); } catch { /* 미리 보기는 없어도 된다 */ }
      if (!alive() || token !== s.seq) return;
      if (url) nextImg.src = url; else nextImg.removeAttribute('src');
    }
    function measure(url) {
      if (s.measured) return; // 지우개 반경 보정용 — 한 번이면 충분
      s.measured = true;
      const im = new Image();
      im.onload = () => { if (im.naturalHeight) s.aspect = im.naturalWidth / im.naturalHeight; };
      im.src = url;
    }

    function goTo(page) {
      page = clamp(Math.round(page) || 1, 1, count);
      const moved = page !== s.page;
      if (!moved && !s.ended && !s.blank && !s.failed) return;
      s.page = page;
      s.ended = false;
      s.blank = null;
      if (moved) {
        s.zoom = 1;
        s.center = [0.5, 0.5];
        display();
      } else if (s.failed) {
        display(); // 같은 슬라이드 다시 시도 — 성공할 때까지 청중 화면은 검게 둔다
      } else {
        push({ blank: null });
        chrome();
      }
    }
    function next() {
      if (s.ended) { finish(true); return; }
      if (s.blank) { setBlank(s.blank); return; } // 빈 화면에서는 먼저 슬라이드로 돌아온다
      if (s.page < count) goTo(s.page + 1);
      else {
        s.ended = true;
        push({ blank: 'black', pointer: null });
        chrome();
      }
    }
    function prev() {
      if (s.ended || s.blank) goTo(s.page);
      else goTo(s.page - 1);
    }
    function setBlank(kind) {
      if (s.ended) return;
      s.blank = s.blank === kind ? null : kind;
      push({ blank: outBlank() });
      chrome();
    }

    // ── 잉크 ──
    function sendInk() {
      const { strokes } = inkOf(s.page);
      queue({ strokes: s.live ? [...strokes, s.live] : strokes });
    }
    function commit(ink, strokes) {
      ink.undo.push(ink.strokes);
      if (ink.undo.length > 60) ink.undo.shift();
      ink.strokes = strokes;
    }
    function undo() {
      const ink = inkOf(s.page);
      if (!ink.undo.length) return;
      ink.strokes = ink.undo.pop();
      sendInk();
      chrome();
    }
    function clearInk() {
      const ink = inkOf(s.page);
      if (!ink.strokes.length) return;
      commit(ink, []);
      sendInk();
      chrome();
    }
    function eraseAt(p) {
      const ink = inkOf(s.page);
      const kept = ink.strokes.filter((st) => !strokeHit(st, p, s.aspect));
      if (kept.length === ink.strokes.length) return;
      // 한 번의 드래그로 지운 획들은 실행 취소 한 번으로 되돌린다.
      if (s.drag && !s.drag.erased) { s.drag.erased = true; commit(ink, kept); } else ink.strokes = kept;
      sendInk();
      chrome();
    }
    function setTool(tool) {
      if (tool === s.tool && tool !== 'none') tool = 'none';
      if (s.tool === 'laser') queue({ pointer: null });
      s.tool = tool;
      s.live = null;
      chrome();
    }

    // ── 확대 ──
    function setView(zoom, center) {
      s.zoom = zoom < 1.02 ? 1 : Math.min(MAX_ZOOM, Math.round(zoom * 100) / 100);
      s.center = clampCenter(s.zoom, center);
      queue({ zoom: s.zoom, center: s.center });
      chrome();
    }
    function zoomBy(factor, around) {
      if (s.ended) return;
      const z = clamp(s.zoom * factor, 1, MAX_ZOOM);
      const c = around
        ? [around[0] + (s.center[0] - around[0]) * (s.zoom / z), around[1] + (s.center[1] - around[1]) * (s.zoom / z)]
        : s.center;
      setView(z, c);
    }

    // ── 포인터 입력(현재 슬라이드 위) ──
    stage.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || s.ended) return;
      e.preventDefault();
      try { stage.setPointerCapture(e.pointerId); } catch { /* 합성 이벤트 */ }
      const p = surface.point(e);
      s.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, p, erased: false };
      if (!p) return;
      if (s.tool === 'pen' || s.tool === 'highlighter') {
        const hl = s.tool === 'highlighter';
        s.live = { color: s.color, width: hl ? HIGHLIGHT_WIDTH : PEN_WIDTH, points: [p], ...(hl && { highlighter: true }) };
        sendInk();
      } else if (s.tool === 'eraser') eraseAt(p);
    });
    stage.addEventListener('pointermove', (e) => {
      const p = surface.point(e);
      if (s.tool === 'laser' && !s.ended) queue({ pointer: p });
      const d = s.drag;
      if (!d || d.id !== e.pointerId) return;
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) d.moved = true;
      if (!p) return;
      if (s.live) {
        const last = s.live.points[s.live.points.length - 1];
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) < MIN_STEP) return;
        s.live.points.push(p);
        sendInk();
      } else if (s.tool === 'eraser') eraseAt(p);
      else if (s.tool === 'none' && s.zoom > 1 && d.p && d.moved) {
        // 잡은 지점이 커서 아래에 머물도록 중심을 옮긴다.
        setView(s.zoom, [s.center[0] + d.p[0] - p[0], s.center[1] + d.p[1] - p[1]]);
      }
    });
    const endDrag = (e, cancelled) => {
      const d = s.drag;
      if (!d || d.id !== e.pointerId) return;
      s.drag = null;
      if (s.live) {
        const stroke = s.live;
        s.live = null;
        if (!cancelled) {
          if (stroke.points.length === 1) stroke.points.push([...stroke.points[0]]); // 점 찍기
          const ink = inkOf(s.page);
          commit(ink, [...ink.strokes, stroke]);
        }
        sendInk();
        chrome();
      } else if (!cancelled && !d.moved && s.tool === 'none' && s.zoom === 1) next(); // 클릭 = 다음
    };
    stage.addEventListener('pointerup', (e) => endDrag(e, false));
    stage.addEventListener('pointercancel', (e) => endDrag(e, true));
    stage.addEventListener('pointerleave', () => { if (s.tool === 'laser') queue({ pointer: null }); });
    stage.addEventListener('wheel', (e) => {
      if (!e.ctrlKey && !e.metaKey) return; // 핀치/Ctrl+휠만 확대
      e.preventDefault();
      zoomBy(Math.exp(-e.deltaY / 240), surface.point(e) || undefined);
    }, { passive: false });
    ended.addEventListener('click', () => next());

    // ── 단일 화면: 컨트롤 자동 숨김 ──
    function reveal() {
      root.classList.remove('pz-idle');
      clearTimeout(s.idleTimer);
      if (layout !== 'single') return;
      s.idleTimer = setTimeout(() => {
        if (alive() && !s.overlay && !bar.matches(':hover') && !bar.contains(document.activeElement)) root.classList.add('pz-idle');
      }, IDLE_MS);
    }
    root.addEventListener('pointermove', reveal);
    root.addEventListener('pointerdown', reveal);

    // ── 타이머 ──
    const elapsed = () => s.timer.acc + (s.timer.running ? Date.now() - s.timer.since : 0);
    function toggleTimer() {
      if (s.timer.running) s.timer.acc = elapsed();
      else s.timer.since = Date.now();
      s.timer.running = !s.timer.running;
      tick();
    }
    function resetTimer() {
      s.timer.acc = 0;
      s.timer.since = Date.now();
      tick();
    }
    function tick() {
      const now = new Date();
      const clock = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
      if (clockEl.textContent !== clock) clockEl.textContent = clock;
      const text = formatElapsed(elapsed());
      if (elapsedEl.textContent !== text) elapsedEl.textContent = text;
      const running = s.timer.running;
      if (pauseBtn.dataset.running !== String(running)) {
        pauseBtn.dataset.running = String(running);
        pauseBtn.innerHTML = running ? ICON.pause : ICON.play;
        const label = running ? '타이머 일시정지' : '타이머 계속';
        pauseBtn.setAttribute('aria-label', label);
        pauseBtn.dataset.tip = `${label} (T)`;
        elapsedEl.classList.toggle('pz-paused', !running);
      }
    }
    const ticker = setInterval(tick, 250);

    // ── 노트 ──
    function noteZoom(dir) {
      s.noteScale = clamp(Math.round((s.noteScale + dir * 0.15) * 100) / 100, 0.7, 2.5);
      notesBody.style.setProperty('--pz-note-scale', s.noteScale);
    }

    // ── 화면 상태 반영 ──
    function chrome() {
      root.dataset.tool = s.tool;
      root.toggleAttribute('data-ended', s.ended);
      root.toggleAttribute('data-zoomed', s.zoom > 1);
      countBtn.textContent = `${s.page} / ${count}`;
      prevBtn.disabled = s.page <= 1 && !s.ended && !s.blank;
      for (const [name, btn] of Object.entries(toolBtns)) btn.setAttribute('aria-pressed', String(s.tool === name));
      swatches.forEach((sw, i) => sw.setAttribute('aria-checked', String(COLORS[i] === s.color)));
      const ink = s.ink.get(s.page);
      undoBtn.disabled = !ink?.undo.length;
      clearBtn.disabled = !ink?.strokes.length;
      blackBtn.setAttribute('aria-pressed', String(s.blank === 'black'));
      whiteBtn.setAttribute('aria-pressed', String(s.blank === 'white'));
      zoomBtn.textContent = `${Math.round(s.zoom * 100)}%`;
      badge.textContent = s.blank ? `청중 화면: ${s.blank === 'black' ? '검은 화면' : '흰 화면'}` : '';
      nextLabel.textContent = s.page < count ? `다음 슬라이드 · ${s.page + 1}` : '다음 슬라이드';
      if (s.notesPage !== s.page) {
        s.notesPage = s.page;
        const note = String(cfg.notes?.[s.page] ?? '').trim();
        notesBody.textContent = note || '이 슬라이드에는 발표자 노트가 없습니다.';
        notesBody.classList.toggle('pz-empty', !note);
        notesBody.scrollTop = 0;
        live.textContent = `슬라이드 ${s.page} / ${count}`;
      }
    }
    function say(text, ms = 1800) {
      toast.textContent = text;
      toast.classList.add('pz-on');
      clearTimeout(s.toastTimer);
      s.toastTimer = setTimeout(() => toast.classList.remove('pz-on'), ms);
    }

    // ── 오버레이: 슬라이드 그리드 / 단축키 ──
    function closeOverlay() {
      if (!s.overlay) return;
      s.overlayClose?.();
      s.overlay.remove();
      s.overlay = s.overlayKey = s.overlayClose = null;
      root.focus({ preventScroll: true });
      reveal();
    }
    function openOverlay(title, body, cls) {
      closeOverlay();
      const panel = el('div', { class: `pz-overlay ${cls}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        el('div', { class: 'pz-overlay-head' },
          el('h2', { text: title }),
          iconButton({ icon: 'exit', label: '닫기', key: 'Esc', onClick: () => closeOverlay(), cls: 'pz-tip-down' })),
        body);
      s.overlay = panel;
      root.append(panel);
      reveal();
      return panel;
    }
    function openGrid() {
      const list = el('div', { class: 'pz-grid-list' });
      const items = [];
      for (let n = 1; n <= count; n++) {
        const img = el('img', { alt: '', draggable: 'false' });
        const item = el('button', { type: 'button', class: 'pz-thumb', 'data-page': n,
          'aria-label': `슬라이드 ${n}`, 'aria-current': n === s.page ? 'true' : null,
          onclick: () => { closeOverlay(); goTo(n); } },
          el('span', { class: 'pz-thumb-frame' }, img), el('span', { class: 'pz-thumb-num', text: String(n) }));
        items.push(item);
        list.append(item);
      }
      const panel = openOverlay('모든 슬라이드', list, 'pz-grid');

      // 보이는 썸네일만, 한 번에 하나씩 그린다(본 슬라이드 렌더를 굶기지 않도록).
      const want = [];
      let busy = false;
      const pump = async () => {
        if (busy) return;
        busy = true;
        while (want.length && alive() && s.overlay === panel) {
          const n = want.shift();
          const img = items[n - 1].querySelector('img');
          if (img.src) continue;
          try {
            if (!s.thumbs.has(n)) s.thumbs.set(n, await cfg.render(n, THUMB_WIDTH));
            img.src = s.thumbs.get(n);
          } catch { /* 이 썸네일은 번호만 보인다 */ }
        }
        busy = false;
      };
      const io = new IntersectionObserver((entries) => {
        for (const en of entries) {
          if (!en.isIntersecting) continue;
          io.unobserve(en.target);
          want.push(Number(en.target.dataset.page));
        }
        pump();
      }, { root: list, rootMargin: '200px' });
      items.forEach((it) => io.observe(it));
      s.overlayClose = () => io.disconnect();

      const focusItem = (i) => { const it = items[clamp(i, 0, count - 1)]; it.focus(); it.scrollIntoView({ block: 'nearest' }); };
      s.overlayKey = (e) => {
        const i = items.indexOf(document.activeElement);
        const cols = Math.max(1, items.filter((it) => it.offsetTop === items[0].offsetTop).length);
        const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -cols, ArrowDown: cols }[e.key];
        if (e.key === 'Escape' || e.code === 'KeyG') closeOverlay();
        else if (step) focusItem((i < 0 ? s.page - 1 : i) + step);
        else if (e.key === 'Home') focusItem(0);
        else if (e.key === 'End') focusItem(count - 1);
        else return; // Enter/Space/Tab은 버튼 기본 동작
        e.preventDefault();
      };
      focusItem(s.page - 1);
    }
    function openHelp() {
      const rows = el('dl', { class: 'pz-keys' });
      for (const [keys, what] of SHORTCUTS) rows.append(el('dt', { text: keys }), el('dd', { text: what }));
      openOverlay('단축키', rows, 'pz-help');
      s.overlayKey = (e) => {
        if (e.key === 'Tab' || e.key === 'Shift' || e.metaKey || e.ctrlKey) return;
        closeOverlay();
        e.preventDefault();
      };
    }

    // ── 키보드 ──
    function typeDigit(d) {
      s.digits = (s.digits + d).slice(-4);
      say(`슬라이드 ${s.digits} — Enter로 이동`, 2500);
      clearTimeout(s.digitTimer);
      s.digitTimer = setTimeout(() => { s.digits = ''; }, 2500);
    }
    function escape() {
      if (s.zoom > 1) setView(1, [0.5, 0.5]);
      else if (s.tool !== 'none') setTool('none');
      else finish(true);
    }
    // true를 돌려주면 처리한 키다(기본 동작을 막는다).
    function key(e) {
      const k = e.key;
      const c = e.code; // 글자 키는 code로 본다: 한글 입력 상태에서도 같은 자리가 같은 동작
      if (e.metaKey || e.ctrlKey) {
        if (c === 'KeyZ') undo();
        else if (c === 'Equal' || c === 'NumpadAdd') zoomBy(1.25);
        else if (c === 'Minus' || c === 'NumpadSubtract') zoomBy(1 / 1.25);
        else if (c === 'Digit0') setView(1, [0.5, 0.5]);
        else return false;
        return true;
      }
      if (e.altKey) return false;
      const digit = !e.shiftKey && /^(Digit|Numpad)(\d)$/.exec(c);
      if (digit) {
        if (digit[2] === '0' && !s.digits) setView(1, [0.5, 0.5]);
        else typeDigit(digit[2]);
        return true;
      }
      const typed = s.digits;
      s.digits = '';
      if (k === 'Enter' && typed) { goTo(Number(typed)); return true; }
      if (c === 'Space' && e.shiftKey) prev();
      else if (k === 'ArrowRight' || k === 'ArrowDown' || k === 'PageDown' || k === 'Enter' || c === 'Space' || c === 'KeyN') next();
      else if (k === 'ArrowLeft' || k === 'ArrowUp' || k === 'PageUp' || k === 'Backspace') prev();
      else if (k === 'Home') goTo(1);
      else if (k === 'End') goTo(count);
      else if (k === 'Escape') escape();
      else if (c === 'KeyB' || (c === 'Period' && !e.shiftKey)) setBlank('black');
      else if (c === 'KeyW' || (c === 'Comma' && !e.shiftKey)) setBlank('white');
      else if (c === 'KeyG') openGrid();
      else if (c === 'KeyL') setTool('laser');
      else if (c === 'KeyP') setTool('pen');
      else if (c === 'KeyH') setTool('highlighter');
      else if (c === 'KeyE') setTool('eraser');
      else if (c === 'KeyC') clearInk();
      else if (c === 'KeyZ') undo();
      else if (c === 'KeyT') toggleTimer();
      else if (c === 'KeyR') resetTimer();
      else if (c === 'Equal' || c === 'NumpadAdd') zoomBy(1.25);
      else if (c === 'Minus' || c === 'NumpadSubtract') zoomBy(1 / 1.25);
      else if (c === 'BracketLeft') noteZoom(-1);
      else if (c === 'BracketRight') noteZoom(1);
      else if (k === 'F1' || (c === 'Slash' && e.shiftKey)) openHelp();
      else return false;
      return true;
    }
    function command(name) {
      if (s.overlay) closeOverlay();
      if (name === 'next') next();
      else if (name === 'prev') prev();
      else if (name === 'first') goTo(1);
      else if (name === 'last') goTo(count);
      else if (name === 'black' || name === 'white') setBlank(name);
      else if (name === 'exit') finish(true);
    }

    function destroy() {
      clearInterval(ticker);
      clearTimeout(s.idleTimer);
      clearTimeout(s.toastTimer);
      clearTimeout(s.digitTimer);
      cancelAnimationFrame(s.raf);
      s.overlayClose?.();
      try { surface.destroy(); } catch { /* 이미 정리됨 */ }
      root.remove();
      s.cache.clear();
      s.thumbs.clear();
      s.ink.clear(); // 잉크는 쇼와 함께 사라진다
    }

    Object.assign(s, { key, command, destroy });
    show = s;
    tick();
    reveal();
    display();
  }

  // tellMain=false: 메인이 먼저 끝냈다(청중 창 닫힘·화면 분리 등) — stop을 다시 부르지 않는다.
  function finish(tellMain) {
    const s = show;
    if (!s) return;
    show = null;
    s.destroy();
    if (tellMain) stopMain();
    restoreFocus();
    try { cfg.go?.(s.page); } catch { /* 문서가 그 사이 닫힘 */ }
  }

  // ───────────────────────── 전역 키 가로채기 ─────────────────────────
  // window 캡처 단계에서 먼저 받아 앱 단축키(편집기·메뉴 핸들러)가 쇼 중에 동작하지 않게 한다.
  function onKeyDown(e) {
    if (setup) {
      e.stopImmediatePropagation();
      if (e.key === 'Escape') { e.preventDefault(); cancelSetup(); }
      else if (e.key === 'Enter' && !e.target?.closest?.('.pz-cancel')) { e.preventDefault(); setup.begin?.(); }
      return;
    }
    const s = show;
    if (!s) return;
    e.stopImmediatePropagation();
    if (s.overlay) { s.overlayKey?.(e); return; }
    if (s.key(e)) e.preventDefault();
  }
  function onKeyUp(e) {
    if (!setup && !show) return;
    e.stopImmediatePropagation();
    // Space/Enter keyup이 포커스된 버튼을 한 번 더 누르는 것을 막는다(이미 keydown에서 처리).
    if (show && !show.overlay && (e.code === 'Space' || e.key === 'Enter')) e.preventDefault();
  }
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('keypress', (e) => { if (setup || show) e.stopImmediatePropagation(); }, true);

  api?.onEnd?.(() => { if (show) finish(false); else if (setup) cancelSetup(); });
  api?.onCommand?.((name) => { show?.command(String(name)); });

  return {
    start(options) {
      if (setup || show) return;
      const count = Math.max(0, Math.floor(Number(options?.count) || 0));
      if (!count || typeof options.render !== 'function') return;
      cfg = { ...options, count, page: clamp(Math.floor(Number(options.page) || 1), 1, count) };
      lastFocus = document.activeElement;
      openSetup();
    },
    stop() {
      if (setup) cancelSetup();
      finish(true);
    },
    active: () => !!(setup || show),
  };
}
