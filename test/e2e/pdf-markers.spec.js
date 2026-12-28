// test/e2e/pdf-markers.spec.js — 형광펜/밑줄 마커.
// 핵심 리스크: 줌하면 PDFPageView.reset()이 페이지 div의 "pdf.js가 모르는 자식"을 전부 지운다.
// 마커가 pagerendered에서 다시 붙지 않으면 확대하는 순간 사라진다.
const { test, expect, _electron: electron } = require('@playwright/test');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { makePdf } = require('../helpers/makePdf.js');

const MAIN = path.join(__dirname, '..', '..', 'src', 'main', 'main.js');

const L = '.pdf-pane[data-side=left]';
const R = '.pdf-pane[data-side=right]';

// 테스트마다 일회용 폴더 하나에 PDF·userData·저장소·작업 폴더를 모두 둔다. 마커는 PDF 내용(바이트)에 묶여
// 저장소에 남으므로, 같은 내용의 PDF를 쓰는 테스트끼리 저장소를 나눠 쓰면 앞 테스트의 마커가 쌓여 보인다.
// userData도 함께 격리해 렌더러가 localStorage에 남기는 UI 상태(보기 형태, Night, Dict)가 새지 않게 한다.
let current = null;

async function launch(...pdfs) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-mk-')));
  current = { root, app: null };
  const dir = name => {
    const target = path.join(root, name);
    fs.mkdirSync(target);
    return target;
  };
  const files = pdfs.map((bytes, i) => {
    const file = path.join(root, `doc-${i}.pdf`);
    fs.writeFileSync(file, bytes);
    return file;
  });
  const app = current.app = await electron.launch({
    args: [MAIN, `--user-data-dir=${dir('profile')}`, ...files],
    env: { ...process.env, WCOMPARE_STORAGE_DIR: dir('local'), WCOMPARE_WORKSPACE_DIR: dir('workspace'),
      WCOMPARE_CONTROL_SOCKET: path.join(root, 'ipc.sock') },
  });
  return { app, win: await app.firstWindow() };
}

