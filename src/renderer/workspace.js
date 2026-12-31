// src/renderer/workspace.js — 왼쪽 "작업 폴더" 사이드바(프로젝트 중심 파일 트리 + 프로젝트 정보).
//
// createWorkspace({ host, toggle, pathField, chooseButton, openFile, relayout, onToggle })
//  - onToggle(isOpen): 접힘/펼침이 바뀔 때마다 부른다(탐색기의 탭·접기 버튼이 같은 상태를 따른다).
//  - host: 트리를 그릴 <aside>(#pdfview의 자식, .pdf-panes 앞). 내용은 전부 여기서 만든다.
//  - toggle: 사이드바를 접고 펴는 버튼(선택). aria-pressed와 .active를 맞춰 준다.
//  - pathField / chooseButton: 설정창의 경로 표시 칸과 "폴더 선택" 버튼(선택).
//  - openFile(absolutePath, { kind, name, rel }): 항목을 클릭했을 때 부른다. kind는 'pdf'|'bundle'|'project'.
//  - relayout(): 사이드바 폭이 바뀐 뒤(접기/펴기) 부른다.
// 돌려주는 객체의 selectProject(absolutePath): 방금 만들어진(또는 열린) 프로젝트를 트리에서 고르고
//  아래 "프로젝트 정보" 칸에 포함 파일을 보여 준다. 프로젝트를 다시 열지는 않는다.
//
// 트리의 모든 항목은 루트 기준 상대경로(rel)로만 다루고, 절대경로는 main이 검증해서 돌려준 것만 쓴다.
// 폴더는 펼칠 때 한 단계씩만 읽는다(지연 로딩). 자동 프로젝트가 이미 있는 원본 PDF(entry.covered)는 숨긴다.
//
// "저장 위치"(dest)는 커서와 따로 둔다 — 폴더를 누르면 그 폴더, 파일을 누르면 그 파일의 폴더,
// 맨 위 제목을 누르면 루트. 폴더를 접어도 바뀌지 않는다. 바뀔 때마다 ipc.focus(rel)로 main에 알린다.

// 여러 항목 선택(⌘/Ctrl·Shift 클릭, ⌘A), 잘라내기·복사·붙여넣기·복제(⌘X C V D), 끌어서 이동(⌥ = 복사),
// "다른 폴더로 이동" 선택기는 모두 ipc.transfer(rels, dest, copy) 하나로 처리한다.

import { createFolderPicker, inside, topLevel } from './workspaceTransfer.js';

const DRAG_TYPE = 'application/x-wcompare-workspace'; // 표식일 뿐 — 실제 끄는 항목은 내부 상태(drag)에만 둔다
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || '');
const MOD = IS_MAC ? '⌘' : 'Ctrl+';

