import './monacoEnv.js';
import * as monaco from 'monaco-editor';
import { createDiff } from './diffEditor.js';
import { wireLintController } from './lintController.js';
import { setupVim, toggleVim, setSaveHandler, getActiveSide } from './vimBinding.js';
import { setStatus } from './toolbar.js';
import { setupDnd } from './dnd.js';
import { createDualView } from './pdfDualView.js';
import { createReadingState } from './readingState.js';
import { createReadingTools } from './readingTools.js';
import { prepareReadingSource, READING_VERSION } from '../shared/readingSource.js';
import { createSummaryPanel } from './summaryPanel.js';
import { createPaperNotesPanel } from './paperNotesPanel.js';
import { createExplanationPanel } from './explanationPanel.js';
import { createLearningPanel } from './learningPanel.js';
import { createTranslationProgress, countText, etaText } from '../shared/translationProgress.js';
import { createPaneSplit, createReaderSplit } from './paneSplit.js';
import './modern.css';
import './paperNotes.css';
import './workspace.css';
import { createWorkspace } from './workspace.js';
import { createWorkspaceSplit } from './workspaceSplit.js';
import { createProjectTabs } from './projectTabs.js';
import { createNavigator } from './navigator.js';
import { initModernUX } from './modernUX.js';
import { createMemoView } from './memoView.js';
import { createSyncMenu } from './syncMenu.js';
import { flattenOutline, sectionRanges, outlineDigest } from './pdfOutline.js';
import { createMdToc } from './mdToc.js';
import { normalizeEvent, hasModifier, format as fmtShortcut, isReserved, ACTIONS } from './shortcuts.js';
import {
  normalize as normalizeWrap, editorOptions as wrapOptions, buttonLabel as wrapLabel,
} from './wordWrap.js';
import {
  normalize as normalizeEqual, equalizeRatio, editorOptions as equalOptions,
  buttonLabel as equalLabel,
} from './paneEqualize.js';

import { createPresenter } from './presenter.js';
import { isViewable, isPowerPoint } from '../shared/documentTypes.js';

const $ = (id) => document.getElementById(id);
// PDF 뷰어로 여는 문서: PDF와, main이 PDF 미리보기로 바꿔 주는 PowerPoint(.pptx/.ppt).
// 이 가운데 어느 것도 텍스트(diff)로 읽지 않는다. 열고 난 뒤의 경로(pdfPaths)는 언제나 미리보기 PDF다.
const isPdf = (p) => isViewable(p || '');
const isProjectArchive = (p) => /\.wcbundle$/i.test(p || '');
// ipcRenderer.invoke는 거부 메시지 앞에 "Error invoking remote method '<채널>': Error: "를 덧붙인다.
// 사용자에게 그대로 보여 줄 자리(URL 패널 등)에서는 그 껍데기를 벗겨 main이 쓴 문장만 남긴다.
const ipcMessage = (e) => String(e?.message ?? e)
  .replace(/^Error invoking remote method '[^']*':\s*(?:[\w$.]*Error:\s*)?/, '');

// ===== diff mode =====
const editorApi = createDiff($('editor'));
const linters = {
  left: wireLintController(monaco, editorApi, 'left'),
  right: wireLintController(monaco, editorApi, 'right'),
};
// 화면 테마 — 앱 전체(툴바·패널·요약)는 index.html의 CSS 변수가, 편집기는 Monaco 테마가 맡는다.
// 값은 설정(ui.theme)에 저장돼 창을 새로 열어도 유지된다. PDF 야간 모드(Night)는 페이지 canvas만
// 반전하는 별개 기능이라 여기에 묶지 않는다 — 묶으면 "밝은 UI + 반전된 PDF" 조합을 못 만든다.
let theme = 'dark';
let ws = false;
function applyTheme(name) {
  theme = name === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = theme;
  monaco.editor.setTheme(theme === 'light' ? 'vs' : 'vs-dark');
  const sel = $('set-theme');
  if (sel) sel.value = theme; // 설정창이 열려 있으면 선택 상태도 맞춘다
  // 흐름도는 CSS가 아니라 SVG에 색이 박혀 있어 다시 그려야 테마를 따라온다.
  summaryPanel?.setTheme(theme);
}
function setTheme(name) {
  applyTheme(name);
  window.wcompare.settings.set({ ui: { theme } }).catch((e) => console.warn('테마 저장 실패(무시):', e?.message || e));
}
applyTheme(theme);

editorApi.onDirty(() => refreshStatus());
const mark = (s) => (s.path ? (s.dirty ? '● ' : '') + s.path.split('/').pop() : '(empty)');
function refreshStatus() {
  syncOpenFiles(); // 모드와 무관하게 — 값이 같으면 메인이 되돌린다
  if (mode !== 'diff') return;
  setStatus(`${mark(editorApi.getState('left'))}  |  ${mark(editorApi.getState('right'))}`);
}
async function dirtyGuard(side) {
  if (!editorApi.getState(side).dirty) return true;
  const ans = prompt('미저장 변경이 있습니다. save / discard / cancel 중 입력', 'cancel');
  if (ans === 'save') { await save(side); return true; }
  return ans === 'discard';
}
function placeFile(side, file) {
  if (file.isBinary && !confirm('바이너리 파일입니다. 텍스트로 강제로 열까요?')) return;
  if (file.byteSize > 5 * 1024 * 1024) alert('5MB 초과: lint를 비활성화하고 엽니다.');
  editorApi.open(side, file);
  linters[side].cancel(); linters[side].request();
  refreshStatus();
}
async function save(side = getActiveSide()) {
  const st = editorApi.getState(side);
  if (!st.path) return;
  await window.wcompare.writeFile({ path: st.path, content: editorApi.getValue(side), eol: st.eol, encoding: 'utf8', bom: st.bom });
  editorApi.setDirty(side, false);
  linters[side].cancel(); linters[side].request();
  refreshStatus();
}
setSaveHandler(() => mode === 'memo' ? saveAllMemo() : save());

// ===== pdf mode =====
let mode = 'diff';
let reloadingFiles = false;
let dualView = null;
let workspacePanel = null;
let summaryPanel = null;
let paperNotesPanel = null;
let syncMenu = null; // Sync 버튼 옆 동기화 설정 팝오버 — 아래 버튼 배선 자리에서 한 번 만든다
let explanationPanel = null;
let explanationSource = null;
let learningPanel = null; // 한눈에 — 논문해석과 따로 움직인다
let paneSplit = null; // 요약 폭 드래그 손잡이 — dualView와 요약 패널이 생긴 뒤에 만들어진다
let memoView = null; // memo 모드 3열 뷰 — 처음 memo 모드에 들어갈 때 만든다
// 메모 번역 진행 상태. PDF 번역(translating/translateStart/translateTimer)과 같은 짜임이다 —
// 같은 종류의 기다림이라 표현도 같아야 한다는 것이 이 앱의 방침이다.
let memoTranslating = false;
let memoTranslateStart = 0;
let memoTranslateTimer = 0;
const pdfPaths = { left: null, right: null };
const pdfProjects = new Map();
// 프로젝트 탭 — 탭 하나가 프로젝트(.wcproj) 하나다. 뷰어는 하나뿐이고, 탭을 바꾸면 그 프로젝트를 다시 연다.
// 탭마다의 보기 상태·메모·마커는 따로 들고 있지 않는다: 떠나기 전에 프로젝트에 남기고, 돌아올 때 거기서 되살린다.
// 탭에 올리는 곳은 한 군데(adoptReadingProject의 끝)다 — 화면이 실제로 그 프로젝트의 것이 된 순간.
const projectTabs = createProjectTabs({
  open: path => openProjectTab(path),
  closeLast: () => closeAllPdf(),
  onError: error => alert('프로젝트 탭을 열 수 없습니다: ' + ipcMessage(error)),
});
let tabsUsed = false; // 이 창이 탭을 한 번이라도 다뤘다 — 그 전에는 빈 탭 구성을 main에 보내지 않는다
let tabReplaceFrom = null; // 프로젝트를 저장하는 동안의 탭 — 새 폴더로 다시 열리면 새 탭이 아니라 이 탭을 바꾼다
let tabsRestoring = false; // 지난 세션의 탭을 되살리는 중 — 열리지 않는 탭마다 경고를 띄우지 않는다
// readBytes가 알려 준 문서 정보. format은 PDF가 아닌 형식(예: PowerPoint)으로 들어온 문서에만 있다
// ({ type, name, notes?, hidden? }) — 화면에 열린 것은 미리보기 PDF이고, 원래 파일 이름·발표자 노트·숨긴 쪽은 여기서 읽는다.
// 형식은 type으로만 구분하고 여기서 종류를 가리지 않는다 — 새 형식은 main이 format을 채워 보내면 그대로 쓰인다.
const documentFormat = (format) => (format && typeof format === 'object' && typeof format.type === 'string' && format.type ? format : null);
const paperInfo = (file) => ({
  projectPath: file.projectPath, visibleProject: file.visibleProject || null, paperKey: file.paperKey, document: file.document,
  format: documentFormat(file.format),
});
const formatOf = (file) => pdfProjects.get(file)?.format || null;
// 발표에서 보여 줄 원래 쪽 번호(1부터). 형식이 숨긴 쪽(hidden)을 알려 주면 그 쪽만 뺀다 — 보기와 번역은 모든 쪽을 그대로 둔다.
function presentablePages(file, count) {
  const hidden = formatOf(file)?.hidden;
  const skip = new Set(Array.isArray(hidden) ? hidden : []);
  const pages = [];
  for (let n = 1; n <= count; n += 1) if (!skip.has(n)) pages.push(n);
  return pages;
}
const baseName = (file) => String(file || '').split('/').pop();
// 같은 형식의 번역본 이름: deck.pptx → deck.ko.pptx
const translatedName = (name) => String(name).replace(/(\.[^.]+)$/, '.ko$1');
// 사용자에게 보여 줄 문서 이름. PowerPoint는 미리보기 PDF가 아니라 원래 파일 이름으로 부른다.
function docName(file) {
  const name = formatOf(file)?.name;
  if (!name) return baseName(file);
  return pdfProjects.get(file)?.document === 'translation' || /\.ko\.pdf$/i.test(file) ? translatedName(name) : name;
}
let sentenceStatus = '';
let sentenceStatusTimer;
function showSentenceStatus(text, temporary = false) {
  clearTimeout(sentenceStatusTimer);
  sentenceStatus = text;
  if (pdfState) renderPdfStatus(pdfState);
  if (temporary) sentenceStatusTimer = setTimeout(() => showSentenceStatus(''), 6500);
}
async function syncSentenceMarker(doc, edit) {
  const paper = pdfProjects.get(doc);
  if (!paper) return;
  try {
    if (edit.removed) {
      await window.wcompare.markers.unlink(doc, edit.removed);
      return;
    }
    if (paper.document !== 'translation') return;
    showSentenceStatus('대응 원문 문장 확인 중…');
    let count = 0;
    for (const marker of edit.made) {
      const match = await window.wcompare.markers.align(doc, marker, edit.made.length === 1 ? edit.text : '');
      if (match && dualView.getMarkersByPath(doc).some(m => m.id === marker.id)) {
        await window.wcompare.markers.attachPair(doc, marker.id, match);
        count++;
      }
    }
    showSentenceStatus(count === edit.made.length ? '원문에도 표시했습니다' : '대응을 확인하지 못한 문장은 번역문에만 표시했습니다', true);
  } catch (error) { showSentenceStatus('원문 표시 실패 · ' + ipcMessage(error), true); }
}

const pdfHashes = { left: null, right: null }; // pane별 마지막으로 화면에 올린 PDF 내용 해시
let pdfState = null;
let pdfPageEdited = false; // 페이지 입력의 실제 사용자 수정만 이동으로 처리한다

// ===== PDF 보기 형태 =====
// 대조는 원문과 번역, 설명은 선택한 PDF와 HTML을 표시하며 요약은 독립적으로 켠다.
// 표시 취향은 localStorage에 저장하고, 기존 보기 형태의 요약 선택도 이어받는다.
// 'original'은 PDF 하나만 전체 폭으로 읽는 기본 형태다. 한눈에·대조·논문해석 버튼은
// 다시 누르면 이 형태로 돌아온다.
const LAYOUTS = ['original', 'learn', 'compare', 'interpret'];
const SUMMARY_KINDS = ['overview', 'narrative', 'sections', 'flow'];
const SUMMARY_LABEL = { overview: '핵심 파악', narrative: '작동 원리', sections: '근거 확인', flow: '한눈에 보기' };
let layout = 'original';
let showSummary = false;
let showNotes = false;
let representativeSide = 'left';
let pdfPageMode = false; // 연속 스크롤(false) / 한 쪽 보기(true)
// 대조의 배치: 'horizontal'(좌우, 기본) / 'vertical'(상하). 프로젝트(.wcproj)의 view.orientation에 남고,
// 저장된 값이 없는 프로젝트를 열면 좌우로 돌아간다.
let compareOrientation = 'horizontal';
function renderCompareOrientation() {
  const btn = $('btn-compare-orientation');
  if (!btn) return;
  const vertical = compareOrientation === 'vertical';
  btn.hidden = layout !== 'compare';
  btn.textContent = vertical ? '⊟ 상하' : '◫ 좌우';
  btn.classList.toggle('on', vertical);
  btn.setAttribute('aria-pressed', String(vertical));
  btn.setAttribute('aria-label', `대조 배치: ${vertical ? '상하' : '좌우'}`);
  btn.title = vertical ? '대조 배치: 상하 — 두 문서를 위아래로 놓았습니다 (누르면 좌우)' : '대조 배치: 좌우 — 두 문서를 나란히 놓았습니다 (누르면 상하)';
}
function setCompareOrientation(value) {
  const next = value === 'vertical' ? 'vertical' : 'horizontal';
  const changed = next !== compareOrientation;
  compareOrientation = next;
  dualView?.setStacked(next === 'vertical');
  renderCompareOrientation();
  if (changed) reading.touch();
}
try {
  // 새 창에서는 원문으로 시작한다. 저장한 프로젝트는 불러온 뒤 view를 복원한다.
  pdfPageMode = localStorage.getItem('wc-pdf-scroll') === 'page';
  const summary = localStorage.getItem('wc-summary-visible');
  showSummary = summary === null ? ['summary', 'full'].includes(localStorage.getItem('wc-layout')) : summary === 'true';
  showNotes = localStorage.getItem('wc-paper-notes-visible') === 'true';
  if (localStorage.getItem('wc-reader-side') === 'right') representativeSide = 'right';
} catch { /* Storage may be unavailable. */ }

function syncExplanationDoc() {
  const paths = Object.values(pdfPaths).filter(Boolean);
  if (!paths.includes(explanationSource) || (/\.ko\.pdf$/i.test(explanationSource || '') && paths.some(p => !/\.ko\.pdf$/i.test(p)))) {
    explanationSource = paths.find(p => !/\.ko\.pdf$/i.test(p)) || paths[0] || null;
  }
  const side = pdfPaths.left === explanationSource ? 'left' : 'right';
  return explanationPanel?.setDocument({ path: explanationSource, hash: pdfHashes[side] });
}

// 한눈에가 다루는 논문 — 지금 보는 문서의 논문이다. shown은 보이는 자리, side는 그 논문의 원문이,
// translation은 번역본이 열린 자리다(없으면 null). 옆에 연 다른 논문은 논문 키가 달라 번역본으로 치지 않는다.
function learningDoc() {
  const shown = [representativeSide, 'left', 'right'].find(side => pdfPaths[side]);
  if (!shown) return null;
  const path = pdfPaths[shown];
  const key = pdfProjects.get(path)?.paperKey;
  const find = kind => (key && ['left', 'right'].find(candidate => {
    const paper = pdfProjects.get(pdfPaths[candidate]);
    return paper?.paperKey === key && paper.document === kind;
  })) || null;
  const side = find('original');
  return { key: key || path, path: side ? pdfPaths[side] : path, side, shown, translation: find('translation') };
}
// ⇄로 갈 수 있는 곳: 이미 열린 짝({ side })이나, 아직 열지 않은 이 논문의 번역본({ side: 빈 자리, open: 경로 }).
function learningCounterpart(doc = learningDoc()) {
  if (!doc) return null;
  const side = doc.shown === doc.side ? doc.translation : doc.side;
  if (side) return { side };
  const empty = ['left', 'right'].find(candidate => !pdfPaths[candidate]);
  const stored = doc.shown === doc.side && translationInfo.source === doc.path && translationInfo.targets[0];
  return empty && stored ? { side: empty, open: stored } : null;
}
function showLearningSide(side) {
  if (representativeSide === side) return;
  representativeSide = side;
  applyLayout();
}
let learningSwitching = false;
// 원문 ↔ 번역본. 읽던 쪽과 쪽 안의 위치를 그대로 이어 간다. 학습 패널은 건드리지 않는다.
async function switchLearningSide() {
  let doc = learningDoc();
  let next = learningCounterpart(doc);
  if (!next || learningSwitching || reloadingFiles || readingBatched()) return;
  if (next.open) {
    const { shown } = doc;
    const source = pdfPaths[shown];
    const id = projectLoadId;
    representativeSide = shown; // 빈 자리에 문서가 들어오는 동안 보던 문서를 지킨다
    learningSwitching = true;
    try { await openPdfOrThrow(next.side, next.open, () => id === projectLoadId && pdfPaths[shown] === source); }
    catch (error) { setStatus('번역본을 열지 못했습니다: ' + ipcMessage(error)); return; }
    finally { learningSwitching = false; }
    if (layout !== 'learn' || id !== projectLoadId || pdfPaths[shown] !== source) return;
    doc = learningDoc();
    next = learningCounterpart(doc);
    if (!next || next.open) { setStatus('이 논문의 번역본인지 확인할 수 없어 전환하지 않았습니다.'); return; }
  }
  const position = dualView.capturePosition(doc.shown);
  showLearningSide(next.side);
  if (position) dualView.restorePosition(next.side, position);
}
function syncLearning() {
  if (layout === 'learn') learningPanel?.show(learningDoc());
  else learningPanel?.hide();
}

function syncPaperNotes() {
  const key = pdfProjects.get(explanationSource)?.paperKey || null;
  const button = $('btn-paper-notes');
  const visible = showNotes && !!key;
  button.disabled = !key;
  button.setAttribute('aria-pressed', String(visible));
  button.classList.toggle('on', visible);
  $('pdfview').classList.toggle('show-notes', visible);
  paperNotesPanel?.setProject(key);
}

function applyLayout() {
  const view = $('pdfview');
  for (const l of LAYOUTS) {
    view.classList.toggle(`layout-${l}`, l === layout);
    $(`btn-layout-${l}`)?.classList.toggle('on', l === layout);
  }
  // 숨긴 PDF는 스크롤 동기와 너비 맞춤 계산에서 제외한다.
  let visibleSide = representativeSide;
  if (!pdfPaths[visibleSide]) visibleSide = pdfPaths.right && !pdfPaths.left ? 'right' : 'left';
  view.dataset.readerSide = visibleSide;
  view.classList.toggle('show-summary', showSummary);
  $('chk-summary').checked = showSummary;
  syncExplanationDoc();
  syncPaperNotes();
  dualView?.setPaneVisibility({
    left: layout === 'compare' || visibleSide === 'left',
    right: layout === 'compare' || visibleSide === 'right',
  });
  // 패널이 숨어 있는 동안 도착한 흐름도는 폭을 못 재 렌더가 밀려 있을 수 있다.
  // 드러나는 순간 같은 탭을 한 번 더 지정해 밀린 렌더를 깨운다.
  if (showSummary) summaryPanel?.setTab(summaryPanel.getTab());
  renderCompareOrientation(); // 버튼은 대조에서만 보인다
  dualView?.relayout();
  updatePdfBtns();
  if (pdfState) renderPageControls(pdfState);
  syncNotesPage();
  syncLearning();
  if (translating) showTranslateProgress(); // 진행 표시가 놓일 자리가 바뀌었을 수 있다
  reading.touch(); // 형태·요약·메모·보이는 쪽
}
// 원문이 놓인 쪽. 프로젝트가 알려 주면 그것을, 아니면 파일 이름(.ko.pdf가 번역본)으로 가린다.
function originalSide() {
  const sides = ['left', 'right'].filter(side => pdfPaths[side]);
  return sides.find(side => pdfProjects.get(pdfPaths[side])?.document === 'original')
    || sides.find(side => pdfProjects.get(pdfPaths[side])?.document !== 'translation' && !/\.ko\.pdf$/i.test(pdfPaths[side]))
    || sides[0] || null;
}
// 프로그램 경로(MCP·프로젝트 복원)는 요청한 형태를 그대로 고른다. 되돌리기는 버튼만 한다.
// 형태를 고르는 것만으로 번역·해설 같은 비용이 드는 작업을 시작하지 않는다.
function setLayout(l) {
  if (l === 'explain') l = 'interpret'; // 없어진 웹 설명 보기: 예전 프로젝트와 MCP 명령
  if (!LAYOUTS.includes(l)) return;
  // 원문 보기로 들어올 때는 원문을 보여 준다. 그 뒤 번역본으로 바꾸는 것은 ⇄ 버튼의 몫이다.
  if (l === 'original' && layout !== 'original') representativeSide = originalSide() || representativeSide;
  // 대조에서 배우기로 들어올 때는 원문부터 보여 준다. 하나만 보던 형태에서는 보던 문서를 이어 간다.
  if (l === 'learn' && layout === 'compare') representativeSide = learningDoc()?.side || representativeSide;
  const entering = l === 'interpret' && layout !== l;
  layout = l;
  applyLayout();
  if (entering) void explanationPanel?.refresh(); // 다른 보기에 있는 동안 번역본이 바뀌었을 수 있다
}
// 툴바 버튼: 켜져 있는 형태를 다시 누르면 원문 보기로 돌아가고, 다른 형태에서는 그 형태를 고른다.
function toggleLayout(l) {
  if (readingHolds) readingLayoutPicked = true;
  const next = l === layout && l !== 'original' ? 'original' : l;
  if (next === 'compare') requestCompare();
  else setLayout(next);
}
// 사용자가 직접 고른 대조(버튼·메뉴)에 번역본이 없으면 번역부터 한다. 저장된 번역본이 있으면 그것을 열 뿐이다.
function requestCompare() {
  if (readingHolds) readingLayoutPicked = true;
  if (!translating && !readingHolds && onlyOriginalOpen()) {
    void translatePdf(false, { compare: true });
    return;
  }
  setLayout('compare');
  if (readingHolds) void compareWhenOpened();
}
// 문서를 여는 중에 대조를 눌렀다 — 다 열린 뒤에도 원문뿐이고 여전히 대조면 그때 번역한다.
async function compareWhenOpened() {
  const limit = Date.now() + 20000;
  while (readingHolds && Date.now() < limit) await twoFrames();
  if (!readingHolds && layout === 'compare' && !translating && onlyOriginalOpen()) await translatePdf(false, { compare: true });
}
function onlyOriginalOpen() {
  const sides = loadedPdfSides();
  const file = pdfPaths[sides[0]];
  return sides.length === 1 && mode === 'pdf' && !presenting()
    && pdfProjects.get(file)?.document !== 'translation' && !/\.ko\.pdf$/i.test(file);
}
// 문서를 열거나 닫은 뒤의 기본 형태. PDF가 하나면 원문만 전체 폭으로, 둘이 되면 대조로.
// 한눈에·논문해석은 문서 수와 무관하므로 건드리지 않는다.
function autoLayoutForDocs() {
  const count = ['left', 'right'].filter(side => pdfPaths[side]).length;
  if (count === 2 && layout === 'original' && !readingLayoutPicked) setLayout('compare');
  else if (count < 2 && layout === 'compare' && !translating) setLayout('original');
  else applyLayout();
}

// ===== 지금 보는 쪽 =====
// 페이지 입력과 쪽 메모가 따르는 문서: 하나만 보이면 그 문서, 둘을 Sync로 함께 읽는 중이면
// 원문, Sync가 꺼져 있으면 마지막으로 만진 쪽.
function currentPdfPage(st = pdfState) {
  if (!st) return { side: null, page: 0, count: 0 };
  const sides = ['left', 'right'].filter(side => st.loaded[side] && st.visible?.[side] !== false && pdfPaths[side]);
  let side = sides[0] || ['left', 'right'].find(s => st.loaded[s]) || null;
  if (sides.length === 2) {
    const original = originalSide();
    side = st.sync ? (sides.includes(original) ? original : 'left') : (sides.includes(st.active) ? st.active : sides[0]);
  }
  return side ? { side, page: st[side].page, count: st[side].count } : { side: null, page: 0, count: 0 };
}
// 채팅에 함께 보내는 원문의 쪽별 본문([0] = 1쪽). 그 프로젝트의 원문이 열려 있을 때만 보내고, 크기에 상한을 둔다.
const CHAT_PAGES = 1000;
const CHAT_PAGE_CHARS = 12000;
const CHAT_TOTAL_CHARS = 600000;
async function chatPageTexts(key) {
  const side = originalSide();
  const file = side && pdfPaths[side];
  if (!file || !dualView || pdfProjects.get(file)?.paperKey !== key) return [];
  // 그사이 문서를 닫으면 이 promise는 끝나지 않을 수 있다 — 기다림에 상한을 둔다.
  const texts = await Promise.race([
    dualView.getPageTexts(side).catch(() => []),
    new Promise(resolve => setTimeout(resolve, 20000, [])),
  ]);
  if (pdfPaths[side] !== file || !Array.isArray(texts)) return [];
  let room = CHAT_TOTAL_CHARS;
  return texts.slice(0, CHAT_PAGES).map(text => {
    const part = String(text ?? '').slice(0, Math.min(CHAT_PAGE_CHARS, room));
    room -= part.length;
    return part;
  });
}
function syncNotesPage() {
  const { page, count } = currentPdfPage();
  paperNotesPanel?.setPage?.(count ? page : null, count);
}
function renderPageControls(st) {
  const { page, count } = currentPdfPage(st);
  const pageMode = !!st.pageMode;
  $('btn-scroll-continuous').classList.toggle('on', !pageMode);
  $('btn-scroll-page').classList.toggle('on', pageMode);
  $('btn-scroll-continuous').setAttribute('aria-pressed', String(!pageMode));
  $('btn-scroll-page').setAttribute('aria-pressed', String(pageMode));
  $('pdf-page-nav').classList.toggle('page-mode', pageMode);
  $('btn-page-prev').disabled = !count || page <= 1;
  $('btn-page-next').disabled = !count || page >= count;
}
function setPdfPageMode(on) {
  pdfPageMode = !!on;
  try { localStorage.setItem('wc-pdf-scroll', pdfPageMode ? 'page' : 'continuous'); } catch { /* 저장 실패 무시 */ }
  dualView?.setPageMode(pdfPageMode);
}
function toggleSummary() {
  showSummary = !showSummary;
  try { localStorage.setItem('wc-summary-visible', String(showSummary)); } catch { /* Storage may be unavailable. */ }
  applyLayout();
}
function setNotesVisible(visible) {
  showNotes = visible;
  try { localStorage.setItem('wc-paper-notes-visible', String(visible)); } catch { /* Storage may be unavailable. */ }
  applyLayout();
}

