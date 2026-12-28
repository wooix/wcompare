const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULTS, buildPrompt, instructionFor, MAX_PROMPT_CHARS } = require('../src/main/explanationPrompts');

test('interpretation instructions preserve the paper structure and source references', () => {
  assert.match(DEFAULTS.interpretation, /순서와 계층을 유지/);
  assert.match(DEFAULTS.interpretation, /원문 절 번호와 원문 제목/);
  assert.match(DEFAULTS.interpretation, /source-outline.json/);
  assert.match(DEFAULTS.interpretation, /수식.*기호/);
  assert.notEqual(DEFAULTS.web, DEFAULTS.interpretation);
});

test('editable instructions retain the reader data contract and bound input size', () => {
  const prompt = buildPrompt({ key: 'reader-key' }, 'interpretation', '문단마다 쉬운 예시를 추가하세요.');
  assert.ok(prompt.startsWith('문단마다 쉬운 예시를 추가하세요.'));
  assert.match(prompt, /paper-reader-key|paper:\/\/reader-key\/source.pdf/);
  assert.match(prompt, /source-inventory.json/);
  assert.equal(instructionFor('web', '   '), DEFAULTS.web);
  assert.equal(instructionFor('web', 'x'.repeat(MAX_PROMPT_CHARS + 1)).length, MAX_PROMPT_CHARS);
  assert.throws(() => instructionFor('invalid', ''), /종류/);
});
