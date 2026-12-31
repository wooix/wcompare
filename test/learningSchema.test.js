const { test } = require('node:test');
const assert = require('node:assert/strict');
const { softmax, displayShares, stagePlan, graphLevels, pointDifference } = require('../src/shared/learningMath.js');
const { COCONUT, validateBundle } = require('../src/main/learningSchema.js');
const { seedBundle } = require('../src/main/learningStore.js');

const rejects = (change, message) => {
  const bundle = seedBundle();
  change(bundle);
  assert.throws(() => validateBundle(bundle), message);
};

test('Softmax를 계산하고 표시 합을 1.00으로 맞춘다', () => {
  assert.deepEqual(softmax([0, 0]), [0.5, 0.5]);
  assert.ok(Math.abs(softmax([1000, 999])[0] - Math.E / (Math.E + 1)) < 1e-12, '큰 점수에서도 넘치지 않는다');
  assert.throws(() => softmax([]));
  assert.throws(() => softmax([1, NaN]));
  assert.deepEqual(displayShares([1 / 3, 1 / 3, 1 / 3]), ['0.34', '0.33', '0.33']);
  for (const step of seedBundle().learn.demo.steps) {
    const shares = displayShares(step.choices.map(choice => choice.probability));
    assert.equal(shares.reduce((sum, value) => sum + Math.round(Number(value) * 100), 0), 100);
  }
});

test('커리큘럼 단계와 %p 차이를 계산한다', () => {
  assert.deepEqual(stagePlan(['a', 'b', 'c'], 2, 2), { stage: 2, replaced: ['a', 'b'], latents: 4, remaining: ['c'] });
  assert.equal(stagePlan(['a'], 6, 1).stage, 1);
  assert.deepEqual(seedBundle().learn.results.tasks.map(task => pointDifference(task.cot.accuracy, task.coconut.accuracy)),
    ['+19.5%p', '+1.0%p', '−8.8%p']);
});

test('흐름도의 층을 나누고 순환을 거부한다', () => {
  assert.deepEqual(graphLevels(['a', 'b', 'c', 'd'], [['a', 'b'], ['a', 'c'], ['b', 'd'], ['c', 'd']]), [['a'], ['b', 'c'], ['d']]);
  assert.throws(() => graphLevels(['a', 'b'], [['a', 'b'], ['b', 'a']]), /순환/);
  assert.throws(() => graphLevels(['a'], [['a', 'x']]));
});

test('고정 Coconut 자료가 검증을 통과한다', () => {
  const bundle = validateBundle(seedBundle());
  assert.equal(bundle.evidence.sourceHash, COCONUT.sourceHash);
  assert.equal(bundle.recipe.modelCalls, 0);
  assert.equal(bundle.recipe.externalRequests, 0);
});

test('잘못된 쪽·근거·계산·연결을 거부한다', () => {
  rejects(b => { b.evidence.items[0].page = 19; }, /없는 쪽/);
  rejects(b => { b.evidence.items[0].page = 1.5; }, /없는 쪽/);
  rejects(b => { b.evidence.items.find(item => item.locate).page += 1; }, /그 쪽에 있지 않습니다/);
  rejects(b => { b.learn.hero.refs = ['missing']; }, /없는 근거/);
  rejects(b => { b.learn.demo.steps[0].choices[0].probability += 0.002; }, /Softmax/);
  rejects(b => { b.learn.demo.steps[0].selected = '회원'; }, /가장 큰/);
  rejects(b => { b.learn.claims.edges.push(['search', 'problem']); }, /순환/);
  rejects(b => { b.learn.sourceHash = '0'.repeat(64); }, /다른 논문/);
});

test('위험한 내용과 모르는 항목을 거부한다', () => {
  for (const [text, message] of [
    ['<img src=x>', /HTML/], ['https://example.com', /주소/], ['javascript:alert(1)', /주소/],
    ['%PDF-1.7', /PDF/], ['data;base64,AAAA', /인코딩/], ['A'.repeat(200), /인코딩/],
  ]) rejects(b => { b.learn.hero.caption = text; }, message);
  rejects(b => { b.learn.pdf = 'x'; }, /허용되지 않은 항목/);
  rejects(b => { b.learn.extra = 'x'; }, /모르는 항목/);
});

test('가상 예시 표시와 원문 관측값을 지킨다', () => {
  rejects(b => { b.learn.demo.provenance = 'observed'; }, /가상 예시/);
  rejects(b => { b.learn.candidates.observations[0].value = 0.34; }, /확인하지 않은 값/);
  rejects(b => { b.learn.candidates.observations[0].token = 'other'; }, /확인하지 않은 값/);
  rejects(b => { b.learn.hero.caption = 'zhorpus'; }, /그림 5/);
});
