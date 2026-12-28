// test/e2e/sync-menu.spec.js — Sync 메뉴(#btn-sync-menu)와 그 안의 수동·주기 동기.
//
//   #btn-sync                Sync ON/OFF 빠른 전환(기존 그대로)
//   #btn-sync-menu           한국어 popover를 연다
//   #sync-left-now           왼쪽 → 오른쪽 한 번 맞추기 (Sync가 꺼져 있어도 동작)
//   #sync-right-now          오른쪽 → 왼쪽 한 번 맞추기 (Sync가 꺼져 있어도 동작)
//   #sync-pdf-interval       자동 동기 간격(ms): 0 = 실시간, 100 · 250 · 500 · 1000 · 2000
//   #sync-workspace-now      작업 폴더의 프로젝트 목록 + 열려 있는 프로젝트의 메모를 다시 읽는다
//   #sync-workspace-interval 주기적 다시 읽기(ms): 0 = 끔, 10000 · 30000 · 60000 · 300000 · 600000
//
// 두 간격은 localStorage에 남는다. popover 안쪽의 구조·저장 키 이름은 구현에 맡기고 위 id로만 본다.
// 수동 버튼을 누른 뒤 popover가 열려 있는지 닫히는지도 가정하지 않는다(누를 때마다 openMenu로 확인).
// 설정이 프로필(localStorage)에 남으므로 테스트마다 전용 프로필·작업 폴더·보관 폴더·제어 소켓을 쓴다.
const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { makePdf } = require('../helpers/makePdf');

const L = '.pdf-pane[data-side=left]';
const R = '.pdf-pane[data-side=right]';
const LC = `${L} .pdf-container`;
const RC = `${R} .pdf-container`;
const EDITOR = '#note-editor textarea';
const PDF_INTERVALS = ['0', '100', '250', '500', '1000', '2000'];
const WORKSPACE_INTERVALS = ['0', '10000', '30000', '60000', '300000', '600000'];
const PX = 4; // 스크롤 위치 비교 허용 오차(px)
const KOREAN = /[가-힣]/;

// 전용 샌드박스. pdfs는 { 파일이름: 바이트 }이고 이름 순서대로 왼쪽·오른쪽에 연다(없으면 빈 화면으로 시작).
// prepare(workspace, home)는 앱을 띄우기 전에 작업 폴더를 채운다.
function sandbox({ pdfs = {}, prepare } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-syncmenu-')));
  const workspace = path.join(home, 'workspace');
  fs.mkdirSync(workspace);
  const files = Object.entries(pdfs).map(([name, bytes]) => {
    const file = path.join(home, name);
    fs.writeFileSync(file, bytes);
    return file;
  });
  prepare?.(workspace, home);
  const profile = path.join(home, 'profile');
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE; // 패키징된 앱으로도 같은 테스트를 돌린다
  const box = { home, workspace, app: null };
  box.start = async () => {
    box.app = await electron.launch({ executablePath,
      args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]),
        '--user-data-dir=' + profile, ...files],
      env: { ...process.env, WCOMPARE_STORAGE_DIR: path.join(home, 'local'), WCOMPARE_WORKSPACE_DIR: workspace,
        WCOMPARE_CONTROL_SOCKET: path.join(home, 'ipc.sock') } });
    const win = await box.app.firstWindow();
    await box.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 800));
    await expect.poll(() => win.evaluate(() => innerWidth)).toBe(1280);
    if (files.length) await win.waitForSelector(`${L} .textLayer span`, { timeout: 20000 });
    if (files.length > 1) await win.waitForSelector(`${R} canvas`, { timeout: 20000 });
    if (!files.length) await win.waitForSelector('.workspace-row', { timeout: 20000 });
    return win;
  };
  box.stop = async () => { await box.app?.close().catch(() => {}); box.app = null; };
  box.dispose = async () => { await box.stop(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); };
  return box;
}

// 화면은 같고 바이트만 다른 두 문서(내용이 같으면 앱이 한 문서로 볼 수 있다). 쪽 크기·수가 같아
// 비율 동기의 목표가 곧 같은 scrollTop이다.
const pair = (pages = 6) => ({
  'a-left.pdf': makePdf(pages, { height: 900, lines: 3 }),
  'b-right.pdf': Buffer.concat([makePdf(pages, { height: 900, lines: 3 }), Buffer.from('\n% wc-pair-b\n', 'latin1')]),
});

