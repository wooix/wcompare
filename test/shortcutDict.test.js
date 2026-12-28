// test/shortcutDict.test.js — lookupInDictionary: 가짜 opener 주입으로 입력 검증·dict:// URL 조립·에러 분기 검증.
// 실제 사전 앱은 열지 않는다.
const { test } = require('node:test');
const assert = require('node:assert');

const {
  lookupInDictionary, normalizeLookupText, buildDictUrl,
  KNOWN_DICTIONARIES, DEFAULT_DICTIONARY, MAX_INPUT_CHARS, MAX_WORD_CHARS,
} = require('../src/main/shortcutDict.js');

function recorder() {
  const urls = [];
  return { urls, open: (u) => { urls.push(u); return Promise.resolve(); } };
}
const mac = (open, extra = {}) => ({ open, platform: 'darwin', ...extra });

test('영어 단어는 dict://단어 로 열리고 {ok:true, word, url}을 돌려준다', async () => {
  const r = recorder();
  const res = await lookupInDictionary('apple', mac(r.open));
  assert.deepEqual(res, { ok: true, word: 'apple', url: 'dict://apple' });
  assert.deepEqual(r.urls, ['dict://apple']);
});

test('기본값은 사전 이름을 붙이지 않는다(안정된 dict://단어 형식)', () => {
  assert.equal(DEFAULT_DICTIONARY, null);
  assert.equal(buildDictUrl('apple'), 'dict://apple');
});

test('정규화: 앞뒤 공백·문장부호·괄호 제거, 공백 접기, 둥근 따옴표, 줄바꿈 하이픈 연결', () => {
  assert.equal(normalizeLookupText('  apple, '), 'apple');
  assert.equal(normalizeLookupText('(apple).'), 'apple');
  assert.equal(normalizeLookupText('"Apple"'), 'Apple');
  assert.equal(normalizeLookupText('take   into\naccount'), 'take into account');
  assert.equal(normalizeLookupText('don’t'), "don't");
  assert.equal(normalizeLookupText('exam-\nple'), 'example');
  assert.equal(normalizeLookupText('state-of-the-art'), 'state-of-the-art');
  assert.equal(normalizeLookupText('naïve'), 'naïve');
  assert.equal(normalizeLookupText('apple1'), 'apple');
  assert.equal(normalizeLookupText('사과 apple 입니다'), 'apple'); // 앞뒤 비라틴 문자는 떼어 낸다
});

test('단어가 아닌 입력은 not-word이고 opener를 부르지 않는다', async () => {
  const bad = [
    '', '   ', '1234', '사과', 'apple 사과 pear', 'a/b', 'a:b', 'x?y=1', 'a#b', 'a%20b', 'user@host',
    'https://example.com', 'dict://evil', 'file:///etc/passwd', 'a\u0000b', 'x = y + z',
    'one two three four five six',
    'a'.repeat(MAX_WORD_CHARS + 1),
    'a'.repeat(MAX_INPUT_CHARS + 1),
  ];
  for (const text of bad) {
    const r = recorder();
    const res = await lookupInDictionary(text, mac(r.open));
    assert.deepEqual(res, { ok: false, code: 'not-word' }, JSON.stringify(text.slice(0, 40)));
    assert.equal(r.urls.length, 0);
  }
});

test('문자열이 아닌 입력은 not-word', async () => {
  for (const text of [undefined, null, 42, {}, ['apple'], { toString: () => 'apple' }]) {
    const r = recorder();
    const res = await lookupInDictionary(text, mac(r.open));
    assert.deepEqual(res, { ok: false, code: 'not-word' });
    assert.equal(r.urls.length, 0);
  }
});

test('공백·작은따옴표·악센트는 퍼센트 인코딩된다', async () => {
  const r = recorder();
  await lookupInDictionary("rock 'n' roll", mac(r.open));
  await lookupInDictionary('naïve', mac(r.open));
  assert.deepEqual(r.urls, ['dict://rock%20%27n%27%20roll', 'dict://na%C3%AFve']);
});

test('어떤 입력이든 열리는 URL은 dict:// 스킴에 쿼리·경로·프래그먼트가 없다', async () => {
  const inputs = ['apple', 'well-being', "o'clock", 'Mr. Smith', 'e.g', 'A B C D E', '  (hello)  ', 'café'];
  for (const text of inputs) {
    const r = recorder();
    const res = await lookupInDictionary(text, mac(r.open));
    assert.equal(res.ok, true, text);
    assert.equal(r.urls.length, 1);
    assert.match(r.urls[0], /^dict:\/\/[A-Za-z0-9\-._~%]+$/);
    assert.equal(new URL(r.urls[0]).protocol, 'dict:');
  }
});

test('사전 이름은 허용 목록에 있을 때만 dict://단어:사전이름 으로 붙는다', async () => {
  const r = recorder();
  const res = await lookupInDictionary('apple', mac(r.open, { dictionary: KNOWN_DICTIONARIES[0] }));
  assert.equal(res.ok, true);
  assert.equal(res.url, 'dict://apple:New%20Ace%20English-Korean%20Dictionary');
  assert.deepEqual(r.urls, [res.url]);

  const r2 = recorder();
  const bad = await lookupInDictionary('apple', mac(r2.open, { dictionary: 'x&y=/../evil' }));
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'error');
  assert.equal(r2.urls.length, 0);
});

test('buildDictUrl은 정규화되지 않은 조회어를 거절한다', () => {
  assert.equal(buildDictUrl(' apple '), null);
  assert.equal(buildDictUrl('a/b'), null);
  assert.equal(buildDictUrl('apple', 'Unknown Dictionary'), null);
});

test('macOS가 아니면 unsupported이고 opener를 부르지 않는다', async () => {
  const r = recorder();
  const res = await lookupInDictionary('apple', { open: r.open, platform: 'linux' });
  assert.deepEqual(res, { ok: false, code: 'unsupported' });
  assert.equal(r.urls.length, 0);
});

test('opener 실패는 code "error" + message, opener 미주입도 error', async () => {
  const res = await lookupInDictionary('apple', mac(() => Promise.reject(new Error('boom'))));
  assert.equal(res.ok, false);
  assert.equal(res.code, 'error');
  assert.match(res.message, /boom/);

  const none = await lookupInDictionary('apple', { platform: 'darwin' });
  assert.equal(none.ok, false);
  assert.equal(none.code, 'error');
});

test('모듈은 child_process·electron을 쓰지 않는다(셸·AppleScript 경로 없음)', () => {
  const src = require('node:fs').readFileSync(require.resolve('../src/main/shortcutDict.js'), 'utf8');
  assert.doesNotMatch(src, /require\(['"](node:)?child_process['"]\)/);
  assert.doesNotMatch(src, /require\(['"]electron['"]\)/);
  assert.doesNotMatch(src, /osascript|System Events|execFile|spawn\(/);
});
