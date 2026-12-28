// test/e2e/presentation.spec.js
// 발표 모드를 실제 Electron으로 확인한다.
//  - 모니터 두 대: 메인 창은 발표자 화면(#presenter), 따로 뜨는 청중 창은 슬라이드·판서만 보여 준다.
//  - 모니터 한 대: 청중 창 없이 메인 창에 슬라이드만 띄운다.
// 진짜 모니터는 건드리지 않는다. 메인 프로세스의 electron.screen 조회 함수만 가짜로 바꿔
// 모니터가 한 대/두 대인 것처럼 보이게 하고, 창은 WCOMPARE_HIDE_WINDOW=1로 숨긴 채 돌린다.
const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makePdf } = require('../helpers/makePdf');

const MAIN = path.resolve(__dirname, '../../src/main/main.js');
const PAGES = 4;
const FAKE_DISPLAY = 990002;
// 발표자만 봐야 하는 글자. 파일 이름(발표 제목)과 노트에 심고, 청중 쪽 어디에도 없어야 한다.
const TITLE_SENTINEL = 'wc-private-title-7f3a91';
const NOTE_SENTINEL = 'wc-private-note-c40d2e';
const FRAME_KEYS = ['image', 'strokes', 'pointer', 'blank', 'zoom', 'center'];
const SURFACE = '#presenter canvas.slide-surface';

let box = null;
let app = null;

