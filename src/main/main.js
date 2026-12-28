const { app, BrowserWindow, dialog, shell, ipcMain, screen } = require('electron');
const { parsePair, isMcpBridgeLaunch, isProjectPath } = require('./cli');

if (app.isPackaged && isMcpBridgeLaunch(process.argv, app.getAppPath())) {
  console.error('wcompare MCP must be started with Node.js. Run npm run mcp:register again.');
  app.exit(1);
  return;
}

const path = require('node:path');
const { registerScheme, handleScheme, APP_ORIGIN } = require('./scheme');
const {
  registerIpc, cancelTranslation, cancelForWebContents, registerOpenInNewWindow,
} = require('./ipc');
const { allowPath } = require('./allowlist');
const { applyMenu, setHandlers, noteFocus } = require('./menu');
const project = require('./project');
const { windowTitle } = require('./version');
const { createFocusMode } = require('./focusMode');

let focusMode;
let tabSessions; // 창별 프로젝트 탭 세션(whenReady에서 만든다)
let quitRequested = false;
const closeApproved = new WeakSet();
const closePending = new WeakSet();
app.on('before-quit', () => { quitRequested = true; });
ipcMain.handle('window:finish-close', (event, confirmed) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  closePending.delete(win);
  if (confirmed !== true) { quitRequested = false; return; }
  closeApproved.add(win);
  setImmediate(() => {
    if (!win || win.isDestroyed()) return;
    if (quitRequested) app.quit(); else win.close();
  });
});
app.enableSandbox();
registerScheme();

// pair는 이 창이 처음 로드할 좌/우 파일. 최초 창만 CLI 인자를 받고, New Window·activate는 빈 pair.
// pair.tabs({ paths, active })는 인자 없는 일반 실행에서 지난 탭을 되살릴 때만 main이 넣는다.
function createWindow(pair = { left: null, right: null }) {
  const win = new BrowserWindow({
    width: 1280, height: 800,
    // index.html에 <title>이 없어야 이 값이 유지된다. 문서 제목이 있으면 Electron이
    // 그것으로 덮어쓰므로, 제목은 여기 한 곳에서만 정한다.
    title: windowTitle(),
    // e2e가 돌 때마다 창이 사용자 화면 위로 튀어나와 작업을 방해한다.
    // 숨긴 창도 레이아웃·렌더 경로는 그대로라 크기 측정과 스크린샷이 보이는 창과 동일하게 나온다
    // (실측 확인). WCOMPARE_TRANSPAPER·WCOMPARE_DICT_FAKE와 같은 계열의 테스트 심이다.
    show: !process.env.WCOMPARE_HIDE_WINDOW,
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: path.join(__dirname, '..', '..', 'dist', 'preload', 'preload.js'),
    },
  });
  focusMode.registerWindow(win);
  let rendererReady = false;
  win.webContents.on('did-finish-load', () => { rendererReady = true; });
  win.webContents.on('render-process-gone', () => { rendererReady = false; });
  win.on('close', event => {
    if (!rendererReady || closeApproved.has(win)) return;
    event.preventDefault();
    if (closePending.has(win)) return;
    closePending.add(win);
    win.webContents.send('window:request-close');
  });
  win.loadURL(APP_ORIGIN + 'index.html');
  // 핀치/비주얼 줌 잠금 — 렌더러의 Ctrl+휠/단축키 PDF 줌과 충돌하는 페이지 전체 줌 방지.
  win.webContents.setVisualZoomLevelLimits(1, 1);
  win.webContents.once('did-finish-load', () => {
    if (pair.left) allowPath(pair.left);
    if (pair.right) allowPath(pair.right);
    win.webContents.send('open-pair', pair);
  });
  // 창이 닫히면 그 창의 번역만 취소하고, 그 창의 현재 프로젝트 항목도 정리한다
  // (다른 창의 진행 중 번역·현재 프로젝트는 건드리지 않는다).
  const wc = win.webContents;
  const wcId = wc.id; // 파괴된 뒤에는 읽을 수 없다
  if (pair.tabs) tabSessions?.assign(wcId, pair.tabs);
  wc.on('destroyed', () => { cancelForWebContents(wcId); project.forget(wcId); tabSessions?.close(wcId); });
  return win;
}

