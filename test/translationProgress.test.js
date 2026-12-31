const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTranslationProgress, countText, etaText, preparationText, formatClock } = require('../src/shared/translationProgress.js');

const START = new Date(2026, 0, 5, 14, 0, 0).getTime();
const at = seconds => START + seconds * 1000;

test('첫 쪽이 끝나기 전에는 계산 중이고, 끝난 쪽의 실제 속도로 완료 시각을 낸다', () => {
  const progress = createTranslationProgress({ total: 5, now: START });
  assert.equal(countText(progress.view(at(10))), '0 / 5 페이지 완료 · 0%');
  assert.equal(etaText(progress.view(at(10)), '페이지', at(10)), '남은 시간 계산 중…');
  progress.update({ done: 1 }, at(30));
  progress.update({ done: 2 }, at(60));
  const view = progress.view(at(60));
  assert.equal(view.perUnit, 30000);
  assert.equal(view.finishAt, at(150));
  assert.equal(countText(view), '2 / 5 페이지 완료 · 40%');
  assert.equal(etaText(view, '페이지', at(60)), '남은 시간 약 1:30 · 14:02 완료 예상 · 30.0초/페이지');
  assert.equal(progress.view(at(80)).finishAt, at(150), '쪽을 번역하는 동안 예상 시각은 흔들리지 않는다');
  assert.equal(progress.view(at(100)).finishAt, at(160), '늦어지면 뒤로 밀린다');
});

test('모델을 불러온 시간과 처음에 바로 끝난 쪽은 속도에 넣지 않는다', () => {
  const progress = createTranslationProgress({ total: 10, now: START });
  progress.update({ done: 0, stage: 'loading-local' }, at(0));
  progress.update({ done: 0, stage: 'local-translation' }, at(100));
  progress.update({ done: 4 }, at(100.1)); // 재개·캐시
  assert.equal(progress.view(at(101)).perUnit, null);
  progress.update({ done: 5 }, at(120.1));
  assert.ok(Math.abs(progress.view(at(121)).perUnit - 20000) < 1);
});

test('동시에 끝난 쪽은 평균 속도에 들어간다', () => {
  const progress = createTranslationProgress({ total: 6, now: START });
  progress.update({ done: 1 }, at(30));
  progress.update({ done: 2 }, at(30.1));
  progress.update({ done: 3 }, at(30.2));
  assert.ok(progress.view(at(31)).perUnit < 11000);
});

test('줄거나 전체를 넘거나 숫자가 아닌 보고는 무시한다', () => {
  const progress = createTranslationProgress({ total: 5, now: START });
  progress.update({ done: 2 }, at(20));
  for (const done of [1, 2, 9, 2.5, '3', NaN, undefined]) progress.update({ done }, at(30));
  progress.update(null, at(30));
  assert.equal(progress.view(at(30)).done, 2);
});

test('후처리에서는 완료 예상을 감추고, 보고받지 않은 쪽수를 지어내지 않는다', () => {
  const progress = createTranslationProgress({ total: 5, now: START });
  progress.update({ stage: 'finishing' }, at(60));
  const view = progress.view(at(60));
  assert.deepEqual([view.finishing, view.done, view.finishAt], [true, 0, null]);
  assert.equal(etaText(view), '');
  const all = createTranslationProgress({ total: 2, now: START });
  all.update({ done: 2 }, at(20));
  assert.equal(all.view(at(20)).finishing, true);
});

test('논문해석이 기다리는 번역에도 남은 시간과 완료 예상을 보여 준다', () => {
  const progress = createTranslationProgress({ total: 5, now: START });
  assert.equal(preparationText(progress.view(at(1)), '페이지', at(1)), '한국어 번역을 먼저 진행하는 중… 남은 시간 계산 중…');
  progress.update({ done: 1 }, at(30));
  progress.update({ done: 2 }, at(60));
  assert.equal(preparationText(progress.view(at(60)), '페이지', at(60)),
    '한국어 번역을 먼저 진행하는 중… 2 / 5 페이지 완료 · 40% · 남은 시간 약 1:30 · 14:02 완료 예상 · 30.0초/페이지');
  progress.update({ stage: 'finishing' }, at(61));
  assert.equal(preparationText(progress.view(at(61))), '번역본을 저장하는 중…');
});

test('문단 단위와 날짜가 넘어가는 완료 시각', () => {
  const progress = createTranslationProgress({ now: START });
  progress.update({ done: 3, total: 12 }, at(30));
  assert.equal(countText(progress.view(at(30)), '문단'), '3 / 12 문단 완료 · 25%');
  assert.match(etaText(progress.view(at(30)), '문단', at(30)), /10\.0초\/문단$/);
  assert.equal(formatClock(at(12 * 3600), START), '1월 6일 02:00');
});
