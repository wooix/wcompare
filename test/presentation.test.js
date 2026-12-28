// test/presentation.test.js — 발표 모드(main): 가짜 창·screen·ipcMain 주입으로 디스플레이 선택, 전체 화면 배치,
// 프레임·명령의 발신자 검증과 크기 제한, 종료 시 복원·정리를 검증한다. 실제 창은 띄우지 않는다.
const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const {
  createPresentation, sanitizeFrame, listDisplays, planPlacement, MAX_STROKES, MAX_POINTS,
} = require('../src/main/presentation.js');

const D1 = { id: 1, label: 'Built-in', internal: true, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 875 } };
const D2 = { id: 2, label: '', internal: false, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, workArea: { x: 1440, y: 25, width: 1920, height: 1055 } };
const JPEG = 'data:image/jpeg;base64,AAAA';
const HOME = { x: 100, y: 100, width: 1000, height: 700 };

class FakeWin extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.bounds = { x: options.x ?? 0, y: options.y ?? 0, width: options.width ?? 800, height: options.height ?? 600 };
    this.state = { fullScreen: false, simple: false, maximized: false, destroyed: false };
    this.calls = [];
    this.webContents = Object.assign(new EventEmitter(), {
      win: this,
      sent: [],
      send(channel, payload) { this.sent.push([channel, payload]); },
      isDestroyed: () => this.state.destroyed,
      setVisualZoomLevelLimits() {},
    });
  }
  names() { return this.calls.map(call => call[0]); }
  isDestroyed() { return this.state.destroyed; }
  getBounds() { return this.bounds; }
  getNormalBounds() { return this.normal || this.bounds; }
  setBounds(bounds) { this.calls.push(['setBounds', bounds]); this.bounds = bounds; }
  isFullScreen() { return this.state.fullScreen; }
  setFullScreen(flag) {
    this.calls.push(['setFullScreen', flag]);
    setImmediate(() => { this.state.fullScreen = flag; this.emit(flag ? 'enter-full-screen' : 'leave-full-screen'); });
  }
  isSimpleFullScreen() { return this.state.simple; }
  setSimpleFullScreen(flag) { this.calls.push(['setSimpleFullScreen', flag]); this.state.simple = flag; }
  isMaximized() { return this.state.maximized; }
  maximize() { this.calls.push(['maximize']); this.state.maximized = true; }
  unmaximize() { this.calls.push(['unmaximize']); this.state.maximized = false; }
  isMinimized() { return false; }
  restore() { this.calls.push(['restore']); }
  focus() { this.calls.push(['focus']); }
  showInactive() { this.calls.push(['showInactive']); }
  setAlwaysOnTop(flag, level) { this.calls.push(['setAlwaysOnTop', flag, level]); }
  loadURL(url) {
    this.url = url;
    return new Promise(resolve => setImmediate(() => { this.webContents.emit('did-finish-load'); resolve(); }));
  }
  destroy() {
    if (this.state.destroyed) return;
    this.state.destroyed = true;
    this.emit('closed');
  }
}

function setup({ platform = 'darwin', env = {}, displays = [D1, D2], ownerBounds = HOME } = {}) {
  const handlers = new Map();
  const listeners = new Map();
  const ipc = {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => listeners.set(channel, fn),
    invoke: (channel, sender, ...args) => Promise.resolve().then(() => handlers.get(channel)({ sender }, ...args)),
    emit: (channel, sender, ...args) => listeners.get(channel)({ sender }, ...args),
  };
  const screen = Object.assign(new EventEmitter(), {
    list: [...displays],
    getAllDisplays() { return this.list; },
    getPrimaryDisplay() { return this.list[0]; },
    getDisplayMatching(b) {
      return this.list.find(d => b.x >= d.bounds.x && b.x < d.bounds.x + d.bounds.width) || this.list[0];
    },
  });
  const created = [];
  class Win extends FakeWin {
    constructor(options) { super(options); created.push(this); }
    static fromWebContents(contents) { return contents.win || null; }
    static getFocusedWindow() { return Win.focused || null; }
  }
  const owner = new FakeWin(ownerBounds);
  owner._wcompareDocument = true;
  Win.focused = owner;
  const presentation = createPresentation({ BrowserWindow: Win, screen, ipcMain: ipc, platform, env, fullscreenTimeoutMs: 50 });
  const start = (audienceId, sender = owner.webContents) => ipc.invoke('presentation:start', sender, { audienceId });
  const ended = () => owner.webContents.sent.filter(([channel]) => channel === 'presentation:end');
  return { ipc, screen, created, owner, presentation, start, ended, Win };
}