test.afterEach(async () => {
  const { root, app } = current || {};
  current = null;
  await app?.close().catch(() => {});
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const pair = () => [makePdf(5, { height: 900 }), makePdf(3, { height: 900 })];

// 1쪽의 "Page 1" 텍스트를 선택한다 (textLayer의 선택은 평범한 DOM Selection)
const selectFirstSpan = (win, pane) => win.evaluate((sel) => {
  const span = document.querySelector(`${sel} .textLayer span`);
  const range = document.createRange();
  range.selectNodeContents(span);
  const s = window.getSelection();
  s.removeAllRanges();
  s.addRange(range);
}, pane);

const mark = (win, kind) => win.evaluate((k) => window.dispatchEvent(new KeyboardEvent('keydown', {
  key: k, shiftKey: true, metaKey: true, ctrlKey: true, bubbles: true, cancelable: true,
})), kind === 'highlight' ? 'H' : 'U');

test('드래그 선택 후 형광펜/밑줄 마커가 생긴다', async () => {
  const { app, win } = await launch(...pair());
  await win.waitForSelector(`${L} .textLayer span`, { timeout: 20000 });

  await selectFirstSpan(win, L);
  await mark(win, 'highlight');
  await expect(win.locator(`${L} .wc-mark-highlight`)).toHaveCount(1);

  await selectFirstSpan(win, L);
  await mark(win, 'underline');
  await expect(win.locator(`${L} .wc-mark-underline`)).toHaveCount(1);

  // 실제 PDF 캔버스의 마지막 잉크 픽셀을 기준으로 위치를 잰다. 브라우저의
  // Range line box는 글자보다 크므로 그 경계를 기준으로 검사하면 회귀를 놓친다.
  const gap = await win.evaluate((pane) => {
    const span = document.querySelector(`${pane} .textLayer span`);
    const selected = span.getBoundingClientRect();
    const canvas = document.querySelector(`${pane} .pdfViewer .page canvas`);
    const canvasBox = canvas.getBoundingClientRect();
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const px = (x) => Math.round((x - canvasBox.left) * canvas.width / canvasBox.width);
    const py = (y) => Math.round((y - canvasBox.top) * canvas.height / canvasBox.height);
    const x1 = Math.max(0, px(selected.left + 2));
    const x2 = Math.min(canvas.width, px(selected.right - 2));
    const y1 = Math.max(0, py(selected.top - 3));
    const y2 = Math.min(canvas.height, py(selected.bottom + 3));
    const img = ctx.getImageData(x1, y1, x2 - x1, y2 - y1);
    let lastInk = -1;
    for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
      const i = (y * img.width + x) * 4;
      if (img.data[i] < 100 && img.data[i + 1] < 100 && img.data[i + 2] < 100) lastInk = y;
    }
    const inkBottom = canvasBox.top + (y1 + lastInk + 1) * canvasBox.height / canvas.height;
    const highlight = document.querySelector(`${pane} .wc-mark-highlight`).getBoundingClientRect();
    const underline = document.querySelector(`${pane} .wc-mark-underline`).getBoundingClientRect();
    return { highlight: highlight.bottom - inkBottom, underline: underline.top - inkBottom, height: highlight.height };
  }, L);
  expect(gap.highlight).toBeGreaterThanOrEqual(0.5);
  expect(gap.highlight).toBeLessThanOrEqual(2.5);
  expect(gap.underline).toBeGreaterThanOrEqual(0.5);
  expect(gap.underline).toBeLessThanOrEqual(2.5);
  expect(gap.height).toBeLessThan(60); // 원래 28pt 제목의 선택 line box는 약 65px

  // 반대편에는 생기지 않는다
  await expect(win.locator(`${R} .wc-mark`)).toHaveCount(0);

  await app.close();
});

test('여러 줄 선택: 줄당 사각형 하나로 합쳐 겹치지 않는다', async () => {
  // getClientRects()는 한 줄마다 거의 같은 사각형을 2개씩 준다 → 그대로 그리면
  // 형광펜이 진해지고 밑줄이 굵어진다. 저장 전에 줄당 하나로 합쳐야 한다.
  const { app, win } = await launch(makePdf(1, { height: 900, lines: 6, lineStep: 16 })); // 선택 line box보다 촘촘한 행간
  await win.waitForSelector(`${L} .textLayer span`, { timeout: 20000 });

  // 페이지의 모든 줄을 한 번에 선택
  await win.evaluate((sel) => {
    const spans = [...document.querySelectorAll(`${sel} .textLayer span`)];
    const range = document.createRange();
    range.setStartBefore(spans[0]);
    range.setEndAfter(spans[spans.length - 1]);
    const s = window.getSelection();
    s.removeAllRanges();
    s.addRange(range);
  }, L);
  await mark(win, 'highlight');

  const geo = await win.evaluate((sel) => {
    const rc = [...document.querySelectorAll(`${sel} .wc-mark`)]
      .map((e) => e.getBoundingClientRect()).sort((x, y) => x.top - y.top);
    let overlaps = 0;
    for (let i = 1; i < rc.length; i++) if (rc[i].top < rc[i - 1].bottom - 1) overlaps++;
    return { count: rc.length, overlaps };
  }, L);
  expect(geo.count).toBeGreaterThanOrEqual(6); // 줄 수만큼 (2배가 아니라)
  expect(geo.overlaps).toBe(0);                // 세로로 겹치는 사각형이 없다

  await app.close();
});

test('마커는 페이지 안의 상대 위치로 저장된다 (줌해도 비율 유지)', async () => {
  const { app, win } = await launch(...pair());
  await win.waitForSelector(`${L} .textLayer span`, { timeout: 20000 });

  await selectFirstSpan(win, L);
  await mark(win, 'highlight');
  await expect(win.locator(`${L} .wc-mark-highlight`)).toHaveCount(1);

  // 마커가 덮은 영역이 textLayer 대비 차지하는 비율
  const ratio = () => win.evaluate((sel) => {
    const tl = document.querySelector(`${sel} .textLayer`).getBoundingClientRect();
    const m = document.querySelector(`${sel} .wc-mark`).getBoundingClientRect();
    return {
      x: +((m.left - tl.left) / tl.width).toFixed(3),
      w: +(m.width / tl.width).toFixed(3),
      y: +((m.top - tl.top) / tl.height).toFixed(3),
    };
  }, L);
  const before = await ratio();

  for (let i = 0; i < 3; i++) await win.click('#btn-zoom-in');
  await win.waitForTimeout(500);

  // ⚠️ 여기가 핵심: reset()이 지운 오버레이를 pagerendered에서 다시 붙였는가
  await expect(win.locator(`${L} .wc-mark-highlight`)).toHaveCount(1);
  const after = await ratio();
  expect(after.x).toBeCloseTo(before.x, 2);
  expect(after.w).toBeCloseTo(before.w, 2);
  expect(after.y).toBeCloseTo(before.y, 2);

  await app.close();
});

test('Switch 하면 마커가 문서를 따라 반대편으로 간다', async () => {
  const { app, win } = await launch(...pair());
  await win.waitForSelector(`${R} .textLayer span`, { timeout: 20000 });

  await selectFirstSpan(win, L);
  await mark(win, 'highlight');
  await expect(win.locator(`${L} .wc-mark`)).toHaveCount(1);
  await expect(win.locator(`${R} .wc-mark`)).toHaveCount(0);

  await win.click('#btn-switch');
  // 마커는 side가 아니라 "문서"에 묶여 있으므로 문서를 따라 오른쪽으로 이동한다
  await expect(win.locator(`${R} .wc-mark`)).toHaveCount(1, { timeout: 10000 });
  await expect(win.locator(`${L} .wc-mark`)).toHaveCount(0);

  await app.close();
});

test('마커는 텍스트 선택과 링크 클릭을 가로막지 않는다', async () => {
  const { app, win } = await launch(...pair());
  await win.waitForSelector(`${L} .textLayer span`, { timeout: 20000 });

  await selectFirstSpan(win, L);
  await mark(win, 'highlight');
  await expect(win.locator(`${L} .wc-mark`)).toHaveCount(1);

  // 레이어는 렌더된 페이지마다 하나씩 생긴다 → 첫 번째로 확인
  const events = await win.locator(`${L} .wc-marker-layer`).first()
    .evaluate((el) => getComputedStyle(el).pointerEvents);
  expect(events).toBe('none'); // 오버레이가 마우스를 먹으면 드래그 선택이 죽는다

  await app.close();
});
