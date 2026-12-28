// src/main/videoWindow.js — 영상 링크를 "일반" 구글 크롬 새 창으로 열고, wcompare 창(왼쪽)과 나란히 배치한다.
// 크롬은 사용자의 기본 프로필 그대로(주소창·확장·로그인 유지) 열린다. 쿠키/프로필 파일은 읽지 않으며,
// 앱·키오스크 모드나 원격 디버깅도 쓰지 않는다. URL 은 항상 argv 로만 넘긴다(스크립트에 끼워 넣지 않음).
const childProcess = require('node:child_process');

const CHROME_BUNDLE_ID = 'com.google.Chrome';
const CHROME_APP_NAME = 'Google Chrome';
const MAX_URL_LENGTH = 2048;
const APP_RATIO = 0.55; // PDF(wcompare) 쪽 선호 폭 비율
const CHROME_MIN_WIDTH = 500; // 크롬 일반 창의 최소 폭
const EXEC_TIMEOUT_MS = 20000;
const FULLSCREEN_TIMEOUT_MS = 2500;
const FOCUS_DELAY_MS = 150; // 크롬 activate 가 자리 잡을 시간
const FALLBACK_FOCUS_DELAY_MS = 700; // open 은 크롬 창이 뜨기 전에 끝나므로 조금 더 기다린다

// 새 일반 창 하나만 만들고 그 창의 활성 탭에만 URL 을 넣는다. 기존 창/탭은 건드리지 않는다.
// argv: URL, left, top, right, bottom
const TILE_SCRIPT = `on run argv
  set theUrl to item 1 of argv
  set theBounds to {(item 2 of argv) as integer, (item 3 of argv) as integer, (item 4 of argv) as integer, (item 5 of argv) as integer}
  tell application id "${CHROME_BUNDLE_ID}"
    set newWin to make new window with properties {mode:"normal"}
    set URL of active tab of newWin to theUrl
    set tileState to "tiled"
    try
      set bounds of newWin to theBounds
    on error
      set tileState to "untiled"
    end try
    activate
    return tileState
  end tell
end run`;

function validateVideoUrl(url) {
  if (typeof url !== 'string' || !url.trim()) throw new Error('열 영상 주소가 없습니다.');
  if (url.length > MAX_URL_LENGTH) throw new Error('영상 주소가 너무 깁니다.');
  if (/[\u0000-\u001f\u007f-\u009f]/.test(url)) throw new Error('영상 주소에 허용되지 않는 제어 문자가 있습니다.');
  let parsed;
  try { parsed = new URL(url.trim()); } catch { throw new Error('올바른 영상 주소가 아닙니다.'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('http/https 주소만 열 수 있습니다.');
  if (parsed.username || parsed.password) throw new Error('계정 정보가 포함된 주소는 열 수 없습니다.');
  if (!parsed.hostname) throw new Error('올바른 영상 주소가 아닙니다.');
  if (parsed.href.length > MAX_URL_LENGTH) throw new Error('영상 주소가 너무 깁니다.');
  return parsed.href;
}

// 작업 영역을 좌(wcompare)·우(크롬)로 나눈다. 폭이 모자라면 크롬 창이 오른쪽 끝에 붙어 일부 겹친다.
function computeLayout(workArea, minAppWidth = 0, maxAppWidth = 0) {
  const { x, y, width, height } = workArea;
  let appWidth = Math.round(width * APP_RATIO);
  appWidth = Math.min(appWidth, width - CHROME_MIN_WIDTH);
  appWidth = Math.max(appWidth, minAppWidth || 0);
  if (maxAppWidth > 0) appWidth = Math.min(appWidth, maxAppWidth);
  appWidth = Math.max(1, Math.min(appWidth, width));
  const chromeWidth = Math.min(width, Math.max(width - appWidth, CHROME_MIN_WIDTH));
  return {
    app: { x, y, width: appWidth, height },
    chrome: { x: x + width - chromeWidth, y, width: chromeWidth, height },
  };
}

function run(execFile, file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: EXEC_TIMEOUT_MS }, (err, stdout, stderr) => {
      if (err) { err.stderr = String(stderr || ''); reject(err); } else resolve(String(stdout || ''));
    });
  });
}

function leaveFullScreen(win, timeoutMs) {
  if (typeof win.isSimpleFullScreen === 'function' && win.isSimpleFullScreen()) {
    try { win.setSimpleFullScreen(false); } catch { /* 아래에서 다시 확인 */ }
  }
  if (!win.isFullScreen()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    let timer = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      win.removeListener('leave-full-screen', onLeave);
      resolve(ok);
    };
    const onLeave = () => finish(true);
    win.once('leave-full-screen', onLeave);
    timer = setTimeout(() => finish(!win.isDestroyed() && !win.isFullScreen()), timeoutMs);
    try { win.setFullScreen(false); } catch { finish(false); }
  });
}

