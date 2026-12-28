// test/videoWindow.test.js — openVideo: 가짜 창·screen·execFile 주입으로 URL 검증, 배치 계산, AppleScript 인자,
// 전체 화면 처리, 자동화 거부 시 대체 경로를 검증한다. 실제 크롬/osascript 는 실행하지 않는다.
const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const {
  openVideo, validateVideoUrl, computeLayout, TILE_SCRIPT, MAX_URL_LENGTH,
} = require('../src/main/videoWindow.js');

const URL_OK = 'https://www.youtube.com/watch?v=abc123&t=10s';
const AREA = { x: 0, y: 25, width: 1440, height: 900 };

class FakeWin extends EventEmitter {
  constructor(state = {}) {
    super();
    this.state = { fullScreen: false, maximized: false, minimized: false, stuck: false, min: [400, 300], ...state };
    this.calls = [];
    this.order = []; // setBounds / app.focus / win.focus 순서
    this.bounds = { x: 100, y: 100, width: 1000, height: 700 };
  }
  isDestroyed() { return !!this.state.destroyed; }
  // focus 는 calls(기존 배치 검증)와 분리해 order 에만 기록한다
  focus() { this.order.push('win.focus'); }
  isFullScreen() { return this.state.fullScreen; }
  setFullScreen(flag) {
    this.calls.push(['setFullScreen', flag]);
    if (this.state.stuck) return;
    setImmediate(() => { this.state.fullScreen = flag; this.emit('leave-full-screen'); });
  }
  isMaximized() { return this.state.maximized; }
  unmaximize() { this.calls.push(['unmaximize']); this.state.maximized = false; }
  isMinimized() { return this.state.minimized; }
  restore() { this.calls.push(['restore']); this.state.minimized = false; }
  getBounds() { return this.bounds; }
  setBounds(b) { this.calls.push(['setBounds', b]); this.order.push('setBounds'); this.bounds = b; }
  getMinimumSize() { return this.state.min; }
  getMaximumSize() { return [0, 0]; }
}

// handler(file, args) → 문자열(stdout) 또는 Error(실패)
function makeDeps(handler = () => 'tiled\n', area = AREA) {
  const calls = [];
  const focusCalls = []; // app.focus 인자 기록
  return {
    calls,
    focusCalls,
    platform: 'darwin',
    fullscreenTimeoutMs: 20,
    focusDelayMs: 0,
    fallbackFocusDelayMs: 0,
    app: { focus: (opts) => { focusCalls.push(opts); } },
    screen: { getDisplayMatching: () => ({ workArea: area }) },
    execFile: (file, args, opts, cb) => {
      calls.push({ file, args, opts });
      const res = handler(file, args);
      if (res instanceof Error) cb(res, '', res.stderr || '');
      else cb(null, res, '');
    },
  };
}

test('URL 검증: http/https 만 허용하고 계정 정보·제어 문자·과도한 길이를 거부한다', () => {
  assert.equal(validateVideoUrl(URL_OK), URL_OK);
  assert.equal(validateVideoUrl('http://example.com'), 'http://example.com/');
  const bad = [
    undefined, null, 42, '', '   ', 'not a url', 'ftp://example.com/a.mp4', 'file:///etc/passwd',
    'javascript:alert(1)', 'chrome://settings', 'https://user:pw@example.com/', 'https://user@example.com/',
    'https://example.com/\n--remote-debugging-port=9222', 'https://example.com/\u0000', 'https://example.com/\u0085',
    `https://example.com/${'a'.repeat(MAX_URL_LENGTH)}`,
  ];
  for (const u of bad) assert.throws(() => validateVideoUrl(u), /[가-힣]/, `거부되어야 함: ${String(u).slice(0, 40)}`);
});

test('잘못된 URL 이면 아무 프로세스도 실행하지 않고 한국어 오류로 거부한다', async () => {
  const deps = makeDeps();
  const win = new FakeWin();
  await assert.rejects(openVideo(win, 'javascript:alert(1)', deps), /http\/https/);
  await assert.rejects(openVideo(win, 'https://a:b@example.com/', deps), /계정 정보/);
  assert.equal(deps.calls.length, 0);
  assert.deepEqual(win.calls, []);
});

test('macOS 가 아니면 실행 없이 거부한다', async () => {
  const deps = { ...makeDeps(), platform: 'win32' };
  await assert.rejects(openVideo(new FakeWin(), URL_OK, deps), /macOS/);
  assert.equal(deps.calls.length, 0);
});

