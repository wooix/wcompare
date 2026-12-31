// 학습 자료의 계산. main(검증)과 렌더러(표시)가 같은 식을 쓴다. DOM·electron 미의존.

function softmax(logits) {
  if (!Array.isArray(logits) || !logits.length || logits.some(value => typeof value !== 'number' || !Number.isFinite(value))) {
    throw new Error('어휘 점수가 올바르지 않습니다.');
  }
  const top = Math.max(...logits);
  const powers = logits.map(value => Math.exp(value - top));
  const total = powers.reduce((sum, value) => sum + value, 0);
  return powers.map(value => value / total);
}

// 합이 1인 확률을 소수 둘째 자리로 보여 준다. 각각 반올림하면 합이 0.99나 1.01이 될 수 있어,
// 내림한 뒤 남은 몫을 나머지가 큰 순서로 나눠 표시 합을 정확히 1.00으로 맞춘다.
function displayShares(probabilities) {
  const scaled = probabilities.map(value => value * 100);
  const units = scaled.map(value => Math.floor(value + 1e-9));
  let left = 100 - units.reduce((sum, value) => sum + value, 0);
  const order = scaled.map((value, index) => ({ index, rest: value - units[index] })).sort((a, b) => b.rest - a.rest || a.index - b.index);
  for (const { index } of order) {
    if (left <= 0) break;
    units[index] += 1;
    left -= 1;
  }
  return units.map(value => (value / 100).toFixed(2));
}

// 커리큘럼 k단계: 글 풀이의 앞 k개를 잠재 단계 k×c개로 바꾼다. 나머지 글 풀이는 그대로 둔다.
function stagePlan(steps, stage, latentsPerStep) {
  const k = Math.max(0, Math.min(steps.length, Math.trunc(stage) || 0));
  return { stage: k, replaced: steps.slice(0, k), latents: k * latentsPerStep, remaining: steps.slice(k) };
}

// 흐름도의 층(가장 긴 경로의 깊이). 모르는 노드·중복 연결·순환이면 던진다.
function graphLevels(ids, edges) {
  const depth = new Map(ids.map(id => [id, 0]));
  if (depth.size !== ids.length) throw new Error('흐름도에 같은 주장이 두 번 있습니다.');
  const incoming = new Map(ids.map(id => [id, 0]));
  const seen = new Set();
  for (const [from, to] of edges) {
    const key = `${from}\0${to}`;
    if (!depth.has(from) || !depth.has(to) || seen.has(key)) throw new Error('흐름도의 연결이 올바르지 않습니다.');
    seen.add(key);
    incoming.set(to, incoming.get(to) + 1);
  }
  const queue = ids.filter(id => !incoming.get(id));
  let visited = 0;
  while (queue.length) {
    const id = queue.shift();
    visited += 1;
    for (const [from, to] of edges) {
      if (from !== id) continue;
      depth.set(to, Math.max(depth.get(to), depth.get(id) + 1));
      incoming.set(to, incoming.get(to) - 1);
      if (!incoming.get(to)) queue.push(to);
    }
  }
  if (visited !== ids.length) throw new Error('흐름도가 순환합니다.');
  const levels = [];
  for (const id of ids) (levels[depth.get(id)] ||= []).push(id);
  return levels;
}

// 두 정확도(%)의 차이. 논문에 적힌 값이 아니라 앱이 계산하는 값이다.
function pointDifference(from, to) {
  const value = Math.round((to - from) * 10) / 10;
  return `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toFixed(1)}%p`;
}

module.exports = { softmax, displayShares, stagePlan, graphLevels, pointDifference };