async function openInChromeFallback(execFile, url) {
  try {
    await run(execFile, 'open', ['-na', CHROME_APP_NAME, '--args', '--new-window', url]);
  } catch {
    try {
      await run(execFile, 'open', ['-a', CHROME_APP_NAME, url]);
    } catch {
      throw new Error('구글 크롬을 열 수 없습니다. 크롬이 설치되어 있는지 확인하세요.');
    }
  }
}

// 크롬 창이 열린 뒤 wcompare 를 딱 한 번 앞으로 가져온다(항상 위/반복 포커스 없음). 창이 사라졌으면 건너뛴다.
async function refocusApp(win, deps, delayMs) {
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  try {
    if (!win || win.isDestroyed()) return;
    const app = deps.app || require('electron').app; // 테스트에서 electron 없이 불러올 수 있게 지연 로드
    app.focus({ steal: true });
    win.focus();
  } catch { /* 포커스 실패는 영상 열기 결과에 영향을 주지 않는다 */ }
}

async function openVideo(win, url, deps = {}) {
  const platform = deps.platform || process.platform;
  const execFile = deps.execFile || childProcess.execFile;
  const safeUrl = validateVideoUrl(url);
  if (platform !== 'darwin') throw new Error('영상 창 나란히 열기는 macOS에서만 지원합니다.');
  if (!win || win.isDestroyed()) throw new Error('영상을 열 wcompare 창을 찾을 수 없습니다.');

  const windowed = await leaveFullScreen(win, deps.fullscreenTimeoutMs ?? FULLSCREEN_TIMEOUT_MS);
  if (win.isDestroyed()) throw new Error('영상을 열 wcompare 창을 찾을 수 없습니다.');

  const screen = deps.screen || require('electron').screen; // 테스트에서 electron 없이 불러올 수 있게 지연 로드
  const { workArea } = screen.getDisplayMatching(win.getBounds());
  const [minWidth = 0] = win.getMinimumSize ? win.getMinimumSize() : [];
  const [maxWidth = 0] = win.getMaximumSize ? win.getMaximumSize() : [];
  const layout = computeLayout(workArea, minWidth, maxWidth);
  const c = layout.chrome;

  let state;
  try {
    const out = await run(execFile, 'osascript', [
      '-e', TILE_SCRIPT, safeUrl,
      String(c.x), String(c.y), String(c.x + c.width), String(c.y + c.height),
    ]);
    state = out.trim();
  } catch (err) {
    await openInChromeFallback(execFile, safeUrl);
    const denied = /-1743|not authori[sz]ed/i.test(`${err.message} ${err.stderr || ''}`);
    await refocusApp(win, deps, deps.fallbackFocusDelayMs ?? FALLBACK_FOCUS_DELAY_MS);
    return {
      ok: true,
      tiled: false,
      message: denied
        ? '크롬에서 영상을 열었지만 창을 나란히 배치하지 못했습니다. 시스템 설정 > 개인정보 보호 및 보안 > 자동화에서 wcompare의 Google Chrome 제어를 허용하세요.'
        : '크롬에서 영상을 열었지만 창을 나란히 배치하지 못했습니다.',
    };
  }

  const focusDelayMs = deps.focusDelayMs ?? FOCUS_DELAY_MS;
  if (state !== 'tiled') {
    await refocusApp(win, deps, focusDelayMs);
    return { ok: true, tiled: false, message: '크롬 새 창에서 영상을 열었지만 창 크기를 조정하지 못했습니다.' };
  }
  if (!windowed) {
    await refocusApp(win, deps, focusDelayMs);
    return { ok: true, tiled: false, message: '크롬 새 창에서 영상을 열었지만 전체 화면을 해제하지 못해 나란히 배치하지 못했습니다.' };
  }
  if (win.isDestroyed()) return { ok: true, tiled: false, message: '크롬 새 창에서 영상을 열었습니다.' };
  if (win.isMinimized()) win.restore();
  if (win.isMaximized()) win.unmaximize();
  win.setBounds(layout.app);
  await refocusApp(win, deps, focusDelayMs);
  return { ok: true, tiled: true };
}

module.exports = { openVideo, validateVideoUrl, computeLayout, TILE_SCRIPT, MAX_URL_LENGTH, CHROME_MIN_WIDTH };
