const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULTS, buildPrompt, instructionFor, validateKind, MAX_PROMPT_CHARS } = require('../src/main/explanationPrompts');

test('interpretation instructions preserve the paper structure and source references', () => {
  assert.match(DEFAULTS.interpretation, /순서와 계층을 유지/);
  assert.match(DEFAULTS.interpretation, /원문 절 번호와 원문 제목/);
  assert.match(DEFAULTS.interpretation, /source-outline.json/);
  assert.match(DEFAULTS.interpretation, /수식.*기호/);
  assert.deepEqual(Object.keys(DEFAULTS), ['interpretation']); // 웹 설명은 더 이상 만들지 않는다
});

test('editable instructions retain the unit contract and bound input size', () => {
  const prompt = buildPrompt('문단마다 쉬운 예시를 추가하세요.');
  assert.ok(prompt.startsWith('문단마다 쉬운 예시를 추가하세요.'));
  assert.match(prompt, /translation-units\.json/);
  assert.match(prompt, /interpretation\.json/);
  assert.match(prompt, /본문을 다시 번역하거나 고치거나 옮겨 적지 말고/);
  assert.equal(instructionFor('   '), DEFAULTS.interpretation);
  assert.equal(instructionFor('x'.repeat(MAX_PROMPT_CHARS + 1)).length, MAX_PROMPT_CHARS);
});

test('web stays a readable kind for saved readers, and unknown kinds are rejected', () => {
  assert.equal(validateKind(), 'interpretation');
  assert.equal(validateKind('web'), 'web');
  assert.throws(() => validateKind('invalid'), /종류/);
});