// ===== Finder에서 연 파일 =====
// macOS는 Finder로 연 파일을 argv가 아니라 'open-file' 이벤트로 알려 준다. 이 핸들러가 없으면
// 기본 앱으로 지정해도 창만 뜨고 문서는 열리지 않는다.
// whenReady() '밖'에 등록해야 한다 — 파일 더블클릭으로 앱을 처음 띄우면 준비되기 전에 도착한다.
// (Info.plist의 CFBundleDocumentTypes 선언은 scripts/pack-mac.mjs에 있다. 둘 다 있어야 동작한다.)
const pendingFiles = [];
let flushTimer = null;
let importProjectArchive;
let archiveQueue = Promise.resolve();

function showProjectError(error) {
  dialog.showErrorBox('프로젝트를 열 수 없습니다', error.message || String(error));
}

// 파일·프로젝트를 받을 창. 포커스된 창이 문서 창이 아니면(발표 청중 창) 문서 창으로 돌린다.
function documentTarget() {
  const focused = BrowserWindow.getFocusedWindow();
  return focused?._wcompareDocument ? focused : focusMode.documentWindows()[0];
}

function routeProjectArchives(files) {
  if (!files.length) return archiveQueue;
  for (const file of new Set(files)) {
    archiveQueue = archiveQueue
      .then(() => importProjectArchive(documentTarget(), file))
      .catch(showProjectError);
  }
  return archiveQueue;
}

// 프로젝트(.wcproj 파일·폴더)는 pane의 문서가 아니다. 새 창에서 프로젝트로 연다
// (project:load는 창이 다 뜬 뒤에 전달된다 — project.js의 sendWhenReady).
function openProjects(files) {
  for (const file of new Set(files)) {
    try { project.loadFrom(createWindow(), file); } catch (error) { showProjectError(error); }
  }
}

function routeOpenFiles(files) {
  const paths = files.map((f) => allowPath(f)); // 경로를 허용목록에 등록하는 주체는 언제나 main
  files.forEach((f) => require('./recentFiles').record(f));
  const win = documentTarget();
  if (!win) { createWindow({ left: paths[0] || null, right: paths[1] || null }); return; }
  // 어느 pane이 비었는지는 렌더러만 안다. 자리 배치는 렌더러에 맡기고, 자리가 없으면
  // 렌더러가 window:open-files로 되물어 새 창을 받는다.
  win.webContents.send('open-files', paths);
  if (win.isMinimized()) win.restore();
  win.focus();
}

function flushPendingFiles() {
  if (!importProjectArchive || !pendingFiles.length) return;
  const files = pendingFiles.splice(0);
  const documents = files.filter(file => !project.isArchive(file) && !isProjectPath(file));
  if (documents.length) routeOpenFiles(documents);
  openProjects(files.filter(isProjectPath));
  return routeProjectArchives(files.filter(project.isArchive));
}

app.on('open-file', (event, filePath) => {
  event.preventDefault(); // 없으면 macOS 기본 처리로 넘어간다
  pendingFiles.push(filePath);
  // Finder에서 두 개를 한꺼번에 열면 이벤트가 연달아 온다. 한 틱 모아 좌/우로 나란히 띄운다
  // — 이 앱의 본래 쓰임새가 대조이기 때문.
  clearTimeout(flushTimer);
  flushTimer = setTimeout(flushPendingFiles, 50);
});

