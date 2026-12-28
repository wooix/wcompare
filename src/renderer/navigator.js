// src/renderer/navigator.js — PDF 화면 왼쪽 탐색기(#pdf-workspace)의 탭(폴더 · TOC)과 접기 버튼.
//
// 열림 상태와 폭은 작업 폴더(workspace.js · workspaceSplit.js)가 그대로 관리한다. 여기서는
//  - 폴더 내용과 PDF 목차(.pdf-outline)를 탭 패널 두 개로 나눠 한 번에 하나만 보이고,
//  - 접혀 있어도 보이는 #nav-collapse를 같은 열림 상태에 잇는다.
// 탭은 같은 열 안에서 패널만 바꾸므로 PDF 영역의 폭도 읽던 자리도 움직이지 않는다.
import './navigator.css';

const TABS = [
  { id: 'folder', label: '폴더' },
  { id: 'toc', label: 'TOC' },
];
const CHEVRON = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.8"'
  + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5"/></svg>';

/**
 * @param {object} options
 * @param {HTMLElement} options.host #pdf-workspace — createWorkspace가 내용을 채운 뒤에 넘긴다
 * @param {HTMLElement} options.outlineEl dualView의 .pdf-outline
 * @param {() => boolean} options.isOpen 탐색기가 펼쳐져 있는가
 * @param {() => void} options.toggle 탐색기를 접거나 편다(열림 상태 저장 포함)
 * @param {(on: boolean) => void} options.showOutline 목차가 화면에 보이는지 dualView에 알린다
 */
export function createNavigator({ host, outlineEl, isOpen, toggle, showOutline }) {
  host.setAttribute('aria-label', '탐색기');

  const tablist = document.createElement('div');
  tablist.className = 'nav-tabs';
  tablist.setAttribute('role', 'tablist');
  tablist.setAttribute('aria-label', '탐색기 보기');

  const tabs = {};
  const panels = {};
  for (const { id, label } of TABS) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.id = `nav-tab-${id}`;
    tab.className = 'nav-tab';
    tab.textContent = label;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', `nav-panel-${id}`);
    tab.addEventListener('click', () => setTab(id));
    tablist.append(tab);
    tabs[id] = tab;

    const panel = document.createElement('div');
    panel.id = `nav-panel-${id}`;
    panel.className = 'nav-panel';
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
    panels[id] = panel;
  }
  panels.folder.append(...host.childNodes); // 작업 폴더가 만든 내용 전체(머리줄·트리·정보 칸·폴더 선택기)
  panels.toc.append(outlineEl);
  host.append(tablist, panels.folder, panels.toc);

  // 접기 버튼은 탐색기 밖(#pdfview의 자식)에 둔다 — 탐색기가 hidden이어도 남아 있어야 한다.
  const collapse = document.createElement('button');
  collapse.type = 'button';
  collapse.id = 'nav-collapse';
  collapse.innerHTML = CHEVRON;
  if (host.id) collapse.setAttribute('aria-controls', host.id);
  collapse.addEventListener('click', () => toggle());
  host.after(collapse);

  let active = 'folder';

  function render() {
    for (const { id } of TABS) {
      const selected = id === active;
      tabs[id].setAttribute('aria-selected', String(selected));
      tabs[id].tabIndex = selected ? 0 : -1;
      panels[id].hidden = !selected;
    }
    showOutline(isOpen() && active === 'toc');
  }

  function setTab(id) {
    if (!tabs[id] || id === active) return;
    active = id;
    render();
  }

  tablist.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const index = TABS.findIndex(tab => tab.id === active);
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: TABS.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const { id } = TABS[(next + TABS.length) % TABS.length];
    setTab(id);
    tabs[id].focus();
  });

  /** 탐색기의 열림 상태가 바뀐 뒤 부른다. 접었다 펴도 마지막 탭은 그대로다. */
  function sync() {
    const open = isOpen();
    const label = open ? '탐색기 접기' : '탐색기 펼치기';
    collapse.setAttribute('aria-expanded', String(open));
    // 좁은 창 overlay의 자리 확보(navigator.css)가 :has 없이 읽도록 호스트(#pdfview)에도 비춘다.
    collapse.parentElement?.classList.toggle('nav-open', open);
    collapse.setAttribute('aria-label', label);
    collapse.title = label;
    render();
  }

  sync();
  return { sync, setTab, tab: () => active };
}
