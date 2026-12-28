// projectTabs.js — PDF 모드의 프로젝트 탭 막대와 탭 세션(순서·활성 탭) 관리.
//
// 탭은 "보이는 프로젝트(.wcproj) 절대경로" 하나로만 식별한다. 탭마다 숨은 창이나 뷰어를 두지
// 않는다(lazy): 활성 탭만 실제로 열려 있고, 전환은 app.js가 넘겨준 open(path)가 기존 프로젝트
// 저장/로드 경로로 처리한다. 이 모듈은 목록·DOM·세션 저장·경로 리맵만 맡는다.
//
// 동시성: open/close는 모두 하나의 직렬 큐를 탄다. 탭을 연달아 눌러도 프로젝트 로드가 겹치지
// 않고, 아직 시작하지 않은 전환은 마지막 클릭 하나로 합쳐진다(wanted).
//
// 경로 비교: macOS(APFS)는 한글 파일명의 NFC/NFD 표기를 같은 파일로 취급하므로 비교는 key()로
// 한다. 목록에는 main이 돌려준 원래 문자열을 그대로 두고, 실제로 열 때도 그 문자열을 쓴다.
// 다른 OS에서는 두 표기가 서로 다른 파일일 수 있어 key()가 경로를 바꾸지 않는다.
import './projectTabs.css';

const PROJECT_EXT = /\.wcproj$/i;
const IS_MAC = /mac/i.test(navigator.userAgentData?.platform || navigator.platform || '');

const key = (p) => (IS_MAC && typeof p === 'string' ? p.normalize('NFC') : p);
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && key(a) === key(b);

const isAbsolute = (p) => typeof p === 'string' && (/^([/\\]|[a-zA-Z]:[/\\])/).test(p);
const segments = (p) => p.split(/[/\\]/).filter(Boolean);
const baseName = (p) => (segments(p).pop() || p).replace(PROJECT_EXT, '');
const parentName = (p) => segments(p).slice(-2, -1)[0] || '';

// index에서 가까운 순서(오른쪽 먼저)로 나머지 항목을 돌려준다 — 닫힌 탭의 이웃 고르기용.
function nearest(list, index) {
  const out = [];
  for (let d = 1; d < list.length + 1; d++) {
    if (index + d < list.length) out.push(list[index + d]);
    if (index - d >= 0) out.push(list[index - d]);
  }
  return out;
}

/**
 * @param {{open:(path:string)=>Promise<boolean>, closeLast:()=>Promise<boolean>, onError?:(e:unknown)=>void}} deps
 *   open: 프로젝트를 열고(성공 시 스스로 adopt 호출) 성공 여부를 돌려준다.
 *   closeLast: 마지막 탭을 닫을 때 PDF pane을 비우고(홈 화면) 성공 여부를 돌려준다.
 */
