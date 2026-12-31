// src/renderer/syncScroll.js — 순수. DOM/pdf 미import.
// 한 축(가로/세로)의 스크롤을 비율로 환산한다. client/scroll 크기를 넘겨 축 무관하게 쓴다.
function ratioTarget(fromPos, fromClient, fromScroll, toClient, toScroll) {
  const fromRange = fromScroll - fromClient;
  const toRange = toScroll - toClient;
  if (fromRange <= 0 || toRange <= 0) return 0;
  const ratio = fromPos / fromRange;
  return Math.max(0, Math.min(toRange, ratio * toRange));
}

function syncTargetTop(from, to) {
  return ratioTarget(from.scrollTop, from.clientHeight, from.scrollHeight, to.clientHeight, to.scrollHeight);
}

function syncTargetLeft(from, to) {
  return ratioTarget(from.scrollLeft, from.clientWidth, from.scrollWidth, to.clientWidth, to.scrollWidth);
}

// 쪽 안의 y(0~1)를 화면 높이의 rest 지점에 두는 scrollTop. 화면이 그 쪽을 벗어나지 않게 막는다 —
// 쪽 맨 위의 캡션 때문에 앞쪽이 드러나면 쪽 번호까지 앞쪽으로 바뀐다. 쪽이 화면보다 짧으면 쪽 맨 위다.
function pagePointTop(page, clientHeight, y, rest) {
  const range = Math.max(0, page.offsetHeight - clientHeight);
  return page.offsetTop + Math.max(0, Math.min(range, y * page.offsetHeight - clientHeight * rest));
}

module.exports = { syncTargetTop, syncTargetLeft, ratioTarget, pagePointTop };
