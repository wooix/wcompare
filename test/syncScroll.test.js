const { test } = require('node:test');
const assert = require('node:assert');
const { syncTargetTop, syncTargetLeft, pagePointTop } = require('../src/renderer/syncScroll.js');

test('근거 위치: 화면이 목표 쪽을 벗어나지 않고 캡션은 보인다', () => {
  const page = { offsetTop: 2000, offsetHeight: 1200 };
  assert.equal(pagePointTop(page, 800, 0.1, 0.82), 2000, '쪽 위쪽 캡션이면 쪽 맨 위');
  assert.equal(pagePointTop(page, 800, 0.7, 0.82), 2184);
  assert.equal(pagePointTop(page, 800, 1, 0.5), 2400, '쪽 아래쪽 캡션이면 쪽 맨 아래');
  assert.equal(pagePointTop({ offsetTop: 2000, offsetHeight: 650 }, 800, 0.9, 0.5), 2000, '화면보다 짧은 쪽');
});

test('비율 동일: 절반 스크롤이면 대상도 절반', () => {
  const from = { scrollTop: 250, scrollHeight: 1000, clientHeight: 500 }; // range 500, ratio .5
  const to = { scrollTop: 0, scrollHeight: 2000, clientHeight: 800 };     // range 1200
  assert.equal(syncTargetTop(from, to), 600); // .5 * 1200
});

test('상단/하단 경계', () => {
  assert.equal(syncTargetTop({ scrollTop: 0, scrollHeight: 1000, clientHeight: 400 }, { scrollTop: 0, scrollHeight: 800, clientHeight: 300 }), 0);
  assert.equal(syncTargetTop({ scrollTop: 600, scrollHeight: 1000, clientHeight: 400 }, { scrollTop: 0, scrollHeight: 800, clientHeight: 300 }), 500);
});

test('범위 0 가드: 내용이 뷰포트보다 작으면 0', () => {
  assert.equal(syncTargetTop({ scrollTop: 0, scrollHeight: 300, clientHeight: 400 }, { scrollTop: 0, scrollHeight: 2000, clientHeight: 500 }), 0);
  assert.equal(syncTargetTop({ scrollTop: 100, scrollHeight: 1000, clientHeight: 400 }, { scrollTop: 0, scrollHeight: 300, clientHeight: 500 }), 0);
});

test('클램프: 비율>1 입력도 대상 범위로 제한', () => {
  assert.equal(syncTargetTop({ scrollTop: 9999, scrollHeight: 1000, clientHeight: 400 }, { scrollTop: 0, scrollHeight: 900, clientHeight: 400 }), 500);
});

test('가로도 세로와 같은 비율 로직 (확대 시 가로 스크롤 sync)', () => {
  const from = { scrollLeft: 100, scrollWidth: 800, clientWidth: 400 }; // range 400, ratio .25
  const to = { scrollLeft: 0, scrollWidth: 1200, clientWidth: 400 };    // range 800
  assert.equal(syncTargetLeft(from, to), 200); // .25 * 800
});

test('가로: 내용이 뷰포트보다 좁으면(가로 스크롤 없음) 0', () => {
  assert.equal(syncTargetLeft({ scrollLeft: 0, scrollWidth: 300, clientWidth: 400 }, { scrollLeft: 0, scrollWidth: 1200, clientWidth: 400 }), 0);
});