test('프레임 검증: 계약에 있는 필드만 통과시키고 좌표·굵기·확대를 범위 안으로 자른다', () => {
  const frame = sanitizeFrame({
    image: JPEG, notes: '발표자만 보는 메모', title: '비공개', pointer: [2, -1], blank: 'black', zoom: 99, center: [0.25, 0.75],
    strokes: [
      { color: '#ffcc00', width: 5, points: [[0.1, 0.2], [3, 0.5], ['x', 1]], highlighter: true, secret: 1 },
      { color: 'url(javascript:alert(1))', points: [[0.5, 0.5]] },
      { color: 'red', width: 0.01, points: [] },
      'nope',
    ],
  });
  assert.deepEqual(frame, {
    image: JPEG, pointer: [1, 0], blank: 'black', zoom: 8, center: [0.25, 0.75],
    strokes: [
      { color: '#ffcc00', width: 0.2, points: [[0.1, 0.2], [1, 0.5]], highlighter: true },
      { color: '#ff3b30', width: 0.004, points: [[0.5, 0.5]] },
    ],
  });
  assert.deepEqual(sanitizeFrame({ pointer: null, blank: null }), { pointer: null, blank: null });
  assert.deepEqual(sanitizeFrame({ strokes: [] }), { strokes: [] });
});

test('프레임 검증: 잘못된 이미지·빈 프레임·과도한 필기를 거른다', () => {
  for (const image of ['file:///etc/passwd', 'data:text/html;base64,AAAA', 'data:image/svg+xml;base64,AAAA', 'data:image/png;base64,<script>', 42]) {
    assert.equal(sanitizeFrame({ image }), null, String(image));
  }
  for (const raw of [null, 'next', [], {}, { notes: 'x' }, { blank: 'red' }, { pointer: [1] }, { zoom: NaN }]) {
    assert.equal(sanitizeFrame(raw), null);
  }
  assert.equal(sanitizeFrame({ image: 'data:image/png;base64,iVBORw0KGgo=' }).image, 'data:image/png;base64,iVBORw0KGgo=');
  const many = Array.from({ length: MAX_STROKES + 50 }, () => ({ color: '#000', width: 0.01, points: [[0, 0]] }));
  assert.equal(sanitizeFrame({ strokes: many }).strokes.length, MAX_STROKES);
  const long = Array.from({ length: MAX_POINTS + 10 }, () => [0.5, 0.5]);
  const { strokes } = sanitizeFrame({ strokes: [{ points: long }, { points: [[0, 0]] }] });
  assert.equal(strokes.length, 1);
  assert.equal(strokes[0].points.length, MAX_POINTS);
  // 잘못된 점도 예산을 쓴다: 쓰레기 점으로 예산을 다 쓰면 뒤의 획은 보지 않는다
  const junk = Array.from({ length: MAX_POINTS }, () => null);
  assert.deepEqual(sanitizeFrame({ strokes: [{ points: junk }, { points: [[0, 0]] }] }), { strokes: [] });
  junk.length = MAX_POINTS - 1;
  assert.deepEqual(sanitizeFrame({ strokes: [{ points: junk }, { points: [[0, 0], [1, 1]] }] }).strokes.map(s => s.points), [[[0, 0]]]);
});

test('디스플레이 목록: 이름이 없으면 한국어 이름을 붙이고 크기를 돌려준다', () => {
  assert.deepEqual(listDisplays([D1, D2, { ...D1, id: 3, label: ' ' }]), [
    { id: 1, label: 'Built-in', width: 1440, height: 900 },
    { id: 2, label: '디스플레이 2', width: 1920, height: 1080 },
    { id: 3, label: '내장 디스플레이', width: 1440, height: 900 },
  ]);
});

