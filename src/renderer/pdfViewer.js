// src/renderer/pdfViewer.js — 한 side의 pdf.js PDFViewer를 캡슐화.
import { getDocument } from 'pdfjs-dist/build/pdf.mjs';
import { PDFViewer, EventBus, PDFLinkService, PDFFindController, ScrollMode } from 'pdfjs-dist/web/pdf_viewer.mjs';
import { DOC_OPTS } from './pdfEnv.js';
import { excludeOccludedText } from './pdfSelectableText.js';

// 발표용 이미지의 가장 긴 변 상한(px). 4K 화면을 채우고도 data URL이 지나치게 커지지 않는 크기다.
const RENDER_MAX_EDGE = 4096;

export function createPdfViewer(hostEl) {
  hostEl.classList.add('pdf-host'); // CSS: position:relative; overflow:hidden
  const container = document.createElement('div');
  container.className = 'pdf-container'; // CSS: position:absolute; inset:0; overflow:auto
  const viewerDiv = document.createElement('div');
  viewerDiv.className = 'pdfViewer';
  container.appendChild(viewerDiv);
  hostEl.appendChild(container);

  const eventBus = new EventBus();
  const linkService = new PDFLinkService({ eventBus });
  // findController는 생성자 옵션으로 넘겨야 viewer.setDocument()가 문서를 자동으로 물려준다.
  const findController = new PDFFindController({ linkService, eventBus });
  const viewer = new PDFViewer({ container, viewer: viewerDiv, eventBus, linkService, findController });
  linkService.setViewer(viewer);

  const pageCbs = [];
  const findCbs = [];
  const navCbs = [];
  const renderCbs = [];
  const textRenderCbs = [];
  const initCbs = [];

  // 배율을 바꾸는 동안의 쪽 변경은 바깥에 알리지 않는다(아래 keepPage).
  let pageEventsHeld = false;
  eventBus.on('pagechanging', (e) => { if (!pageEventsHeld) pageCbs.forEach((cb) => cb(e.pageNumber)); });
  // 줌하면 PDFPageView.update() → reset() 이 페이지 div의 "pdf.js가 모르는 자식"을 전부 지운다.
  // 마커 오버레이는 여기서 매번 다시 붙여야 살아남는다.
  eventBus.on('pagerendered', (e) => renderCbs.forEach((cb) => cb(e.pageNumber)));
  eventBus.on('textlayerrendered', (e) => textRenderCbs.forEach((cb) => cb(e.pageNumber)));
  eventBus.on('pagesinit', () => initCbs.forEach((cb) => cb()));

  const onFindUpdate = (e) => {
    const c = e.matchesCount || {};
    findCbs.forEach((cb) => cb({ current: c.current ?? 0, total: c.total ?? 0 }));
  };
  eventBus.on('updatefindmatchescount', onFindUpdate);
  eventBus.on('updatefindcontrolstate', onFindUpdate);

  // 문서 내부 링크 클릭은 반드시 linkService를 지난다 → 이동 "직전"에 알려 히스토리를 쌓게 한다.
  for (const m of ['goToDestination', 'goToPage']) {
    const orig = linkService[m].bind(linkService);
    linkService[m] = (...args) => {
      navCbs.forEach((cb) => cb());
      return orig(...args);
    };
  }

  let doc = null;
  // 한 쪽 보기(ScrollMode.PAGE). setDocument()가 스크롤 방식을 세로 연속으로 되돌리므로
  // 문서를 붙일 때마다 다시 적용한다. 페이지 뷰가 만들어지기 전에 PAGE로 바꾸면 pdf.js가
  // 아직 없는 페이지를 붙이려다 예외를 내므로 pagesinit 뒤에만 건드린다.
  let pageMode = false;
  let pagesReady = false;
  function applyPageMode() {
    if (!doc || !pagesReady) return;
    const want = pageMode ? ScrollMode.PAGE : ScrollMode.VERTICAL;
    if (viewer.scrollMode !== want) viewer.scrollMode = want; // 현재 페이지·배율은 pdf.js가 유지한다
  }

  // 배율 변경은 읽던 쪽을 바꾸지 않는다. pdf.js는 배율을 바꾼 뒤 "마지막으로 화면에서 잰 위치"로
  // 스크롤을 되돌리는데, 숨은 pane(폭 0)은 그 위치를 갱신하지 못해 처음 열렸을 때의 1쪽으로 튄다.
  // 한 쪽 보기와 숨은 컨테이너에서는 쪽 번호를 지키고, 그사이의 쪽 변경(3→1→3)은 알리지 않는다 —
  // 알리면 쪽 맞춤(Sync)이 보이는 문서까지 1쪽으로 끌고 간다. 보이는 연속 스크롤은 pdf.js가
  // 쪽 안의 위치까지 지키므로 건드리지 않는다.
  function keepPage(apply) {
    if (!doc || !pagesReady) { apply(); return; }
    if (viewer.scrollMode !== ScrollMode.PAGE && container.clientWidth > 0) {
      // pdf.js는 "마지막으로 잰 위치"를 스크롤 뒤 다음 프레임에야 갱신한다. 쪽 이동 직후 같은
      // 프레임에 배율이 바뀌면(사이드바를 닫은 뒤 rAF로 미뤄진 폭 맞춤) 옛 위치로 되돌아가므로,
      // 배율을 대입하기 전에 지금 스크롤 위치를 다시 재게 한다. 배율 변경 때만 드는 비용이다.
      viewer.update();
      apply();
      return;
    }
    const page = viewer.currentPageNumber;
    pageEventsHeld = true;
    try {
      apply();
      if (viewer.currentPageNumber !== page) viewer.scrollPageIntoView({ pageNumber: page });
    } finally { pageEventsHeld = false; }
    const now = viewer.currentPageNumber;
    if (now !== page) pageCbs.forEach((cb) => cb(now)); // 되돌리지 못했으면 실제 쪽을 알린다
  }

  // 이미 파싱된 문서를 붙이거나(next) 떼어낸다(null). 이전 문서는 반환만 하고 destroy하지 않는다
  // — switch에서 반대편 뷰어로 그대로 넘겨야 하기 때문(재파싱 0).
  async function setDoc(next) {
    const prev = doc;
    doc = next || null;
    pagesReady = false;
    const attached = doc;
    const ready = doc && new Promise((resolve) => eventBus.on('pagesinit', resolve, { once: true }));
    viewer.setDocument(doc);
    linkService.setDocument(doc, null);
    if (doc) {
      await ready;
      if (doc === attached) { pagesReady = true; applyPageMode(); }
    }
    return prev;
  }

  async function load(bytes, translation, isCurrent = () => true) {
    const next = await getDocument({ data: bytes, ...DOC_OPTS }).promise;
    if (!isCurrent()) {
      next.loadingTask?.destroy();
      return false;
    }
    if (translation) excludeOccludedText(next, translation);
    const prev = await setDoc(next);
    // 재로드 시 이전 문서의 워커·메모리 해제. pdf.js v6 프록시엔 destroy가 없어 loadingTask로 정리한다.
    prev?.loadingTask?.destroy();
    if (doc !== next || !isCurrent()) return false;
    viewer.currentScaleValue = 'page-width';
    return true;
  }

  // again=true면 같은 질의에서 다음/이전 일치로만 이동한다(재검색 없음).
  function find(query, { again = false, immediate = false, findPrevious = false } = {}) {
    if (!doc) return;
    eventBus.dispatch('find', {
      source: null,
      // 범위 전환은 pdf.js의 일반 검색 지연을 기다리지 않고 첫 결과를 고른다.
      type: again ? 'again' : immediate ? 'scopechange' : '',
      query,
      caseSensitive: false,
      entireWord: false,
      highlightAll: true,
      findPrevious,
      matchDiacritics: false,
    });
  }
  function findClose() { eventBus.dispatch('findbarclose', { source: null }); }

  // 페이지별 텍스트 배열(0-based: [0]이 1페이지). 렌더 여부와 무관하게 getTextContent로 뽑는다
  // — 화면 밖 페이지의 textLayer는 pdf.js가 버퍼(기본 10) 밖에서 파괴하므로 DOM에 기댈 수 없다.
  // 페이지 경계를 유지하는 이유: 절별 요약은 목차의 페이지 범위로 본문을 잘라야 해서,
  // 통짜 문자열로 합쳐 버리면 "이 절이 몇 페이지에 있는지"를 되찾을 수 없다.
  async function getPageTexts() {
    if (!doc) return [];
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      let out = '';
      for (const item of tc.items) {
        if (typeof item.str !== 'string') continue;
        out += item.str;
        out += item.hasEOL ? '\n' : ' ';
      }
      pages.push(out);
    }
    return pages;
  }

  // 'Figure 5' · 'Table 1' 같은 캡션의 자리(쪽 안의 비율 0~1). 줄 맨 앞에서 시작하는 것만 보고, 본문의
  // "Figure 5 shows…"와 겹치면 본문과 글꼴이 다른 줄(캡션 머리는 굵은 글씨다)을 고른다. 못 찾으면 null.
  async function locateCaption(n, label) {
    const source = doc;
    if (!source || !Number.isInteger(n) || n < 1 || n > source.numPages) return null;
    const page = await source.getPage(n);
    const content = await page.getTextContent();
    if (doc !== source) return null;
    const fonts = new Map();
    const lines = [];
    let line = null;
    for (const item of content.items) {
      if (typeof item.str !== 'string') continue;
      if (item.str.trim()) {
        fonts.set(item.fontName, (fonts.get(item.fontName) || 0) + item.str.length);
        line ||= { text: '', item };
      }
      if (line) line.text += item.str;
      if (item.hasEOL && line) { lines.push(line); line = null; }
    }
    if (line) lines.push(line);
    const body = [...fonts].sort((a, b) => b[1] - a[1])[0]?.[0];
    const [kind, number] = label.split(' ');
    const pattern = new RegExp(`^\\s*${kind}\\s*${number}(?![\\d.]*\\d)`);
    const matches = lines.filter(entry => pattern.test(entry.text));
    const found = matches.find(entry => entry.item.fontName !== body) || matches[0];
    if (!found) return null;
    const viewport = page.getViewport({ scale: 1 });
    const [x, y] = viewport.convertToViewportPoint(found.item.transform[4], found.item.transform[5]);
    return { x: Math.min(1, Math.max(0, x / viewport.width)), y: Math.min(1, Math.max(0, y / viewport.height)) };
  }

  // 문서 전체 텍스트 — 페이지 배열을 빈 줄로 이어 붙인 것(기존 '전체 텍스트 복사' 계약 유지).
  async function getFullText() {
    return (await getPageTexts()).join('\n\n');
  }

  // 목차 항목의 dest → 1-based 페이지 번호. pdf.js의 PDFLinkService.goToDestination이 내부에서
  // 쓰는 것과 같은 절차다: 명명된 목적지(문자열)는 getDestination으로 explicit 배열을 얻고,
  // 그 첫 원소(Ref)를 getPageIndex에 넘긴다. 끊어진 링크·그룹핑용 항목은 null —
  // 호출자는 그 절을 "페이지 매핑 없음"으로 취급하면 된다(요약 흐름을 예외로 끊지 않는다).
  async function destToPage(dest) {
    if (!doc || !dest) return null;
    try {
      const explicit = typeof dest === 'string' ? await doc.getDestination(dest) : dest;
      if (!Array.isArray(explicit) || !explicit.length) return null;
      const ref = explicit[0];
      if (ref && typeof ref === 'object') return (await doc.getPageIndex(ref)) + 1;
      if (Number.isInteger(ref)) return ref + 1; // 페이지 인덱스가 직접 들어 있는 형태
      return null;
    } catch {
      return null;
    }
  }

  // 논문 제목 — 요약 프롬프트의 앵커로 쓴다. 메타데이터가 비어 있는 PDF가 흔하므로 실패는 빈 문자열.
  async function getTitle() {
    if (!doc) return '';
    try {
      const { info } = await doc.getMetadata();
      const t = info?.Title;
      return typeof t === 'string' ? t.trim() : '';
    } catch {
      return '';
    }
  }

  // 발표용 슬라이드 이미지. 화면의 PDFViewer(배율·스크롤·렌더 큐)와 무관하게 pdf.js 페이지를
  // 따로 만든 canvas에 그려 JPEG data URL로 돌려준다 — 숨은 pane의 문서도, 아직 화면에 그려지지
  // 않은 쪽도 같은 품질로 나온다. 시작할 때의 문서를 붙잡아 두므로 그리는 사이 다른 문서가 붙어도
  // 그 문서의 쪽이 섞여 나오지 않는다(닫혀서 해제된 문서는 pdf.js가 렌더를 거부한다).
  async function renderPage(n, width = 2200) {
    const source = doc;
    if (!source) throw new Error('열린 문서가 없습니다.');
    if (!Number.isInteger(n) || n < 1 || n > source.numPages) throw new Error(`${n}쪽은 문서에 없습니다.`);
    const page = await source.getPage(n);
    const base = page.getViewport({ scale: 1 });
    const wanted = Math.max(320, Math.min(RENDER_MAX_EDGE, Number(width) || 2200));
    const scale = Math.min(wanted / base.width, RENDER_MAX_EDGE / base.height);
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    try {
      await page.render({ canvas, viewport, intent: 'display' }).promise;
      return canvas.toDataURL('image/jpeg', 0.9);
    } finally {
      canvas.width = canvas.height = 0; // 큰 비트맵을 GC를 기다리지 않고 바로 놓는다
    }
  }

  return {
    el: container,
    load,
    renderPage,
    getDoc: () => doc,
    setDoc,
    setScale: (n) => keepPage(() => { viewer.currentScale = n; }),
    // 'page-width' 같은 문자열 배율. 호출 시점의 컨테이너 너비로 계산되므로 리사이즈마다 재대입해야 한다.
    setScaleValue: (v) => keepPage(() => { viewer.currentScaleValue = v; }),
    getScale: () => viewer.currentScale,
    // 숨은 동안 정해진 숫자 배율은 드러난 뒤 다시 대입해도 pdf.js가 "변화 없음"으로 넘긴다.
    // 보이는 쪽 계산과 렌더 큐를 직접 깨운다.
    refresh: () => { if (doc && pagesReady) viewer.update(); },
    currentPage: () => viewer.currentPageNumber || 1,
    pageCount: () => viewer.pagesCount || 0,
    // 현재 페이지의 DOM 요소. offsetLeft/offsetWidth는 스크롤과 무관한 콘텐츠 좌표라
    // 확대 기준점을 "페이지 안의 위치"로 잡는 데 쓴다.
    pageDiv: () => viewer.getPageView((viewer.currentPageNumber || 1) - 1)?.div || null,
    pageDivOf: (n) => viewer.getPageView(n - 1)?.div || null,
    // 배율 1일 때의 페이지 CSS 크기(회전 반영). all=true면 모든 쪽 가운데 가장 큰 폭·높이 —
    // 상하 대조에서 "어느 쪽도 pane을 넘지 않는 배율"을 구할 때 쓴다.
    pageBaseSize: (all = false) => {
      const cur = viewer.currentPageNumber || 1;
      const last = all ? (viewer.pagesCount || 0) : cur;
      let width = 0;
      let height = 0;
      for (let n = all ? 1 : cur; n <= last; n++) {
        const pv = viewer.getPageView(n - 1);
        if (!pv?.viewport || !(pv.scale > 0)) continue;
        width = Math.max(width, pv.viewport.width / pv.scale);
        height = Math.max(height, pv.viewport.height / pv.scale);
      }
      return width > 0 && height > 0 ? { width, height } : null;
    },
    // 마커 좌표의 기준 박스. 페이지 div는 우리가 준 1px border 때문에 원점이 어긋나지만
    // textLayer는 inset:0 이라 콘텐츠 박스와 정확히 일치한다.
    textLayerOf: (n) => viewer.getPageView(n - 1)?.textLayer?.div || null,
    onPageRendered: (cb) => renderCbs.push(cb),
    onTextLayerRendered: (cb) => textRenderCbs.push(cb),
    onPagesInit: (cb) => initCbs.push(cb),
    scrollToPage: (n) => viewer.scrollPageIntoView({ pageNumber: n }),
    // 연속 스크롤 ↔ 한 쪽 보기. 문서가 없으면 값만 기억해 두었다가 다음 문서에 적용한다.
    setPageMode: (on) => { pageMode = !!on; applyPageMode(); },
    isPageMode: () => pageMode,
    onPageChange: (cb) => pageCbs.push(cb),
    find,
    findClose,
    onFind: (cb) => findCbs.push(cb),
    onLinkNav: (cb) => navCbs.push(cb),
    getFullText,
    getPageTexts,
    getTitle,
    locateCaption,
    destToPage,
    // 목차. goToDestination은 위의 몽키패치를 지나므로 링크 히스토리(뒤로/앞으로)가 그대로 작동한다.
    getOutline: () => (doc ? doc.getOutline() : Promise.resolve(null)),
    goToDest: (dest) => { if (dest) linkService.goToDestination(dest); },
  };
}