test.beforeEach(() => {
  test.setTimeout(90000);
  box = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-present-')));
  for (const name of ['workspace', 'storage', 'profile']) fs.mkdirSync(path.join(box, name));
});
test.afterEach(async () => {
  await app?.close().catch(() => {});
  app = null;
  if (box) fs.rmSync(box, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  box = null;
});

// 16:9 슬라이드 네 장짜리 PDF를 열고, 모니터 조회와 청중 창으로 가는 프레임 기록을 심는다.
async function launch({ dual }) {
  const pdf = path.join(box, TITLE_SENTINEL + '.pdf');
  fs.writeFileSync(pdf, makePdf(PAGES, { width: 960, height: 540 }));
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  app = await electron.launch({
    executablePath,
    args: [...(executablePath ? [] : [MAIN]), '--user-data-dir=' + path.join(box, 'profile'), pdf],
    env: {
      ...process.env,
      WCOMPARE_STORAGE_DIR: path.join(box, 'storage'),
      WCOMPARE_WORKSPACE_DIR: path.join(box, 'workspace'),
      WCOMPARE_CONTROL_SOCKET: path.join(box, 'ipc.sock'),
      ...(process.env.WCOMPARE_SHOW_WINDOW ? {} : { WCOMPARE_HIDE_WINDOW: '1' }),
    },
  });
  const win = await app.firstWindow();
  const primary = await app.evaluate(({ app, screen }, { dual, fakeId }) => {
    // 1번은 진짜 주 모니터 그대로, 2번은 그 오른쪽에 있다고 꾸민 1280x720 프로젝터.
    const primary = screen.getPrimaryDisplay();
    const bounds = { x: primary.bounds.x + primary.bounds.width, y: primary.bounds.y, width: 1280, height: 720 };
    const projector = {
      ...primary, id: fakeId, label: 'Fake Projector', internal: false, scaleFactor: 1,
      bounds, workArea: { ...bounds }, size: { width: 1280, height: 720 }, workAreaSize: { width: 1280, height: 720 },
    };
    const all = dual ? [primary, projector] : [primary];
    const at = (x, y) => all.find(({ bounds: b }) => x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height) || primary;
    screen.getAllDisplays = () => all;
    screen.getPrimaryDisplay = () => primary;
    screen.getDisplayMatching = rect => at(rect.x + rect.width / 2, rect.y + rect.height / 2);
    screen.getDisplayNearestPoint = point => at(point.x, point.y);

    // 이후에 만들어지는 창(청중 창)으로 가는 프레임을 기록한다. 이미지는 크므로 길이와 체크섬만 남긴다.
    global.presentFrames = [];
    app.on('browser-window-created', (_event, created) => {
      const contents = created.webContents;
      const send = contents.send.bind(contents);
      contents.send = (channel, ...args) => {
        if (channel === 'presentation:frame' && args[0] && typeof args[0] === 'object') {
          const { image, ...rest } = args[0];
          let sum = 0;
          if (typeof image === 'string') for (let i = 0; i < image.length; i += 53) sum = (sum * 31 + image.charCodeAt(i)) >>> 0;
          global.presentFrames.push({
            keys: Object.keys(args[0]),
            image: typeof image === 'string' ? { head: image.slice(0, 23), length: image.length, sum } : null,
            rest: JSON.stringify(rest),
          });
        }
        return send(channel, ...args);
      };
    });
    return primary.id;
  }, { dual, fakeId: FAKE_DISPLAY });
  await expect(win.locator('#pdf-total')).toHaveText(String(PAGES), { timeout: 20000 });
  await win.waitForSelector('.pdf-pane.loaded canvas', { timeout: 20000 });
  return { win, primary };
}

const frames = async () => (await app.evaluate(() => global.presentFrames)).map(f => ({ ...f, data: JSON.parse(f.rest) }));
// 슬라이드가 바뀐 횟수: 이미지가 실린 프레임 중 바로 앞과 다른 것만 센다.
const slideImages = list => list.filter(f => f.image)
  .filter((f, i, all) => i === 0 || f.image.sum !== all[i - 1].image.sum || f.image.length !== all[i - 1].image.length);
const lastValue = (list, key) => list.filter(f => key in f.data).pop()?.data[key];
const windowCount = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

// 가장 큰 슬라이드 캔버스에 실제로 무엇이 그려졌는지: 밝은 픽셀 비율과 내용 체크섬.
const paint = (page, selector) => page.evaluate(selector => {
  const canvas = [...document.querySelectorAll(selector)]
    .filter(c => c.width && c.height && c.getClientRects().length)
    .sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
  if (!canvas) return { bright: -1, sum: 0 };
  const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
  let bright = 0, sum = 0;
  for (let i = 0; i < data.length; i += 4) {
    const v = data[i] + data[i + 1] + data[i + 2];
    if (v > 600) bright++;
    sum = (sum * 31 + v) >>> 0;
  }
  return { bright: bright / (data.length / 4), sum };
}, selector);
const bright = (page, selector) => async () => (await paint(page, selector)).bright;
const checksum = (page, selector) => async () => (await paint(page, selector)).sum;

// 설정 화면을 거쳐 발표를 시작한다. 청중 모니터를 고르는 칸이 있으면 가짜 프로젝터를 고른다.
async function begin(win, audienceId = null) {
  await expect(win.locator('#btn-present')).toBeEnabled();
  await win.click('#btn-present');
  await expect(win.locator('#present-start')).toBeVisible();
  await expect(win.locator('#presenter')).toBeHidden(); // 설정을 마치기 전에는 발표 화면이 뜨지 않는다
  if (audienceId !== null) {
    await win.evaluate(id => {
      const root = document.getElementById('present-start').closest('dialog, [role=dialog], form') || document;
      for (const select of root.querySelectorAll('select')) {
        if (select.value === id || ![...select.options].some(option => option.value === id)) continue;
        select.value = id;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }
      const radio = root.querySelector(`input[type=radio][value="${id}"]`);
      if (radio && !radio.checked) radio.click();
    }, String(audienceId));
  }
  await win.click('#present-start');
  await expect(win.locator('#presenter')).toBeVisible();
  await expect(win.locator('#present-start')).toBeHidden();
}

async function audiencePage(win) {
  await expect.poll(() => app.windows().filter(page => page !== win).length, { timeout: 15000 }).toBe(1);
  const page = app.windows().find(other => other !== win);
  await page.waitForSelector('#stage canvas');
  return page;
}

// 발표가 끝난 뒤: 발표 화면·설정·청중 창이 남지 않고 메인 창이 원래대로 돌아온다.
async function expectClean(win) {
  await expect(win.locator('#presenter')).toBeHidden();
  await expect(win.locator('#present-start')).toBeHidden();
  await expect.poll(windowCount).toBe(1);
  expect(app.windows()).toHaveLength(1);
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isFullScreen())).toBe(false);
  await expect(win.locator('#btn-present')).toBeEnabled();
}