// ===== 읽던 자리 자동 저장·복원 =====
// PDF나 프로젝트를 다시 열면 마지막 쪽과 보기 상태가 돌아온다. 저장 버튼 없이 그 프로젝트(.wcproj)의 view에
// 조금씩 남긴다(readingState.js). 완료 표시와 동영상 주소는 readingTools가 따로 기록하므로 여기서는 쓰지 않는다.
const readingTools = createReadingTools();
// 활성 프로젝트를 정한 순간 "열린 문서가 가리키던 프로젝트". 화면이 아직 그 프로젝트의 것인지 가리는 기준이다.
// undefined는 전환 중 — 이때는 어디에도 쓰지 않는다.
let readingOrigin;
let readingLast = null; // 마지막으로 화면을 차지했던 프로젝트 — 다른 프로젝트로 넘어가는지 가리는 기준
let readingUnsaved = null; // 저장된 읽던 자리가 아직 없는 프로젝트(처음 연 PDF·슬라이드). 떠날 때 지금 보기를 한 번 남긴다
let viewDefaults = null;
const currentViewDefaults = () => ({
  sync: dualView.isSync(), fit: dualView.isFit(), summary: showSummary, notes: showNotes, night,
  scroll: pdfPageMode ? 'page' : 'continuous',
  // 요약·메모 탭도 앞 프로젝트의 것을 물려받지 않는다. 배율은 따로 두지 않는다 — 새 문서는 자기 폭 맞춤에서 시작한다(applyReadingView).
  summaryTab: summaryPanel?.getTab(), notesTab: paperNotesPanel?.getTab(),
});
// 저장된 보기가 없는 프로젝트가 앞 프로젝트 자리에 들어올 때의 보기. 형태는 문서 수가 정한다(하나 = 원문, 둘 = 대조).
const newProjectView = () => ({ ...viewDefaults, layout: loadedPdfSides().length === 2 ? 'compare' : 'original' });
// 프로젝트를 떠나기(탭 전환·닫기·창 닫기) 직전에 부른다. 손대지 않아 기록된 적 없는 첫 보기도 남겨,
// 다시 돌아왔을 때 다른 탭의 설정이 아니라 보던 그대로 열리게 한다.
function flushReading() {
  const project = reading.current();
  if (project && project === readingUnsaved) {
    const view = readingView();
    if (view) {
      readingUnsaved = null;
      try { window.wcompare.project.flushState(project, view); } catch { /* 떠나는 길을 막지 않는다 */ }
    }
  }
  reading.flush();
}
let readingKeys = new Map(); // 문서 경로 → 프로젝트 파일에서의 자리(left/right). 없으면 원문 = left, 번역본 = right
// 여러 단계로 문서를 바꾸는 전환들의 "아직 유효한가". 유효한 전환이 있는 동안에는 그 끝에서 한 번만 프로젝트를 정한다.
// 밀려난(더는 유효하지 않은) 전환은 늦게 끝나더라도 새 전환을 막지 않는다.
const readingBatches = new Set();
const readingBatched = () => [...readingBatches].some(alive => alive());
let readingRun = 0;
const readingKey = file => readingKeys.get(file) || (pdfProjects.get(file)?.document === 'translation' ? 'right' : 'left');
const paneKeys = () => new Map(['left', 'right'].filter(side => pdfPaths[side]).map(side => [pdfPaths[side], side]));
// 숨겨진 창에서는 RAF가 멈출 수 있으므로 제한 시간 뒤에도 끝낸다.
const twoFrames = () => new Promise(resolve => {
  const timer = setTimeout(resolve, 250);
  requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(timer); resolve(); }));
});
// 지금 읽는 프로젝트 — 원문 쪽 문서가 속한 .wcproj.
function readingProjectOf() {
  const side = originalSide();
  return (side && pdfProjects.get(pdfPaths[side])?.visibleProject) || null;
}
function readingView() {
  const st = pdfState;
  if (mode !== 'pdf' || !st || readingProjectOf() !== readingOrigin) return null;
  const page = {};
  for (const side of ['left', 'right']) {
    const file = pdfPaths[side];
    // 숨긴 pane과 다른 프로젝트의 문서는 쪽 번호를 보내지 않는다 — 저장된 값이 그대로 남는다.
    if (file && st.loaded[side] && st.visible?.[side] && pdfProjects.get(file)?.visibleProject === readingOrigin) page[readingKey(file)] = st[side].page;
  }
  const shown = pdfPaths[representativeSide];
  return {
    // 배율은 반올림 없이 그대로 저장해 복원 때 같은 --scale-factor가 되게 한다. 다만 배율이 같아도 쪽 너비는
    // PDF.js가 래스터마다 다시 정하는 --scale-round-x에 따라 달라질 수 있다 → 한 쪽 보기는 index.html에서 1px로 고정.
    resume: true, sync: !!st.sync, fit: !!st.fit, ...(!st.fit && Number.isFinite(st.scale) && { zoom: st.scale }), page,
    layout, summary: showSummary, summaryTab: summaryPanel?.getTab(), notes: showNotes, notesTab: paperNotesPanel?.getTab(),
    representative: shown ? readingKey(shown) : representativeSide, scroll: st.pageMode ? 'page' : 'continuous', night,
    orientation: compareOrientation,
  };
}
const readingCore = createReadingState({ capture: readingView });
// 전환(hold) 중에 들어온 실제 입력을 기억한다. 문서를 여는 동안에도 화면은 이미 조작할 수 있어서,
// 전환 끝의 화면을 그대로 기준으로 삼으면 그사이의 조작이 "처음 값"이 되어 영영 기록되지 않는다.
let readingHolds = 0;
let readingInput = false; // 이번 전환 중에 사용자가 무엇인가 만졌다
let readingLayoutPicked = false; // 이번 전환 중에 보기 형태 버튼을 눌렀다 — 자동 형태·복원이 덮지 않는다
let readingMoved = false; // 이번 전환 중에 쪽을 직접 넘겼다(휠·쪽 이동 키·쪽 입력) — 쪽 복원이 덮지 않는다
// 이번 전환에서 문서가 새로 열린 pane. 저장된 쪽이 없으면 이 pane만 1쪽으로 돌린다(읽던 문서는 건드리지 않는다).
const readingFresh = new Set();
const PAGE_KEYS = new Set(['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', ' ']);
// 탐색기·탭 줄의 조작은 프로젝트를 고르는 것이지 쪽을 넘기는 것이 아니다 — 연달아 눌러도 쪽 복원을 막지 않는다.
function movesPage(event) {
  const el = event.target instanceof Element ? event.target : null;
  if (el?.closest('#pdf-page-nav')) return event.type !== 'wheel';
  if (event.type === 'wheel') return !!el?.closest('.pdf-panes');
  return event.type === 'keydown' && PAGE_KEYS.has(event.key)
    && !el?.closest('input, textarea, select, [contenteditable="true"], dialog, #pdf-workspace, #project-tabs, .learning-panel');
}
// 문서를 읽어 자리에 올리거나 프로젝트를 되살리는 동안에는 ⇄를 잠근다 — 실리는 중인 문서를 옮기면 뷰어와 경로가 어긋난다.
let switchLocks = 0;
function lockSwitch() {
  if (!switchLocks++) updateSwitchBtn();
  return () => { if (!--switchLocks) updateSwitchBtn(); };
}
const reading = {
  ...readingCore,
  hold() {
    if (!readingHolds++) { readingInput = false; readingLayoutPicked = false; readingMoved = false; }
    const release = readingCore.hold();
    const unlock = lockSwitch();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      readingHolds--;
      unlock();
      release();
    };
  },
};
for (const type of ['pointerdown', 'keydown', 'wheel', 'input']) {
  window.addEventListener(type, event => {
    if (!event.isTrusted || !readingHolds) return;
    readingInput = true;
    if (movesPage(event)) readingMoved = true;
  }, { capture: true, passive: true });
}

// 되살린 화면의 쪽을 맞춘다. 저장된 쪽은 1쪽이어도 그대로 따르고, 이번 전환에서 새로 열린 문서에 저장된 쪽이 없으면
// 1쪽에서 시작한다 — 앞 프로젝트의 쪽(한 쪽 보기의 쪽 맞춤, 스크롤 동기)이 새 문서에 묻어 오지 않게.
function restoreReadingPages(view) {
  const opened = new Set(readingFresh);
  readingFresh.clear();
  if (readingMoved) return; // 여는 사이에 직접 넘긴 쪽이 우선한다
  const sides = loadedPdfSides();
  const saved = side => {
    const page = view.page?.[readingKey(pdfPaths[side])];
    return Number.isInteger(page) && page >= 1 ? page : 0;
  };
  // 저장된 쪽이 없는 새 문서: Sync로 함께 읽는 짝의 저장된 쪽을 따르고, 그것도 없으면 1쪽이다.
  const target = side => saved(side)
    || (opened.has(side) ? (dualView.isSync() && saved(side === 'left' ? 'right' : 'left')) || 1 : 0);
  const moves = sides.filter(target);
  if (!moves.length) return;
  if (moves.length === sides.length && moves.every(side => target(side) === 1)) {
    dualView.gotoPage(1); // 모두 처음부터 — 되돌아갈 자리(히스토리)를 남기지 않는다
    return;
  }
  // 숨은 pane을 먼저, 보이는 pane을 나중에 옮긴다. jumpToSource는 옮기는 동안 동기 전파를 막으므로
  // 숨은 쪽의 번호가 보고 있는 문서를 끌고 가지 않는다.
  const shown = side => Number(!!pdfState?.visible?.[side]);
  for (const side of [...moves].sort((a, b) => shown(a) - shown(b))) {
    const count = pdfState?.[side]?.count || 0;
    const page = count ? Math.min(target(side), count) : target(side);
    if (pdfState?.[side]?.page !== page) dualView.jumpToSource(side, page, { history: false });
  }
}

// 저장된 보기 상태를 화면에 되살린다 — 프로젝트 열기와 PDF 다시 열기가 함께 쓴다.
async function applyReadingView(view, isCurrent = () => true) {
  setCompareOrientation(view.orientation); // 저장된 값이 없으면 좌우
  if (typeof view.sync === 'boolean') dualView.setSync(view.sync);
  if (typeof view.fit === 'boolean') dualView.setFit(view.fit);
  if (view.fit === false && view.zoom > 0) dualView.setZoom(view.zoom);
  // 저장된 배율이 없는 새 문서는 앞 프로젝트의 배율이 아니라 자기 폭 맞춤 배율에서 시작한다(Fit은 꺼 둔 그대로).
  else if (view.fit === false && readingFresh.size) { dualView.setFit(true); dualView.setFit(false); }
  if (view.scroll) setPdfPageMode(view.scroll === 'page');
  // 야간 보기는 이 프로젝트에만 되살린다 — 새 창의 기본값(localStorage)은 건드리지 않는다.
  if (typeof view.night === 'boolean' && view.night !== night) { night = view.night; applyNight(); }
  if (typeof view.summary === 'boolean' && showSummary !== view.summary) toggleSummary();
  if (view.summaryTab) summaryPanel?.setTab(view.summaryTab);
  paperNotesPanel?.setTab(view.notesTab); // 'general' | 'review' | 'page' | 'chat'
  if (typeof view.notes === 'boolean') setNotesVisible(view.notes);
  // 저장된 형태가 없는 예전 프로젝트는 여는 흐름이 고른 기본값(하나 = 원문, 둘 = 대조)을 따른다.
  if (view.layout && !readingLayoutPicked) setLayout(view.layout); // 여는 사이에 직접 고른 형태가 우선한다
  // 보이는 쪽은 형태 뒤에 되돌린다 — 원문 보기로 들어가면 setLayout이 원문 쪽을 고르기 때문이다.
  const shown = ['left', 'right'].find(side => pdfPaths[side] && readingKey(pdfPaths[side]) === view.representative);
  if (shown) { representativeSide = shown; applyLayout(); }
  await twoFrames();
  if (!isCurrent()) return;
  restoreReadingPages(view);
  syncNotesPage();
}

// 문서 구성이 바뀐 뒤 부른다. 읽는 프로젝트가 달라졌으면 저장된 보기 상태를 읽어 그 프로젝트로 넘어간다.
//  - restore=false: 문서를 닫아 남은 쪽을 이어 읽는 경우 — 화면은 그대로 두고 프로젝트만 바꾼다.
//  - loaded: project:load가 준 { visibleProject, view } — 다시 읽지 않고 그대로 되살린다.
// 새 PDF(저장된 resume 없음)는 아무것도 되살리지 않는다 — 여는 흐름이 고른 기본 형태가 그대로 남는다.
async function adoptReadingProject(isCurrent = () => true, { restore = true, loaded } = {}) {
  if (readingBatched()) return;
  const origin = readingProjectOf();
  if (!loaded && origin === readingOrigin) {
    readingFresh.clear(); // 같은 프로젝트 안에서 연 문서(번역본 등)는 여는 흐름이 잡은 자리 그대로 둔다
    return;
  }
  const run = ++readingRun;
  const fresh = () => run === readingRun && isCurrent() && readingProjectOf() === origin;
  const release = reading.hold();
  let settled = false;
  try {
    reading.activate(null);
    readingOrigin = undefined;
    const project = loaded?.visibleProject || origin;
    const view = loaded ? loaded.view : project ? await window.wcompare.project.readState(project).catch(() => null) : null;
    if (!fresh()) return;
    readingKeys = loaded ? paneKeys() : new Map();
    readingTools.setProject(project, view || {});
    // 첫 프로젝트가 들어오기 전의 화면이 "새 프로젝트의 기본 보기"다. 다른 프로젝트에서 넘어온 화면은 그 프로젝트의
    // 요약·메모·야간·배율을 그대로 달고 있으므로, 저장된 값이 없는 항목은 이 기본값으로 되돌린다.
    if (!readingLast && dualView) viewDefaults = currentViewDefaults();
    const leaving = !!readingLast && readingLast !== project;
    const stored = project && view && (loaded || view.resume) ? view : null;
    if (restore && dualView && (stored || leaving)) {
      readingBatches.add(fresh);
      try {
        let wanted = stored || {};
        // 대조로 읽던 논문을 PDF 하나로 다시 열었으면 보관된 번역본을 옆에 붙인다. 없으면 빈 칸을 만들지 않는다.
        // 번역본만 보던(어느 형태든 보이는 쪽 = 번역본) 논문을 원문 PDF로 다시 열었을 때도 같다 — 만들지는 않고, 있는 것만 연다.
        const compare = wanted.layout === 'compare';
        const only = stored && loadedPdfSides().length === 1 && !translating ? loadedPdfSides()[0] : null;
        if (only && (compare || (view.representative === 'right' && readingKey(pdfPaths[only]) === 'left'))) {
          const side = only;
          const info = await window.wcompare.translation.info([pdfPaths[side]]).catch(() => null);
          if (!fresh()) return;
          if (info?.source === pdfPaths[side] && info.targets[0]) {
            await openPdfOrThrow(side === 'left' ? 'right' : 'left', info.targets[0], fresh).catch(() => {});
            if (!fresh()) return;
          }
          // 번역본이 없으면 대조만 기본 형태로 물린다 — 다른 형태는 저장된 그대로 두고 원문을 보여 준다.
          if (compare && loadedPdfSides().length < 2) wanted = { ...view, layout: null };
        }
        await applyReadingView(leaving ? { ...newProjectView(), ...wanted } : wanted, fresh);
        await twoFrames(); // 옮긴 쪽 번호가 상태에 반영된 뒤를 기준으로 삼는다
      } finally { readingBatches.delete(fresh); }
      if (!fresh()) return;
    } else if (restore) setCompareOrientation('horizontal'); // 되살릴 보기가 없는 새 프로젝트·새 PDF는 좌우에서 시작한다
    readingFresh.clear(); // 이 전환의 몫은 끝났다 — 다음 전환이 읽던 문서를 1쪽으로 돌리지 않게
    if (project) readingLast = project;
    readingUnsaved = project && !view?.resume ? project : null;
    if (readingInput) {
      // 여는 사이에 사용자가 조작했다 — 지금 화면을 기준으로 삼지 않는다. readingOrigin이 아직 비어 있어
      // capture가 null을 주므로 기준 없이 활성화되고, hold가 풀리면 지금 상태가 한 번 기록된다.
      reading.activate(project);
      readingOrigin = origin;
    } else {
      // 손대지 않은 프로젝트는 되살린 화면이 곧 기준이다 — 실제로 바뀌기 전에는 쓰지 않는다.
      readingOrigin = origin;
      reading.activate(project);
    }
    settled = true;
    syncLearning(); // 되살리는 동안 미뤄 둔 원문 열기가 있으면 이제 한다
    // 화면이 이 프로젝트의 것이 되었다 → 탭에 올린다. 전환 도중의 중간 구성은 위(readingBatched)에서 걸러져 여기 오지 않고,
    // 번역본은 원문과 같은 프로젝트라 탭이 따로 생기지 않는다.
    if (origin && project && mode === 'pdf') {
      tabsUsed = true;
      projectTabs.adopt(project, { replace: !!tabReplaceFrom && tabReplaceFrom !== project && projectTabs.current() === tabReplaceFrom });
    }
  } finally {
    release();
    // 되살리는 사이 다른 문서가 열렸으면(더 새로운 전환이 맡지 않았다면) 지금 화면의 프로젝트로 다시 맞춘다.
    if (!settled && run === readingRun && !readingBatched() && isCurrent()) adoptReadingProject().catch(() => {});
  }
}

// 작업 폴더에서 이름을 바꾸거나 옮긴 프로젝트를 따라간다. main이 새 경로를 받아 줄 때만 바꾼다
// (옛 경로도 main이 새 위치로 이어 주므로, 못 바꿔도 저장은 끊기지 않는다).
async function moveReadingProject({ from, to } = {}) {
  const current = reading.current();
  if (!current || !from || !to) return;
  const nfc = value => String(value).normalize('NFC');
  const info = await window.wcompare.workspace.info().catch(() => null);
  const root = nfc(info?.root || '').replace(/\/+$/, '');
  const old = `${root}/${nfc(from)}`;
  if (!root || !(nfc(current) === old || nfc(current).startsWith(old + '/'))) return;
  const next = `${root}/${nfc(to)}${nfc(current).slice(old.length)}`;
  const view = await window.wcompare.project.readState(next).catch(() => null);
  if (!view || reading.current() !== current) return;
  for (const paper of pdfProjects.values()) if (paper.visibleProject === current) paper.visibleProject = next;
  if (readingOrigin === current) readingOrigin = next;
  if (readingLast === current) readingLast = next;
  if (readingUnsaved === current) readingUnsaved = next;
  reading.move(next);
  readingTools.setProject(next, { ...view, ...readingTools.metadata() });
}
// 즉시 종료에서도 마지막 자리와 탭 구성을 남긴다. 탭을 다룬 적 없는 창은 빈 구성으로 지난 세션을 덮지 않는다.
window.addEventListener('pagehide', () => {
  flushReading();
  if (tabsUsed) projectTabs.flush();
});

window.wcompare.explanation.onShowSource(async source => {
  const existing = ['left', 'right'].find(side => pdfPaths[side] === source.path || (source.hash && pdfHashes[side] === source.hash));
  const side = existing || 'left';
  if (!existing) await openPdfOrThrow(side, source.path);
  representativeSide = side;
  applyLayout();
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  dualView?.jumpToSource(side, source.page);
});

// ===== markdown TOC (diff 모드) =====
// 열림 상태는 세션 한정 — PDF outline과 대칭(localStorage 불필요).
let mdTocOpen = false;
const mdToc = createMdToc(editorApi, {
  leftEl: $('md-toc-left'),
  onChange: () => updateTocBtn(), // 콘텐츠 변경(디바운스) → 표시 규칙 재평가 + 재렌더
});
function toggleMdToc() { mdTocOpen = !mdTocOpen; updateTocBtn(); }