export function createProjectTabs({ open, closeLast, onError = () => {} }) {
  const api = () => window.wcompare?.tabs;

  let paths = [];
  let active = null;
  let wanted = null;            // 전환 요청됐지만 아직 열리지 않은 탭
  let opening = null;           // 지금 open()이 진행 중인 탭
  let visible = false;
  let initialized = false;      // 첫 adopt/restore 전에는 빈 세션을 저장하지 않는다
  let lastSaved = '';
  let queue = Promise.resolve();
  const unavailable = new Set();   // key(path)로 담는다

  // 표기(NFC/NFD)만 다른 경로도 같은 탭으로 찾는다.
  const indexOf = (path) => (typeof path === 'string' ? paths.findIndex((p) => same(p, path)) : -1);

  // ---- DOM ----
  const bar = document.createElement('div');
  bar.id = 'project-tabs';
  bar.hidden = true;
  const list = document.createElement('div');
  list.className = 'project-tabs-list';
  list.setAttribute('role', 'tablist');
  list.setAttribute('aria-label', '열린 프로젝트');
  bar.appendChild(list);
  document.getElementById('pdfview').before(bar);

  function tabEl(path) {
    return [...list.children].find((el) => el.dataset.path === path) || null;
  }

  function updateOverflow() {
    const max = list.scrollWidth - list.clientWidth;
    bar.classList.toggle('overflow-left', list.scrollLeft > 1);
    bar.classList.toggle('overflow-right', list.scrollLeft < max - 1);
  }

  function reveal(path) {
    const el = path && tabEl(path);
    if (!el) return;
    const left = el.offsetLeft, right = left + el.offsetWidth;
    if (left < list.scrollLeft) list.scrollLeft = left;
    else if (right > list.scrollLeft + list.clientWidth) list.scrollLeft = right - list.clientWidth;
  }

  function render() {
    const focused = list.contains(document.activeElement)
      ? document.activeElement.closest('.project-tab')?.dataset.path : null;
    const nameCount = new Map();
    for (const p of paths) nameCount.set(baseName(p), (nameCount.get(baseName(p)) || 0) + 1);
    // 탭 순서에서 Tab 키로 들어올 자리는 하나뿐이다(roving tabindex).
    const tabStop = paths.includes(focused) ? focused : paths.includes(active) ? active : paths[0];

    list.replaceChildren(...paths.map((path) => {
      const name = baseName(path);
      const missing = unavailable.has(key(path));
      const el = document.createElement('div');
      el.className = 'project-tab';
      el.classList.toggle('unavailable', missing);
      el.classList.toggle('pending', path === wanted && path !== active);
      el.dataset.path = path;
      el.setAttribute('role', 'tab');
      el.setAttribute('aria-selected', String(path === active));
      if (path === wanted && path !== active) el.setAttribute('aria-busy', 'true');
      el.tabIndex = path === tabStop ? 0 : -1;
      el.title = missing ? `${path}\n열 수 없는 프로젝트입니다` : path;

      const label = document.createElement('span');
      label.className = 'project-tab-label';
      label.textContent = name;
      el.appendChild(label);
      // 같은 이름의 프로젝트가 둘 이상이면 상위 폴더로 구분한다.
      if (nameCount.get(name) > 1 && parentName(path)) {
        const dir = document.createElement('span');
        dir.className = 'project-tab-dir';
        dir.textContent = parentName(path);
        el.appendChild(dir);
      }
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'project-tab-close';
      close.tabIndex = -1;
      close.title = '탭 닫기';
      close.setAttribute('aria-label', `${name} 탭 닫기`);
      close.textContent = '×';
      el.appendChild(close);
      return el;
    }));

    bar.hidden = !visible || paths.length === 0;
    if (focused) tabEl(focused)?.focus({ preventScroll: true });
    updateOverflow();
  }

  // ---- 세션 저장 ----
  function save(force = false) {
    if (!initialized) return;
    const session = { paths: [...paths], active };
    const key = JSON.stringify(session);
    if (!force && key === lastSaved) return;
    lastSaved = key;
    try { api()?.save?.(session); } catch (e) { onError(e); }
  }

  function commit() { render(); save(); }

  // ---- 직렬 큐 ----
  function enqueue(task) {
    const run = queue.then(task);
    queue = run.catch(() => {});
    return run.catch((e) => { onError(e); return false; });
  }

  // 목록에 있는 탭만 연다 — 임의 경로는 열지 않는다.
  async function tryOpen(path) {
    if (indexOf(path) < 0) return false;
    let ok = false;
    opening = path;
    try { ok = !!(await open(path)); } catch (e) { onError(e); } finally { opening = null; }
    if (indexOf(path) < 0) return ok;              // 여는 동안 리맵됐다
    if (ok) unavailable.delete(key(path)); else unavailable.add(key(path));
    return ok;
  }

  async function openFirst(candidates) {
    for (const p of candidates) if (await tryOpen(p)) return true;
    return false;
  }

  function select(path) {
    const target = paths[indexOf(path)];
    if (!target) return Promise.resolve(false);
    if (target === active && !wanted) return Promise.resolve(true);
    wanted = target;
    render();
    return enqueue(async () => {
      if (wanted !== target) return false;         // 더 늦은 클릭이 이겼다
      const ok = same(target, active) || await tryOpen(target);
      if (wanted === target) wanted = null;
      render();
      return ok;
    });
  }

  function remove(path) {
    const i = indexOf(path);
    if (i < 0) return -1;
    paths.splice(i, 1);
    unavailable.delete(key(path));
    if (same(wanted, path)) wanted = null;
    if (same(active, path)) active = null;
    return i;
  }

  // 큐 안에서만 부른다. 실행 시점의 상태로 판단하되, 닫는 대상은 요청받은 바로 그 탭이다.
  // 활성 탭이면 가까운 이웃을 먼저 열고(성공하면 open이 adopt로 active를 옮긴다) 그 뒤에 뺀다.
  async function closeNow(path) {
    const i = indexOf(path);
    if (i < 0) return true;                        // 기다리는 동안 이미 없어졌다
    const target = paths[i];
    if (!same(target, active)) { remove(target); commit(); return true; }
    if (await openFirst(nearest(paths, i))) { remove(target); commit(); return true; }
    const ok = !!(await closeLast());
    if (ok) remove(target);
    commit();
    return ok;
  }

  // 닫을 탭은 요청한 순간의 활성 탭으로 고정한다 — 진행 중인 전환이 끝난 뒤의 활성 탭이 아니다.
  function closeActive() {
    const requested = active;
    return enqueue(async () => {
      const target = requested ?? active;
      if (target) return closeNow(target);
      const ok = !!(await closeLast());
      commit();
      return ok;
    });
  }

  // 활성 프로젝트가 이미 닫힌 뒤(삭제 등) 탭만 정리한다 — closeLast는 부르지 않는다.
  function clearActive() {
    return enqueue(async () => {
      const path = active;
      if (!path) return false;
      const neighbors = nearest(paths, indexOf(path));
      remove(path);
      render();
      const opened = await openFirst(neighbors);
      commit();
      return opened;
    });
  }

  function closeTab(path) {
    const target = paths[indexOf(path)];
    if (!target) return Promise.resolve(false);
    // 활성 탭이거나 지금 열리는 중인 탭은 큐에서 닫는다. 바로 빼면 진행 중인 open이 끝나며
    // 탭을 되살리거나, 전환이 끝난 뒤 엉뚱한 이웃이 닫힌다.
    if (same(target, active) || same(target, opening)) return enqueue(() => closeNow(target));
    remove(target);                                // 아직 시작 안 한 전환(wanted)도 함께 취소된다
    commit();
    return Promise.resolve(true);
  }

  // ---- 공개 메서드 ----
  // 새 탭은 활성 탭 위치와 상관없이 항상 맨 끝에 붙고, 이미 있는 탭은 자리를 지킨다.
  function adopt(path, { replace = false } = {}) {
    if (typeof path !== 'string' || !path) return;
    initialized = true;
    const prev = indexOf(active);
    const existing = indexOf(path);
    if (replace && prev >= 0 && prev !== existing) {
      unavailable.delete(key(active));
      if (existing >= 0) paths.splice(prev, 1); else paths[prev] = path;
    } else if (existing < 0) {
      paths.push(path);
    }
    paths[indexOf(path)] = path;                   // 표기만 다르면 방금 실제로 열린 표기로 맞춘다
    if (same(wanted, path)) wanted = null;
    active = path;
    unavailable.delete(key(path));
    commit();
    reveal(path);
  }

  function restore(session) {
    const seen = new Set();
    const restored = (Array.isArray(session?.paths) ? session.paths : [])
      .filter((p) => isAbsolute(p) && !seen.has(key(p)) && seen.add(key(p)));
    if (!restored.length) return Promise.resolve(false);
    initialized = true;
    for (const p of restored) if (indexOf(p) < 0) paths.push(p);
    render();
    const start = restored.find((p) => same(p, session.active)) ?? restored[0];
    return enqueue(async () => {
      if (active) return true;                     // 복원보다 먼저 다른 프로젝트가 열렸다
      const i = indexOf(start);
      const ok = await openFirst(i < 0 ? [...paths] : [paths[i], ...nearest(paths, i)]);
      commit();
      return ok;
    });
  }

  function setVisible(on) {
    visible = !!on;
    bar.hidden = !visible || paths.length === 0;
    if (!bar.hidden) { updateOverflow(); reveal(active); }
  }

  // ---- 이름 변경·이동·삭제 리맵 (폴더 접두사 포함) ----
  function remap({ from, to } = {}) {
    if (typeof from !== 'string' || !from) return;
    const fromKey = key(from);
    const hit = (p) => {
      const k = key(p);
      return k === fromKey || (k.startsWith(fromKey) && /[/\\]/.test(k[fromKey.length]));
    };
    if (!paths.some(hit)) return;
    if (typeof to === 'string' && to) {
      // 접두사 뒤 나머지는 원래 표기를 살린다. from과 표기가 달라 길이가 안 맞으면 key 기준으로 자른다.
      const tail = (p) => (p.startsWith(from) ? p.slice(from.length) : key(p).slice(fromKey.length));
      const move = (p) => (typeof p === 'string' && hit(p) ? to + tail(p) : p);
      const next = [];
      for (const p of paths) {
        const moved = move(p);
        if (moved !== p) unavailable.delete(key(p));
        if (!next.some((q) => same(q, moved))) next.push(moved);
      }
      paths = next;
      // 합쳐진 탭이 있으면 목록에 남은 표기를 따른다.
      const stored = (p) => paths[indexOf(p)] ?? p;
      active = stored(move(active));
      wanted = stored(move(wanted));
    } else {
      // 삭제: 비활성 탭은 바로 뺀다. 활성 탭은 app.js가 화면을 비운 뒤 clearActive로 정리하므로
      // 여기서는 표시만 해 둔다(closeLast를 부르지 않는다).
      for (const p of paths.filter(hit)) {
        if (same(p, active)) unavailable.add(key(p)); else remove(p);
      }
    }
    commit();
  }
  try { api()?.onRemap?.(remap); } catch (e) { onError(e); }

  // ---- 이벤트 ----
  list.addEventListener('click', (e) => {
    const tab = e.target.closest('.project-tab');
    if (!tab) return;
    if (e.target.closest('.project-tab-close')) closeTab(tab.dataset.path);
    else select(tab.dataset.path);
  });
  // 가운데 버튼으로 닫기. mousedown의 기본 동작(자동 스크롤)은 막는다.
  list.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
  list.addEventListener('auxclick', (e) => {
    const tab = e.button === 1 && e.target.closest('.project-tab');
    if (tab) { e.preventDefault(); closeTab(tab.dataset.path); }
  });
  // 막대에 포커스가 있을 때만 동작하는 키 — 전역 단축키·메뉴와 겹치지 않는다.
  list.addEventListener('keydown', (e) => {
    const tab = e.target.closest('.project-tab');
    if (!tab || e.metaKey || e.ctrlKey || e.altKey) return;
    const tabs = [...list.children];
    const i = tabs.indexOf(tab);
    const focus = (el) => {
      if (!el) return;
      tabs.forEach((t) => { t.tabIndex = t === el ? 0 : -1; });
      el.focus({ preventScroll: true });
      reveal(el.dataset.path);
    };
    switch (e.key) {
      case 'ArrowRight': focus(tabs[(i + 1) % tabs.length]); break;
      case 'ArrowLeft': focus(tabs[(i - 1 + tabs.length) % tabs.length]); break;
      case 'Home': focus(tabs[0]); break;
      case 'End': focus(tabs[tabs.length - 1]); break;
      case 'Enter': case ' ': select(tab.dataset.path); break;
      case 'Delete': case 'Backspace': {
        const next = tabs[i + 1] || tabs[i - 1];
        closeTab(tab.dataset.path).then(() => tabEl(next?.dataset.path)?.focus({ preventScroll: true }));
        break;
      }
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();
  });
  // 세로 휠로도 넘치는 탭을 가로로 넘긴다.
  list.addEventListener('wheel', (e) => {
    if (list.scrollWidth <= list.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
    list.scrollLeft += e.deltaY;
    e.preventDefault();
  }, { passive: false });
  list.addEventListener('scroll', updateOverflow, { passive: true });
  new ResizeObserver(() => { updateOverflow(); reveal(active); }).observe(list);
  window.addEventListener('beforeunload', () => save(true));

  return {
    adopt,
    current: () => active,
    restore,
    closeActive,
    clearActive,
    setVisible,
    flush: () => save(true),
  };
}