test('배치 계산: PDF 약 55%, 최소 폭 제약, 좁은 화면, 음수 좌표 모니터', () => {
  assert.deepEqual(computeLayout(AREA, 400), {
    app: { x: 0, y: 25, width: 792, height: 900 },
    chrome: { x: 792, y: 25, width: 648, height: 900 },
  });
  // 앱 최소 폭이 55% 보다 크면 최소 폭을 지킨다
  assert.equal(computeLayout(AREA, 900).app.width, 900);
  assert.equal(computeLayout(AREA, 900).chrome.x, 900);
  // 크롬 최소 폭(500)을 위해 앱 쪽을 줄인다
  const mid = computeLayout({ x: 0, y: 0, width: 1000, height: 700 }, 300);
  assert.deepEqual([mid.app.width, mid.chrome.x, mid.chrome.width], [500, 500, 500]);
  // 둘 다 못 지키는 좁은 화면: 크롬이 오른쪽 끝에 붙어 겹친다(화면 밖으로 나가지 않음)
  const narrow = computeLayout({ x: 0, y: 0, width: 800, height: 600 }, 400);
  assert.deepEqual([narrow.app.width, narrow.chrome.x, narrow.chrome.width], [400, 300, 500]);
  // 최대 폭 제약
  assert.equal(computeLayout(AREA, 0, 600).app.width, 600);
  // 주 모니터 왼쪽의 보조 모니터
  const left = computeLayout({ x: -1920, y: 0, width: 1920, height: 1080 }, 400);
  assert.deepEqual(left.app, { x: -1920, y: 0, width: 1056, height: 1080 });
  assert.deepEqual(left.chrome, { x: -864, y: 0, width: 864, height: 1080 });
});

test('정상: osascript 에 URL 을 argv 로 넘기고 창을 좌우로 배치한다', async () => {
  const deps = makeDeps();
  const win = new FakeWin();
  const res = await openVideo(win, URL_OK, deps);
  assert.deepEqual(res, { ok: true, tiled: true });
  assert.equal(deps.calls.length, 1);
  const { file, args, opts } = deps.calls[0];
  assert.equal(file, 'osascript');
  assert.deepEqual(args, ['-e', TILE_SCRIPT, URL_OK, '792', '25', '1440', '925']);
  assert.ok(opts.timeout > 0);
  assert.deepEqual(win.calls, [['setBounds', { x: 0, y: 25, width: 792, height: 900 }]]);
});

test('스크립트: 번들 ID 로 새 일반 창만 만들고 URL 을 끼워 넣지 않으며 위험한 모드를 쓰지 않는다', async () => {
  assert.match(TILE_SCRIPT, /tell application id "com\.google\.Chrome"/);
  assert.match(TILE_SCRIPT, /make new window with properties \{mode:"normal"\}/);
  assert.match(TILE_SCRIPT, /set URL of active tab of newWin to theUrl/);
  assert.match(TILE_SCRIPT, /set bounds of newWin/);
  assert.match(TILE_SCRIPT, /activate/);
  assert.doesNotMatch(TILE_SCRIPT, /https?:|do shell script|window 1|front window|close|incognito/i);
  const deps = makeDeps();
  const tricky = 'https://example.com/a"b?q=%22&x=\'y\'';
  await openVideo(new FakeWin(), tricky, deps);
  const flat = JSON.stringify(deps.calls);
  assert.equal(deps.calls[0].args[1], TILE_SCRIPT); // 스크립트는 URL 과 무관하게 고정
  assert.equal(deps.calls[0].args[2], new URL(tricky).href);
  assert.doesNotMatch(flat, /--app=|--kiosk|remote-debugging|user-data-dir|Cookies/);
});

test('전체 화면이면 먼저 해제한 뒤 배치한다', async () => {
  const deps = makeDeps();
  const win = new FakeWin({ fullScreen: true });
  const res = await openVideo(win, URL_OK, deps);
  assert.deepEqual(res, { ok: true, tiled: true });
  assert.deepEqual(win.calls.map((c) => c[0]), ['setFullScreen', 'setBounds']);
  assert.deepEqual(win.calls[0], ['setFullScreen', false]);
  assert.equal(win.listenerCount('leave-full-screen'), 0);
});

