// src/main/ipc.js
const { app, ipcMain, dialog, BrowserWindow, Menu, clipboard, net, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { readFile, writeFile, readBytes } = require('./fileService.js');
const { lint } = require('./lint/lintService.js');
const {
  translate, translationCandidates, resolveAgyBin, envWithPath, parseModelList,
} = require('./transpaper.js');
const { allowed, openedPdfs, normalize, allowPath } = require('./allowlist.js');
const { downloadPdf } = require('./pdfDownload.js');
const { summarize, KINDS: SUMMARY_KINDS, PROMPT_DEFAULTS, MAX_PROMPT_PART_CHARS } = require('./paperSummary.js');
const memoFiles = require('./memoFiles.js');
const { translateMemo } = require('./memoTranslate.js');
const {
  buildExportMarkdown, defaultExportFileName, sanitizeExportFileName, MAX_EXPORT_CHARS,
} = require('./summaryExport.js');
const studyExport = require('./studyExport.js');
const { lookupInDictionary } = require('./shortcutDict.js');
const markerStore = require('./markerStore.js');
const project = require('./project.js');
const recentFiles = require('./recentFiles.js');
const openFiles = require('./openFiles.js');
const settings = require('./settings.js');
const { createTranslationJobs } = require('./translationJobs.js');
const { createSharedTranslations } = require('./sharedTranslation');
const translationUnits = require('./translationUnits');
const { createTranslationProgress, preparationText } = require('../shared/translationProgress');
const { getPdfHandler, setPdfHandler } = require('./defaultApp.js');
const paperExplanation = require('./paperExplanation');
const explanationPrompts = require('./explanationPrompts');
const learningStore = require('./learningStore');
const paperProjects = require('./paperProjects');
const pdfLinks = require('./pdfTranslationLinks');
const localModel = require('./localModel');
const workspaceNotes = require('./workspaceNotes').createWorkspaceNotes(paperProjects);
const workspace = require('./workspace.js');
const projectFolders = require('./projectFolders.js');
const { PIPELINE_VERSION: LOCAL_PDF_PIPELINE } = require('./localPdf');
const documentFormats = require('./documentFormats.js');
const { documentType, viewExtensions } = require('../shared/documentTypes.js');
const openTranslations = new Map();
const sentenceSync = require('./sentenceSync');
const { exposeReader } = require('./explanationProtocol');
const browserReader = require('./browserReader');
const explanationJobs = new Map();
const windowPapers = new Map();
const windowPdfPaths = new Map();
const openedPaperKeys = new Set();

// 형광펜 팔레트. 렌더러 pdfMarkers의 기본 노랑과 같은 투명도(0.45) 계열.
const HIGHLIGHT_COLORS = [
  { label: '노랑', color: 'rgba(255, 214, 74, 0.45)' },
  { label: '초록', color: 'rgba(122, 224, 122, 0.45)' },
  { label: '파랑', color: 'rgba(96, 180, 255, 0.45)' },
  { label: '분홍', color: 'rgba(255, 128, 192, 0.45)' },
];

// 창(webContents.id)별 번역 job — 여러 창에서 동시에 서로 다른 PDF를 번역할 수 있다.
const jobs = createTranslationJobs();
// 요약 job도 같은 레지스트리를 쓴다. 창을 닫거나 앱을 끝낼 때 자식 프로세스(agy/claude)를
// 남기지 않으려면 번역과 똑같이 창별로 추적해야 하기 때문 — 아래 cancel* 함수에서 함께 정리한다.
const summaryJobs = createTranslationJobs();
// 실제 번역 작업은 출력 경로마다 하나다. 위의 jobs는 "이 창이 기다리는 번역 요청"만 기록한다.
const translations = createSharedTranslations();
const memoJobs = createTranslationJobs(); // 메모 번역 — 창당 1개, 취소 가능

// 논문 자료는 작업 폴더의 stash/<해시>에 있고, storageDir는 이 기기의 로컬 캐시로만 넘긴다.
// 생성(번역·요약·설명·문장 대응)이 진행 중인 논문(sourceHash → 건수). 이런 논문의 보관 자료는 삭제하지 않는다.
// 키는 논문 폴더(paper.root)다 — 같은 해시라도 프로젝트 폴더마다 따로 센다.
const busyPapers = new Map();
function holdPaper(paper) {
  const key = normalize(paper.root);
  busyPapers.set(key, (busyPapers.get(key) || 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const count = busyPapers.get(key) - 1;
    if (count > 0) busyPapers.set(key, count); else busyPapers.delete(key);
  };
}
// 휴지통으로 옮기는 동안의 논문(sourceHash)과 그 논문으로 열려 있던 PDF 경로.
// paperFor가 여기서 막지 않으면 자동 저장이 지우는 중인 stash를 다시 만든다.
// 지우는 중인 항목(폴더·프로젝트 폴더)의 절대경로도 담는다 — 그 아래 경로는 모두 막힌다.
const deletingPapers = new Set();
const isDeleting = file => deletingPapers.has(file)
  || [...deletingPapers].some(item => path.isAbsolute(item) && file.startsWith(item + path.sep));
// 이 경로(또는 그 아래)의 논문으로 번역·요약·설명·채팅이 진행 중인가.
function busyUnder(abs) {
  const base = normalize(abs);
  return [...busyPapers.keys()].some(root => root === base || root.startsWith(base + path.sep));
}
function assertIdle(abs) {
  if (busyUnder(abs)) {
    throw new Error('번역·요약·설명·채팅이 진행 중인 프로젝트는 옮기거나 이름을 바꿀 수 없습니다. 작업을 끝내거나 취소한 뒤 다시 시도해 주세요.');
  }
}

// ===== 프로젝트 폴더(<이름>.wcproj/) =====
// 프로젝트 폴더를 옮기거나 이름을 바꾸면 렌더러는 한동안 옛 절대경로를 보낸다. 옛 경로 → 지금 경로.
const movedPaths = new Map();
// 이 세션에서 연 PDF의 지금 경로. 아니면 null.
function openedPdf(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return null;
  let p = normalize(rawPath);
  if (!openedPdfs.has(p)) p = movedPaths.get(p) ?? movedPaths.get(path.resolve(rawPath));
  return p && openedPdfs.has(p) ? p : null;
}
// 프로젝트 저장·묶음 내보내기가 렌더러의 옛 PDF 경로를 지금 경로로 바꿔 쓴다(자격은 project.js가 다시 확인한다).
project.setPathResolver?.(openedPdf);
// 경로가 속한 프로젝트 폴더(바깥 .wcproj 폴더). 공유 stash·작업 폴더 밖이면 null.
function folderOf(file) {
  try { return projectFolders.containing(paperProjects.workspaceRoot(settings.get().workspaceDir), file) || null; }
  catch { return null; }
}
// 프로젝트 폴더 안의 논문 열쇠. 렌더러에는 뜻 없는 토큰만 주고, 창·프로젝트·논문은 여기서 기억한다.
const paperTokens = new Map(); // token → { wcId, visible: 렌더러가 아는 프로젝트 경로, hash, root: 지금의 논문 폴더 }
function tokenFor(wcId, visible, paper) {
  const hash = paper.data.sourceHash;
  const root = normalize(paper.root);
  for (const [token, entry] of paperTokens) {
    if (entry.wcId === wcId && entry.hash === hash && (entry.visible === visible || entry.root === root)) {
      entry.root = root;
      entry.visible = visible; // 방금 project.js가 돌려준 경로가 가장 확실한 표식이다
      return token;
    }
  }
  const token = `paper-${randomUUID()}`;
  paperTokens.set(token, { wcId, visible, hash, root });
  return token;
}
// 열 때 받은 경로에 해당하는, 이 프로젝트 폴더만의 논문. 폴더 밖이거나 링크를 거치면 null(공유 보관 자료로 남는다).
function privatePaperIn(outer, file) {
  try {
    if (!projectFolders.isFolder(outer)) return null;
    const root = paperProjects.workspaceRoot(settings.get().workspaceDir);
    const paper = projectFolders.paper(root, outer, file);
    if (!paper) return null;
    const stored = paperProjects.storedPath(paper);
    const owner = projectFolders.containing(root, fs.realpathSync.native(stored));
    if (!fs.lstatSync(stored).isFile() || !owner || normalize(owner) !== normalize(outer)) {
      throw new Error('프로젝트 폴더 밖의 문서입니다.');
    }
    return paper;
  } catch (error) {
    console.warn('프로젝트 폴더의 논문을 준비하지 못했습니다:', error.message);
    return null;
  }
}
// 토큰 → 지금 읽고 써도 되는 논문. 매번 project.stateFile로 이 창이 연 프로젝트인지(옮겼으면 지금 위치),
// 안쪽 project.wcproj가 있는지, 논문 폴더가 링크 없는 실제 폴더인지 다시 확인한다.
function privatePaper(wcId, key) {
  const entry = typeof key === 'string' ? paperTokens.get(key) : null;
  if (!entry || entry.wcId !== wcId) throw new Error('이 창에서 연 논문이 아닙니다.');
  let dir;
  try {
    const root = paperProjects.workspaceRoot(settings.get().workspaceDir);
    const file = typeof project.stateFile === 'function' ? project.stateFile(wcId, entry.visible) : null;
    const outer = file && (projectFolders.containing(root, file) || (projectFolders.isFolder(file) ? file : null));
    if (!outer || !projectFolders.isFolder(outer) || !fs.lstatSync(projectFolders.manifest(outer)).isFile()) throw new Error('missing');
    dir = path.join(fs.realpathSync.native(outer), 'stash', entry.hash);
    if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync.native(dir) !== dir) throw new Error('link');
  } catch { throw new Error('프로젝트 폴더를 찾을 수 없습니다. 프로젝트를 다시 열어 주세요.'); }
  if (isDeleting(dir)) throw new Error('삭제 중인 논문입니다.');
  const paper = paperProjects.read(dir);
  if (!paper || paper.data.sourceHash !== entry.hash) throw new Error('논문 프로젝트를 찾을 수 없습니다.');
  entry.root = dir;
  return paper;
}
// 채팅은 프로젝트 폴더 안에서만 돈다(작업 디렉터리는 backend가 이 논문에서 정한다 — 렌더러 경로는 쓰지 않는다).
function chatPaper(wcId, key) {
  if (!paperTokens.has(key)) throw new Error('채팅은 작업 폴더의 프로젝트 폴더(.wcproj)로 연 논문에서만 사용할 수 있습니다.');
  return privatePaper(wcId, key);
}
function chatPayload(raw) {
  const int = value => (Number.isSafeInteger(value) && value > 0 ? value : undefined);
  let budget = 1500000;
  const pageTexts = (Array.isArray(raw?.pageTexts) ? raw.pageTexts.slice(0, 2000) : []).map(value => {
    const text = typeof value === 'string' ? value.slice(0, Math.min(40000, budget)) : '';
    budget -= text.length;
    return text;
  });
  return { text: typeof raw?.text === 'string' ? raw.text.slice(0, 20000) : '', page: int(raw?.page),
    pageCount: int(raw?.pageCount), pageTexts, review: raw?.review === true };
}
let chat = null; // registerIpc에서 만든다

function paperFor(input) {
  if (isDeleting(input)) throw new Error('삭제 중인 논문입니다.');
  const { workspaceDir, storageDir } = settings.get();
  // 프로젝트 폴더 안의 경로는 paperProjects.ensure가 그 폴더의 논문으로 돌려준다.
  const paper = paperProjects.ensure(workspaceDir, input, storageDir);
  allowPath(paper.source);
  return paper;
}

// 처음 여는 원문 PDF는 공유 stash에 사본을 남기지 않는다: 작업 폴더의 숨김 임시 폴더에 논문을 만들어
// 프로젝트 폴더의 씨앗으로만 쓰고 곧 치운다. 예전 공유 기록이 있거나 준비에 실패하면 null(예전 방식으로 연다).
function stagedPaper(input) {
  if (isDeleting(input)) return null;
  let base = null;
  try {
    const { workspaceDir, storageDir } = settings.get();
    const root = paperProjects.workspaceRoot(workspaceDir);
    if (!paperProjects.unrecorded(root, input)) return null;
    base = fs.mkdtempSync(path.join(root, '.wcompare-open-'));
    return { base, paper: paperProjects.ensureIn(base, input, storageDir) };
  } catch (error) {
    console.warn('임시 논문 자료를 준비하지 못했습니다:', error.message);
    discardStaged(base);
    return null;
  }
}
// stagedPaper가 방금 만든 임시 폴더만 지운다.
function discardStaged(base) {
  if (!base || !path.basename(base).startsWith('.wcompare-open-')) return;
  try { fs.rmSync(base, { recursive: true, force: true }); } catch (error) { console.warn(error.message); }
}

// 이 창에 보이는 .wcproj. 작업 폴더가 오프라인·읽기 전용이어도 PDF는 열려야 하므로 실패는 null이다.
function visibleProjectFor(wcId, paper, opened, options) {
  try { return project.visibleFor(wcId, paper, opened, options); }
  catch (error) {
    console.warn('작업 폴더 프로젝트를 준비하지 못했습니다:', error.message);
    return null;
  }
}

function readWithPath(p) {
  const meta = readFile(p);
  return { path: p, ext: path.basename(p), ...meta };
}

// ===== PDF가 아닌 원본(PowerPoint 등) =====
// 화면·보관·번역 결과의 기준은 언제나 PDF(paper.source / paper.translation)다. 원본 형식 파일은 논문 폴더
// 안에만 있고(original/<이름>.pptx, translation/<이름>.ko.pptx), 렌더러에는 경로를 주지 않는다.
// documentFormats가 알려 준 경로는 그 논문 폴더의 제자리인지 여기서 다시 확인한 뒤에만 쓴다(삭제·재사용 판정에 쓰이므로).
// 일반 PDF 논문이거나 정보가 온전하지 않으면 null — 그때는 예전 PDF 흐름 그대로다.
function nativeFormat(paper) {
  let meta = null;
  try { meta = documentFormats.metadata(paper); }
  catch (error) { console.warn('문서 형식 정보를 읽지 못했습니다:', error.message); }
  if (!meta || typeof meta.type !== 'string' || meta.type === 'pdf') return null;
  const placed = (file, folder) => typeof file === 'string' && path.isAbsolute(file) && !/\.pdf$/i.test(file)
    && path.dirname(path.resolve(file)) === path.resolve(paper.root, folder);
  return placed(meta.source, 'original') && placed(meta.translation, 'translation') ? meta : null;
}
// 렌더러에 주는 형식 정보: 종류·원래 파일 이름·발표자 노트(1부터 세는 쪽 번호 → 글)와, 있으면 숨긴 슬라이드 번호(hidden)뿐이다.
// 번역본을 열 때는 번역과 함께 보관한 노트를 주고, 그것이 없으면 원본 노트를 준다.
function formatInfo(paper) {
  const meta = paper ? nativeFormat(paper) : null;
  if (!meta) return null;
  const pageNotes = (raw) => {
    const notes = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [page, text] of Object.entries(raw)) {
        if (/^[1-9]\d{0,5}$/.test(page) && typeof text === 'string' && text) notes[page] = text;
      }
    }
    return notes;
  };
  const translated = paper.document === 'translation' ? pageNotes(meta.translated?.notes) : {};
  const notes = Object.keys(translated).length ? translated : pageNotes(meta.notes);
  const hidden = Array.isArray(meta.hidden)
    ? [...new Set(meta.hidden.filter(page => Number.isInteger(page) && page >= 1))].sort((a, b) => a - b) : [];
  const name = typeof meta.name === 'string' && meta.name ? meta.name : meta.source;
  return { type: meta.type, name: path.basename(name), notes, ...(hidden.length && { hidden }) };
}
// lstat 기준의 실제 파일인가(심볼릭 링크는 아니다 — existingTranslations와 같은 이유).
const isPlainFile = (file) => { try { return fs.lstatSync(file).isFile(); } catch { return false; } };
// 번역 PDF와 짝을 이루는 원본 형식 번역본(<이름>.ko.pptx). PDF 번역본을 지울 때 함께 지운다.
// 렌더러에 "열려 있는 PDF 번역본" 후보로 내보내지 않도록 existingTranslations와 따로 둔다.
function nativeTranslations(srcPath) {
  const paper = paperFor(srcPath);
  if (paper.document === 'translation') return [];
  const file = nativeFormat(paper)?.translation;
  return file && isPlainFile(file) ? [file] : [];
}