test('모니터 두 대: 발표자 화면은 메인 창에, 청중 창에는 슬라이드와 판서만', async () => {
  const { win, primary } = await launch({ dual: true });

  // preload 계약: 지금 창이 있는 모니터와 고를 수 있는 모니터 목록.
  const info = await win.evaluate(() => window.wcompare.presentation.displays());
  expect(info.current).toBe(primary);
  expect(info.displays.map(d => d.id)).toEqual([primary, FAKE_DISPLAY]);
  expect(info.displays[1]).toMatchObject({ width: 1280, height: 720 });
  expect(typeof info.displays[1].label).toBe('string');

  // 1쪽에 쪽 메모를 실제 메모 칸으로 써 둔다. 발표를 시작하면 이 메모가 발표자 노트가 된다.
  await expect(win.locator('#btn-paper-notes')).toBeEnabled();
  if (await win.locator('#paper-notes').isHidden()) await win.click('#btn-paper-notes');
  await win.click('#note-tab-page');
  await expect(win.locator('.paper-notes-pagehead')).toContainText('1쪽 메모');
  await expect(win.locator('#paper-notes textarea')).toBeEnabled();
  await win.fill('#paper-notes textarea', NOTE_SENTINEL);
  await expect(win.locator('.paper-notes-status')).toHaveText('저장됨');
  await win.evaluate(() => document.activeElement?.blur());

  await begin(win, FAKE_DISPLAY);
  const audience = await audiencePage(win);
  const presenter = win.locator('#presenter');
  const stage = '#stage canvas';
  const nextImg = presenter.locator('img.pz-next-img');
  const notes = presenter.locator('.pz-notes-body');
  const elapsed = presenter.locator('.pz-elapsed[role=timer]');
  const pause = presenter.locator('.pz-timer button').first();

  // 발표자 화면: 현재 슬라이드는 캔버스 한 장, 다음 슬라이드는 디코드된 이미지. 청중 창: 실제로 그려진 1쪽.
  await expect(presenter).toHaveAttribute('data-layout', 'presenter');
  await expect(presenter.locator('.pz-stage canvas.slide-surface')).toHaveCount(1);
  await expect(win.locator(SURFACE)).toHaveCount(1);
  await expect(win.locator('#present-count')).toHaveText(`1 / ${PAGES}`);
  await expect.poll(async () => slideImages(await frames()).length, { timeout: 20000 }).toBe(1);
  const first = slideImages(await frames())[0].image;
  expect(first.head).toMatch(/^data:image\/(jpeg|png);base64,/);
  expect(first.length).toBeGreaterThan(2000);
  await expect.poll(bright(audience, stage), { timeout: 15000 }).toBeGreaterThan(0.2);
  await expect.poll(bright(win, SURFACE), { timeout: 15000 }).toBeGreaterThan(0.2);
  // 다음 슬라이드 미리 보기: 2쪽 이미지가 실제로 디코드되어 있고, 지금 청중에게 나간 1쪽과는 다른 그림이다.
  const preview = () => nextImg.evaluate(img => {
    const src = img.getAttribute('src') || '';
    let sum = 0;
    for (let i = 0; i < src.length; i += 53) sum = (sum * 31 + src.charCodeAt(i)) >>> 0; // launch()의 프레임 체크섬과 같은 식
    return { head: src.slice(0, 23), length: src.length, sum, decoded: img.complete && img.naturalWidth > 0 && img.naturalHeight > 0,
      ratio: img.naturalHeight ? img.naturalWidth / img.naturalHeight : 0 };
  });
  await expect.poll(async () => (await preview()).decoded, { timeout: 15000 }).toBe(true);
  const upcoming = await preview();
  expect(upcoming.head).toMatch(/^data:image\/(jpeg|png);base64,/);
  expect(upcoming.ratio).toBeCloseTo(16 / 9, 1);
  expect({ length: upcoming.length, sum: upcoming.sum }).not.toEqual({ length: first.length, sum: first.sum });
  await expect(presenter.locator('.pz-next h3')).toHaveText('다음 슬라이드 · 2');

  // 발표자 노트: 방금 쓴 1쪽 메모가 읽기 전용으로 보인다(발표 화면에는 글을 고칠 칸이 없다).
  await expect(notes).toHaveText(NOTE_SENTINEL);
  await expect(notes).not.toHaveClass(/pz-empty/);
  expect(await notes.evaluate(node => node.isContentEditable)).toBe(false);
  await expect(presenter.locator('textarea, input, [contenteditable]')).toHaveCount(0);

  // 타이머: 흐르다가, 일시정지하면 멈추고, 다시 누르면 이어 흐른다.
  await expect(elapsed).toHaveText(/^\d{2}:\d{2}$/);
  await expect(elapsed).not.toHaveText('00:00', { timeout: 5000 });
  await expect(pause).toHaveAttribute('aria-label', '타이머 일시정지');
  await pause.click();
  await expect(pause).toHaveAttribute('aria-label', '타이머 계속');
  await expect(elapsed).toHaveClass(/pz-paused/);
  const stopped = await elapsed.textContent();
  await win.waitForTimeout(1600);
  expect(await elapsed.textContent()).toBe(stopped);
  await pause.click();
  await expect(pause).toHaveAttribute('aria-label', '타이머 일시정지');
  await expect(elapsed).not.toHaveClass(/pz-paused/);
  await expect(elapsed).not.toHaveText(stopped, { timeout: 5000 });

  // 다음(버튼) → 2쪽. 청중이 받는 그림은 미리 보기에 있던 바로 그 그림이고, 양쪽 화면이 실제로 바뀐다.
  let shown = await paint(audience, stage);
  let mine = await paint(win, SURFACE);
  await win.click('#present-next');
  await expect.poll(async () => slideImages(await frames()).length).toBe(2);
  const second = slideImages(await frames())[1].image;
  expect({ length: second.length, sum: second.sum }).toEqual({ length: upcoming.length, sum: upcoming.sum });
  await expect.poll(checksum(audience, stage)).not.toBe(shown.sum);
  await expect.poll(bright(audience, stage)).toBeGreaterThan(0.2);
  await expect.poll(checksum(win, SURFACE)).not.toBe(mine.sum);
  await expect(win.locator('#present-count')).toHaveText(`2 / ${PAGES}`);
  await expect(presenter.locator('.pz-next h3')).toHaveText('다음 슬라이드 · 3');
  await expect.poll(async () => { const p = await preview(); return p.decoded && p.sum !== upcoming.sum; }).toBe(true);
  // 메모가 없는 쪽에서는 1쪽 메모가 남지 않는다.
  await expect(notes).toHaveClass(/pz-empty/);
  await expect(notes).toHaveText('이 슬라이드에는 발표자 노트가 없습니다.');

  // 청중 창에서 누른 키는 명령으로 발표자에게 넘어온다 → 3쪽.
  shown = await paint(audience, stage);
  await audience.keyboard.press('ArrowRight');
  await expect.poll(async () => slideImages(await frames()).length).toBe(3);
  await expect.poll(checksum(audience, stage)).not.toBe(shown.sum);
  await expect(win.locator('#present-count')).toHaveText(`3 / ${PAGES}`);

  // 펜: 현재 슬라이드 위를 끌면 정규화된 획이 청중에게 가고, 슬라이드 이미지는 다시 보내지 않는다.
  const imagesBeforeInk = (await frames()).filter(f => f.image).length;
  const clearInk = presenter.locator('button[aria-label="이 슬라이드 잉크 모두 지우기"]');
  await expect(clearInk).toBeDisabled();
  shown = await paint(audience, stage);
  mine = await paint(win, SURFACE);
  await win.click('#present-pen');
  await expect(win.locator('#present-pen')).toHaveAttribute('aria-pressed', 'true');
  await expect(presenter).toHaveAttribute('data-tool', 'pen');
  const rect = await win.evaluate(selector => {
    const r = [...document.querySelectorAll(selector)].map(c => c.getBoundingClientRect())
      .sort((a, b) => b.width * b.height - a.width * a.height)[0];
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, SURFACE);
  const at = (fx, fy) => [rect.x + rect.width * fx, rect.y + rect.height * fy];
  await win.mouse.move(...at(0.4, 0.45));
  await win.mouse.down();
  await win.mouse.move(...at(0.6, 0.55), { steps: 8 });
  await win.mouse.up();
  await expect.poll(async () => (lastValue(await frames(), 'strokes') || []).length).toBeGreaterThanOrEqual(1);
  const stroke = lastValue(await frames(), 'strokes').pop();
  expect(typeof stroke.color).toBe('string');
  expect(stroke.width).toBeGreaterThan(0);
  expect(stroke.width).toBeLessThan(0.2);
  expect(stroke.points.length).toBeGreaterThanOrEqual(2);
  for (const [x, y] of stroke.points) {
    expect(x).toBeGreaterThanOrEqual(0); expect(x).toBeLessThanOrEqual(1);
    expect(y).toBeGreaterThanOrEqual(0); expect(y).toBeLessThanOrEqual(1);
  }
  const xs = stroke.points.map(p => p[0]);
  expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(0.05);
  await expect.poll(checksum(audience, stage)).not.toBe(shown.sum);
  await expect.poll(checksum(win, SURFACE)).not.toBe(mine.sum); // 발표자 화면에도 같은 획이 그려진다
  await expect(clearInk).toBeEnabled();

  // 검은 화면(B) ↔ 복귀. 청중 화면만 가려지고, 발표자는 슬라이드를 계속 보며 배지로 상태를 안다.
  const badge = presenter.locator('.pz-badge');
  await win.keyboard.press('b');
  await expect.poll(async () => lastValue(await frames(), 'blank')).toBe('black');
  await expect.poll(bright(audience, stage)).toBe(0);
  await expect(badge).toHaveText('청중 화면: 검은 화면');
  expect((await paint(win, SURFACE)).bright).toBeGreaterThan(0.2);
  await win.keyboard.press('b');
  await expect.poll(async () => lastValue(await frames(), 'blank') || null).toBeNull();
  await expect.poll(bright(audience, stage)).toBeGreaterThan(0.2);
  await expect(badge).toHaveText('');
  expect((await frames()).filter(f => f.image).length).toBe(imagesBeforeInk);

  // 청중 쪽에는 슬라이드 캔버스뿐: 컨트롤·글자·메인 창 API·발표자 전용 정보가 없다.
  const seen = await audience.evaluate(() => ({
    html: document.documentElement.outerHTML,
    text: document.body.innerText.trim(),
    controls: document.querySelectorAll('button, input, textarea, select, a').length,
    mainApi: typeof window.wcompare,
  }));
  expect(seen).toMatchObject({ text: '', controls: 0, mainApi: 'undefined' });
  const all = await frames();
  for (const frame of all) expect(FRAME_KEYS).toEqual(expect.arrayContaining(frame.keys));
  for (const sentinel of [TITLE_SENTINEL, NOTE_SENTINEL]) {
    expect(seen.html).not.toContain(sentinel);
    expect(all.map(f => f.rest).join('\n')).not.toContain(sentinel);
  }

  // ESC: 펜을 쥔 상태의 첫 ESC는 펜만 내려놓고(PowerPoint와 같다), 다음 ESC가 쇼를 마친다.
  await win.keyboard.press('Escape');
  await expect(presenter).toHaveAttribute('data-tool', 'none');
  await expect(win.locator('#present-pen')).toHaveAttribute('aria-pressed', 'false');
  await expect(presenter).toBeVisible();
  await win.keyboard.press('Escape');
  await expectClean(win);
  await expect(win.locator('#pdf-page')).toHaveValue('3'); // 발표하던 쪽으로 돌아온다
});

test('청중 창이 갑자기 닫혀도 발표자 화면이 남지 않고, 다시 시작할 수 있다', async () => {
  const { win } = await launch({ dual: true });
  await begin(win, FAKE_DISPLAY);
  await audiencePage(win);
  await expect.poll(async () => slideImages(await frames()).length, { timeout: 20000 }).toBe(1);

  // 프로젝터 선이 빠진 것처럼 청중 창만 없앤다.
  await app.evaluate(({ BrowserWindow }) => {
    const [, ...others] = BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id);
    for (const other of others) other.destroy();
  });
  await expectClean(win);

  // 남은 상태 없이 다시 시작되고, 새 청중 창도 슬라이드를 받는다.
  await begin(win, FAKE_DISPLAY);
  const audience = await audiencePage(win);
  await expect.poll(bright(audience, '#stage canvas'), { timeout: 15000 }).toBeGreaterThan(0.2);
  await win.click('#present-exit');
  await expectClean(win);
});

