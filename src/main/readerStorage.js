const { BrowserWindow } = require('electron');

// Key and value rules are shared with the project-folder copy of the same settings.
const { prefix, fixed, sanitize } = require('./readerProjectState');

const page = '/.wcompare-reader-state';
const validOrigin = key => /^[a-f0-9]{64}$/.test(key);

async function access(origin, values) {
  if (!validOrigin(origin)) throw new Error('읽기 자료 주소가 올바르지 않습니다.');
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  win._wcompareFocusOverlay = true; // A storage-only window does not take part in document routing.
  try {
    await win.loadURL(`app://bundle${page}`);
    const readerUrl = `paper://${origin}${page}`;
    await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-same-origin allow-scripts');
      frame.onload = () => resolve();
      frame.onerror = () => reject(new Error('Could not open the reader storage frame.'));
      frame.src = ${JSON.stringify(readerUrl)};
      document.body.append(frame);
    })`);
    // Chromium may partition localStorage by the top-level site. Match the
    // actual reader, which is always embedded by app://bundle.
    const frame = win.webContents.mainFrame.frames.find(child => child.url === readerUrl);
    if (!frame) throw new Error('저장된 읽기 자료 설정을 열 수 없습니다.');
    const selection = `Object.keys(localStorage).filter(k => ${JSON.stringify(fixed)}.includes(k) || k.startsWith(${JSON.stringify(prefix)}))`;
    if (values === undefined) {
      const result = await frame.executeJavaScript(`Object.fromEntries(${selection}.map(key => [key, localStorage.getItem(key)]))`);
      return sanitize(result);
    }
    await frame.executeJavaScript(`(() => {
      const keys = ${selection};
      const old = keys.map(key => [key, localStorage.getItem(key)]);
      try {
        keys.forEach(key => localStorage.removeItem(key));
        Object.entries(${JSON.stringify(sanitize(values))}).forEach(([key, value]) => localStorage.setItem(key, value));
      } catch (error) {
        (${selection}).forEach(key => localStorage.removeItem(key));
        old.forEach(([key, value]) => localStorage.setItem(key, value));
        throw error;
      }
    })()`);
  } finally { if (!win.isDestroyed()) win.destroy(); }
}

module.exports = { page, validOrigin, sanitize, access };