test('배치 계획: 청중 화면이 문서 창의 화면이면 발표자 화면이 다른 화면으로 간다', () => {
  const D3 = { ...D2, id: 3 };
  const plan = args => {
    const { dual, audience, presenter } = planPlacement({ displays: [D1, D2, D3], primaryId: 1, ...args });
    return [dual, audience?.id ?? null, presenter.id];
  };
  assert.deepEqual(plan({ ownerDisplayId: 1, audienceId: 2 }), [true, 2, 1]);
  assert.deepEqual(plan({ ownerDisplayId: 2, audienceId: 2 }), [true, 2, 1]); // 주 디스플레이 우선
  assert.deepEqual(plan({ ownerDisplayId: 1, audienceId: 1 }), [true, 1, 2]);
  assert.deepEqual(plan({ ownerDisplayId: 1, audienceId: null }), [false, null, 1]);
  assert.deepEqual(plan({ ownerDisplayId: 1, audienceId: 99 }), [false, null, 1]); // 그 사이 뽑힌 화면
  const one = args => planPlacement({ displays: [D1], ownerDisplayId: 1, audienceId: 1, primaryId: 1, ...args }).dual;
  assert.equal(one({}), false);
  assert.equal(one({ allowSameDisplay: true }), true);
});

test('displays: 문서 창에만 현재 화면과 목록을 알려 준다', async () => {
  const { ipc, owner, Win } = setup({ ownerBounds: { ...HOME, x: 1500 } });
  assert.deepEqual(await ipc.invoke('presentation:displays', owner.webContents), {
    current: 2,
    displays: [{ id: 1, label: 'Built-in', width: 1440, height: 900 }, { id: 2, label: '디스플레이 2', width: 1920, height: 1080 }],
  });
  const stranger = new Win();
  await assert.rejects(ipc.invoke('presentation:displays', stranger.webContents), /잘못된 발표 요청/);
  await assert.rejects(ipc.invoke('presentation:start', stranger.webContents, { audienceId: 2 }), /잘못된 발표 요청/);
});

test('듀얼(macOS): 청중 창은 고른 화면을 테두리 없이 덮고, 발표자 창은 자기 화면에서 simple fullscreen', async () => {
  const { start, created, owner } = setup();
  assert.deepEqual(await start(2), { dual: true });
  assert.equal(created.length, 1);
  const audience = created[0];
  const { x, y, width, height, frame, show, webPreferences } = audience.options;
  assert.deepEqual({ x, y, width, height }, D2.bounds);
  assert.equal(frame, false);
  assert.equal(show, false);
  assert.equal(webPreferences.sandbox, true);
  assert.equal(webPreferences.contextIsolation, true);
  assert.match(webPreferences.preload, /dist[\\/]preload[\\/]audience\.js$/);
  assert.equal(audience.url, 'app://bundle/audience.html');
  assert.equal(audience._wcompareDocument, undefined);
  assert.equal(audience._wcompareFocusOverlay, true);
  assert.deepEqual(audience.calls, [['setAlwaysOnTop', true, 'screen-saver'], ['showInactive'], ['setBounds', D2.bounds]]);
  assert.deepEqual(owner.calls, [['setSimpleFullScreen', true], ['focus']]);
});

test('듀얼: 문서 창이 있던 화면을 청중용으로 고르면 발표자 창이 다른 화면으로 옮겨 가고, 끝나면 돌아온다', async () => {
  const { ipc, start, created, owner, ended } = setup();
  owner.state.maximized = true;
  owner.normal = HOME;
  assert.deepEqual(await start(1), { dual: true });
  assert.deepEqual(created[0].bounds, D1.bounds);
  assert.deepEqual(owner.calls, [['unmaximize'], ['setBounds', D2.workArea], ['setSimpleFullScreen', true], ['focus']]);
  owner.calls.length = 0;
  await ipc.invoke('presentation:stop', owner.webContents);
  assert.equal(created[0].isDestroyed(), true);
  assert.deepEqual(owner.calls, [['setSimpleFullScreen', false], ['setBounds', HOME], ['maximize'], ['focus']]);
  assert.deepEqual(ended(), []); // 정상 종료는 onEnd를 부르지 않는다
});

