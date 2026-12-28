// test/studyExport.test.js — resources/study_export.py(학습 보고서 Word 내보내기 워커) 동작 테스트.
// 앱과 같은 방식으로 실행한다: python3 -I worker, JSON은 stdin, docx는 stdout.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');

const WORKER = path.join(__dirname, '..', 'resources', 'study_export.py');
const PYTHON = fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';
const REVIEW_TEMPLATE = '강점\n-\n-\n-\n\n약점\n-\n-\n-\n\n제안\n-';

function runWorker(input) {
  const stdin = typeof input === 'string' || Buffer.isBuffer(input) ? input : JSON.stringify(input);
  const r = spawnSync(PYTHON, ['-I', WORKER], { input: stdin, maxBuffer: 32 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr.toString('utf8') };
}

// 의존성 없는 최소 zip 리더(중앙 디렉터리 기준, stored/deflate만).
function readZip(buf) {
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd >= 0, 'zip 끝 레코드가 있어야 한다');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let i = 0; i < count; i += 1) {
    assert.strictEqual(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    files[name] = (method === 8 ? zlib.inflateRawSync(raw) : raw).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

function exportDocx(data) {
  const r = runWorker(data);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stderr, '');
  assert.strictEqual(r.stdout.subarray(0, 2).toString('latin1'), 'PK');
  return { buf: r.stdout, files: readZip(r.stdout) };
}

// <w:p> 단위로 { style, text } 목록을 뽑는다.
function paragraphs(documentXml) {
  const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return (documentXml.match(/<w:p>.*?<\/w:p>/gs) || []).map((p) => ({
    xml: p,
    style: (p.match(/<w:pStyle w:val="([^"]+)"/) || [])[1] || 'Normal',
    text: unescape((p.match(/<w:t(?: [^>]*)?>.*?<\/w:t>/gs) || []).map((t) => t.replace(/<[^>]+>/g, '')).join('')),
  }));
}

function fullData(overrides = {}) {
  return {
    title: '내 프로젝트',
    source: 'attention.pdf',
    notes: {
      general: '전체 메모 첫 줄\n- 내가 쓴 **별표** 그대로\n\n\n\n셋째 문단 a < b & c > d',
      review: '강점\n- 실험이 탄탄함\n-\n-\n\n약점\n-\n-\n-\n\n제안\n- 후속 연구',
      pages: { 10: '열째 쪽 노트', 2: '둘째 쪽 노트', 1: '   ', 부록: '부록 노트' },
    },
    summary: {
      overview: '# 큰 제목\n이 논문은 **핵심 기여**를 다룬다.\n- 첫 항목\n  - 하위 항목\n1. 번호 줄',
      narrative: '수식 $a**b**c$ 와 코드 `x**y**z` 는 그대로.\n```\nraw **code** <tag>\n```\n$$\nE = mc^2 **유지**\n$$',
      sections: '## 2. 방법\n본문 문단',
      flow: '흐름도는_내보내지_않음',
    },
    ...overrides,
  };
}

test('유효한 docx 패키지를 만들고 모든 XML 파트가 well-formed다', () => {
  const { buf, files } = exportDocx(fullData());
  for (const name of ['[Content_Types].xml', '_rels/.rels', 'word/document.xml', 'word/styles.xml',
    'word/numbering.xml', 'word/_rels/document.xml.rels']) {
    assert.ok(files[name], `${name} 파트가 있어야 한다`);
  }
  // 표준 라이브러리 XML 파서로 전 파트를 검증(파이썬 zipfile로도 열려야 한다).
  const check = spawnSync(PYTHON, ['-I', '-c',
    'import sys,io,zipfile,xml.dom.minidom as m\n'
    + 'z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\n'
    + 'assert z.testzip() is None\n'
    + '[m.parseString(z.read(n)) for n in z.namelist()]'], { input: buf });
  assert.strictEqual(check.status, 0, check.stderr.toString('utf8'));
});

test('A4·한글 글꼴·편집 가능한 제목 스타일을 쓴다', () => {
  const { files } = exportDocx(fullData());
  const styles = files['word/styles.xml'];
  assert.match(styles, /w:styleId="Heading1"[^>]*><w:name w:val="heading 1"\/>/);
  assert.match(styles, /w:styleId="Heading2"[^>]*><w:name w:val="heading 2"\/>/);
  assert.match(styles, /<w:outlineLvl w:val="0"\/>/);
  assert.match(styles, /w:eastAsia="맑은 고딕"/);
  assert.match(files['word/document.xml'], /<w:pgSz w:w="11906" w:h="16838"\/>/);
});

test('제목·원문 파일명·요약과 내 노트 구획이 구분되어 들어간다', () => {
  const ps = paragraphs(exportDocx(fullData()).files['word/document.xml']);
  assert.strictEqual(ps.find((p) => p.style === 'Title').text, '내 프로젝트');
  assert.ok(ps.find((p) => p.style === 'Meta').text.includes('attention.pdf'));
  const h1 = ps.filter((p) => p.style === 'Heading1').map((p) => p.text);
  assert.deepStrictEqual(h1, ['논문 요약', '나의 학습 노트']);
  const h2 = ps.filter((p) => p.style === 'Heading2').map((p) => p.text);
  assert.deepStrictEqual(h2, ['개요', '전개', '섹션별 요약', '일반 메모', '페이지 메모', '리뷰 메모']);
  // 구획 제목 바로 뒤에 군더더기 안내 문구 없이 내용이 온다.
  assert.ok(!ps.some((p) => /자동 생성 요약|직접 작성한 노트|파란 세로줄/.test(p.text)));
  assert.strictEqual(ps[ps.findIndex((p) => p.text === '논문 요약') + 1].text, '개요');
  assert.strictEqual(ps[ps.findIndex((p) => p.text === '나의 학습 노트') + 1].text, '일반 메모');
  // 요약 본문은 노트 스타일이 아니고, 노트는 NoteText 스타일이다.
  assert.strictEqual(ps.find((p) => p.text === '본문 문단').style, 'Normal');
  assert.strictEqual(ps.find((p) => p.text === '전체 메모 첫 줄').style, 'NoteText');
  assert.ok(!ps.some((p) => p.text.includes('흐름도는_내보내지_않음')));
});

test('요약의 가벼운 마크다운: 제목·굵게·목록을 해석하되 수식·코드는 건드리지 않는다', () => {
  const ps = paragraphs(exportDocx(fullData()).files['word/document.xml']);
  assert.strictEqual(ps.find((p) => p.text === '큰 제목').style, 'Heading3');
  assert.strictEqual(ps.find((p) => p.text === '2. 방법').style, 'Heading3');

  const bold = ps.find((p) => p.text === '이 논문은 핵심 기여를 다룬다.');
  assert.ok(bold, '** 표식은 사라지고 글자는 남는다');
  assert.match(bold.xml, /<w:rPr><w:b\/><w:bCs\/><\/w:rPr><w:t xml:space="preserve">핵심 기여<\/w:t>/);

  const item = ps.find((p) => p.text === '첫 항목');
  assert.match(item.xml, /<w:numPr><w:ilvl w:val="0"\/>/);
  assert.match(ps.find((p) => p.text === '하위 항목').xml, /<w:ilvl w:val="1"\/>/);
  assert.ok(ps.some((p) => p.text === '1. 번호 줄'));

  const inline = ps.find((p) => p.text.startsWith('수식 '));
  assert.strictEqual(inline.text, '수식 $a**b**c$ 와 코드 x**y**z 는 그대로.');
  assert.strictEqual(ps.find((p) => p.style === 'CodeBlock').text, 'raw **code** <tag>');
  assert.ok(ps.some((p) => p.text === 'E = mc^2 **유지**'));
});

test('요약이 구획 이름과 같은 제목으로 시작하면 그 제목만 빼서 중복되지 않는다', () => {
  const ps = paragraphs(exportDocx(fullData({
    summary: {
      overview: '\n## 개요\n개요 본문\n## 개요\n뒤쪽 같은 제목은 유지',
      narrative: '### **전개**:\n전개 본문',
      sections: '## 섹션별 요약 정리\n섹션 본문',
    },
  })).files['word/document.xml']);
  const texts = ps.map((p) => p.text);
  const at = texts.indexOf('개요');
  assert.strictEqual(ps[at].style, 'Heading2');
  assert.strictEqual(texts[at + 1], '개요 본문', '구획 제목 바로 뒤에 본문이 온다');
  // 맨 앞 중복만 뺀다: 본문 중간의 같은 제목과 이름이 다른 제목은 그대로 남는다.
  assert.strictEqual(texts.filter((t) => t === '개요').length, 2);
  assert.strictEqual(ps[at + 2].style, 'Heading3');
  assert.strictEqual(texts.filter((t) => t === '전개').length, 1);
  assert.strictEqual(ps.find((p) => p.text === '섹션별 요약 정리').style, 'Heading3');
  for (const body of ['개요 본문', '뒤쪽 같은 제목은 유지', '전개 본문', '섹션 본문']) assert.ok(texts.includes(body));
});

test('내 노트는 글자를 바꾸지 않고, XML 특수문자를 이스케이프한다', () => {
  const { files } = exportDocx(fullData());
  const doc = files['word/document.xml'];
  assert.ok(doc.includes('셋째 문단 a &lt; b &amp; c &gt; d'));
  const notes = paragraphs(doc).filter((p) => p.style === 'NoteText').map((p) => p.text);
  assert.ok(notes.includes('- 내가 쓴 **별표** 그대로'));
  // 연속된 빈 줄은 하나로 줄인다.
  const i = notes.indexOf('- 내가 쓴 **별표** 그대로');
  assert.deepStrictEqual(notes.slice(i + 1, i + 3), ['', '셋째 문단 a < b & c > d']);
});

test('페이지 메모는 숫자 순 쪽 제목 아래에 실리고, 원문 파일명을 쪽마다 반복하지 않는다. 빈 페이지는 뺀다', () => {
  const ps = paragraphs(exportDocx(fullData()).files['word/document.xml']);
  const pages = ps.slice(ps.findIndex((p) => p.text === '페이지 메모') + 1, ps.findIndex((p) => p.text === '리뷰 메모'));
  assert.deepStrictEqual(pages.map((p) => [p.style, p.text]), [
    ['Heading3', '2쪽'], ['NoteText', '둘째 쪽 노트'],
    ['Heading3', '10쪽'], ['NoteText', '열째 쪽 노트'],
    ['Heading3', '부록'], ['NoteText', '부록 노트'],
  ]);
  // 원문 파일명은 머리말(Meta)에만 한 번 나온다.
  assert.deepStrictEqual(ps.filter((p) => p.text.includes('attention.pdf')).map((p) => p.style), ['Meta']);
  assert.ok(!ps.some((p) => p.text.includes('원문 위치')));
});

test('리뷰 메모: 일부만 채우면 빈 "-" 줄과 내용 없는 항목은 빠진다', () => {
  const ps = paragraphs(exportDocx(fullData()).files['word/document.xml']);
  const review = ps.slice(ps.findIndex((p) => p.text === '리뷰 메모') + 1).map((p) => p.text).filter(Boolean);
  assert.deepStrictEqual(review, ['강점', '- 실험이 탄탄함', '제안', '- 후속 연구']);
});

test('리뷰 메모가 빈 템플릿 그대로면 리뷰 메모 절을 만들지 않는다', () => {
  for (const review of [REVIEW_TEMPLATE, `${REVIEW_TEMPLATE.replace(/\n/g, '\r\n')}\n`]) {
    const data = fullData();
    data.notes.review = review;
    const ps = paragraphs(exportDocx(data).files['word/document.xml']);
    assert.ok(!ps.some((p) => p.text === '리뷰 메모'));
    assert.ok(!ps.some((p) => p.text === '강점'));
  }
});

test('빈 구획은 제목도 만들지 않는다(노트만 있는 경우)', () => {
  const ps = paragraphs(exportDocx({
    title: '', source: '/tmp/dir/paper.final.pdf', notes: { general: '메모 하나', review: '', pages: {} }, summary: null,
  }).files['word/document.xml']);
  assert.deepStrictEqual(ps.filter((p) => p.style === 'Heading1').map((p) => p.text), ['나의 학습 노트']);
  assert.deepStrictEqual(ps.filter((p) => p.style === 'Heading2').map((p) => p.text), ['일반 메모']);
  // 제목이 없으면 원문 파일명(확장자 제외)을 쓰고, 경로는 파일명만 남긴다.
  assert.strictEqual(ps.find((p) => p.style === 'Title').text, 'paper.final');
  assert.ok(!ps.some((p) => p.text.includes('/tmp/dir')));
});

test('제어 문자와 탭이 있어도 XML이 깨지지 않는다', () => {
  const { files } = exportDocx({
    title: 'T\u0001<&>', source: 's.pdf', notes: { general: '앞\u0000\u0008뒤\t탭\u000b다음 줄' }, summary: {},
  });
  const doc = files['word/document.xml'];
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(doc));
  assert.ok(doc.includes('앞뒤</w:t><w:tab/>'));
  assert.ok(paragraphs(doc).some((p) => p.text === '다음 줄'));
  assert.ok(files['docProps/core.xml'].includes('<dc:title>T&lt;&amp;&gt;</dc:title>'));
});

test('내용이 없으면 한국어 안내와 함께 실패하고 stdout은 비어 있다', () => {
  const empties = [
    {},
    { title: '제목만', source: 'a.pdf', notes: { general: '  \n', review: REVIEW_TEMPLATE, pages: { 3: '' } }, summary: { overview: '', flow: '흐름만' } },
  ];
  for (const data of empties) {
    const r = runWorker(data);
    assert.notStrictEqual(r.status, 0);
    assert.strictEqual(r.stdout.length, 0);
    assert.match(r.stderr, /내보낼 내용이 없습니다/);
    assert.ok(r.stderr.trim().split('\n').length === 1, '오류는 한 줄');
  }
});

test('잘못된 입력(JSON 아님·객체 아님·UTF-8 아님)은 실패한다', () => {
  for (const input of ['not json', '[1,2]', Buffer.from([0xff, 0xfe, 0x7b])]) {
    const r = runWorker(input);
    assert.notStrictEqual(r.status, 0);
    assert.strictEqual(r.stdout.length, 0);
    assert.match(r.stderr, /[가-힣]/);
    assert.ok(!r.stderr.includes('Traceback'));
  }
});