test('전체 화면을 해제하지 못하면 크롬은 열되 tiled:false 로 알리고 창 크기는 건드리지 않는다', async () => {
  const deps = makeDeps();
  const win = new FakeWin({ fullScreen: true, stuck: true });
  const res = await openVideo(win, URL_OK, deps);
  assert.equal(res.ok, true);
  assert.equal(res.tiled, false);
  assert.match(res.message, /전체 화면/);
  assert.equal(deps.calls.length, 1);
  assert.equal(deps.calls[0].file, 'osascript');
  assert.ok(!win.calls.some((c) => c[0] === 'setBounds'));
  assert.equal(win.listenerCount('leave-full-screen'), 0);
});

test('확대(zoom)·최소화 상태는 풀고 나서 배치한다', async () => {
  const win = new FakeWin({ maximized: true, minimized: true });
  const res = await openVideo(win, URL_OK, makeDeps());
  assert.equal(res.tiled, true);
  assert.deepEqual(win.calls.map((c) => c[0]), ['restore', 'unmaximize', 'setBounds']);
});

test('자동화 권한 거부(-1743): open -na 로 일반 크롬 새 창을 열고 배치 실패를 알린다', async () => {
  const denied = Object.assign(new Error('Command failed: osascript'), {
    stderr: 'execution error: Not authorized to send Apple events to Google Chrome. (-1743)',
  });
  const deps = makeDeps((file) => (file === 'osascript' ? denied : ''));
  const win = new FakeWin({ maximized: true });
  const res = await openVideo(win, URL_OK, deps);
  assert.equal(res.ok, true);
  assert.equal(res.tiled, false);
  assert.match(res.message, /자동화/);
  assert.deepEqual(deps.calls.map((c) => c.file), ['osascript', 'open']);
  assert.deepEqual(deps.calls[1].args, ['-na', 'Google Chrome', '--args', '--new-window', URL_OK]);
  assert.deepEqual(win.calls, []); // 배치 실패 시 wcompare 창은 그대로
});

test('open -na 도 실패하면 open -a 로 재시도하고, 그것도 실패하면 한국어 오류', async () => {
  const fail = new Error('boom');
  const deps = makeDeps((file, args) => (file === 'osascript' || args[0] === '-na' ? fail : ''));
  const res = await openVideo(new FakeWin(), URL_OK, deps);
  assert.equal(res.tiled, false);
  assert.doesNotMatch(res.message, /자동화/);
  assert.deepEqual(deps.calls[2].args, ['-a', 'Google Chrome', URL_OK]);

  const allFail = makeDeps(() => fail);
  await assert.rejects(openVideo(new FakeWin(), URL_OK, allFail), /크롬을 열 수 없습니다/);
  assert.equal(allFail.calls.length, 3);
});

test('크롬 창 크기 조정만 실패하면 창을 또 열지 않고 tiled:false 를 돌려준다', async () => {
  const deps = makeDeps(() => 'untiled\n');
  const win = new FakeWin();
  const res = await openVideo(win, URL_OK, deps);
  assert.equal(res.ok, true);
  assert.equal(res.tiled, false);
  assert.ok(res.message);
  assert.equal(deps.calls.length, 1);
  assert.deepEqual(win.calls, []);
});

// app.focus 를 창의 order 에 함께 기록해 setBounds → app.focus → win.focus 순서를 본다
function withOrder(deps, win) {
  return { ...deps, app: { focus: (opts) => { deps.focusCalls.push(opts); win.order.push('app.focus'); } } };
}

test('포커스 복귀: 배치 뒤 app.focus({steal:true}) → win.focus 를 정확히 한 번씩 호출한다', async () => {
  const win = new FakeWin({ maximized: true });
  const deps = withOrder(makeDeps(), win);
  const res = await openVideo(win, URL_OK, deps);
  assert.equal(res.tiled, true);
  assert.deepEqual(win.order, ['setBounds', 'app.focus', 'win.focus']);
  assert.deepEqual(deps.focusCalls, [{ steal: true }]);
  assert.match(TILE_SCRIPT, /activate/); // 크롬 activate 는 그대로(새 창을 다른 크롬 창 앞으로)
  // 반복 포커스·항상 위 없음: 잠시 뒤에도 호출 수가 그대로다
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(win.order, ['setBounds', 'app.focus', 'win.focus']);
  assert.equal(typeof win.setAlwaysOnTop, 'undefined');
});