test('듀얼(macOS): 네이티브 전체 화면이던 창은 풀고 발표한 뒤 다시 전체 화면으로 되돌린다', async () => {
  const { ipc, start, owner } = setup();
  owner.state.fullScreen = true;
  assert.deepEqual(await start(2), { dual: true });
  assert.deepEqual(owner.names(), ['setFullScreen', 'setSimpleFullScreen', 'focus']);
  assert.deepEqual(owner.calls[0], ['setFullScreen', false]);
  await ipc.invoke('presentation:stop', owner.webContents);
  assert.deepEqual(owner.calls.slice(3), [['setSimpleFullScreen', false], ['setBounds', HOME], ['setFullScreen', true], ['focus']]);
});

test('전체 화면을 풀지 못하거나 발표자 창이 고른 화면으로 가지 않으면 발표를 열지 않는다', async () => {
  const stuck = setup();
  stuck.owner.state.fullScreen = true;
  stuck.owner.setFullScreen = flag => { stuck.owner.calls.push(['setFullScreen', flag]); }; // 풀리지 않는다
  await assert.rejects(stuck.start(2), /발표 화면을 열지 못했습니다: 창의 전체 화면을 해제하지 못했습니다/);
  assert.deepEqual(stuck.owner.calls, [['setFullScreen', false], ['focus']]); // simple fullscreen을 걸지 않았다
  assert.equal(stuck.created[0].isDestroyed(), true);
  assert.equal(stuck.presentation.active(), false);

  const astray = setup();
  astray.screen.getDisplayMatching = () => D1; // 옮겼는데도 원래 화면에 남아 있다
  await assert.rejects(astray.start(1), /선택한 디스플레이로 옮기지 못했습니다/);
  assert.deepEqual(astray.owner.calls, [['setBounds', D2.workArea], ['setBounds', HOME], ['focus']]);
  assert.equal(astray.created[0].isDestroyed(), true);
  assert.equal(astray.presentation.active(), false);
});

test('macOS가 아니면 네이티브 전체 화면이 실제로 풀린 뒤에 창 크기를 되돌린다', async () => {
  const { ipc, start, owner, ended } = setup({ platform: 'win32' });
  owner.state.maximized = true;
  owner.normal = HOME;
  await start(2);
  await new Promise(resolve => setImmediate(resolve)); // 전체 화면 진입 완료
  owner.calls.length = 0;
  await ipc.invoke('presentation:stop', owner.webContents);
  assert.deepEqual(owner.calls, [['setFullScreen', false]]); // 아직 해제 중
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(owner.calls, [['setFullScreen', false], ['setBounds', HOME], ['maximize'], ['focus']]);
  assert.deepEqual(ended(), []); // 우리가 푼 전체 화면은 '사용자가 풀었다'로 치지 않는다
});

test('단일 화면: 청중 창 없이 문서 창만 전체 화면이 되고 프레임은 어디로도 가지 않는다', async () => {
  const { ipc, start, created, owner } = setup({ displays: [D1] });
  assert.deepEqual(await start(null), { dual: false });
  assert.deepEqual(await start(1), { dual: false }); // 화면이 하나면 듀얼을 청해도 단일
  assert.equal(created.length, 0);
  assert.deepEqual(owner.calls.slice(0, 2), [['setSimpleFullScreen', true], ['focus']]);
  ipc.emit('presentation:send', owner.webContents, { image: JPEG });
  await ipc.invoke('presentation:stop', owner.webContents);
  assert.equal(owner.state.simple, false);

  const fs = setup({ displays: [D1] });
  fs.owner.state.fullScreen = true; // 이미 전체 화면이면 건드리지 않는다
  await fs.start(null);
  await fs.ipc.invoke('presentation:stop', fs.owner.webContents);
  assert.deepEqual(fs.owner.calls, [['focus'], ['focus']]);
});

