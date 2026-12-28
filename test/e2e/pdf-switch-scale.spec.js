// test/e2e/pdf-switch-scale.spec.js
// 회귀: 사용자가 직접 정한 줌 배율이 Switch(좌우 교체) 후에도 유지되는지 검증한다.
// setDocument가 pdf.js 내부 배율을 초기화하므로, switchSides가 교체 전에 배율을 캡처해 다시 적용해야 한다.
const { test, expect, _electron: electron } = require('@playwright/test');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { makePdf } = require('../helpers/makePdf.js');

const MAIN = path.join(__dirname, '..', '..', 'src', 'main', 'main.js');

// 테스트마다 전용 샌드박스(작업 폴더·보관 폴더·제어 소켓·userData)를 쓴다. 앱이 Fit·Sync·배율·보기 형태를
// 작업 폴더의 프로젝트와 userData(localStorage)에 남기므로, 공유하면 앞 테스트의 상태가 다음 테스트의
// 시작 상태가 되어 배율·스크롤을 재는 테스트가 실행 순서에 따라 흔들린다.
let box = null;
const apps = [];
test.beforeEach(() => {
  box = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-swscale-'));
  for (const name of ['workspace', 'storage', 'ud']) fs.mkdirSync(path.join(box, name));
});
test.afterEach(async () => {
  for (const app of apps.splice(0)) await app.close().catch(() => {}); // 실패로 남은 앱이 폴더를 붙잡지 않게
  if (box) fs.rmSync(box, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  box = null;
});
async function launchApp(...files) {
  const app = await electron.launch({
    args: [MAIN, `--user-data-dir=${path.join(box, 'ud')}`, ...files],
    env: {
      ...process.env,
      WCOMPARE_WORKSPACE_DIR: path.join(box, 'workspace'),
      WCOMPARE_STORAGE_DIR: path.join(box, 'storage'),
      WCOMPARE_CONTROL_SOCKET: path.join(box, 'ipc.sock'),
    },
  });
  apps.push(app);
  return app;
}
const leftC = '.pdf-pane[data-side=left] .pdf-container';
const rightC = '.pdf-pane[data-side=right] .pdf-container';

// 두 파일은 화면은 같되 바이트가 다르다 — 내용이 같으면 앱이 둘을 한 문서로 볼 수 있다.
// %%EOF 뒤의 주석은 렌더·텍스트·쪽 수에 영향을 주지 않는다.
function writePair(tag) {
  const a = path.join(box, `wc-swscale-a-${tag}.pdf`);
  const b = path.join(box, `wc-swscale-b-${tag}.pdf`);
  fs.writeFileSync(a, makePdf(5, { height: 900 }));
  fs.writeFileSync(b, Buffer.concat([makePdf(5, { height: 900 }), Buffer.from('\n% wc-pair-b\n', 'latin1')]));
  return { a, b };
}

const pct = (win) => win.evaluate(() => {
  const m = /([0-9]+)%/.exec(document.getElementById('pdf-status').textContent || '');
  return m ? +m[1] : 0;
});

test('Switch: 사용자가 정한 줌 배율이 좌우 교체 후에도 유지된다', async () => {
  const { a, b } = writePair('keep' + Date.now());
  const app = await launchApp(a, b);
  const win = await app.firstWindow();
  await win.waitForSelector(`${rightC} canvas`, { timeout: 20000 });

  // 줌+ 3회 → fit 해제 + 배율 상승. 마지막 클릭이 상태에 반영될 때까지 기다린다.
  const base = await pct(win);
  for (let i = 0; i < 3; i++) await win.click('#btn-zoom-in');
  await expect(win.locator('#btn-fit')).toHaveText('Fit: OFF'); // 직접 배율 지정 → fit 해제
  await win.waitForFunction((b0) => {
    const m = /([0-9]+)%/.exec(document.getElementById('pdf-status').textContent || '');
    return m && +m[1] > b0;
  }, base, { timeout: 5000 });
  const zoomed = await pct(win);
  expect(zoomed).toBeGreaterThan(base);

  await win.click('#btn-switch');
  // 교체가 끝났는지: switch는 문서 객체를 맞바꾸므로 우측 canvas가 다시 렌더된다.
  await win.waitForSelector(`${rightC} canvas`, { timeout: 20000 });
  await win.waitForTimeout(400); // setScale/emit 반영 여유

  expect(await pct(win)).toBe(zoomed); // 배율이 초기화되지 않고 그대로 유지되어야 한다

  await app.close();
  fs.rmSync(a, { force: true }); fs.rmSync(b, { force: true });
});

test('Switch (Sync OFF): 배율은 side가 아니라 문서를 따라 좌우로 맞바뀐다', async () => {
  const { a, b } = writePair('swoff' + Date.now());
  const app = await launchApp(a, b);
  const win = await app.firstWindow();
  await win.waitForSelector(`${rightC} canvas`, { timeout: 20000 });

  await win.click('#btn-sync');
  await expect(win.locator('#btn-sync')).toHaveText('Sync: OFF');

  const overflowX = (sel) => win.evaluate((s) => {
    const el = document.querySelector(s);
    return el.scrollWidth - el.clientWidth;
  }, sel);
  const leftC = '.pdf-pane[data-side=left] .pdf-container';

  // 왼쪽 문서만 확대 — Sync OFF이므로 오른쪽은 그대로여야 한다
  for (let i = 0; i < 4; i++) {
    await win.evaluate((sel) => document.querySelector(sel).dispatchEvent(
      new WheelEvent('wheel', { deltaY: -120, ctrlKey: true, bubbles: true, cancelable: true }),
    ), leftC);
  }
  await win.waitForFunction((sel) => {
    const el = document.querySelector(sel);
    return (el.scrollWidth - el.clientWidth) > 10;
  }, leftC, { timeout: 5000 });
  expect(await overflowX(rightC)).toBeLessThanOrEqual(1);

  await win.click('#btn-switch');
  await win.waitForSelector(`${rightC} canvas`, { timeout: 20000 });
  await win.waitForTimeout(400); // setScale/emit 반영 여유

  // 확대했던 문서는 이제 right에 있으니 right가 커져 있어야 하고, left는 원래(작은) 배율이어야 한다
  expect(await overflowX(rightC)).toBeGreaterThan(10);
  expect(await overflowX(leftC)).toBeLessThanOrEqual(1);

  await app.close();
  fs.rmSync(a, { force: true }); fs.rmSync(b, { force: true });
});

test('Switch: Fit ON 상태에서는 교체 후에도 Fit이 유지된다', async () => {
  const { a, b } = writePair('fiton' + Date.now());
  const app = await launchApp(a, b);
  const win = await app.firstWindow();
  await win.waitForSelector(`${rightC} canvas`, { timeout: 20000 });
  await expect(win.locator('#btn-fit')).toHaveText('Fit: ON'); // 최초 로드는 page-width(fit ON)

  await win.click('#btn-switch');
  await win.waitForSelector(`${rightC} canvas`, { timeout: 20000 });
  await expect(win.locator('#btn-fit')).toHaveText('Fit: ON'); // 교체 후에도 fit 유지

  await app.close();
  fs.rmSync(a, { force: true }); fs.rmSync(b, { force: true });
});

test('Switch: 확대 상태에서 교체해도 가로 위치가 왼쪽에 붙지 않고 보던 자리를 유지한다', async () => {
  // 배율만 문서를 따라가고 가로 위치는 안 따라가면, 확대해서 가운데를 보다가 교체하는 순간
  // 새 pane의 scrollLeft가 0이라 페이지 왼쪽 끝에 붙어 나타난다(사용자 신고).
  const { a, b } = writePair('hpos' + Date.now());
  const app = await launchApp(a, b);
  const win = await app.firstWindow();
  await win.waitForSelector(`${rightC} canvas`, { timeout: 20000 });

  for (let i = 0; i < 5; i++) await win.click('#btn-zoom-in'); // 가로가 넘치도록 확대
  // 왼쪽을 가로 가운데쯤으로 옮긴다(끝이 아니라 중간이어야 "따라왔는지"를 잴 수 있다)
  const mid = await win.evaluate((s) => {
    const el = document.querySelector(s);
    el.scrollLeft = Math.round((el.scrollWidth - el.clientWidth) / 2);
    return el.scrollLeft;
  }, leftC);
  expect(mid).toBeGreaterThan(20); // 확대가 실제로 가로 넘침을 만들었다
  await win.waitForTimeout(300);

  await win.click('#btn-switch');
  await win.waitForTimeout(500);

  // 교체 뒤에도 가로 위치가 0(왼쪽 끝)으로 떨어지지 않았다
  const after = await win.evaluate((sels) => ({
    l: document.querySelector(sels[0]).scrollLeft,
    r: document.querySelector(sels[1]).scrollLeft,
  }), [leftC, rightC]);
  expect(after.l).toBeGreaterThan(mid * 0.5);
  expect(after.r).toBeGreaterThan(mid * 0.5);

  await app.close();
  fs.rmSync(a, { force: true }); fs.rmSync(b, { force: true });
});