// #btn-toc는 md TOC만 제어한다. PDF 목차는 왼쪽 탐색기의 TOC 탭(navigator.js)에 있어 pdf 모드에서는
// 버튼을 숨긴다(setMode). setMode / 파일 open·close / 토글 시 이 함수 하나로 버튼 상태와 드로어 표시를 맞춘다.
function updateTocBtn() {
  const btn = $('btn-toc');
  if (!btn || mode === 'pdf') return;
  const isMd = (s) => !!editorApi.getState(s).path && editorApi.languageOf(s) === 'markdown';
  // 판단 기준을 "한쪽이라도 markdown"에서 "왼쪽이 markdown"으로 좁혔다. 드로어가 왼쪽 하나뿐이 된
  // 뒤로는, 오른쪽만 markdown일 때 버튼을 열어 두면 눌러도 보여줄 것이 없어 "눌리는데 아무 일도
  // 일어나지 않는" 버튼이 된다 — 그런 버튼보다 비활성이 정직하다.
  const canToc = isMd('left');
  if (!canToc) mdTocOpen = false; // 왼쪽이 markdown이 아니면 열림 상태 해제
  btn.disabled = !canToc;
  btn.textContent = 'TOC' + (mdTocOpen ? ' ✓' : '');
  mdToc.render(mdTocOpen && canToc);
}
function ensureDualView() {
  if (dualView) return dualView;
  dualView = createDualView($('pdfview'));
  syncMenu?.applyPdfInterval(); // 저장해 둔 자동 맞춤 간격을 새 뷰에 넘긴다
  const host = document.createElement('aside');
  host.id = 'pdf-workspace';
  $('pdfview').prepend(host);
  let pdfNavigator = null; // 탐색기의 탭(폴더 · TOC)과 접기 버튼 — 작업 폴더가 내용을 채운 뒤에 만든다
  workspacePanel = createWorkspace({
    host, toggle: $('btn-workspace'), pathField: $('set-workspace-path'), chooseButton: $('set-workspace-change'),
    relayout: () => { paneSplit?.apply(); dualView.relayout(); },
    onToggle: () => pdfNavigator?.sync(),
    async openFile(p) {
      const refuseBusy = () => { if (translating || reloadingFiles) throw new Error('현재 작업이 끝난 뒤에 열 수 있습니다.'); };
      refuseBusy();
      if (!isPdf(p)) {
        await paperNotesPanel?.flush();
        return openByPath('left', p);
      }
      // 앞서 고른 프로젝트·PDF가 다 열린 뒤에 연다(queueProjectOpen) — 연달아 눌러도 앞의 것이 탭에서 빠지지 않는다.
      return queueProjectOpen(null, async () => {
        refuseBusy(); // 기다리는 사이에 번역·갱신이 시작됐을 수 있다
        await paperNotesPanel?.flush();
        await flushMarkerSaves(); // 지금 탭의 문서가 밀려나기 전에
        const id = ++projectLoadId;
        const current = () => id === projectLoadId;
        // 열기·옆 문서 닫기·기본 형태를 한 번의 전환으로 묶고, 읽던 자리는 그 뒤에 되살린다.
        flushReading();
        const release = reading.hold();
        readingBatches.add(current);
        try {
          await openPdfOrThrow('left', p, current);
          if (!current()) return;
          if (pdfPaths.right) await closePdfSide('right');
          representativeSide = 'left';
          setLayout('original');
        } finally {
          readingBatches.delete(current);
          try { if (current()) await adoptReadingProject(current); } finally { release(); }
        }
      });
    },
  });
  pdfNavigator = createNavigator({
    host, outlineEl: dualView.outlineEl,
    isOpen: workspacePanel.isOpen, toggle: workspacePanel.toggle,
    showOutline: on => dualView.setOutline(on),
  });
  createWorkspaceSplit($('pdfview'), host, () => { paneSplit?.apply(); dualView.relayout(); });
  dualView.onState(renderPdfStatus);
  dualView.onFind(renderFindCount);
  // 사용자가 마커를 추가·삭제(색상 변경 포함)하면 그 문서의 마커를 디바운스 저장한다.
  dualView.onMarkersChanged((docPath) => scheduleMarkerSave(docPath));
  dualView.onMarkerEdit(syncSentenceMarker);
  window.wcompare.markers.onPairChange(change => {
    for (const [key, paper] of pdfProjects) {
      if (paper.projectPath === change.project) dualView.updatePairedMarkers(key, change, paper.document === 'original');
    }
  });
  // 빈 pane의 URL 입력 → main이 내려받아 보관 폴더에 둔 파일을 그 자리에 연다.
  // 오류는 alert 대신 던져서 URL 패널이 입력창 아래에 인라인으로 보여 준다.
  dualView.onOpenUrl(async (side, url, opts) => {
    if (translating) throw new Error('번역이 끝난 뒤에 열 수 있습니다');
    try {
      const { path: p } = await window.wcompare.openPdfUrl(url, opts);
      await openPdfOrThrow(side, p);
    } catch (e) {
      throw new Error(ipcMessage(e)); // main이 쓴 한국어 문장만 남겨 그대로 보여 준다
    }
  });
  // 요약 패널은 dualView가 만든 .pdf-panes와 형제로 붙는다(네 번째 열).
  // 던진 오류는 패널이 스스로 인라인 표시하므로 여기서 try/catch로 감싸지 않는다.
  explanationPanel = createExplanationPanel($('pdfview'), {
    onGenerated: () => void refreshTranslationInfo(), // 해석하면서 번역본이 새로 생겼을 수 있다
    getPages: p => dualView.getPageTexts(pdfPaths.left === p ? 'left' : 'right'),
    getOutline: async p => {
      const side = pdfPaths.left === p ? 'left' : 'right';
      const items = flattenOutline(await dualView.getOutlineOf(side).catch(() => null), { maxDepth: 20, maxItems: 1000 });
      return Promise.all(items.map(async item => ({ title: item.title, depth: item.depth, page: await dualView.destToPage(side, item.dest) })));
    },
  });
  learningPanel = createLearningPanel($('pdfview'), {
    hasSource: () => !!learningDoc()?.side,
    canOpen: () => !readingBatched() && !translating && !reloadingFiles, // 프로젝트를 여는 중이면 다 열린 뒤에 다시 온다
    openSource: async (path, wanted) => {
      const side = ['left', 'right'].find(candidate => !pdfPaths[candidate]);
      if (!side) throw new Error('원문을 열 빈 자리가 없습니다. 다른 문서를 하나 닫아 주세요.');
      const id = projectLoadId;
      representativeSide = side === 'left' ? 'right' : 'left'; // 보던 번역본은 그대로 두고 옆에 연다
      // 자리에 올라간 뒤에는 학습 보기를 끄더라도 여는 일을 끝까지 마친다(마커·요약·번역 정보).
      await openPdfOrThrow(side, path, () => id === projectLoadId && (pdfPaths[side] ? pdfPaths[side] === path : wanted()));
    },
    sourceHash: () => pdfHashes[learningDoc()?.side] || null,
    // 프로젝트를 여는 중이면 저장된 쪽을 되살리는 일이 근거 이동을 덮는다(처음 1초의 클릭) → 끝나기를 기다린다.
    settled: async () => {
      const limit = Date.now() + 5000;
      while (readingHolds && Date.now() < limit) await twoFrames();
      if (readingHolds) readingMoved = true; // 너무 오래 걸리면 쪽 복원 쪽이 양보한다
    },
    // 돌아갈 자리는 지금 보는 문서(원문이든 번역본이든)의 것이다.
    capture() {
      const doc = learningDoc();
      const position = doc && dualView.capturePosition(doc.shown);
      return position ? { ...position, path: pdfPaths[doc.shown] } : null;
    },
    restore(position) {
      const doc = learningDoc();
      const side = doc && [doc.side, doc.translation].find(candidate => candidate && pdfPaths[candidate] === position.path);
      if (!side) return false;
      showLearningSide(side);
      return dualView.restorePosition(side, position);
    },
    // 근거의 쪽과 위치는 원문 것이다 → 번역본을 보던 중이면 원문으로 바꾼 뒤 옮긴다.
    show: (page, caption) => {
      const side = learningDoc()?.side;
      if (!side) return null;
      showLearningSide(side);
      return dualView.showEvidence(side, page, caption);
    },
  });
  createReaderSplit($('pdfview'), $('pdfview').querySelector('.pdf-panes'), [explanationPanel.el, learningPanel.el], () => dualView.relayout());
  const sidePanel = document.createElement('div');
  sidePanel.className = 'pdf-side-panel';
  $('pdfview').appendChild(sidePanel);
  summaryPanel = createSummaryPanel(sidePanel, {
    onGenerate: () => generateSummary([summaryPanel.getTab()]),
    onGenerateAll: () => generateSummary(),
    onSourcePage: async (page) => {
      const doc = summaryDoc;
      const side = summarySide();
      if (!side) return false;
      if (layout !== 'compare') { representativeSide = side; applyLayout(); }
      // Revealing the source pane triggers PDF width fitting. Navigate after that layout settles.
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (summaryDoc !== doc || pdfPaths[side] !== doc) return false;
      return dualView.jumpToSource(side, page);
    },
    // 재생성은 지금 보고 있는 탭 하나만 — 다른 두 탭의 캐시를 날리지 않는다.
    onRegenerate: () => generateSummary([summaryPanel.getTab()]),
    onCopy: () => exportSummary(false),
    onSave: () => exportSummary(true),
  });
  paperNotesPanel = createPaperNotesPanel(sidePanel, {
    ...window.wcompare.paperNotes, errorMessage: ipcMessage,
    goToPage: n => dualView.gotoPage(n),
    chat: { api: window.wcompare.chat, getPageTexts: chatPageTexts },
    exportStudy: (notes, key) => exportStudyWord(notes, key),
  });
  window.addEventListener('focus', () => paperNotesPanel.refresh());
  // 요약·메모 탭은 패널이 알려 주지 않는다 — 패널 안의 조작 뒤에 한 번 살핀다(같은 값이면 쓰지 않는다).
  for (const type of ['click', 'keyup']) sidePanel.addEventListener(type, () => reading.touch());
  window.wcompare.workspace.onChanged(change => {
    if (change?.item) moveReadingProject(change.item);
    if (change?.notes?.includes(pdfProjects.get(explanationSource)?.paperKey)) paperNotesPanel.refresh();
    if (change?.papers?.length) closeDeletedPapers(change.papers).catch(error => console.warn('삭제된 논문 닫기 실패:', error?.message || error));
  });
  dualView.setStacked(compareOrientation === 'vertical');
  dualView.setPageMode(pdfPageMode); // 저장해 둔 연속/한 쪽 선택 — 이후 여는 문서에 그대로 적용된다
  summaryPanel.setTheme(theme); // 패널은 나중에 만들어지므로 현재 테마를 지금 물려준다
  // 요약과 메모는 오른쪽 폭을 공유하므로 둘을 켜도 PDF 너비가 더 줄지 않는다.
  paneSplit = createPaneSplit($('pdfview'), {
    target: sidePanel,
    onResize: () => dualView?.relayout(), // 열 폭이 바뀌었으니 page-width 배율을 다시 맞춘다
  });
  paneSplit.el.title = '드래그해서 요약·메모 폭 조절 (더블클릭 = 기본 폭)';
  // 창 크기가 바뀌면 허용 범위도 달라진다 — 넓은 화면에서 요약을 크게 잡아 둔 채 창을 좁히면
  // 뷰어가 사라질 수 있으므로 저장값을 새 창 폭에 맞춰 다시 조인다.
  window.addEventListener('resize', () => paneSplit?.apply());
  applyLayout();
  return dualView;
}
// 원문/번역본은 텍스트가 달라 한쪽만 걸리는 게 정상 → 양쪽 결과를 따로 보여준다.
function renderFindCount({ query, scope, left, right }) {
  const el = $('pdf-find-count');
  if (!query) { el.textContent = ''; el.classList.remove('miss'); return; }
  const fmt = (c) => (c ? `${c.total ? c.current : 0}/${c.total}` : '–');
  el.textContent = scope === 'left' ? `L ${fmt(left)}`
    : scope === 'right' ? `R ${fmt(right)}` : `L ${fmt(left)}  R ${fmt(right)}`;
  el.classList.toggle('miss', scope === 'left' ? !left?.total
    : scope === 'right' ? !right?.total : !(left?.total || right?.total));
}
function renderPdfStatus(st) {
  pdfState = st;
  reading.touch(); // 쪽·배율·Sync·Fit이 바뀌었을 수 있다
  // 쪽 번호는 "지금 보는 문서"의 것이다 — 원문만 보는 중에 숨은 번역본의 번호를 보여 주지 않는다.
  const current = currentPdfPage(st);
  const bothShown = st.visible?.left && st.visible?.right;
  $('pdf-total').textContent = String(bothShown ? Math.max(st.left.count, st.right.count) : current.count);
  const pageInput = $('pdf-page');
  // 입력 중인 숫자는 유지한다. 스크롤 상태 갱신이 input.value를 다시 쓰면, 다음 blur의
  // change 이벤트가 그 숫자로 양쪽 문서를 예기치 않게 이동시킬 수 있다.
  if (!pdfPageEdited || document.activeElement !== pageInput) {
    pageInput.value = String(current.page || 1);
  }
  renderPageControls(st);
  dualView?.setOutlinePage(current.count ? current.page : 0); // 목차의 현재 위치는 쪽 입력과 같은 쪽을 따른다
  paperNotesPanel?.setPage?.(current.count ? current.page : null, current.count);
  $('btn-sync').textContent = 'Sync: ' + (st.sync ? 'ON' : 'OFF');
  $('btn-sync').classList.toggle('on', !!st.sync);
  syncMenu?.render(st); // 메뉴 안의 자동 체크·한 번 맞추기 버튼도 같은 상태를 따른다
  $('btn-fit').textContent = 'Fit: ' + (st.fit ? 'ON' : 'OFF');
  $('btn-fit').classList.toggle('on', !!st.fit);
  const positions = bothShown ? `L ${st.left.page}/${st.left.count}   R ${st.right.page}/${st.right.count}`
    : current.count ? `${current.page}/${current.count}` : '';
  $('pdf-status').textContent = positions ? `${positions}   ${Math.round(st.scale * 100)}%` + (sentenceStatus ? `　·　${sentenceStatus}` : '') : '';
  $('btn-back').disabled = !st.canBack;
  $('btn-forward').disabled = !st.canForward;
  updatePdfBtns();
}
// ===== 열린 파일 경로를 메인에 알린다 (File 메뉴 맨 줄) =====
// 모드마다 "무엇이 열려 있는가"가 다르므로 한 곳에서 정리한다. 라벨은 위치가 아니라
// 역할로 붙인다 — 좌우를 바꿔도 pdfPaths가 함께 바뀌므로 왼쪽/오른쪽은 늘 사실이다.
function openFileEntries() {
  if (mode === 'pdf') return [['왼쪽', pdfPaths.left], ['오른쪽', pdfPaths.right]];
  if (mode === 'memo') {
    return [['메모', memoView?.getDoc('source').path],
            ['번역본', memoView?.getDoc('translation').path]];
  }
  return [['왼쪽', editorApi.getState('left').path],
          ['오른쪽', editorApi.getState('right').path]];
}
// 상태가 바뀔 만한 자리마다 부담 없이 부른다 — 메인이 같은 값이면 메뉴를 다시 만들지 않는다.
function syncOpenFiles() {
  const entries = openFileEntries()
    .filter(([, path]) => path)
    .map(([label, path]) => ({ label, path }));
  const reload = $('btn-reload-files');
  if (reload) {
    const busy = reloadingFiles || (mode === 'pdf' && translating) || (mode === 'memo' && memoTranslating);
    reload.disabled = busy || !entries.length;
    reload.title = busy ? '진행 중인 작업이 끝나면 파일을 갱신할 수 있습니다'
      : entries.length ? `현재 화면의 파일 ${entries.length}개를 디스크에서 다시 읽습니다` : '열린 파일이 없습니다';
  }
  window.wcompare.setOpenFiles(entries, Object.values(pdfPaths).filter(Boolean)).catch(() => {});
}

function setMode(m) {
  if (mode === 'pdf' && m !== 'pdf') {
    reading.flush(); // PDF 화면을 떠나기 전에 읽던 자리를 남긴다
    stopPresentation(); // 발표는 PDF 화면 위에서만 뜻이 있다
  }
  mode = m;
  $('btn-workspace').hidden = m !== 'pdf';
  $('btn-toc').hidden = m !== 'diff'; // md TOC는 diff 전용. PDF 목차는 탐색기의 TOC 탭에 있다
  // #diff-wrap 전체를 토글해야 좌/우 md TOC 드로어도 에디터와 함께 사라진다.
  $('diff-wrap').style.display = m === 'diff' ? 'flex' : 'none';
  $('pdfview').style.display = m === 'pdf' ? 'flex' : 'none';
  projectTabs.setVisible(m === 'pdf'); // 탭 줄은 PDF 화면의 것이다
  $('memoview').style.display = m === 'memo' ? 'flex' : 'none';
  // 'contents' — 이 묶음 자체는 상자를 만들지 않고 안의 버튼들이 툴바의 flex 항목이 된다.
  // 그래야 툴바가 버튼 단위로 두 줄로 접힌다('flex'면 묶음이 통째로 한 항목이라 접히지 않는다).
  $('diff-controls').style.display = m === 'diff' ? 'contents' : 'none';
  $('pdf-controls').style.display = m === 'pdf' ? 'contents' : 'none';
  $('memo-controls').style.display = m === 'memo' ? 'contents' : 'none';
  $('statusbars').style.display = m === 'diff' ? 'flex' : 'none';
  $('pdf-status').style.display = m === 'pdf' ? 'flex' : 'none';
  $('memo-status').style.display = m === 'memo' ? 'flex' : 'none';
  for (const k of ['diff', 'pdf', 'memo']) $(`btn-mode-${k}`).classList.toggle('on', m === k);
  syncOpenFiles();
  if (m === 'diff') refreshStatus(); else setStatus('');
  resetDict(); // 모드가 바뀌면 선택 컨텍스트가 달라지므로 중복 전송 기준을 리셋한다
  if (m === 'pdf') applyLayout(); // 숨어 있는 동안 밀린 흐름도 렌더도 여기서 깨어난다
  if (m === 'pdf') dualView?.refreshRecents(); // 빈 화면일 때만 실제로 읽는다
  syncMenu?.setActive(m === 'pdf'); // 작업 폴더·메모 주기 확인은 PDF 화면에서만 돈다(떠나면 타이머를 걷는다)
  // Monaco는 숨어 있는 동안 폭을 0으로 재 둔다 → 드러나는 순간 다시 재게 한다.
  if (m === 'memo') { ensureMemoView(); memoView.layout(); refreshMemoBtns(); }
  updatePdfBtns();
  updateTocBtn();
  if (translating) showTranslateProgress(); // 다른 화면으로 가도 진행은 보인다
}
// 열기 본체 — 실패를 그대로 던진다. 오류를 자기 자리에 표시하는 호출자(URL 패널)가 쓴다.
// PowerPoint는 main이 PDF 미리보기로 바꾸는 동안(처음 한 번, 수 초) 기다려야 한다. 그동안 문서가 들어올
// pane에 진행 표시를 띄운다. 이미 만들어 둔 미리보기는 곧바로 오므로 잠깐 기다렸다가 띄워 깜빡이지 않게 한다.
// 돌려주는 함수가 표시를 걷는다 — 같은 pane에 더 새로운 열기가 걸려 있으면 그 표시는 건드리지 않는다.
const convertRuns = { left: 0, right: 0 };
function showConverting(side, p) {
  ensureDualView();
  setMode('pdf');
  const run = ++convertRuns[side];
  const name = baseName(p);
  const started = Date.now();
  let timer = 0;
  const paint = () => {
    if (run !== convertRuns[side]) return;
    dualView.setBusy(side, {
      title: 'PowerPoint 여는 중…', sub: name,
      hint: `PDF 미리보기를 만드는 중 · 경과 ${fmtDuration((Date.now() - started) / 1000)} · 한 번 만든 뒤에는 바로 열립니다`,
    });
    setStatus(`PowerPoint를 여는 중… ${name}`);
  };
  const delay = setTimeout(() => { paint(); timer = setInterval(paint, 1000); }, 250);
  return () => {
    clearTimeout(delay);
    clearInterval(timer);
    if (run !== convertRuns[side]) return;
    convertRuns[side]++;
    if (timer) { dualView.setBusy(side, null); setStatus(''); }
  };
}
async function openPdfOrThrow(side, p, isCurrent) {
  const unlock = lockSwitch(); // 파일을 읽는 동안(hold 이전)부터 잠근다
  try { return await loadPdfInto(side, p, isCurrent); } finally { unlock(); }
}
async function loadPdfInto(side, p, isCurrent = () => true) {
  // 새 문서를 고르면 발표(와 준비 중이던 시작)는 끝난다. 발표 중이 아니면 기다림 없이 곧바로 읽기를 시작한다.
  presentationRun++;
  if (presenting()) await stopPresentation();
  // 메인이 정규화한 경로를 그대로 보관 — 번역 IPC의 화이트리스트 키와 어긋나지 않게.
  // PowerPoint를 건네면 main이 프로젝트 안의 미리보기 PDF 경로와 바이트를 돌려준다(path는 그 PDF다).
  const converted = isPowerPoint(p) ? showConverting(side, p) : null;
  let file;
  try { file = await window.wcompare.readBytes(p); } finally { converted?.(); }
  const { path: real, bytes, sha256, visibleProject, hideOccludedText } = file;
  if (!isCurrent()) return;
  // 이 자리의 문서가 밀려난다 — 아직 쓰지 못한 그 문서의 마커를 닫히기 전에 남긴다.
  if (dualView && markerSaveTimers.has(pdfPaths[side]) && pdfPaths[side] !== real) {
    await flushMarkerSaves();
    if (!isCurrent()) return;
  }
  // 문서를 갈아 끼우기 전에 읽던 자리를 남기고, 다 열릴 때까지는 중간 상태를 기록하지 않는다.
  if (pdfPaths[side] && pdfPaths[side] !== real) flushReading(); // 빈 칸에 여는 것은 떠나는 것이 아니다
  const release = reading.hold();
  try {
    pdfProjects.set(real, paperInfo(file));
    ensureDualView();
    setMode('pdf');
    await dualView.openSide(side, { bytes, path: real, sha256, hideOccludedText, isCurrent });
    if (!isCurrent()) return;
    pdfPaths[side] = real;
    pdfHashes[side] = sha256;
    readingFresh.add(side);
    if (visibleProject) workspacePanel?.selectProject(visibleProject, isCurrent);
    autoLayoutForDocs(); // PDF 하나면 원문만 전체 폭, 두 번째 문서가 들어오면 대조
    // 자동 복원: 이 PDF에 저장된 마커를 불러와 붙인다(단순 열기·DnD·CLI·최근 파일 모두 이 경로를 지난다).
    // 이미 메모리에 이 문서의 마커가 있으면(같은 PDF를 다른 pane에서 먼저 열어 편집 중) 덮어쓰지 않는다.
    // 프로젝트 로드는 openByPath→여기로 들어와 자동 복원하지만, onProjectLoad가 마지막에
    // setMarkers로 프로젝트 파일의 markers를 덮어써 "프로젝트가 우선"한다(설계 확정).
    await restoreMarkers(side, real);
    if (!isCurrent()) return;
    await syncSummaryToDoc(); // 요약 대상 문서가 바뀌었을 때만 패널을 갈아 끼운다
    updatePdfBtns();
    refreshTranslationInfo(); // 열린 문서가 바뀌었으니 "지울 번역본이 있는가"를 다시 묻는다(비동기, 열기를 막지 않는다)
    await adoptReadingProject(isCurrent); // 다른 프로젝트의 문서면 읽던 쪽과 보기 상태를 되살린다
  } finally { release(); }
}
async function openPdf(side, p) {
  try {
    await openPdfOrThrow(side, p);
  } catch (e) {
    // PowerPoint는 변환 단계의 사유(LibreOffice 없음, 손상된 파일 등)를 main이 쓴 문장 그대로 보여 준다.
    if (isPowerPoint(p)) alert(`PowerPoint를 열 수 없습니다 (${baseName(p)}): ` + ipcMessage(e));
    else alert('PDF를 열 수 없습니다: ' + (e?.message || e));
  }
}

// ===== 마커 자동 영속화 =====
// 저장은 문서 경로별로 500ms 디바운스한다. 복원은 열기 직후 1회.
const markerSaveTimers = new Map(); // 문서경로 → setTimeout 핸들
async function restoreMarkers(side, docPath) {
  try {
    const saved = await window.wcompare.markers.load(docPath);
    // 디스크에 저장분이 있고 메모리에 아직 이 문서 마커가 없을 때만 붙인다(진행 중 편집 클로버 방지).
    if (saved.length && pdfPaths[side] === docPath) {
      const current = dualView.getMarkersByPath(docPath);
      const restored = current.length ? [...current, ...saved.filter(m => !current.some(existing => existing.id === m.id))] : saved;
      dualView.setMarkers(side, restored);
    }
  } catch (e) {
    console.warn('마커 복원 실패(무시):', e?.message || e);
  }
}
function scheduleMarkerSave(docPath) {
  if (!docPath) return;
  clearTimeout(markerSaveTimers.get(docPath));
  markerSaveTimers.set(docPath, setTimeout(() => {
    markerSaveTimers.delete(docPath);
    // 경로 기준으로 현재 마커를 읽는다 — 그사이 switch로 side가 바뀌어도 대상이 어긋나지 않는다.
    const markers = dualView.getMarkersByPath(docPath);
    window.wcompare.markers.save(docPath, markers).catch((e) => console.warn('마커 저장 실패(무시):', e?.message || e));
  }, 500));
}
// 밀려 있는 마커 저장을 지금 끝낸다 — 다른 프로젝트로 넘어가 문서가 닫히기 전에 부른다.
// 마커는 부르는 순간(문서가 아직 열려 있을 때) 읽고, 기록이 끝날 때까지 기다린다.
async function flushMarkerSaves() {
  const saves = [...markerSaveTimers].map(([docPath, timer]) => {
    clearTimeout(timer);
    return window.wcompare.markers.save(docPath, dualView.getMarkersByPath(docPath))
      .catch((e) => console.warn('마커 저장 실패(무시):', e?.message || e));
  });
  markerSaveTimers.clear();
  await Promise.all(saves);
}
// 창이 닫힐 때 디바운스 대기 중인 저장을 즉시 흘려보낸다 — 편집 후 500ms 이내 종료 시 유실 방지.
// invoke는 비동기지만 main 프로세스가 렌더러보다 오래 살아 있어 기록은 완료된다.
window.addEventListener('pagehide', () => {
  for (const [docPath, timer] of markerSaveTimers) {
    clearTimeout(timer);
    window.wcompare.markers.save(docPath, dualView.getMarkersByPath(docPath)).catch(() => {});
  }
  markerSaveTimers.clear();
});

// 좌우 교체 — 뷰어 문서와 경로를 함께 맞바꾼다.
async function switchSides() {
  if (translating || presenting() || switchLocks) return; // 발표 중이거나 열리는 중인 문서의 자리를 바꾸지 않는다
  if (layout === 'learn') { await switchLearningSide(); return; }
  if (layout !== 'compare') {
    const next = representativeSide === 'left' ? 'right' : 'left';
    if (pdfPaths[next]) representativeSide = next;
    try { localStorage.setItem('wc-reader-side', representativeSide); } catch { /* Storage may be unavailable. */ }
    applyLayout();
    return;
  }
  const release = reading.hold(); // 뷰어와 경로가 엇갈린 순간을 기록하지 않는다
  try {
    await dualView?.switchSides();
    [pdfPaths.left, pdfPaths.right] = [pdfPaths.right, pdfPaths.left];
    [pdfHashes.left, pdfHashes.right] = [pdfHashes.right, pdfHashes.left];
  } finally { release(); }
  // 요약 대상은 "왼쪽 우선"이라 교체와 함께 바뀐다 → 패널도 새 대상 문서로 다시 묶는다.
  // 빠뜨리면 닫힌 뒤에도 앞 문서 요약이 남아 새 문서용 생성 버튼이 사라진다.
  await syncSummaryToDoc();
  applyLayout();
  updatePdfBtns();
}

// ===== 논문 요약 =====
// 요약 재료는 "원문" 쪽에서 뽑는다 — 왼쪽이 있으면 왼쪽, 없으면 오른쪽.
// 번역본을 다시 요약하면 번역에서 한 번 잃은 것 위에 요약 손실이 또 겹치기 때문이다.
// 요약이 이미 어떤 문서에 묶여 있으면 그 문서가 "지금 있는 쪽"을 쓴다 — Switch로 좌우를 옮겨
// 다녀도 요약은 문서를 따라간다(마커가 side가 아니라 문서 경로에 묶여 있는 것과 같은 규칙).
// 아직 묶이지 않았으면 원문 쪽(왼쪽 우선)을 고른다.
const summarySide = () => {
  if (summaryDoc) {
    if (pdfPaths.left === summaryDoc) return 'left';
    if (pdfPaths.right === summaryDoc) return 'right';
  }
  return pdfPaths.left ? 'left' : (pdfPaths.right ? 'right' : null);
};

// 요약 생성의 세대. 문서가 바뀔 때마다(열기·닫기) 올린다.
// 진행 중이던 생성은 "끝나지 않을 수도" 있다 — 문서를 닫으면 pdf.js가 loadingTask를 destroy하고,
// 그때 대기 중이던 getPageTexts/getOutline promise는 영영 settle되지 않는다. 그래서 취소를
// 기다리는 대신 세대를 올려 무효로 표시하고, 늦게 끝나더라도 새 문서 화면을 건드리지 않게 한다.
let summaryRun = 0;
// 요약 패널이 지금 어느 "문서"의 것인지. side가 아니라 경로로 들고 있는 이유: Switch로 문서가
// 좌우를 옮겨 다니는데, 닫힌 문서가 어느 쪽에 있었는지로 판정하면 어긋난다
// (실제 버그: A를 요약 → Switch → 오른쪽으로 옮겨간 A를 닫으면, 'right !== left'라서
//  "요약 side가 아니다"로 오판해 A의 요약이 남고 새 문서용 생성 버튼이 사라졌다).
let summaryDoc = null;
function resetSummaryPanel() {
  summaryRun++;
  summaryDoc = null;
  summaryPanel?.reset();
  // main에 걸려 있는 LLM 호출도 끊는다 — 화면에서 버린 결과를 위해 계속 돈이 나갈 이유가 없다.
  window.wcompare.cancelSummarize().catch(() => {});
}

// 요약 패널을 열려 있는 문서에 다시 묶는다. 열기·닫기·Switch가 모두 이 한 곳을 지나게 해서
// 세 경로가 서로 다른 판정을 하지 않게 한다.
//
// 규칙은 하나다: **주인 문서가 아직 열려 있으면 아무것도 하지 않는다.**
// Switch는 문서를 닫지 않고 자리만 바꾸므로 이 규칙 덕분에 읽던 요약이 그대로 남는다
// (side 기준으로 판정하면 Switch 한 번에 요약이 사라진다 — 실제로 그랬다).
// 주인이 닫혔을 때만 남은 문서로 갈아 끼우고, 아무것도 없으면 비운다.
async function syncSummaryToDoc() {
  if (!summaryPanel) return;
  const open = [pdfPaths.left, pdfPaths.right].filter(Boolean);
  if (summaryDoc && open.includes(summaryDoc)) return; // 주인이 살아 있다 → 그대로 둔다
  const next = pdfPaths.left || pdfPaths.right || null;
  if (next) await restoreSummary(next); else resetSummaryPanel();
}

// 원문의 실제 페이지 경계를 유지한다. 목차는 구조 안내로만 전달하고 본문을 중복하지 않는다.
async function collectSummaryMaterial(side) {
  const [title, pageTexts, rawOutline] = await Promise.all([
    dualView.getTitle(side),
    dualView.getPageTexts(side),
    dualView.getOutlineOf(side).catch(() => null), // 목차 없는 PDF가 흔하다 — 없는 것으로 취급
  ]);
  const flat = flattenOutline(rawOutline);
  // dest→페이지 변환은 pdf.js 문서 객체가 필요한 비동기 작업이라 여기서 한 번에 처리해
  // 순수 모듈(pdfOutline)에는 이미 페이지가 매겨진 데이터만 넘긴다.
  const withPages = [];
  for (const it of flat) withPages.push({ ...it, startPage: await dualView.destToPage(side, it.dest) });
  const ranges = sectionRanges(withPages, pageTexts.length);
  const source = prepareReadingSource(pageTexts);
  return { title: title || '', outline: ranges.length ? outlineDigest(ranges) : null, ...source };
}