test('macOS가 아니면 네이티브 전체 화면을 쓰고, 사용자가 풀면 발표가 끝난다', async () => {
  const { start, created, owner, ended, presentation } = setup({ platform: 'win32' });
  assert.deepEqual(await start(2), { dual: true });
  assert.deepEqual(created[0].names(), ['setAlwaysOnTop', 'showInactive', 'setFullScreen']);
  assert.deepEqual(owner.calls, [['setFullScreen', true], ['focus']]);
  await new Promise(resolve => setImmediate(resolve));
  owner.state.fullScreen = false;
  owner.emit('leave-full-screen');
  assert.deepEqual(ended(), [['presentation:end', 'escape']]);
  assert.equal(created[0].isDestroyed(), true);
  assert.equal(presentation.active(), false);
});

test('프레임: 발표를 시작한 창이 보낸 것만 걸러서 청중 창에 넘긴다', async () => {
  const { ipc, start, created, owner, Win } = setup();
  await start(2);
  const audience = created[0].webContents;
  ipc.emit('presentation:send', owner.webContents, { image: JPEG, notes: '비밀 메모', pointer: [0.5, 2] });
  assert.deepEqual(audience.sent, [['presentation:frame', { image: JPEG, pointer: [0.5, 1] }]]);
  ipc.emit('presentation:send', owner.webContents, { pointer: null });
  assert.deepEqual(audience.sent[1], ['presentation:frame', { pointer: null }]);

  const other = new Win();
  other._wcompareDocument = true;
  ipc.emit('presentation:send', other.webContents, { image: JPEG });
  ipc.emit('presentation:send', audience, { blank: 'black' });
  ipc.emit('presentation:send', owner.webContents, { notes: '메모만' });
  assert.equal(audience.sent.length, 2);
  assert.doesNotMatch(JSON.stringify(audience.sent), /메모/);

  // 청중 창이 다시 로드되면 합쳐 둔 최신 상태를 한 번에 받는다
  audience.emit('did-finish-load');
  assert.deepEqual(audience.sent[2], ['presentation:frame', { image: JPEG, pointer: null }]);
});

test('명령: 이 발표의 청중 창이 보낸 정해진 문자열만 발표자 창으로 넘긴다', async () => {
  const { ipc, start, created, owner, Win } = setup();
  ipc.emit('presentation:command', owner.webContents, 'next'); // 발표 전
  await start(2);
  const audience = created[0].webContents;
  for (const command of ['next', 'prev', 'first', 'last', 'black', 'white', 'exit']) {
    ipc.emit('presentation:command', audience, command);
  }
  ipc.emit('presentation:command', audience, 'menu:save');
  ipc.emit('presentation:command', audience, { command: 'next' });
  ipc.emit('presentation:command', owner.webContents, 'next');
  ipc.emit('presentation:command', new Win().webContents, 'next');
  assert.deepEqual(owner.webContents.sent.map(([channel, command]) => `${channel}=${command}`), [
    'next', 'prev', 'first', 'last', 'black', 'white', 'exit',
  ].map(command => `presentation:command=${command}`));
});

test('다른 문서 창은 진행 중인 발표를 가로채거나 끝낼 수 없다', async () => {
  const { ipc, start, created, presentation, Win } = setup();
  await start(2);
  const other = new Win();
  other._wcompareDocument = true;
  await assert.rejects(ipc.invoke('presentation:start', other.webContents, { audienceId: 2 }), /이미 발표 중/);
  await ipc.invoke('presentation:stop', other.webContents);
  assert.equal(presentation.active(), true);
  assert.equal(created[0].isDestroyed(), false);
});