// ===== 번역본(.ko.pdf) 삭제 =====
// 지울 파일 이름은 렌더러가 절대 지목하지 못한다. 렌더러는 "이 원본의 번역본"이라고만 말하고,
// 실제 경로는 여기서 원본 경로로부터 다시 유도한다 — pdf:translate가 출력 경로를 정하는 규칙과
// 똑같은 규칙을 쓴다. 삭제는 이 앱에서 유일하게 파일을 없애는 동작이라, 경로를 만드는 주체가
// main 하나뿐이라는 allowlist 원칙이 여기서 가장 중요하다.
//
// 후보 자리를 세는 규칙은 transpaper.js의 순수 함수(translationCandidates)에 있다 — 단위 테스트 대상.
// 여기서는 그 후보 중 실재하는 것만 남긴다. 순서가 중요하다 — 반드시 lstat으로 먼저 걸러낸 뒤에 normalize한다.
// normalize는 realpath라, 심볼릭 링크를 먼저 통과시키면 링크가 가리키는 "다른 파일"이 삭제 대상이
// 되어 버린다. lstat().isFile()은 심링크에 false라 그 통로가 막힌다. 디렉터리·소켓도 같이 걸러진다.
// 살아남은 경로는 normalize해서 돌려준다: 렌더러의 pdfPaths도 같은 정규화를 거친 값이라,
// 그래야 "지운 파일이 지금 화면에 열려 있는가"를 문자열로 비교할 수 있다(macOS의 /var ↔ /private/var).
function existingTranslations(srcPath) {
  const paper = paperFor(srcPath);
  if (paper.document === 'translation') return [];
  // 프로젝트 폴더의 논문은 자기 번역본만 다룬다 — 같은 원문의 다른 프로젝트·바깥 사본은 건드리지 않는다.
  return [...new Set([paper.translation, ...(folderOf(paper.root) ? [] : paper.data.aliases).flatMap(input =>
    translationCandidates(input, settings.dirFor('translations')))])]
    .filter((c) => { try { return fs.lstatSync(c).isFile(); } catch { return false; } })
    .map((c) => normalize(c));
}

// 실제 삭제. 휴지통으로 옮긴다 — 수 분짜리 AI 작업의 결과물이라 오조작의 대가가 크고,
// 되돌릴 길을 남겨 두는 편이 옳다. 실패하면 그대로 throw한다: "휴지통으로 옮긴다"고 물어 놓고
// 되돌릴 수 없게 지우는 대체 경로는 두지 않는다.
// WCOMPARE_TEST_TRASH='rm'은 e2e 전용 심이다 — 테스트를 돌릴 때마다 사용자의 휴지통에
// 테스트 파일이 쌓이면 안 되기 때문(테스트가 사용자 환경을 어지럽히지 않는다는 규율).
async function removeTranslationFile(target) {
  if (process.env.WCOMPARE_TEST_TRASH === 'rm') { fs.rmSync(target, { force: true }); return; }
  await shell.trashItem(target);
}

// 삭제 재확인. project.js의 덮어쓰기 확인과 같은 테스트 심(WCOMPARE_TEST_CONFIRM)을 쓴다 —
// e2e에서 모달이 이벤트 루프를 막지 않게. 기본 버튼은 '취소'다: 파괴적 동작을 Enter 한 번에
// 흘려보내지 않기 위해서.
async function confirmDeleteTranslation(win, targets) {
  const forced = process.env.WCOMPARE_TEST_CONFIRM;
  if (forced === 'delete') return true;
  if (forced === 'cancel') return false;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    message: '한국어 번역본을 삭제할까요?',
    detail: `${targets.map((t) => path.basename(t)).join('\n')}\n\n`
      + '휴지통으로 옮깁니다. 다시 만들려면 페이지마다 AI를 불러야 해서 수 분이 걸립니다.',
    buttons: ['휴지통으로 이동', '취소'],
    defaultId: 1,
    cancelId: 1,
  });
  return response === 0;
}

