// 청중 창 전용 preload. 슬라이드 프레임 수신과 키보드 탐색 명령 송신만 허용한다.
// 메인 창의 window.wcompare API(파일·프로젝트·발표자 노트 등)는 이 창에 노출하지 않는다.
const { contextBridge, ipcRenderer } = require('electron');

const COMMANDS = new Set(['next', 'prev', 'first', 'last', 'black', 'white', 'exit']);

// 청중 렌더러로 넘어가도 되는 프레임 필드. 그 밖의 값(노트·경로 등)이 실수로 붙어 와도 여기서 걸러진다.
const FRAME_KEYS = ['image', 'strokes', 'pointer', 'blank', 'zoom', 'center'];

let listener = null;
let pending = null; // 렌더러가 준비되기 전에 온 프레임은 하나로 합쳐 두었다가 넘긴다

ipcRenderer.on('presentation:frame', (_event, frame) => {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return;
  // undefined 값은 "변경 없음"이므로 복사하지 않는다 (앞서 모아 둔 값을 지우지 않게).
  const clean = {};
  for (const key of FRAME_KEYS) if (frame[key] !== undefined) clean[key] = frame[key];
  if (listener) listener(clean);
  else pending = { ...pending, ...clean };
});

contextBridge.exposeInMainWorld('wcompareAudience', {
  onFrame(cb) {
    if (typeof cb !== 'function') return;
    listener = cb;
    if (pending) {
      const frame = pending;
      pending = null;
      cb(frame);
    }
  },
  command(name) {
    if (COMMANDS.has(name)) ipcRenderer.send('presentation:command', name);
  },
});
