// audience.js — 청중 창. 슬라이드와 판서만 보여 주고, 컨트롤은 없다.
// 이 창에 포커스가 있을 때의 키 입력은 명령 문자열로 발표자 창에 넘긴다.
import { createSlideSurface } from './slideSurface.js';

// e.code 기준: 한글 입력 상태에서도 B/W/N/P 단축키가 동작한다.
const KEY_COMMANDS = {
  ArrowRight: 'next', ArrowDown: 'next', PageDown: 'next', Space: 'next', Enter: 'next', KeyN: 'next',
  ArrowLeft: 'prev', ArrowUp: 'prev', PageUp: 'prev', Backspace: 'prev', KeyP: 'prev',
  Home: 'first', End: 'last',
  KeyB: 'black', Period: 'black',
  KeyW: 'white', Comma: 'white',
  Escape: 'exit',
};

const api = window.wcompareAudience;
const surface = createSlideSurface(document.getElementById('stage'));

api.onFrame((frame) => surface.update(frame));

window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  // Shift+Space는 이전 슬라이드, Shift+마침표/쉼표(>, <)는 가리기 단축키가 아니다.
  if (e.shiftKey && (e.code === 'Period' || e.code === 'Comma')) return;
  const command = e.shiftKey && e.code === 'Space' ? 'prev' : KEY_COMMANDS[e.code];
  if (!command) return;
  e.preventDefault();
  if (!e.repeat || command === 'next' || command === 'prev') api.command(command);
});