// ----- popover -----
const menuOpen = (win) => win.locator('#sync-left-now').isVisible();
async function openMenu(win) {
  if (!(await menuOpen(win))) await win.click('#btn-sync-menu');
  await expect(win.locator('#sync-left-now')).toBeVisible();
  await expect(win.locator('#btn-sync-menu')).toHaveAttribute('aria-expanded', 'true');
}
async function closeMenu(win) {
  if (await menuOpen(win)) await win.keyboard.press('Escape');
  await expect(win.locator('#sync-left-now')).toBeHidden();
}
// popover 안의 버튼 하나를 누른다 — 직전 조작 뒤에 popover가 닫혔든 열려 있든 상관없다.
async function menuClick(win, selector) {
  await openMenu(win);
  await win.click(selector);
}
async function setInterval_(win, selector, value) {
  await openMenu(win);
  await win.selectOption(selector, value);
  await expect(win.locator(selector)).toHaveValue(value);
  await closeMenu(win); // popover가 툴바나 pane을 가린 채 다음 조작을 받지 않게
}
const expectSync = (win, on) => expect(win.locator('#btn-sync')).toHaveText('Sync: ' + (on ? 'ON' : 'OFF'));

// ----- 스크롤 -----
const top = (win, sel) => win.evaluate((sel) => document.querySelector(sel).scrollTop, sel);
// 한쪽을 옮기고 그 순간의 페이지 시계(performance.now)를 돌려준다.
const setTop = (win, sel, value) => win.evaluate(([sel, value]) => {
  document.querySelector(sel).scrollTop = value;
  return performance.now();
}, [sel, value]);
// from의 지금 위치에 대응하는 to의 scrollTop(앱의 비율 동기와 같은 식).
const targetTop = (win, from, to) => win.evaluate(([from, to]) => {
  const a = document.querySelector(from);
  const b = document.querySelector(to);
  const fromRange = a.scrollHeight - a.clientHeight;
  const toRange = b.scrollHeight - b.clientHeight;
  if (fromRange <= 0 || toRange <= 0) return 0;
  return Math.max(0, Math.min(toRange, (a.scrollTop / fromRange) * toRange));
}, [from, to]);
// sel의 scrollTop이 want에 올 때까지 rAF 단위로 기다린다(expect.poll의 긴 간격으로 시간을 흘리지 않는다).
const waitTop = (win, sel, want, timeout = 5000) => win.waitForFunction(
  ([sel, want, px]) => Math.abs(document.querySelector(sel).scrollTop - want) <= px, [sel, want, PX], { timeout });
// to가 from의 대응 위치에 올 때까지.
async function expectAligned(win, from, to, timeout = 5000) {
  const want = await targetTop(win, from, to);
  await waitTop(win, to, want, timeout);
  return want;
}
// 짧은 시간 검사: ms 동안 기다린 뒤에도 sel이 want에 머물러 있다.
async function expectStays(win, sel, want, ms) {
  await win.waitForTimeout(ms);
  expect(Math.abs((await top(win, sel)) - want)).toBeLessThanOrEqual(PX);
}
// 오른쪽 pane이 실제로 움직인 시각을 페이지 안에서 기록한다(테스트 프로세스의 왕복 지연이 끼지 않게).
const recordRight = (win) => win.evaluate((sel) => {
  const el = document.querySelector(sel);
  window.__wcSyncLog = [];
  if (el.__wcSyncRecorded) return;
  el.__wcSyncRecorded = true;
  el.addEventListener('scroll', () => window.__wcSyncLog.push({ t: performance.now(), top: el.scrollTop }), { passive: true });
}, RC);
const rightLog = (win) => win.evaluate(() => window.__wcSyncLog);
const firstNear = (log, want, after = 0) => log.find((entry) => entry.t >= after && Math.abs(entry.top - want) <= PX);
// scrollTop은 바로 바뀌지만 scroll 이벤트는 다음 프레임에 온다 — want에 닿은 기록이 실제로 남을 때까지 기다렸다가 그 기록을 돌려준다.
async function waitNear(win, want, after = 0, timeout = 2000) {
  await win.waitForFunction(
    ([want, after, px]) => (window.__wcSyncLog || []).some((entry) => entry.t >= after && Math.abs(entry.top - want) <= px),
    [want, after, PX], { timeout });
  return firstNear(await rightLog(win), want, after);
}

const status = (win) => win.locator('#pdf-status');
const pages = (left, right) => new RegExp(`L ${left}/\\d+\\s+R ${right}/\\d+`);