app.on('web-contents-created', (_e, contents) => {
  const showReaderSource = url => {
    const source = require('./explanationProtocol').sourceForReaderUrl(url);
    if (source) contents.send('explanation:show-source', source);
    return !!source;
  };
  contents.on('will-navigate', (e) => e.preventDefault());
  contents.on('will-frame-navigate', (event) => {
    if (showReaderSource(event.url)) { event.preventDefault(); return; }
    if (event.isMainFrame || event.url.startsWith('paper:')) return;
    event.preventDefault();
    if (/^https?:\/\//.test(event.url)) shell.openExternal(event.url);
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (showReaderSource(url)) return { action: 'deny' };
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
});

app.whenReady().then(() => {
  // Complete legacy storage conversion before any window can open an old file.
  const { storageDir, workspaceDir } = require('./settings').get();
  try {
    const root = require('./workspace').openRoot(workspaceDir);
    const migrated = require('./stashMigration').migrateProjects(storageDir, root);
    for (const file of migrated.paths) project.rememberPaper(file);
  } catch (error) {
    dialog.showErrorBox('작업 폴더를 준비하지 못했습니다', error.message + '\n설정에서 작업 폴더를 확인해 주세요.');
  }
  const firstPair = parsePair(process.argv, app.isPackaged);
  focusMode = createFocusMode({ app, BrowserWindow, screen, ipcMain });
  require('./presentation').createPresentation({ BrowserWindow, screen, ipcMain });
  handleScheme();
  tabSessions = require('./tabSessions').createTabSessions({
    file: path.join(app.getPath('userData'), 'project-tabs.json'),
    workspace: () => {
      const dir = require('./settings').get().workspaceDir;
      if (!dir) return null;
      try { return require('node:fs').realpathSync.native(dir); } catch { return path.resolve(dir); }
    },
    quitting: () => quitRequested,
  });
  importProjectArchive = registerIpc({ createWindow, tabSessions });
  const control = require('./controlServer').createControlServer({
    app, BrowserWindow, ipcMain, createWindow,
    settings: require('./settings'),
    download: (url, { refresh }) => require('./pdfDownload').downloadPdf(url, {
      dir: require('./settings').dirFor('downloads'), force: refresh,
      fetch: (address, options) => require('electron').net.fetch(address, { ...options, signal: AbortSignal.timeout(45000) }),
    }),
    registerFile: p => { const real = allowPath(p); require('./recentFiles').record(real); return real; },
  });
  control.start().catch(error => console.error('wcompare MCP:', error.message));
  // 최근 목록이 바뀌면 메뉴를 다시 세팅하고, 문서 창(빈 화면의 최근 프로젝트 목록)에도 알린다.
  // 내용은 보내지 않는다 — 렌더러가 project:recents로 id·이름만 다시 읽는다.
  project.setOnChange(() => {
    applyMenu();
    for (const win of focusMode.documentWindows()) win.webContents.send('project:recents-changed');
  });
  require('./recentFiles').setOnChange(applyMenu);
  require('./openFiles').setOnChange(applyMenu);
  // 메뉴는 앱에 하나뿐이라 '포커스된 창의 파일'을 보여주려면 창이 바뀔 때 다시 그려야 한다.
  // 발표 청중 창은 문서 창이 아니므로 메뉴의 '마지막으로 포커스된 창'이 되지 않는다.
  app.on('browser-window-focus', (_e, win) => { if (win?._wcompareDocument) { noteFocus(win); applyMenu(); } });
  setHandlers({
    newWindow: () => createWindow(),
    openProject: win => project.open(win, importProjectArchive).catch(showProjectError),
  });
  applyMenu();
  // 렌더러가 "이 창엔 자리가 없다"고 알려 오면 새 창에 띄운다. 경로는 여기서 다시 검문한다
  // — 렌더러가 임의 경로로 창을 열게 두면 허용목록 원칙이 무너진다.
  registerOpenInNewWindow(createWindow);
  const startupFiles = [...new Set([firstPair.left, firstPair.right, ...pendingFiles.splice(0)].filter(Boolean))];
  const projects = startupFiles.filter(isProjectPath);
  const documents = startupFiles.filter(file => !project.isArchive(file) && !isProjectPath(file));
  const archives = startupFiles.filter(project.isArchive);
  for (let index = 0; index < documents.length; index += 2) {
    createWindow({ left: documents[index], right: documents[index + 1] || null });
  }
  openProjects(projects);
  if (!documents.length && !archives.length && !projects.length) {
    // 인자 없는 일반 실행: 지난번 창마다의 탭을 되살린다(탭은 렌더러가 고른 것만 그때 연다). 없으면 빈 창 하나.
    const sessions = tabSessions.take();
    if (sessions.length) for (const tabs of sessions) createWindow({ left: null, right: null, tabs });
    else createWindow();
  }
  let openingStartupProjects = archives.length > 0;
  if (openingStartupProjects) routeProjectArchives(archives).then(() => {
    openingStartupProjects = false;
    if (focusMode.documentWindows().length === 0) createWindow();
  });
  app.on('activate', () => {
    if (!openingStartupProjects && focusMode.documentWindows().length === 0) createWindow();
  });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
// 번역 중 종료해도 transpaper/agy가 백그라운드에 남지 않게 프로세스 그룹째 정리한다.
app.on('will-quit', () => cancelTranslation());
