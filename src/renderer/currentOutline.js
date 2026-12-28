// src/renderer/currentOutline.js — 목차(TOC)에서 "지금 보는 쪽"이 속한 항목 하나를 표시한다.
//
// 성능 계약(스크롤 중에도 불러도 되도록):
//  - 목적지→쪽 번호는 호출자가 한 번만 풀어 set()으로 넘긴다. 여기서는 다시 풀지 않는다.
//  - setPage()는 쪽이 바뀔 때만 부른다. 정렬해 둔 배열을 이분 탐색하고, 표시할 행이 실제로
//    바뀐 경우에만 DOM 두 군데(옛 행·새 행)를 건드린다.
//  - 레이아웃을 읽는 일은 "행을 목차 스크롤 안으로 들이기" 하나뿐이고, 목차가 보일 때만
//    rAF로 한 프레임에 한 번 한다. 목차 스크롤러의 scrollTop만 바꾸므로 PDF의 포커스와
//    스크롤에는 손대지 않는다.
import './currentOutline.css';

/**
 * @typedef {object} OutlineEntry
 * @property {HTMLElement} row 목차 행
 * @property {number|null} page 1-based 시작 쪽(모르면 null — 표시 대상에서 빠진다)
 * @property {OutlineEntry|null} parent 상위 항목
 * @property {HTMLElement|null} kids 이 항목의 하위 목록(.toc-kids) — 접힘 여부를 여기서 읽는다
 */

/** @param {HTMLElement} scroller 목차가 스크롤되는 요소(.pdf-outline) */
export function createCurrentOutline(scroller) {
  let sorted = []; // 쪽이 풀린 항목 — 쪽 오름차순, 같은 쪽은 문서 순서
  let page = 0;
  let pinned = null; // 사용자가 직접 누른 항목 — 같은 쪽에 제목이 여럿일 때 그것을 고른다
  let currentRow = null;
  let visible = false;
  let raf = 0;
  let force = false;

  // 쪽 n이 속한 항목: 그 쪽에서 시작하는 제목이 있으면 (누른 것 우선, 아니면 첫 번째) 그것,
  // 없으면 바로 앞에서 시작한 제목. 첫 제목보다 앞이면 null.
  function entryFor(n) {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid].page < n) lo = mid + 1; else hi = mid;
    }
    if (sorted[lo]?.page === n) return pinned?.page === n ? pinned : sorted[lo];
    return sorted[lo - 1] || null;
  }

  // 접힌 상위 항목 안에 있으면 그 행은 보이지 않는다 → 보이는 가장 가까운 상위 행에 표시한다
  // (사용자가 접어 둔 것을 멋대로 펼치지 않는다).
  function shownRow(entry) {
    let shown = entry;
    for (let p = entry.parent; p; p = p.parent) {
      if (p.kids?.classList.contains('collapsed')) shown = p;
    }
    return shown.row;
  }

  function reveal(forced = false) {
    force = force || forced;
    if (raf || !visible || !currentRow) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      const forcedNow = force;
      force = false;
      const row = currentRow;
      if (!visible || !row?.isConnected) return;
      // 사용자가 목차를 직접 훑는 중이면 끌어당기지 않는다.
      if (!forcedNow && scroller.matches(':hover')) return;
      const box = scroller.getBoundingClientRect();
      const r = row.getBoundingClientRect();
      if (!r.height || !box.height) return;
      if (r.top >= box.top && r.bottom <= box.bottom) return; // 이미 보인다
      scroller.scrollTop += (r.top + r.height / 2) - (box.top + box.height / 2);
    });
  }

  function apply(forced = false) {
    const entry = page ? entryFor(page) : null;
    const row = entry ? shownRow(entry) : null;
    if (row === currentRow) { if (forced) reveal(true); return; }
    currentRow?.removeAttribute('aria-current');
    currentRow = row;
    if (!row) return;
    row.setAttribute('aria-current', 'location');
    reveal(forced);
  }

  return {
    /** 새로 그린 목차의 항목들(문서 순서)과 지금 쪽. */
    set(entries, currentPage) {
      sorted = entries
        .filter(e => Number.isFinite(e.page))
        .map((e, i) => ({ e, i }))
        .sort((a, b) => a.e.page - b.e.page || a.i - b.i)
        .map(x => x.e);
      pinned = null;
      currentRow?.removeAttribute('aria-current');
      currentRow = null;
      page = currentPage || 0;
      apply(true);
    },
    /** 보는 쪽이 바뀌었다. */
    setPage(n) {
      if (n === page) return;
      page = n;
      if (pinned && pinned.page !== n) pinned = null;
      apply();
    },
    /** 사용자가 항목을 눌렀다 — 이동 전에 부른다. 같은 쪽 안의 이동은 쪽 변화가 없어도 반영된다. */
    pick(entry) {
      pinned = entry;
      apply();
    },
    /** 접기/펼치기로 보이는 행이 달라졌을 수 있다. */
    refresh: () => apply(),
    /** 목차가 화면에 보이는가. 다시 보일 때 현재 항목을 스크롤 안으로 들인다. */
    setVisible(on) {
      if (visible === !!on) return;
      visible = !!on;
      if (visible) reveal(true);
    },
    /** 문서가 바뀌었다 — 옛 행은 호출자가 지운다. */
    clear() {
      sorted = [];
      pinned = null;
      currentRow = null;
      page = 0;
    },
  };
}