// ----- 작업 폴더 -----
// 자동 갱신 경로 두 가지를 끈다 — 그래야 수동·주기 Sync가 한 일만 본다.
//   · main의 폴더 감시(fs.watch)가 보내는 'workspace:changed' → 버리고 개수만 센다.
//   · 창이 포커스를 되찾을 때의 다시 읽기(window 'focus') → 캡처 단계에서 막는다.
async function isolateAutoRefresh(app, win) {
  await app.evaluate(({ BrowserWindow }) => {
    global.wcDroppedChanges = 0;
    for (const window of BrowserWindow.getAllWindows()) {
      const contents = window.webContents;
      const send = contents.send.bind(contents);
      contents.send = (channel, ...args) => {
        if (channel === 'workspace:changed') { global.wcDroppedChanges += 1; return; }
        send(channel, ...args);
      };
    }
  });
  await win.evaluate(() => window.addEventListener('focus', (event) => event.stopImmediatePropagation(), true));
}
const dropped = (app) => app.evaluate(() => global.wcDroppedChanges);
// 밖에서 파일을 바꾼 뒤: 감시가 알아챌 시간을 주고(알림은 위에서 버려진다) 화면이 아직 낡은 그대로인지 본다.
// 감시가 없는 볼륨이면 알림이 오지 않으므로 기다림에는 상한만 둔다.
async function watcherHadItsChance(app, before) {
  await expect.poll(() => dropped(app), { timeout: 3000 }).toBeGreaterThan(before).catch(() => {});
}

