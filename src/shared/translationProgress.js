// 번역 진행의 계산과 문구. 화면(app.js)과 단위 테스트가 함께 쓴다. DOM·electron 미의존.
// 세는 것은 "끝난 쪽(문단)의 누적 개수"뿐이다. 지금 몇 쪽을 읽는지는 진행으로 치지 않는다.

// 시작하자마자 이보다 빨리 끝난 쪽은 이미 만들어 둔 것(재개·캐시)이나 빈 쪽이다 → 속도 계산의 출발점으로만 쓴다.
const INSTANT_MS = 500;

function createTranslationProgress({ total = 0, now = Date.now() } = {}) {
  let done = 0;
  let count = Number.isInteger(total) && total > 0 ? total : 0;
  let stage = '';
  let base = { at: now, done: 0 };
  let lastAt = now;
  let sampled = false;

  return {
    update(report, at = Date.now()) {
      if (!report || typeof report !== 'object') return;
      if (Number.isInteger(report.total) && report.total > 0 && report.total >= done) count = report.total;
      if (typeof report.stage === 'string' && report.stage && report.stage !== stage) {
        stage = report.stage;
        // 모델을 불러온 시간은 쪽당 속도가 아니다.
        if (stage === 'local-translation' && !done) { base = { at, done: 0 }; lastAt = at; }
      }
      const next = report.done;
      // 줄거나 전체를 넘는 보고는 믿지 않는다.
      if (!Number.isInteger(next) || next <= done || (count && next > count)) return;
      if (!sampled && at - lastAt < INSTANT_MS * (next - done)) base = { at, done: next };
      else sampled = true;
      done = next;
      lastAt = at;
    },
    view(at = Date.now()) {
      const finishing = stage === 'finishing' || (count > 0 && done >= count);
      const left = count - done;
      const perUnit = sampled ? (lastAt - base.at) / (done - base.done) : null;
      // 지금 쪽에 이미 쓴 시간은 뺀다. 예상보다 오래 걸리면 완료 예상도 그만큼 뒤로 밀린다.
      const remaining = perUnit && count && !finishing ? Math.max(0, perUnit - (at - lastAt)) + perUnit * (left - 1) : null;
      return {
        done, total: count, stage, finishing, perUnit, remaining,
        finishAt: remaining ? at + remaining : null,
        percent: count ? Math.floor(done * 100 / count) : null,
      };
    },
  };
}

function formatClock(at, now) {
  const date = new Date(at);
  const today = new Date(now);
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  return date.toDateString() === today.toDateString() ? time : `${date.getMonth() + 1}월 ${date.getDate()}일 ${time}`;
}
function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

// "3 / 5 페이지 완료 · 60%"
function countText(view, unit = '페이지') {
  return view.total ? `${view.done} / ${view.total} ${unit} 완료 · ${view.percent}%` : `${view.done} ${unit} 완료`;
}
// "남은 시간 약 4:10 · 14:35 완료 예상 · 12.4초/페이지". 표본이 없으면 계산 중이라고만 한다.
function etaText(view, unit = '페이지', now = Date.now()) {
  if (view.finishing) return '';
  if (!view.perUnit || !view.total) return '남은 시간 계산 중…';
  const seconds = view.perUnit / 1000;
  const speed = `${seconds < 100 ? seconds.toFixed(1) : Math.round(seconds)}초/${unit}`;
  if (!view.finishAt) return `예상보다 오래 걸리는 중 · ${speed}`;
  return `남은 시간 약 ${formatDuration(view.remaining)} · ${formatClock(view.finishAt, now)} 완료 예상 · ${speed}`;
}
// 논문해석이 번역을 기다리는 동안의 한 줄 안내.
function preparationText(view, unit = '페이지', now = Date.now()) {
  if (view.finishing) return '번역본을 저장하는 중…';
  return `한국어 번역을 먼저 진행하는 중… ${view.done ? `${countText(view, unit)} · ` : ''}${etaText(view, unit, now)}`;
}

module.exports = { createTranslationProgress, countText, etaText, preparationText, formatClock };