// 첫 생성은 선택한 탭 하나. 전체 만들기만 네 탭을 순서대로 요청한다.
// 재생성하지 않은 캐시와 실패한 탭의 기존 내용은 보존한다.
async function generateSummary(kinds = SUMMARY_KINDS, { strict = false } = {}) {
  // 호출자가 뭘 넘기든 SUMMARY_KINDS의 부분집합으로만 좁힌다 — 낯선 kind나 중복이 그대로
  // 진행률 분모·저장 경로까지 흘러들지 않게(방어적 필터링), 순서도 SUMMARY_KINDS 기준으로 고정.
  kinds = SUMMARY_KINDS.filter((k) => kinds.includes(k));
  if (!kinds.length) return;
  const side = summarySide();
  if (!side) throw new Error('먼저 PDF를 여세요');
  if (translating) throw new Error('번역이 끝난 뒤에 생성할 수 있습니다');
  const docPath = pdfPaths[side];
  // 이 실행의 세대. 도중에 문서가 바뀌면(닫기·다른 문서 열기) 세대가 어긋나므로,
  // 늦게 끝나더라도 새 문서의 패널에 앞 문서의 요약을 쓰지 않는다.
  const myRun = ++summaryRun;
  const alive = () => myRun === summaryRun;

  summaryPanel.setBusy({ title: '논문 요약 준비 중…', sub: '본문과 목차를 읽는 중' });
  let material;
  try {
    material = await collectSummaryMaterial(side);
  } catch (e) {
    if (alive()) summaryPanel.setBusy(null);
    throw new Error('본문을 읽지 못했습니다: ' + (e?.message || e));
  }
  if (!alive()) return; // 본문을 읽는 사이에 문서가 바뀌었다 — 조용히 물러난다

  // 결과 저장은 이번에 생성한 탭만 병합한다. 기존 버전 정보와 잘림 표시는 이어받는다.
  let readingVersions = {};
  let previousTruncated = false;
  try {
    const prev = await window.wcompare.summary.load(docPath);
    readingVersions = { ...prev?.meta?.readingVersions };
    previousTruncated = !!prev?.meta?.truncated;
  } catch (e) {
    console.warn('요약 캐시 선로드 실패(무시):', e?.message || e); // 캐시가 없어도 생성은 계속된다
  }

  if (!alive()) return;
  const failed = [];
  let truncated = !!material.truncated || (kinds.length < SUMMARY_KINDS.length && previousTruncated);
  summaryPanel.setSourceTruncated(truncated);
  let done = 0;
  let produced = 0; // 이번 실행이 실제로 만들어 낸 파트 수 — 저장 여부를 이걸로 판단한다
  const generatedParts = {};
  // 단일 탭 재생성은 단계가 하나뿐이라 ratio가 끝날 때까지 0%로 굳는다 — createBusy는 ratio가
  // 숫자가 아니면 막대를 숨기고 "불확정"으로 보여 주므로 그때는 ratio를 넘기지 않는다.
  // "완성된 탭부터 읽으라"는 안내도 탭 하나짜리 실행에는 뜻이 없어 함께 뺀다.
  const many = kinds.length > 1;
  try {
    for (const kind of kinds) {
      if (!alive()) return; // 문서가 바뀌었다 — 남은 탭을 만들 이유가 없다
      summaryPanel.setBusy({
        title: '논문 요약 생성 중…',
        sub: many ? `${SUMMARY_LABEL[kind]} (${done + 1}/${kinds.length})` : `${SUMMARY_LABEL[kind]} 다시 생성 중`,
        ...(many ? { hint: '완성된 탭부터 바로 읽을 수 있습니다', ratio: done / kinds.length } : {}),
      });
      try {
        const res = await window.wcompare.summarize({ path: docPath, kind, ...material });
        generatedParts[kind] = res.content;
        readingVersions[kind] = READING_VERSION;
        produced++;
        truncated = truncated || !!res.truncated;
        if (!alive()) return; // 기다리는 사이에 문서가 바뀌었다면 새 화면에 앞 문서 요약을 쓰지 않는다
        summaryPanel.setPart(kind, res.content);
        summaryPanel.setVersions(readingVersions);
        // 여러 탭을 한꺼번에 만들 때만 완성된 overview로 점프한다 — 탭 하나만 재생성하는 중에는
        // 사용자가 보고 있던(재생성을 누른) 탭을 그대로 두어야 한다("낚아채지 않는다").
        if (kind === 'overview' && kinds.length > 1) summaryPanel.setTab('overview');
      } catch (e) {
        // 실패해도 parts[kind]는 위에서 깔아 둔 기존 캐시 값 그대로 남는다 — ''로 덮이지 않는다.
        failed.push(`${SUMMARY_LABEL[kind]} — ${ipcMessage(e)}`);
      }
      done++;
    }
  } finally {
    // 낡은 실행이 새 문서의 진행 표시를 지우지 않게 한다.
    if (alive()) summaryPanel.setBusy(null);
    // 다른 창에서 완성한 탭과 실패한 탭의 기존 결과를 덮어쓰지 않는다.
    if (produced) {
      await window.wcompare.summary.save(docPath, generatedParts, { truncated, readingVersions })
        .catch((e) => { if (strict) throw e; console.warn('요약 저장 실패(무시):', e?.message || e); });
    }
  }
  if (failed.length) throw new Error(failed.join('\n'));
  if (strict && !alive()) throw new Error('문서가 바뀌어 요약 작업이 중단되었습니다.');
  return { path: docPath, kinds, truncated };
}

// 요약 내보내기(복사/저장). 마크다운 조립은 main의 summaryExport.js 한 곳에서만 한다 —
// 복사와 저장이 각자 조립하면 mermaid 펜스 규칙 같은 것이 두 경로에서 갈린다.
// 범위는 늘 "요약 전체"다. 탭 하나만 담는 옵션(scope:'current')도 API에는 있지만, 버튼 라벨이
// 그냥 '복사'/'저장'이라 사용자는 눈앞의 요약 전체가 담기리라 기대한다 — 범위를 좁히려면
// 라벨에도 그 사실을 실어야 하고(옆의 '이 탭 다시 생성'처럼), 그만큼 좁은 탭바를 또 잡아먹는다.
// docPath는 표제와 기본 파일명에만 쓰인다(main이 파일을 읽거나 쓰는 데 쓰지 않는다).
// 던진 오류는 요약 패널이 인라인으로 보여 준다 — 여기서 alert을 띄우지 않는다.
async function exportSummary(save) {
  const parts = summaryPanel.getParts();
  if (!SUMMARY_KINDS.some((k) => parts[k])) throw new Error('내보낼 요약이 없습니다');
  let text; let fileName;
  try {
    ({ text, fileName } = await window.wcompare.summary.exportText(parts, { docPath: summaryDoc || '' }));
  } catch (e) {
    throw new Error(ipcMessage(e));
  }
  if (!text) throw new Error('내보낼 요약이 없습니다');
  try {
    if (!save) {
      await window.wcompare.copyText(text);
      return '복사됨';
    }
    // 경로는 렌더러가 만들지 않는다 — main이 띄운 저장 다이얼로그에서 사용자가 고른 곳에만 쓴다.
    const res = await window.wcompare.summary.exportSave(text, fileName);
    return res ? '저장됨' : ''; // null이면 사용자가 취소한 것 — 아무 말도 하지 않는다
  } catch (e) {
    throw new Error(ipcMessage(e));
  }
}

// 캐시 복원 — LLM 호출이 느리고 비싸서, 같은 논문을 다시 열면 기다림 없이 떠야 한다.
async function restoreSummary(docPath) {
  if (!summaryPanel) return;
  resetSummaryPanel(); // 앞 문서의 내용도, 진행 중이던 생성의 잠금도 함께 푼다
  summaryDoc = docPath; // reset이 null로 되돌린 뒤에 이 문서로 다시 묶는다
  try {
    const { parts, meta } = await window.wcompare.summary.load(docPath);
    if (summaryDoc !== docPath) return;
    summaryPanel.setVersions(meta?.readingVersions || {});
    summaryPanel.setSourceTruncated(meta?.truncated);
    for (const kind of SUMMARY_KINDS) if (parts?.[kind]) summaryPanel.setPart(kind, parts[kind]);
  } catch (e) {
    console.warn('요약 복원 실패(무시):', e?.message || e);
  }
}

// ===== pdf 번역 (transpaper) =====
// 한쪽에만 PDF가 열려 있을 때, 그 PDF를 한국어로 번역해 반대편 pane에 띄운다.
let translating = false;
let translateTarget = null; // 진행 상황을 띄울 빈 pane
let translateProgress = null; // 이번 번역의 진행 계산기(translationProgress.js). 번역마다 새로 만든다
let directCodexPdf = false;
let translateNative = null; // PowerPoint 원문을 번역하는 중이면 그 문서 정보({ name, … })
let translateMessage = ''; // main이 알려 준 현재 단계 문장(있을 때만)
let localPdfEnabled = false;
let translateStart = 0;
let translateTimer = 0;
const loadedPdfSides = () => ['left', 'right'].filter((s) => pdfPaths[s]);

function fmtDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '--:--';
  const s = Math.round(sec);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

// 지금 보여 줄 진행 문구. PDF는 끝난 쪽, PowerPoint는 끝난 문단을 센다.
function translateProgressState() {
  const now = Date.now();
  const view = translateProgress.view(now);
  const unit = translateNative ? '문단' : '페이지';
  const elapsed = `경과 ${fmtDuration((now - translateStart) / 1000)}`;
  const title = '한국어 번역 중…';
  // 끝난 수를 아직 듣지 못한 엔진(Codex·PowerPoint)은 0%라고 하지 않고 무엇을 하는 중인지만 말한다.
  const counted = view.total > 0 && (view.done > 0 || !(directCodexPdf || translateNative));
  const count = counted ? countText(view, unit) : '';
  const ratio = counted ? view.done / view.total : undefined;
  if (view.finishing) {
    const step = translateNative ? '번역한 PowerPoint와 대조용 PDF를 만드는 중' : '번역 PDF를 마무리하는 중';
    return { title, sub: count ? `${count} · ${step}` : step, hint: elapsed, ratio };
  }
  const whole = view.total ? `전체 ${view.total}${unit}` : ''; // 아는 것은 전체 수뿐이다 — 끝난 수는 말하지 않는다
  if (view.stage === 'loading-local' && !view.done) {
    return { title, sub: `llama-server에서 로컬 번역 모델을 불러오는 중${whole && ` · ${whole}`}`, hint: `${elapsed} · 남은 시간 계산 중…` };
  }
  if (translateNative && !counted) {
    return { title, sub: translateMessage || `${translateNative.name}의 글상자·표·노트를 번역하는 중`,
      hint: `${elapsed} · 서식을 유지한 ${translatedName(translateNative.name)}와 대조용 PDF를 함께 만듭니다` };
  }
  if (!counted && directCodexPdf) {
    return { title, sub: `Codex가 원본 PDF ${whole || '전체'}를 번역하고 레이아웃을 구성하는 중`, hint: `${elapsed} · 쪽별 완료 보고를 기다리는 중` };
  }
  return { title, sub: count || countText(view, unit), hint: `${elapsed} · ${etaText(view, unit, now)}`, ratio };
}

// 진행 상황은 번역본이 들어올 "빈 창"에 오버레이로 보여준다. 그 창이 숨어 있으면 화면 아래 줄에 보여 준다.
function showTranslateProgress() {
  if (!translateTarget || !translateProgress) return;
  const state = translateProgressState();
  dualView?.setBusy(translateTarget, state);
  const row = $('translate-status');
  row.hidden = mode === 'pdf' && (layout === 'compare' || $('pdfview').dataset.readerSide === translateTarget);
  row.querySelector('span').textContent = `${state.title} ${state.sub} · ${state.hint}`;
  const bar = row.querySelector('progress');
  bar.hidden = state.ratio === undefined;
  bar.value = Math.floor((state.ratio || 0) * 100);
}

// 번역본 삭제 — 지울 파일이 있는지는 main만 안다(경로 유도 규칙이 거기에 있다).
// 렌더러는 그 답을 캐싱해 버튼 상태와 안내 문구에만 쓴다.
let translationInfo = { source: null, targets: [] };
let translationInfoRun = 0;
function openTranslationPair() {
  const paths = loadedPdfSides().map(side => pdfPaths[side]);
  return paths.length === 2 && paths.includes(translationInfo.source)
    && paths.some(file => translationInfo.targets.includes(file));
}
async function refreshTranslationInfo() {
  const my = ++translationInfoRun;
  const paths = loadedPdfSides().map((s) => pdfPaths[s]);
  let next = { source: null, targets: [] };
  if (paths.length) {
    try { next = await window.wcompare.translation.info(paths); }
    catch { /* 조회 실패는 버튼을 잠그는 것으로 충분하다 — 열기 흐름을 오류로 끊지 않는다 */ }
  }
  if (my !== translationInfoRun) return; // 기다리는 사이 문서가 또 바뀌었다 — 늦게 온 답은 버린다
  translationInfo = next;
  updatePdfBtns();
}

async function deleteTranslation() {
  const { source, targets } = translationInfo;
  if (translating || !source || !targets.length) return;
  let res;
  try {
    res = await window.wcompare.translation.remove(source);
  } catch (e) {
    alert('번역본 삭제 실패: ' + ipcMessage(e));
    await refreshTranslationInfo(); // 실패 사유가 "이미 없음"일 수도 있으니 상태를 다시 맞춘다
    return;
  }
  if (res.canceled || !res.removed.length) return;
  // 지운 파일이 화면에 열려 있으면 그 pane을 닫는다 — 없는 파일을 계속 보여줄 수는 없다.
  // main이 정규화(realpath)한 경로를 돌려주므로 pdfPaths와 그대로 비교된다.
  for (const side of ['left', 'right']) {
    if (res.removed.includes(pdfPaths[side])) await closeFile(side);
  }
  await refreshTranslationInfo();
  setStatus(`번역본을 휴지통으로 옮겼습니다: ${res.removed.map((p) => p.split('/').pop()).join(', ')}`);
}

function updatePdfBtns() {
  syncOpenFiles();
  const only = loadedPdfSides().length === 1;

  const d = $('btn-del-translation');
  if (d) {
    const n = translationInfo.targets.length;
    d.disabled = translating || !n;
    d.title = translating ? '번역 중에는 삭제할 수 없습니다'
      : n ? `${translationInfo.targets.map((p) => p.split('/').pop()).join(', ')} 을(를) 휴지통으로 옮깁니다`
        : '지울 한국어 번역본이 없습니다';
  }

  const t = $('btn-translate');
  if (t) {
    const pair = localPdfEnabled && openTranslationPair();
    t.disabled = !translating && !only && !pair;
    t.textContent = translating ? '번역 취소' : '한국어 번역 ▶';
    t.title = translating ? '진행 중인 번역을 취소합니다'
      : only || pair ? '선택한 엔진으로 번역해 반대편에 엽니다 (⌥+클릭 = 다시 번역)'
        : 'PDF를 한쪽에만 열었을 때 사용할 수 있습니다';
  }
  const p = $('btn-present');
  if (p) {
    const ready = mode === 'pdf' && !!presentationSide();
    p.disabled = !ready || translating || reloadingFiles;
    p.title = translating ? '번역이 끝난 뒤에 발표할 수 있습니다'
      : ready ? '지금 보는 문서로 발표를 시작합니다 — 현재 쪽부터 (F5 = 처음부터 · ⇧F5 = 현재 쪽부터)'
        : '발표할 PDF 또는 PowerPoint를 먼저 여세요';
  }
  updateSwitchBtn();
}
function updateSwitchBtn() {
  const any = loadedPdfSides().length > 0;
  const s = $('btn-switch');
  if (s) {
    const learnable = layout === 'learn' && !!learningCounterpart();
    s.disabled = translating || switchLocks > 0 || (layout === 'learn' ? !learnable : layout !== 'compare' ? loadedPdfSides().length < 2 : !any);
    s.title = translating ? '번역 중에는 교체할 수 없습니다' : switchLocks ? '문서를 다 연 뒤에 교체할 수 있습니다' : layout === 'learn' && !learnable ? '이 논문의 번역본이 있을 때 전환할 수 있습니다' : layout !== 'compare' ? '표시할 원문 / 번역본을 전환합니다' : '좌우 화면을 서로 바꿉니다';
    s.textContent = layout !== 'compare' ? '⇄ 원문 / 번역' : '⇄ Switch';
  }
}

// force=true면 이미 번역본이 있어도 새로 만든다(⌥+클릭). 기본은 기존 번역본 재사용.
// compare=true면 대조 버튼으로 시작한 것이다: 어느 형태에서든 대조로 옮기고, 실패하면 보던 형태로 돌아간다.
async function translatePdf(force = false, { strict = false, sourcePath, compare = false } = {}) {
  if (strict && translating) throw new Error('번역이 이미 진행 중입니다.');
  if (translating) { await window.wcompare.cancelTranslate(); return; }
  if (presenting()) { if (strict) throw new Error('발표 중에는 번역할 수 없습니다.'); return; }
  const inputPath = sourcePath || (localPdfEnabled && openTranslationPair() ? translationInfo.source : null);
  const side = inputPath ? loadedPdfSides().find(side => pdfPaths[side] === inputPath) : loadedPdfSides()[0];
  if (!side) { if (strict) throw new Error('번역할 PDF를 찾을 수 없습니다.'); return; }
  const src = pdfPaths[side];
  // PowerPoint는 엔진과 무관하게 원래 파일을 같은 형식으로 번역한다(PDF 통짜 번역 경로를 타지 않는다).
  translateNative = formatOf(src);
  translateMessage = '';
  directCodexPdf = !translateNative && $('set-translate-engine').value === 'codex';

  translating = true;
  translateTarget = side === 'left' ? 'right' : 'left';
  translateStart = Date.now();
  // PowerPoint의 전체 수는 쪽이 아니라 문단이라 main이 알려 줄 때까지 비워 둔다.
  translateProgress = createTranslationProgress({ total: translateNative ? 0 : pdfState?.[side]?.count || 0, now: translateStart });
  if (layout === 'learn' && !compare) showLearningSide(side); // 번역본이 옆자리에 들어와도 보던 원문을 지킨다
  // 진행 상황은 번역본이 들어올 빈 칸에 표시되고, 끝나면 원문과 나란히 놓인다 → 원문 보기에서는 대조로 연다.
  const returnTo = compare || layout === 'original' ? layout : null;
  if (returnTo) setLayout('compare');
  updatePdfBtns();
  // 분모(전체 페이지 수)는 이미 알고 있으므로 처음부터 "0 / N 페이지"로 보여준다.
  // 첫 완료 보고는 한 쪽 번역이 끝나야 오므로 그동안은 0/N이고 남은 시간은 계산 중이다.
  showTranslateProgress();
  clearInterval(translateTimer);
  translateTimer = setInterval(() => { if (translating) showTranslateProgress(); }, 1000); // 경과 시간을 매초 갱신
  try {
    const res = await window.wcompare.translatePdf({ path: src, force });
    if (!res.existed) void explanationPanel?.refresh(); // 이전 번역본으로 만든 해석이면 알린다
    await openPdfOrThrow(translateTarget, res.output);
    // 이미 만들어 둔 번역본은 묻지 않고 그대로 연다. 번역은 페이지마다 LLM을 부르는 작업이라
    // 논문 하나에 수 분이 걸리므로, 되묻는 순간 실수로 같은 일을 다시 시키기 쉽다.
    // 다시 만들고 싶으면 ⌥(Alt)를 누른 채 번역 버튼을 누른다(버튼 툴팁에 안내).
    // 안내는 openPdf 뒤에 쓴다 — openPdf가 setMode('pdf')를 지나며 상태줄을 비우기 때문.
    // PowerPoint는 화면의 PDF 말고도 편집할 수 있는 같은 형식의 번역본이 프로젝트에 남는다 — 그 이름으로 알린다.
    const made = translateNative ? translatedName(translateNative.name) : baseName(res.output);
    if (res.existed) setStatus(`기존 번역본을 재사용했습니다: ${made}`);
    else if (translateNative) setStatus(`번역 완료 · 편집 가능한 ${made}을(를) 프로젝트의 translation 폴더에 저장했습니다 (File → Show Project Folder)`);
    if (res.partial) {
      const message = res.untranslatedBlocks
        ? `${res.affectedPages}개 페이지에 걸쳐 ${res.untranslatedBlocks}개 텍스트 영역을 원문으로 유지했습니다.`
        : '일부 페이지는 번역에 실패해 원문 그대로 유지되었습니다.';
      if (strict && !res.translatedBlocks) throw new Error(message);
      setStatus(message);
      if (!strict) alert(message);
    }
    return res;
  } catch (e) {
    if (strict) throw e;
    alert('번역 실패: ' + (e?.message || e));
  } finally {
    clearInterval(translateTimer);
    dualView?.setBusy(translateTarget, null);
    $('translate-status').hidden = true;
    translating = false;
    translateTarget = null;
    translateProgress = null;
    translateNative = null;
    translateStart = 0;
    // 취소·실패로 번역본이 열리지 않았으면 빈 칸을 남기지 않고 원문 보기로 되돌린다.
    if (returnTo && layout === 'compare' && loadedPdfSides().length < 2) setLayout(returnTo === 'compare' ? 'original' : returnTo);
    updatePdfBtns();
  }
}

window.wcompare.onTranslateProgress((report) => {
  if (!translating || !translateProgress) return;
  translateProgress.update(report); // 숫자 없이 단계만 와도 되고, 맞지 않는 수는 무시한다
  if (typeof report.message === 'string') translateMessage = report.message.trim();
  showTranslateProgress();
});