function registerIpc({ createWindow, tabSessions } = {}) {
  const winOf = e => BrowserWindow.fromWebContents(e.sender);
  // ===== 프로젝트 탭 =====
  // 렌더러가 보낸 탭 경로는 표식일 뿐이다. 이 창이 연 프로젝트·작업 폴더 안의 프로젝트(project.tabProject)와
  // 이 창의 세션에 이미 있던 경로(지난 실행에서 되살린 탭 — 지금은 드라이브가 빠져 있을 수 있다)만 남긴다.
  ipcMain.on('tabs:save', (e, session) => {
    try {
      const prior = new Set(tabSessions?.get(e.sender.id)?.paths);
      const paths = (Array.isArray(session?.paths) ? session.paths : [])
        .filter(file => prior.has(file) || project.tabProject(e.sender.id, file));
      tabSessions?.save(e.sender.id, { paths, active: session?.active });
    } catch (error) { console.warn('프로젝트 탭을 저장하지 못했습니다:', error.message); }
    e.returnValue = null;
  });
  // project:load와 같은 payload를 돌려주되 이벤트는 보내지 않는다 — 렌더러가 받아서 직접 연다.
  ipcMain.handle('tabs:open', (e, file) => {
    const target = project.tabProject(e.sender.id, file);
    if (!target) throw new Error('이 창에서 열 수 있는 프로젝트가 아닙니다.');
    return project.loadFrom(winOf(e), target, { send: false });
  });
  const importProjectArchive = (win, file) => project.importArchive(win, {
    check: checkArchiveJobs, checkConflicts: checkArchiveConflicts, openWindow: createWindow,
  }, file);
  ipcMain.handle('dialog:openFile', async e => {
    const win = winOf(e);
    const res = await dialog.showOpenDialog(win, { properties: ['openFile'] });
    if (res.canceled || !res.filePaths[0]) return null;
    const [file] = res.filePaths;
    if (project.isArchive(file)) {
      await importProjectArchive(win, file);
      return null;
    }
    const p = allowPath(file);
    recentFiles.record(p);
    return readWithPath(p);
  });

  // ===== 프로젝트 =====
  // 경로 문자열은 렌더러에서 받지 않는다: 열기는 main이 dialog를 띄우고, 최근 항목은 id로 연다.
  ipcMain.handle('project:open', e => project.open(winOf(e), importProjectArchive));
  ipcMain.handle('project:open-recent', (e, id) => project.openRecent(winOf(e), id));
  function checkArchiveJobs() {
    if (explanationJobs.size || translations.size || BrowserWindow.getAllWindows().some(({ webContents }) =>
      jobs.has(webContents.id) || summaryJobs.has(webContents.id))) {
      throw new Error('논문 번역·요약·설명이 끝난 뒤 프로젝트 묶음을 처리해 주세요.');
    }
  }
  function checkArchiveConflicts(ids, workspaceDir) {
    if (!ids.length) return;
    const directories = ids.map(id => path.join(fs.realpathSync(workspaceDir), 'stash', id));
    const aliases = new Set(directories.flatMap(root => {
      const paper = paperProjects.read(root);
      return [...(paper?.data.aliases || []), ...(paper?.data.translationAliases || [])].map(normalize);
    }));
    const open = [...windowPdfPaths.values()].some(files => files.some(file =>
      aliases.has(file) || directories.some(root => file.startsWith(root + path.sep))));
    if (open) throw new Error('가져오는 논문이 열려 있습니다. 해당 창의 문서를 닫은 뒤 다시 가져와 주세요.');
  }
  ipcMain.handle('project:export-archive', (e, snapshot, send) =>
    project.exportArchive(winOf(e), snapshot, { check: checkArchiveJobs, send: send === true }));
  ipcMain.handle('project:import-archive', e => importProjectArchive(winOf(e)));
  // PDF를 새 프로젝트 폴더로 저장했는데 화면의 문서가 그 폴더 밖(원래 자리·다른 프로젝트)의 것이면,
  // 새 폴더를 바로 다시 열어 화면을 그 폴더의 사본에 묶는다 — 이후의 메모·대화·마커·읽던 자리가 새 폴더에 남는다.
  // 저장한 스냅샷(view·markers)이 새 폴더의 project.wcproj에 그대로 있어, 다시 열어도 읽던 상태를 잃지 않는다.
  // 렌더러에는 reopened로 알린다(project:load가 이어받으므로 읽기 세션을 따로 옮기지 않게).
  async function saveProject(e, snapshot, options) {
    const win = winOf(e);
    const before = project.currentFolder(e.sender.id);
    const result = await project.save(win, snapshot, options);
    if (!result?.ok || snapshot?.mode !== 'pdf') return result;
    const real = file => { try { return fs.realpathSync(file); } catch { return null; } };
    const outer = real(result.path);
    try {
      if (!outer || !fs.statSync(outer).isDirectory() || (before && real(before) === outer)) return result;
    } catch { return result; }
    const inside = file => !!real(file)?.startsWith(outer + path.sep);
    if ([snapshot.files?.left, snapshot.files?.right].every(file => !file || inside(file))) return result;
    try {
      const loaded = project.loadFrom(win, result.path);
      return { ...result, path: loaded.path, reopened: true }; // 렌더러가 project:load의 경로와 그대로 견줄 수 있게
    } catch (error) {
      console.warn('저장한 프로젝트 폴더를 다시 열지 못했습니다:', error.message);
      return result; // 저장은 끝났다 — 렌더러가 예전처럼 읽기 세션만 옮긴다
    }
  }
  // name은 문자열만 통과시킨다(렌더러 이름 모달 결과). 나머지 경로 결정은 main이 한다.
  ipcMain.handle('project:save', (e, snapshot, name) =>
    saveProject(e, snapshot, { name: typeof name === 'string' ? name : undefined }));
  ipcMain.handle('project:save-as', (e, snapshot, name) =>
    saveProject(e, snapshot, { saveAs: true, name: typeof name === 'string' ? name : undefined }));
  ipcMain.handle('project:recents', () => project.available().map(({ id, name }) => ({ id, name })));
  // 읽기 상태: 경로는 이 창이 연 프로젝트를 고르는 표식일 뿐이고, 쓸 수 있는지는 project.js가 매번 다시 확인한다.
  // 거부·실패는 예외가 아니라 null이다(자동 저장이 흐름을 깨지 않게). flush는 창을 닫을 때만 쓰는 동기 통로다.
  ipcMain.handle('project:read-state', (e, visibleProject) => project.readState(e.sender.id, visibleProject));
  ipcMain.handle('project:update-state', (e, visibleProject, patch) => project.updateState(e.sender.id, visibleProject, patch));
  ipcMain.on('project:flush-state', (e, visibleProject, patch) => {
    try { e.returnValue = project.updateState(e.sender.id, visibleProject, patch); }
    catch { e.returnValue = null; }
  });
  ipcMain.handle('project:open-video', (e, url) => require('./videoWindow.js').openVideo(winOf(e), url));
  ipcMain.handle('project:reveal', (e, rawPath) => {
    const p = openedPdf(rawPath);
    if (!p) throw new Error('이 세션에서 연 PDF가 아닙니다.');
    const paper = paperFor(p);
    shell.showItemInFolder(visibleProjectFor(e.sender.id, paper, p, { reveal: true }) || paper.projectFile);
  });

  ipcMain.handle('file:read', async (e, rawPath) => {
    if (project.isArchive(rawPath)) {
      await importProjectArchive(winOf(e), rawPath);
      return { handledAsProject: true };
    }
    const p = allowPath(rawPath); // 사용자가 명시 선택(dialog/CLI/DnD/프로젝트)한 경로만 렌더러가 보냄
    recentFiles.record(p); // pane에 파일을 올리는 모든 경로가 여기를 지난다
    return readWithPath(p);
  });

  ipcMain.handle('file:write', (_e, { path: rawPath, content, eol, encoding, bom }) => {
    const p = normalize(rawPath);
    if (!allowed.has(p)) throw new Error('write denied: path not in session whitelist');
    writeFile(p, content, { eol, encoding, bom });
    return { ok: true, mtimeMs: fs.statSync(p).mtimeMs };
  });

  ipcMain.handle('file:readBytes', async (e, rawPath) => {
    const wcId = e.sender.id;
    // 옮긴 프로젝트 폴더의 옛 경로로 다시 읽어도 지금 위치에서 읽는다.
    let p = allowPath((typeof rawPath === 'string' && !fs.existsSync(rawPath) && openedPdf(rawPath)) || rawPath);
    recentFiles.record(p); // 최근 목록에는 사용자가 고른 원본(.pptx 등)이 남는다
    // PDF가 아닌 문서는 논문을 고르기 전에 PDF 미리보기로 바꾼다. 이후의 논문·프로젝트 흐름은 그 PDF로 그대로 돈다.
    // 프로젝트 폴더로 다시 열 때는 이미 보관된 PDF가 오므로 여기를 지나지 않는다(다시 변환하지 않는다).
    let prepared = null;
    if ((documentType(p) || 'pdf') !== 'pdf') {
      if (isDeleting(p)) throw new Error('삭제 중인 문서입니다.');
      const controller = new AbortController();
      const cancel = () => controller.abort();
      e.sender.once('destroyed', cancel);
      try {
        // workspaceDir: 캐시가 사라졌어도 작업 폴더에 보관된 같은 원본의 미리보기를 되살려 같은 논문으로 연다.
        const { storageDir, workspaceDir } = settings.get();
        prepared = await documentFormats.prepare(p, { storageDir, workspaceDir, signal: controller.signal });
        controller.signal.throwIfAborted();
      } finally { e.sender.removeListener('destroyed', cancel); }
      p = allowPath(prepared.path);
    }
    const previous = windowPapers.get(wcId);
    let paper = null;
    let staged = null;  // 처음 여는 원문의 임시 씨앗
    let seeded = false; // paper가 씨앗(임시 논문·방금 번역을 붙인 폴더 논문)이라 폴더 논문으로 바뀌어야 한다
    // 직전 원문 옆의 번역본(<이름>.ko.pdf). 다른 프로젝트 폴더 안의 파일은 붙이지 않는다.
    if (previous && !deletingPapers.has(previous.data.sourceHash) && !isDeleting(previous.root)
        && path.basename(p).replace(/\.ko\.pdf$/i, '.pdf') === previous.data.name && /\.ko\.pdf$/i.test(p)
        && !folderOf(p) && !isDeleting(p)) {
      if (!folderOf(previous.root)) paperProjects.attachTranslation(previous, p);
      else {
        // 프로젝트 폴더의 논문: 그 폴더의 번역으로 들이고 같은 프로젝트에서 연다(공유 stash에 새 논문을 만들지 않는다).
        try {
          paperProjects.attachTranslation(previous, p);
          paper = { ...previous, document: 'translation' };
          seeded = true;
        } catch (error) { console.warn('번역본을 프로젝트 폴더에 들이지 못했습니다:', error.message); }
      }
    }
    if (!paper && /\.pdf$/i.test(p)) {
      staged = stagedPaper(p);
      seeded = !!staged;
      paper = staged?.paper || paperFor(p);
    }
    let visibleProject = null;
    let paperKey;
    if (paper) {
      const { workspaceDir } = settings.get();
      let own = null;
      try {
        for (;;) {
          // 예전 공유 메모(.wcompare-notes)는 프로젝트 폴더로 복사되기 전에 보관 자료로 먼저 받아 둔다.
          // 이미 동기화 중인 논문에서만 동작하고, 새 공유 메모 폴더는 만들지 않는다.
          if (!folderOf(paper.root)) {
            try { workspaceNotes.load(paper, workspaceDir); } catch (error) { console.warn(error.message); }
          }
          // 보이는 프로젝트: 이미 이 창의 프로젝트에 속한 문서면 그대로, 아니면 포커스 폴더에 만들거나 재사용한다.
          visibleProject = visibleProjectFor(wcId, paper, p);
          own = visibleProject ? privatePaperIn(visibleProject, p) : null;
          if (own || !seeded) break;
          // 씨앗이 프로젝트 폴더의 논문으로 이어지지 못했다: 예전 방식(공유 보관 자료)으로 연다.
          seeded = false;
          discardStaged(staged?.base);
          staged = null;
          paper = paperFor(p);
        }
      } finally { discardStaged(staged?.base); }
      if (own) {
        // 프로젝트 폴더: 이후의 번역·메모·마커·요약·설명·채팅은 모두 이 폴더 안의 사본을 쓴다.
        // 메모는 폴더 안에만 저장하고 예전 공유 메모 폴더로 되돌려 쓰지 않는다.
        paper = own;
        p = allowPath(paperProjects.storedPath(own));
        paperKey = tokenFor(wcId, visibleProject, own);
      } else {
        paperKey = paper.data.sourceHash;
        openedPaperKeys.add(paperKey);
        // Even an offline or read-only workspace must still let the PDF open.
        // 작업 폴더 원본이 이동해도 현재 뷰와 마커가 동일한 보관 사본을 계속 사용한다.
        try {
          if (workspaceNotes.bind(paper, p, workspaceDir)) p = allowPath(paper.source);
        }
        catch (error) { console.warn(error.message); }
      }
    }
    // 논문이 최종 위치(프로젝트 폴더 또는 공유 보관 자료)로 정해진 뒤에 원본 형식 파일과 그 정보를 들인다.
    // 실패하면 열지 않는다 — 원본 없이 열리면 그 논문이 일반 PDF처럼 다뤄져 미리보기 PDF만 번역하게 된다.
    if (prepared && paper && paper.document !== 'translation') {
      try { prepared.attach(paper); }
      catch (error) { throw new Error(`원본 문서를 논문 자료에 보관하지 못해 열 수 없습니다: ${error.message}`); }
    }
    const format = formatInfo(paper);
    if (paper && paper.document !== 'translation') windowPapers.set(wcId, paper);
    // 원본 형식에서 만든 번역 PDF는 링크 보정·가려진 글자 처리 대상이 아니다(원문 PDF 위에 덧쓴 번역이 아니다).
    if (paper?.document === 'translation' && !format) {
      try {
        const report = await pdfLinks.ensureStoredLinks(paper);
        if (report && p !== paper.translation && report.inputHash !== report.outputHash &&
            [report.inputHash, report.priorHash].includes(readBytes(p).sha256)) p = allowPath(paper.translation);
      } catch (error) { console.warn('번역 링크 보정 실패:', error.message); }
    }
    const { bytes, byteSize, sha256 } = readBytes(p);
    const hideOccludedText = pdfLinks.supported && paper?.document === 'translation' && !format;
    if (hideOccludedText) openTranslations.set(p, { source: paper.source, sha256 });
    else openTranslations.delete(p);
    return { path: p, ext: path.basename(p), bytes, byteSize, sha256, hideOccludedText,
      projectPath: paper?.projectFile, visibleProject, paperKey, document: paper?.document || 'original',
      ...(format && { format }) };
  });

  ipcMain.handle('pdf:occluded-text', async (_event, path, sha256, page) => {
    const translation = openTranslations.get(path);
    if (!translation || sha256 !== translation.sha256 || !Number.isSafeInteger(page) || page < 1) return [];
    try {
      if (readBytes(path).sha256 !== sha256) return [];
      return await pdfLinks.runPdfTool('occludedText.py', [translation.source, path, String(page)]);
    } catch (error) {
      console.warn('PDF 선택 레이어를 확인하지 못했습니다:', error.message);
      return [];
    }
  });

  ipcMain.handle('files:confirm-reload', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning', title: '파일 갱신', message: '저장하지 않은 변경 내용이 있습니다.',
      detail: '저장 후 갱신하면 편집 내용을 파일에 기록합니다. 저장하지 않고 갱신하면 편집 내용이 사라집니다.',
      buttons: ['저장 후 갱신', '저장하지 않고 갱신', '취소'],
      defaultId: 2, cancelId: 2, noLink: true,
    });
    return ['save', 'discard', 'cancel'][response] || 'cancel';
  });

  // ===== 설정 =====
  ipcMain.handle('settings:get', () => settings.get());
  // 설정창을 열 때마다 설치된 Codex CLI에 model/list를 직접 요청한다.
  // 저장된 모델 목록이나 models_cache.json은 드롭다운의 출처로 쓰지 않는다.
  ipcMain.handle('codex:models', async () => {
    try { return { ok: true, models: await require('./codexEngine').modelCatalog() }; }
    catch (e) { return { ok: false, error: e.message || String(e) }; }
  });
  const pdfModelStatuses = () => ({ local: localModel.status('local'), a100: localModel.status('a100'), onpod: localModel.status('onpod') });
  ipcMain.handle('local-model:status', pdfModelStatuses);
  ipcMain.handle('local-model:prepare', () => {
    localModel.setSelected(settings.get().translate.engine);
    return pdfModelStatuses();
  });
  // 렌더러가 바꿀 수 있는 키는 아래 화이트리스트뿐이다 (storageDir는 빠져 있다 — 보관 폴더는
  // dialog를 거쳐야만 바뀐다. 렌더러가 임의 경로를 설정에 앉히면 그 경로가 곧 쓰기 대상이 된다).
  ipcMain.handle('settings:set', (_e, patch = {}) => {
    const next = {};
    // shortcuts/translate/ui는 object면 그대로 넘기고 settingsStore가 하위 키·타입을 재검증한다.
    if (patch.shortcuts && typeof patch.shortcuts === 'object') next.shortcuts = patch.shortcuts;
    if (patch.ui && typeof patch.ui === 'object' && !Array.isArray(patch.ui)) next.ui = patch.ui;
    if (patch.translate && typeof patch.translate === 'object' && !Array.isArray(patch.translate)) {
      if (patch.translate.engine && !['agy', 'claude', 'codex'].includes(patch.translate.engine)
          && !localModel.isPdfEngine(patch.translate.engine)) throw new Error('지원하지 않는 번역 엔진입니다.');
      require('./codexEngine').buildCodexArgs(patch.translate);
      const current = settings.get().translate;
      const cloudEngine = localModel.isPdfEngine(patch.translate.engine) ? settings.nonPdfTranslate(current).engine
        : patch.translate.engine || settings.nonPdfTranslate(current).engine;
      next.translate = { ...patch.translate, cloudEngine };
    }
    // 요약 프롬프트 override도 같은 관용구로 통과시킨다. 이 화이트리스트에 키를 더하는 것을
    // 잊으면 settingsStore는 멀쩡한데 렌더러의 저장만 조용히 사라진다 — 오류도 안 난다.
    if (patch.summaryPrompts && typeof patch.summaryPrompts === 'object' && !Array.isArray(patch.summaryPrompts)) {
      // 저장 시점에도 칸당 상한을 건다. 프롬프트로 쓰일 때는 sanitizePromptPart가 어차피 여기서
      // 자르므로, 더 긴 값을 디스크에 남겨 봐야 두 가지만 남는다: "칸에는 보이는데 프롬프트에는
      // 안 나가는" 글자, 그리고 settings.json 비대 — 설정 파일은 dirFor()가 마커·요약·번역을
      // 저장할 때마다 동기로 읽으므로 여기가 커지면 앱 전체가 느려진다. UI의 maxlength가 1차
      // 방어지만 렌더러 방어는 신뢰하지 않는 것이 이 파일의 원칙이다. 문자열 아닌 값은
      // settingsStore가 걸러 주니 여기서는 길이만 본다.
      next.summaryPrompts = {};
      for (const [k, v] of Object.entries(patch.summaryPrompts)) {
        next.summaryPrompts[k] = typeof v === 'string' ? v.slice(0, MAX_PROMPT_PART_CHARS) : v;
      }
    }
    if (patch.explanationPrompts && typeof patch.explanationPrompts === 'object' && !Array.isArray(patch.explanationPrompts)) {
      const { interpretation } = patch.explanationPrompts; // 예전 웹 설명 지시는 저장된 값을 건드리지 않는다
      if (typeof interpretation === 'string') {
        next.explanationPrompts = { interpretation: interpretation.slice(0, explanationPrompts.MAX_PROMPT_CHARS) };
      }
    }
    const saved = settings.set(next);
    if (next.translate?.engine) localModel.setSelected(saved.translate.engine);
    return saved;
  });
  ipcMain.handle('settings:pick-storage-dir', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const res = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
    if (res.canceled || !res.filePaths[0]) return null;
    const active = BrowserWindow.getAllWindows().some(window =>
      jobs.has(window.webContents.id) || summaryJobs.has(window.webContents.id) || memoJobs.has(window.webContents.id));
    if (active || explanationJobs.size || translations.size) throw new Error('진행 중인 작업이 끝난 뒤 저장 위치를 변경해 주세요.');
    if (workspace.overlaps(res.filePaths[0], settings.get().workspaceDir)) {
      throw new Error('보관 폴더는 작업 폴더와 겹칠 수 없습니다. 다른 폴더를 선택해 주세요.');
    }
    paperProjects.copyStorage(settings.get().storageDir, res.filePaths[0]);
    return settings.set({ storageDir: res.filePaths[0] }); // 절대경로만 통과(settingsStore가 검증)
  });

  // ===== 작업 폴더(왼쪽 파일 트리) =====
  // 렌더러는 루트 기준 상대경로만 보낸다. 절대경로는 workspace.locate가 실제 루트(realpath) 아래로만
  // 만들고, 심볼릭 링크·숨김 항목·루트 밖 경로를 거부한다. 루트 자체는 settings:set 화이트리스트에
  // 없으므로 아래 pick-dir(dialog)로만 바뀐다 — storageDir와 같은 규율이다.
  const workspaceRoot = () => workspace.openRoot(settings.get().workspaceDir);
  const broadcastWorkspace = (change) => {
    // 프로젝트 폴더 안의 메모 변경(projectNotes)은 경로째 보내지 않는다. 그 프로젝트의 그 논문을 연 창에만,
    // 그 창이 이미 가진 토큰으로 바꿔 notes에 싣는다(같은 해시를 쓰는 다른 프로젝트·공유 논문은 건드리지 않는다).
    const { projectNotes, ...plain } = change || {};
    const changed = new Set();
    const hit = new Map(); // token → 그 토큰을 가진 창(webContents id)
    if (Array.isArray(projectNotes) && projectNotes.length) {
      const actual = (dir) => {
        try { return fs.realpathSync.native(dir).normalize('NFC'); } catch { return path.resolve(dir).normalize('NFC'); }
      };
      try {
        const root = workspaceRoot();
        for (const item of projectNotes) changed.add(actual(path.join(root, ...item.project.split('/'), 'stash', item.hash)));
      } catch { /* 루트를 열 수 없으면 메모 알림만 건너뛴다 */ }
      if (changed.size) for (const [token, entry] of paperTokens) if (changed.has(actual(entry.root))) hit.set(token, entry.wcId);
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.webContents.isDestroyed()) continue;
      let payload = plain;
      const tokens = [...hit].filter(([, wcId]) => wcId === win.webContents.id).map(([token]) => token);
      if (tokens.length) payload = { ...plain, notes: [...(plain.notes || []), ...tokens] };
      win.webContents.send('workspace:changed', payload);
    }
  };
  const workspaceWatcher = workspace.createWatcher(broadcastWorkspace);
  // 루트를 열고(없으면 만들고) 감시를 건다. 실패해도 throw하지 않고 사유를 담아 돌려준다 —
  // 외장 디스크가 빠진 상태에서도 사이드바가 "왜 비었는지"를 보여줄 수 있어야 한다.
  function workspaceInfo() {
    const dir = settings.get().workspaceDir;
    try {
      const root = workspaceRoot();
      const watching = workspaceWatcher.watch(root);
      return { ok: true, root, name: path.basename(root), watching };
    } catch (error) {
      workspaceWatcher.close();
      return {
        ok: false, root: dir, name: path.basename(dir), watching: false, error: error.message,
        permission: accessDenied(error, dir),
      };
    }
  }
  // macOS 개인정보 보호(TCC)·권한 때문에 막힌 것인가. openRoot가 코드를 지운 오류는 같은 경로를 한 번 더 확인한다.
  function accessDenied(error, dir) {
    const denied = /\b(EPERM|EACCES)\b/;
    if (denied.test(`${error?.code || ''} ${error?.message || ''}`)) return true;
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) return false;
    try { fs.statSync(fs.realpathSync.native(dir)); } catch (probe) { return denied.test(String(probe?.code || '')); }
    return false;
  }
  // 접근이 차단된 "지금 설정된" 작업 폴더를 사용자가 직접 다시 골라 접근을 허용한다(사이드바의 버튼으로만 불린다).
  // 설정은 바꾸지 않는다 — 다른 폴더를 고르면 거절하고, 같은 폴더여도 실제로 읽히는지 확인한 뒤에만 성공을 알린다.
  // WCOMPARE_TEST_WORKSPACE_REGRANT는 e2e 전용 심.
  ipcMain.handle('workspace:regrant', async (e) => {
    const dir = settings.get().workspaceDir;
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('작업 폴더 경로가 올바르지 않습니다.');
    let picked = process.env.WCOMPARE_TEST_WORKSPACE_REGRANT;
    if (!picked) {
      const res = await dialog.showOpenDialog(winOf(e), {
        title: '작업 폴더 접근 허용',
        message: `현재 작업 폴더를 그대로 선택해 주세요: ${dir}`,
        buttonLabel: '접근 허용',
        defaultPath: dir,
        properties: ['openDirectory'],
      });
      if (res.canceled || !res.filePaths[0]) return null;
      [picked] = res.filePaths;
    }
    if (typeof picked !== 'string' || !path.isAbsolute(picked)) throw new Error('작업 폴더 경로가 올바르지 않습니다.');
    const resolved = p => path.resolve(p).normalize('NFC');
    const realOf = (p) => { try { return fs.realpathSync.native(p).normalize('NFC'); } catch { return null; } };
    const realPicked = realOf(picked);
    const same = resolved(picked) === resolved(dir) || (realPicked !== null && realPicked === realOf(dir));
    if (!same) throw new Error(`현재 작업 폴더와 다른 폴더입니다. 설정은 바꾸지 않았습니다. 같은 폴더를 선택해 주세요: ${dir}`);
    if (dir !== settings.get().workspaceDir) throw new Error('작업 폴더가 변경되어 취소했습니다.');
    let root;
    try {
      root = workspaceRoot();
      fs.readdirSync(root); // 실제로 목록이 읽히는지 확인한다
    } catch (error) {
      const denied = accessDenied(error, dir);
      return {
        ok: false,
        denied,
        error: denied
          ? `작업 폴더 접근이 아직 차단되어 있습니다 (${/EACCES/.test(`${error.code} ${error.message}`) ? 'EACCES' : 'EPERM'}).`
          : (error.code ? `폴더를 읽을 수 없습니다 (${error.code}).` : error.message),
      };
    }
    workspaceWatcher.close(); // 막혀 있던 동안의 감시는 믿을 수 없다 — 새로 건다
    const watching = workspaceWatcher.watch(root);
    broadcastWorkspace({ dirs: null }); // 열린 창 모두 다시 읽는다(루트는 그대로)
    return { ok: true, root, name: path.basename(root), watching };
  });
  ipcMain.handle('workspace:info', () => workspaceInfo());
  ipcMain.handle('workspace:list', (_e, rel) => {
    const root = workspaceRoot();
    workspaceWatcher.watch(root);
    return workspace.list(root, rel);
  });
  ipcMain.handle('workspace:mkdir', (_e, rel, name) => workspace.mkdir(workspaceRoot(), rel, name));
  // 이 창이 새 프로젝트를 만들 폴더. 파일을 넘기면 그 부모 폴더, ''이면 루트다.
  ipcMain.handle('workspace:focus', (e, rel) =>
    ({ rel: project.setFocus(e.sender.id, workspace.dirRel(workspaceRoot(), rel)) }));
  // 트리에서 고른 .wcproj가 가리키는 문서와 그 논문의 보관 자료 목록.
  ipcMain.handle('workspace:details', (_e, rel) => {
    const root = workspaceRoot();
    return require('./workspaceProjects').details(root, rel, path.join(root, 'stash'));
  });
  // 프로젝트 정보 칸의 경로를 Finder에서 선택해 보여 준다. 렌더러가 보낸 경로는 "어느 줄인지" 고르는 표식일 뿐이다 —
  // 프로젝트 정보를 지금 다시 읽어, 그 안에 실제로 있는(없음 표시가 아닌) 경로와 정확히 같을 때만 그 경로를 보여 준다.
  ipcMain.handle('workspace:reveal-file', (_e, rel, target) => {
    const root = workspaceRoot();
    const data = require('./workspaceProjects').details(root, rel, path.join(root, 'stash'));
    const shown = [{ path: data.path }, ...data.files].filter(file => file && !file.missing).map(file => file.path);
    const found = typeof target === 'string' ? shown.find(item => typeof item === 'string' && item === target) : undefined;
    if (!found || !path.isAbsolute(found) || !fs.existsSync(found)) {
      throw new Error('경로를 찾을 수 없거나 프로젝트 정보가 변경되었습니다.');
    }
    shell.showItemInFolder(found);
    return true;
  });
  // 가져올 원본은 main의 dialog가 고른다. 렌더러는 "어느 폴더에 넣을지"(상대경로)만 말한다.
  // WCOMPARE_TEST_WORKSPACE_IMPORT는 e2e 전용 심이다(모달이 이벤트 루프를 막지 않게).
  ipcMain.handle('workspace:import', async (e, rel) => {
    const root = workspaceRoot();
    workspace.locate(root, rel); // dialog를 띄우기 전에 대상 폴더부터 검문한다
    let sources = process.env.WCOMPARE_TEST_WORKSPACE_IMPORT?.split(path.delimiter).filter(Boolean);
    if (!sources) {
      const res = await dialog.showOpenDialog(winOf(e), {
        title: 'PDF·PowerPoint 가져오기',
        buttonLabel: '가져오기',
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: 'PDF·PowerPoint', extensions: [...viewExtensions] }],
      });
      if (res.canceled || !res.filePaths.length) return null;
      sources = res.filePaths;
    }
    return workspace.importPdfs(root, rel, sources);
  });
  // 끌어다 놓은 PDF 등록. 경로는 preload가 실제 드롭된 File에서만 얻는다. 열린 문서·창의 포커스는 건드리지 않는다.
  ipcMain.handle('workspace:register-dropped', (_e, rel, sources) => {
    const root = workspaceRoot();
    // 처음 보는 PDF는 열 때처럼 공용 stash에 사본을 남기지 않고 임시 자료로 프로젝트 폴더를 만든다.
    return require('./workspaceRegister').registerPdfs(root, rel, sources, (source, use) => {
      const staged = stagedPaper(source);
      try { return use(staged?.paper || paperFor(source)); }
      finally { discardStaged(staged?.base); }
    });
  });
  // 트리에서 클릭한 항목 열기. 사용자가 고른 작업 폴더 안의 항목을 직접 클릭한 것이므로
  // dialog로 고른 파일과 같은 자격으로 허용목록에 올린다. 실제 읽기는 기존 file:read/readBytes가 한다.
  ipcMain.handle('workspace:open', async (e, rel) => {
    const found = await workspace.resolveOpen(workspaceRoot(), rel);
    if (found.kind === 'project') {
      project.loadFrom(winOf(e), found.path);
      return { ...found, handledAsProject: true };
    }
    return { ...found, path: allowPath(found.path) };
  });
  // options: { canPaste, count } — 붙여넣을 것이 있는지와 선택 개수는 렌더러가 안다(클립보드는 렌더러 상태).
  // 여러 항목을 골랐을 때는 한 항목에만 뜻이 있는 명령(열기·이름 변경·복제·Finder 등)을 빼고 보여 준다.
  ipcMain.handle('workspace:menu', (e, rel, options = {}) => {
    const win = winOf(e);
    if (!win) return null;
    const root = workspaceRoot();
    const target = rel === '' ? null : workspace.actionTarget(root, rel);
    const folder = !target || target.kind === 'dir';
    const canPaste = options?.canPaste === true;
    const multi = Boolean(target) && Number.isInteger(options?.count) && options.count > 1;
    return new Promise(resolve => {
      const action = (label, id, enabled = true) => ({ label, enabled, click: () => resolve(id) });
      const separator = { type: 'separator' };
      const paste = action('붙여넣기', 'paste', canPaste); // 파일 위에서는 그 부모 폴더에 붙인다
      const items = [];
      if (multi) {
        items.push(action('잘라내기', 'cut'), action('복사', 'copy'), paste, action('폴더로 이동…', 'moveTo'),
          separator, action('삭제…', 'trash'));
      } else {
        if (target) {
          items.push(action(folder ? '폴더 열기' : '열기', 'open'), action('이름 변경…', 'rename'), separator,
            action('잘라내기', 'cut'), action('복사', 'copy'), paste, action('복제', 'duplicate'),
            action('폴더로 이동…', 'moveTo'), separator);
        } else items.push(paste, separator);
        if (folder) items.push(action('새 폴더', 'mkdir'), action('PDF·PowerPoint 가져오기…', 'import'), separator);
        items.push(action('Finder에서 보기', 'reveal'), {
          label: '경로 복사',
          click: () => { clipboard.writeText(target?.abs || root); resolve('copied'); },
        });
        if (folder) items.push(action('모두 접기', 'collapseAll'));
        if (target) items.push(separator, action('삭제…', 'trash'));
        else items.push(action('새로 고침', 'refresh'));
      }
      Menu.buildFromTemplate(items).popup({ window: win, callback: () => setTimeout(() => resolve(null), 0) });
    });
  });

  function itemChanged(root, rel, before, after) {
    const prefix = before.abs.normalize('NFC');
    const mapPath = file => {
      const key = file.normalize('NFC');
      if (key !== prefix && !key.startsWith(prefix + path.sep)) return file;
      return after ? after.abs + key.slice(prefix.length) : null;
    };
    // 파일 시스템 변경이 이미 끝났으므로 최근 목록 저장 실패가 트리 갱신을 막지 않게 한다.
    try { project.workspaceItemChanged(root, before.abs, mapPath); }
    catch (error) { console.warn('최근 프로젝트 갱신 실패', error.message); }
    try { recentFiles.remap(mapPath); }
    catch (error) { console.warn('최근 파일 갱신 실패', error.message); }
    let closed = [];
    try { closed = remapOpened(mapPath); }
    catch (error) { console.warn('열린 논문 경로 갱신 실패', error.message); }
    // 탭은 절대경로로 따라간다(폴더째 옮겨도 그 아래 프로젝트가 함께). 트리 갱신보다 먼저 알린다.
    try { tabSessions?.remap(mapPath); }
    catch (error) { console.warn('프로젝트 탭 경로 갱신 실패', error.message); }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.webContents.isDestroyed()) win.webContents.send('tabs:remap', { from: before.abs, to: after?.abs || null });
    }
    broadcastWorkspace({ item: { from: rel, to: after?.rel || null } });
    // 지워진 프로젝트 폴더의 논문은 열어 둔 창에서 닫는다.
    if (closed.length) broadcastWorkspace({ papers: closed });
  }

  // 옮기거나 지운 항목 아래에 열려 있던 PDF의 자격·별칭·열쇠를 따라 옮기거나 거둔다. 닫아야 할 논문 열쇠를 돌려준다.
  function remapOpened(mapPath) {
    for (const file of [...openedPdfs]) {
      const mapped = mapPath(file);
      if (mapped === file) continue;
      openedPdfs.delete(file);
      allowed.delete(file);
      const translation = openTranslations.get(file);
      openTranslations.delete(file);
      const next = mapped ? allowPath(mapped) : null;
      // 별칭은 언제나 가장 최근 위치를 가리킨다. 제자리로 돌아온 경로는 별칭이 아니라 실제 경로다.
      for (const [old, target] of movedPaths) {
        if (target !== file) continue;
        if (next && next !== old) movedPaths.set(old, next); else movedPaths.delete(old);
      }
      if (!next) continue;
      movedPaths.delete(next);
      if (next !== file) movedPaths.set(file, next);
      if (translation) openTranslations.set(next, { ...translation, source: mapPath(translation.source) || translation.source });
    }
    for (const [id, files] of windowPdfPaths) {
      const next = files.map(file => (openedPdfs.has(file) ? file : movedPaths.get(file))).filter(Boolean);
      if (next.length) windowPdfPaths.set(id, next); else windowPdfPaths.delete(id);
    }
    for (const [id, paper] of windowPapers) {
      const mapped = mapPath(paper.root);
      if (mapped === paper.root) continue;
      const moved = mapped && paperProjects.read(mapped);
      if (moved) windowPapers.set(id, { ...moved, document: paper.document });
      else windowPapers.delete(id);
    }
    const closed = [];
    for (const [token, entry] of paperTokens) {
      const mapped = mapPath(entry.root);
      if (mapped === entry.root) continue;
      if (mapped) entry.root = normalize(mapped);
      else { paperTokens.delete(token); closed.push(token); }
    }
    return closed;
  }

  ipcMain.handle('workspace:rename', (_event, rel, name) => {
    const root = workspaceRoot();
    const before = workspace.actionTarget(root, rel);
    assertIdle(before.abs);
    const after = workspace.renameItem(root, rel, name);
    itemChanged(root, rel, before, after);
    return { rel: after.rel };
  });

  // 작업 폴더 안에서 옮기기·복사. rels·dest는 루트 기준 상대경로뿐이다(절대경로는 workspaceTransfer가 만든다).
  // 이동은 항목마다 itemChanged로 열린 프로젝트·최근 목록·포커스를 새 경로로 옮기고, 복사는 폴더 갱신만 알린다.
  ipcMain.handle('workspace:transfer', async (_event, rels, dest, copy) => {
    const root = workspaceRoot();
    if (copy !== true) {
      for (const rel of Array.isArray(rels) ? rels : []) {
        let abs;
        try { abs = workspace.actionTarget(root, rel).abs; } catch { continue; } // 잘못된 항목은 transfer가 거절한다
        assertIdle(abs);
      }
    }
    const result = await require('./workspaceTransfer.js').transfer(root, rels, dest, copy === true);
    const dirs = new Set([dest]);
    for (const item of result.items) {
      if (copy === true) continue;
      dirs.add(item.from.split('/').slice(0, -1).join('/'));
      itemChanged(root, item.from, { abs: item.fromAbs }, { abs: item.toAbs, rel: item.to });
    }
    if (result.items.length) broadcastWorkspace({ dirs: [...dirs] });
    return { items: result.items.map(({ from, to }) => ({ from, to })), errors: result.errors };
  });

  let trashing = false;
  // input은 상대경로 하나 또는 배열(여러 항목 선택). 확인 창은 한 번만 띄우고, 확인 뒤 항목마다 다시 검증한다.
  // 삭제는 앱 전체에서 한 번에 하나만 진행한다 — 두 창의 계획이 같은 stash를 두고 엇갈리지 않게.
  // 지우는 프로젝트(.wcproj)에서만 쓰던 논문의 stash/<해시>도 함께 간다(workspaceDeletion이 남는 프로젝트의 참조를 센다).
  ipcMain.handle('workspace:trash', async (e, input) => {
    const win = winOf(e);
    if (!win || trashing) return false;
    const root = workspaceRoot();
    if (Array.isArray(input) && (!input.length || input.length > 500 || input.some(item => typeof item !== 'string' || !item))) {
      throw new Error('삭제할 항목이 올바르지 않습니다.');
    }
    const unique = Array.isArray(input) ? [...new Set(input)] : [input];
    // 함께 고른 폴더 안의 항목은 그 폴더와 같이 간다.
    const targets = unique.filter(item => !unique.some(other => other !== item && item.startsWith(`${other}/`)))
      .map(item => ({ rel: item, before: workspace.actionTarget(root, item) }));
    trashing = true;
    try {
      const deletion = require('./workspaceDeletion.js');
      const plan = await deletion.plan(root, targets);
      const remove = plan.remove || [];
      const shared = plan.shared || [];
      // 함께 지워질 논문. 이름과 "이 논문으로 열려 있는 PDF"는 stash가 아직 있을 때 읽어 둔다.
      const papers = remove.map(dir => {
        const paper = paperProjects.read(dir);
        const aliases = new Set([...(paper?.data.aliases || []), ...(paper?.data.translationAliases || [])].map(normalize));
        const inside = normalize(dir) + path.sep;
        return { key: path.basename(dir), dir, name: paper?.data.name || path.basename(dir),
          paths: () => [...openedPdfs].filter(file => file.startsWith(inside) || aliases.has(file)) };
      });
      // 프로젝트 폴더(<이름>.wcproj/)는 안의 자료까지 통째로 간다. 공유 stash 계획(plan)과는 무관하다.
      const folders = targets.filter(target => {
        try { return projectFolders.isFolder(target.before.abs); } catch { return false; }
      });
      const check = () => {
        if (root !== workspaceRoot()) throw new Error('작업 폴더가 변경되어 삭제를 취소했습니다.');
        if (papers.some(paper => busyUnder(paper.dir))) {
          throw new Error('번역·요약·설명을 만들고 있는 논문의 보관 자료가 함께 삭제됩니다. 작업을 끝내거나 취소한 뒤 다시 삭제해 주세요.');
        }
        if (targets.some(target => busyUnder(target.before.abs))) {
          throw new Error('번역·요약·설명·채팅이 진행 중인 프로젝트가 함께 삭제됩니다. 작업을 끝내거나 취소한 뒤 다시 삭제해 주세요.');
        }
      };
      check();

      const list = (items, max = 10) => items.slice(0, max).join('\n') + (items.length > max ? `\n… 외 ${items.length - max}개` : '');
      const single = targets.length === 1 ? targets[0].before : null;
      const lines = [];
      if (folders.length) {
        lines.push(`프로젝트 폴더 ${folders.length}개는 그 안의 원본 사본, 번역본, 웹 설명, 논문 해석, AI 요약, 메모, 채팅 기록, 하이라이트와 함께 통째로 이동합니다. `
          + '이 프로젝트를 열어 둔 창에서는 문서가 닫힙니다.');
      }
      if (remove.length) {
        if (targets.some(target => target.before.kind === 'dir')) lines.push('폴더는 안의 모든 파일과 하위 폴더도 함께 이동합니다.');
        lines.push(`선택한 프로젝트에서만 쓰는 논문 ${remove.length}편의 보관 자료(stash)도 통째로 휴지통으로 이동합니다: `
          + '원본 사본, 번역본, 웹 설명, 논문 해석, AI 요약, 메모(동기화된 노트 포함), 하이라이트.',
          list(papers.map(paper => `· ${paper.name}`)),
          '이 논문을 열어 둔 창에서는 문서가 닫힙니다. 작업 폴더 밖에 있는 원본 PDF는 지우지 않습니다.');
      } else if (!(single && folders.length)) {
        // 공유 논문이 있으면 "유지됩니다"는 아래 한 줄에서만 말한다.
        const kept = text => (shared.length ? '' : ` ${text}`);
        lines.push(single ? {
          dir: `폴더 안의 모든 파일과 하위 폴더도 함께 이동합니다.${kept('작업 폴더의 stash 자료는 유지됩니다.')}`,
          project: `프로젝트 파일만 이동합니다.${kept('stash에 보관된 원본, 번역, 해설, 메모(동기화된 노트 포함)와 하이라이트는 유지됩니다.')}`,
          pdf: '선택한 PDF 파일을 이동합니다. stash에 보관된 사본은 유지됩니다.',
          bundle: '선택한 프로젝트 묶음을 이동합니다. 이미 가져온 프로젝트는 유지됩니다.',
        }[single.kind] : `폴더는 안의 모든 파일과 하위 폴더도 함께 이동합니다.${kept('stash에 보관된 자료는 유지됩니다.')}`);
      }
      // 공유 논문은 수만 알린다 — 검증되지 않았을 수 있는 보관 폴더의 project.json은 읽지 않는다.
      if (shared.length) lines.push(`다른 프로젝트에서도 쓰는 논문 ${shared.length}편의 보관 자료(stash)는 유지됩니다.`);
      if (plan.warnings?.length) lines.push(`주의\n${list(plan.warnings.map(warning => `· ${warning}`))}`);
      lines.push(remove.length
        ? 'Google Drive 등으로 동기화하는 작업 폴더에서는 다른 기기에서도 이 항목과 보관 자료가 함께 삭제됩니다.'
        : 'Google Drive 등으로 동기화하는 작업 폴더에서는 다른 기기에도 삭제가 반영됩니다.');
      const result = await dialog.showMessageBox(win, {
        type: 'warning', title: '삭제 확인',
        message: single ? `‘${path.basename(single.abs)}’ 항목을 휴지통으로 이동할까요?`
          : `선택한 ${targets.length}개 항목을 휴지통으로 이동할까요?`,
        detail: `${lines.join('\n')}\n\n${list(targets.map(target => target.rel))}`,
        buttons: ['취소', '휴지통으로 이동'], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (result.response !== 1 || win.isDestroyed()) return false;
      check();

      const removed = [];
      for (const paper of papers) {
        deletingPapers.add(paper.key);
        for (const file of paper.paths()) deletingPapers.add(file);
      }
      // 지우는 항목 아래의 경로(프로젝트 폴더 안의 논문 포함)는 끝날 때까지 읽기·쓰기를 막는다.
      for (const target of targets) deletingPapers.add(normalize(target.before.abs));
      try {
        await deletion.execute(root, targets, plan, {
          trash: abs => shell.trashItem(abs),
          check,
          changed: (changedRel, before) => {
            const paper = papers.find(item => changedRel === `stash/${item.key}`);
            if (paper) {
              // 지워진 논문으로 열려 있던 경로의 자격을 거둔다 — 남아 있는 창의 자동 저장이 stash를 되살리지 못하게.
              for (const file of paper.paths()) { openedPdfs.delete(file); openTranslations.delete(file); }
              openedPaperKeys.delete(paper.key);
              // 같은 해시라도 프로젝트 폴더 안의 사본은 남는다.
              for (const [id, opened] of windowPapers) {
                if (opened.data.sourceHash === paper.key && path.relative(root, opened.root) === path.join('stash', paper.key)) windowPapers.delete(id);
              }
              removed.push(paper.key);
            }
            itemChanged(root, changedRel, before, null);
          },
        });
      } finally {
        deletingPapers.clear();
        // 일부만 성공해도 실제로 지워진 논문은 모든 창에서 닫는다. 공유되어 남은 논문은 건드리지 않는다.
        if (removed.length) broadcastWorkspace({ papers: removed });
      }
      return true;
    } finally { trashing = false; }
  });
  ipcMain.handle('workspace:reveal', (_e, rel) => {
    const root = workspaceRoot();
    const { abs, parts } = workspace.locate(root, rel);
    if (parts.length) shell.showItemInFolder(abs);
    else shell.openPath(root);
    return { ok: true };
  });
  // 작업 폴더 변경. 파일을 옮기거나 복사하지 않는다 — 작업 폴더는 사용자의 것이고 가리키는 곳만 바뀐다.
  // WCOMPARE_TEST_WORKSPACE_PICK은 e2e 전용 심.
  ipcMain.handle('workspace:pick-dir', async (e) => {
    const current = settings.get();
    let picked = process.env.WCOMPARE_TEST_WORKSPACE_PICK;
    if (!picked) {
      const res = await dialog.showOpenDialog(winOf(e), {
        title: '작업 폴더 선택',
        buttonLabel: '작업 폴더로 사용',
        defaultPath: current.workspaceDir,
        properties: ['openDirectory', 'createDirectory'],
      });
      if (res.canceled || !res.filePaths[0]) return null;
      [picked] = res.filePaths;
    }
    const root = workspace.validateRoot(picked, { storageDir: current.storageDir });
    settings.set({ workspaceDir: root }); // 절대경로만 통과(settingsStore가 검증)
    project.clearFocus(); // 이전 작업 폴더 기준의 포커스는 더는 뜻이 없다
    const info = workspaceInfo();
    broadcastWorkspace({ root: true });
    return info;
  });

  // agy 모델 목록 새로고침: "agy models"를 실행해 줄 단위 모델명을 뽑아 설정에 저장한다.
  // 렌더러는 인자를 넘기지 않는다 — 실행 파일 탐색·경로 결정은 전부 main이 한다(allowlist 원칙).
  ipcMain.handle('models:refresh', () => new Promise((resolve) => {
    const bin = resolveAgyBin();
    if (!bin) return resolve({ ok: false, error: 'agy 실행 파일을 찾을 수 없습니다 (~/.local/bin 등 확인)' });

    const child = spawn(bin, ['models'], { env: envWithPath(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let errTail = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 이미 종료됨 */ }
      finish({ ok: false, error: 'agy models 실행이 시간 초과되었습니다(15초)' });
    }, 15000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { errTail += d; });
    child.on('error', (e) => finish({ ok: false, error: `agy 실행 실패: ${e.message}` }));
    child.on('close', (code) => {
      if (code !== 0) return finish({ ok: false, error: `agy models 오류 (exit ${code})\n${errTail.slice(-400)}` });
      const models = parseModelList(out);
      settings.set({ translate: { agyModels: models } });
      finish({ ok: true, models });
    });
  }));

  // 전체 텍스트 복사 등 "DOM 선택이 아닌" 텍스트의 클립보드 기록.
  // (선택 복사는 반드시 role:'copy' — 아래 컨텍스트 메뉴 주석 참고.)
  ipcMain.handle('clipboard:writeText', (_e, text) => {
    const t = String(text ?? '');
    if (t.length > 20 * 1024 * 1024) throw new Error('텍스트가 너무 커서 복사할 수 없습니다');
    clipboard.writeText(t);
    return { ok: true, length: t.length };
  });

  // ===== 실시간 사전 (macOS 사전 앱) =====
  // 렌더러는 선택 텍스트(문자열 하나)만 넘긴다. 길이 상한·영어 단어 검증·URL 조립은 전부
  // shortcutDict.js가 하고, 여기서는 그 모듈이 만든 dict:// URL만 shell.openExternal로 연다
  // (렌더러가 URL·명령을 조립하지 못한다 — allowlist 원칙 유지. 셸·AppleScript·클립보드 미사용).
  // 테스트(WCOMPARE_DICT_FAKE): 실제 사전 앱을 띄우지 않고 성공만 흉내 낸다
  // — transpaper의 env 주입 시맨틱과 동일한 테스트 심(seam).
  const openDictUrl = process.env.WCOMPARE_DICT_FAKE
    ? () => Promise.resolve()
    : (url) => shell.openExternal(url);
  ipcMain.handle('dict:lookup', async (_e, text) => {
    if (typeof text !== 'string') return { ok: false, code: 'not-word' };
    return lookupInDictionary(text, { open: openDictUrl });
  });

  ipcMain.handle('lint:run', (_e, payload) => lint(payload));

  // PDF 기본 앱 — 조회와 지정. 번들 ID는 렌더러가 아니라 app에서 가져온다(렌더러가 임의 앱을
  // 기본으로 앉히지 못하게). 지정에 실패해도 사유를 그대로 돌려주어 안내가 갈리도록 한다.
  ipcMain.handle('system:pdf-default', (_e, { set } = {}) => {
    const self = app.getBundleId?.() || 'com.wooix.wcompare';
    if (!set) {
      const { duti, handler } = getPdfHandler();
      return { duti, handler, self, isOurs: handler === self };
    }
    const res = setPdfHandler(self);
    return { ...res, self, isOurs: res.handler === self };
  });

  // ===== PDF 마커 자동 영속화 =====
  // 경로는 렌더러가 보낸 값을 normalize(realpath) 후 "이 세션에서 연 PDF"(openedPdfs)에 있을 때만 다룬다.
  // 이 앱의 보안 원칙(allowlist) 그대로 — 임의 경로에 쓰거나 임의 경로를 읽지 못하게 한다.
  //  - save: 미허용 경로면 throw로 명확히 거부(테스트 가능). markers는 markerStore가 sanitize 후 기록.
  //  - load: 미허용 경로면 조용히 [] 반환(복원은 열기 직후 자동 실행이라 예외로 흐름을 깨지 않는다).
  ipcMain.handle('markers:save', (_e, rawPath, markers) => {
    const p = openedPdf(rawPath);
    if (!p) throw new Error('markers save denied: 이 세션에서 연 PDF가 아닙니다');
    const paper = paperFor(p);
    return markerStore.saveFile(path.join(paper.root, 'annotations', `${paper.document || 'original'}.json`), p, Array.isArray(markers) ? markers.filter(m => !sentenceSync.derived(m?.id)) : []);
  });
  ipcMain.handle('markers:load', (_e, rawPath) => {
    const p = openedPdf(rawPath);
    if (!p) return [];
    const paper = paperFor(p);
    const marks = markerStore.loadFile(path.join(paper.root, 'annotations', `${paper.document || 'original'}.json`));
    if (paper.document !== 'translation') marks.push(...sentenceSync.linked(paper).flatMap(row => row.original));
    return marks;
  });

  function markerPaper(rawPath) {
    const p = openedPdf(rawPath);
    if (!p) throw new Error('이 세션에서 열린 PDF가 아닙니다.');
    return paperFor(p);
  }
  function publishMarkers(change) {
    if (change) for (const win of BrowserWindow.getAllWindows()) {
      if (!win.webContents.isDestroyed()) win.webContents.send('markers:changed-pair', change);
    }
  }
  ipcMain.handle('markers:align', async (e, rawPath, marker, selection) => {
    const paper = markerPaper(rawPath);
    if (paper.document !== 'translation' || readBytes(openedPdf(rawPath)).sha256 !== readBytes(paper.translation).sha256) return null;
    const controller = new AbortController();
    const cancel = () => controller.abort();
    e.sender.once('destroyed', cancel);
    const release = holdPaper(paper);
    try { return await sentenceSync.align(paper, marker, selection, settings.nonPdfTranslate(settings.get().translate), controller.signal); }
    finally { release(); e.sender.removeListener('destroyed', cancel); }
  });
  ipcMain.handle('markers:attach-pair', (_e, rawPath, id, match) => {
    publishMarkers(sentenceSync.attach(markerPaper(rawPath), id, match));
  });
  ipcMain.handle('markers:unlink', (_e, rawPath, id) => {
    publishMarkers(sentenceSync.unlink(markerPaper(rawPath), id));
  });

  // ===== URL로 PDF 열기 =====
  // 다운로드는 반드시 main이 한다: 렌더러 CSP가 connect-src 'self'라 외부 요청 자체가 막혀 있고,
  // 무엇보다 "경로를 만들어 내는 주체는 main 하나"라는 allowlist 원칙을 지켜야 한다.
  // 받은 파일은 보관 폴더 downloads/에 두고 allowPath로 등록한다 → 이후 열기·번역·마커 저장이
  // 로컬 PDF와 완전히 같은 경로를 지난다. net.fetch를 쓰는 이유는 앱 세션의 프록시·인증서 설정을 따르기 위함.
  // force=true면 이미 받아 둔 파일을 무시하고 서버에서 새로 받는다. 이 탈출구가 없으면
  // 버전 없는 arXiv URL처럼 "같은 주소가 갱신되는" 문서를 처음 받은 바이트에 영원히 고정하게 된다.
  ipcMain.handle('pdf:open-url', async (_e, rawUrl, { force } = {}) => {
    const res = await downloadPdf(rawUrl, {
      dir: settings.dirFor('downloads'),
      force: force === true,
      fetch: (u, opts) => net.fetch(u, opts),
    });
    const p = allowPath(res.path);
    recentFiles.record(p);
    return { ...res, path: p };
  });

  // 논문의 한국어 번역본을 마련한다. 대조와 논문 해석이 이 함수 하나를 쓴다.
  //  - 저장된 번역본이 있으면 지금 설정된 엔진과 관계없이 그것을 쓴다. 다시 만드는 길은 force뿐이다.
  //  - 같은 번역이 이미 진행 중이면(다른 창·다른 기능 포함) 새로 시작하지 않고 합류한다.
  async function translatePaper(paper, { force = false, signal, onProgress } = {}) {
    const output = paper.translation;
    // 원본 형식(PowerPoint 등)이 있는 논문은 그 형식 그대로 번역하고, 화면에는 번역본에서 만든 PDF를 보여 준다.
    // 번역은 documentFormats가 맡는다(엔진 설정은 로컬 모델을 포함해 그대로 넘긴다) — 로컬 PDF 파이프라인은 PDF 전용이다.
    const native = nativeFormat(paper);
    if (!translations.active(output)) {
      // 원본 형식의 번역은 PDF와 편집 가능한 번역본(.ko.pptx)이 둘 다 있어야 다시 쓴다.
      if (!force && isPlainFile(output) && (!native || isPlainFile(native.translation))) {
        return { output: allowPath(output), existed: true };
      }
      // 원본 형식 문서의 미리보기인데 그 원본 정보가 없으면 미리보기 PDF만 번역하게 된다 — 조용히 그러지 않고 알린다.
      if (!native && documentFormats.isPreview(paper.source)) {
        throw new Error('원본 문서 정보를 찾을 수 없어 번역할 수 없습니다. 원본 파일(.pptx 등)을 다시 열어 주세요.');
      }
    }
    const result = await translations.request(output, job => runTranslation(paper, native, job), { signal, onProgress });
    return { ...result, output: allowPath(output), existed: false };
  }

  async function runTranslation(paper, native, { signal, onProgress }) {
    const s = settings.get();
    const output = paper.translation;
    const local = !native && localModel.isPdfEngine(s.translate.engine);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    const staging = path.join(path.dirname(output), `.${randomUUID()}.ko.pdf`);
    const progress = onProgress;
    const options = {
      onProgress: progress,
      output: staging,
      translateSettings: s.translate,
    };
    // nativeJob: { promise, cancel, commit, cleanup }. 번역한 원본 형식 파일과 번역 PDF는 commit(output)이 제자리에 올린다.
    const nativeJob = native ? documentFormats.startTranslation(paper, options) : null;
    const job = nativeJob || translate(paper.source, options);
    const cancel = () => job.cancel();
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
    const release = holdPaper(paper);
    try {
      const { linkHints, sentencePairs, typography, ...res } = await job.promise;
      progress({ stage: 'finishing' }); // 남은 것은 링크·서식 보정과 저장이다
      // 링크 보정은 원문 PDF 위에 덧쓴 번역 PDF에만 한다.
      const report = nativeJob ? null
        : await pdfLinks.repairFile(paper, res.output, { hints: linkHints, typography, signal });
      signal.throwIfAborted();
      if (!nativeJob && fs.existsSync(output)) { // 강제로 다시 만들 때 이전 번역본을 남긴다
        const history = path.join(paper.aiDir, 'translation-history', readBytes(output).sha256 + '.pdf');
        fs.mkdirSync(path.dirname(history), { recursive: true });
        if (!fs.existsSync(history)) fs.copyFileSync(output, history, fs.constants.COPYFILE_EXCL);
      }
      // 원본 형식: 편집 가능한 번역본과 그 PDF를 짝으로 올린다 — 도중에 실패하면 commit이 이전 짝으로 되돌린다.
      if (nativeJob) nativeJob.commit(output);
      else fs.renameSync(res.output, output);
      pdfLinks.saveReport(paper, report);
      const outputHash = report?.outputHash || readBytes(output).sha256;
      if (typography?.length) pdfLinks.writeJson(path.join(paper.aiDir, 'translation-typography.json'),
        { sourceHash: paper.data.sourceHash, outputHash, pairs: typography });
      if (sentencePairs?.length) pdfLinks.writeJson(path.join(paper.aiDir, 'sentence-pairs.json'),
        { sourceHash: paper.data.sourceHash, outputHash, pairs: sentencePairs });
      paperProjects.translationSaved(paper, {
        ...s.translate, partial: res.partial, outputHash,
        ...(native && { format: native.type }),
        ...(local && { model: res.model, pipelineVersion: LOCAL_PDF_PIPELINE,
          translatedBlocks: res.translatedBlocks, untranslatedBlocks: res.untranslatedBlocks }),
      });
      return res;
    } finally {
      signal.removeEventListener('abort', cancel);
      release();
      fs.rmSync(staging, { force: true });
      try { await nativeJob?.cleanup(); }
      catch (error) { console.warn('번역 임시 자료를 정리하지 못했습니다:', error.message); }
    }
  }

  ipcMain.handle('pdf:translate', async (e, { path: rawPath, force } = {}) => {
    const wc = e.sender;
    const wcId = wc.id;
    const p = openedPdf(rawPath);
    if (!p) throw new Error('translate denied: 이 세션에서 연 PDF가 아닙니다');
    if (jobs.has(wcId)) throw new Error('이 창에서 이미 번역이 진행 중입니다');
    const paper = paperFor(p);
    const controller = new AbortController();
    const tracked = { cancel: () => controller.abort() };
    jobs.add(wcId, paper.translation, tracked);
    // 취소했거나 끝난 작업이 뒤늦게 보낸 진행이 다음 번역에 섞이지 않게 막는다.
    let reporting = true;
    const onProgress = (d) => { if (reporting && !controller.signal.aborted && !wc.isDestroyed()) wc.send('pdf:translate:progress', d); };
    try { return await translatePaper(paper, { force: force === true, signal: controller.signal, onProgress }); }
    finally {
      reporting = false;
      if (jobs.get(wcId)?.job === tracked) jobs.remove(wcId);
    }
  });

  ipcMain.handle('pdf:translate:cancel', (e) => {
    jobs.cancel(e.sender.id);
    return { ok: true };
  });

  // 지금 열려 있는 PDF들 중 "번역본이 실제로 있는" 첫 원본을 찾아 알려준다.
  // 렌더러는 이 결과로 삭제 버튼의 활성 여부와 안내 문구만 정하고, 경로는 다시 넘기지 않는다.
  // 조회는 조용하다 — 미허용 경로는 예외 대신 건너뛴다(문서를 열고 닫을 때마다 불리는 질의라
  // 예외를 던지면 정상 흐름이 오류로 시끄러워진다).
  ipcMain.handle('pdf:translation:info', (_e, rawPaths) => {
    const list = Array.isArray(rawPaths) ? rawPaths : [rawPaths];
    for (const raw of list) {
      const p = openedPdf(raw);
      if (!p) continue;
      const targets = existingTranslations(p);
      if (targets.length) return { source: p, targets };
    }
    return { source: null, targets: [] };
  });

  // 번역본 삭제. 받는 것은 "원본 경로" 하나뿐이고 지울 파일은 여기서 유도한다.
  // 완전 삭제가 아니라 휴지통으로 옮긴다 — 수 분짜리 AI 작업의 결과물이라 오조작의 대가가 크다.
  // 휴지통이 실패하면 거기서 멈춘다: 되돌릴 수 있다고 물어 놓고 되돌릴 수 없게 지우지 않는다.
  ipcMain.handle('pdf:translation:delete', async (e, rawPath) => {
    const p = openedPdf(rawPath);
    if (!p) throw new Error('삭제 거부: 이 세션에서 연 PDF가 아닙니다');

    const targets = existingTranslations(p);
    // 번역 PDF와 짝인 원본 형식 번역본(.ko.pptx)도 함께 지운다. removed에는 PDF만 담는다(렌더러가 열린 PDF와 견준다).
    const companions = nativeTranslations(p);
    if (!targets.length && !companions.length) return { removed: [], canceled: false };
    // 지금 만들어지고 있는 파일은 지우지 않는다 — 다른 창이 쓰는 중인 출력까지 포함해서 막는다.
    // 원본 형식 번역의 job은 PDF 출력 경로(paper.translation)로 등록되므로 그 경로로 확인한다.
    const pending = [...targets, ...(companions.length ? [paperFor(p).translation] : [])];
    const assertIdle = () => {
      if (pending.some((t) => translations.active(t)) || (translations.active(paperFor(p).translation))) throw new Error('번역이 진행 중인 파일은 삭제할 수 없습니다');
    };
    assertIdle();

    const win = BrowserWindow.fromWebContents(e.sender);
    if (!(await confirmDeleteTranslation(win, [...targets, ...companions]))) return { removed: [], canceled: true };
    // 확인 창이 떠 있는 동안 다른 창이 같은 출력으로 번역을 시작했을 수 있다 — 지우기 직전에 다시 확인한다.
    assertIdle();

    // 원본 형식 번역본을 먼저 옮긴다: 도중에 실패해도 번역 PDF가 남아 화면과 삭제 대상 판정이 그대로다
    // (PDF만 사라지고 .ko.pptx가 남으면 다시 지울 길이 없는 반쪽이 된다).
    const removed = [];
    let changed = false;
    try {
      for (const file of companions) {
        await removeTranslationFile(file); // 실패하면 throw → 렌더러가 사유를 그대로 보여준다
        changed = true;
      }
      for (const t of targets) {
        await removeTranslationFile(t);
        removed.push(t);
        changed = true;
      }
    } catch (error) {
      // 일부만 옮겨진 상태도 기록한다 — 기록이 실패해도 알릴 것은 삭제 실패의 원인이다.
      if (changed) {
        try { paperProjects.savedSnapshot(paperFor(p)); }
        catch (failure) { console.warn('번역본 삭제 뒤 상태를 기록하지 못했습니다:', failure.message); }
      }
      throw error;
    }
    paperProjects.savedSnapshot(paperFor(p));
    return { removed, canceled: false };
  });

  // ===== 논문 요약 =====
  // 본문 텍스트는 렌더러가 보낸다: PDF 파싱(pdf.js)이 렌더러에만 있고, 이미 로드된 문서에서
  // 뽑는 편이 main에서 다시 파싱하는 것보다 훨씬 싸다. 경로는 여전히 allowlist로 검문한다
  // — 경로가 곧 캐시 키이자 "이 세션에서 연 PDF인가"의 근거이기 때문.
  // ===== memo 모드 =====
  // 경로는 전부 여기서 만든다. 렌더러는 '이름'만 넘기고, 실제 경로는 dirFor('memos') 아래로만
  // 만들어져 allowPath로 등록된다 — 그래야 file:read/file:write의 allowlist 검문을 통과할 수 있고,
  // 렌더러가 보낸 문자열이 보관 폴더 밖을 가리킬 방법이 없다.
  ipcMain.handle('memo:confirm-save', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    const { response } = await dialog.showMessageBox(win, {
      type: 'question', title: '메모 저장', message: '작성한 메모를 저장할까요?',
      detail: '저장하지 않은 원문과 번역본을 확인하세요. 진행 중인 번역은 닫을 때 중단됩니다.',
      buttons: ['저장', '저장 안 함', '취소'], defaultId: 0, cancelId: 2, noLink: true,
    });
    return ['save', 'discard', 'cancel'][response] || 'cancel';
  });

  ipcMain.handle('memo:list', () => memoFiles.listMemos(settings.dirFor('memos'))
    .map((m) => ({ ...m, path: allowPath(m.path) })));

  // 새 메모. 파일을 실제로 만들어 둔다 — 만들지 않으면 저장 전까지 목록에 안 보여
  // "새로 만들었는데 사라졌다"가 된다.
  ipcMain.handle('memo:new', (_e, rawName) => {
    const p = memoFiles.uniqueMemoPath(settings.dirFor('memos'), rawName);
    fs.writeFileSync(p, '', 'utf8');
    return { path: allowPath(p), name: path.basename(p).replace(/\.md$/i, '') };
  });

  // 번역본 경로. 파일을 만들지는 않고 경로만 등록해 준다(저장 시점에 생긴다).
  ipcMain.handle('memo:translation-path', (_e, rawSrc) => {
    const src = normalize(rawSrc);
    if (!allowed.has(src)) throw new Error('memo denied: 이 세션에서 연 메모가 아닙니다');
    return allowPath(memoFiles.translationPathFor(src));
  });

  // 번역 실행. 내용은 렌더러가 보낸 '지금 편집 중인 값'을 쓴다 — 저장 전 상태로도 번역할 수
  // 있어야 하고, 파일을 다시 읽으면 저장 안 된 편집이 빠진 채 번역된다.
  ipcMain.handle('memo:translate', async (e, { path: rawPath, content } = {}) => {
    const wcId = e.sender.id;
    const p = rawPath ? normalize(rawPath) : null;
    if (p && !allowed.has(p)) throw new Error('memo translate denied: 이 세션에서 연 메모가 아닙니다');
    if (memoJobs.has(wcId)) throw new Error('이 창에서 이미 번역이 진행 중입니다');
    const job = translateMemo(content, { translateSettings: settings.nonPdfTranslate(settings.get().translate) });
    memoJobs.add(wcId, p, job);
    try {
      return await job.promise;
    } finally {
      memoJobs.remove(wcId);
    }
  });

  // 지금 이 창에 올라와 있는 파일 목록 — 메뉴가 경로를 보여주기 위한 것.
  // 렌더러는 상태가 바뀔 만한 자리마다 부담 없이 부르고, 값이 같으면 openFiles가 되돌린다.
  ipcMain.handle('window:set-open-files', (e, entries, pdfPaths) => {
    openFiles.set(e.sender.id, entries);
    const pdfs = Array.isArray(pdfPaths) ? pdfPaths.slice(0, 2).map(openedPdf).filter(Boolean) : [];
    if (pdfs.length) windowPdfPaths.set(e.sender.id, pdfs);
    else windowPdfPaths.delete(e.sender.id);
    return { ok: true };
  });

  ipcMain.handle('memo:translate:cancel', (e) => {
    memoJobs.cancel(e.sender.id);
    return { ok: true };
  });

  ipcMain.handle('pdf:summarize', async (e, { path: rawPath, kind, title, outline, text } = {}) => {
    const wcId = e.sender.id;
    const p = openedPdf(rawPath);
    if (!p) throw new Error('summarize denied: 이 세션에서 연 PDF가 아닙니다');
    if (!SUMMARY_KINDS.includes(kind)) throw new Error(`알 수 없는 요약 종류: ${kind}`);
    if (summaryJobs.has(wcId)) throw new Error('이 창에서 이미 요약이 진행 중입니다');

    const s = settings.get();
    const paper = paperFor(p);
    // summaryPrompts는 사용자가 설정창에서 고친 프롬프트 문구다. 여기서는 설정을 그대로 넘기기만 하고
    // 빈 칸→기본값 대체·제어문자 제거·칸당 길이 상한은 paperSummary가 한다 — 프롬프트를 조립하는
    // 곳이 한 군데뿐이어야 "빈 문자열 = 내장 기본값" 관례가 호출부마다 갈리지 않는다.
    const outputKey = `${paper.root}::${paper.document || 'original'}::${kind}`;
    if (summaryJobs.outputInUse(outputKey)) throw new Error('다른 창에서 같은 논문의 요약을 생성하고 있습니다.');
    const translateSettings = settings.nonPdfTranslate(s.translate);
    const job = summarize(kind, { title, outline, text }, {
      translateSettings,
      summaryPrompts: s.summaryPrompts,
    });
    summaryJobs.add(wcId, outputKey, job);
    const release = holdPaper(paper);
    try {
      const result = await job.promise;
      paperProjects.saveSummary(paper, { [kind]: result.content }, {
        engine: translateSettings.engine, model: translateSettings[`${translateSettings.engine}Model`], truncated: result.truncated,
      });
      return result;
    } finally {
      release();
      summaryJobs.remove(wcId);
    }
  });

  ipcMain.handle('pdf:summarize:cancel', (e) => {
    summaryJobs.cancel(e.sender.id);
    return { ok: true };
  });

  ipcMain.handle('explanation:prompt-defaults', () => explanationPrompts.DEFAULTS);
  async function loadReader(paper, dir, id) {
    const result = await paperExplanation.loadForDisplay(dir, id);
    if (!result) return null;
    if (result.siteName) paperProjects.explanationSaved(paper, result);
    return { ...exposeReader(result, paper.source, paper.data.portableImported === true),
      stale: id.kind === 'interpretation' && translationUnits.isStale(paper, result) };
  }
  // 이 논문에 예전 웹 설명이 저장되어 있는가. 자료를 바꾸거나 열지 않는다.
  ipcMain.handle('explanation:has-legacy', (_e, rawPath) => {
    const p = openedPdf(rawPath);
    if (!p) return false;
    const paper = paperFor(p);
    return !!paperExplanation.load(paper.explanationDir, paperExplanation.identity(paper.source, undefined, 'web'));
  });
  // kind 'web'은 저장된 예전 웹 설명을 읽을 때만 쓴다.
  ipcMain.handle('explanation:load', (_e, rawPath, kind = 'interpretation') => {
    explanationPrompts.validateKind(kind);
    const p = openedPdf(rawPath);
    if (!p) throw new Error('이 세션에서 연 PDF가 아닙니다.');
    const paper = paperFor(p);
    const id = paperExplanation.identity(paper.source, undefined, kind);
    return loadReader(paper, kind === 'web' ? paper.explanationDir : paper.interpretationDir, id);
  });
  // 번역본을 먼저 마련하고(있으면 그대로, 진행 중이면 기다려서) 그 본문에 해설만 덧붙인다.
  // 새로 만드는 자료는 논문 해석뿐이다. 예전 명령이 kind 'web'을 보내도 논문 해석을 만든다.
  ipcMain.handle('explanation:generate', async (event, { path: rawPath, force = false, sourcePages, sourceOutline } = {}) => {
    const kind = 'interpretation';
    const p = openedPdf(rawPath);
    if (!p) throw new Error('이 세션에서 연 PDF가 아닙니다.');
    const wcId = event.sender.id;
    const paper = paperFor(p);
    const id = paperExplanation.identity(paper.source, undefined, kind);
    const dir = paper.interpretationDir;
    if (!force) {
      const cached = await loadReader(paper, dir, id);
      if (cached && !cached.stale) return cached;
    }
    if (explanationJobs.has(wcId)) throw new Error('이 창에서 설명을 생성하고 있습니다.');
    // 같은 원문이라도 프로젝트 폴더가 다르면 다른 자료다.
    const jobKey = `${paper.root}::${id.key}`;
    for (const entry of explanationJobs.values()) {
      if (entry.key === jobKey) throw new Error('다른 창에서 이 논문의 설명을 생성하고 있습니다. 완료 후 다시 열어 주세요.');
    }
    const controller = new AbortController();
    const { signal } = controller;
    let writing = null;
    const job = { cancel() { controller.abort(); writing?.cancel(); } };
    explanationJobs.set(wcId, { key: jobKey, job });
    const release = holdPaper(paper);
    const report = progress => {
      if (!signal.aborted && !event.sender.isDestroyed()) event.sender.send('explanation:progress', { path: p, kind, ...progress });
    };
    const checkCancelled = () => { if (signal.aborted) throw new Error('설명 생성이 취소되었습니다.'); };
    try {
      report({ stage: 'translate', message: '한국어 번역본을 준비하는 중…' });
      // 원본 형식(PowerPoint)의 번역은 쪽이 아니라 문단을 센다. 전체 수는 번역 작업이 알려 준다.
      const native = nativeFormat(paper);
      const counter = createTranslationProgress({ total: !native && Array.isArray(sourcePages) ? sourcePages.length : 0 });
      const showTranslation = () => report({ stage: 'translate', message: preparationText(counter.view(), native ? '문단' : '페이지') });
      const ticking = setInterval(showTranslation, 1000); // 보고가 없는 동안에도 남은 시간을 갱신한다
      try {
        await translatePaper(paper, { signal, onProgress: detail => { counter.update(detail); showTranslation(); } });
      } catch (error) {
        checkCancelled();
        throw new Error(`번역본을 만들지 못해 논문 해석을 시작하지 않았습니다. ${error.message}`);
      } finally { clearInterval(ticking); }
      checkCancelled();
      // 저장된 번역본의 링크 보정은 파일 해시를 바꾼다. 해석이 기록할 해시가 정해지도록 먼저 끝낸다.
      if (!nativeFormat(paper)) {
        try { await pdfLinks.ensureStoredLinks(paper); }
        catch (error) { console.warn('번역 링크 보정 실패:', error.message); }
      }
      checkCancelled();
      report({ stage: 'extract', message: '번역본에서 본문을 읽는 중…' });
      const extracted = await translationUnits.ensure(paper, { signal });
      checkCancelled();
      const settingsValue = settings.get();
      writing = paperExplanation.generate(paper.source, { dir, id, sourcePages, sourceOutline,
        translation: { path: paper.translation, hash: extracted.outputHash, units: extracted.units },
        instructions: settingsValue.explanationPrompts[kind], translateSettings: settings.nonPdfTranslate(settingsValue.translate),
        onProgress: report });
      const result = await writing.promise;
      paperProjects.explanationSaved(paper, result);
      return { ...exposeReader(result, paper.source, paper.data.portableImported === true), stale: false };
    }
    finally { release(); explanationJobs.delete(wcId); }
  });
  ipcMain.handle('explanation:cancel', event => {
    explanationJobs.get(event.sender.id)?.job.cancel();
  });

  // 저장된 HTML 자료를 기본 웹 브라우저로 연다. 렌더러는 이 세션에서 연 PDF·종류와 화면에 보이는 자료의
  // 저장 시각만 보낸다. 열 파일과 주소는 여기서 정하고, 그 자료가 지금 저장된 것과 다르면 열지 않는다.
  // 테스트(WCOMPARE_BROWSER_FAKE): 브라우저를 띄우지 않고 주소만 기록한다. 'error'면 열기 실패를 흉내 낸다.
  const openInBrowser = async url => {
    const fake = process.env.WCOMPARE_BROWSER_FAKE;
    if (!fake) {
      return browserReader.openUrl(url, { browserFor: scheme => app.getApplicationInfoForProtocol(scheme),
        openExternal: address => shell.openExternal(address) });
    }
    if (fake === 'error') throw new Error('기본 웹 브라우저를 열지 못했습니다. 다시 시도해 주세요.');
    (global.__wcBrowserUrls ||= []).push(url);
  };
  const browserOpening = new Map(); // 자료 → 진행 중인 열기. 겹친 요청은 한 번만 연다.
  ipcMain.handle('explanation:open-browser', (_e, rawPath, kind, savedAt) => {
    explanationPrompts.validateKind(kind);
    const p = openedPdf(rawPath);
    if (!p) throw new Error('이 세션에서 연 PDF가 아닙니다.');
    const paper = paperFor(p);
    const id = paperExplanation.identity(paper.source, undefined, kind);
    const result = paperExplanation.load(kind === 'web' ? paper.explanationDir : paper.interpretationDir, id);
    if (!result) throw new Error('저장된 자료가 없거나 내용이 바뀌어 열 수 없습니다.');
    if (typeof savedAt !== 'string' || savedAt !== result.savedAt) {
      throw new Error('화면의 자료가 지금 저장된 자료와 다릅니다. 논문을 다시 연 뒤 시도해 주세요.');
    }
    const name = browserReader.folderName(paper.root, id.key);
    if (!browserOpening.has(name)) {
      browserOpening.set(name, (async () => {
        const html = browserReader.render(result, kind, paper.source);
        await openInBrowser(browserReader.publish(html, path.join(app.getPath('userData'), 'browser-readers'), name));
        return { ok: true };
      })().finally(() => browserOpening.delete(name)));
    }
    return browserOpening.get(name);
  });

  // 한눈에. 고정 자료만 쓰므로 모델 호출도 외부 요청도 없다. 렌더러는 이 세션에서 연 PDF 경로만 보내고,
  // 자료와 원문의 위치는 그 PDF가 속한 논문에서 정한다. 논문은 원문 내용의 해시로만 알아본다.
  function learningPaper(rawPath) {
    const p = openedPdf(rawPath);
    if (!p) throw new Error('이 세션에서 연 PDF가 아닙니다.');
    return paperFor(p);
  }
  function saveLearningState(rawPath, state) {
    const paper = learningPaper(rawPath);
    learningStore.saveState(paper.root, paper.data.sourceHash, state);
  }
  ipcMain.handle('learning:load', (_e, rawPath) => {
    const paper = learningPaper(rawPath);
    const { sourceHash } = paper.data;
    const saved = learningStore.ensure(paper.root, sourceHash);
    if (!saved) return { status: 'unsupported' };
    return { status: 'ready', evidence: saved.evidence, learn: saved.learn, notice: saved.notice,
      source: allowPath(paper.source), state: learningStore.loadState(paper.root, sourceHash) };
  });
  ipcMain.handle('learning:save-state', (_e, rawPath, state) => { saveLearningState(rawPath, state); return { ok: true }; });
  ipcMain.on('learning:flush-state', (e, rawPath, state) => {
    try { saveLearningState(rawPath, state); e.returnValue = true; } catch { e.returnValue = false; }
  });

  // 요약 캐시. 마커와 같은 규율 — save는 미허용 경로면 throw로 명확히 거부하고,
  // load는 조용히 빈 값을 준다(복원은 열기 직후 자동 실행이라 예외로 흐름을 끊지 않는다).
  ipcMain.handle('summary:load', (_e, rawPath) => {
    const p = openedPdf(rawPath);
    if (!p) return { parts: { overview: '', narrative: '', sections: '', flow: '' }, meta: null };
    return paperProjects.loadSummary(paperFor(p));
  });
  ipcMain.handle('summary:save', (_e, rawPath, parts, meta) => {
    const p = openedPdf(rawPath);
    if (!p) throw new Error('summary save denied: 이 세션에서 연 PDF가 아닙니다');
    return paperProjects.saveSummary(paperFor(p), parts, meta);
  });

  function notesProject(key) {
    if (!openedPaperKeys.has(key)) throw new Error('이 세션에서 연 논문이 아닙니다.');
    if (deletingPapers.has(key)) throw new Error('삭제 중인 논문입니다.');
    const paper = paperProjects.read(path.join(settings.get().workspaceDir, 'stash', key));
    if (!paper) throw new Error('논문 프로젝트를 찾을 수 없습니다.');
    return paper;
  }
  // 프로젝트 폴더의 논문(토큰)은 그 폴더 안의 메모만 읽고 쓴다 — 공유 메모 폴더(.wcompare-notes)와 동기화하지 않는다.
  ipcMain.handle('paper-notes:load', (e, key) => (paperTokens.has(key)
    ? paperProjects.loadNotes(privatePaper(e.sender.id, key))
    : workspaceNotes.load(notesProject(key), settings.get().workspaceDir)));
  ipcMain.handle('paper-notes:save', (e, key, patch) => (paperTokens.has(key)
    ? paperProjects.saveNotes(privatePaper(e.sender.id, key), patch)
    : workspaceNotes.save(notesProject(key), patch, settings.get().workspaceDir)));

  // ===== 프로젝트 채팅 =====
  // 렌더러는 논문 열쇠와 글만 보낸다. 작업 폴더(cwd)·엔진·모델은 backend가 열쇠에서 확인한 논문과 설정으로 정한다.
  chat = require('./projectChat.js').createProjectChat({ resolvePaper: chatPaper, holdPaper });
  ipcMain.handle('chat:load', (e, key) => chat.load(e.sender.id, key));
  ipcMain.handle('chat:send', async (e, key, payload) => {
    const wc = e.sender;
    const result = await chat.send(wc.id, key, chatPayload(payload), (detail) => {
      if (!wc.isDestroyed()) wc.send('chat:progress', { key, detail: String(detail ?? '') });
    });
    // 채팅이 페이지 메모를 썼으면 이 창의 메모 패널도 다시 읽는다.
    if (result?.writtenPages?.length && !wc.isDestroyed()) wc.send('workspace:changed', { notes: [key], dirs: [] }); // dirs: 트리는 다시 읽지 않는다
    return result;
  });
  ipcMain.handle('chat:reset', (e, key) => chat.reset(e.sender.id, key));
  ipcMain.handle('chat:cancel', (e, key) => chat.cancel(e.sender.id, key));

  // 내장 요약 프롬프트 원문. 설정창이 편집 칸을 열 때 "저장된 override가 없으면 기본값을 채워
  // 보여주기" 위해 필요하다 — 여러 줄짜리 긴 지시문이라 placeholder로는 보여줄 수 없다.
  //
  // 이 파일의 다른 핸들러들과 달리 normalize/openedPdfs 검문이 없는데, 빠뜨린 것이 아니다:
  // 인자를 하나도 받지 않고 돌려주는 것도 paperSummary.js에 박혀 있는 정적 문자열뿐이라,
  // 렌더러가 값을 흘려 넣어 경로를 만들어 낼 여지 자체가 없다. 검문할 입력이 없는 것이다.
  // (나중에 인자를 받도록 고치는 순간 이 면제는 깨진다 — 그때는 검문을 되살려야 한다.)
  // 반환값을 그대로 내보내도 안전하다: IPC는 structured clone이라 렌더러가 받는 것은 사본이고,
  // 렌더러에서 뭘 하든 main의 기본값 객체는 그대로 남는다.
  ipcMain.handle('summary:prompt-defaults', () => PROMPT_DEFAULTS);

  // ===== 요약 내보내기 (복사/저장 공통 1단계 + 저장) =====
  // 마크다운 조립(특히 flow를 ```mermaid로 감싸는 규칙)은 summaryExport.js 한 곳에서만 한다.
  // 복사(클립보드)와 저장(파일)이 서로 다른 곳에서 각자 조립하면 두 경로의 결과가 갈릴 수 있어서다.
  // 이 핸들러는 순수 계산만 한다 — 다이얼로그도 파일 쓰기도 하지 않는다. docPath는 파일을
  // 읽거나 쓰는 데 전혀 쓰이지 않고(path.basename으로 표시용 이름만 뽑는다) 그 결과도
  // sanitizeFileNamePart를 거치므로, 다른 핸들러들과 달리 openedPdfs 검문이 필요 없다.
  ipcMain.handle('summary:export-text', (_e, { parts, title, docPath, scope, tab } = {}) => {
    const text = buildExportMarkdown(parts, { title, docPath, scope, tab });
    if (text.length > MAX_EXPORT_CHARS) {
      throw new Error(`내보낼 요약이 너무 큽니다(${MAX_EXPORT_CHARS.toLocaleString()}자 초과)`);
    }
    return { text, fileName: defaultExportFileName(docPath, { scope, tab }) };
  });

  // 요약 저장. 신뢰 경계가 이 파일의 핵심이다: 렌더러는 경로를 만들지 않는다 — 렌더러는
  // "무엇을 저장할지"(텍스트와 기본 파일명 힌트)만 넘기고, 실제 경로는 사용자가 다이얼로그에서
  // 고른 것만 쓴다. defaultFileName은 힌트일 뿐이라 여기서도 다시 정화한다(위 export-text를
  // 거치지 않고 직접 호출되거나, 렌더러 상태가 그 사이 바뀌었을 가능성까지 방어).
  // 취소하면 조용히 null을 돌려준다. 쓰기 실패는 그대로 throw해 렌더러가 사유를 보여주게 한다
  // — 요약은 수 분짜리 AI 작업의 결과물이라 "저장한 줄 알았는데 안 됐다"가 가장 나쁜 실패다.
  ipcMain.handle('summary:export', async (e, { text, defaultFileName } = {}) => {
    const t = typeof text === 'string' ? text : '';
    if (!t) throw new Error('내보낼 내용이 없습니다');
    // 상한: 요약 파트 하나가 아무리 길어도 20만자(summaryStore.MAX_PART_CHARS)고 세 파트를 합쳐도
    // 60만자 남짓이다. MAX_EXPORT_CHARS(2MB)는 그 3배 이상 여유를 둔 최종 방어선 — 이 핸들러가
    // 위 export-text를 거치지 않고 직접 불릴 가능성(향후 변경)까지 대비한다.
    if (t.length > MAX_EXPORT_CHARS) {
      throw new Error(`내보낼 텍스트가 너무 큽니다(${MAX_EXPORT_CHARS.toLocaleString()}자 초과)`);
    }
    const win = BrowserWindow.fromWebContents(e.sender);
    // 확장자를 지켜 주는 쪽으로 정화한다 — sanitizeFileNamePart를 그대로 쓰면 80자 상한이
    // '-요약.md'까지 잘라, 파일명이 긴 논문에서 확장자 없는 기본값이 다이얼로그에 떴다.
    const name = sanitizeExportFileName(defaultFileName);
    const res = await dialog.showSaveDialog(win, {
      defaultPath: name,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (res.canceled || !res.filePath) return null;
    fs.writeFileSync(res.filePath, t, 'utf8');
    return { path: res.filePath };
  });

  // 학습 노트 Word 내보내기. 렌더러는 내용(메모·요약과 표시용 이름)만 보내고 경로는 보내지 않는다.
  // 문서를 먼저 만든 뒤에 저장 창을 띄운다 — 만들다 실패하거나 취소하면 파일이 생기지 않는다.
  ipcMain.handle('study:export-word', async (e, data) => {
    const payload = studyExport.normalize(data);
    const docx = await studyExport.render(payload);
    if (e.sender.isDestroyed()) return { canceled: true };
    const options = {
      defaultPath: studyExport.defaultFileName(payload),
      filters: [{ name: 'Word 문서', extensions: ['docx'] }],
    };
    const win = BrowserWindow.fromWebContents(e.sender);
    const res = await (win ? dialog.showSaveDialog(win, options) : dialog.showSaveDialog(options));
    if (res.canceled || !res.filePath) return { canceled: true };
    return { canceled: false, path: await studyExport.write(res.filePath, docx) };
  });

  // PDF 우클릭 메뉴. 렌더러가 "선택이 있는가 / 이 좌표에 마커가 있는가"만 알려주고,
  // 메뉴 구성은 메인이 한다(렌더러가 임의 메뉴를 띄우지 못하게).
  // 복사는 반드시 role:'copy' — clipboard.writeText로 직접 쓰면 pdf.js textLayer의
  // copy 핸들러(유니코드 정규화)를 건너뛰어 깨진 텍스트가 들어간다.
  ipcMain.handle('ui:pdf-context-menu', (e, { hasSelection, hasMarker, hasDoc, canMirror, canCite } = {}) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    if (!win) return null;

    let settle = null; // Promise 안에서 채워진다. click 콜백은 popup 이후에만 불린다.
    const pick = (id) => settle?.(id);

    const tpl = [];
    if (hasSelection) {
      tpl.push({ role: 'copy', label: '복사', enabled: true });
      tpl.push({ type: 'separator' });
      tpl.push({
        label: '형광펜',
        submenu: HIGHLIGHT_COLORS.map((c) => ({ label: c.label, click: () => pick(`highlight:${c.color}`) })),
      });
      tpl.push({ label: '밑줄', click: () => pick('underline') });
      if (canCite === true) {
        tpl.push({ type: 'separator' });
        tpl.push({ label: '페이지 메모에 인용', click: () => pick('cite') });
      }
    }
    if (hasMarker) {
      if (tpl.length) tpl.push({ type: 'separator' });
      tpl.push({ label: '마커 삭제', click: () => pick('remove') });
    }
    if (canMirror) {
      if (tpl.length) tpl.push({ type: 'separator' });
      tpl.push({ label: '반대편 같은 위치 보기', click: () => pick('mirror-jump') });
    }
    if (hasDoc) {
      if (tpl.length) tpl.push({ type: 'separator' });
      tpl.push({ label: '전체 텍스트 복사', click: () => pick('copy-all') });
    }
    if (!tpl.length) return null;

    return new Promise((resolve) => {
      let done = false;
      settle = (id) => { if (!done) { done = true; resolve(id); } };
      const menu = Menu.buildFromTemplate(tpl);
      // 닫힘 콜백이 click보다 먼저 도착할 수 있으므로 한 틱 미뤄 null로 마감한다.
      menu.popup({ window: win, callback: () => setTimeout(() => settle(null), 0) });
    });
  });
  return importProjectArchive;
}

// Finder에서 연 파일을 놓을 자리가 없을 때, 렌더러가 새 창을 청하는 통로.
// 경로는 여기서 다시 검문한다 — 렌더러가 임의 경로로 창을 열 수 있으면 허용목록 원칙이 무너진다.
// main이 open-file에서 allowPath로 등록한 경로만 통과한다.
function registerOpenInNewWindow(createWindow) {
  ipcMain.handle('window:open-files', (_e, rawPaths) => {
    const paths = (Array.isArray(rawPaths) ? rawPaths : [])
      .filter((p) => typeof p === 'string' && p)
      .map((p) => normalize(p))
      .filter((p) => allowed.has(p));
    if (!paths.length) return { ok: false };
    createWindow({ left: paths[0], right: paths[1] || null });
    return { ok: true };
  });
}

// 앱 종료 시 호출 — detached로 띄운 transpaper·요약 CLI(및 그 자식 agy/claude)가 살아남지 않도록.
// 요약도 여기서 함께 정리한다: 같은 detached 관용구라 빠뜨리면 앱을 꺼도 프로세스가 남는다.
function cancelTranslation() {
  jobs.cancelAll(); translations.cancelAll(); summaryJobs.cancelAll(); memoJobs.cancelAll();
  for (const entry of explanationJobs.values()) entry.job.cancel();
  chat?.cancelAll();
  localModel.stop();
}

// 특정 창이 파괴될 때 그 창의 작업만 취소한다(main.js의 webContents 'destroyed' 훅에서 호출).
// 창이 사라질 때 호출. 파일 목록도 함께 지운다 — 남겨 두면 다음에 같은 id를 받은 창이
// 남의 파일 경로를 메뉴에 달고 시작한다.
function cancelForWebContents(wcId) {
  windowPapers.delete(wcId);
  windowPdfPaths.delete(wcId);
  explanationJobs.get(wcId)?.job.cancel();
  chat?.cancelForWebContents(wcId);
  for (const [token, entry] of paperTokens) if (entry.wcId === wcId) paperTokens.delete(token);
  jobs.cancel(wcId); summaryJobs.cancel(wcId); memoJobs.cancel(wcId);
  openFiles.clear(wcId);
}

module.exports = {
  registerIpc, allowPath, cancelTranslation, cancelForWebContents, registerOpenInNewWindow,
};