test('포커스 복귀: 크롬 실행(osascript)이 끝난 뒤, 지연 시간을 기다리고 나서 호출한다', async () => {
  const win = new FakeWin();
  const base = makeDeps();
  const deps = withOrder({ ...base, focusDelayMs: 40 }, win);
  const exec = base.execFile;
  deps.execFile = (...a) => { win.order.push('osascript'); exec(...a); };
  const started = Date.now();
  await openVideo(win, URL_OK, deps);
  assert.ok(Date.now() - started >= 35);
  assert.deepEqual(win.order, ['osascript', 'setBounds', 'app.focus', 'win.focus']);
});

test('포커스 복귀: untiled·전체 화면 해제 실패 경로에서도 한 번만 복귀한다', async () => {
  const w1 = new FakeWin();
  const d1 = withOrder(makeDeps(() => 'untiled\n'), w1);
  assert.equal((await openVideo(w1, URL_OK, d1)).tiled, false);
  assert.deepEqual(w1.order, ['app.focus', 'win.focus']);

  const w2 = new FakeWin({ fullScreen: true, stuck: true });
  const d2 = withOrder(makeDeps(), w2);
  assert.equal((await openVideo(w2, URL_OK, d2)).tiled, false);
  assert.deepEqual(w2.order, ['app.focus', 'win.focus']);
  assert.deepEqual(d2.focusCalls, [{ steal: true }]);
});

test('포커스 복귀: open 대체 경로는 open 이 끝난 뒤 한 번 복귀하고, 실행 실패면 복귀하지 않는다', async () => {
  const fail = new Error('boom');
  const win = new FakeWin();
  const base = makeDeps((file, args) => (file === 'osascript' || args[0] === '-na' ? fail : ''));
  const deps = withOrder({ ...base, fallbackFocusDelayMs: 20 }, win);
  const exec = base.execFile;
  deps.execFile = (file, ...rest) => { win.order.push(file); exec(file, ...rest); };
  const res = await openVideo(win, URL_OK, deps);
  assert.equal(res.tiled, false);
  assert.deepEqual(win.order, ['osascript', 'open', 'open', 'app.focus', 'win.focus']);
  assert.deepEqual(win.calls, []); // 창 배치는 건드리지 않는다

  const w2 = new FakeWin();
  const d2 = withOrder(makeDeps(() => fail), w2);
  await assert.rejects(openVideo(w2, URL_OK, d2), /크롬을 열 수 없습니다/);
  assert.deepEqual(w2.order, []);
  assert.deepEqual(d2.focusCalls, []);
});

test('포커스 복귀: 창이 그 사이 파괴되면 app.focus·win.focus 를 호출하지 않는다', async () => {
  // 크롬을 여는 동안 파괴
  const w1 = new FakeWin();
  const d1 = withOrder(makeDeps(() => { w1.state.destroyed = true; return 'tiled\n'; }), w1);
  const r1 = await openVideo(w1, URL_OK, d1);
  assert.equal(r1.ok, true);
  assert.equal(r1.tiled, false);
  assert.deepEqual(w1.order, []);

  // 대체 경로의 지연 시간 동안 파괴
  const w2 = new FakeWin();
  const base = makeDeps((file) => (file === 'osascript' ? new Error('boom') : ''));
  const d2 = withOrder({ ...base, fallbackFocusDelayMs: 30 }, w2);
  const p = openVideo(w2, URL_OK, d2);
  setTimeout(() => { w2.state.destroyed = true; }, 5);
  assert.equal((await p).ok, true);
  assert.deepEqual(w2.order, []);
  assert.deepEqual(d2.focusCalls, []);
});

test('포커스 복귀: focus 가 예외를 던져도 영상 열기 결과는 그대로다', async () => {
  const win = new FakeWin();
  const deps = { ...makeDeps(), app: { focus: () => { throw new Error('nope'); } } };
  assert.deepEqual(await openVideo(win, URL_OK, deps), { ok: true, tiled: true });
});

test('보조 모니터(음수 좌표)에서도 URL 뒤에 좌표를 넘긴다', async () => {
  const deps = makeDeps(() => 'tiled', { x: -1920, y: 0, width: 1920, height: 1080 });
  const win = new FakeWin();
  await openVideo(win, URL_OK, deps);
  assert.deepEqual(deps.calls[0].args.slice(2), [URL_OK, '-864', '0', '0', '1080']);
  assert.deepEqual(win.calls[0][1], { x: -1920, y: 0, width: 1056, height: 1080 });
});