// ===== 발표 =====
// 지금 보는 문서(PDF, 또는 PDF 미리보기로 열린 PowerPoint)를 슬라이드 쇼로 보여 준다. 화면과 조작은
// presenter.js가 맡고, 여기서는 "어느 문서의 몇 쪽부터, 어떤 노트와 함께"를 정해 넘긴다.
// 발표는 시작할 때의 문서에 묶인다 — 다른 문서를 열거나 닫으면 끝내고, 그동안 보기 전환·단축키는 막는다.
let presenter = null; // 처음 발표할 때 만든다
let presentationRun = 0; // 시작 준비(메모 저장·노트 읽기) 중에 문서가 바뀌면 그 시작을 버린다
let presentationPreparing = false; // 준비 중에 F5·버튼을 또 눌러도 한 번만 시작한다
const presenting = () => !!presenter?.active();
async function stopPresentation() {
  presentationRun++;
  if (!presenting()) return;
  try { await presenter.stop(); }
  catch (error) { console.warn('발표 종료 실패(무시):', error?.message || error); }
}
// 발표할 문서가 놓인 쪽: 하나만 보이면 그 문서, 둘 다 보이면(대조) 마지막으로 만진 쪽.
function presentationSide(st = pdfState) {
  const sides = ['left', 'right'].filter(side => pdfPaths[side] && st?.loaded[side] && st.visible?.[side] !== false);
  if (sides.length < 2) return sides[0] || null;
  return sides.includes(st.active) ? st.active : sides.includes(representativeSide) ? representativeSide : sides[0];
}
// 쪽별 발표자 노트: PowerPoint에 들어 있던 슬라이드 노트 + 이 앱에서 쓴 쪽 메모. 둘 다 있으면 구분해 잇는다.
async function presentationNotes(file) {
  const paper = pdfProjects.get(file);
  const slide = paper?.format?.notes || {};
  let mine = {};
  if (paper?.paperKey) {
    try { mine = (await window.wcompare.paperNotes.load(paper.paperKey))?.pages || {}; }
    catch (error) { console.warn('쪽 메모 읽기 실패(무시):', error?.message || error); }
  }
  const text = value => (typeof value === 'string' ? value.trim() : '');
  const notes = {};
  for (const page of new Set([...Object.keys(slide), ...Object.keys(mine)])) {
    const original = text(slide[page]);
    const own = text(mine[page]);
    if (original && own) notes[page] = `${original}\n\n— 내 메모 —\n${own}`;
    else if (original || own) notes[page] = original || own;
  }
  return notes;
}
async function startPresentation({ fromStart = false } = {}) {
  if (mode !== 'pdf' || !dualView || presenting() || presentationPreparing) return;
  if (translating || reloadingFiles) { setStatus('진행 중인 작업이 끝난 뒤에 발표를 시작할 수 있습니다'); return; }
  presentationPreparing = true;
  try {
    // 문서를 여는 중이면(읽던 쪽·번역본 복원) 화면이 자리 잡은 뒤의 문서와 쪽으로 시작한다.
    for (let i = 0; i < 60 && readingHolds; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
    await preparePresentation(fromStart);
  } finally { presentationPreparing = false; }
}
async function preparePresentation(fromStart) {
  if (mode !== 'pdf' || presenting() || translating || reloadingFiles) return;
  const run = ++presentationRun;
  const current = () => run === presentationRun && mode === 'pdf' && !presenting();
  const side = presentationSide();
  const file = side && pdfPaths[side];
  const total = file ? pdfState[side].count : 0;
  if (!total) { setStatus('발표할 PDF 또는 PowerPoint를 먼저 여세요'); return; }
  // 발표 화면의 n번째 슬라이드 = slides[n - 1]번째 원래 쪽. 숨긴 쪽이 없으면 둘은 같다.
  const slides = presentablePages(file, total);
  const count = slides.length;
  if (!count) { setStatus('모든 슬라이드가 숨겨져 있어 발표할 슬라이드가 없습니다'); return; }
  const original = (n) => slides[n - 1];
  // 지금 보는 쪽이 숨긴 쪽이면 그다음 보이는 쪽에서, 뒤에 없으면 앞의 마지막 보이는 쪽에서 시작한다.
  const here = Math.min(total, Math.max(1, pdfState[side].page || 1));
  const next = fromStart ? 0 : slides.findIndex(n => n >= here);
  const page = next < 0 ? count : next + 1;
  // 쓰던 쪽 메모를 먼저 저장해 방금 적은 내용까지 노트에 담는다. 저장에 실패해도 발표는 저장된 메모로 시작한다.
  try { await paperNotesPanel?.flush(); }
  catch (error) { console.warn('발표 전 메모 저장 실패(무시):', error?.message || error); }
  const byPage = await presentationNotes(file);
  if (!current() || pdfPaths[side] !== file) return;
  const notes = {};
  slides.forEach((n, i) => { if (byPage[n]) notes[i + 1] = byPage[n]; });
  // 문서는 경로로 따라간다 — 발표 중에는 좌우를 바꾸지 못하지만, 닫힌 문서의 쪽을 그리거나 옮기지 않기 위해서다.
  const at = () => (pdfPaths[side] === file ? side : ['left', 'right'].find(s => pdfPaths[s] === file) || null);
  const options = {
    count, page, title: docName(file), notes, side,
    render: (n, width = 2200) => {
      const where = at();
      if (!where) return Promise.reject(new Error('발표 문서가 닫혔습니다.'));
      const target = original(n);
      return target ? dualView.renderPage(where, target, width) : Promise.reject(new Error('없는 슬라이드입니다.'));
    },
    // 발표를 마치면 마지막으로 보여 준 쪽에서 이어 읽는다.
    go: (n) => {
      const where = at();
      const target = original(n);
      if (where && target) dualView.gotoPage(target, where);
    },
  };
  // start()는 설정 화면부터 연다. 발표가 끝날 때까지 이어질 수 있으므로 기다리지 않고, 시작 실패만 알린다.
  Promise.resolve()
    .then(() => {
      presenter ||= createPresenter({ api: window.wcompare.presentation });
      return presenter.start(options);
    })
    .catch((error) => { if (error?.name !== 'AbortError') alert('발표를 시작할 수 없습니다: ' + ipcMessage(error)); });
}
window.addEventListener('pagehide', () => { stopPresentation(); }); // 새로 고침·창 닫기에서 청중 창을 남기지 않는다

// ===== 실시간 사전 (macOS 사전 앱) =====
// 드래그로 영어 단어를 선택하면 그 텍스트를 main에 넘기고, main이 검증한 뒤
// macOS 기본 사전 앱(Dictionary.app)에서 연다(앱은 사전 데이터를 직접 갖지 않는다).
// 영어 단어/짧은 구가 아닌 선택은 main이 거절한다(not-word) — 팝업은 없다. 활성 상태는 localStorage("wc-dict").
const DICT_MAX_SELECTION = 200;  // 이보다 긴 선택은 단어 조회가 아니므로 IPC도 보내지 않는다
let dictOn = false;
try { dictOn = localStorage.getItem('wc-dict') === '1'; } catch { /* 스토리지 불가 */ }
let dictSelTimer = 0;             // 선택 디바운스(모드별로 하나만 활성)
let lastSent = '';               // 직전에 보낸 선택 텍스트 — 같은 선택 중복 전송을 막는다
let dictFailWarned = false;      // 사전 앱 실패 안내는 세션당 1회만(매 선택 반복 금지)
let dictExternalCalls = 0;       // e2e 훅용 — lookup() 실제 호출 횟수(중복 전송 방지 이후에만 증가)
let dictLastResult = null;       // e2e 훅용 — 마지막 lookup() 결과

function updateDictBtn() {
  $('btn-dict').textContent = 'Dict: ' + (dictOn ? 'ON' : 'OFF');
  $('btn-dict').classList.toggle('on', dictOn); // ON일 때 버튼 강조
}
// 선택 해제·모드 전환·Dict OFF 시 — 팝업이 없으므로 중복 전송 기준(lastSent)만 리셋한다.
function resetDict() {
  clearTimeout(dictSelTimer);
  lastSent = '';
}
function setDict(on) {
  dictOn = on;
  try { localStorage.setItem('wc-dict', on ? '1' : '0'); } catch { /* 저장 실패 무시 */ }
  if (!on) resetDict();
  updateDictBtn();
}
function toggleDict() { setDict(!dictOn); }

// 선택이 확정되면 사전 앱에서 연다. 같은 선택 반복은 무시한다.
async function sendToExternalDict(text) {
  const t = (text || '').trim();
  if (!dictOn || !t) return;
  if (t === lastSent) return; // 같은 선택으로 중복 전송 방지
  lastSent = t;
  if (t.length > DICT_MAX_SELECTION) return; // 문단 단위 선택 — 단어 조회 대상이 아니다
  dictExternalCalls++;
  try {
    const res = await window.wcompare.dict.lookup(t);
    dictLastResult = res || null;
    if (!res || res.ok || res.code === 'not-word') return; // 영어 단어가 아닌 선택은 조용히 무시
    if (!dictFailWarned) {
      dictFailWarned = true;
      setStatus(res.code === 'unsupported'
        ? '사전 찾기는 macOS에서만 지원합니다'
        : 'macOS 사전 앱을 열지 못했습니다');
    }
    console.warn('사전 열기 실패:', res.code, res.message || '');
  } catch (e) {
    console.warn('사전 열기 실패:', e?.message || e);
  }
}

// diff 모드: 양쪽 inner editor의 선택 변경(300ms 디바운스).
function handleDiffSelection(side) {
  if (!dictOn || mode !== 'diff') return;
  const ed = editorApi.innerOf(side);
  const sel = ed.getSelection();
  if (!sel || sel.isEmpty()) { resetDict(); return; } // 선택 해제 → lastSent 리셋
  sendToExternalDict(editorApi.modelOf(side).getValueInRange(sel));
}
for (const side of ['left', 'right']) {
  editorApi.innerOf(side).onDidChangeCursorSelection(() => {
    if (!dictOn || mode !== 'diff') return;
    clearTimeout(dictSelTimer);
    dictSelTimer = setTimeout(() => handleDiffSelection(side), 300);
  });
}

// PDF 모드: #pdfview mouseup(250ms 디바운스). 선택이 .textLayer 내부이고 비어있지 않을 때만.
function textLayerOf(node) {
  const el = node && (node.nodeType === 1 ? node : node.parentElement);
  return el?.closest?.('.textLayer') || null;
}
function handlePdfSelection() {
  if (!dictOn || mode !== 'pdf') return;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.anchorNode) { resetDict(); return; }
  if (!textLayerOf(sel.anchorNode)) return; // PDF 본문(textLayer) 밖 선택은 무시
  const text = sel.toString();
  if (!text.trim()) { resetDict(); return; }
  sendToExternalDict(text);
}
$('pdfview').addEventListener('mouseup', () => {
  if (!dictOn || mode !== 'pdf') return;
  clearTimeout(dictSelTimer);
  dictSelTimer = setTimeout(handlePdfSelection, 250);
});

// ===== open routing =====
async function openByPath(side, p) {
  if (isPdf(p)) return openPdf(side, p);
  if (!isProjectArchive(p) && !(await dirtyGuard(side))) return;
  try {
    const file = await window.wcompare.readFile(p);
    if (file.handledAsProject) return;
    placeFile(side, file);
    setMode('diff');
  } catch (e) {
    alert('파일을 열 수 없습니다: ' + (e?.message || e)); // 최근 파일이 사라진 경우 등
  }
}
async function openByDialog(side) {
  try {
    const file = await window.wcompare.openFileDialog();
    if (!file) return;
    if (isPdf(file.path)) return openPdf(side, file.path);
    if (!(await dirtyGuard(side))) return;
    placeFile(side, file);
    setMode('diff');
  } catch (error) {
    alert('파일을 열 수 없습니다: ' + ipcMessage(error));
  }
}

// PDF pane 하나를 닫는다 — 탭은 건드리지 않는다. 프로젝트를 갈아 끼우는 흐름은 이것을 직접 부른다.
async function closePdfSide(side) {
  if (translating) return; // 번역 중 문서 상태 변경 금지 (switch와 동일)
  await stopPresentation(); // 문서 구성이 바뀌면 발표를 끝낸다(끝내며 옮긴 쪽이 아래에서 읽던 자리로 남는다)
  const release = reading.hold(); // 닫기 전의 자리를 남긴다
  try {
    await dualView?.closeSide(side);
    pdfPaths[side] = null;
    pdfHashes[side] = null;
    await syncSummaryToDoc(); // 닫힌 문서가 요약의 주인이었으면 남은 문서로 갈아 끼우고, 없으면 비운다
    autoLayoutForDocs(); // 하나만 남으면 대조의 빈 칸 대신 남은 문서를 전체 폭으로
    updatePdfBtns();
    refreshTranslationInfo();
    await adoptReadingProject(() => true, { restore: false });
  } finally { release(); }
}
// 마지막 탭을 닫았다(projectTabs의 closeLast) — 남은 문서를 모두 닫아 빈 화면으로 돌아간다.
async function closeAllPdf() {
  if (translating || reloadingFiles) return false;
  flushReading();
  await paperNotesPanel?.flush();
  await flushMarkerSaves();
  projectLoadId++; // 아직 열리는 중이던 프로젝트가 빈 화면에 뒤늦게 문서를 올리지 않게 한다
  projectOpenEpoch++; // 줄 서 있던 열기도 함께 버린다
  for (const side of ['left', 'right']) if (pdfPaths[side]) await closePdfSide(side);
  const empty = !pdfPaths.left && !pdfPaths.right;
  // 빈 화면에 남은 요약 패널 상태를 다음 첫 탭이 이어받게 한다(newProjectView가 옛 기본값으로 되돌리지 않도록).
  if (empty && viewDefaults) viewDefaults = { ...viewDefaults, summary: showSummary };
  return empty;
}
// 탭을 골랐다(projectTabs의 open) — 그 프로젝트를 이 화면에 연다. 성공하면 adoptReadingProject가 탭에 올린다.
// 떠나는 프로젝트의 메모·마커·읽던 자리는 loadProject가 문서를 바꾸기 전에 남긴다.
async function openProjectTab(path) {
  if (!path) return false;
  if (translating || reloadingFiles) throw new Error('현재 작업이 끝난 뒤에 열 수 있습니다.');
  tabsUsed = true;
  // 탭 전환은 projectTabs가 이미 하나씩 넘긴다. 여기서는 탐색기·메뉴로 먼저 고른 열기 뒤에 줄을 선다 —
  // 겹쳐 열어 서로를 밀어내지 않고, main의 "현재 프로젝트"도 화면과 같은 순서로 바뀐다(tabs.open은 차례가 온 뒤에 부른다).
  return queueProjectOpen(path, async () => {
    // 이미 이 화면이 그 프로젝트다(같은 프로젝트의 다른 열기가 먼저 끝난 경우 포함) — 다시 읽어 읽던 자리를 흔들지 않는다.
    if (projectShown(path)) {
      projectTabs.adopt(path);
      return true;
    }
    const payload = await window.wcompare.tabs.open(path).catch(error => {
      if (tabsRestoring) return null; // 되살릴 수 없는 탭은 조용히 건너뛴다
      throw error;
    });
    if (!payload) return false;
    // 열 문서가 하나도 없는 프로젝트(파일이 사라졌거나 드라이브가 빠졌다)는 지금 화면을 그대로 둔 채 실패로 돌려준다.
    if (payload.mode !== 'pdf' || !['left', 'right'].some(side => isPdf(payload.files?.[side]))) {
      if (!tabsRestoring) alert('프로젝트의 문서를 찾을 수 없습니다: ' + baseName(path));
      return false;
    }
    return loadProject(payload);
  });
}

// 열린 파일 닫기 — pdf는 뷰어 문서 해제, diff는 미저장 확인 후 빈 모델로.
async function closeFile(side) {
  if (mode === 'pdf') {
    if (translating) return; // 번역 중 문서 상태 변경 금지 (switch와 동일)
    // 탭의 마지막 문서를 닫으면 그 탭을 닫는다 — 옆 탭이 있으면 그리로 넘어가고, 없으면 화면을 비운다(closeAllPdf).
    // 한쪽이 남아 있으면 보이는 문서 하나만 닫는 예전 동작 그대로다.
    const other = side === 'left' ? 'right' : 'left';
    const tab = projectTabs.current();
    if (pdfPaths[side] && !pdfPaths[other] && tab && tab === reading.current() && !readingBatched()) {
      tabsUsed = true;
      await projectTabs.closeActive();
      return;
    }
    await closePdfSide(side);
  } else {
    if (!(await dirtyGuard(side))) return;
    editorApi.close(side);
    linters[side].cancel();
    refreshStatus();
    updateTocBtn(); // 닫힌 side가 markdown이면 드로어를 숨기고 버튼 상태를 갱신
  }
}

// 작업 폴더에서 보관 자료(stash)까지 삭제된 논문의 문서만 닫는다(작업 폴더 밖 원본으로 연 것 포함).
// 대기 중인 마커 저장은 버린다 — main이 이미 거부하지만, 지운 자료를 되살릴 시도 자체를 하지 않는다.
// 번역 중이어도 닫는다: 생성 중인 논문은 main이 삭제를 막으므로 여기 오는 것은 다른 논문뿐이다.
async function closeDeletedPapers(keys) {
  let closed = false;
  const tab = projectTabs.current();
  let tabClosed = false; // 지금 탭의 프로젝트가 지워졌다
  for (const [file, paper] of [...pdfProjects]) {
    if (!keys.includes(paper.paperKey)) continue;
    if (tab && paper.visibleProject === tab && Object.values(pdfPaths).includes(file)) tabClosed = true;
    clearTimeout(markerSaveTimers.get(file));
    markerSaveTimers.delete(file);
    pdfProjects.delete(file);
    for (const side of ['left', 'right']) {
      if (pdfPaths[side] !== file) continue;
      await stopPresentation();
      await dualView?.closeSide(side);
      pdfPaths[side] = null;
      pdfHashes[side] = null;
      closed = true;
    }
  }
  if (!closed) return;
  await syncSummaryToDoc();
  autoLayoutForDocs();
  updatePdfBtns();
  refreshTranslationInfo();
  await adoptReadingProject(() => true, { restore: false }); // 지운 프로젝트에는 더 쓰지 않는다
  // 지운 프로젝트가 지금 탭이었고 화면이 비었으면 그 탭을 걷는다 — 다른 탭이 있으면 projectTabs가 옆 탭을 연다.
  // 다른 프로젝트의 문서가 남아 있으면 위에서 그 프로젝트가 이미 탭이 되었다.
  if (tabClosed && !loadedPdfSides().length && !readingBatched()) {
    tabsUsed = true;
    await projectTabs.clearActive();
  }
}

// 현재 모드에서 실제로 열려 있는 파일만 디스크에서 다시 읽는다. 읽기에 실패하면 편집기에는
// 손대지 않고, 미저장 내용은 사용자가 저장/버림/취소 중 하나를 고른 뒤에만 교체한다.
async function reloadFiles() {
  if (reloadingFiles || (mode === 'pdf' && translating) || (mode === 'memo' && memoTranslating)) return;
  if (presenting()) return; // 발표 중인 문서를 밑에서 갈아 끼우지 않는다
  const currentMode = mode;
  const paths = currentMode === 'memo'
    ? [['source', memoView?.getDoc('source').path], ['translation', memoView?.getDoc('translation').path]].filter(([, p]) => p)
    : ['left', 'right'].map(side => [side, currentMode === 'pdf' ? pdfPaths[side] : editorApi.getState(side).path]).filter(([, p]) => p);
  if (!paths.length) return;
  reloadingFiles = true;
  syncOpenFiles();
  try {
    let reloadNote = '';
    const dirty = currentMode === 'memo' ? hasUnsavedMemo()
      : currentMode === 'diff' && paths.some(([side]) => editorApi.getState(side).dirty);
    if (dirty) {
      const choice = await window.wcompare.confirmReload();
      if (choice === 'cancel') return;
      if (choice !== 'save' && choice !== 'discard') return;
      if (choice === 'save') {
        if (currentMode === 'memo') await saveAllMemo();
        else for (const [side] of paths) if (editorApi.getState(side).dirty) await save(side);
      }
    }
    if (mode !== currentMode) return;

    if (currentMode === 'diff') {
      const files = await Promise.all(paths.map(async ([side, p]) => [side, await window.wcompare.readFile(p)]));
      if (mode !== 'diff' || paths.some(([side, p]) => editorApi.getState(side).path !== p)) return;
      if (files.some(([, file]) => file.isBinary)) throw new Error('바이너리로 바뀐 파일이 있습니다. 파일 열기로 확인해 주세요.');
      const viewStates = Object.fromEntries(paths.map(([side]) => [side, editorApi.innerOf(side).saveViewState()]));
      for (const [side, file] of files) placeFile(side, file);
      for (const [side] of paths) if (viewStates[side]) editorApi.innerOf(side).restoreViewState(viewStates[side]);
      updateTocBtn();
    } else if (currentMode === 'memo') {
      const sourcePath = memoView?.getDoc('source').path;
      if (!sourcePath) return;
      const transPath = memoView.getDoc('translation').path || await window.wcompare.memo.translationPath(sourcePath);
      const source = await window.wcompare.readFile(sourcePath);
      let translation;
      try { translation = await window.wcompare.readFile(transPath); }
      catch (e) {
        if (!/ENOENT|no such file/i.test(ipcMessage(e))) throw e;
        translation = { path: transPath, content: '', eol: '\n', bom: false };
      }
      if (mode !== 'memo' || memoView.getDoc('source').path !== sourcePath) return;
      const viewState = memoView.captureViewState();
      memoView.setDoc('source', { ...source, name: memoView.getDoc('source').name });
      memoView.setDoc('translation', { ...translation, name: '번역본' });
      memoView.restoreViewState(viewState);
      refreshMemoBtns();
    } else {
      const previousHashes = { ...pdfHashes };
      const files = await Promise.all(paths.map(async ([side, p]) => ({ side, ...(await window.wcompare.readBytes(p)) })));
      if (mode !== 'pdf' || paths.some(([side, p]) => pdfPaths[side] !== p)) return;
      const release = reading.hold(); // 다시 읽는 동안의 1쪽은 읽던 자리가 아니다
      try {
        await dualView.reloadSides(files);
        for (const file of files) {
          pdfHashes[file.side] = file.sha256;
          pdfProjects.set(file.path, paperInfo(file)); // PowerPoint 정보(원래 이름·발표자 노트)도 다시 받는다
        }
        await adoptReadingProject(() => true, { restore: false });
      } finally { release(); }
      syncExplanationDoc();
      syncPaperNotes();
      syncLearning();
      const changedSummary = files.find(file => file.path === summaryDoc && previousHashes[file.side] !== file.sha256);
      if (changedSummary) {
        // 경로가 같아도 내용이 바뀌었으면 이전 논문 요약을 새 PDF의 설명처럼 보여주지 않는다.
        try {
          await window.wcompare.summary.save(changedSummary.path, {});
          await restoreSummary(changedSummary.path);
          reloadNote = ' 변경된 PDF의 이전 요약은 초기화했습니다.';
        } catch (e) {
          resetSummaryPanel();
          summaryDoc = changedSummary.path;
          reloadNote = ` 요약 캐시 정리 실패: ${ipcMessage(e)}`;
        }
      }
      updatePdfBtns();
      refreshTranslationInfo();
    }
    setStatus(`파일 ${paths.length}개를 다시 불러왔습니다.${reloadNote}`);
  } catch (e) {
    setStatus(`파일 갱신 실패: ${ipcMessage(e)}`);
  } finally {
    reloadingFiles = false;
    syncOpenFiles();
  }
}

// ===== toolbar wiring (by id) =====
$('btn-open-left').onclick = () => openByDialog('left');
$('btn-open-right').onclick = () => openByDialog('right');
$('btn-reload-files').onclick = reloadFiles;
$('btn-mode-diff').onclick = () => setMode('diff');
$('btn-mode-pdf').onclick = () => { ensureDualView(); setMode('pdf'); };
$('btn-mode-memo').onclick = () => { ensureMemoView(); setMode('memo'); };
$('btn-save').onclick = () => save();
$('btn-prev-diff').onclick = () => editorApi.goToDiff('previous');
$('btn-next-diff').onclick = () => editorApi.goToDiff('next');
$('btn-ws').onclick = () => { ws = !ws; editorApi.updateOptions({ ignoreTrimWhitespace: ws }); };

// 줄바꿈(word wrap). 긴 줄을 가로로 스크롤하지 않고 화면 폭에서 접어 본다. 접힌 줄은
// 새 줄이 아니라 같은 논리 줄이므로 모델도 파일도 바뀌지 않는다 — 그리기만 달라진다.
// persist=false는 시작 시 설정을 되살릴 때 쓴다(방금 읽은 값을 도로 저장하지 않으려고).
let wordWrap = false;
function applyWordWrap(on, persist) {
  wordWrap = !!on;
  editorApi.updateOptions(wrapOptions(wordWrap));
  const btn = $('btn-wrap');
  btn.textContent = wrapLabel(wordWrap);
  btn.classList.toggle('on', wordWrap);
  if (persist) {
    window.wcompare.settings.set({ ui: { wordWrap } })
      .catch((e) => console.warn('줄바꿈 설정 저장 실패(무시):', e?.message || e));
  }
}
$('btn-wrap').onclick = () => applyWordWrap(!wordWrap, true);

// 좌우 창 균등. Monaco는 전체 폭을 분할선으로 가른 뒤 가운데 거터(35px)를 왼쪽 몫에서만
// 깎아, 그대로 두면 왼쪽이 늘 거터만큼 좁다. 폭이 다르면 접히는 자리도 달라져 같은
// 문장이 좌우에서 다른 지점에서 끊긴다 — 비교 도구에서는 그게 곧 오독이다.
// 켜면 분할선을 잠그고 우리가 계산한 비율을 넣는다. 끄면 예전처럼 끌어 옮길 수 있다.
let paneEqual = true;
let equalizeRaf = 0;

// 폭을 재고, 어긋났으면 비율을 고쳐 넣기를 최대 세 번. 여러 번인 이유는 updateOptions가
// 곧바로 배치를 끝내지 않아 첫 실측이 옛 값이기 때문이고, 세 번에서 멈추는 이유는
// 분할선이 정수 픽셀이라 홀수 폭에서는 1px이 끝내 남기 때문이다(그건 어긋남이 아니다).
// 항상 다음 프레임으로 미룬다 — ResizeObserver 안에서 곧바로 배치를 바꾸면 브라우저가
// "loop completed with undelivered notifications"로 그 회차를 통째로 흘린다.
function equalizePanes(passes = 3) {
  cancelAnimationFrame(equalizeRaf);
  if (!paneEqual || passes <= 0) return;
  equalizeRaf = requestAnimationFrame(() => {
    const ratio = equalizeRatio(editorApi.paneMetrics());
    if (ratio == null) return; // 이미 같거나, 잴 수 없다(PDF 모드라 숨겨져 있다)
    editorApi.updateOptions({ splitViewDefaultRatio: ratio });
    equalizePanes(passes - 1);
  });
}

function applyPaneEqual(on, persist) {
  paneEqual = !!on;
  editorApi.updateOptions(equalOptions(paneEqual));
  const btn = $('btn-equal');
  btn.textContent = equalLabel(paneEqual);
  btn.classList.toggle('on', paneEqual);
  equalizePanes(); // 켜는 순간 바로 맞춘다 — 이게 "수동으로 강제"에 해당한다
  if (persist) {
    window.wcompare.settings.set({ ui: { paneEqualWidth: paneEqual } })
      .catch((e) => console.warn('좌우균등 설정 저장 실패(무시):', e?.message || e));
  }
}
$('btn-equal').onclick = () => applyPaneEqual(!paneEqual, true);

// 창 크기가 바뀌면 거터가 차지하는 비중이 달라져 비율을 다시 계산해야 한다. window의
// resize가 아니라 편집기 상자를 직접 보는 이유는, 창은 그대로인 채 옆 패널이 열리고
// 닫히거나 PDF 모드에서 돌아올 때도 폭이 바뀌기 때문이다.
new ResizeObserver(() => equalizePanes()).observe($('editor'));
applyPaneEqual(true, false); // 설정을 읽기 전에도 어긋난 채로 뜨지 않게

$('btn-vim').onclick = () => toggleVim(editorApi);
$('btn-zoom-out').onclick = () => dualView?.zoom(-1);
$('btn-zoom-in').onclick = () => dualView?.zoom(1);
$('btn-sync').onclick = () => dualView?.setSync(!dualView.isSync());
// 동기화 설정(▾ · Sync 오른쪽 클릭). 시작 모드와 무관하게 여기서 한 번만 만든다 — 패널들은 나중에 생기므로 getter로 넘긴다.
syncMenu = createSyncMenu({
  getDualView: () => dualView,
  getWorkspace: () => workspacePanel,
  getNotes: () => paperNotesPanel,
});
syncMenu.setActive(mode === 'pdf');
$('btn-fit').onclick = () => dualView?.setFit(!dualView.isFit());
$('btn-switch').onclick = () => switchSides();
$('btn-translate').onclick = (e) => translatePdf(e.altKey); // ⌥+클릭 = 기존 번역본 무시하고 다시 번역
$('btn-del-translation').onclick = () => deleteTranslation();
$('btn-back').onclick = () => dualView?.goBack();
$('btn-forward').onclick = () => dualView?.goForward();
$('btn-toc').onclick = () => { if (mode !== 'pdf') toggleMdToc(); };
$('btn-dict').onclick = () => toggleDict();
for (const l of LAYOUTS) $(`btn-layout-${l}`).onclick = () => toggleLayout(l);
$('btn-compare-orientation').onclick = () => setCompareOrientation(compareOrientation === 'vertical' ? 'horizontal' : 'vertical');
$('btn-scroll-continuous').onclick = () => setPdfPageMode(false);
$('btn-scroll-page').onclick = () => setPdfPageMode(true);
$('btn-page-prev').onclick = () => dualView?.stepPage(-1);
$('btn-page-next').onclick = () => dualView?.stepPage(1);
$('chk-summary').onchange = () => toggleSummary();
$('btn-paper-notes').onclick = () => setNotesVisible(!showNotes);
$('btn-present').onclick = () => startPresentation();