const SVG = (body) => `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICONS = {
  caret: SVG('<path d="M6 4l4 4-4 4"/>'),
  dir: SVG('<path d="M1.8 4.2c0-.6.4-1 1-1h3l1.4 1.5h6c.6 0 1 .4 1 1v6.6c0 .6-.4 1-1 1H2.8c-.6 0-1-.4-1-1z"/>'),
  pdf: SVG('<path d="M4 1.8h5.2L12.5 5v8.2c0 .6-.4 1-1 1H4c-.6 0-1-.4-1-1V2.8c0-.6.4-1 1-1z"/><path d="M9 2v3.2h3.3M5.4 8.4h5.2M5.4 10.8h5.2"/>'),
  powerpoint: SVG('<rect x="1.8" y="2.8" width="12.4" height="8.4" rx="1"/><path d="M8 11.2v2.6M5.4 13.8h5.2M6.6 5.2v3.6l3-1.8z"/>'),
  bundle: SVG('<path d="M8 1.8l5.6 2.9v6.6L8 14.2l-5.6-2.9V4.7z"/><path d="M2.6 4.8L8 7.6l5.4-2.8M8 7.6v6.4"/>'),
  project: SVG('<rect x="1.8" y="3" width="5.4" height="10" rx="1"/><rect x="8.8" y="3" width="5.4" height="10" rx="1"/>'),
  newDir: SVG('<path d="M1.8 4.2c0-.6.4-1 1-1h3l1.4 1.5h6c.6 0 1 .4 1 1v6.6c0 .6-.4 1-1 1H2.8c-.6 0-1-.4-1-1z"/><path d="M8 7.2v3.6M6.2 9h3.6"/>'),
  import: SVG('<path d="M8 2v7.4M5.2 6.8L8 9.6l2.8-2.8M2.6 11v1.6c0 .6.4 1 1 1h8.8c.6 0 1-.4 1-1V11"/>'),
  refresh: SVG('<path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.8M13.4 2.2v2.6h-2.6"/>'),
  reveal: SVG('<path d="M9.4 2.6h4v4M13.2 2.8L8 8M6.6 3.4H3.6c-.6 0-1 .4-1 1v8c0 .6.4 1 1 1h8c.6 0 1-.4 1-1V9.4"/>'),
  choose: SVG('<circle cx="3.4" cy="8" r=".9"/><circle cx="8" cy="8" r=".9"/><circle cx="12.6" cy="8" r=".9"/>'),
  close: SVG('<path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"/>'),
  dest: SVG('<path d="M8 2v7.4M5.2 6.8L8 9.6l2.8-2.8"/><path d="M3 13.2h10"/>'),
  collapse: SVG('<path d="M4.5 3.2L8 6.2l3.5-3M4.5 12.8L8 9.8l3.5 3"/>'),
};
const KIND_LABEL = { dir: '폴더', pdf: 'PDF', powerpoint: 'PowerPoint', bundle: '프로젝트 묶음', project: '프로젝트' };
// 트리에서 PowerPoint는 PDF와 같은 종류(kind: 'pdf')로 움직이고, 아이콘·이름표만 entry.type으로 구분한다.
const lookOf = (entry) => (entry.kind === 'pdf' && entry.type === 'powerpoint' ? 'powerpoint' : entry.kind);
const SORTS = [
  { id: 'name', label: '이름순 ABC', hint: '이름순(오름차순)으로 정렬' },
  { id: 'mtime', label: '최근 수정순', hint: '수정한 날짜가 최근인 것부터 정렬' },
];
const SORT_KEY = 'wcompare.workspace.sort';

// ipcRenderer.invoke는 main의 오류를 "Error invoking remote method '…': Error: 사유"로 감싼다 — 사유만 남긴다.
const reason = (error) => String(error?.message || error || '알 수 없는 오류')
  .replace(/^Error invoking remote method '[^']+':\s*(?:[A-Za-z]*Error:\s*)?/, '');

const parentOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
const baseOf = (value) => String(value || '').split('/').filter(Boolean).pop() || '';
const join = (parent, name) => (parent ? `${parent}/${name}` : name);
// 'a/b/c' → ['a', 'a/b', 'a/b/c'] (루트는 넣지 않는다)
const chainOf = (dir) => {
  const out = [];
  for (let at = dir; at; at = parentOf(at)) out.unshift(at);
  return out;
};
const nfc = (value) => String(value).normalize('NFC');
const collator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name, className = 'workspace-icon') {
  const span = el('span', className);
  span.innerHTML = ICONS[name] || ''; // ICONS는 이 파일의 정적 문자열뿐이다(파일 이름·경로는 textContent로만 넣는다)
  return span;
}

function readSort() {
  try {
    const saved = window.localStorage.getItem(SORT_KEY);
    return SORTS.some(item => item.id === saved) ? saved : 'name';
  } catch { return 'name'; }
}

export function createWorkspace({ host, toggle, pathField, chooseButton, openFile, relayout, onToggle } = {}) {
  if (!host) throw new Error('createWorkspace: host가 필요합니다');
  const ipc = window.wcompare.workspace;
  const settings = window.wcompare.settings;

  const compact = window.matchMedia('(max-width: 840px)');
  let docked = false;
  let isOpen = false;
  let info = null; // { ok, root, name, error }
  let epoch = 0; // 루트가 바뀔 때마다 올린다 — 이전 루트에 대한 늦은 응답을 버리기 위해
  const nodes = new Map(); // rel → { entries, truncated, total } | { error }
  const loadSeq = new Map(); // rel → 최신 요청 번호(같은 폴더의 늦은 응답 버리기)
  const expanded = new Set(); // 펼친 폴더의 rel (루트는 항상 펼쳐져 있다)
  let cursor = ''; // 마지막으로 누른 항목
  let dest = ''; // 저장 위치 — PDF를 열거나 가져오거나 새 폴더를 만들 때의 대상 폴더
  let sentFocus = null; // main에 마지막으로 알린 저장 위치(같은 값은 다시 보내지 않는다)
  let active = null; // 마지막으로 연 파일
  let opening = null; // 여는 중인 항목(같은 항목을 연달아 눌러도 한 번만 연다)
  let openedAt = 0;
  let creating = null; // 새 폴더 이름을 받는 중이면 { parent }
  let rendering = false;
  let statusTimer = null;
  let lastFocusRefresh = 0;
  let sortMode = readSort();
  let project = null; // 정보 칸에 띄운 프로젝트 { rel, data, error, loading }
  let detailSeq = 0;
  let detailTimer = null;
  let selectStamp = 0; // selectProject가 불릴 때마다 올린다
  let selection = new Set(); // 여러 항목 선택(⌘/Ctrl·Shift 클릭). 평범한 클릭·화살표 이동은 비운다
  let anchor = ''; // Shift 범위 선택의 기준 항목
  let clip = null; // 잘라내기·복사해 둔 항목 { rels, cut }
  let drag = null; // 끌고 있는 항목 { rels, over, hover, timer }
  let moving = false; // 이동·복사 요청 중
  let granting = false; // "폴더 접근 허용…" 요청 중
  let stillDenied = false; // 허용을 시도했는데도 여전히 차단됨 — 시스템 설정 안내를 보여 준다
  // Done 토글(readingTools.js)이 방금 알린 값. 파일 감시·목록 다시 읽기를 기다리지 않고 ✅를 붙이고 뗀다.
  // NFC 절대경로 → { done, at, settled }. 기록이 끝난(settled) 값은 그 뒤에 시작한 목록 읽기가 오면 버린다.
  const doneOverride = new Map();

  // ----- 뼈대 -----
  host.classList.add('workspace');
  host.setAttribute('aria-label', '작업 폴더');
  host.hidden = true;
  host.replaceChildren();

  const head = el('div', 'workspace-head');
  const title = el('button', 'workspace-title');
  title.type = 'button';
  const titleText = el('span', 'workspace-title-text', '작업 폴더');
  title.append(icon('dir'), titleText);
  const actions = el('div', 'workspace-actions');
  const iconButton = (name, label, handler, className = 'workspace-action') => {
    const button = el('button', className);
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.innerHTML = ICONS[name];
    button.addEventListener('click', handler);
    return button;
  };
  const actionButton = (name, label, handler) => {
    const button = iconButton(name, label, handler);
    actions.append(button);
    return button;
  };
  const newDirButton = actionButton('newDir', '새 폴더', () => startCreate());
  const importButton = actionButton('import', 'PDF 가져오기 (PowerPoint 포함)', () => importPdfs());
  const refreshButton = actionButton('refresh', '새로 고침', () => refresh({ announce: true }));
  actionButton('reveal', 'Finder에서 보기', () => reveal());
  actionButton('choose', '작업 폴더 변경…', () => pickDir());
  head.append(title, actions);

  // 저장 위치 표시 줄
  const destBar = el('div', 'workspace-dest');
  const destText = el('span', 'workspace-dest-path');
  const destReset = iconButton('close', '저장 위치를 맨 위 폴더로 되돌리기', () => {
    setDest('');
    render();
    title.focus();
  }, 'workspace-action workspace-dest-reset');
  destBar.append(icon('dest'), el('span', 'workspace-dest-label', '저장 위치'), destText, destReset);

  // 정렬 줄
  const sortBar = el('div', 'workspace-sort');
  sortBar.setAttribute('role', 'group');
  sortBar.setAttribute('aria-label', '정렬 방식');
  sortBar.append(el('span', 'workspace-sort-label', '정렬'));
  const sortButtons = SORTS.map((item) => {
    const button = el('button', 'workspace-sort-button', item.label);
    button.type = 'button';
    button.title = item.hint;
    button.addEventListener('click', () => setSort(item.id));
    sortBar.append(button);
    return button;
  });
  sortBar.append(iconButton('collapse', '모든 폴더 접기', () => collapseAll(), 'workspace-action workspace-collapse-all'));

  const tree = el('div', 'workspace-tree');
  tree.setAttribute('role', 'tree');
  tree.setAttribute('aria-multiselectable', 'true');
  tree.setAttribute('aria-label', '작업 폴더의 폴더와 프로젝트');

  // 프로젝트 정보 칸(트리 아래)
  const props = el('section', 'workspace-props');
  props.setAttribute('aria-label', '프로젝트 정보');
  props.hidden = true;
  const propsHead = el('div', 'workspace-props-head');
  const propsName = el('span', 'workspace-props-name');
  const propsCount = el('span', 'workspace-props-count');
  const propsClose = iconButton('close', '프로젝트 정보 닫기', () => clearProject());
  propsHead.append(icon('project'), propsName, propsCount, propsClose);
  const propsBody = el('div', 'workspace-props-body');
  props.append(propsHead, propsBody);

  const status = el('div', 'workspace-status');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  host.append(head, destBar, sortBar, tree, props, status);
  const picker = createFolderPicker({ host, list: rel => ipc.list(rel), rootName: () => info?.name || '작업 폴더' });

  const createInput = el('input', 'workspace-input');
  createInput.type = 'text';
  createInput.placeholder = '새 폴더 이름';
  createInput.setAttribute('aria-label', '새 폴더 이름');
  createInput.spellcheck = false;
  createInput.maxLength = 120;

  // 작업 폴더 접근이 차단됐을 때(macOS 개인정보 보호)만 트리에 보이는 복구 버튼.
  const grantButton = el('button', 'workspace-grant', '폴더 접근 허용…');
  grantButton.type = 'button';
  grantButton.title = '현재 작업 폴더를 다시 선택해 접근을 허용합니다(작업 폴더 설정은 바뀌지 않습니다)';
  grantButton.addEventListener('click', () => grantAccess());

  // ----- 상태 표시 -----
  function say(text, { error = false, sticky = false } = {}) {
    clearTimeout(statusTimer);
    status.textContent = text || '';
    status.classList.toggle('error', !!text && error);
    status.title = text || '';
    if (text && !sticky) statusTimer = setTimeout(() => say(''), error ? 8000 : 4000);
  }
  // 사이드바가 접혀 있으면(설정창에서 폴더를 바꾸는 경우) 상태 줄이 보이지 않는다 — 그때는 알림창으로.
  function fail(error) {
    const text = reason(error);
    if (isOpen) say(text, { error: true });
    else window.alert(text);
  }

  function showDest() {
    const rootName = info?.name || '작업 폴더';
    const parts = dest ? dest.split('/') : [];
    const shown = parts.length > 2 ? ['…', parts.at(-1)] : parts.length ? parts : [rootName];
    destText.textContent = shown.join(' / ');
    const full = [info?.root || rootName, ...parts].join('/').replace(/\/{2,}/g, '/');
    destBar.title = `PDF·PowerPoint를 열거나 가져올 때 저장되는 폴더\n${full}`;
    destText.setAttribute('aria-label', `저장 위치: ${[rootName, ...parts].join(' / ')}`);
    destReset.hidden = !dest;
    title.classList.toggle('target', dest === '');
  }

  // 저장 위치를 바꾸고 main(창별 포커스)에 알린다. 마우스든 키보드든 전부 여기를 거친다.
  function setDest(rel) {
    dest = rel || '';
    showDest();
    if (sentFocus === dest) return;
    sentFocus = dest;
    try { Promise.resolve(ipc.focus?.(dest)).catch(() => {}); } catch { /* 아직 연결되지 않은 API */ }
  }

  function showInfo() {
    const root = info?.root || '';
    titleText.textContent = info?.name || '작업 폴더';
    title.title = root ? `${root}\n(누르면 저장 위치를 맨 위 폴더로 되돌립니다)` : '작업 폴더';
    if (pathField) {
      if ('value' in pathField) pathField.value = root;
      else pathField.textContent = root;
      pathField.title = root;
    }
    const usable = !!info?.ok;
    newDirButton.disabled = !usable;
    importButton.disabled = !usable;
    showDest();
  }

  function showSort() {
    sortButtons.forEach((button, index) => {
      const on = SORTS[index].id === sortMode;
      button.classList.toggle('on', on);
      button.setAttribute('aria-pressed', String(on));
    });
  }
  function setSort(next) {
    if (sortMode === next) return;
    sortMode = next;
    try { window.localStorage.setItem(SORT_KEY, next); } catch { /* 저장하지 못해도 이번 창에서는 적용된다 */ }
    showSort();
    render();
  }

  // ----- 불러오기 -----
  const visible = (rel) => {
    for (let dir = rel; dir; dir = parentOf(dir)) if (!expanded.has(dir)) return false;
    return true;
  };

  async function load(rel) {
    const at = epoch;
    const seq = (loadSeq.get(rel) || 0) + 1;
    loadSeq.set(rel, seq);
    const started = Date.now();
    try {
      const result = await ipc.list(rel);
      if (at !== epoch || loadSeq.get(rel) !== seq) return;
      nodes.set(rel, result);
      if (rel === '') stillDenied = false;
      // 기록이 끝난 뒤에 시작한 목록은 entry.done이 맞다 — 이 폴더의 임시 값은 버린다.
      const prefix = absOf(rel ? `${rel}/` : '');
      for (const [key, held] of doneOverride) {
        if (held.settled && held.at < started && key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) doneOverride.delete(key);
      }
    } catch (error) {
      if (at !== epoch || loadSeq.get(rel) !== seq) return;
      if (rel === '') nodes.set('', { entries: [], error: reason(error) });
      else {
        // 펼쳐 둔 폴더가 밖에서 지워지거나 이름이 바뀐 경우 — 조용히 접는다(부모 목록이 곧 갱신된다).
        nodes.delete(rel);
        expanded.delete(rel);
        if (cursor === rel || cursor.startsWith(`${rel}/`)) cursor = '';
        if (dest === rel || dest.startsWith(`${rel}/`)) setDest(parentOf(rel));
      }
    }
    render();
  }

  // 루트와, 지금 화면에 펼쳐져 있는 폴더만 다시 읽는다.
  // 결과: {}(읽음) · { stale }(그 사이 작업 폴더·항목이 바뀌어 버림) · { error, permission }(루트를 읽지 못함).
  // quiet면 실패를 상태 줄에 쓰지 않는다(부른 쪽이 결과로 알린다).
  async function refresh({ announce = false, quiet = false } = {}) {
    const at = epoch;
    refreshButton.classList.add('spinning');
    try {
      const next = await ipc.info();
      if (at !== epoch) return { stale: true };
      info = next;
      showInfo();
      for (const rel of [...expanded]) if (!visible(rel)) expanded.delete(rel);
      for (const rel of [...nodes.keys()]) if (rel && !expanded.has(rel)) nodes.delete(rel);
      if (!info.ok) {
        nodes.clear();
        expanded.clear();
        nodes.set('', { entries: [], error: info.error, permission: info.permission === true });
        clearProject();
        render();
        return { error: String(info.error || '작업 폴더를 읽을 수 없습니다.'), permission: rootDenied() };
      }
      reloadDetailsSoon();
      await Promise.all(['', ...expanded].map(load));
      if (at !== epoch) return { stale: true };
      if (announce) say('새로 고쳤습니다.');
      const root = nodes.get('');
      return root?.error ? { error: String(root.error), permission: rootDenied() } : {};
    } catch (error) {
      if (at !== epoch) return { stale: true };
      if (!quiet) say(reason(error), { error: true });
      return { error: reason(error) };
    } finally {
      refreshButton.classList.remove('spinning');
    }
  }

  // 수동·주기 Sync: Drive가 이미 내려받아 둔 로컬 내용을 다시 읽는다(루트 · 펼친 폴더 · 프로젝트 정보).
  // 사이드바가 접혀 있어도 읽는다. 이름 변경·새 폴더·삭제 확인·이동·끌기·폴더 선택 중에는 건드리지 않고 건너뛴다.
  let syncing = null;
  function syncNow() {
    if (syncing) return syncing;
    const busy = editing ? '이름을 바꾸는 중이라' : creating ? '새 폴더를 만드는 중이라'
      : confirming ? '삭제를 확인하는 중이라' : moving ? '항목을 옮기는 중이라' : drag ? '항목을 끄는 중이라'
        : picker.isOpen() ? '폴더를 고르는 중이라' : granting ? '폴더 접근을 허용하는 중이라' : '';
    if (busy) return Promise.resolve({ status: 'skip', message: `${busy} 작업 폴더 동기화를 건너뛰었습니다.` });
    lastFocusRefresh = Date.now(); // 창으로 돌아올 때의 다시 읽기와 겹치지 않게
    const run = syncing = refresh({ quiet: true }).then((result) => {
      if (result.stale) return { status: 'skip', message: '작업 폴더가 바뀌는 중이라 동기화를 건너뛰었습니다.' };
      if (result.permission) return { status: 'error', message: '작업 폴더 접근이 차단되어 동기화하지 못했습니다.' };
      if (result.error) return { status: 'error', message: `작업 폴더를 읽지 못했습니다 — ${result.error}` };
      return { status: 'ok' };
    }, error => ({ status: 'error', message: reason(error) }))
      .finally(() => { if (syncing === run) syncing = null; });
    return run;
  }

  function resetTree() {
    epoch += 1;
    nodes.clear();
    loadSeq.clear();
    expanded.clear();
    cursor = '';
    active = null;
    opening = null;
    editing = null;
    creating = null;
    selection.clear();
    anchor = '';
    clip = null;
    endDrag();
    picker.close();
    clearProject();
    stillDenied = false;
    sentFocus = null; // 루트가 바뀌었으니 main의 포커스도 새 루트로 다시 맞춘다
    setDest('');
  }

  // dir까지의 폴더를 모두 펼치고, 아직 읽지 않은 것만 읽는다.
  async function expandTo(dir, { reload = false } = {}) {
    const chain = chainOf(dir);
    const need = new Set(chain.filter(rel => !expanded.has(rel) || !nodes.has(rel)));
    if (reload) need.add(dir);
    for (const rel of chain) expanded.add(rel);
    render();
    await Promise.all([...need].map(load));
  }

  // ----- 완료(✅) 표시 -----
  const absOf = (rel) => nfc(`${String(info?.root || '').replace(/\/+$/, '')}/${rel}`);
  const isDone = (entry, rel) => doneOverride.get(absOf(rel))?.done ?? entry.done === true;

  window.addEventListener('wcompare:project-done', (event) => {
    const { path, done, settled } = event.detail || {};
    if (typeof path !== 'string' || !path) return;
    doneOverride.set(nfc(path.replace(/\/+$/, '')), { done: !!done, at: Date.now(), settled: !!settled });
    // 읽어 둔 목록도 고쳐 둔다 — 임시 값이 사라진 뒤에도 감시 없이 맞는 값이 남는다.
    const rel = relOf(path);
    if (rel) {
      const parent = nfc(parentOf(rel));
      const name = nfc(baseOf(rel));
      for (const [dir, node] of nodes) {
        if (nfc(dir) !== parent) continue;
        const entry = node.entries?.find(item => item?.kind === 'project' && nfc(item.name) === name);
        if (entry) entry.done = !!done;
      }
    }
    render();
  });

  // ----- 그리기 -----
  // 폴더와 파일(프로젝트·묶음·PDF)을 따로 정렬한다. 자동 프로젝트가 있는 원본 PDF는 숨긴다.
  function arrange(entries) {
    const byName = (a, b) => collator.compare(a.name, b.name);
    const order = sortMode === 'mtime'
      ? (a, b) => (Number(b.mtimeMs) || 0) - (Number(a.mtimeMs) || 0) || byName(a, b)
      : byName;
    const shown = entries.filter(entry => entry && !entry.covered);
    return [
      ...shown.filter(entry => entry.kind === 'dir').sort(order),
      ...shown.filter(entry => entry.kind !== 'dir').sort(order),
    ];
  }

  function note(text, depth, className = '') {
    const row = el('div', `workspace-note ${className}`.trim(), text);
    row.style.setProperty('--ws-depth', depth);
    return row;
  }

  function row(entry, rel, depth) {
    if (editing?.rel === rel) {
      const line = el('div', 'workspace-create');
      line.style.setProperty('--ws-depth', depth);
      line.append(el('span', 'workspace-caret'), icon(lookOf(entry)), renameInput);
      if (editing.suffix) line.append(el('span', 'workspace-extension', editing.suffix));
      return line;
    }
    const button = el('button', 'workspace-row');
    button.type = 'button';
    button.dataset.rel = rel;
    button.dataset.kind = entry.kind;
    button.style.setProperty('--ws-depth', depth);
    button.setAttribute('role', 'treeitem');
    button.setAttribute('aria-level', depth + 1);
    button.tabIndex = -1;
    const isDir = entry.kind === 'dir';
    const isDest = isDir && rel === dest;
    const look = lookOf(entry);
    if (look !== entry.kind) button.dataset.type = look;
    button.title = `${entry.name} — ${KIND_LABEL[look] || '파일'}${isDest ? ' (저장 위치)' : ''}\n우클릭으로 관리 · F2 이름 변경 · Delete 삭제\n끌어서 이동(${IS_MAC ? '⌥' : 'Ctrl/Alt'} = 복사) · ${MOD}X/C/V 이동·복사 · ${MOD}클릭 여러 개 선택`;
    button.draggable = true;
    if (isDir) {
      const open = expanded.has(rel);
      button.setAttribute('aria-expanded', String(open));
      button.classList.toggle('open', open);
    }
    const picked = selection.has(rel);
    const selected = rel === cursor || picked;
    button.setAttribute('aria-selected', String(selected));
    if (selected) button.classList.add('selected');
    if (picked && selection.size > 1) button.classList.add('picked');
    if (clip?.rels.some(item => inside(rel, item))) button.classList.add(clip.cut ? 'cut' : 'copied');
    if (drag?.rels.some(item => inside(rel, item))) button.classList.add('dragging');
    if (drag && drag.over === rel) button.classList.add('drop-target');
    if (rel === active) button.classList.add('active');
    if (isDest) button.classList.add('target');
    if (project?.rel === rel) button.classList.add('inspected');
    const caret = isDir ? icon('caret', 'workspace-caret') : el('span', 'workspace-caret');
    const more = icon('choose', 'workspace-more');
    more.title = '항목 메뉴 열기';
    more.setAttribute('aria-hidden', 'true');
    button.setAttribute('aria-haspopup', 'menu');
    button.append(caret, icon(look), el('span', 'workspace-name', entry.name), more);
    // 완료한 프로젝트: 이름 옆에 ✅. 디스크의 파일 이름·정렬은 그대로이고, 이름만 말줄임된다.
    if (entry.kind === 'project' && isDone(entry, rel)) {
      const mark = el('span', 'workspace-done', '✅');
      mark.setAttribute('role', 'img');
      mark.setAttribute('aria-label', '완료');
      more.before(mark);
      button.classList.add('done');
      button.title = button.title.replace('\n', ' · 완료\n');
    }
    return button;
  }

  function renderDir(rel, depth, out) {
    const node = nodes.get(rel);
    const first = out.length;
    try { renderDirRows(rel, depth, out, node); }
    finally {
      // 안내 줄(비어 있음 등)에 끌어다 놓아도 그 폴더가 대상이 되게 한다.
      for (let i = first; i < out.length; i++) if (!out[i].dataset.rel && out[i].dataset.dir === undefined) out[i].dataset.dir = rel;
    }
  }

  function renderDirRows(rel, depth, out, node) {
    if (creating?.parent === rel) {
      const line = el('div', 'workspace-create');
      line.style.setProperty('--ws-depth', depth);
      line.append(el('span', 'workspace-caret'), icon('dir'), createInput);
      out.push(line);
    }
    if (!node) { out.push(note('불러오는 중…', depth)); return; }
    if (node.error) { out.push(rel === '' && rootDenied() ? deniedNote() : note(node.error, depth, 'error')); return; }
    const entries = arrange(node.entries || []);
    if (!entries.length && creating?.parent !== rel) {
      out.push(note(rel ? '비어 있음' : 'PDF·PowerPoint를 가져오거나 새 폴더를 만들어 보세요.', depth));
    }
    for (const entry of entries) {
      const child = join(rel, entry.name);
      out.push(row(entry, child, depth));
      if (entry.kind === 'dir' && expanded.has(child)) renderDir(child, depth + 1, out);
    }
    if (node.truncated) out.push(note(`항목이 많아 ${node.total - node.entries.length}개는 표시하지 않았습니다.`, depth));
  }

  // ----- 접근 차단(EPERM/EACCES) 복구 -----
  // 루트 목록이 권한 때문에 막혔는가(main이 알려 준 permission, 또는 오류 문구의 코드).
  function rootDenied() {
    const node = nodes.get('');
    return !!node?.error && (node.permission === true || /\b(EPERM|EACCES)\b/.test(String(node.error)));
  }

  function deniedNote() {
    const box = el('div', 'workspace-note error workspace-denied');
    box.setAttribute('role', 'alert');
    box.append(
      el('strong', 'workspace-denied-title', '작업 폴더 접근이 차단됐습니다'),
      el('span', 'workspace-denied-text', 'macOS가 이 폴더의 내용을 읽지 못하게 막고 있습니다. 아래 버튼을 눌러 같은 폴더를 다시 선택하면 접근을 허용할 수 있습니다. 작업 폴더 설정과 파일은 바뀌지 않습니다.'),
      grantButton,
    );
    if (stillDenied) {
      box.append(el('span', 'workspace-denied-hint', '아직 차단되어 있습니다. 시스템 설정 → 개인정보 보호 및 보안 → 파일 및 폴더에서 wcompare의 접근을 허용한 뒤 다시 시도해 주세요.'));
    }
    box.append(el('span', 'workspace-denied-detail', String(nodes.get('')?.error || '')));
    return box;
  }

  // 사용자가 버튼을 눌렀을 때만 부른다. main이 같은 폴더인지·실제로 읽히는지 확인한다.
  async function grantAccess() {
    if (granting) return;
    if (typeof ipc.regrant !== 'function') { say('이 버전에서는 접근 허용을 쓸 수 없습니다.', { error: true }); return; }
    const at = epoch;
    granting = true;
    grantButton.setAttribute('aria-busy', 'true');
    try {
      const result = await ipc.regrant();
      if (!result || at !== epoch) return; // 취소
      if (!result.ok) {
        stillDenied = result.denied === true;
        nodes.set('', { entries: [], error: result.error || '폴더를 읽을 수 없습니다.', permission: stillDenied });
        say(result.error || '폴더를 읽을 수 없습니다.', { error: true });
        return;
      }
      await refresh();
      if (at !== epoch) return;
      if (rootDenied()) {
        stillDenied = true;
        say('작업 폴더 접근이 아직 차단되어 있습니다.', { error: true });
      } else if (!nodes.get('')?.error) {
        say('작업 폴더 접근을 허용했습니다.');
        title.focus();
      }
    } catch (error) {
      say(reason(error), { error: true });
    } finally {
      granting = false;
      grantButton.removeAttribute('aria-busy');
      render();
    }
  }

  const rows = () => [...tree.querySelectorAll('.workspace-row')];
  const rowOf = (rel) => rows().find(item => item.dataset.rel === rel);

  function render() {
    if (!isOpen) return;
    const focused = tree.contains(document.activeElement) ? document.activeElement : null;
    const focusedRel = focused?.dataset?.rel;
    const inputFocused = focused === createInput;
    const scroll = tree.scrollTop;
    const out = [];
    renderDir('', 0, out);
    rendering = true; // 입력 칸을 옮겨 붙일 때 나는 blur가 "취소"로 처리되지 않게
    tree.replaceChildren(...out);
    tree.scrollTop = scroll;
    const all = rows();
    const keep = focusedRel !== undefined ? all.find(item => item.dataset.rel === focusedRel) : null;
    const tabStop = keep || all.find(item => item.dataset.rel === cursor) || all[0];
    if (tabStop) tabStop.tabIndex = 0;
    if (creating && (inputFocused || creating.fresh)) {
      creating.fresh = false;
      createInput.focus();
    } else if (editing && focused === renameInput) renameInput.focus();
    else if (keep) keep.focus();
    else if (focused === grantButton && tree.contains(grantButton)) grantButton.focus();
    rendering = false;
    title.classList.toggle('target', dest === '');
  }

  // ----- 프로젝트 정보 -----
  function fileItem(file, openKeys) {
    const label = String(file?.label || '파일');
    const filePath = String(file?.path || '');
    const name = String(file?.name || baseOf(filePath) || '(이름 없음)');
    const missing = !!file?.missing;
    const item = el('details', 'workspace-file');
    item.dataset.key = `${label}\n${filePath}`;
    item.classList.toggle('missing', missing);
    item.open = openKeys.has(item.dataset.key);
    const summary = el('summary', 'workspace-file-head');
    summary.title = `${label} — ${name}${missing ? ' (파일 없음)' : ''}\n눌러서 전체 경로 보기`;
    summary.append(icon('caret', 'workspace-caret'), el('span', 'workspace-file-type', label), el('span', 'workspace-file-name', name));
    if (missing) summary.append(el('span', 'workspace-file-missing', '없음'));
    // 있는 경로는 누르면 Finder에서 보여 주는 버튼, 없는 파일·경로는 그냥 글자다.
    let pathLine;
    if (filePath && !missing) {
      pathLine = el('button', 'workspace-file-path workspace-file-reveal', filePath);
      pathLine.type = 'button';
      pathLine.dataset.path = filePath;
      pathLine.title = 'Finder에서 보기';
    } else pathLine = el('div', 'workspace-file-path', filePath || '경로 정보가 없습니다.');
    item.append(summary, pathLine);
    return item;
  }

  // 어떤 경로를 보여 줄지는 main이 프로젝트 정보를 다시 읽어 확인한다 — 여기서는 누른 줄만 알린다.
  async function revealFile(button) {
    const target = project;
    if (!target || button.dataset.busy) return; // disabled는 쓰지 않는다(포커스를 잃지 않게)
    button.dataset.busy = '1';
    try {
      await ipc.revealFile(target.rel, button.dataset.path);
    } catch (error) {
      say(reason(error), { error: true });
      if (project === target) loadDetails(); // 낡은 목록이면 지금 상태로 고친다
    } finally {
      delete button.dataset.busy;
    }
  }
  propsBody.addEventListener('click', (event) => {
    const button = event.target.closest?.('.workspace-file-reveal');
    if (!button || !propsBody.contains(button)) return;
    // 경로 글자를 끌어서 고르는 중이면(복사하려는 것) Finder를 띄우지 않는다. 키보드(Enter·Space)는 항상 실행한다.
    const picked = window.getSelection();
    if (event.detail > 0 && picked && !picked.isCollapsed && button.contains(picked.anchorNode)) return;
    revealFile(button);
  });

  function renderProps() {
    if (!project) {
      props.hidden = true;
      propsBody.replaceChildren();
      return;
    }
    const data = project.data;
    const focusedKey = propsBody.contains(document.activeElement)
      ? document.activeElement.closest('details')?.dataset.key : undefined;
    const focusedPath = focusedKey !== undefined && document.activeElement.classList.contains('workspace-file-reveal');
    const openKeys = new Set([...propsBody.querySelectorAll('details[open]')].map(item => item.dataset.key));
    const scroll = propsBody.scrollTop;
    propsName.textContent = String(data?.name || baseOf(project.rel));
    propsName.title = String(data?.path || project.rel);
    const out = [];
    if (!data) {
      propsCount.textContent = '';
      out.push(el('div', `workspace-props-note${project.error ? ' error' : ''}`, project.error || '불러오는 중…'));
    } else {
      const files = Array.isArray(data.files) ? data.files : [];
      const missing = files.filter(file => file?.missing).length;
      propsCount.textContent = `파일 ${files.length}개${missing ? ` · 없음 ${missing}개` : ''}`;
      out.push(fileItem({ label: '프로젝트', name: data.name, path: data.path }, openKeys));
      for (const file of files) out.push(fileItem(file, openKeys));
      if (!files.length) out.push(el('div', 'workspace-props-note', '포함된 파일이 없습니다.'));
    }
    props.hidden = false;
    propsBody.replaceChildren(...out);
    propsBody.scrollTop = scroll;
    if (focusedKey !== undefined) {
      const item = [...propsBody.querySelectorAll('details')].find(entry => entry.dataset.key === focusedKey);
      ((focusedPath && item?.querySelector('.workspace-file-reveal')) || item?.querySelector('summary'))?.focus();
    }
  }

  async function loadDetails({ stale = false } = {}) {
    if (!project || typeof ipc.details !== 'function') return;
    const target = project;
    const seq = ++detailSeq;
    target.loading = true;
    try {
      const data = await ipc.details(target.rel);
      if (seq !== detailSeq || project !== target) return;
      target.data = data || { name: baseOf(target.rel), path: '', files: [] };
      target.error = '';
      target.loading = false;
      renderProps();
    } catch (error) {
      if (seq !== detailSeq || project !== target) return;
      target.loading = false;
      // 보고 있던 프로젝트가 지워지거나 옮겨졌으면(다시 읽기 실패) 낡은 선택을 지운다.
      if (stale) { clearProject(); return; }
      target.error = reason(error);
      renderProps();
    }
  }

  // 같은 프로젝트를 다시 골라도 정보를 다시 읽지 않는다.
  function showProject(rel) {
    if (project?.rel === rel) return;
    clearTimeout(detailTimer);
    project = { rel, data: null, error: '', loading: false };
    renderProps();
    render();
    loadDetails();
  }

  function clearProject() {
    clearTimeout(detailTimer);
    detailSeq += 1;
    if (!project) return;
    project = null;
    renderProps();
    render();
  }

  // 작업 폴더가 바뀌면(파일 추가·삭제·메모 저장 등) 보고 있는 프로젝트 정보를 한 번만 다시 읽는다.
  function reloadDetailsSoon() {
    if (!project) return;
    clearTimeout(detailTimer);
    detailTimer = setTimeout(() => {
      if (project && (project.data || project.error)) loadDetails({ stale: !!project.data });
    }, 200);
  }

  // ----- 동작 -----
  async function toggleDir(rel, force) {
    const open = force ?? !expanded.has(rel);
    if (open) {
      expanded.add(rel);
      render();
      await load(rel);
    } else {
      // 접을 때 하위 상태는 버린다 — 다시 펼치면 새로 읽는다. 저장 위치(dest)는 그대로 둔다.
      for (const key of [...expanded]) if (key === rel || key.startsWith(`${rel}/`)) expanded.delete(key);
      for (const key of [...nodes.keys()]) if (key === rel || key.startsWith(`${rel}/`)) nodes.delete(key);
      if (cursor.startsWith(`${rel}/`)) cursor = rel;
      for (const key of [...selection]) if (key.startsWith(`${rel}/`)) selection.delete(key);
      if (anchor.startsWith(`${rel}/`)) anchor = rel;
      render();
    }
  }

  async function open(rel, kind, { force = false } = {}) {
    if (opening === rel) return; // 이미 여는 중
    if (kind === 'project' && rel === active && !force) return; // 이미 열린 프로젝트 — 정보만 보여 준다
    const at = epoch;
    const stamp = selectStamp;
    opening = rel;
    try {
      const file = await ipc.open(rel);
      if (!file.handledAsProject) await openFile?.(file.path, { kind: file.kind, name: file.name, rel: file.rel });
      if (at !== epoch) return;
      active = rel;
      openedAt = Date.now();
      // PDF·묶음을 열었는데 정보 칸이 그대로면(= selectProject로 새 프로젝트가 지정되지 않았으면) 예전 프로젝트 정보를 지운다.
      if (kind !== 'project' && project && stamp === selectStamp) clearProject();
      render();
      if (compact.matches) setOpen(false, { persist: false });
    } catch (error) {
      if (at === epoch) say(reason(error), { error: true });
    } finally {
      if (opening === rel) opening = null;
    }
  }

  function startCreate() {
    if (!info?.ok) return;
    const parent = dest;
    creating = { parent, fresh: true };
    createInput.value = '';
    if (parent) expandTo(parent);
    else render();
  }
  function cancelCreate() {
    if (!creating) return;
    creating = null;
    render();
  }
  async function commitCreate() {
    if (!creating || creating.busy) return;
    const name = createInput.value.trim();
    if (!name) { cancelCreate(); return; }
    const { parent } = creating;
    creating.busy = true;
    try {
      const made = await ipc.mkdir(parent, name);
      creating = null;
      cursor = made.rel;
      setDest(made.rel);
      say(`'${made.name}' 폴더를 만들었습니다.`);
      await load(parent);
      rowOf(made.rel)?.focus();
    } catch (error) {
      if (creating) creating.busy = false;
      say(reason(error), { error: true });
      createInput.focus();
      createInput.select();
    }
  }
  createInput.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.isComposing || event.keyCode === 229) return; // 한글 조합 중의 Enter는 확정이 아니다
    if (event.key === 'Enter') { event.preventDefault(); commitCreate(); }
    else if (event.key === 'Escape') { event.preventDefault(); cancelCreate(); }
  });
  createInput.addEventListener('blur', () => {
    if (rendering || !creating || creating.busy) return;
    if (createInput.value.trim()) commitCreate();
    else cancelCreate();
  });

  async function importPdfs() {
    if (!info?.ok) return;
    const target = dest;
    try {
      const result = await ipc.importPdfs(target);
      if (!result) return;
      if (target) await expandTo(target, { reload: true });
      else await load('');
      const { copied, skipped } = result;
      const parts = [];
      if (copied.length) parts.push(`문서 ${copied.length}개를 가져왔습니다.`);
      if (skipped.length) parts.push(`${skipped.length}개 건너뜀 — ${skipped.slice(0, 3).map(item => `${item.name}: ${item.reason}`).join(' / ')}`);
      say(parts.join(' ') || '가져온 파일이 없습니다.', { error: !copied.length });
      if (copied.length) {
        cursor = copied[copied.length - 1].rel;
        render();
        rowOf(cursor)?.scrollIntoView({ block: 'nearest' });
      }
    } catch (error) {
      say(reason(error), { error: true });
    }
  }

  // 밖에서 끌어다 놓은 PDF들을 target 폴더의 프로젝트로 등록한다. 저장 위치·선택·열린 문서는 바꾸지 않는다.
  async function registerDropped(files, target = dest) {
    const list = Array.from(files || []);
    if (!list.length) return;
    // 사이드바가 접혀 있으면 상태 줄이 보이지 않는다 — 결과는 알림창으로.
    const report = (text, error) => {
      if (isOpen) say(text, { error });
      else window.alert(text);
    };
    if (!info?.ok) info = await ipc.info();
    if (!info?.ok) { report(info?.error || '작업 폴더를 읽을 수 없습니다.', true); return; }
    if (isOpen) say(`PDF ${list.length}개를 등록하는 중…`, { sticky: true });
    try {
      const { added, reused, failed } = await ipc.registerDropped(target, list);
      if (isOpen) {
        if (target) await expandTo(target, { reload: true });
        else await load('');
      }
      const parts = [`PDF ${added.length}개를 등록했습니다.`];
      if (reused.length) parts.push(`${reused.length}개는 이미 있는 프로젝트를 사용합니다.`);
      if (failed.length) parts.push(`${failed.length}개 실패 — ${failed.map(item => `${item.name}: ${item.reason}`).join(' / ')}`);
      report(parts.join(' '), failed.length > 0);
    } catch (error) {
      report(reason(error), true);
    }
  }

  async function reveal() {
    try { await ipc.reveal(cursor); }
    catch (error) { say(reason(error), { error: true }); }
  }

  // 폴더가 실제로 바뀌면 main이 모든 창에 workspace:changed{root:true}를 보낸다 — 화면 갱신은 거기서 한다.
  async function pickDir() {
    try {
      const next = await ipc.pickDir();
      if (next && isOpen) say('작업 폴더를 바꿨습니다.');
    } catch (error) {
      fail(error);
    }
  }

  // 절대경로 → 루트 기준 상대경로. 작업 폴더 밖이면 null.
  function relOf(absolutePath) {
    const root = String(info?.root || '').replace(/\/+$/, '');
    const abs = String(absolutePath || '').replace(/\/+$/, '');
    if (!root || !abs) return null;
    if (abs.startsWith(`${root}/`)) return abs.slice(root.length + 1);
    const nRoot = nfc(root);
    const nAbs = nfc(abs);
    return nAbs.startsWith(`${nRoot}/`) ? nAbs.slice(nRoot.length + 1) : null;
  }

  // PDF를 연 뒤 app.js가 부른다 — 새로 만들어진 프로젝트를 트리에서 고르고 정보를 보여 준다(다시 열지는 않는다).
  async function selectProject(absolutePath, isCurrent = () => true) {
    selectStamp += 1;
    const at = epoch;
    try {
      const next = await ipc.info();
      if (at !== epoch) return false;
      info = next;
      showInfo();
    } catch { /* 이전에 읽어 둔 정보로 계속한다 */ }
    if (!isCurrent()) return false;
    const rel = info?.ok ? relOf(absolutePath) : null;
    if (!rel) { clearProject(); return false; } // 작업 폴더 밖의 프로젝트 — 낡은 정보는 남기지 않는다
    const parent = parentOf(rel);
    cursor = rel;
    active = rel;
    openedAt = Date.now();
    // 로딩 중 사용자가 선택한 다음 저장 위치를 뒤늦은 PDF 표시로 바꾸지 않는다.
    showProject(rel);
    for (const dir of chainOf(parent)) expanded.add(dir);
    if (isOpen) {
      // 새 프로젝트가 목록에 아직 없으면 그 폴더를 다시 읽는다.
      const listed = nodes.get(parent)?.entries?.some(entry => nfc(entry.name) === nfc(baseOf(rel)));
      await expandTo(parent, { reload: !listed });
      if (at !== epoch) return false;
      render();
      rowOf(rel)?.scrollIntoView({ block: 'nearest' });
    }
    return true;
  }

  // ----- 이벤트 -----
  title.addEventListener('click', () => {
    cursor = '';
    selection.clear();
    anchor = '';
    setDest('');
    render();
  });
  title.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
    showMenu(null);
  });

  // 이름 변경은 트리 안에서 처리한다. 확장자는 표시만 하고 main에서 유지한다.
  const renameInput = el('input', 'workspace-input workspace-rename');
  renameInput.setAttribute('aria-label', '이름 변경');
  renameInput.spellcheck = false;
  let editing = null;
  let confirming = false;

  function beginRename(rel, kind) {
    if (editing || creating || confirming) return;
    const name = baseOf(rel);
    const suffix = kind === 'dir' ? '' : name.slice(name.lastIndexOf('.'));
    const stem = name.slice(0, name.length - suffix.length);
    editing = { rel, suffix, stem };
    renameInput.value = stem;
    render();
    renameInput.focus();
    renameInput.select();
  }

  function cancelRename(restoreFocus = true) {
    if (!editing || editing.busy) return;
    const { rel } = editing;
    editing = null;
    say('');
    render();
    if (restoreFocus) rowOf(rel)?.focus();
  }

  async function commitRename() {
    const edit = editing;
    if (!edit || edit.busy) return;
    if (renameInput.value.trim() === edit.stem) return cancelRename();
    edit.busy = true;
    try {
      const result = await ipc.rename(edit.rel, renameInput.value);
      if (editing === edit) { editing = null; render(); }
      rowOf(result.rel)?.focus();
      say('이름을 변경했습니다.');
    } catch (error) {
      if (editing !== edit) return;
      edit.busy = false;
      fail(error);
      renameInput.focus();
      renameInput.select();
    }
  }

  renameInput.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') { event.preventDefault(); commitRename(); }
    if (event.key === 'Escape') { event.preventDefault(); cancelRename(); }
  });
  renameInput.addEventListener('blur', () => {
    if (rendering || editing?.busy) return;
    if (renameInput.value.trim()) commitRename();
    else cancelRename(false);
  });

  async function removeItem(rel) {
    const list = targetsOf(rel); // 여러 개를 골랐으면 한꺼번에(확인은 main이 한 번만 묻는다)
    if (confirming || editing || creating || moving || !list.length) return;
    confirming = true;
    try {
      if (await ipc.trash(list.length > 1 ? list : list[0])) {
        say(list.length > 1 ? `항목 ${list.length}개를 휴지통으로 이동했습니다.` : '휴지통으로 이동했습니다.');
        selection.clear();
        render();
        focusCursor();
      } else rowOf(rel)?.focus();
    } catch (error) { fail(error); }
    finally { confirming = false; }
  }

  // 한 창에서 바꾼 폴더 아래의 선택·펼침·저장 위치를 다른 창에서도 함께 변경한다.
  async function applyItemChange({ from, to }) {
    const matches = rel => rel && (nfc(rel) === nfc(from) || nfc(rel).startsWith(nfc(from) + '/'));
    const depth = from.split('/').length;
    const remap = rel => {
      if (!matches(rel)) return rel;
      return to && [to, ...rel.split('/').slice(depth)].join('/');
    };
    const parent = parentOf(from);
    const focused = matches(document.activeElement?.dataset.rel) || (document.activeElement === renameInput && matches(editing?.rel));
    const fallback = rows().map(row => row.dataset.rel).filter(rel => parentOf(rel) === parent);
    const index = fallback.indexOf(from);
    const next = fallback[index + 1] || fallback[index - 1] || parent;
    epoch++;
    if (matches(editing?.rel)) editing = null;
    if (creating && matches(creating.parent)) creating = null;
    active = remap(active);
    opening = remap(opening);
    cursor = remap(cursor) || (cursor ? next : '');
    selection = new Set([...selection].map(remap).filter(Boolean));
    anchor = remap(anchor) || '';
    if (clip) {
      clip.rels = clip.rels.map(remap).filter(Boolean);
      if (!clip.rels.length) clip = null;
    }
    // 방금 누른 완료 표시도 새 이름을 따라간다(지워진 항목의 것은 버린다).
    const oldAbs = absOf(from);
    for (const [key, held] of [...doneOverride]) {
      if (key !== oldAbs && !key.startsWith(`${oldAbs}/`)) continue;
      doneOverride.delete(key);
      if (to) doneOverride.set(absOf(to) + key.slice(oldAbs.length), held);
    }
    if (matches(dest)) setDest(remap(dest) || parent);
    for (const rel of [...expanded]) {
      if (!matches(rel)) continue;
      expanded.delete(rel);
      if (to) expanded.add(remap(rel));
    }
    if (matches(project?.rel)) {
      const renamed = remap(project.rel);
      if (renamed) showProject(renamed);
      else clearProject();
    }
    if (!isOpen) return;
    await refresh();
    if (focused && !editing && (document.activeElement === document.body || tree.contains(document.activeElement))) (rowOf(cursor) || title).focus();
  }

  async function showMenu(item) {
    if (editing || creating || confirming || moving) return;
    const { rel = '', kind } = item?.dataset || {};
    const at = epoch;
    // 여러 개 고른 것 중 하나를 눌렀으면 선택을 유지하고, 아니면 그 항목만 대상으로 한다.
    if (!(selection.size > 1 && selection.has(rel))) { selection.clear(); anchor = rel; }
    const list = targetsOf(rel);
    cursor = rel;
    if (kind === 'project') showProject(rel);
    render();
    rowOf(rel)?.focus();
    try {
      const action = await ipc.menu(rel, { canPaste: !!clip, count: Math.max(1, list.length) });
      if (!action || epoch !== at) return;
      switch (action) {
        case 'cut': setClip(list, true); break;
        case 'copy': setClip(list, false); break;
        case 'paste': await paste(kind === 'dir' || !rel ? rel : parentOf(rel)); break;
        case 'duplicate': await duplicate(list); break;
        case 'moveTo': await moveTo(list, rel); break;
        case 'collapseAll': collapseAll(); break;
        case 'open':
          setDest(kind === 'dir' ? rel : parentOf(rel));
          if (kind === 'dir') await toggleDir(rel, true);
          else await open(rel, kind, { force: true });
          break;
        case 'rename': beginRename(rel, kind); break;
        case 'trash': await removeItem(rel); break;
        case 'reveal': await ipc.reveal(rel); break;
        case 'copied': say('경로를 복사했습니다.'); break;
        case 'mkdir': setDest(rel); startCreate(); break;
        case 'import': setDest(rel); await importPdfs(); break;
        case 'refresh': await refresh({ announce: true }); break;
      }
    } catch (error) { fail(error); }
  }

  tree.addEventListener('contextmenu', event => {
    if (event.target.closest('input')) return;
    event.preventDefault();
    event.stopPropagation();
    showMenu(event.target.closest('.workspace-row'));
  });

  tree.addEventListener('click', (event) => {
    const item = event.target.closest('.workspace-row');
    if (!item || !tree.contains(item)) return;
    if (event.target.closest('.workspace-more')) return showMenu(item);
    // ⌘/Ctrl 클릭 = 하나씩 고르기, Shift 클릭 = 범위 — 열지 않는다. 평범한 클릭은 예전처럼 연다.
    if (event.metaKey || event.ctrlKey || event.shiftKey) { event.preventDefault(); selectWith(item, event); return; }
    const { rel, kind } = item.dataset;
    selection.clear();
    anchor = rel;
    cursor = rel;
    item.focus({ preventScroll: true });
    if (kind === 'dir') {
      setDest(rel); // 접는 클릭이어도 그 폴더가 저장 위치가 된다
      toggleDir(rel);
      return;
    }
    setDest(parentOf(rel));
    if (kind === 'project') showProject(rel);
    render();
    open(rel, kind);
  });

  // 이미 열린 프로젝트는 한 번 눌러서는 다시 열지 않는다 — 두 번 누르면 다시 불러온다.
  tree.addEventListener('dblclick', (event) => {
    const item = event.target.closest('.workspace-row');
    if (!item || item.dataset.kind !== 'project') return;
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (event.target.closest('.workspace-more') || opening || Date.now() - openedAt < 1000) return;
    open(item.dataset.rel, 'project', { force: true });
  });

  tree.addEventListener('keydown', (event) => {
    const item = event.target.closest?.('.workspace-row');
    if (!item) return;
    const all = rows();
    const index = all.indexOf(item);
    const { rel, kind } = item.dataset;
    // Shift+↑↓는 기준 항목부터 범위를 넓히고, 그 밖의 이동은 여러 항목 선택을 푼다.
    const focus = (next, extend = false) => {
      if (!next) return;
      if (extend) {
        if (!anchor || !rowOf(anchor)) anchor = rel;
        selectRange(anchor, next.dataset.rel);
      } else {
        selection.clear();
        anchor = next.dataset.rel;
      }
      cursor = next.dataset.rel;
      render();
      rowOf(cursor)?.focus();
    };
    switch (event.key) {
      case 'Backspace':
      case 'Delete':
      case 'F2':
        if (event.isComposing || event.ctrlKey || event.altKey || event.shiftKey) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        cursor = rel;
        render();
        if (event.key === 'F2') beginRename(rel, kind);
        else removeItem(rel);
        return;
      case 'ArrowDown': focus(all[index + 1], event.shiftKey); break;
      case 'ArrowUp': focus(all[index - 1], event.shiftKey); break;
      case 'Home': focus(all[0]); break;
      case 'End': focus(all[all.length - 1]); break;
      case 'ArrowRight':
        if (kind !== 'dir') return;
        if (expanded.has(rel)) focus(all[index + 1]);
        else { cursor = rel; setDest(rel); toggleDir(rel, true); }
        break;
      case 'ArrowLeft':
        if (kind === 'dir' && expanded.has(rel)) { cursor = rel; setDest(rel); toggleDir(rel, false); }
        else focus(all.find(other => other.dataset.rel === parentOf(rel)));
        break;
      default: return;
    }
    event.preventDefault();
  });

  // ----- 여러 항목 선택 -----
  // 동작의 대상: 여러 개 고른 것 중 하나에서 시작했으면 고른 것 전부(하위 항목은 상위에 묻어 간다), 아니면 그 항목 하나.
  function targetsOf(rel) {
    if (selection.size > 1 && selection.has(rel)) return topLevel([...selection]);
    return rel ? [rel] : [];
  }

  function selectRange(from, to) {
    const order = rows().map(item => item.dataset.rel);
    const b = order.indexOf(to);
    if (b < 0) return;
    const a = order.includes(from) ? order.indexOf(from) : b;
    selection = new Set(order.slice(Math.min(a, b), Math.max(a, b) + 1));
  }

  function selectWith(item, event) {
    const { rel } = item.dataset;
    if (event.shiftKey) {
      if (!anchor || !rowOf(anchor)) anchor = rowOf(cursor) ? cursor : rel;
      selectRange(anchor, rel);
      cursor = rel;
    } else {
      if (!selection.size && cursor && cursor !== rel && rowOf(cursor)) selection.add(cursor);
      if (selection.has(rel)) {
        selection.delete(rel);
        cursor = selection.size ? [...selection].at(-1) : rel;
      } else {
        selection.add(rel);
        cursor = rel;
      }
      anchor = rel;
    }
    render();
    rowOf(rel)?.focus({ preventScroll: true });
    if (selection.size > 1) say(`${selection.size}개 선택됨`);
  }

  function selectAll() {
    const order = rows().map(item => item.dataset.rel);
    if (!order.length) return;
    selection = new Set(order);
    anchor = order[0];
    render();
    say(`${order.length}개 선택됨`);
  }

  // 이동·삭제 뒤 커서 항목으로 포커스를 되돌린다(목록을 다시 읽는 중이면 잠깐 기다린다).
  function focusCursor(tries = 12) {
    const now = document.activeElement;
    if (now && now !== document.body && !host.contains(now)) return; // 사용자가 다른 곳으로 옮겨 갔다
    if (editing || creating || picker.isOpen() || !isOpen) return;
    if (tree.contains(now) && now.dataset?.rel === cursor) return;
    const item = cursor ? rowOf(cursor) : null;
    if (item) { item.focus(); item.scrollIntoView({ block: 'nearest' }); return; }
    if (cursor && tries > 0) setTimeout(() => focusCursor(tries - 1), 80);
    else if (!tree.contains(now)) title.focus();
  }

  function collapseAll() {
    const top = rel => rel.split('/')[0];
    const hadFocus = tree.contains(document.activeElement);
    expanded.clear();
    for (const key of [...nodes.keys()]) if (key) nodes.delete(key);
    if (cursor) cursor = top(cursor);
    anchor = anchor && top(anchor);
    selection = new Set([...selection].filter(rel => !rel.includes('/')));
    render();
    if (hadFocus && !tree.contains(document.activeElement)) (rowOf(cursor) || title).focus();
    say('모든 폴더를 접었습니다.');
  }

  // ----- 이동·복사 -----
  const whereLabel = dir => (dir ? `'${baseOf(dir)}' 폴더` : '맨 위 폴더');
  // 폴더를 자기 자신(또는 그 하위)으로 옮기거나, 이미 있는 폴더로 "이동"하는 것은 할 일이 없다.
  const canDrop = (rels, target, copy) => !rels.some(rel => inside(target, rel))
    && (copy || rels.some(rel => parentOf(rel) !== target));

  // rels를 target 폴더(''=맨 위)로 옮기거나 복사한다. 이동은 main이 항목마다 workspace:changed{item}을 보내므로
  // 열린 프로젝트·정보 칸·저장 위치·펼침 상태는 applyItemChange가 새 경로로 바꿔 준다.
  async function transfer(rels, target, copy) {
    if (moving || editing || creating || confirming || !info?.ok) return false;
    const list = topLevel(rels);
    if (!list.length) return false;
    const verb = copy ? '복사' : '이동';
    const bad = list.find(rel => inside(target, rel));
    if (bad) { say(`'${baseOf(bad)}' 폴더를 자기 자신 안으로 ${verb}할 수 없습니다.`, { error: true }); return false; }
    const work = copy ? list : list.filter(rel => parentOf(rel) !== target);
    if (!work.length) { say(`이미 ${whereLabel(target)}에 있습니다.`); return false; }
    if (typeof ipc.transfer !== 'function') { say('이 버전에서는 이동·복사를 쓸 수 없습니다.', { error: true }); return false; }
    moving = true;
    host.classList.add('busy');
    try {
      const result = await ipc.transfer(work, target, !!copy);
      const made = (result?.items || []).map(item => item?.to).filter(Boolean);
      const errors = (result?.errors || []).map(String);
      if (made.length) {
        for (const dir of chainOf(target)) expanded.add(dir);
        cursor = made[0];
        anchor = made[0];
        selection = new Set(made.length > 1 ? made : []);
      }
      if (errors.length) {
        say(`${made.length}개 ${verb}, ${errors.length}개 실패 — ${errors.slice(0, 2).join(' / ')}`, { error: true });
      } else if (made.length) {
        say(made.length === 1
          ? `'${baseOf(made[0])}' 항목을 ${whereLabel(target)}로 ${verb}했습니다.`
          : `항목 ${made.length}개를 ${whereLabel(target)}로 ${verb}했습니다.`);
      }
      await refresh();
      render();
      if (made.length) focusCursor();
      return made.length > 0;
    } catch (error) {
      fail(error);
      return false;
    } finally {
      moving = false;
      host.classList.remove('busy');
    }
  }

  function setClip(rels, cut) {
    const list = topLevel(rels);
    if (!list.length) return;
    clip = { rels: list, cut };
    render();
    const what = list.length === 1 ? `'${baseOf(list[0])}'` : `항목 ${list.length}개`;
    say(`${what} ${cut ? '잘라냄' : '복사함'} — 붙여 넣을 폴더에서 ${MOD}V (Esc 취소)`);
  }

  async function paste(dir) {
    const held = clip;
    if (!held) { say('붙여 넣을 항목이 없습니다.'); return; }
    const done = await transfer(held.rels, dir, !held.cut);
    if (done && held.cut && (clip === held || !clip)) { clip = null; render(); }
  }

  // 같은 폴더에 사본을 만든다(이름은 main이 겹치지 않게 정한다).
  async function duplicate(rels) {
    const groups = new Map();
    for (const rel of topLevel(rels)) {
      const parent = parentOf(rel);
      groups.set(parent, [...(groups.get(parent) || []), rel]);
    }
    for (const [parent, group] of groups) await transfer(group, parent, true);
  }

  async function moveTo(rels, rel) {
    const list = topLevel(rels);
    if (!list.length || moving) return;
    const target = await picker.pick({ start: parentOf(list[0]), exclude: list, count: list.length });
    if (target === null) { focusCursor(0); return; } // 취소(작업 폴더가 바뀌어 닫힌 경우 포함)
    if (!(await transfer(list, target, false))) (rowOf(rel) || rowOf(cursor) || title).focus();
  }

  // ----- 단축키(트리·제목에 포커스가 있을 때만 — 입력 칸과 정보 칸의 복사는 건드리지 않는다) -----
  host.addEventListener('keydown', (event) => {
    const from = event.target;
    if (!(from instanceof Element) || from.closest('input, textarea, select, [contenteditable]')) return;
    if (!(tree.contains(from) || head.contains(from))) return;
    if (event.isComposing || event.keyCode === 229 || event.altKey) return;
    const item = from.closest('.workspace-row');
    const rel = item?.dataset.rel || '';
    const dir = !item || item.dataset.kind === 'dir' ? rel : parentOf(rel);
    const mod = event.metaKey || event.ctrlKey;
    let run = null;
    if (event.key === 'Escape') {
      if (mod || event.shiftKey || (!clip && selection.size < 2)) return;
      run = () => {
        clip = null;
        selection.clear();
        say('');
        render();
      };
    } else if (!mod) return;
    else if (event.shiftKey) {
      if (event.code === 'KeyN') run = () => { setDest(dir); startCreate(); };
    } else {
      // 한글 입력 상태에서도 같은 자리의 키가 듣도록 event.code로 본다.
      switch (event.code) {
        case 'KeyX': if (item) run = () => setClip(targetsOf(rel), true); break;
        case 'KeyC': if (item) run = () => setClip(targetsOf(rel), false); break;
        case 'KeyV': if (clip) run = () => paste(dir); break;
        case 'KeyD': if (item) run = () => duplicate(targetsOf(rel)); break;
        case 'KeyA': if (tree.contains(from)) run = selectAll; break;
      }
    }
    if (!run) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat || editing || creating || confirming || moving) return;
    run();
  });

  // ----- 끌어서 놓기(사이드바 안의 항목은 이동·복사, 밖에서 끌어온 파일은 프로젝트로 등록) -----
  const externalFiles = event => !drag && [...(event.dataTransfer?.types || [])].includes('Files');
  const wantsCopy = event => event.altKey || (!IS_MAC && event.ctrlKey);

  // 포인터 아래의 대상 폴더: 폴더 줄 = 그 폴더, 파일 줄 = 그 파일의 폴더, 빈 곳·제목 = 맨 위 폴더. null = 놓을 수 없는 곳.
  function dropDir(event) {
    const at = event.target;
    if (!(at instanceof Element) || picker.isOpen()) return null;
    if (props.contains(at) || status.contains(at)) return null;
    if (!tree.contains(at)) return '';
    const item = at.closest('.workspace-row');
    if (item) return item.dataset.kind === 'dir' ? item.dataset.rel : parentOf(item.dataset.rel);
    return at.closest('[data-dir]')?.dataset.dir || '';
  }

  function markDrop(over) {
    if (drag) drag.over = over;
    for (const item of tree.querySelectorAll('.drop-target')) item.classList.remove('drop-target');
    tree.classList.toggle('drop-root', over === '');
    title.classList.toggle('drop-target', over === '');
    if (over) rowOf(over)?.classList.add('drop-target');
  }

  // 접힌 폴더 위에 잠깐 머물면 펼친다.
  function hoverExpand(rel) {
    if (!drag || drag.hover === rel) return;
    clearTimeout(drag.timer);
    drag.hover = rel;
    if (rel) drag.timer = setTimeout(() => { if (drag?.hover === rel && !expanded.has(rel)) toggleDir(rel, true); }, 650);
  }

  // 사이드바 밖(PDF 영역)의 끌어 놓기 처리기가 내부 항목을 PDF로 착각하지 않게 막는다.
  function shield(event) {
    if (drag && !host.contains(event.target)) event.stopPropagation();
  }
  // 끄는 줄이 다시 그려져 dragend를 놓쳤을 때를 대비 — 끄는 동안에는 mousemove가 오지 않는다.
  function strayMove(event) {
    if (drag && event.buttons === 0 && Date.now() - drag.since > 300) endDrag();
  }

  function endDrag() {
    if (!drag) return;
    clearTimeout(drag.timer);
    drag = null;
    markDrop(null);
    host.classList.remove('drag-copy', 'dragging-items');
    for (const type of ['dragenter', 'dragover', 'drop']) window.removeEventListener(type, shield, true);
    window.removeEventListener('mousemove', strayMove, true);
    render();
  }

  tree.addEventListener('dragstart', (event) => {
    const item = event.target instanceof Element ? event.target.closest('.workspace-row') : null;
    if (!item || editing || creating || confirming || moving || !info?.ok || picker.isOpen()) { event.preventDefault(); return; }
    endDrag();
    const { rel } = item.dataset;
    const rels = targetsOf(rel); // 고른 것 중 하나를 끌면 전부, 아니면 그 줄만
    drag = { rels, over: null, hover: null, timer: 0, since: Date.now() };
    event.stopPropagation();
    event.dataTransfer.effectAllowed = 'copyMove';
    event.dataTransfer.setData(DRAG_TYPE, String(rels.length));
    if (rels.length > 1) {
      const ghost = el('div', 'workspace-drag-ghost', `항목 ${rels.length}개`);
      document.body.append(ghost);
      event.dataTransfer.setDragImage(ghost, -10, -6);
      setTimeout(() => ghost.remove(), 0);
    }
    // 끄는 그림이 만들어진 뒤에 흐리게 표시한다(지금 바꾸면 끄는 그림도 흐려진다).
    requestAnimationFrame(() => {
      if (!drag) return;
      host.classList.add('dragging-items');
      for (const other of rows()) other.classList.toggle('dragging', drag.rels.some(from => inside(other.dataset.rel, from)));
    });
    item.addEventListener('dragend', endDrag, { once: true });
    for (const type of ['dragenter', 'dragover', 'drop']) window.addEventListener(type, shield, true);
    window.addEventListener('mousemove', strayMove, true);
  });

  function onDragOver(event) {
    if (externalFiles(event)) {
      // PDF 영역의 좌우 열기 처리기(#pdfview)까지 올라가지 않게 여기서 끝낸다.
      event.preventDefault();
      event.stopPropagation();
      const target = info?.ok ? dropDir(event) : null;
      event.dataTransfer.dropEffect = target === null ? 'none' : 'copy';
      markDrop(target);
      return;
    }
    if (!drag) return;
    event.stopPropagation();
    const target = dropDir(event);
    const copy = wantsCopy(event);
    host.classList.toggle('drag-copy', copy);
    const item = event.target instanceof Element && tree.contains(event.target) ? event.target.closest('.workspace-row') : null;
    const hovered = item?.dataset.kind === 'dir' ? item.dataset.rel : null;
    hoverExpand(hovered && !expanded.has(hovered) && !drag.rels.some(rel => inside(hovered, rel)) ? hovered : null);
    const box = tree.getBoundingClientRect();
    if (event.clientX >= box.left && event.clientX <= box.right) {
      if (event.clientY > box.top && event.clientY < box.top + 22) tree.scrollTop -= 10;
      else if (event.clientY < box.bottom && event.clientY > box.bottom - 22) tree.scrollTop += 10;
    }
    if (target === null || !canDrop(drag.rels, target, copy)) {
      if (drag.over !== null) markDrop(null);
      event.dataTransfer.dropEffect = 'none';
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = copy ? 'copy' : 'move';
    if (drag.over !== target) markDrop(target);
  }
  host.addEventListener('dragenter', onDragOver);
  host.addEventListener('dragover', onDragOver);
  host.addEventListener('dragleave', (event) => {
    if (!drag && !externalFiles(event)) return;
    event.stopPropagation();
    if (event.relatedTarget instanceof Node && host.contains(event.relatedTarget)) return;
    hoverExpand(null);
    markDrop(null);
  });
  host.addEventListener('drop', (event) => {
    if (externalFiles(event)) {
      event.preventDefault();
      event.stopPropagation();
      const target = dropDir(event);
      markDrop(null);
      if (target !== null) registerDropped([...event.dataTransfer.files], target);
      return;
    }
    if (!drag) return;
    event.preventDefault();
    event.stopPropagation();
    const { rels } = drag;
    const target = dropDir(event);
    const copy = wantsCopy(event);
    endDrag();
    if (target !== null && canDrop(rels, target, copy)) transfer(rels, target, copy);
  });

  ipc.onChanged((change) => {
    if (change?.item) { applyItemChange(change.item).catch(fail); return; }
    if (change?.root) {
      resetTree();
      if (isOpen) refresh();
      else ipc.info().then((next) => { info = next; showInfo(); }).catch(() => {});
      return;
    }
    reloadDetailsSoon(); // 사이드바가 접혀 있어도 정보 칸은 낡지 않게 한다
    if (!isOpen) return; // 접혀 있는 동안의 변경은 펼칠 때 통째로 다시 읽는다
    if (!Array.isArray(change?.dirs)) { refresh(); return; }
    const loaded = new Map([...nodes.keys()].map(rel => [rel.normalize('NFC'), rel]));
    for (const dir of new Set(change.dirs)) {
      const rel = loaded.get(String(dir).normalize('NFC'));
      if (rel !== undefined && visible(rel)) load(rel);
    }
  });

  // 감시가 안 되는 볼륨(일부 네트워크 드라이브) 대비 — 창으로 돌아올 때 한 번 다시 읽는다.
  window.addEventListener('focus', () => {
    if (!isOpen || creating || editing || confirming || Date.now() - lastFocusRefresh < 3000) return;
    lastFocusRefresh = Date.now();
    refresh();
  });

  // ----- 접기/펴기 -----
  function setOpen(next, { persist = true } = {}) {
    const changed = isOpen !== !!next;
    isOpen = !!next;
    host.hidden = !isOpen;
    if (toggle) {
      toggle.setAttribute('aria-pressed', String(isOpen));
      toggle.classList.toggle('on', isOpen);
    }
    if (isOpen) { render(); refresh(); }
    else { creating = null; editing = null; endDrag(); picker.close(); }
    if (persist && changed && !compact.matches) {
      docked = isOpen;
      settings?.set({ ui: { workspaceOpen: isOpen } }).catch(() => {});
    }
    if (changed) {
      onToggle?.(isOpen);
      requestAnimationFrame(() => relayout?.());
    }
  }

  compact.addEventListener('change', () => setOpen(!compact.matches && docked, { persist: false }));
  document.addEventListener('pointerdown', event => {
    // 이 사이드바를 여닫는 버튼(도구 모음 · 접기 버튼)은 자기 click으로 닫는다 — 여기서 먼저 닫으면 다시 열린다.
    const opener = host.id && event.target instanceof Element && event.target.closest(`[aria-controls="${host.id}"]`);
    if (compact.matches && isOpen && !host.contains(event.target) && !toggle?.contains(event.target) && !opener) {
      setOpen(false, { persist: false });
    }
  });
  toggle?.addEventListener('click', () => setOpen(!isOpen));
  chooseButton?.addEventListener('click', () => pickDir());

  // 초기 상태: 저장 위치는 루트(다시 불러온 창에 main이 예전 포커스를 들고 있을 수 있으니 한 번 알린다).
  showSort();
  setDest('');

  // 경로 칸은 설정값으로 먼저 채우고(작업 폴더를 건드리지 않는다), 펼쳐 둔 채 끝냈으면 다시 펼친다.
  toggle?.setAttribute('aria-pressed', 'false');
  settings?.get().then((saved) => {
    if (!info) {
      const root = saved.workspaceDir || '';
      info = { ok: true, root, name: root.split('/').filter(Boolean).pop() || '작업 폴더' };
      showInfo();
    }
    docked = saved.ui?.workspaceOpen === true;
    if (docked && !compact.matches && !isOpen) setOpen(true, { persist: false });
  }).catch(() => {});

  return {
    el: host,
    isOpen: () => isOpen,
    show: () => setOpen(true),
    hide: () => setOpen(false),
    toggle: () => setOpen(!isOpen),
    refresh: () => (isOpen ? refresh().then(() => {}) : Promise.resolve()),
    syncNow,
    chooseDir: pickDir,
    registerDropped,
    selectProject,
  };
}
