const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('wcompare', {
  control: {
    ready: () => ipcRenderer.send('control:ready'),
    reply: reply => ipcRenderer.send('control:reply', reply),
    progress: progress => ipcRenderer.send('control:progress', progress),
    onRequest: callback => ipcRenderer.on('control:request', (_event, request) => callback(request)),
  },
  openFileDialog: () => ipcRenderer.invoke('dialog:openFile'),
  readFile: (path) => ipcRenderer.invoke('file:read', path),
  readBytes: (path) => ipcRenderer.invoke('file:readBytes', path),
  occludedPdfText: (path, hash, page) => ipcRenderer.invoke('pdf:occluded-text', path, hash, page),
  confirmReload: () => ipcRenderer.invoke('files:confirm-reload'),
  writeFile: (payload) => ipcRenderer.invoke('file:write', payload),
  lint: (payload) => ipcRenderer.invoke('lint:run', payload),
  pdfContextMenu: (flags) => ipcRenderer.invoke('ui:pdf-context-menu', flags),
  copyText: (text) => ipcRenderer.invoke('clipboard:writeText', text),
  // URL로 PDF 열기: 렌더러는 URL 문자열과 force 여부만 넘긴다 — 다운로드·저장 위치·경로 등록은 전부 main이 한다.
  // force는 "이미 받아 둔 파일을 무시하고 다시 받는다"는 사용자의 명시적 요청(⌥+클릭)이다.
  openPdfUrl: (url, opts) => ipcRenderer.invoke('pdf:open-url', url, opts),
  translatePdf: (payload) => ipcRenderer.invoke('pdf:translate', payload),
  cancelTranslate: () => ipcRenderer.invoke('pdf:translate:cancel'),
  localModel: {
    status: () => ipcRenderer.invoke('local-model:status'),
    prepare: () => ipcRenderer.invoke('local-model:prepare'),
  },
  // 번역본 조회·삭제. 넘기는 것은 언제나 "원본" 경로다 — 지울 파일 경로는 main이 다시 유도한다.
  // 렌더러가 삭제 대상을 지목할 수 있으면 그 순간 임의 파일 삭제가 되기 때문.
  translation: {
    info: (paths) => ipcRenderer.invoke('pdf:translation:info', paths),
    remove: (sourcePath) => ipcRenderer.invoke('pdf:translation:delete', sourcePath),
  },
  // 논문 요약: 본문 텍스트는 렌더러가 뽑아 보낸다(pdf.js가 렌더러에만 있다). 경로는 main이 검문한다.
  summarize: (payload) => ipcRenderer.invoke('pdf:summarize', payload),
  cancelSummarize: () => ipcRenderer.invoke('pdf:summarize:cancel'),
  explanation: {
    // kind 'web'은 예전에 저장한 웹 설명을 읽을 때만 쓴다. 새로 만드는 자료는 논문 해석뿐이다.
    load: (path, kind = 'interpretation') => ipcRenderer.invoke('explanation:load', path, kind),
    hasLegacy: path => ipcRenderer.invoke('explanation:has-legacy', path),
    promptDefaults: () => ipcRenderer.invoke('explanation:prompt-defaults'),
    generate: payload => ipcRenderer.invoke('explanation:generate', payload),
    cancel: () => ipcRenderer.invoke('explanation:cancel'),
    // 보고 있는 자료를 기본 웹 브라우저로 연다. 열 파일과 주소는 main이 정한다.
    openBrowser: (path, kind, savedAt) => ipcRenderer.invoke('explanation:open-browser', path, kind, savedAt),
    onProgress: cb => ipcRenderer.on('explanation:progress', (_event, progress) => cb(progress)),
    onShowSource: cb => ipcRenderer.on('explanation:show-source', (_event, source) => cb(source)),
  },
  // 한눈에. path는 readBytes가 돌려준 PDF 경로다 — 자료의 위치와 종류는 main이 정한다.
  learning: {
    load: path => ipcRenderer.invoke('learning:load', path),
    saveState: (path, state) => ipcRenderer.invoke('learning:save-state', path, state),
    // 동기 호출. pagehide에서만 쓴다.
    flushState: (path, state) => {
      try { return ipcRenderer.sendSync('learning:flush-state', path, state); } catch { return false; }
    },
  },
  paperNotes: {
    load: key => ipcRenderer.invoke('paper-notes:load', key),
    save: (key, patch) => ipcRenderer.invoke('paper-notes:save', key, patch),
  },
  // 프로젝트 채팅. key는 readBytes가 돌려준 paperKey(뜻 없는 토큰)다 — 경로·엔진·모델은 main이 정한다.
  // send는 응답이 끝나면 { messages, engine, model, busy, sessionId, writtenPages? }를 돌려주고, 그동안 onProgress로 { key, detail }이 온다.
  chat: {
    load: key => ipcRenderer.invoke('chat:load', key),
    send: (key, payload) => ipcRenderer.invoke('chat:send', key, payload),
    reset: key => ipcRenderer.invoke('chat:reset', key),
    cancel: key => ipcRenderer.invoke('chat:cancel', key),
    onProgress: cb => ipcRenderer.on('chat:progress', (_event, progress) => cb(progress)),
  },
  summary: {
    load: (path) => ipcRenderer.invoke('summary:load', path),
    save: (path, parts, meta) => ipcRenderer.invoke('summary:save', path, parts, meta),
    // 내장 요약 프롬프트 원문(설정창이 편집 칸의 초기값·'기본값' 버튼에 쓴다). 인자를 받지 않는다 —
    // 사용자가 고친 값은 settings.summaryPrompts로 오가고, 이쪽은 읽기 전용 상수다.
    promptDefaults: () => ipcRenderer.invoke('summary:prompt-defaults'),
    // 요약 내보내기(복사/저장 공통 1단계): parts({overview,sections,flow})와 title/docPath,
    // 담을 범위(scope:'all'|'current', tab)를 넘기면 마크다운 문자열과 제안 파일명을 돌려준다.
    // 순수 계산이라 다이얼로그도 파일 쓰기도 하지 않는다 — 복사는 이 결과의 text를 그대로
    // copyText로 넘기면 되고, 저장은 아래 export로 그대로 넘긴다. mermaid 펜스 감싸기 같은
    // 조립 규칙이 복사/저장에서 서로 어긋나지 않도록 조립은 main 쪽 한 곳에서만 한다.
    exportText: (parts, opts) => ipcRenderer.invoke('summary:export-text', { parts, ...opts }),
    // 요약 저장(2단계): dialog.showSaveDialog로 사용자가 고른 위치에만 쓴다 — 렌더러는 텍스트와
    // "기본 파일명 힌트"만 넘기고 실제 경로는 만들지 않는다. 취소하면 null.
    exportSave: (text, defaultFileName) => ipcRenderer.invoke('summary:export', { text, defaultFileName }),
  },
  study: {
    // 학습 노트를 Word로 내보낸다. data: { title, source, notes: {general, review, pages}, summary: {overview, narrative, sections} }.
    // 저장 위치는 main의 저장 창에서만 정한다. -> { canceled: true } | { canceled: false, path }. 실패는 throw.
    exportWord: (data) => ipcRenderer.invoke('study:export-word', data),
  },
  onTranslateProgress: (cb) => ipcRenderer.on('pdf:translate:progress', (_e, d) => cb(d)),
  // 드롭된 File에서 OS 경로 추출 (최신 Electron은 File.path 제거 → webUtils 사용)
  getDropPath: (file) => { try { return webUtils.getPathForFile(file); } catch { return file?.path || null; } },
  // 프로젝트: 경로 문자열을 넘기지 않는다 (열기는 main이 dialog, 최근 항목은 id)
  project: {
    reveal: (path) => ipcRenderer.invoke('project:reveal', path),
    open: () => ipcRenderer.invoke('project:open'),
    openRecent: (id) => ipcRenderer.invoke('project:open-recent', id),
    exportArchive: (snapshot, send) => ipcRenderer.invoke('project:export-archive', snapshot, send),
    importArchive: () => ipcRenderer.invoke('project:import-archive'),
    // name(문자열)은 이름 모달에서 받은 프로젝트 이름 — 없으면 needName 신호로 되돌아온다.
    save: (snapshot, name) => ipcRenderer.invoke('project:save', snapshot, name),
    saveAs: (snapshot, name) => ipcRenderer.invoke('project:save-as', snapshot, name),
    recents: () => ipcRenderer.invoke('project:recents'),
    // 최근 목록이 바뀌었다는 신호만 온다(메뉴에서 비움·다른 창에서 열기). 목록은 recents()로 다시 읽는다.
    onRecentsChanged: (cb) => ipcRenderer.on('project:recents-changed', () => cb()),
    // 읽기 상태(보기 상태의 부분 저장). visibleProject는 readBytes/project:load가 돌려준 .wcproj 경로다.
    // 이 창이 연 프로젝트가 아니거나 파일이 사라졌으면 null — 프로젝트를 새로 만들지 않는다.
    readState: (visibleProject) => ipcRenderer.invoke('project:read-state', visibleProject),
    updateState: (visibleProject, patch) => ipcRenderer.invoke('project:update-state', visibleProject, patch),
    // 동기 호출. pagehide·창 닫기에서만 쓴다.
    flushState: (visibleProject, patch) => {
      try { return ipcRenderer.sendSync('project:flush-state', visibleProject, patch); } catch { return null; }
    },
    openVideo: (url) => ipcRenderer.invoke('project:open-video', url),
  },
  // 프로젝트 탭. 경로는 project:load·readBytes가 돌려준 visibleProject(.wcproj 절대경로)만 쓴다 — main이 다시 검문한다.
  tabs: {
    // 동기 호출: 창을 닫는 중에도 마지막 탭 구성이 main에 닿는다. { paths, active }
    save: (session) => { try { ipcRenderer.sendSync('tabs:save', session); } catch { /* 저장 실패가 화면을 막지 않게 */ } },
    // project:load와 같은 payload를 돌려준다(project:load 이벤트는 오지 않는다).
    open: (path) => ipcRenderer.invoke('tabs:open', path),
    // 작업 폴더에서 이름 변경·이동·삭제된 항목: { from, to }(절대경로, 삭제면 to는 null). 폴더면 그 아래 탭도 해당한다.
    onRemap: (cb) => ipcRenderer.on('tabs:remap', (_e, change) => cb(change)),
  },
  // 설정: set으로 넘긴 patch는 main이 키 화이트리스트로 한 번 거른다(보관 폴더는 여기로 못 바꾼다 —
  // pickStorageDir, 즉 main의 dialog를 거쳐야 한다).
  // memo 모드 — 경로는 전부 main이 만든다. 렌더러는 이름과 '이미 연 경로'만 넘긴다.
  onCloseRequested: (cb) => ipcRenderer.on('window:request-close', () => cb()),
  finishClose: (confirmed) => ipcRenderer.invoke('window:finish-close', confirmed),
  focusMode: {
    get: () => ipcRenderer.invoke('focus-mode:get'),
    set: (enabled) => ipcRenderer.invoke('focus-mode:set', enabled),
    onChanged: (cb) => ipcRenderer.on('focus-mode:changed', (_e, state) => cb(state)),
  },
  // 발표 모드. 화면 배치·청중 창은 main(presentation.js)이 맡는다. send의 프레임은 main이 알려진
  // 필드만 걸러 청중 창에 넘긴다 — 발표자 메모는 프레임에 넣어도 전달되지 않는다.
  presentation: {
    displays: () => ipcRenderer.invoke('presentation:displays'),
    start: (options) => ipcRenderer.invoke('presentation:start', { audienceId: options?.audienceId ?? null }),
    stop: () => ipcRenderer.invoke('presentation:stop'),
    send: (frame) => ipcRenderer.send('presentation:send', frame),
    onEnd: (cb) => ipcRenderer.on('presentation:end', (_e, reason) => cb(reason)),
    onCommand: (cb) => ipcRenderer.on('presentation:command', (_e, command) => cb(command)),
  },
  memo: {
    confirmSave: () => ipcRenderer.invoke('memo:confirm-save'),
    list: () => ipcRenderer.invoke('memo:list'),
    create: (name) => ipcRenderer.invoke('memo:new', name),
    translationPath: (srcPath) => ipcRenderer.invoke('memo:translation-path', srcPath),
    translate: (payload) => ipcRenderer.invoke('memo:translate', payload),
    cancelTranslate: () => ipcRenderer.invoke('memo:translate:cancel'),
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (patch) => ipcRenderer.invoke('settings:set', patch),
    pickStorageDir: () => ipcRenderer.invoke('settings:pick-storage-dir'),
  },
  // 작업 폴더(왼쪽 파일 트리). rel은 루트 기준 상대경로('a/b.pdf', 루트는 '')다 — 절대경로는
  // main만 만든다. 폴더 변경과 가져올 원본 선택은 main의 dialog를 거친다.
  workspace: {
    info: () => ipcRenderer.invoke('workspace:info'),
    list: (rel) => ipcRenderer.invoke('workspace:list', rel),
    mkdir: (rel, name) => ipcRenderer.invoke('workspace:mkdir', rel, name),
    // 이 창이 새 프로젝트를 만들 폴더를 알린다(파일을 넘기면 부모 폴더, ''이면 루트). → { rel }
    focus: (rel) => ipcRenderer.invoke('workspace:focus', rel),
    // 트리에서 고른 .wcproj의 구성 파일 목록. → { name, path, files }
    details: (rel) => ipcRenderer.invoke('workspace:details', rel),
    // 그 프로젝트 정보에 지금 표시된 경로(filePath) 하나를 Finder에서 선택해 보여 준다. 다른 경로는 main이 거절한다.
    revealFile: (rel, filePath) => ipcRenderer.invoke('workspace:reveal-file', rel, filePath),
    importPdfs: (rel) => ipcRenderer.invoke('workspace:import', rel),
    // 끌어다 놓은 File들을 그 폴더의 프로젝트로 등록한다. 경로 문자열은 받지 않는다. → { rel, added, reused, failed }
    registerDropped: (rel, files) => ipcRenderer.invoke('workspace:register-dropped', rel, Array.from(files, (file) => {
      try { return webUtils.getPathForFile(file); } catch { return ''; }
    })),
    open: (rel) => ipcRenderer.invoke('workspace:open', rel),
    reveal: (rel) => ipcRenderer.invoke('workspace:reveal', rel),
    // options: { canPaste, count }. → 'open'|'rename'|'cut'|'copy'|'paste'|'duplicate'|'moveTo'|'mkdir'|'import'
    //   |'reveal'|'copied'|'collapseAll'|'trash'|'refresh'|null
    menu: (rel, options = {}) => ipcRenderer.invoke('workspace:menu', rel, options),
    rename: (rel, name) => ipcRenderer.invoke('workspace:rename', rel, name),
    // rel 하나 또는 배열(여러 항목 선택 — 확인 창은 한 번). → boolean
    trash: (rel) => ipcRenderer.invoke('workspace:trash', rel),
    // 작업 폴더 안에서 옮기기(copy=false)·복사. dest는 대상 폴더(''은 루트). → { items: [{ from, to }], errors: [string] }
    transfer: (rels, dest, copy) => ipcRenderer.invoke('workspace:transfer', rels, dest, copy === true),
    pickDir: () => ipcRenderer.invoke('workspace:pick-dir'),
    // 접근이 차단된 현재 작업 폴더를 다시 골라 허용한다(설정은 바뀌지 않는다). → { ok, error?, denied? } | null(취소)
    regrant: () => ipcRenderer.invoke('workspace:regrant'),
    onChanged: (cb) => ipcRenderer.on('workspace:changed', (_e, change) => cb(change)),
  },
  // PDF 기본 앱 조회·지정. 어떤 앱을 앉힐지는 렌더러가 정하지 않는다(main이 자기 번들 ID를 쓴다).
  pdfDefault: {
    get: () => ipcRenderer.invoke('system:pdf-default', { set: false }),
    set: () => ipcRenderer.invoke('system:pdf-default', { set: true }),
  },
  // 실시간 사전: 선택 텍스트를 macOS 사전 앱에서 연다. 문자열 하나만 넘기고(상한 2000자),
  // 영어 단어 검증과 dict:// URL 조립은 main(shortcutDict.js)이 한다.
  dict: {
    lookup: (text) => ipcRenderer.invoke('dict:lookup', typeof text === 'string' ? text.slice(0, 2000) : ''),
  },
  // 번역 AI 모델 목록: agy CLI("agy models")를 실행해 설정에 저장하고 목록을 돌려준다.
  models: {
    refresh: () => ipcRenderer.invoke('models:refresh'),
  },
  codex: {
    models: () => ipcRenderer.invoke('codex:models'),
  },
  // PDF 마커 자동 영속화: 경로별 마커 저장/복원. path는 openPdf가 받은 정규화 절대경로.
  markers: {
    save: (path, markers) => ipcRenderer.invoke('markers:save', path, markers),
    load: (path) => ipcRenderer.invoke('markers:load', path),
    align: (path, marker, selection) => ipcRenderer.invoke('markers:align', path, marker, selection),
    attachPair: (path, id, match) => ipcRenderer.invoke('markers:attach-pair', path, id, match),
    unlink: (path, id) => ipcRenderer.invoke('markers:unlink', path, id),
    onPairChange: cb => ipcRenderer.on('markers:changed-pair', (_e, change) => cb(change)),
  },
  // Finder에서 연 파일 (PDF 기본 앱). 경로는 main이 허용목록에 등록한 뒤 보내 준다.
  onOpenFiles: (cb) => ipcRenderer.on('open-files', (_e, paths) => cb(paths)),
  // 양쪽 pane이 다 찼을 때 남은 파일을 새 창에 띄워 달라고 청한다(main이 경로를 재검문).
  openInNewWindow: (paths) => ipcRenderer.invoke('window:open-files', paths),
  setOpenFiles: (entries, pdfPaths) => ipcRenderer.invoke('window:set-open-files', entries, pdfPaths),
  onProjectLoad: (cb) => ipcRenderer.on('project:load', (_e, p) => cb(p)),
  // 최근 파일: 메뉴 클릭 시 main이 allowlist에 등록한 경로를 보낸다
  onOpenRecentFile: (cb) => ipcRenderer.on('menu:open-recent-file', (_e, p) => cb(p)),
  // 이벤트: 콜백 래핑 — IpcRendererEvent를 렌더러로 넘기지 않는다
  onOpenPair: (cb) => ipcRenderer.on('open-pair', (_e, data) => cb(data)),
  onMenu: (cb) => {
    const channels = [
      'menu:open-left', 'menu:open-right', 'menu:reload-files', 'menu:close-left', 'menu:close-right', 'menu:save',
      'menu:project-save', 'menu:project-save-as', 'menu:project-reveal',
      'menu:project-export-archive', 'menu:project-import-archive', 'menu:project-send-archive',
      'menu:next-diff', 'menu:prev-diff', 'menu:toggle-ws', 'menu:toggle-vim', 'menu:toggle-theme',
      'menu:toggle-night', 'menu:toggle-dict', 'menu:settings',
      'menu:layout-original', 'menu:scroll-continuous', 'menu:scroll-page', 'menu:layout-compare', 'menu:layout-interpret', 'menu:layout-learn', 'menu:toggle-summary',
    ];
    channels.forEach((ch) => ipcRenderer.on(ch, () => cb(ch)));
  },
});