// ===== 커스텀 토글 단축키 =====
// shortcuts는 액션(dict/fit/sync/night/switch)→표현문자열 맵. 시작 시 설정에서 로드하고,
// 설정창에서 바꾸면 즉시 갱신한다(현재 창 한정 — 다른 창은 다음 openSettings/재시작 시 반영).
let shortcuts = { dict: 'Cmd+D', fit: 'Alt+F', sync: 'Alt+S', night: 'Alt+N', switch: 'Alt+ArrowRight' };
let settingsCapture = null; // 설정창에서 키 입력 대기 중인 액션 id(없으면 null)
// 시작 시 한 번 — 저장된 단축키와 테마를 현재 창에 반영한다(비동기라 실패하면 기본값 유지).
async function loadUserSettings() {
  try {
    const s = await window.wcompare.settings.get();
    if (s && s.shortcuts) shortcuts = { ...shortcuts, ...s.shortcuts };
    if (s?.ui?.theme) applyTheme(s.ui.theme);
    applyTranslateSettings(s.translate);
    if (localPdfEnabled) refreshLocalModel();
    applyWordWrap(normalizeWrap(s?.ui?.wordWrap), false);
    applyPaneEqual(normalizeEqual(s?.ui?.paneEqualWidth), false);
  } catch { /* 로드 실패 시 기본값 유지 */ }
}
// 액션 실행. PDF 전용(fit/sync/switch)은 dualView 존재·pdf 모드 가드를 지킨다(없으면 무시).
function runShortcutAction(id) {
  switch (id) {
    case 'dict': toggleDict(); break;
    case 'night': toggleNight(); break;
    case 'fit': if (dualView && mode === 'pdf') dualView.setFit(!dualView.isFit()); break;
    case 'sync': if (dualView && mode === 'pdf') dualView.setSync(!dualView.isSync()); break;
    case 'switch': if (dualView && mode === 'pdf') switchSides(); break;
  }
}
function isTextEditingTarget(target) {
  return target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable;
}

// 한눈에에서 근거를 보는 중이면 Esc로 읽던 자리에 돌아간다. 열린 메뉴·창과 입력 칸의 Esc가 먼저다.
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.isComposing || mode !== 'pdf' || !learningPanel?.isReturning()) return;
  if (settingsCapture || presenting() || document.querySelector('dialog[open]') || !$('sync-menu').hidden) return;
  if (isTextEditingTarget(e.target) || e.target?.closest?.('#pdf-workspace, .pdf-side-panel')) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  learningPanel.goBack();
}, true);

// 커스텀 단축키를 기존 keydown(find/zoom/back-forward)보다 "먼저" 매칭한다 → capture 단계에 등록.
window.addEventListener('keydown', (e) => {
  if (settingsCapture) return; // 설정창에서 키 캡처 중이면 여기서 발동 금지(캡처 핸들러가 처리)
  if (presenting()) return; // 발표 중의 키는 발표 화면의 것이다 — 토글 단축키가 밑의 화면을 바꾸지 않게 한다
  // F5 = 처음부터 발표, ⇧F5 = 지금 보는 쪽부터(PowerPoint와 같은 키). 입력 칸 안에서도 받는다.
  if (e.key === 'F5' && !(e.metaKey || e.ctrlKey || e.altKey)) {
    if (mode !== 'pdf' || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!e.repeat) startPresentation({ fromStart: !e.shiftKey });
    return;
  }
  if (isTextEditingTarget(e.target)) return;
  if (e.target?.closest?.('#pdf-workspace')) return; // 워크스페이스(컨트롤·트리) 안에서는 자체 단축키(Cmd+D 복제 등)가 우선
  const str = normalizeEvent(e);
  if (!str) return;
  for (const id of Object.keys(shortcuts)) {
    if (shortcuts[id] && shortcuts[id] === str) {
      e.preventDefault();
      e.stopImmediatePropagation(); // 뒤따르는 기존 keydown 리스너가 같은 키를 또 처리하지 않게
      runShortcutAction(id);
      return;
    }
  }
}, true);

// ===== 설정 다이얼로그 wiring (요소는 항상 존재하므로 한 번만 건다) =====
$('set-storage-change').onclick = async () => {
  try {
    await paperNotesPanel?.flush();
    const s = await window.wcompare.settings.pickStorageDir();
    if (s) $('set-storage-path').value = s.storageDir;
  } catch (error) { alert(ipcMessage(error)); }
};
$('settings-close').onclick = () => { endShortcutCapture(); $('settings-dialog').close(); };
$('set-pdf-default').onclick = () => setPdfDefault();
// ===== memo 모드 =====
// 경로는 하나도 만들지 않는다. main이 memos/ 아래로만 만들어 allowPath에 등록한 것을 받아,
// 그 값을 그대로 file:read/file:write에 되돌려 준다 — 이 앱의 allowlist 원칙 그대로다.
function ensureMemoView() {
  if (memoView) return memoView;
  memoView = createMemoView($('memoview'), {
    onDirty: () => refreshMemoBtns(),
    onFocus: () => refreshMemoBtns(),
  });
  return memoView;
}

function refreshMemoBtns() {
  syncOpenFiles();
  if (!memoView || mode !== 'memo') return;
  const src = memoView.getDoc('source');
  const dirty = memoView.isDirty();
  const busy = memoTranslating;

  // 번역 버튼은 PDF와 같이 '실행/취소' 토글이다 — 진행 중에 누르면 취소된다.
  const t = $('btn-memo-translate');
  const hasText = !!memoView.getValue('source').trim();
  t.disabled = !busy && !hasText;
  t.textContent = busy ? '번역 취소' : '한국어 번역 ▶';
  t.title = busy ? '진행 중인 번역을 취소합니다'
    : hasText ? '메모 전체를 한국어로 번역해 번역창에 넣습니다'
      : '번역할 내용을 입력하세요';

  // 번역 중에 잠그는 것들 — 왜 잠겼는지를 툴팁으로 말해 준다(PDF의 관용구).
  $('btn-memo-save').disabled = busy || !dirty;
  $('btn-memo-new').disabled = busy;
  $('memo-list').disabled = busy;
  $('btn-memo-swap').disabled = busy || !memoView.isShowTrans();
  $('btn-memo-swap').title = busy ? '번역 중에는 교체할 수 없습니다'
    : memoView.isShowTrans() ? '원문과 번역본의 좌우를 바꿉니다' : '번역창을 열어야 바꿀 수 있습니다';
  $('btn-memo-toggle-trans').disabled = busy; // 결과가 들어갈 자리를 도중에 닫지 못하게

  $('btn-memo-toggle-trans').classList.toggle('on', memoView.isShowTrans());
  $('btn-memo-toggle-preview').classList.toggle('on', memoView.isShowPreview());
  const main = memoView.mainSide() === 'translation' ? '번역본' : '원문';
  $('memo-status').textContent = src.path
    ? `${src.name}${dirty ? ' •' : ''}   메인: ${main}`
    : dirty ? '저장하지 않은 메모 •' : '바로 입력하거나 메모를 열어 시작하세요';
}

// 진행 표시. PDF는 페이지 수로 분모를 알지만 메모 번역은 LLM 호출 1회라 진행 단위가 없다 →
// ratio를 넘기지 않아 막대가 숨고(불확정), 대신 경과 시간을 매초 갱신해 "멈춘 것이 아님"을 보인다.
function showMemoTranslateProgress() {
  if (!memoView || !memoTranslating) return;
  const sec = memoTranslateStart ? (Date.now() - memoTranslateStart) / 1000 : 0;
  memoView.setBusy({
    title: '한국어 번역 중…',
    sub: '문서 전체',
    hint: `경과 ${fmtDuration(sec)} · 남은 시간은 문서 길이에 따라 다릅니다`,
  });
}

async function refreshMemoList() {
  const sel = $('memo-list');
  try {
    const items = await window.wcompare.memo.list();
    sel.replaceChildren(new Option('메모 열기…', ''));
    for (const m of items) sel.appendChild(new Option(m.name, m.path));
  } catch (e) {
    console.warn('메모 목록 실패(무시):', e?.message || e);
  }
}

// 원문과 그 번역본을 함께 연다. 번역본이 아직 없으면 번역창은 비워 둔다.
async function openMemo(p) {
  ensureMemoView();
  const f = await window.wcompare.readFile(p);
  memoView.setDoc('source', { path: f.path, name: f.path.split('/').pop().replace(/\.md$/i, ''), content: f.content, eol: f.eol, bom: f.bom });
  const koPath = await window.wcompare.memo.translationPath(f.path);
  try {
    const ko = await window.wcompare.readFile(koPath);
    memoView.setDoc('translation', { path: ko.path, name: '번역본', content: ko.content, eol: ko.eol, bom: ko.bom });
  } catch {
    // 아직 번역본 파일이 없다 — 정상이다. 경로만 들고 있다가 저장할 때 만든다.
    memoView.setDoc('translation', { path: koPath, name: '번역본', content: '' });
  }
  refreshMemoBtns();
  memoView.focus('source');
}

let memoPathTask = null;
async function ensureMemoPaths() {
  if (memoView.getDoc('source').path) return;
  if (!memoPathTask) memoPathTask = (async () => {
    const file = await window.wcompare.memo.create('무제');
    const koPath = await window.wcompare.memo.translationPath(file.path);
    memoView.setPath('source', file.path, file.name);
    memoView.setPath('translation', koPath, '번역본');
    await refreshMemoList();
  })().finally(() => { memoPathTask = null; });
  await memoPathTask;
}
async function saveMemo(side) {
  await ensureMemoPaths();
  const doc = memoView.getDoc(side);
  const content = memoView.getValue(side);
  await window.wcompare.writeFile({ path: doc.path, content, eol: doc.eol, bom: doc.bom });
  memoView.setSaved(side, content);
  refreshMemoBtns();
}

// 미저장분을 전부 저장한다(⌘S와 종료 팝업이 함께 쓴다).
async function saveAllMemo() {
  for (const side of ['source', 'translation']) {
    if (memoView?.getDoc(side).dirty) await saveMemo(side);
  }
}

let memoGuardPending = false;
let memoTranslateTask = null;
let memoStopping = false;
let memoCancelRequested = false;
function hasUnsavedMemo() {
  return ['source', 'translation'].some(side => {
    const doc = memoView?.getDoc(side);
    return doc?.dirty && (doc.path || !!memoView.getValue(side).trim());
  });
}
async function guardMemoChanges() {
  if (!hasUnsavedMemo() && !memoTranslating) return true;
  if (memoGuardPending) return false;
  memoGuardPending = true;
  try {
    const choice = await window.wcompare.memo.confirmSave();
    if (choice === 'cancel') return false;
    if (memoTranslating) {
      memoStopping = true;
      await window.wcompare.memo.cancelTranslate();
      await memoTranslateTask;
      memoStopping = false;
    }
    if (choice === 'save') {
      await saveAllMemo();
      if (hasUnsavedMemo()) return false;
    }
    return true;
  } catch (e) {
    alert('메모를 저장하지 못했습니다. 창을 닫지 않았습니다: ' + ipcMessage(e));
    return false;
  } finally { memoStopping = false; memoGuardPending = false; }
}
window.wcompare.onCloseRequested(async () => {
  await stopPresentation(); // 청중 창을 먼저 닫고, 끝내며 옮긴 쪽을 읽던 자리로 남긴다
  flushReading();
  if (tabsUsed) projectTabs.flush();
  try { await paperNotesPanel?.flush(); }
  catch (error) {
    alert('논문 메모를 저장하지 못했습니다. 창을 닫지 않았습니다: ' + ipcMessage(error));
    await window.wcompare.finishClose(false);
    return;
  }
  const confirmed = await guardMemoChanges();
  await window.wcompare.finishClose(confirmed);
});

$('btn-memo-new').onclick = async () => {
  ensureMemoView();
  setMode('memo');
  if (!(await guardMemoChanges())) return;
  const m = await window.wcompare.memo.create('무제');
  await openMemo(m.path);
  await refreshMemoList();
};

$('memo-list').onchange = async (e) => {
  const p = e.target.value;
  e.target.value = '';
  if (!p) return;
  if (!(await guardMemoChanges())) return;
  setMode('memo');
  await openMemo(p).catch((err) => setStatus(`메모 열기 실패: ${ipcMessage(err)}`));
};

$('btn-memo-save').onclick = () => saveAllMemo().catch((e) => setStatus(ipcMessage(e)));
$('btn-memo-toggle-trans').onclick = () => { memoView.setShowTrans(!memoView.isShowTrans()); refreshMemoBtns(); };
$('btn-memo-toggle-preview').onclick = () => { memoView.setShowPreview(!memoView.isShowPreview()); refreshMemoBtns(); };
$('btn-memo-swap').onclick = () => { memoView.swap(); refreshMemoBtns(); };

// PDF의 translatePdf와 같은 짜임: 진행 중이면 취소, 아니면 시작. 오버레이는 결과가 들어올
// 번역창 위에 띄우고, 매초 경과 시간을 갱신한다. 실패는 alert — PDF 번역과 같은 자리, 같은 방식.
async function translateMemo() {
  if (memoTranslating) { await window.wcompare.memo.cancelTranslate(); return; }
  const src = memoView?.getDoc('source');
  if (!src || !memoView.getValue('source').trim()) return;
  // 결정 8: 번역본이 마지막 번역 이후 사람 손을 탔을 때만 되묻는다. 안 건드렸으면 조용히 진행.
  if (memoView.translationEdited()
      && !confirm('번역본을 손본 내용이 사라집니다. 다시 번역할까요?')) return;

  memoTranslating = true;
  memoTranslateStart = Date.now();
  memoView.setShowTrans(true); // 결과가 들어갈 자리를 미리 열어 준다(오버레이도 그 위에 뜬다)
  refreshMemoBtns();
  showMemoTranslateProgress();
  clearInterval(memoTranslateTimer);
  memoTranslateTimer = setInterval(() => { if (memoTranslating) showMemoTranslateProgress(); }, 1000);
  try {
    const { content, truncated } = await window.wcompare.memo.translate({
      path: src.path, content: memoView.getValue('source'),
    });
    memoView.markTranslated(content);
    setStatus(truncated
      ? '번역 완료 — 원문이 길어 일부만 번역했습니다. 저장하지 않으면 사라집니다'
      : '번역 완료 — 저장하지 않으면 사라집니다');
  } catch (e) {
    if (memoStopping || memoCancelRequested) setStatus('메모 번역을 취소했습니다');
    else alert('번역 실패: ' + ipcMessage(e));
  } finally {
    clearInterval(memoTranslateTimer);
    memoView.setBusy(null);
    memoTranslating = false;
    memoTranslateStart = 0;
    refreshMemoBtns();
  }
}

$('btn-memo-translate').onclick = () => {
  if (memoTranslating) {
    memoCancelRequested = true;
    return window.wcompare.memo.cancelTranslate().catch(e => setStatus(ipcMessage(e)));
  }
  memoCancelRequested = false;
  memoTranslateTask = translateMemo();
  return memoTranslateTask;
};

refreshMemoList();

// 툴바 톱니 버튼 — 메뉴(File → Settings…)와 같은 openSettings 경로를 탄다(값 채우기 포함).
$('btn-settings').onclick = () => openSettings();

// ===== 설정창: 탭 (일반 / 번역 / 요약 프롬프트) =====
// 전환은 클래스 토글이 전부다. 값을 채우고 저장하는 코드는 어느 탭이 보이는지 신경 쓰지 않는다 —
// openSettings는 숨은 탭의 입력까지 한 번에 채우고, change 핸들러도 미리 다 걸려 있다.
// 처음 열리는 탭은 여기가 아니라 index.html의 .on 클래스가 정한다: e2e에는 openSettings를
// 거치지 않고 showModal()로 곧장 띄우는 경로가 있어, JS에서 초기 탭을 정하면 그 경로가 빈다.
// (한 번 연 뒤에는 마지막에 보던 탭이 그대로 유지된다 — 명시적으로 초기 탭으로 되돌리지 않는다.)
function pickTab(tabs, panels, name) {
  // 탭을 옮기기 전에 단축키 캡처를 끝낸다. 캡처 중에는 document capture 단계 리스너가 모든 키를
  // 삼키는데, "키 입력 대기…" 표시는 일반 탭 안에 있어 다른 탭으로 가면 그 단서마저 숨는다 —
  // 프롬프트 칸에서 ⌘V를 눌렀는데 붙여넣기는 안 되고 사전 단축키가 Cmd+V로 바뀌는 사고(실측).
  endShortcutCapture();
  for (const b of tabs) b.classList.toggle('on', b.dataset.tab === name);
  for (const p of panels) p.classList.toggle('on', p.dataset.tab === name);
}
const settingsTabs = [...document.querySelectorAll('#settings-tabs .set-tab')];
const settingsPanels = [...document.querySelectorAll('#settings-dialog .set-panel')];
for (const b of settingsTabs) b.onclick = () => pickTab(settingsTabs, settingsPanels, b.dataset.tab);
const promptTabs = [...document.querySelectorAll('#set-prompt-tabs .set-subtab')];
const promptPanels = [...document.querySelectorAll('#settings-dialog .set-prompt-panel')];
for (const b of promptTabs) b.onclick = () => pickTab(promptTabs, promptPanels, b.dataset.tab);

// ===== 설정창: 요약 프롬프트 =====
// 저장 형태는 "빈 문자열 = 내장 기본값"이다(translate.agyModel이 ''이면 엔진 기본값인 것과 같은 관례).
// 그런데 화면에는 기본값 원문을 채워 보여 준다 — 여러 줄짜리 긴 글이라 placeholder로는 보여줄 수
// 없고, 빈 칸만 놓으면 무엇을 고치고 있는지 알 수 없기 때문이다.
// 대신 저장할 때 기본값과 같으면 다시 ''로 되돌린다. 그러지 않으면 손대지도 않은 사용자에게
// 지금의 기본 프롬프트가 통째로 복사돼 굳어, 나중에 기본 프롬프트를 개선해도 그 사용자만
// 옛 문구를 계속 쓰게 된다.
// 값의 상한·제어문자 제거는 렌더러가 아니라 paperSummary가 다시 한 번 건다(신뢰 경계는 main에 있다).
let promptDefaults = null; // 정적 값이라 한 번만 읽어 캐시한다. 실패하면 null로 남아 다음 열기에 다시 시도한다.
async function loadPromptDefaults() {
  if (promptDefaults) return promptDefaults;
  try {
    promptDefaults = await window.wcompare.summary.promptDefaults();
  } catch (e) {
    console.warn('기본 요약 프롬프트 로드 실패(무시):', e?.message || e);
  }
  return promptDefaults;
}
const promptFields = [...document.querySelectorAll('#settings-dialog .set-prompt')];
const promptDefaultOf = (key) => (promptDefaults && promptDefaults[key]) || '';
function fillPromptFields(saved) {
  for (const ta of promptFields) ta.value = saved?.[ta.dataset.key] || promptDefaultOf(ta.dataset.key);
}
// 하위 키 하나만 담은 patch로 보낸다 — settingsStore가 object 키를 하위 병합하므로 나머지 여섯 칸은 그대로 남는다.
function savePrompt(key, value, group = 'summaryPrompts') {
  const status = group === 'explanationPrompts' ? $('reading-prompt-status') : null;
  if (status) status.textContent = '저장 중…';
  return window.wcompare.settings.set({ [group]: { [key]: value } })
    .then(() => { if (status) status.textContent = '저장됨'; })
    .catch(error => {
      if (status) status.textContent = `저장 실패 · ${ipcMessage(error)}`;
      else console.warn('프롬프트 저장 실패:', error?.message || error);
    });
}
function bindPromptInput(ta, defaultOf, group) {
  // 저장 시점은 change(포커스를 잃을 때)다. input으로 걸면 글자 하나마다 디스크에 쓴다.
  const save = () => {
    const def = defaultOf(ta.dataset.key);
    // 공백만 남긴 칸도 ''로 정규화한다. main(sanitizePromptPart)은 공백을 "기본값 폴백"으로
    // 판정하므로, 공백 원본을 그대로 저장하면 프롬프트는 기본값인데 다시 연 칸은 비어 보이는
    // 불일치가 생긴다 — 사용자는 "지웠는데 왜 기본값이 붙지"와 "지워진 게 맞나"를 구분할 수 없다.
    const v = ta.value;
    savePrompt(ta.dataset.key, !v.trim() || v.trim() === def.trim() ? '' : v, group);
  };
  ta.onchange = save;
  // change만으로는 blur 없이 끝나는 경로에서 편집분이 통째로 사라진다 — 커서를 칸에 둔 채
  // ⌘Q/창 닫기를 하면 change가 영영 발화하지 않는 것을 실측으로 확인했다. input에 디바운스를
  // 얹어 마지막 타자 후 잠시 뒤 저장한다: 타자마다 디스크에 쓰지 않으면서 종료 직전 편집도 남는다.
  // save는 실행 시점의 화면 값을 읽으므로, '기본값' 버튼 클릭과 타이머가 엉켜도 마지막 저장은
  // 항상 현재 보이는 값 기준이라 서로 덮어써도 결과가 같다(멱등).
  let debounce = null;
  ta.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(save, 600);
  });
}
for (const ta of promptFields) bindPromptInput(ta, promptDefaultOf, 'summaryPrompts');
for (const btn of document.querySelectorAll('#settings-dialog .set-prompt-reset')) {
  btn.onclick = () => {
    const ta = promptFields.find((t) => t.dataset.key === btn.dataset.key);
    if (!ta) return;
    ta.value = promptDefaultOf(btn.dataset.key);
    savePrompt(btn.dataset.key, ''); // 화면은 기본값 원문, 저장은 '' — 위에 적은 관례 그대로
  };
}
let readingPromptDefaults = null;
const readingPromptFields = [...document.querySelectorAll('#settings-dialog .reading-prompt')];
const readingDefaultOf = key => readingPromptDefaults?.[key] || '';
async function loadReadingPromptDefaults() {
  if (!readingPromptDefaults) {
    try { readingPromptDefaults = await window.wcompare.explanation.promptDefaults(); }
    catch (error) { $('reading-prompt-status').textContent = `기본값을 불러오지 못했습니다 · ${ipcMessage(error)}`; }
  }
}
for (const field of readingPromptFields) bindPromptInput(field, readingDefaultOf, 'explanationPrompts');
for (const button of document.querySelectorAll('.reading-prompt-reset')) {
  button.onclick = () => {
    const field = readingPromptFields.find(item => item.dataset.key === button.dataset.key);
    field.value = readingDefaultOf(button.dataset.key);
    savePrompt(button.dataset.key, '', 'explanationPrompts');
  };
}
// 테마 선택은 고르는 즉시 반영·저장한다(체크박스들과 같은 즉시 적용 관용구).
$('set-theme')?.addEventListener('change', (e) => setTheme(e.target.value));

// ===== 설정창: 토글 단축키 UI =====
// ACTIONS 순서대로 행을 만든다: 라벨 + readonly 표시 input + "변경" 버튼 + 경고 span.
function buildShortcutRows() {
  const host = $('shortcut-rows');
  if (!host || host.childElementCount) return; // 한 번만 만든다
  for (const { id, label } of ACTIONS) {
    const row = document.createElement('div');
    row.className = 'sc-row';
    row.dataset.action = id;
    const lab = document.createElement('span'); lab.className = 'sc-label'; lab.textContent = label;
    const key = document.createElement('input'); key.className = 'sc-key'; key.readOnly = true; key.dataset.role = 'key';
    const btn = document.createElement('button'); btn.textContent = '변경'; btn.dataset.role = 'change';
    const warn = document.createElement('span'); warn.className = 'sc-warn'; warn.dataset.role = 'warn';
    row.append(lab, key, btn, warn);
    host.appendChild(row);
    const start = () => startShortcutCapture(id); // 변경 클릭 또는 input 포커스 시 캡처 시작
    btn.addEventListener('click', start);
    key.addEventListener('focus', start);
  }
}
const shortcutRow = (id) => $('shortcut-rows').querySelector(`.sc-row[data-action="${id}"]`);
function renderShortcutRow(id) {
  const row = shortcutRow(id); if (!row) return;
  const str = shortcuts[id] || '';
  row.querySelector('[data-role=key]').value = str ? fmtShortcut(str) : '(없음)';
  const res = isReserved(str);
  row.querySelector('[data-role=warn]').textContent = res ? `⚠ 이미 '${res}'에 사용 중` : '';
}
function renderAllShortcutRows() { for (const { id } of ACTIONS) renderShortcutRow(id); }
function startShortcutCapture(id) {
  if (settingsCapture) endShortcutCapture(); // 다른 행이 대기 중이면 먼저 취소
  settingsCapture = id;
  const key = shortcutRow(id)?.querySelector('[data-role=key]');
  if (key) { key.classList.add('capturing'); key.value = '키 입력 대기…'; }
}
function endShortcutCapture() {
  const id = settingsCapture;
  settingsCapture = null;
  if (!id) return;
  shortcutRow(id)?.querySelector('[data-role=key]')?.classList.remove('capturing');
  renderShortcutRow(id); // 대기 표시를 원래 값으로 되돌린다
}
function saveShortcuts() { window.wcompare.settings.set({ shortcuts }).catch(() => {}); }
// 캡처 keydown — document capture 단계로 등록. window(capture)의 발동 핸들러는 settingsCapture 중엔 skip하므로
// 이 핸들러가 키를 잡는다. modifier 최소 1개 필요, Escape는 취소.
document.addEventListener('keydown', (e) => {
  if (!settingsCapture) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  if (e.key === 'Escape') { endShortcutCapture(); return; }
  const str = normalizeEvent(e);
  if (!str || !hasModifier(str)) return; // modifier 없는 단일 키/단독 modifier는 무시하고 계속 대기
  const id = settingsCapture;
  shortcuts[id] = str;
  settingsCapture = null;
  shortcutRow(id)?.querySelector('[data-role=key]')?.classList.remove('capturing');
  renderShortcutRow(id);
  saveShortcuts(); // 즉시 저장 + 현재 창 반영(shortcuts 변수는 이미 갱신됨)
}, true);
buildShortcutRows();

