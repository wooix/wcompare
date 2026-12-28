// src/main/presentation.js — 발표 모드의 창·디스플레이 관리.
//
// 발표자 화면은 문서 창(owner) 안의 오버레이이고, 청중 화면은 슬라이드와 필기만 그리는 별도 창이다.
// 여기서는 (1) 디스플레이 선택과 전체 화면 배치, (2) owner → 청중 창으로 가는 프레임의 검증·중계,
// (3) 청중 창 → owner로 가는 탐색 명령 중계, (4) 종료 시 원래 창 상태 복원을 맡는다.
//
// 보안 원칙: 프레임은 발표를 시작한 그 문서 창의 webContents에서만, 명령은 그 발표의 청중 창에서만
// 받는다. 프레임은 알려진 필드만 새 객체로 옮겨 담으므로 발표자 메모 같은 값은 청중 창에 닿지 않는다.
// electron은 주입받는다(테스트는 가짜 창·screen·ipcMain을 넣는다).
const path = require('node:path');

const AUDIENCE_URL = 'app://bundle/audience.html';
const AUDIENCE_PRELOAD = path.join(__dirname, '..', '..', 'dist', 'preload', 'audience.js');
const COMMANDS = new Set(['next', 'prev', 'first', 'last', 'black', 'white', 'exit']);

