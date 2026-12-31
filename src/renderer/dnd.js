// src/renderer/dnd.js — 좌/우 패널에 파일을 드롭하면 연다.
// 파일 1개: 드롭 위치(x)로 side 결정. 2개 이상: 이름순 정렬 → 좌=첫째, 우=둘째.
import { orderByName } from './dropOrder.js';

// PDF 3개 이상: 좌우에 다 열 수 없으므로 onDropMany(files)에 전부 넘긴다(작업 폴더에 등록).
export function setupDnd(rootEl, onDropFile, onDropMany) {
  for (const ev of ['dragover', 'drop']) {
    window.addEventListener(ev, (e) => e.preventDefault());
  }
  rootEl.addEventListener('drop', (e) => {
    e.preventDefault();
    const files = [...(e.dataTransfer?.files || [])];
    if (onDropMany && files.filter((f) => /\.pdf$/i.test(f.name)).length >= 3) {
      onDropMany(files);
      return;
    }
    const paths = files.map((f) => window.wcompare.getDropPath(f)).filter(Boolean);
    if (paths.length === 0) return;
    if (paths.length === 1) {
      const side = e.clientX < rootEl.clientWidth / 2 ? 'left' : 'right';
      onDropFile(side, paths[0]);
      return;
    }
    // 2개 이상: 이름순 앞 두 개를 좌/우로
    const [a, b] = orderByName(paths);
    onDropFile('left', a);
    onDropFile('right', b);
  });
}