// ===== 설정창: 번역 엔진·모델 =====
// translateModelLists는 datalist를 채우는 현재 목록(agyModels/claudeModels)의 로컬 사본 —
// "목록 새로고침"·모델 저장이 성공할 때마다 서버(settings)가 돌려준 값으로 갱신한다.
let codexCatalog = [];
let codexCatalogReady = false;
let codexCatalogRequest = 0;
let savedCodexModel = '';
let translateModelLists = { agyModels: [], claudeModels: [] };
function fillDatalist(id, models) {
  const dl = $(id);
  if (!dl) return;
  dl.innerHTML = '';
  for (const m of models || []) {
    const opt = document.createElement('option');
    opt.value = m;
    dl.appendChild(opt);
  }
}
function applyTranslateSettings(t) {
  if (!t) return;
  paperNotesPanel?.refreshChat(); // 열려 있는 채팅 탭의 엔진·모델 배지를 새 설정으로 맞춘다
  localPdfEnabled = ['local', 'a100', 'onpod'].includes(t.engine);
  translateModelLists = { agyModels: t.agyModels || [], claudeModels: t.claudeModels || [] };
  $('set-translate-engine').value = t.engine || 'codex';
  savedCodexModel = t.codexModel || '';
  renderCodexModels(savedCodexModel);
  fillCodexEfforts(t.codexEffort || '', true);
  for (const el of document.querySelectorAll('[data-engine-options]')) el.hidden = !el.dataset.engineOptions.split(' ').includes(t.engine || 'codex');
  const badge = $('ai-settings-shortcut');
  if (badge) badge.textContent = localPdfEnabled ? $('set-translate-engine').selectedOptions[0].textContent
    : `${t.engine || 'codex'} · ${t[(t.engine || 'codex') + 'Model'] || '기본 모델'}`;
  $('set-agy-model').value = t.agyModel || '';
  $('set-claude-model').value = t.claudeModel || '';
  fillDatalist('agy-model-list', translateModelLists.agyModels);
  fillDatalist('claude-model-list', translateModelLists.claudeModels);
  updatePdfBtns();
}
function renderCodexModels(selected) {
  const select = $('set-codex-model');
  const options = codexCatalog.map(m => new Option(m.name === m.id ? m.id : `${m.name} · ${m.id}`, m.id));
  if (selected && !codexCatalog.some(m => m.id === selected)) {
    const old = new Option(`저장된 모델: ${selected} (현재 목록에 없음)`, selected);
    old.disabled = true;
    options.unshift(old);
  }
  if (!options.length) options.push(new Option('Codex 모델을 불러오는 중…', ''));
  select.replaceChildren(...options);
  select.value = selected && options.some(option => option.value === selected) ? selected : options[0].value;
  select.disabled = !codexCatalogReady || !codexCatalog.length;
}
async function refreshCodexModels() {
  const request = ++codexCatalogRequest;
  const status = $('set-codex-model-status');
  const button = $('set-codex-refresh');
  codexCatalog = [];
  codexCatalogReady = false;
  renderCodexModels(savedCodexModel);
  fillCodexEfforts($('set-codex-effort').value, true);
  button.disabled = true;
  status.textContent = 'Codex CLI에서 모델 목록을 확인하는 중…';
  try {
    const result = await window.wcompare.codex.models();
    if (request !== codexCatalogRequest) return;
    if (!result?.ok) throw new Error(result?.error || '알 수 없는 오류');
    codexCatalog = result.models || [];
    codexCatalogReady = true;
    renderCodexModels(savedCodexModel);
    fillCodexEfforts($('set-codex-effort').value, true);
    status.textContent = codexCatalog.length
      ? `Codex가 알려준 모델 ${codexCatalog.length}개 · 설정을 열 때마다 다시 확인합니다.`
      : 'Codex가 선택 가능한 모델을 알려주지 않았습니다.';
  } catch (error) {
    if (request !== codexCatalogRequest) return;
    status.textContent = `Codex 모델 조회 실패: ${ipcMessage(error)}`;
  } finally {
    if (request === codexCatalogRequest) button.disabled = false;
  }
}
// 입력한 모델이 목록에 없으면 그 목록에 추가해 사용자 정의 모델을 유지한다(통째 교체 배열).
function withCustomModel(list, value) {
  if (!value || (list || []).includes(value)) return list || [];
  return [...(list || []), value];
}
function saveTranslateEngine() {
  window.wcompare.settings.set({ translate: { engine: $('set-translate-engine').value } })
    .then((s) => {
      applyTranslateSettings(s?.translate);
      $('ai-save-status').textContent = '저장됨 · 다음 작업부터 적용됩니다';
      refreshLocalModel();
    }).catch((e) => { $('ai-save-status').textContent = '저장 실패: ' + ipcMessage(e); });
}
let localModelTimer;
async function refreshLocalModel(prepare = false) {
  clearTimeout(localModelTimer);
  const status = $('set-local-model-status');
  const button = $('set-local-start');
  try {
    const results = await window.wcompare.localModel[prepare ? 'prepare' : 'status']();
    if (results.local.model) $('set-local-model-option').textContent = `PDF 번역 · ${results.local.model}`;
    if (results.a100.model) $('set-a100-model-option').textContent = `A100 · llama.cpp · ${results.a100.model}`;
    if (results.onpod.model) $('set-onpod-model-option').textContent = `OnPod · llama.cpp · ${results.onpod.model}`;
    const engine = $('set-translate-engine');
    const result = results[engine.value];
    if (!result) return;
    $('ai-settings-shortcut').textContent = engine.selectedOptions[0].textContent;
    if (!$('settings-dialog').open) return;
    status.textContent = {
      ready: '번역 준비 완료',
      idle: '한국어 번역을 누르면 모델 연결을 확인합니다.',
      loading: 'PDF 번역 모델을 준비하는 중…',
      error: result.detail,
    }[result.state];
    button.hidden = result.state === 'ready' || result.state === 'loading';
    button.textContent = result.state === 'error' ? '다시 연결' : '모델 준비';
    if (result.state === 'loading') localModelTimer = setTimeout(refreshLocalModel, 750);
  } catch (error) {
    status.textContent = ipcMessage(error);
    button.hidden = false;
  }
}
$('set-local-start').onclick = () => refreshLocalModel(true);
function saveAgyModel() {
  const v = $('set-agy-model').value.trim();
  const agyModels = withCustomModel(translateModelLists.agyModels, v);
  window.wcompare.settings.set({ translate: { agyModel: v, agyModels } })
    .then((s) => { applyTranslateSettings(s?.translate); $('ai-save-status').textContent = '저장됨 · 다음 작업부터 적용됩니다'; }).catch((e) => { $('ai-save-status').textContent = '저장 실패: ' + ipcMessage(e); });
}
function saveClaudeModel() {
  const v = $('set-claude-model').value.trim();
  const claudeModels = withCustomModel(translateModelLists.claudeModels, v);
  window.wcompare.settings.set({ translate: { claudeModel: v, claudeModels } })
    .then((s) => { applyTranslateSettings(s?.translate); $('ai-save-status').textContent = '저장됨 · 다음 작업부터 적용됩니다'; }).catch((e) => { $('ai-save-status').textContent = '저장 실패: ' + ipcMessage(e); });
}
function fillCodexEfforts(selected, preserveUnsupported = false) {
  const names = { '': 'Codex 기본값', none: '없음 · none', minimal: '최소 · minimal', low: '빠르게 · low', medium: '보통 · medium', high: '깊게 · high', xhigh: '더 깊게 · xhigh', max: '최대 · max', ultra: '최상 · ultra' };
  const model = codexCatalog.find(m => m.id === $('set-codex-model').value);
  const efforts = model ? (model.efforts || []) : (selected ? [selected] : []);
  const values = ['', ...efforts];
  const select = $('set-codex-effort');
  const options = values.map(v => new Option(names[v] || v, v));
  const unsupported = !!model && !!selected && !values.includes(selected) && preserveUnsupported;
  if (unsupported) {
    const old = new Option(`저장된 값: ${selected} (현재 모델 미지원)`, selected);
    old.disabled = true;
    options.unshift(old);
  }
  select.replaceChildren(...options);
  select.value = values.includes(selected) || unsupported ? selected : (values.includes(model?.defaultEffort) ? model.defaultEffort : '');
  select.disabled = !codexCatalogReady || !model;
  $('effort-help').textContent = unsupported
    ? '저장된 추론 강도가 현재 모델의 지원 목록에 없습니다. 지원되는 값을 다시 선택해 주세요.'
    : '선택한 모델에 대해 Codex가 알려준 추론 강도만 표시합니다.';
}
async function saveCodexSettings() {
  const status = $('ai-save-status');
  status.textContent = '저장 중…';
  try {
    const v = $('set-codex-model').value;
    if (!codexCatalogReady || !codexCatalog.some(m => m.id === v)) throw new Error('Codex 목록에서 모델을 선택해 주세요.');
    const s = await window.wcompare.settings.set({ translate: { codexModel: v, codexEffort: $('set-codex-effort').value } });
    applyTranslateSettings(s.translate);
    status.textContent = '저장됨 · 다음 작업부터 적용됩니다';
  } catch (e) { status.textContent = '저장 실패: ' + ipcMessage(e); }
}
$('set-codex-model').onchange = () => { fillCodexEfforts($('set-codex-effort').value); saveCodexSettings(); };
$('set-codex-effort').onchange = saveCodexSettings;
$('set-codex-refresh').onclick = refreshCodexModels;
$('set-translate-engine').onchange = saveTranslateEngine;
$('set-agy-model').onchange = saveAgyModel;
$('set-claude-model').onchange = saveClaudeModel;
$('set-agy-refresh').onclick = async () => {
  const status = $('set-agy-refresh-status');
  const btn = $('set-agy-refresh');
  btn.disabled = true;
  status.textContent = '새로고침 중…';
  try {
    const res = await window.wcompare.models.refresh();
    if (res?.ok) {
      translateModelLists.agyModels = res.models || [];
      fillDatalist('agy-model-list', translateModelLists.agyModels);
      status.textContent = `${(res.models || []).length}개 모델 로드됨`;
    } else {
      status.textContent = '새로고침 실패: ' + (res?.error || '알 수 없는 오류');
    }
  } catch (e) {
    status.textContent = '새로고침 실패: ' + (e?.message || e);
  } finally {
    btn.disabled = false;
  }
};

// ===== PDF 야간 모드 =====
// 페이지 canvas만 CSS 필터로 반전한다(index.html). 화면 테마(설정창 ui.theme)와는 독립 —
// 묶으면 diff/pdf 상태가 서로 꼬인다.
let night = false;
try { night = localStorage.getItem('wc-night') === '1'; } catch { /* 스토리지 불가 환경 */ }
function applyNight() {
  $('pdfview').classList.toggle('night', night);
  $('btn-night').textContent = 'Night: ' + (night ? 'ON' : 'OFF');
  $('btn-night').classList.toggle('on', night); // ON일 때 버튼 강조
}
function toggleNight() {
  night = !night;
  try { localStorage.setItem('wc-night', night ? '1' : '0'); } catch { /* 저장 실패는 무시 */ }
  applyNight();
  reading.touch();
}
$('btn-night').onclick = toggleNight;
applyNight();

// ===== 전체 텍스트 복사 =====
// DOM 선택과 무관하게 getTextContent로 뽑으므로 role:'copy' 경유가 필요 없다(main이 클립보드 기록).
async function copyAllText(side) {
  try {
    const text = await dualView.getFullText(side);
    await window.wcompare.copyText(text);
    setStatus(`전체 텍스트 복사됨 (${text.length.toLocaleString()}자)`);
  } catch (e) {
    alert('텍스트 추출 실패: ' + (e?.message || e));
  }
}

// ===== 선택한 글을 페이지 메모에 인용 =====
// 메모는 지금 메모 패널이 묶여 있는 프로젝트(explanationSource)의 것이다. 같은 프로젝트의 원문·번역문에서만 인용하고,
// 다른 프로젝트의 문서가 옆 pane에 떠 있으면 거절한다. 출처에는 파일 이름과 쪽만 남긴다(전체 경로는 쓰지 않는다).
const notesProjectKey = () => pdfProjects.get(explanationSource)?.paperKey || null;
// 잡아 둔 선택이 지금 메모 프로젝트의 문서에서 나온 것일 때만 메뉴에 인용 항목을 낸다.
function canCiteSelection(selection) {
  const key = notesProjectKey();
  if (!selection || !paperNotesPanel || !key) return false;
  return pdfPaths[selection.side] === selection.doc && pdfProjects.get(selection.doc)?.paperKey === key;
}
// 출처에 적을 파일 이름 — 형식이 알려 준 이름이든 경로든 마지막 이름만 남긴다.
const citationName = (file) => baseName(formatOf(file)?.name) || baseName(file);
async function citeSelection(selection) {
  try {
    const key = notesProjectKey();
    if (!selection || !paperNotesPanel || !key) throw new Error('인용할 선택 영역이 없습니다.');
    const { doc, page, endPage } = selection;
    if (pdfPaths[selection.side] !== doc || pdfProjects.get(doc)?.paperKey !== key) {
      throw new Error('메모가 열려 있는 프로젝트의 문서에서만 인용할 수 있습니다.');
    }
    const quote = selection.text.replace(/\s+/g, ' ').trim();
    if (!quote) throw new Error('인용할 글이 없습니다.');
    const name = citationName(doc);
    const where = endPage > page ? `${page}–${endPage}쪽` : `${page}쪽`;
    // 여러 쪽에 걸친 선택은 범위를 적고, 시작 쪽의 메모에 저장한다.
    const saved = await paperNotesPanel.appendCitation(key, page, `> ${quote}\n— ${name}, ${where}`);
    if (!saved) throw new Error('메모를 저장하지 못했습니다.');
    // 기다리는 사이 탭이 바뀌었으면 저장만 해 두고 화면은 건드리지 않는다.
    if (notesProjectKey() !== key || pdfPaths[selection.side] !== doc || mode !== 'pdf') return;
    if (!showNotes) setNotesVisible(true);
    paperNotesPanel.setTab('page');
    dualView.gotoPage(page);
    paperNotesPanel.setPage?.(page, currentPdfPage().count);
    setStatus(`${where} 메모에 인용했습니다`);
  } catch (error) {
    alert('페이지 메모에 인용하지 못했습니다: ' + ipcMessage(error));
  }
}

// ===== 학습 메모 Word 내보내기 =====
// 메모 패널의 학습 탭이 화면의 최신 메모(notes)와 그 프로젝트 키를 넘긴다. 요약은 지금 그 프로젝트의 원문에서 새로 읽는다
// (다른 탭의 것이 남아 있을 수 있는 화면 상태를 쓰지 않는다). 저장 위치는 main이 묻는다 — 여기서는 경로를 보내지 않는다.
async function exportStudyWord(notes, key) {
  const source = explanationSource;
  const paper = pdfProjects.get(source);
  const stale = () => explanationSource !== source || notesProjectKey() !== key;
  if (!key || !source || paper?.paperKey !== key) throw new Error('현재 열려 있는 프로젝트의 메모만 내보낼 수 있습니다.');
  const text = value => (typeof value === 'string' ? value : '');
  const pages = {};
  for (const [number, value] of Object.entries(notes?.pages || {})) if (text(value)) pages[number] = value;
  // 요약이 아직 없으면 빈 parts가 온다(정상). 읽기 자체가 실패하면 요약 없는 보고서를 만들지 않고 멈춘다.
  let parts;
  try { parts = (await window.wcompare.summary.load(source))?.parts || {}; }
  catch (error) { throw new Error('요약을 읽지 못해 내보내기를 멈췄습니다: ' + ipcMessage(error)); }
  if (stale()) throw new Error('프로젝트가 바뀌어 내보내기를 멈췄습니다. 다시 시도해 주세요.');
  const result = await window.wcompare.study.exportWord({
    title: baseName(paper.visibleProject || paper.projectPath).replace(/\.wcproj$/i, '') || baseName(source),
    source: citationName(source),
    notes: { general: text(notes?.general), review: text(notes?.review), pages },
    summary: { overview: text(parts.overview), narrative: text(parts.narrative), sections: text(parts.sections) },
  });
  return result?.canceled || !result?.path ? { canceled: true } : { canceled: false, path: result.path };
}

// ===== 우클릭: 복사 / 형광펜 / 밑줄 / 마커 삭제 =====
// 선택 영역은 contextInfo()가 "지금 이 순간" 동기적으로 캡처한다.
// 메뉴를 띄우고 응답을 기다리는 사이에 선택이 사라져도 안전하도록.
let lastHighlightColor = null; // 팔레트에서 마지막으로 고른 색 — ⌘⇧H 단축키가 따라간다
$('pdfview').addEventListener('contextmenu', async (e) => {
  if (mode !== 'pdf' || !dualView) return;
  const side = e.target.closest?.('.pdf-pane')?.dataset.side;
  if (!side) return;
  e.preventDefault();
  const info = dualView.contextInfo(side, e.clientX, e.clientY);
  const selection = dualView.pendingSelection(); // 인용할 글·쪽도 메뉴가 뜨기 전에 잡아 둔다
  const action = await window.wcompare.pdfContextMenu({ ...info, hasMarker: !!info.markerId, canCite: canCiteSelection(selection) });
  if (!action) return;
  if (action === 'cite') { citeSelection(selection); return; }
  if (action.startsWith('highlight')) {
    // 'highlight' 또는 'highlight:<색상>' — 메인이 팔레트에서 고른 색을 붙여 보낸다
    const color = action.slice('highlight:'.length) || null;
    if (color) lastHighlightColor = color;
    dualView.addMarker('highlight', color);
  } else if (action === 'underline') dualView.addMarker('underline');
  else if (action === 'remove') dualView.removeMarker(side, info.markerId);
  else if (action === 'mirror-jump') dualView.jumpMirror(side, e.clientX, e.clientY);
  else if (action === 'copy-all') copyAllText(side);
});

// pane 우상단 ✕ → 그 문서 닫기. altKey와 무관하므로 미러 점프 리스너와 독립으로 둔다.
$('pdfview').addEventListener('click', (e) => {
  const b = e.target.closest?.('.pdf-close');
  if (!b) return;
  e.stopPropagation();
  const side = b.closest('.pdf-pane')?.dataset.side;
  if (side) closeFile(side);
});

// Alt+클릭 → 반대편 같은 위치로 미러 점프 (원문↔번역 대조 읽기의 기본 동선)
$('pdfview').addEventListener('click', (e) => {
  if (mode !== 'pdf' || !dualView || !e.altKey) return;
  const side = e.target.closest?.('.pdf-pane')?.dataset.side;
  if (!side) return;
  e.preventDefault();
  dualView.jumpMirror(side, e.clientX, e.clientY);
});

// ===== 문자열 검색 =====
const findInput = $('pdf-find');
const findScopeInput = $('pdf-find-scope');
const findClearButton = $('btn-find-clear');
let findTimer = 0;
const runFind = (prev = false) => dualView?.find(findInput.value.trim(), { prev, scope: findScopeInput.value });

function clearFind() {
  clearTimeout(findTimer);
  findInput.value = '';
  findClearButton.hidden = true;
  runFind();
}

findClearButton.addEventListener('click', () => {
  clearFind();
  findInput.focus();
});
findInput.addEventListener('input', () => {
  findClearButton.hidden = !findInput.value;
  clearTimeout(findTimer);
  findTimer = setTimeout(() => runFind(), 200); // 타이핑 중 재검색 폭주 방지
});
findInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); clearTimeout(findTimer); runFind(e.shiftKey); }
  else if (e.key === 'Escape') { e.preventDefault(); clearFind(); findInput.blur(); }
});
findScopeInput.addEventListener('change', () => { clearTimeout(findTimer); runFind(); });
$('btn-find-next').onclick = () => runFind(false);
$('btn-find-prev').onclick = () => runFind(true);
const pdfPageInput = $('pdf-page');
pdfPageInput.addEventListener('input', () => { pdfPageEdited = true; });
pdfPageInput.addEventListener('change', (e) => {
  if (!pdfPageEdited) return; // 갱신 버튼 클릭으로 포커스만 잃은 경우는 이동하지 않는다
  pdfPageEdited = false;
  dualView?.gotoPage(parseInt(e.target.value, 10) || 1);
});
pdfPageInput.addEventListener('blur', () => { pdfPageEdited = false; });