const MAX_IMAGE_LENGTH = 32 * 1024 * 1024; // data URL 글자 수
const MAX_STROKES = 500;
const MAX_POINTS = 100000; // 모든 획의 점 합계
const MAX_ZOOM = 8;
const IMAGE_RE = /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/;
const COLOR_RE = /^(?:#[0-9a-f]{3,8}|rgba?\([\d\s.,%/]{1,40}\))$/i;
const DEFAULT_COLOR = '#ff3b30';
const DEFAULT_WIDTH = 0.004;

const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function unitPoint(value) {
  if (!Array.isArray(value) || value.length !== 2 || !finite(value[0]) || !finite(value[1])) return null;
  return [clamp(value[0], 0, 1), clamp(value[1], 0, 1)];
}

function sanitizeStrokes(raw) {
  const strokes = [];
  // 예산은 "훑어본 항목 수"다: 잘못된 점도 센다. 통과한 점만 세면 쓰레기 점으로 무한정 일을 시킬 수 있다.
  let budget = MAX_POINTS;
  const count = Math.min(raw.length, MAX_STROKES);
  for (let i = 0; i < count && budget > 0; i++) {
    const stroke = raw[i];
    if (!stroke || typeof stroke !== 'object' || !Array.isArray(stroke.points)) continue;
    const scan = Math.min(stroke.points.length, budget);
    budget -= scan;
    const points = [];
    for (let j = 0; j < scan; j++) {
      const clean = unitPoint(stroke.points[j]);
      if (clean) points.push(clean);
    }
    if (!points.length) continue;
    const clean = {
      color: typeof stroke.color === 'string' && COLOR_RE.test(stroke.color) ? stroke.color : DEFAULT_COLOR,
      width: finite(stroke.width) ? clamp(stroke.width, 0.0005, 0.2) : DEFAULT_WIDTH,
      points,
    };
    if (stroke.highlighter === true) clean.highlighter = true;
    strokes.push(clean);
  }
  return strokes;
}

// 렌더러가 보낸 프레임에서 계약에 있는 필드만 검증해 새 객체로 돌려준다. 쓸 것이 없으면 null.
function sanitizeFrame(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const frame = {};
  if (typeof raw.image === 'string' && raw.image.length <= MAX_IMAGE_LENGTH && IMAGE_RE.test(raw.image)) {
    frame.image = raw.image;
  }
  if (Array.isArray(raw.strokes)) frame.strokes = sanitizeStrokes(raw.strokes);
  if (has(raw, 'pointer')) {
    if (raw.pointer === null) frame.pointer = null;
    else { const point = unitPoint(raw.pointer); if (point) frame.pointer = point; }
  }
  if (has(raw, 'blank') && (raw.blank === null || raw.blank === 'black' || raw.blank === 'white')) {
    frame.blank = raw.blank;
  }
  if (finite(raw.zoom)) frame.zoom = clamp(raw.zoom, 1, MAX_ZOOM);
  const center = unitPoint(raw.center);
  if (center) frame.center = center;
  return Object.keys(frame).length ? frame : null;
}

function listDisplays(displays) {
  return displays.map((display, index) => ({
    id: display.id,
    label: (typeof display.label === 'string' && display.label.trim())
      || (display.internal ? '내장 디스플레이' : `디스플레이 ${index + 1}`),
    width: display.bounds.width,
    height: display.bounds.height,
  }));
}

// 청중·발표자 디스플레이를 정한다. 청중용으로 고른 화면에 문서 창이 있으면 발표자 화면이 다른 화면으로
// 옮겨 간다(주 디스플레이 우선). 화면이 하나뿐이면 단일 화면 발표가 된다 — allowSameDisplay는 창을
// 숨겨 띄우는 테스트에서만 쓴다.
function planPlacement({ displays, ownerDisplayId, audienceId, primaryId, allowSameDisplay = false }) {
  const owner = displays.find(display => display.id === ownerDisplayId) || displays[0] || null;
  const single = { dual: false, audience: null, presenter: owner };
  const audience = audienceId == null ? null : displays.find(display => display.id === audienceId);
  if (!audience || !owner) return single;
  if (audience.id !== owner.id) return { dual: true, audience, presenter: owner };
  const others = displays.filter(display => display.id !== audience.id);
  const other = others.find(display => display.id === primaryId) || others[0];
  if (other) return { dual: true, audience, presenter: other };
  return allowSameDisplay ? { dual: true, audience, presenter: owner } : single;
}

function createPresentation({
  BrowserWindow, screen, ipcMain,
  platform = process.platform, env = process.env,
  audienceUrl = AUDIENCE_URL, audiencePreload = AUDIENCE_PRELOAD,
  fullscreenTimeoutMs = 3000,
}) {
  // 숨긴 창(e2e)에는 전체 화면·표시·포커스를 걸지 않는다 — 걸면 사용자 화면으로 튀어나온다.
  const hidden = !!env.WCOMPARE_HIDE_WINDOW;
  let session = null; // 발표는 앱 전체에서 한 번에 하나
  let restoring = null; // 끝난 발표의 창 복원이 아직 진행 중이면 그 Promise(비동기 전체 화면 해제)

  const gone = target => !target || target.isDestroyed();
  const listen = (s, emitter, event, handler) => {
    emitter.on(event, handler);
    s.cleanup.push(() => emitter.removeListener(event, handler));
  };

  function documentWindow(event) {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (gone(win) || win._wcompareDocument !== true) throw new Error('잘못된 발표 요청입니다.');
    return win;
  }

  const leaveFullScreen = win => new Promise(resolve => {
    const done = () => { clearTimeout(timer); win.removeListener('leave-full-screen', done); resolve(); };
    const timer = setTimeout(done, fullscreenTimeoutMs);
    win.once('leave-full-screen', done);
    win.setFullScreen(false);
  });

  // 발표자 화면(문서 창)을 display 전체로 펼친다. macOS는 simple fullscreen을 쓴다: 네이티브 전체 화면은
  // 새 Space를 만들어서, '디스플레이마다 별도 Space'가 꺼져 있으면 청중 화면이 검게 가려진다.
  async function coverDisplay(s, display) {
    const win = s.owner;
    const moving = display.id !== s.ownerDisplayId;
    if (win.isFullScreen()) {
      // 이미 전체 화면이고 옮길 필요가 없으면 그대로 둔다. macOS 듀얼만 예외(위 Space 문제).
      if (!moving && !(platform === 'darwin' && s.dual)) return;
      await leaveFullScreen(win);
      if (s.ended || win.isDestroyed()) return;
      // 못 풀었으면 멈춘다: 그대로 가면 발표자 화면(메모 포함)이 엉뚱한 모니터에 뜬다.
      if (win.isFullScreen()) throw new Error('창의 전체 화면을 해제하지 못했습니다.');
      s.leftFullScreen = true;
    }
    if (win.isMinimized()) win.restore();
    if (moving) {
      if (win.isMaximized()) win.unmaximize();
      s.moved = true;
      win.setBounds(display.workArea || display.bounds);
      // 실제로 그 화면에 가 있는지 확인한다. 확인되지 않으면 발표자 화면을 펼치지 않는다.
      if (screen.getDisplayMatching(win.getBounds())?.id !== display.id) {
        throw new Error('발표자 화면을 선택한 디스플레이로 옮기지 못했습니다.');
      }
    }
    if (platform === 'darwin') { win.setSimpleFullScreen(true); s.simple = true; }
    else { win.setFullScreen(true); s.native = true; }
  }

  // 원래 창 상태로 되돌린다. 네이티브 전체 화면 해제가 비동기인 플랫폼(Linux 등)에서는 해제가 끝난 뒤에
  // 크기·최대화를 적용해야 먹는다 — 그때는 복원이 끝나면 풀리는 Promise를 돌려준다.
  function restoreOwner(s) {
    const win = s.owner;
    if (win.isDestroyed()) return null;
    const settle = () => {
      if (win.isDestroyed()) return;
      if (s.simple || s.native || s.moved || s.leftFullScreen) {
        win.setBounds(s.saved.bounds);
        if (s.saved.maximized) win.maximize();
        if (s.leftFullScreen) win.setFullScreen(true);
      }
      if (hidden || !s.saved.focused) return;
      const target = s.saved.focused.isDestroyed() ? win : s.saved.focused;
      target.focus();
    };
    if (s.simple) win.setSimpleFullScreen(false);
    if (s.native && win.isFullScreen()) {
      const left = leaveFullScreen(win);
      if (win.isFullScreen()) return left.then(() => { try { settle(); } catch { /* 복원 실패는 무시 */ } });
    }
    settle();
    return null;
  }

  // reason이 있으면 "예상 밖 종료"로 owner 렌더러에 알린다(stop()이 부른 정상 종료는 null).
  function finish(s, reason) {
    if (!s || s.ended) return;
    s.ended = true;
    if (session === s) session = null;
    for (const off of s.cleanup.splice(0)) { try { off(); } catch { /* 이미 파괴된 창 */ } }
    try { if (!gone(s.audience)) s.audience.destroy(); } catch { /* 무시 */ }
    try {
      const pending = restoreOwner(s);
      if (pending) {
        restoring = pending;
        pending.then(() => { if (restoring === pending) restoring = null; });
      }
    } catch { /* 복원 실패가 종료를 막지 않게 한다 */ }
    try { if (reason && !gone(s.contents)) s.contents.send('presentation:end', reason); } catch { /* 무시 */ }
  }

  function watchOwner(s) {
    listen(s, s.owner, 'closed', () => finish(s, null));
    listen(s, s.contents, 'render-process-gone', () => finish(s, 'crash'));
    // 새로 고침·이동이면 렌더러의 발표 상태가 사라진다.
    listen(s, s.contents, 'did-start-navigation', (details, _url, inPlace, mainFrame) => {
      const isMain = details?.isMainFrame ?? mainFrame;
      const sameDocument = details?.isSameDocument ?? inPlace;
      if (isMain && !sameDocument) finish(s, 'reload');
    });
    // 우리가 건 네이티브 전체 화면을 사용자가 풀면(Esc·창 조작) 발표도 끝난다.
    listen(s, s.owner, 'leave-full-screen', () => { if (s.native) finish(s, 'escape'); });
  }

  async function openAudience(s, display) {
    const win = new BrowserWindow({
      ...display.bounds,
      show: false, frame: false, backgroundColor: '#000000', hasShadow: false,
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: platform !== 'darwin',
      skipTaskbar: true, enableLargerThanScreen: true, title: '발표',
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: audiencePreload },
    });
    // 문서 창이 아니다: 메뉴의 "창 하나뿐이면 그 창" 추정과 MCP 제어 대상에서 빠진다.
    win._wcompareFocusOverlay = true;
    win._wcomparePresentationAudience = true;
    s.audience = win;
    s.audienceDisplayId = display.id;
    win.webContents.setVisualZoomLevelLimits(1, 1);
    win.on('closed', () => finish(s, 'audience-closed'));
    win.webContents.on('render-process-gone', () => finish(s, 'audience-crash'));
    win.webContents.on('did-finish-load', () => {
      s.audienceReady = true;
      if (Object.keys(s.state).length) win.webContents.send('presentation:frame', s.state);
    });
    // 청중 창이 포커스를 쥐면 앱 메뉴·단축키가 그 창을 향한다. 곧바로 발표자 창에 돌려준다.
    if (!hidden) win.on('focus', () => setImmediate(() => {
      if (!s.ended && !s.owner.isDestroyed()) s.owner.focus();
    }));
    await win.loadURL(audienceUrl);
    if (s.ended || win.isDestroyed()) return;
    // macOS: 테두리 없는 창을 메뉴 막대보다 높은 레벨로 올려 화면 전체를 덮는다(Space를 만들지 않는다).
    win.setAlwaysOnTop(true, 'screen-saver');
    if (hidden) return;
    win.showInactive();
    if (platform === 'darwin') win.setBounds(display.bounds);
    else win.setFullScreen(true);
  }

  async function start(event, options) {
    const owner = documentWindow(event);
    if (session) {
      if (session.owner !== owner) throw new Error('다른 창에서 이미 발표 중입니다.');
      finish(session, null);
    }
    // 직전 발표의 창 복원이 아직 끝나지 않았으면 기다린다 — 복원 중인 창 상태를 "원래 상태"로 저장하면 안 된다.
    if (restoring) {
      await restoring;
      if (owner.isDestroyed()) throw new Error('잘못된 발표 요청입니다.');
      if (session) throw new Error('이미 발표를 시작하는 중입니다.');
    }
    const requested = options && typeof options === 'object' ? options.audienceId : null;
    const displays = screen.getAllDisplays();
    const ownerDisplay = screen.getDisplayMatching(owner.getBounds());
    const plan = planPlacement({
      displays,
      ownerDisplayId: ownerDisplay.id,
      audienceId: finite(requested) ? requested : null,
      primaryId: screen.getPrimaryDisplay().id,
      allowSameDisplay: hidden,
    });
    const s = session = {
      owner, contents: owner.webContents, dual: plan.dual,
      ownerDisplayId: ownerDisplay.id, presenterDisplayId: plan.presenter.id,
      audience: null, audienceDisplayId: null, audienceReady: false,
      state: {}, cleanup: [], ended: false,
      simple: false, native: false, moved: false, leftFullScreen: false,
      saved: {
        bounds: owner.getNormalBounds ? owner.getNormalBounds() : owner.getBounds(),
        maximized: owner.isMaximized(),
        focused: BrowserWindow.getFocusedWindow(),
      },
    };
    watchOwner(s);
    try {
      if (plan.dual) await openAudience(s, plan.audience);
      if (!s.ended && !hidden) {
        await coverDisplay(s, plan.presenter);
        if (!s.ended) owner.focus();
      }
    } catch (error) {
      finish(s, null);
      throw new Error('발표 화면을 열지 못했습니다: ' + (error?.message || error));
    }
    if (s.ended) throw new Error('발표가 시작되기 전에 종료되었습니다.');
    return { dual: plan.dual };
  }

  ipcMain.handle('presentation:displays', event => {
    const owner = documentWindow(event);
    return {
      current: screen.getDisplayMatching(owner.getBounds()).id,
      displays: listDisplays(screen.getAllDisplays()),
    };
  });
  ipcMain.handle('presentation:start', start);
  ipcMain.handle('presentation:stop', event => {
    if (session && event.sender === session.contents) finish(session, null);
  });
  ipcMain.on('presentation:send', (event, raw) => {
    const s = session;
    if (!s || !s.dual || event.sender !== s.contents) return;
    const frame = sanitizeFrame(raw);
    if (!frame) return;
    s.state = { ...s.state, ...frame }; // 청중 창이 아직 뜨는 중이면 다 뜬 뒤 합친 상태를 보낸다
    if (s.audienceReady && !gone(s.audience)) s.audience.webContents.send('presentation:frame', frame);
  });
  ipcMain.on('presentation:command', (event, command) => {
    const s = session;
    if (!s || gone(s.audience) || event.sender !== s.audience.webContents) return;
    if (typeof command !== 'string' || !COMMANDS.has(command) || gone(s.contents)) return;
    s.contents.send('presentation:command', command);
  });

  // 발표에 쓰는 화면이 뽑히면 끝낸다. 해상도·배치만 바뀌면 청중 창을 다시 맞춘다.
  screen.on('display-removed', (_event, display) => {
    const s = session;
    if (!s || !display) return;
    if (display.id === s.audienceDisplayId || (!hidden && display.id === s.presenterDisplayId)) finish(s, 'display');
  });
  screen.on('display-metrics-changed', (_event, display) => {
    const s = session;
    if (!s || hidden || platform !== 'darwin' || gone(s.audience) || display?.id !== s.audienceDisplayId) return;
    s.audience.setBounds(display.bounds);
  });

  return {
    active: () => !!session,
    stop: () => finish(session, 'stopped'),
  };
}

module.exports = {
  createPresentation, sanitizeFrame, listDisplays, planPlacement,
  AUDIENCE_URL, COMMANDS, MAX_IMAGE_LENGTH, MAX_STROKES, MAX_POINTS,
};
