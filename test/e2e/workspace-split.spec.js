const { test, expect, _electron: electron } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { makePdf } = require('../helpers/makePdf');

const KEY = 'wc-workspace-width';

test('folder divider resizes, clamps, resets, hides and survives a restart', async () => {
  test.setTimeout(60000);
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wc-split-')));
  const root = path.join(home, 'workspace');
  fs.mkdirSync(root);
  const pdf = path.join(home, 'paper.pdf');
  fs.writeFileSync(pdf, makePdf(3));
  const executablePath = process.env.WCOMPARE_APP_EXECUTABLE;
  let app;
  const start = async () => {
    app = await electron.launch({ executablePath,
      args: [...(executablePath ? [] : [path.resolve(__dirname, '../../src/main/main.js')]),
        '--user-data-dir=' + path.join(home, 'profile'), pdf],
      env: { ...process.env, WCOMPARE_STORAGE_DIR: path.join(home, 'local'), WCOMPARE_WORKSPACE_DIR: root,
        WCOMPARE_CONTROL_SOCKET: path.join(home, 'ipc.sock') } });
    const win = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 800));
    await expect.poll(() => win.evaluate(() => innerWidth)).toBeGreaterThan(1000);
    await expect(win.locator('#pdf-workspace')).toBeVisible();
    await expect(win.locator('.workspace-split')).toBeVisible();
    return win;
  };
  try {
    let win = await start();
    const handle = win.locator('.workspace-split');
    const box = selector => win.evaluate(selector => {
      const r = document.querySelector(selector).getBoundingClientRect();
      return { left: r.left, right: r.right, width: r.width };
    }, selector);
    const folderWidth = async () => (await box('#pdf-workspace')).width;
    const stored = () => win.evaluate(key => localStorage.getItem(key), KEY);
    const drag = async toX => {
      const b = await handle.boundingBox();
      const x = b.x + b.width / 2, y = b.y + b.height / 2;
      await win.mouse.move(x, y);
      await win.mouse.down();
      await win.mouse.move((x + toX) / 2, y + 5, { steps: 4 });
      await expect(handle).toHaveClass(/dragging/);
      await win.mouse.move(toX, y + 5, { steps: 4 });
      await win.mouse.up();
      await expect(handle).not.toHaveClass(/dragging/);
      return x;
    };
    // The first visible column must start at the left edge of #pdfview and columns must touch.
    const firstColumnOffset = () => win.evaluate(() => {
      const host = document.getElementById('pdfview');
      const first = [...host.children].find(child => child.getBoundingClientRect().width > 0);
      return { id: first.id, offset: first.getBoundingClientRect().left - host.getBoundingClientRect().left };
    });

    // Default width and ARIA.
    await expect.poll(folderWidth).toBeCloseTo(232, 0);
    await expect(handle).toHaveAttribute('role', 'separator');
    await expect(handle).toHaveAttribute('aria-orientation', 'vertical');
    await expect(handle).toHaveAttribute('aria-valuenow', '232');
    expect(await stored()).toBeNull();
    expect((await box('.workspace-split')).left).toBeCloseTo((await box('#pdf-workspace')).right, 0);

    // Drag: the folder follows the pointer and the PDF side shrinks by the same amount.
    const before = await box('.pdf-panes');
    const from = await drag((await handle.boundingBox()).x + 4.5 + 80);
    expect(from).toBeGreaterThan(232);
    await expect.poll(folderWidth).toBeCloseTo(312, 0);
    await expect(handle).toHaveAttribute('aria-valuenow', '312');
    expect(await stored()).toBe('312');
    const after = await box('.pdf-panes');
    expect(after.right - after.left).toBeGreaterThanOrEqual(360);
    expect(after.right).toBeLessThanOrEqual(before.right + 1);

    // Keyboard.
    await handle.focus();
    await win.keyboard.press('ArrowRight');
    await expect.poll(folderWidth).toBeCloseTo(328, 0);
    await win.keyboard.press('ArrowLeft');
    await win.keyboard.press('ArrowLeft');
    await expect.poll(folderWidth).toBeCloseTo(296, 0);
    expect(await stored()).toBe('296');

    // Clamp: dragging to the far right keeps the PDF usable.
    const hostWidth = (await box('#pdfview')).width;
    await drag(hostWidth - 40);
    const max = Number(await handle.getAttribute('aria-valuemax'));
    expect(max).toBeLessThanOrEqual(hostWidth * 0.4);
    await expect.poll(folderWidth).toBeCloseTo(max, 0);
    expect(hostWidth - max - 9).toBeGreaterThanOrEqual(360);
    await drag(10);
    await expect.poll(folderWidth).toBeCloseTo(Number(await handle.getAttribute('aria-valuemin')), 0);

    // Past the left edge the computed width is negative: stay at the minimum, never jump to the default.
    const min = Number(await handle.getAttribute('aria-valuemin'));
    expect(min).toBeLessThan(232);
    await handle.dblclick();
    await expect.poll(folderWidth).toBeCloseTo(232, 0);
    await drag((await box('#pdf-workspace')).left); // handle centre on the folder's left edge → width < 0
    await expect.poll(folderWidth).toBeCloseTo(min, 0);
    await expect(handle).toHaveAttribute('aria-valuenow', String(min));
    expect(await stored()).toBe(String(min));

    // Double-click restores the default and forgets the saved width.
    await handle.dblclick();
    await expect.poll(folderWidth).toBeCloseTo(232, 0);
    expect(await stored()).toBeNull();

    // A user width, then hide: no handle, no gap. Show again: same width.
    await drag((await handle.boundingBox()).x + 4.5 + 60);
    await expect.poll(folderWidth).toBeCloseTo(292, 0);
    await win.evaluate(() => document.getElementById('btn-workspace').click());
    await expect(win.locator('#pdf-workspace')).toBeHidden();
    await expect(handle).toBeHidden();
    const hidden = await firstColumnOffset();
    expect(hidden.id).not.toBe('pdf-workspace');
    expect(hidden.offset).toBeCloseTo(0, 0);
    await win.evaluate(() => document.getElementById('btn-workspace').click());
    await expect(handle).toBeVisible();
    await expect.poll(folderWidth).toBeCloseTo(292, 0);
    expect(await stored()).toBe('292');

    // Restart with the same profile: the width is restored.
    await app.close();
    win = await start();
    await expect.poll(async () => (await win.evaluate(() => document.getElementById('pdf-workspace').getBoundingClientRect().width)))
      .toBeCloseTo(292, 0);
    await expect(win.locator('.workspace-split')).toHaveAttribute('aria-valuenow', '292');
    await win.locator('.workspace-split').dblclick();
    await expect.poll(() => win.evaluate(() => document.getElementById('pdf-workspace').getBoundingClientRect().width))
      .toBeCloseTo(232, 0);
    expect(await win.evaluate(key => localStorage.getItem(key), KEY)).toBeNull();
  } finally {
    await app?.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