// PDF 모드 단축키: Cmd/Ctrl + '+'/'-' 줌(브라우저 기본 페이지 줌 차단),
// Cmd/Ctrl + F 검색, Cmd/Ctrl + ←/→ 링크 뒤로·앞으로.
window.addEventListener('keydown', (e) => {
  if (mode !== 'pdf' || !dualView || e.defaultPrevented || e.isComposing || e.target?.closest?.('#pdf-workspace')) return;
  if (presenting()) return; // ←/→·PageUp/Down·⌘F 등은 발표 화면이 쓴다
  // 한 쪽 보기: PageUp/PageDown과 ←/→·↑/↓로 쪽을 넘긴다(입력 중이거나 다이얼로그가 떠 있으면 제외).
  if (!(e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) && dualView.isPageMode()
      && ['PageDown', 'PageUp', 'ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)
      && !isTextEditingTarget(e.target) && e.target?.tagName !== 'SELECT' && !e.target?.closest?.('dialog, [role=tablist], .learning-panel')) {
    if (dualView.stepPage(['PageDown', 'ArrowRight', 'ArrowDown'].includes(e.key) ? 1 : -1)) e.preventDefault();
    return;
  }
  if (!(e.metaKey || e.ctrlKey)) return;
  if (e.key === '+' || e.key === '=' || e.code === 'NumpadAdd') { e.preventDefault(); dualView.zoom(1); }
  else if (e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract') { e.preventDefault(); dualView.zoom(-1); }
  else if (e.key === 'f' || e.key === 'F') { e.preventDefault(); findInput.focus(); findInput.select(); }
  // 마커 단축키 — 렌더러 keydown이라 네이티브 메뉴를 거치지 않는다(우클릭 메뉴와 같은 경로).
  else if (e.shiftKey && (e.key === 'H' || e.key === 'h')) { e.preventDefault(); dualView.markSelection('highlight', lastHighlightColor); }
  else if (e.shiftKey && (e.key === 'U' || e.key === 'u')) { e.preventDefault(); dualView.markSelection('underline'); }
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    if (e.shiftKey || e.altKey || isTextEditingTarget(e.target)) return;
    e.preventDefault();
    if (e.key === 'ArrowLeft') dualView.goBack();
    else dualView.goForward();
  }
});

// 마우스 옵션 버튼(뒤로 3 / 앞으로 4). Chromium은 mousedown의 button 값으로 전달한다.
window.addEventListener('mousedown', (e) => {
  if (mode !== 'pdf' || !dualView || presenting()) return;
  if (e.button === 3) { e.preventDefault(); dualView.goBack(); }
  else if (e.button === 4) { e.preventDefault(); dualView.goForward(); }
});

// 복사 화살표 (diff)
editorApi.innerOf('left').addCommand(monaco.KeyMod.Alt | monaco.KeyCode.RightArrow, () => editorApi.copyCurrentBlock('left', 'right'));
editorApi.innerOf('right').addCommand(monaco.KeyMod.Alt | monaco.KeyCode.LeftArrow, () => editorApi.copyCurrentBlock('right', 'left'));

setupVim(editorApi);
const registerDropped = (files) => workspacePanel?.registerDropped(files);
setupDnd($('editor'), (side, p) => openByPath(side, p), registerDropped);
setupDnd($('pdfview'), (side, p) => openByPath(side, p), registerDropped);

// ===== 프로젝트 =====
// 저장할 것: 좌/우 파일, 모드, 뷰 상태(sync/fit/page), PDF 마커.
function projectSnapshot() {
  const filePath = (side) => (mode === 'pdf' ? pdfPaths[side] : editorApi.getState(side).path) || null;
  return {
    mode,
    files: { left: filePath('left'), right: filePath('right') },
    view: {
      sync: dualView ? dualView.isSync() : true,
      fit: dualView ? dualView.isFit() : true,
      page: { left: pdfState?.left.page || 1, right: pdfState?.right.page || 1 },
      ...(mode === 'pdf' && {
        layout, summary: showSummary, notes: showNotes, notesTab: paperNotesPanel?.getTab(), representative: representativeSide,
        scroll: dualView?.isPageMode() ? 'page' : 'continuous', orientation: compareOrientation,
        // 다시 열 때 그대로 이어 읽도록(resume) 배율·야간·요약 탭과 완료 표시·동영상 주소도 함께 담는다.
        resume: true, night, summaryTab: summaryPanel?.getTab(), ...readingTools.metadata(),
        ...(pdfState && !pdfState.fit && Number.isFinite(pdfState.scale) && { zoom: pdfState.scale }), // 위 readingView와 같이 반올림 없이
      }),
    },
    markers: dualView ? dualView.getMarkers() : { left: [], right: [] },
  };
}
async function runProjectArchive(action) {
  const verb = { export: '내보내기', import: '가져오기', send: '보내기' }[action];
  try {
    if (action === 'import') {
      const result = await window.wcompare.project.importArchive();
      if (result) setStatus('프로젝트 묶음을 가져왔습니다.');
      return;
    }
    if (mode === 'memo') throw new Error('PDF 또는 파일 비교 프로젝트를 열어 주세요.');
    if (mode === 'pdf') {
      await paperNotesPanel?.flush();
      for (const file of loadedPdfSides().map(side => pdfPaths[side])) {
        const timer = markerSaveTimers.get(file);
        if (!timer) continue;
        clearTimeout(timer);
        markerSaveTimers.delete(file);
        try { await window.wcompare.markers.save(file, dualView.getMarkersByPath(file)); }
        catch (error) { scheduleMarkerSave(file); throw error; }
      }
    }
    setStatus(`프로젝트 묶음 ${verb} 중…`);
    const result = await window.wcompare.project.exportArchive(projectSnapshot(), action === 'send');
    if (!result) setStatus('');
    else setStatus(result.target ? `${result.target}에 프로젝트 묶음을 보냈습니다.` : `내보내기 완료 · ${result.path}`);
  } catch (error) {
    setStatus('');
    alert(`프로젝트 ${verb} 실패 · ${ipcMessage(error)}`);
  }
}
async function saveProject(as = false) {
  try {
    const snap = projectSnapshot();
    if (!snap.files.left && !snap.files.right) { alert('저장할 파일이 없습니다.'); return; }
    if (snap.mode === 'pdf') {
      // 새 프로젝트 폴더는 지금의 논문 자료를 복사해 만든다 → 밀려 있는 메모·마커 저장을 먼저 끝낸다.
      await paperNotesPanel?.flush();
      for (const file of loadedPdfSides().map(side => pdfPaths[side])) {
        const timer = markerSaveTimers.get(file);
        if (!timer) continue;
        clearTimeout(timer);
        markerSaveTimers.delete(file);
        try { await window.wcompare.markers.save(file, dualView.getMarkersByPath(file)); }
        catch (error) { scheduleMarkerSave(file); throw error; }
      }
    }
    // 저장이 새 프로젝트 폴더를 만들어 다시 열리면 그것은 새 탭이 아니라 지금 탭의 새 자리다.
    tabReplaceFrom = snap.mode === 'pdf' ? projectTabs.current() : null;
    let res = as ? await window.wcompare.project.saveAs(snap) : await window.wcompare.project.save(snap);
    // 이름이 필요하면 모달로 받아 다시 저장. 정화 후 빈 이름 등으로 다시 needName이 오면 한 번 더 묻는다.
    while (res?.needName) {
      const name = await promptProjectName(res.suggest); // 취소 시 null
      if (!name) return;
      res = await window.wcompare.project.save(snap, name);
    }
    if (res?.canceled) return; // 덮어쓰기 취소 — 조용히 중단(기존 상태 유지)
    if (res?.path) {
      setStatus(`프로젝트 저장됨: ${res.display || res.path}`);
      workspacePanel?.selectProject(res.path);
      // 새 프로젝트 폴더로 저장해 main이 그 폴더를 다시 열었다(project:load가 이미 오는 중이다).
      // 문서·읽기 세션은 그 로드가 새 폴더의 사본으로 옮긴다 — 여기서 옛 문서인 채로 세션만 옮기면
      // 쪽 번호가 엇갈린 자리에 기록되므로 손대지 않는다. 읽던 상태는 방금 저장한 스냅샷으로 되살아난다.
      if (res.reopened) {
        // 다시 여는 동안 setMode가 상태줄을 비운다 → 새 폴더가 읽는 프로젝트가 된 뒤(= 다 열린 뒤) 저장 알림을 되돌린다.
        for (let i = 0; i < 150 && reading.current() !== res.path; i += 1) await new Promise(resolve => setTimeout(resolve, 100));
        if (reading.current() === res.path) setStatus(`프로젝트 저장됨: ${res.display || res.path}`);
        return;
      }
      // 저장한 파일이 main이 받아 주는 프로젝트면 그쪽으로 이어 쓴다(다른 이름으로 저장).
      const before = reading.current();
      if (before && before !== res.path && /\.wcproj$/i.test(res.path)) {
        const view = await window.wcompare.project.readState(res.path).catch(() => null);
        if (view && reading.current() === before) {
          reading.move(res.path);
          readingTools.setProject(res.path, view);
          if (readingLast === before) readingLast = res.path;
          readingUnsaved = null; // 방금 저장한 스냅샷에 보기가 들어 있다
          // 화면은 그대로이고 이어 쓰는 프로젝트만 바뀌었다 — 탭도 새 탭이 아니라 같은 탭의 새 경로다.
          if (snap.mode === 'pdf' && projectTabs.current() === before) { tabsUsed = true; projectTabs.adopt(res.path, { replace: true }); }
        }
      }
      // 저장은 파일 연결을 지금의 좌우대로 다시 쓴다 → 쪽 번호의 자리도 같은 기준으로 맞춘다.
      if (reading.current() === res.path) readingKeys = paneKeys();
    }
  } catch (e) {
    alert('프로젝트 저장 실패: ' + (e?.message || e));
  } finally { tabReplaceFrom = null; }
}

// 프로젝트 이름 입력 모달. 확장자 없는 이름 전체가 선택된 상태로 뜬다(요구사항: input.select()).
// 저장 대상 경로는 main이 작업 폴더 하위로 유도하므로, 렌더러는 "이름 문자열"만 넘긴다.
function promptProjectName(suggest) {
  return new Promise((resolve) => {
    const dlg = $('project-name-dialog');
    const input = $('project-name-input');
    input.value = suggest || '';
    // 이름 모달의 두 버튼은 순서상 첫 submit이 '취소'라, Enter 기본 제출이 취소가 된다 →
    // Enter는 저장으로 명시 처리한다(Esc는 dialog가 빈 returnValue로 닫아 취소가 된다).
    const onKey = (e) => { if (e.key === 'Enter') { e.preventDefault(); dlg.close('ok'); } };
    const onClose = () => {
      input.removeEventListener('keydown', onKey);
      dlg.removeEventListener('close', onClose);
      const name = dlg.returnValue === 'ok' ? input.value.trim() : '';
      resolve(name || null);
    };
    input.addEventListener('keydown', onKey);
    dlg.addEventListener('close', onClose);
    dlg.showModal();
    input.focus();
    input.select();
  });
}

// 설정 모달 — 현재 값으로 채우고 띄운다. 체크박스는 change 시 즉시 반영(아래 wiring 참조).
async function openSettings() {
  // 기본 프롬프트는 정적 값이라 한 번만 왕복한다. 그 한 번도 settings.get()과 나란히 기다려
  // 설정창이 늦게 뜨지 않게 한다(둘 다 실패해도 각자 안에서 삼키므로 여기서 던지지 않는다).
  const [s] = await Promise.all([window.wcompare.settings.get(), loadPromptDefaults(), loadReadingPromptDefaults()]);
  $('set-workspace-path').value = s.workspaceDir;
  $('set-storage-path').value = s.storageDir;
  if (s.shortcuts) shortcuts = { ...shortcuts, ...s.shortcuts }; // 저장된 값으로 현재 창 갱신
  if (s.ui?.theme) applyTheme(s.ui.theme); // select 선택 상태까지 함께 맞춘다
  renderAllShortcutRows();
  applyTranslateSettings(s.translate);
  fillPromptFields(s.summaryPrompts); // 저장된 override가 없는 칸은 기본 프롬프트 원문으로 채운다
  for (const field of readingPromptFields) {
    field.value = s.explanationPrompts?.[field.dataset.key] || readingDefaultOf(field.dataset.key);
    field.disabled = !readingPromptDefaults;
  }
  for (const button of document.querySelectorAll('.reading-prompt-reset')) button.disabled = !readingPromptDefaults;
  // 기본 프롬프트를 못 읽었으면(옛 preload 번들 등) 편집을 잠근다. 열어 두면 칸이 비어 보이고,
  // 거기에 한 줄이라도 치면 def가 ''라서 그 한 줄이 공통 규칙 전체를 대체하는 override로 저장된다.
  const promptsOk = !!promptDefaults;
  for (const el of promptFields) el.disabled = !promptsOk;
  for (const el of document.querySelectorAll('#settings-dialog .set-prompt-reset')) el.disabled = !promptsOk;
  const perr = $('set-prompt-err');
  if (perr) perr.style.display = promptsOk ? 'none' : '';
  $('set-agy-refresh-status').textContent = '';
  refreshPdfDefault(); // 비동기 — duti 실행을 기다리느라 설정창이 늦게 뜨지 않게
  $('settings-dialog').showModal();
  refreshLocalModel();
  refreshCodexModels(); // 매번 CLI에 직접 요청한다. 모달은 기다리지 않고 먼저 표시한다.
}

// ===== PDF 기본 앱 =====
// macOS는 파일 형식의 기본 앱을 바꾸는 API를 앱에 열어 주지 않는다. 외부 도구 duti가 있으면
// 한 번에 바꾸고, 없으면 Finder로 직접 하는 방법을 안내한다. 어느 쪽이든 Info.plist 선언 덕에
// "다음으로 열기" 목록에는 이미 wcompare가 올라와 있다.
const FINDER_STEPS = 'PDF 파일 하나를 Finder에서 선택 → ⌘I(정보 가져오기) → '
  + '"다음으로 열기"에서 wcompare 선택 → "모두 변경…" 버튼.';

async function refreshPdfDefault() {
  const status = $('set-pdf-default-status');
  const hint = $('set-pdf-default-hint');
  const btn = $('set-pdf-default');
  if (!status) return;
  status.textContent = '확인 중…';
  hint.textContent = '';
  let info;
  try {
    info = await window.wcompare.pdfDefault.get();
  } catch (e) {
    status.textContent = '확인 실패';
    hint.textContent = ipcMessage(e);
    return;
  }
  if (!info.duti) {
    // 확인조차 못 하는 상태다. "다른 앱이 기본"이라고 단정하지 않는다 — 모르는 것은 모른다고 쓴다.
    status.textContent = '현재 설정을 확인할 수 없습니다';
    btn.disabled = false;
    hint.textContent = `직접 지정: ${FINDER_STEPS}\n(brew install duti 를 설치하면 이 버튼으로 한 번에 바꿀 수 있습니다.)`;
    return;
  }
  status.textContent = info.isOurs ? '현재 기본 앱: wcompare' : `현재 기본 앱: ${info.handler || '알 수 없음'}`;
  btn.disabled = !!info.isOurs;
  hint.textContent = info.isOurs ? '' : `버튼을 누르거나, 직접 지정: ${FINDER_STEPS}`;
}

async function setPdfDefault() {
  const hint = $('set-pdf-default-hint');
  const btn = $('set-pdf-default');
  btn.disabled = true;
  try {
    const res = await window.wcompare.pdfDefault.set();
    if (res.ok) { await refreshPdfDefault(); return; }
    if (res.reason === 'no-duti') hint.textContent = `duti가 없어 자동 지정을 못 했습니다. ${FINDER_STEPS}`;
    else hint.textContent = `지정 실패(${res.reason}): ${res.message || ''}\n${FINDER_STEPS}`;
  } catch (e) {
    hint.textContent = '지정 실패: ' + ipcMessage(e);
  }
  btn.disabled = false;
}

// 프로젝트마다 원본과 번역의 읽기 속도가 다르다. 뒤늦게 도착한 이전 선택은 폐기한다.
let projectLoadId = 0;
// ===== 프로젝트 열기의 줄 =====
// 탐색기 클릭·project:load·탭 전환은 한 번에 하나씩, 고른 순서대로 연다. 겹쳐 열면 뒤의 것이 앞의 것을 밀어내
// 앞 프로젝트가 탭에 오르지 못하고, 같은 뷰어에 두 문서가 동시에 실리며 한쪽이 끝내 열리지 않는다.
let projectOpenQueue = Promise.resolve();
let projectOpenEpoch = 0; // closeAllPdf가 올린다 — 그 전에 줄 선 열기는 버린다
const projectOpenTargets = []; // 줄 서 있거나 열리는 중인 프로젝트(.wcproj 경로). 열어 봐야 아는 것(PDF)은 null
const projectKey = file => (typeof file === 'string' && file ? file.normalize('NFC') : null);
// 화면이 이미 그 프로젝트의 것으로 자리 잡았는가.
const projectShown = file => mode === 'pdf' && !!file && file === reading.current() && readingProjectOf() === file && !readingBatched();
// task({ waited, repeated }): waited = 앞선 열기를 기다렸다, repeated = 같은 프로젝트가 이미 줄에 있었다.
function queueProjectOpen(target, task) {
  const key = projectKey(target);
  const epoch = projectOpenEpoch;
  const waited = projectOpenTargets.length > 0;
  const repeated = !!key && projectOpenTargets.includes(key);
  projectOpenTargets.push(key);
  const run = projectOpenQueue
    .then(() => (epoch === projectOpenEpoch ? task({ waited, repeated }) : false))
    .finally(() => {
      projectOpenTargets.splice(projectOpenTargets.indexOf(key), 1);
    });
  projectOpenQueue = run.catch(() => {});
  return run;
}
// project:load — 탐색기에서 고른 프로젝트, 메뉴의 프로젝트 열기·최근 항목, 새 폴더로 저장한 뒤의 다시 열기.
function queueProjectLoad(p) {
  const target = p?.visibleProject || p?.projectPath;
  return queueProjectOpen(target, async ({ waited, repeated }) => {
    // 같은 프로젝트를 여는 중에 또 왔다(지난 탭 복원과 직접 열기의 겹침, 연달아 누름). 앞의 열기가 화면을 차지했으면
    // 다시 읽지 않는다 — 이 payload의 view는 그사이의 조작보다 낡았다.
    if (repeated && projectShown(target)) return true;
    // 기다리는 사이 main의 "현재 프로젝트"는 더 늦게 고른 프로젝트로 넘어가 있다. 다시 받아 main을 이 프로젝트로
    // 되돌린다(문서가 엉뚱한 프로젝트에 묶이지 않게). 보기 상태도 지금 것으로 온다. 받지 못하면 처음 payload로 연다.
    if (waited && p.visibleProject) p = (await window.wcompare.tabs.open(p.visibleProject).catch(() => null)) || p;
    return loadProject(p);
  });
}
// 프로젝트 payload(project:load 이벤트나 tabs.open의 응답)를 이 화면에 연다. PDF 프로젝트면 끝에서 탭에 오른다.
// 돌려주는 값: 그 프로젝트가 화면을 차지했는가(밀려났거나 열지 못했으면 false). 줄(queueProjectOpen) 안에서만 부른다.
async function loadProject(p) {
  const id = ++projectLoadId;
  const isCurrent = () => id === projectLoadId;
  // 이미 화면에 있는 프로젝트를 다시 여는가(두 번 눌러 다시 불러오기 등). 아래에서 보기 상태를 새로 읽는다.
  const reopened = p.mode === 'pdf' && projectShown(p.visibleProject);
  // 미저장 변경은 한 번만 묻는다 (좌/우 각각 물어 반쪽 상태가 되지 않도록)
  if (editorApi.getState('left').dirty || editorApi.getState('right').dirty) {
    if (!confirm('미저장 변경이 있습니다. 버리고 프로젝트를 열까요?')) return false;
    editorApi.setDirty('left', false);
    editorApi.setDirty('right', false);
  }
  // 떠나는 프로젝트(탭)의 메모·마커를 문서가 닫히기 전에 남긴다.
  await paperNotesPanel?.flush();
  if (dualView) await flushMarkerSaves();
  await stopPresentation(); // 다른 프로젝트를 열면 발표는 끝난다
  if (!isCurrent()) return false;
  // 직전 프로젝트의 읽던 자리를 남긴 뒤, 문서를 다 바꿀 때까지는 기록도 프로젝트 판정도 미룬다.
  flushReading();
  const release = reading.hold();
  readingBatches.add(isCurrent);
  const settle = () => readingBatches.delete(isCurrent);
  try {
    // 다시 여는 프로젝트의 payload.view는 main이 읽은 순간의 것이다 — 방금(flushReading) 남긴 읽던 자리가 더 새롭다.
    const view = (reopened && await window.wcompare.project.readState(p.visibleProject).catch(() => null)) || p.view || {};
    if (!isCurrent()) return false;
    // 다른 논문의 번역이 새 원본 옆에 남아 있지 않게 먼저 비운다.
    if (p.mode === 'pdf' && mode === 'pdf' && pdfPaths.right && pdfPaths.right !== p.files.right) {
      await closePdfSide('right');
    }
    for (const side of ['left', 'right']) {
      if (!isCurrent()) return false;
      const file = p.files[side];
      if (file && isPdf(file)) {
        try { await openPdfOrThrow(side, file, isCurrent); }
        catch (error) {
          if (isCurrent()) alert('PDF를 열 수 없습니다: ' + ipcMessage(error));
          return false;
        }
      } else if (file) await openByPath(side, file);
      else if (p.mode === 'pdf' && mode === 'pdf' && pdfPaths[side]) await closePdfSide(side);
    }
    if (!isCurrent()) return false;
    if (p.projectPath) workspacePanel?.selectProject(p.visibleProject || p.projectPath, isCurrent);
    if (p.mode === 'pdf' && dualView) {
      for (const side of ['left', 'right']) {
        if (!p.managedMarkers && pdfProjects.get(pdfPaths[side])?.projectPath !== p.projectPath) dualView.setMarkers(side, p.markers?.[side] || []);
      }
      settle();
      // 프로젝트 파일의 view(쪽·형태·배율 등)를 되살리고, 이후의 변화는 이 프로젝트에 자동으로 남긴다.
      await adoptReadingProject(isCurrent, { loaded: { visibleProject: p.visibleProject, view } });
    }
    if (p.missing?.length && !tabsRestoring) {
      alert('파일을 찾을 수 없습니다:\n' + p.missing.map((m) => `${m.side}: ${m.path}`).join('\n'));
    }
    // 화면이 이 프로젝트의 것이 되었는가. 텍스트 비교 프로젝트는 탭이 없으므로 끝까지 왔으면 성공이다.
    return isCurrent() && (p.mode !== 'pdf' || (!!p.visibleProject && reading.current() === p.visibleProject));
  } finally {
    settle();
    // 중간에 멈췄어도(열기 실패 등) 지금 열려 있는 문서의 프로젝트로 맞춘다 — 화면은 건드리지 않는다.
    try { if (isCurrent()) await adoptReadingProject(isCurrent, { restore: false }); } finally { release(); }
  }
}
window.wcompare.onProjectLoad(p => {
  queueProjectLoad(p).catch(error => console.warn('프로젝트 열기 실패:', error?.message || error));
});

const MENU = {
  'menu:project-reveal': () => {
    const source = Object.values(pdfPaths).find(p => p && !/\.ko\.pdf$/i.test(p)) || pdfPaths.left || pdfPaths.right;
    if (source) window.wcompare.project.reveal(source).catch(error => alert(ipcMessage(error)));
  },
  'menu:open-left': () => openByDialog('left'),
  'menu:open-right': () => openByDialog('right'),
  'menu:reload-files': () => reloadFiles(),
  'menu:close-left': () => closeFile('left'),
  'menu:close-right': () => closeFile('right'),
  'menu:save': () => (mode === 'memo' ? saveAllMemo() : save()).catch(e => setStatus(ipcMessage(e))),
  'menu:project-save': () => saveProject(false),
  'menu:project-save-as': () => saveProject(true),
  'menu:project-export-archive': () => runProjectArchive('export'),
  'menu:project-import-archive': () => runProjectArchive('import'),
  'menu:project-send-archive': () => runProjectArchive('send'),
  'menu:next-diff': () => editorApi.goToDiff('next'),
  'menu:prev-diff': () => editorApi.goToDiff('previous'),
  'menu:toggle-ws': () => { ws = !ws; editorApi.updateOptions({ ignoreTrimWhitespace: ws }); },
  'menu:toggle-wrap': () => applyWordWrap(!wordWrap, true),
  'menu:toggle-pane-equal': () => applyPaneEqual(!paneEqual, true),
  'menu:toggle-vim': () => toggleVim(editorApi),
  'menu:toggle-theme': () => setTheme(theme === 'dark' ? 'light' : 'dark'),
  'menu:toggle-night': () => toggleNight(),
  'menu:toggle-dict': () => toggleDict(),
  'menu:settings': () => openSettings(),
};
window.wcompare.onMenu((ch) => {
  // 발표 중에는 밑의 화면을 바꾸는 메뉴(보기 형태·스크롤 방식·요약·파일 갱신)를 받지 않는다.
  // 파일 열기·닫기는 받는다 — 문서가 실제로 바뀌는 순간 발표를 끝낸다.
  if (presenting() && /^menu:(layout-|scroll-|toggle-summary$|reload-files$)/.test(ch)) return;
  if (ch === 'menu:layout-original') { setMode('pdf'); setLayout('original'); }
  if (ch === 'menu:scroll-continuous') { setMode('pdf'); setPdfPageMode(false); }
  if (ch === 'menu:scroll-page') { setMode('pdf'); setPdfPageMode(true); }
  if (ch === 'menu:layout-compare') { setMode('pdf'); requestCompare(); }
  if (ch === 'menu:layout-interpret') { setMode('pdf'); setLayout('interpret'); }
  if (ch === 'menu:layout-learn') { setMode('pdf'); setLayout('learn'); }
  if (ch === 'menu:toggle-summary') toggleSummary();
  MENU[ch]?.();
});

// 최근 파일(메뉴): main이 allowlist에 등록한 경로를 보낸다. 빈 pane을 골라 연다.
window.wcompare.onOpenRecentFile((p) => {
  const empty = isPdf(p)
    ? (!pdfPaths.left ? 'left' : (!pdfPaths.right ? 'right' : 'left'))
    : (!editorApi.getState('left').path ? 'left' : (!editorApi.getState('right').path ? 'right' : 'left'));
  openByPath(empty, p);
});

// Finder에서 연 파일 (PDF 기본 앱). 비어 있는 pane부터 채운다 — 이 앱은 대조가 본업이라
// 두 번째 문서가 옆 칸에 붙는 편이 자연스럽다. 양쪽이 다 찼으면 새 창을 청한다:
// 보고 있던 문서를 말없이 밀어내지 않기 위해서다.
const emptySideFor = (p) => (isPdf(p)
  ? (!pdfPaths.left ? 'left' : (!pdfPaths.right ? 'right' : null))
  : (!editorApi.getState('left').path ? 'left' : (!editorApi.getState('right').path ? 'right' : null)));

window.wcompare.onOpenFiles(async (paths) => {
  const overflow = [];
  const unlock = lockSwitch();
  try {
    for (const p of paths || []) {
      const side = emptySideFor(p);
      if (side) await openByPath(side, p);
      else overflow.push(p);
    }
  } finally { unlock(); }
  if (overflow.length) {
    await window.wcompare.openInNewWindow(overflow)
      .catch((e) => alert('새 창을 열 수 없습니다: ' + ipcMessage(e)));
  }
});

window.wcompare.onOpenPair(async ({ left, right, tabs } = {}) => {
  const unlock = lockSwitch(); // 왼쪽이 끝나고 오른쪽을 시작하기 전에도 풀리지 않게 한 번에 잠근다
  try {
    if (left) await openByPath('left', left);
    if (right) await openByPath('right', right);
  } finally { unlock(); }
  // 지난 세션의 탭은 인자 없이 시작했을 때만 main이 보낸다. 직접 고른 파일이 있으면 그것이 우선한다.
  if (left || right || !tabs?.paths?.length) return;
  tabsUsed = true;
  tabsRestoring = true;
  try { await projectTabs.restore(tabs); }
  catch (error) { console.warn('프로젝트 탭 복원 실패(무시):', error?.message || error); }
  finally { tabsRestoring = false; }
});

updateDictBtn();
// 기본은 PDF 모드다. 이 앱의 주 용도가 논문 대조·요약이라, 빈 왼쪽 pane의 URL 입력창이
// 시작 화면인 편이 자연스럽다. dualView를 미리 만들어야 그 입력창이 실제로 존재한다.
// 텍스트 파일을 열면 openByPath/openByDialog가 알아서 diff로 되돌린다.
ensureDualView();
setMode('pdf');
refreshStatus();
loadUserSettings(); // 저장된 단축키·테마를 로드(비동기 — 실패 시 기본값 유지)

// e2e 테스트 훅 — 렌더러 내부 상태를 읽기 전용으로 노출한다(외부 네트워크·경로 생성과 무관).
window.__wc = { editorApi, getMode: () => mode, isMdTocOpen: () => mdTocOpen, isDictOn: () => dictOn, dictCalls: () => dictExternalCalls, dictLast: () => dictLastResult,getShortcuts: () => ({ ...shortcuts }), isNight: () => night, getLayout: () => layout, getCompareOrientation: () => compareOrientation, summaryTab: () => summaryPanel?.getTab() ?? null,
  // memo 모드 관찰 창구. 스왑이 '배치만' 바꾸는지 확인하려면 각 에디터의 값을 side로 직접
  // 읽어야 한다 — 화면 위치로는 두 구현(배치 교환 / 내용 교환)을 구별할 수 없다.
  memoValue: (side) => memoView?.getValue(side) ?? null,
  memoMain: () => memoView?.mainSide() ?? null,
  isPresenting: () => presenting() };

initModernUX();

// MCP requests use the same actions and progress controls as the visible app.
const controlState = () => ({
  mode, layout, summary_visible: showSummary, scroll_mode: dualView?.isPageMode() ? 'page' : 'continuous',
  files: loadedPdfSides().map(side => ({ side, path: pdfPaths[side], sha256: pdfHashes[side], pages: pdfState?.[side]?.count || 0 })),
  workspace_rows: $('pdf-workspace')?.getClientRects().length ? document.querySelectorAll('#pdf-workspace .workspace-row').length : null,
  compare_orientation: compareOrientation,
});
const originalPdfPath = () => Object.values(pdfPaths).find(p => p && !/\.ko\.pdf$/i.test(p)) || pdfPaths.left || pdfPaths.right;
const controlActions = {
  state: controlState,
  open: async ({ path }) => {
    if (loadedPdfSides().length) throw new Error('문서가 있는 창에는 덮어쓸 수 없습니다. 새 창을 사용하세요.');
    await openPdfOrThrow('left', path);
    return controlState();
  },
  view: ({ layout: nextLayout, summary_visible, document, scroll_mode }) => {
    setMode('pdf');
    if (nextLayout) setLayout(nextLayout);
    if (scroll_mode === 'page' || scroll_mode === 'continuous') setPdfPageMode(scroll_mode === 'page');
    if (typeof summary_visible === 'boolean' && summary_visible !== showSummary) toggleSummary();
    if (document) {
      const wanted = document === 'original' ? originalPdfPath() : Object.values(pdfPaths).find(p => /\.ko\.pdf$/i.test(p || ''));
      const side = loadedPdfSides().find(side => pdfPaths[side] === wanted);
      if (!side) throw new Error('요청한 문서가 이 창에 열려 있지 않습니다.');
      representativeSide = side;
      applyLayout();
    }
    return controlState();
  },
  translate: async ({ force }) => {
    setMode('pdf');
    setLayout('compare');
    return translatePdf(force, { strict: true, sourcePath: originalPdfPath() });
  },
  explain: async ({ force }) => { // 예전 kind(web·interpretation)는 모두 논문해석이다
    setMode('pdf'); setLayout('interpret');
    await syncExplanationDoc();
    return explanationPanel.generate(force, { strict: true });
  },
  summarize: async ({ force, kinds = SUMMARY_KINDS }) => {
    setMode('pdf');
    if (!showSummary) toggleSummary();
    await syncSummaryToDoc();
    const cached = await window.wcompare.summary.load(summaryDoc);
    const missing = force ? kinds : kinds.filter(kind => !cached.parts?.[kind]);
    if (!missing.length) return { path: summaryDoc, kinds, reused: true };
    window.wcompare.control.progress({ operation: 'summarize', message: '논문 요약을 생성하는 중…' });
    return generateSummary(missing, { strict: true });
  },
  cancel: async ({ operation }) => {
    if (operation === 'translate') await window.wcompare.cancelTranslate();
    if (operation === 'explain') await explanationPanel?.cancel();
    if (operation === 'summarize') {
      summaryRun++;
      await window.wcompare.cancelSummarize();
      summaryPanel?.setBusy(null);
    }
    return { cancelled: true };
  },
};
window.wcompare.control.onRequest(async ({ id, action, params }) => {
  try {
    if (!Object.hasOwn(controlActions, action)) throw new Error('알 수 없는 앱 제어 명령입니다.');
    const result = await controlActions[action](params || {});
    window.wcompare.control.reply({ id, result });
  } catch (error) { window.wcompare.control.reply({ id, error: ipcMessage(error) }); }
});
window.wcompare.onTranslateProgress(progress => window.wcompare.control.progress({
  // 단계만 온 알림에도 지금까지 끝난 수를 함께 보낸다(위의 화면용 처리가 먼저 반영한다).
  operation: 'translate', done: translateProgress?.view().done || progress.done,
  message: progress.stage === 'finishing' ? '번역 결과를 마무리하는 중…' : 'PDF 번역 중…',
}));
window.wcompare.explanation.onProgress(progress => window.wcompare.control.progress({
  operation: 'explain', message: progress.message,
}));
window.wcompare.control.ready();
