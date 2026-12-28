// src/renderer/workspaceTransfer.js — 작업 폴더 사이드바의 이동·복사 보조 도구.
//
//  - inside(rel, dir): rel이 dir 자신이거나 그 아래인지.
//  - topLevel(rels): 여러 항목 중 다른 항목의 하위에 있는 것을 뺀 목록(폴더와 그 안의 파일을 함께 골랐을 때).
//  - createFolderPicker({ host, list, rootName }): 사이드바 안에 띄우는 "이동할 폴더" 선택기.
//      pick({ start, exclude, count }) → Promise<상대경로 | null>   ('' = 맨 위 폴더, null = 취소)
//    작업 폴더 안의 폴더만 list(rel)로 한 단계씩 읽어 보여 준다 — 파일은 열지 않고, OS의 임의 경로도 고를 수 없다.

const FOLDER_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1.8 4.2c0-.6.4-1 1-1h3l1.4 1.5h6c.6 0 1 .4 1 1v6.6c0 .6-.4 1-1 1H2.8c-.6 0-1-.4-1-1z"/></svg>';

const parentOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
const baseOf = (rel) => rel.split('/').filter(Boolean).pop() || '';
const join = (parent, name) => (parent ? `${parent}/${name}` : name);
const nfc = (value) => String(value).normalize('NFC');
const collator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });
const reason = (error) => String(error?.message || error || '알 수 없는 오류')
  .replace(/^Error invoking remote method '[^']+':\s*(?:[A-Za-z]*Error:\s*)?/, '');

export const inside = (rel, dir) => rel === dir || rel.startsWith(`${dir}/`);

export function topLevel(rels) {
  const list = [...new Set(rels)].filter(Boolean).sort();
  return list.filter(rel => !list.some(other => other !== rel && inside(rel, other)));
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className, text, title) {
  const node = el('button', className, text);
  node.type = 'button';
  if (title) node.title = title;
  return node;
}

