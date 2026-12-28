// src/main/shortcutDict.js — 선택한 영어 단어를 macOS 기본 "사전" 앱(Dictionary.app)에서 연다.
// 키 이벤트 합성·AppleScript·단축어·클립보드·셸을 쓰지 않는다.
// 렌더러가 넘긴 선택 텍스트를 여기서 검증·정규화한 뒤, 이 모듈이 직접 조립한 dict:// URL만
// 주입된 opener(실사용: electron shell.openExternal)로 연다. 렌더러는 URL을 만들지 못한다.
// electron 비의존 — opener(open) 주입으로 단위 테스트가 가능하다.

// IPC로 들어오는 원문 상한(정규화 전). 이보다 길면 내용은 보지 않고 거절한다.
const MAX_INPUT_CHARS = 2000;
// 정규화 후 조회어 상한: 단어 또는 짧은 구("take into account")까지만 사전에 보낸다.
const MAX_WORD_CHARS = 64;
const MAX_WORDS = 5;

// 사전 이름 지정(dict://단어:사전이름)은 허용 목록에 있는 이름만 쓴다 — 임의 문자열을 URL에 싣지 않는다.
const KNOWN_DICTIONARIES = Object.freeze([
  'New Ace English-Korean Dictionary', // 뉴에이스 영한사전
  'New Ace Korean-English Dictionary', // 뉴에이스 한영사전
]);
// 기본은 사전 이름 없이 dict://단어 — 공식적으로 안정된 형태이고, 사전 앱 설정에서 켜 둔
// 사전(영한 포함)을 그 순서대로 보여 준다. dict://단어:사전이름 형식이 이 macOS에서 동작함을
// 확인했다면 아래 값을 KNOWN_DICTIONARIES[0]으로 바꾸면 영한사전으로 고정된다.
const DEFAULT_DICTIONARY = null;

const SCHEME = 'dict:';
// 라틴 문자로 시작·종료, 중간에는 라틴 문자·작은따옴표·하이픈·마침표·공백 한 칸만.
// (':', '/', '?', '#', '%', '@' 등 URL 구조 문자는 애초에 통과하지 못한다.)
const WORD_RE = /^\p{Script=Latin}(?:[\p{Script=Latin}'.\- ]*\p{Script=Latin})?$/u;

// 선택 텍스트 → 조회어. 조회할 수 없는 입력이면 null.
//  - 줄 끝 하이픈("exam-\nple")은 붙이고, 공백류는 한 칸으로 접는다.
//  - 둥근 따옴표는 곧은 따옴표로, 앞뒤 문장부호·숫자·괄호는 떼어 낸다("(apple)," → "apple").
function normalizeLookupText(input) {
  if (typeof input !== 'string') return null;
  if (input.length === 0 || input.length > MAX_INPUT_CHARS) return null;
  let t = input.normalize('NFKC')
    .replace(/­/g, '')                 // soft hyphen
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[‐‑]/g, '-')
    .replace(/(\p{Script=Latin})-[ \t]*\r?\n\s*(?=\p{Script=Latin})/gu, '$1') // 줄바꿈 하이픈 연결
    .replace(/\s+/g, ' ');
  t = t.replace(/^[^\p{Script=Latin}]+/u, '').replace(/[^\p{Script=Latin}]+$/u, '');
  if (!t || t.length > MAX_WORD_CHARS) return null;
  if (!WORD_RE.test(t)) return null;
  if (t.split(' ').length > MAX_WORDS) return null;
  return t;
}

// RFC 3986 unreserved만 남기고 전부 퍼센트 인코딩(encodeURIComponent가 남기는 ' ( ) * ! 포함).
function encodeStrict(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

// 조회어(정규화 통과분)와 선택적 사전 이름으로 dict:// URL을 만든다. 조립 불가면 null.
function buildDictUrl(word, dictionary = DEFAULT_DICTIONARY) {
  const w = normalizeLookupText(word);
  if (!w || w !== word) return null; // 정규화된 조회어만 받는다
  if (dictionary != null && !KNOWN_DICTIONARIES.includes(dictionary)) return null;
  const url = `dict://${encodeStrict(w)}${dictionary ? ':' + encodeStrict(dictionary) : ''}`;
  // 방어적 재확인: 스킴이 dict이고, 쿼리·프래그먼트·경로·자격증명이 끼어들지 않았는지.
  if (!/^dict:\/\/[A-Za-z0-9\-._~%]+(?::[A-Za-z0-9\-._~%]+)?$/.test(url)) return null;
  return url;
}

// 선택 텍스트를 사전 앱에서 연다.
//  open(url): URL을 OS에 넘기는 함수(Promise). 반드시 주입한다 — 이 모듈은 electron을 require하지 않는다.
// 결과 코드:
//  - { ok:true, word, url }
//  - { ok:false, code:'not-word' }     영어 단어/짧은 구가 아님(조용히 무시할 것)
//  - { ok:false, code:'unsupported' }  macOS가 아님
//  - { ok:false, code:'error', message }
async function lookupInDictionary(text, { open, platform = process.platform, dictionary = DEFAULT_DICTIONARY } = {}) {
  const word = normalizeLookupText(text);
  if (!word) return { ok: false, code: 'not-word' };
  if (platform !== 'darwin') return { ok: false, code: 'unsupported' };
  if (typeof open !== 'function') return { ok: false, code: 'error', message: 'opener가 없습니다' };
  const url = buildDictUrl(word, dictionary);
  if (!url) return { ok: false, code: 'error', message: '사전 URL을 만들 수 없습니다' };
  try {
    await open(url);
    return { ok: true, word, url };
  } catch (err) {
    return { ok: false, code: 'error', message: String(err?.message || err || '') };
  }
}

module.exports = {
  lookupInDictionary, normalizeLookupText, buildDictUrl,
  KNOWN_DICTIONARIES, DEFAULT_DICTIONARY, MAX_INPUT_CHARS, MAX_WORD_CHARS, MAX_WORDS, SCHEME,
};