test('예상 밖 종료: 청중 창 닫힘·렌더러 충돌·화면 분리 때 정리하고 onEnd로 알린다', async () => {
  const closed = setup();
  await closed.start(2);
  closed.created[0].destroy(); // ⌘W 등
  assert.deepEqual(closed.ended(), [['presentation:end', 'audience-closed']]);
  assert.equal(closed.owner.state.simple, false);
  assert.equal(closed.presentation.active(), false);

  const crashed = setup();
  await crashed.start(2);
  crashed.created[0].webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.deepEqual(crashed.ended(), [['presentation:end', 'audience-crash']]);
  assert.equal(crashed.created[0].isDestroyed(), true);

  const unplugged = setup();
  await unplugged.start(2);
  unplugged.screen.emit('display-removed', {}, { id: 99 }); // 상관없는 화면
  assert.equal(unplugged.presentation.active(), true);
  unplugged.screen.list = [D1];
  unplugged.screen.emit('display-removed', {}, D2);
  assert.deepEqual(unplugged.ended(), [['presentation:end', 'display']]);
  assert.equal(unplugged.created[0].isDestroyed(), true);
  // 끝난 뒤의 프레임·명령·이벤트는 무시된다
  unplugged.ipc.emit('presentation:send', unplugged.owner.webContents, { image: JPEG });
  unplugged.screen.emit('display-removed', {}, D2);
  assert.equal(unplugged.ended().length, 1);
});

test('문서 창이 닫히거나 새로 고쳐지면 청중 창도 사라지고 리스너가 남지 않는다', async () => {
  const closed = setup();
  await closed.start(2);
  closed.owner.destroy();
  assert.equal(closed.created[0].isDestroyed(), true);
  assert.deepEqual(closed.ended(), []);
  assert.ok(!closed.owner.names().includes('setBounds')); // 파괴된 창은 복원하지 않는다

  const reloaded = setup();
  await reloaded.start(2);
  reloaded.owner.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  assert.equal(reloaded.presentation.active(), true);
  reloaded.owner.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  assert.equal(reloaded.created[0].isDestroyed(), true);
  for (const event of ['closed', 'leave-full-screen']) assert.equal(reloaded.owner.listenerCount(event), 0);
  for (const event of ['render-process-gone', 'did-start-navigation']) {
    assert.equal(reloaded.owner.webContents.listenerCount(event), 0);
  }
});

test('화면 해상도·배치가 바뀌면 청중 창을 그 화면에 다시 맞춘다', async () => {
  const { start, created, screen } = setup();
  await start(2);
  const moved = { ...D2, bounds: { x: 1440, y: 0, width: 2560, height: 1440 } };
  screen.emit('display-metrics-changed', {}, D1, ['bounds']);
  screen.emit('display-metrics-changed', {}, moved, ['bounds']);
  assert.deepEqual(created[0].bounds, moved.bounds);
  assert.equal(created[0].names().filter(name => name === 'setBounds').length, 2);
});

test('같은 창이 다시 시작하면 이전 발표를 정리하고 새로 연다', async () => {
  const { start, created, ended, presentation } = setup();
  await start(2);
  assert.deepEqual(await start(null), { dual: false });
  assert.equal(created[0].isDestroyed(), true);
  assert.equal(created.length, 1);
  assert.deepEqual(ended(), []);
  assert.equal(presentation.active(), true);
});

test('WCOMPARE_HIDE_WINDOW: 창을 보이거나 전체 화면으로 만들지 않고, 화면 하나로도 청중 창을 연다', async () => {
  const { ipc, start, created, owner } = setup({ env: { WCOMPARE_HIDE_WINDOW: '1' }, displays: [D1] });
  assert.deepEqual(await start(1), { dual: true });
  assert.equal(created[0].options.show, false);
  assert.deepEqual(created[0].calls, [['setAlwaysOnTop', true, 'screen-saver']]);
  assert.equal(created[0].listenerCount('focus'), 0);
  ipc.emit('presentation:send', owner.webContents, { blank: 'white' });
  assert.deepEqual(created[0].webContents.sent, [['presentation:frame', { blank: 'white' }]]);
  await ipc.invoke('presentation:stop', owner.webContents);
  assert.deepEqual(owner.calls, []);
  assert.equal(created[0].isDestroyed(), true);
});