export function createFolderPicker({ host, list, rootName = () => '작업 폴더' }) {
  const mac = /Mac|iPhone|iPad/.test(navigator.platform || '');
  const uid = `ws-pick-${Math.random().toString(36).slice(2, 8)}`;
  let state = null; // { dir, entries, index, note, error, exclude, resolve }
  let seq = 0;

  const box = el('div', 'workspace-picker');
  box.hidden = true;
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-labelledby', `${uid}-title`);
  const panel = el('div', 'workspace-picker-panel');
  const heading = el('div', 'workspace-picker-title');
  heading.id = `${uid}-title`;
  const bar = el('div', 'workspace-picker-bar');
  const up = button('workspace-picker-up', '↑ 상위', '상위 폴더로 (←)');
  const crumb = el('div', 'workspace-picker-path');
  bar.append(up, crumb);
  const options = el('div', 'workspace-picker-list');
  options.setAttribute('role', 'listbox');
  options.setAttribute('aria-label', '하위 폴더');
  options.tabIndex = 0;
  const hint = el('div', 'workspace-picker-hint',
    `↑↓ 선택 · → 또는 Enter 열기 · ← 상위 · ${mac ? '⌘' : 'Ctrl+'}Enter 이동 · Esc 취소`);
  const foot = el('div', 'workspace-picker-foot');
  const cancel = button('workspace-picker-cancel', '취소');
  const ok = button('workspace-picker-ok', '여기로 이동');
  foot.append(cancel, ok);
  panel.append(heading, bar, options, hint, foot);
  box.append(panel);
  host.append(box);

  function draw() {
    const { dir, entries, index, note, error } = state;
    crumb.textContent = [rootName(), ...(dir ? dir.split('/') : [])].join(' / ');
    crumb.title = crumb.textContent;
    crumb.setAttribute('aria-label', `현재 폴더: ${crumb.textContent}`);
    ok.title = `'${dir ? baseOf(dir) : rootName()}' 폴더로 이동`;
    const upFocused = document.activeElement === up;
    up.disabled = !dir;
    if (upFocused && up.disabled) options.focus();
    const out = [];
    if (note) out.push(el('div', `workspace-picker-note${error ? ' error' : ''}`, note));
    entries.forEach((name, i) => {
      const option = el('div', `workspace-picker-option${i === index ? ' on' : ''}`);
      option.id = `${uid}-${i}`;
      option.dataset.index = i;
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(i === index));
      option.title = `${name} — 눌러서 열기`;
      const mark = el('span', 'workspace-picker-icon');
      mark.innerHTML = FOLDER_ICON; // 이 파일의 정적 문자열
      option.append(mark, el('span', 'workspace-picker-name', name));
      out.push(option);
    });
    options.replaceChildren(...out);
    if (index >= 0) {
      options.setAttribute('aria-activedescendant', `${uid}-${index}`);
      options.children[index + (note ? 1 : 0)]?.scrollIntoView({ block: 'nearest' });
    } else options.removeAttribute('aria-activedescendant');
  }

  // dir의 하위 폴더를 읽어 보여 준다. selectName이 있으면 그 폴더를 고른 채로(상위로 올라갔을 때).
  async function show(dir, selectName) {
    const mine = ++seq;
    const current = state;
    Object.assign(state, { dir, entries: [], index: -1, note: '불러오는 중…', error: false });
    draw();
    try {
      const result = await list(dir);
      if (mine !== seq || state !== current) return;
      const names = (result?.entries || [])
        .filter(entry => entry?.kind === 'dir')
        .map(entry => entry.name)
        .filter(name => !state.exclude.has(nfc(join(dir, name)))) // 옮기는 폴더 자신 안으로는 들어갈 수 없다
        .sort(collator.compare);
      state.entries = names;
      state.index = names.length ? Math.max(0, names.indexOf(selectName)) : -1;
      state.note = names.length ? '' : '하위 폴더가 없습니다.';
    } catch (error) {
      if (mine !== seq || state !== current) return;
      state.note = reason(error);
      state.error = true;
    }
    draw();
  }

  function finish(value) {
    if (!state) return;
    const { resolve } = state;
    state = null;
    seq += 1;
    box.hidden = true;
    options.replaceChildren();
    resolve(value);
  }

  const goUp = () => { if (state?.dir) show(parentOf(state.dir), baseOf(state.dir)); };
  const enter = (index) => {
    const name = state?.entries[index];
    if (name !== undefined) show(join(state.dir, name));
  };
  const move = (index) => {
    if (!state?.entries.length) return;
    state.index = Math.max(0, Math.min(state.entries.length - 1, index));
    draw();
  };

  up.addEventListener('click', goUp);
  cancel.addEventListener('click', () => finish(null));
  ok.addEventListener('click', () => { if (state) finish(state.dir); });
  options.addEventListener('click', (event) => {
    const option = event.target.closest?.('.workspace-picker-option');
    if (option) enter(Number(option.dataset.index));
  });
  box.addEventListener('pointerdown', (event) => { if (event.target === box) finish(null); });
  box.addEventListener('contextmenu', (event) => { event.preventDefault(); event.stopPropagation(); });
  box.addEventListener('keydown', (event) => {
    event.stopPropagation(); // 트리·앱의 단축키로 새지 않게
    if (!state || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); finish(null); return; }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); finish(state.dir); return; }
    if (event.key === 'Tab') {
      const stops = [up, options, cancel, ok].filter(node => !node.disabled);
      const at = stops.indexOf(document.activeElement);
      event.preventDefault();
      stops[(at + (event.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
      return;
    }
    if (event.target !== options || event.metaKey || event.ctrlKey || event.altKey) return;
    switch (event.key) {
      case 'ArrowDown': move(state.index + 1); break;
      case 'ArrowUp': move(state.index - 1); break;
      case 'Home': move(0); break;
      case 'End': move(state.entries.length - 1); break;
      case 'ArrowRight':
      case 'Enter': enter(state.index); break;
      case 'ArrowLeft':
      case 'Backspace': goUp(); break;
      default: return;
    }
    event.preventDefault();
  });

  function pick({ start = '', exclude = [], count = 1 } = {}) {
    finish(null); // 이미 떠 있으면 취소하고 새로 연다
    return new Promise((resolve) => {
      state = { dir: start, entries: [], index: -1, note: '', error: false, exclude: new Set(exclude.map(nfc)), resolve };
      heading.textContent = count > 1 ? `항목 ${count}개를 이동할 폴더 선택` : '이동할 폴더 선택';
      box.hidden = false;
      show(start);
      options.focus();
    });
  }

  return { el: box, pick, close: () => finish(null), isOpen: () => !!state };
}