test('모니터 한 대: 청중 창 없이 메인 창에 슬라이드만 띄운다', async () => {
  const { win, primary } = await launch({ dual: false });
  const info = await win.evaluate(() => window.wcompare.presentation.displays());
  expect(info.displays.map(d => d.id)).toEqual([primary]);

  await begin(win);
  await expect.poll(bright(win, SURFACE), { timeout: 20000 }).toBeGreaterThan(0.2);
  // 슬라이드 한 장만 보이고(다음 슬라이드 미리보기 없음) 다른 창은 뜨지 않는다.
  const visible = () => win.evaluate(selector =>
    [...document.querySelectorAll(selector)].filter(c => c.getClientRects().length && getComputedStyle(c).visibility !== 'hidden').length, SURFACE);
  expect(await visible()).toBe(1);
  expect(await windowCount()).toBe(1);
  expect((await frames()).length).toBe(0);

  const shown = await paint(win, SURFACE);
  await win.keyboard.press('ArrowRight');
  await expect.poll(checksum(win, SURFACE)).not.toBe(shown.sum);
  await expect.poll(bright(win, SURFACE)).toBeGreaterThan(0.2);

  await win.keyboard.press('Escape');
  await expectClean(win);
  await expect(win.locator('#pdf-page')).toHaveValue('2');
});