// 작업 폴더에 프로젝트 하나를 만든다(앱 밖에서 — 다른 기기가 동기화해 넣은 것과 같다).
function addProject(workspace, home, name, pageCount) {
  const papers = require('../../src/main/paperProjects');
  const catalog = require('../../src/main/workspaceProjects');
  const input = path.join(home, name + '.pdf');
  fs.writeFileSync(input, makePdf(pageCount, { height: 900, lines: 3 }));
  const paper = papers.ensure(workspace, input);
  catalog.ensureProject(workspace, '', paper);
}
// marker가 든 메모 파일(paper-notes.json)을 찾는다. 저장 위치는 가정하지 않고 샌드박스 전체에서 찾는다.
function findNotesFile(home, marker) {
  const stack = [home];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'profile') stack.push(full); continue; }
      if (entry.name !== 'paper-notes.json') continue;
      try { if (JSON.parse(fs.readFileSync(full, 'utf8')).general === marker) return full; } catch { /* 쓰는 중 */ }
    }
  }
  return null;
}
// 다른 기기의 동기화 도구처럼 임시 파일에 쓴 뒤 바꿔치기한다.
function rewriteGeneral(file, text) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  expect(typeof data.general).toBe('string');
  data.general = text;
  const temporary = path.join(path.dirname(file), `.paper-notes.${Date.now()}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(temporary, file);
}
const row = (win, kind, name) => win.locator(`.workspace-row[data-kind=${kind}]`).filter({ hasText: name });

// alpha 프로젝트를 열고 일반 메모를 써서 저장까지 끝낸다. 그 메모 파일의 경로를 돌려준다.
async function openAlphaWithNote(box, win, text) {
  await row(win, 'project', 'alpha.wcproj').click();
  await expect(win.locator('#pdf-total')).toHaveText('4', { timeout: 20000 });
  await expect(win.locator(L)).toHaveClass(/loaded/);
  await expect(win.locator('#btn-paper-notes')).toBeEnabled();
  if (await win.locator('#paper-notes').isHidden()) await win.click('#btn-paper-notes');
  await win.click('#note-tab-general');
  await expect(win.locator(EDITOR)).toBeEnabled();
  await win.fill(EDITOR, text);
  await expect(win.locator('.paper-notes-status')).toHaveText('저장됨'); // 저장 대기 중에는 다시 읽기를 건너뛴다
  let file = null;
  await expect.poll(() => (file = findNotesFile(box.home, text))).not.toBeNull();
  return file;
}

test('UI: Sync 버튼은 그대로 빠른 전환이고, 메뉴 버튼이 한국어 popover를 열며 Escape·버튼으로 닫힌다', async () => {
  test.setTimeout(60000);
  const box = sandbox({ pdfs: pair(3) });
  try {
    const win = await box.start();
    const menu = win.locator('#btn-sync-menu');
    const controls = ['#sync-left-now', '#sync-right-now', '#sync-pdf-interval', '#sync-workspace-now', '#sync-workspace-interval'];

    // 처음에는 닫혀 있다. 메뉴 버튼은 이름이 있는 진짜 button이고 Sync 버튼 곁에 보인다.
    await expectSync(win, true);
    await expect(menu).toBeVisible();
    expect(await menu.evaluate((el) => el.tagName)).toBe('BUTTON');
    expect(await menu.evaluate((el) => (el.getAttribute('aria-label') || el.title || el.textContent || '').trim())).not.toBe('');
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    for (const selector of controls) await expect(win.locator(selector)).toBeHidden();

    // Sync 버튼은 popover를 열지 않고 바로 ON/OFF를 바꾼다.
    await win.click('#btn-sync');
    await expectSync(win, false);
    for (const selector of controls) await expect(win.locator(selector)).toBeHidden();
    await win.click('#btn-sync');
    await expectSync(win, true);
    await expect(menu).toHaveAttribute('aria-expanded', 'false');

    // 열기: 다섯 컨트롤이 모두 보이고 창 안에 들어온다. 여는 것만으로 Sync 상태는 바뀌지 않는다.
    await openMenu(win);
    await expectSync(win, true);
    for (const selector of controls) {
      await expect(win.locator(selector)).toBeVisible();
      const box_ = await win.locator(selector).boundingBox();
      expect(box_.x).toBeGreaterThanOrEqual(0);
      expect(box_.y).toBeGreaterThanOrEqual(0);
      expect(box_.x + box_.width).toBeLessThanOrEqual(1280 + 0.5);
      expect(box_.y + box_.height).toBeLessThanOrEqual(800 + 0.5);
    }
    for (const selector of ['#sync-left-now', '#sync-right-now', '#sync-workspace-now']) {
      expect(await win.locator(selector).evaluate((el) => el.tagName)).toBe('BUTTON');
      await expect(win.locator(selector)).toBeEnabled();
      await expect(win.locator(selector)).toHaveText(KOREAN); // 한국어 UI
    }

    // 간격 선택지: 값은 ms, 이름은 한국어(0 = 실시간 / 주기 없음).
    const options = (selector) => win.locator(`${selector} option`).evaluateAll((items) => items.map((item) => item.value));
    const zeroLabel = (selector) => win.locator(`${selector} option[value="0"]`).evaluate((el) => el.textContent);
    expect(await win.locator('#sync-pdf-interval').evaluate((el) => el.tagName)).toBe('SELECT');
    expect(await win.locator('#sync-workspace-interval').evaluate((el) => el.tagName)).toBe('SELECT');
    expect(await options('#sync-pdf-interval')).toEqual(PDF_INTERVALS);
    expect(await options('#sync-workspace-interval')).toEqual(WORKSPACE_INTERVALS);
    expect(await zeroLabel('#sync-pdf-interval')).toMatch(KOREAN);
    expect(await zeroLabel('#sync-workspace-interval')).toMatch(KOREAN);
    await expect(win.locator('#sync-pdf-interval')).toHaveValue('0'); // 기본은 실시간(기존 동작)

    // Escape: 닫히고 초점이 메뉴 버튼으로 돌아온다. Sync 상태·간격은 그대로다.
    await win.keyboard.press('Escape');
    for (const selector of controls) await expect(win.locator(selector)).toBeHidden();
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    await expect(menu).toBeFocused();
    await expectSync(win, true);

    // 안쪽 컨트롤에 초점이 있어도 Escape 한 번에 닫힌다.
    await openMenu(win);
    await win.locator('#sync-pdf-interval').focus();
    await win.keyboard.press('Escape');
    await expect(win.locator('#sync-left-now')).toBeHidden();
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    await expect(win.locator('#sync-pdf-interval')).toHaveValue('0');

    // 메뉴 버튼을 다시 누르면 닫힌다(바깥 클릭 닫기와 겹쳐 다시 열리지 않는다).
    await openMenu(win);
    await menu.click();
    await expect(win.locator('#sync-left-now')).toBeHidden();
    await expect(menu).toHaveAttribute('aria-expanded', 'false');

    // popover를 여닫은 뒤에도 Sync 버튼은 한 번에 전환되고, popover를 다시 열지 않는다.
    await openMenu(win);
    await closeMenu(win);
    await win.click('#btn-sync');
    await expectSync(win, false);
    await expect(win.locator('#sync-left-now')).toBeHidden();
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
  } finally {
    await box.dispose();
  }
});

test('수동 동기: Sync가 꺼진 채로 왼쪽→오른쪽, 오른쪽→왼쪽을 한 번씩만 맞추고 Sync는 켜지 않는다', async () => {
  test.setTimeout(60000);
  // 쪽 수가 다른 두 문서 — 비율 대응이라 방향에 따라 목표 위치가 다르다.
  const box = sandbox({ pdfs: {
    'a-left.pdf': makePdf(6, { height: 900, lines: 3 }),
    'b-right.pdf': makePdf(3, { height: 900, lines: 5 }),
  } });
  try {
    const win = await box.start();
    await win.click('#btn-sync');
    await expectSync(win, false);

    // 꺼져 있으므로 왼쪽을 움직여도 오른쪽은 그대로다.
    const rightStart = await top(win, RC);
    await setTop(win, LC, 1500);
    await expectStays(win, RC, rightStart, 400);

    // 왼쪽 → 오른쪽 한 번.
    await menuClick(win, '#sync-left-now');
    const rightTarget = await expectAligned(win, LC, RC);
    expect(Math.abs(rightTarget - 1500)).toBeGreaterThan(50); // 같은 숫자를 베낀 것이 아니라 비율로 맞춘 것이다
    expect(Math.abs((await top(win, LC)) - 1500)).toBeLessThanOrEqual(PX); // 기준 쪽은 움직이지 않는다
    await expectSync(win, false);

    // 한 번뿐이다: 그 뒤에 왼쪽을 다시 움직여도 오른쪽은 따라오지 않는다.
    await setTop(win, LC, 2600);
    await expectStays(win, RC, rightTarget, 400);

    // 오른쪽 → 왼쪽 한 번(방금 닫혔을 수도 있는 popover를 다시 연다).
    await setTop(win, RC, 300);
    await expectStays(win, LC, 2600, 300);
    await menuClick(win, '#sync-right-now');
    const leftTarget = await expectAligned(win, RC, LC);
    expect(Math.abs(leftTarget - 2600)).toBeGreaterThan(50);
    expect(Math.abs((await top(win, RC)) - 300)).toBeLessThanOrEqual(PX);
    await expectSync(win, false);

    // 역방향도 한 번뿐이다.
    await setTop(win, RC, 900);
    await expectStays(win, LC, leftTarget, 400);

    // 같은 버튼을 연달아 눌러도 된다(두 번째에도 지금 위치로 맞춘다).
    await menuClick(win, '#sync-right-now');
    await expectAligned(win, RC, LC);
    await setTop(win, RC, 100);
    await menuClick(win, '#sync-right-now');
    await expectAligned(win, RC, LC);
    await expectSync(win, false);
    await expect(win.locator('#sync-pdf-interval')).toHaveValue('0'); // 수동 동기는 간격도 건드리지 않는다
  } finally {
    await box.dispose();
  }
});

test('수동 동기(한 쪽 보기): Sync가 꺼져 있어도 반대편을 같은 쪽 번호로 옮기고, 없는 쪽은 마지막 쪽에 맞춘다', async () => {
  test.setTimeout(60000);
  const box = sandbox({ pdfs: {
    'a-left.pdf': makePdf(5, { height: 900, lines: 3 }),
    'b-right.pdf': makePdf(3, { height: 900, lines: 5 }),
  } });
  try {
    const win = await box.start();
    await win.click('#btn-scroll-page');
    await expect(win.locator('#btn-scroll-page')).toHaveAttribute('aria-pressed', 'true');
    await win.click('#btn-sync');
    await expectSync(win, false);
    await expect(status(win)).toHaveText(pages(1, 1));

    // 왼쪽만 4쪽으로(꺼져 있으니 오른쪽은 1쪽 그대로).
    await win.hover(LC);
    for (let i = 0; i < 3; i++) await win.click('#btn-page-next');
    await expect(status(win)).toHaveText(pages(4, 1));

    // 왼쪽 → 오른쪽: 오른쪽은 3쪽뿐이라 마지막 쪽에 선다. 왼쪽은 그대로다.
    await menuClick(win, '#sync-left-now');
    await expect(status(win)).toHaveText(pages(4, 3));
    await expectSync(win, false);

    // 한 번뿐이다: 왼쪽을 더 넘겨도 오른쪽은 따라오지 않는다.
    await closeMenu(win);
    await win.hover(LC);
    await win.click('#btn-page-next');
    await expect(status(win)).toHaveText(pages(5, 3));
    await win.waitForTimeout(300);
    await expect(status(win)).toHaveText(pages(5, 3));

    // 오른쪽만 2쪽으로 되돌린 뒤 오른쪽 → 왼쪽.
    await win.hover(RC);
    await win.click('#btn-page-prev');
    await expect(status(win)).toHaveText(pages(5, 2));
    await menuClick(win, '#sync-right-now');
    await expect(status(win)).toHaveText(pages(2, 2));
    await expectSync(win, false);
    await expect(win.locator('#btn-scroll-page')).toHaveAttribute('aria-pressed', 'true'); // 보기 방식도 그대로다
  } finally {
    await box.dispose();
  }
});

test('자동 동기 간격: 쉬다가 움직이면 바로, 이어서 움직이면 간격이 찬 뒤 마지막 위치로 한 번만 따라오고, Sync를 끄면 밀린 동기는 버린다', async () => {
  test.setTimeout(90000);
  const INTERVAL = 2000;
  const box = sandbox({ pdfs: pair(6) });
  try {
    const win = await box.start();
    await expectSync(win, true);

    // 실시간(0): 곧바로 따라온다.
    await recordRight(win);
    const tRealtime = await setTop(win, LC, 400);
    const realtimeTarget = await expectAligned(win, LC, RC, 2000);
    expect((await waitNear(win, realtimeTarget)).t - tRealtime).toBeLessThan(500);

    await setInterval_(win, '#sync-pdf-interval', String(INTERVAL));
    await expectSync(win, true); // 간격을 골라도 Sync는 켜진 그대로다
    await win.waitForTimeout(150); // 간격을 바꾸며 전해진 마지막 스크롤의 메아리가 지나가게 한다(짧은 고정 대기)

    // (1) 쉬다가 움직인 첫 위치는 간격을 기다리지 않고 바로 전해진다.
    await recordRight(win);
    const tA = await setTop(win, LC, 900);
    const targetA = await expectAligned(win, LC, RC, 1500);
    const arrivedA = (await waitNear(win, targetA)).t;
    expect(arrivedA - tA).toBeLessThan(INTERVAL / 2);

    // (2) 간격 안에서 두 번 더 움직인다: B(지나가는 위치) → 250ms 뒤 C(마지막 위치).
    const tB = await win.evaluate((sel) => {
      const el = document.querySelector(sel);
      el.scrollTop = 1800;
      setTimeout(() => { el.scrollTop = 2700; }, 250);
      return performance.now();
    }, LC);
    // 간격이 차기 전에는 오른쪽이 A 자리에 머문다(짧은 시간 검사).
    await expectStays(win, RC, targetA, 800);
    // 간격이 차면 마지막 위치(C)로 온다.
    await waitTop(win, LC, 2700, 2000);
    const targetC = await expectAligned(win, LC, RC, INTERVAL + 3000);
    await waitNear(win, targetC, tB);
    const log = (await rightLog(win)).filter((entry) => entry.t >= tB);
    const arrivedC = firstNear(log, targetC);
    expect(arrivedC).toBeTruthy();
    // 직전 동기(A)에서 간격만큼 지난 뒤에야 왔다(타이머 오차만큼 여유를 둔다).
    expect(arrivedC.t - arrivedA).toBeGreaterThanOrEqual(INTERVAL - 150);
    expect(arrivedC.t - arrivedA).toBeLessThan(INTERVAL + 1500);
    // 지나간 위치(B)는 전하지 않았다 — 그 사이 오른쪽은 한 자리(C)로만 움직였다.
    expect(log.every((entry) => entry.t < arrivedC.t - 1 ? Math.abs(entry.top - targetA) <= PX : true)).toBe(true);
    expect(log.some((entry) => Math.abs(entry.top - 1800) <= 40)).toBe(false);
    // 마지막 동기 뒤에는 더 움직이지 않는다(남은 타이머가 없다).
    await expectStays(win, RC, targetC, 500);

    // (3) 밀린 동기가 있는 채로 Sync를 끄면 그 동기는 오지 않는다.
    await win.waitForTimeout(INTERVAL); // 다음 움직임이 다시 "쉬다가 움직인 것"이 되게 한 간격을 비운다
    await setTop(win, LC, 1200);
    const targetD = await expectAligned(win, LC, RC, 1500); // leading
    await setTop(win, LC, 3000); // 간격이 찰 때 전해질 움직임
    await win.click('#btn-sync');
    await expectSync(win, false);
    await expectStays(win, RC, targetD, INTERVAL + 400); // 간격을 넘겨 기다려도 오른쪽은 그대로다
    expect(Math.abs((await top(win, LC)) - 3000)).toBeLessThanOrEqual(PX);

    // 꺼진 뒤의 수동 동기는 지금 위치로 바로 맞춘다(간격을 기다리지 않는다).
    await recordRight(win);
    await openMenu(win);
    const tManual = await win.evaluate(() => performance.now());
    await win.click('#sync-left-now');
    const targetE = await expectAligned(win, LC, RC, 1500);
    expect((await waitNear(win, targetE)).t - tManual).toBeLessThan(INTERVAL / 2);
    await expectSync(win, false);
    await expect(win.locator('#sync-pdf-interval')).toHaveValue(String(INTERVAL));

    // 다시 실시간으로 돌리고 Sync를 켜면 예전처럼 곧바로 따라온다.
    await setInterval_(win, '#sync-pdf-interval', '0');
    await win.click('#btn-sync');
    await expectSync(win, true);
    await expectAligned(win, LC, RC, 2000);
    await win.waitForTimeout(150); // 켜면서 맞춘 스크롤의 메아리가 지나가게 한다
    await recordRight(win);
    const tBack = await setTop(win, LC, 500);
    const targetF = await expectAligned(win, LC, RC, 2000);
    expect((await waitNear(win, targetF)).t - tBack).toBeLessThan(500);
  } finally {
    await box.dispose();
  }
});

test('간격 설정 저장: 두 간격이 localStorage에 남고 다시 켜도 그대로이며, 남은 간격이 실제로 적용된다', async () => {
  test.setTimeout(90000);
  const box = sandbox({ pdfs: pair(6) });
  try {
    let win = await box.start();
    const storage = () => win.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
    // 고른 값이 localStorage의 어느 항목엔가 새로 적혔는가(키 이름은 구현에 맡긴다).
    const stored = async (before, value) => {
      const after = await storage();
      return Object.keys(after).some((key) => after[key] !== before[key] && String(after[key]).includes(value));
    };

    await openMenu(win);
    let before = await storage();
    await win.selectOption('#sync-pdf-interval', '2000');
    await expect.poll(() => stored(before, '2000')).toBe(true);
    await openMenu(win); // 고른 뒤 닫혔을 수도 있다
    before = await storage();
    await win.selectOption('#sync-workspace-interval', '300000');
    await expect.poll(() => stored(before, '300000')).toBe(true);

    // 닫았다 열어도(같은 실행 안) 고른 값이 보인다.
    await closeMenu(win);
    await openMenu(win);
    await expect(win.locator('#sync-pdf-interval')).toHaveValue('2000');
    await expect(win.locator('#sync-workspace-interval')).toHaveValue('300000');
    await closeMenu(win);

    // 다시 켠다(같은 프로필).
    await box.stop();
    win = await box.start();
    await openMenu(win);
    await expect(win.locator('#sync-pdf-interval')).toHaveValue('2000');
    await expect(win.locator('#sync-workspace-interval')).toHaveValue('300000');
    await closeMenu(win);

    // 값만 되살아난 것이 아니라 간격이 적용되어 있다: 이어진 움직임은 곧바로 전해지지 않는다.
    await expectSync(win, true);
    await setTop(win, LC, 800);
    const first = await expectAligned(win, LC, RC, 3000);
    await setTop(win, LC, 2400);
    await expectStays(win, RC, first, 600);
    await expectAligned(win, LC, RC, 5000); // 간격이 차면 따라온다

    // 다른 값으로 바꾼 것도 남는다(0 포함 — "없음"과 "저장된 0"을 혼동하지 않는다).
    await openMenu(win);
    await win.selectOption('#sync-pdf-interval', '0');
    await openMenu(win);
    await win.selectOption('#sync-workspace-interval', '0');
    await closeMenu(win);
    await box.stop();
    win = await box.start();
    await openMenu(win);
    await expect(win.locator('#sync-pdf-interval')).toHaveValue('0');
    await expect(win.locator('#sync-workspace-interval')).toHaveValue('0');
  } finally {
    await box.dispose();
  }
});

test('작업 폴더 수동 동기: 밖에서 생긴 프로젝트·폴더와 바뀐 메모를 버튼을 눌렀을 때 다시 읽는다', async () => {
  test.setTimeout(90000);
  const box = sandbox({ prepare: (workspace, home) => addProject(workspace, home, 'alpha', 4) });
  try {
    const win = await box.start();
    await isolateAutoRefresh(box.app, win);
    const mine = '이 Mac에서 쓴 일반 메모';
    const theirs = '다른 기기에서 고친 일반 메모';
    const notesFile = await openAlphaWithNote(box, win, mine);
    await setInterval_(win, '#sync-workspace-interval', '0'); // 주기 동기는 끈다 — 버튼만 본다

    // 앱 밖에서: 프로젝트 하나, 폴더 하나가 생기고 열려 있는 프로젝트의 메모가 바뀐다.
    let seen = await dropped(box.app);
    addProject(box.workspace, box.home, 'beta', 2);
    fs.mkdirSync(path.join(box.workspace, '외부폴더'));
    rewriteGeneral(notesFile, theirs);

    // 누르기 전에는 화면이 낡은 그대로다(감시 알림·포커스 갱신이 대신 해 준 것이 아니다).
    await watcherHadItsChance(box.app, seen);
    await expect(row(win, 'project', 'beta.wcproj')).toHaveCount(0);
    await expect(row(win, 'dir', '외부폴더')).toHaveCount(0);
    await expect(win.locator(EDITOR)).toHaveValue(mine);

    // 수동 동기 한 번: 프로젝트 목록과 메모가 디스크와 같아진다. 열려 있는 프로젝트·PDF Sync는 그대로다.
    await menuClick(win, '#sync-workspace-now');
    await expect(row(win, 'project', 'beta.wcproj')).toBeVisible();
    await expect(row(win, 'dir', '외부폴더')).toBeVisible();
    await expect(row(win, 'project', 'alpha.wcproj')).toBeVisible();
    await expect(win.locator(EDITOR)).toHaveValue(theirs);
    await expect(win.locator('#pdf-total')).toHaveText('4');
    await expectSync(win, true);
    // 읽기만 한다: 밖에서 쓴 메모 파일을 되쓰지 않는다.
    expect(JSON.parse(fs.readFileSync(notesFile, 'utf8')).general).toBe(theirs);

    // 밖에서 지운 것도 버튼을 눌러야 사라진다. 메모도 한 번 더 바뀐다.
    const again = '다른 기기에서 한 번 더 고친 메모';
    seen = await dropped(box.app);
    fs.rmSync(path.join(box.workspace, '외부폴더'), { recursive: true });
    rewriteGeneral(notesFile, again);
    await watcherHadItsChance(box.app, seen);
    await expect(row(win, 'dir', '외부폴더')).toBeVisible();
    await expect(win.locator(EDITOR)).toHaveValue(theirs);
    await menuClick(win, '#sync-workspace-now'); // popover가 닫혔든 열려 있든 다시 누를 수 있다
    await expect(row(win, 'dir', '외부폴더')).toHaveCount(0);
    await expect(row(win, 'project', 'beta.wcproj')).toBeVisible();
    await expect(win.locator(EDITOR)).toHaveValue(again);

    // 다시 읽은 뒤에도 메모는 평소처럼 고쳐지고 저장된다.
    await closeMenu(win);
    const edited = again + '\n이 Mac에서 덧붙인 줄';
    await win.fill(EDITOR, edited);
    await expect.poll(() => JSON.parse(fs.readFileSync(notesFile, 'utf8')).general).toBe(edited);
  } finally {
    await box.dispose();
  }
});

test('작업 폴더 주기 동기: PDF Sync와 무관하게 고른 주기로 다시 읽고, 0으로 돌리면 멈춘다', async () => {
  test.setTimeout(150000);
  const PERIOD = 10000; // 고를 수 있는 가장 짧은 주기
  const box = sandbox({ prepare: (workspace, home) => addProject(workspace, home, 'alpha', 4) });
  try {
    const win = await box.start();
    await isolateAutoRefresh(box.app, win);
    const mine = '주기 동기 전의 메모';
    const theirs = '주기 동기로 들어온 메모';
    const notesFile = await openAlphaWithNote(box, win, mine);

    // PDF Sync는 끄고 간격도 실시간 그대로 둔다 — 작업 폴더 주기는 그것과 따로 돈다.
    await win.click('#btn-sync');
    await expectSync(win, false);
    await setInterval_(win, '#sync-workspace-interval', String(PERIOD));

    // 첫 주기: 밖에서 생긴 프로젝트와 바뀐 메모가 아무것도 누르지 않아도 들어온다.
    let seen = await dropped(box.app);
    addProject(box.workspace, box.home, 'beta', 2);
    rewriteGeneral(notesFile, theirs);
    await watcherHadItsChance(box.app, seen);
    await expect(row(win, 'project', 'beta.wcproj')).toHaveCount(0); // 아직 주기가 차지 않았다
    await expect(win.locator(EDITOR)).toHaveValue(mine);
    await expect(row(win, 'project', 'beta.wcproj')).toBeVisible({ timeout: PERIOD + 5000 });
    await expect(win.locator(EDITOR)).toHaveValue(theirs, { timeout: PERIOD + 5000 });
    await expectSync(win, false); // 주기 동기가 PDF Sync를 켜지 않는다

    // 다음 주기: 한 번으로 끝나지 않고 되풀이된다.
    seen = await dropped(box.app);
    fs.mkdirSync(path.join(box.workspace, '둘째주기'));
    await watcherHadItsChance(box.app, seen);
    await expect(row(win, 'dir', '둘째주기')).toHaveCount(0);
    await expect(row(win, 'dir', '둘째주기')).toBeVisible({ timeout: PERIOD + 5000 });

    // 0으로 돌리면 멈춘다: 한 주기를 넘겨 기다려도 밖의 변경이 들어오지 않는다.
    await setInterval_(win, '#sync-workspace-interval', '0');
    const later = '주기를 끈 뒤에 바뀐 메모';
    fs.mkdirSync(path.join(box.workspace, '주기끔'));
    rewriteGeneral(notesFile, later);
    await win.waitForTimeout(PERIOD + 1500); // 가장 짧은 주기보다 길게 — 타이머가 남아 있었다면 이 안에 돈다
    await expect(row(win, 'dir', '주기끔')).toHaveCount(0);
    await expect(win.locator(EDITOR)).toHaveValue(theirs);

    // 주기가 꺼져 있어도 수동 동기는 된다.
    await menuClick(win, '#sync-workspace-now');
    await expect(row(win, 'dir', '주기끔')).toBeVisible();
    await expect(win.locator(EDITOR)).toHaveValue(later);
    await expectSync(win, false);
  } finally {
    await box.dispose();
  }
});
