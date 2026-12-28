// src/renderer/readingState.js — 읽던 자리(보기 상태)를 프로젝트 파일에 자동으로 남긴다. DOM 미의존.
//
// createReadingState({ capture, api?, delay? }) → { current, activate, move, touch, flush, hold }
//  - capture(): 지금 화면의 보기 상태(부분 view). 화면이 그 프로젝트의 것이 아니면 null을 돌려준다.
//  - activate(path): 화면이 이 프로젝트의 것이 되었다(null = 없음). 그 순간의 상태를 기준으로 삼아,
//    무엇인가 실제로 바뀌기 전에는 쓰지 않는다.
//  - move(path): 같은 프로젝트의 경로만 바뀌었다(이름 변경·이동).
//  - touch(): 보기 상태가 바뀌었을 수 있다 → 잠시 뒤 한 번만 기록한다(같은 값이면 쓰지 않는다).
//  - flush(): 밀린 기록을 지금 동기로 끝낸다(창 닫기·프로젝트 전환).
//  - hold(): 전환을 시작한다. 직전 상태를 flush하고, 돌려준 함수를 부를 때까지는 아무것도 기록하지 않는다
//    — 문서를 갈아 끼우는 동안의 1쪽·기본 배율 같은 중간 상태가 어느 프로젝트에도 닿지 않게 한다.
export function createReadingState({ capture, api = () => window.wcompare.project, delay = 700 }) {
  let project = null;
  let saved = ''; // 마지막으로 기록했거나 기준으로 삼은 상태(JSON)
  let timer = 0;
  let holds = 0;

  function pending() {
    if (!project || holds) return null;
    const view = capture();
    if (!view) return null;
    const text = JSON.stringify(view);
    return text === saved ? null : { view, text };
  }

  function flush() {
    clearTimeout(timer);
    timer = 0;
    const next = pending();
    if (!next) return;
    saved = next.text;
    try { api().flushState(project, next.view); } catch { /* 닫는 길을 막지 않는다 */ }
  }

  function write() {
    timer = 0;
    const next = pending();
    if (!next) return;
    const path = project;
    const before = saved;
    saved = next.text;
    // 실패하면 기준을 되돌려 다음 변화 때 다시 쓴다. 그사이 프로젝트가 바뀌었으면 건드리지 않는다.
    const retry = () => { if (project === path && saved === next.text) saved = before; };
    Promise.resolve().then(() => api().updateState(path, next.view)).then(view => { if (!view) retry(); }, retry);
  }

  function touch() {
    if (!project || holds) return;
    clearTimeout(timer);
    timer = setTimeout(write, delay);
  }

  function activate(path) {
    clearTimeout(timer);
    timer = 0;
    project = typeof path === 'string' && path ? path : null;
    const view = project ? capture() : null;
    saved = view ? JSON.stringify(view) : '';
  }

  function hold() {
    if (!holds) flush();
    holds++;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      holds--;
      if (!holds) touch();
    };
  }

  return {
    current: () => project,
    activate,
    move(path) { if (project && typeof path === 'string' && path) project = path; },
    touch,
    flush,
    hold,
  };
}
