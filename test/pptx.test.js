const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const pptx = require('../src/main/pptx');

const python = process.env.WCOMPARE_PYTHON || '/usr/bin/python3';
const PACK = `import base64, json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    for name, data in json.load(sys.stdin):
        z.writestr(name, base64.b64decode(data))`;
const UNPACK = `import base64, json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    print(json.dumps([[i.filename, base64.b64encode(z.read(i)).decode()] for i in z.infolist()]))`;

const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
  + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
  + 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = items => `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
  + items.map(([id, type, target, mode]) =>
    `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`).join('')
  + '</Relationships>';
const shape = (body, placeholder = '') => `<p:sp><p:nvSpPr><p:cNvPr id="2" name="s"/><p:cNvSpPr/><p:nvPr>${placeholder}</p:nvPr></p:nvSpPr>`
  + `<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/>${body}</p:txBody></p:sp>`;

// The root keeps a namespace that nothing uses and an mc:Ignorable that depends on its prefix.
const SLIDE_OPEN = `${HEAD}<p:sld ${NS} xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" `
  + 'xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" mc:Ignorable="p14"><p:cSld><p:spTree>';
const SLIDE_CLOSE = '</p:spTree></p:cSld></p:sld>';
const TITLE = '<a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>Hello </a:t></a:r>'
  + '<a:r><a:rPr lang="en-US" dirty="0" err="1"/><a:t>world</a:t></a:r><a:endParaRPr lang="en-US" dirty="0"/></a:p>';
const BULLET = '<a:pPr marL="342900" indent="-342900"><a:buFont typeface="Arial"/><a:buChar char="&#8226;"/></a:pPr>';
const LINK_RUN = '<a:r><a:rPr lang="en-US" dirty="0"><a:hlinkClick r:id="rId2"/></a:rPr>';
const BREAK = '<a:br><a:rPr lang="en-US"/></a:br>';
const FIELD = BREAK + '<a:fld id="{B6F15528-21DE-4FAA-801E-634DDDAF4B2B}" type="slidenum">'
  + '<a:rPr lang="en-US"/><a:t>7</a:t></a:fld><a:endParaRPr lang="en-US" dirty="0"/></a:p>';
const MIXED = `<a:p>${BULLET}<a:r><a:rPr lang="en-US" dirty="0"/><a:t>Click </a:t></a:r>${LINK_RUN}<a:t>here</a:t></a:r>`
  + `<a:r><a:rPr lang="en-US"/><a:t> now &amp; go</a:t></a:r>${FIELD}`;
const TABLE = '<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr h="1"><a:tc><a:txBody><a:bodyPr/>'
  + '<a:p><a:r><a:t>Cell</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>';
const FIRST = `${SLIDE_OPEN}${shape(TITLE)}${shape(`${MIXED}<a:p><a:endParaRPr lang="en-US"/></a:p>`)}${TABLE}`
  + `<p:pic><p:blipFill><a:blip r:embed="rId3"/></p:blipFill></p:pic>${SLIDE_CLOSE}`;
const SECOND = `${SLIDE_OPEN}${shape('<a:p><a:r><a:t>Shown first</a:t></a:r></a:p>')}${SLIDE_CLOSE}`;
const NOTES = `${HEAD}<p:notes ${NS}><p:cSld><p:spTree>`
  + shape('<a:p><a:r><a:t>Header</a:t></a:r></a:p>', '<p:ph type="hdr"/>')
  + shape('<a:p><a:r><a:rPr lang="en-US"/><a:t>Speak slowly</a:t></a:r></a:p><a:p><a:r><a:t>Then pause</a:t></a:r></a:p>',
    '<p:ph type="body" idx="1"/>')
  + shape('<a:p><a:fld id="{1}" type="slidenum"><a:t>2</a:t></a:fld></a:p>', '<p:ph type="sldNum"/>')
  + '</p:spTree></p:cSld></p:notes>';
const IMAGE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 255, 254]);

function parts(overrides = {}) {
  return {
    '[Content_Types].xml': `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
    '_rels/.rels': rels([['rId1', 'officeDocument', 'ppt/presentation.xml']]),
    // The slide list, not the file names, decides the page order: slide2.xml is page 1.
    'ppt/presentation.xml': `${HEAD}<p:presentation ${NS}><p:sldMasterIdLst/><p:sldIdLst>`
      + '<p:sldId id="257" r:id="rId3"/><p:sldId id="256" r:id="rId2" show="0"/></p:sldIdLst></p:presentation>',
    'ppt/_rels/presentation.xml.rels': rels([['rId2', 'slide', 'slides/slide1.xml'], ['rId3', 'slide', '/ppt/slides/slide2.xml']]),
    'ppt/slides/slide1.xml': FIRST,
    'ppt/slides/_rels/slide1.xml.rels': rels([['rId1', 'notesSlide', '../notesSlides/notesSlide1.xml'],
      ['rId2', 'hyperlink', 'https://example.com/', 'External'], ['rId3', 'image', '../media/image1.png']]),
    'ppt/slides/slide2.xml': SECOND,
    'ppt/notesSlides/notesSlide1.xml': NOTES,
    'ppt/media/image1.png': IMAGE,
    ...overrides,
  };
}

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-pptx-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function pack(file, entries) {
  const list = Object.entries(entries).map(([name, data]) => [name, Buffer.from(data).toString('base64')]);
  execFileSync(python, ['-c', PACK, file], { input: JSON.stringify(list) });
  return file;
}

function unpack(file) {
  const list = JSON.parse(execFileSync(python, ['-c', UNPACK, file], { maxBuffer: 64 * 1024 * 1024 }));
  return Object.fromEntries(list.map(([name, data]) => [name, Buffer.from(data, 'base64')]));
}

test('inspect lists paragraphs in presentation order with notes and run marks', async t => {
  const input = pack(path.join(workspace(t), 'deck.PPTX'), parts());
  const result = await pptx.inspect(input);
  assert.equal(result.slides, 2);
  assert.ok(!('hidden' in result)); // show on the slide list entry is not the slide's own flag
  assert.deepEqual(result.notes, { 2: 'Speak slowly\nThen pause' });
  assert.deepEqual(result.segments, [
    { id: 's1:1', text: 'Shown first' },
    { id: 's2:1', text: 'Hello world' },
    { id: 's2:2', text: 'Click <r1>here</r1> now & go\n<x1/>' },
    { id: 's2:3', text: 'Cell' },
    { id: 'n2:1', text: 'Speak slowly' },
    { id: 'n2:2', text: 'Then pause' },
  ]);
});

test('rewrite replaces only run text and keeps formatting, links, fields and other parts', async t => {
  const root = workspace(t);
  const input = pack(path.join(root, 'deck.pptx'), parts());
  const output = path.join(root, 'deck.ko.pptx');
  await pptx.rewrite(input, output, {
    's2:1': '안녕 세계',
    's2:2': '<r1>여기</r1>를 누르세요 <&>\n<x1/>',
    'n2:1': '천천히 말하기',
    's9:1': '없는 문단',
    's2:3': 42,
  });
  const before = unpack(input);
  const after = unpack(output);
  assert.deepEqual(Object.keys(after), Object.keys(before));
  for (const name of Object.keys(before)) {
    if (name !== 'ppt/slides/slide1.xml' && name !== 'ppt/notesSlides/notesSlide1.xml') {
      assert.ok(after[name].equals(before[name]), name);
    }
  }
  const slide = after['ppt/slides/slide1.xml'].toString('utf8');
  assert.ok(slide.startsWith(SLIDE_OPEN));
  assert.ok(slide.endsWith(SLIDE_CLOSE));
  assert.ok(slide.includes('<a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>안녕 세계</a:t></a:r>'
    + '<a:endParaRPr lang="en-US" dirty="0"/></a:p>'));
  assert.ok(slide.includes(`<a:p>${BULLET}${LINK_RUN}<a:t>여기</a:t></a:r>`
    + `<a:r><a:rPr lang="en-US" dirty="0"/><a:t>를 누르세요 &lt;&amp;&gt;</a:t></a:r>${FIELD}`));
  assert.ok(slide.includes('<a:p><a:endParaRPr lang="en-US"/></a:p>'));
  assert.ok(slide.includes(TABLE));
  assert.ok(slide.includes('<a:blip r:embed="rId3"/>'));

  const notes = after['ppt/notesSlides/notesSlide1.xml'].toString('utf8');
  assert.ok(notes.includes('<a:p><a:r><a:rPr lang="en-US"/><a:t>천천히 말하기</a:t></a:r></a:p>'
    + '<a:p><a:r><a:t>Then pause</a:t></a:r></a:p><a:p/>'
    + '<a:p><a:r><a:rPr lang="en-US"/><a:t>Speak slowly</a:t></a:r></a:p><a:p><a:r><a:t>Then pause</a:t></a:r></a:p>'));
  assert.ok(notes.includes('<a:t>Header</a:t>'));

  const again = await pptx.inspect(output);
  assert.equal(again.slides, 2);
  assert.equal(again.notes[2], '천천히 말하기\nThen pause\n\nSpeak slowly\nThen pause');
  assert.equal(again.segments.find(item => item.id === 's2:1').text, '안녕 세계');
  assert.equal(again.segments.find(item => item.id === 's2:2').text, '<r1>여기</r1>를 누르세요 <&>\n<x1/>');
  assert.equal(again.segments.find(item => item.id === 's2:3').text, 'Cell');
});

test('hidden slides are reported by page and keep their place, text and flag', async t => {
  const PML = 'http://schemas.openxmlformats.org/presentationml/2006/main';
  const DML = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"';
  // A slide whose PresentationML prefix is `x:` or the default namespace instead of `p:`.
  const bare = (p, show, text) => `${HEAD}<${p}sld xmlns${p ? ':x' : ''}="${PML}" ${DML} show="${show}"><${p}cSld><${p}spTree>`
    + `<${p}sp><${p}txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></${p}txBody></${p}sp></${p}spTree></${p}cSld></${p}sld>`;
  const root = workspace(t);
  const input = pack(path.join(root, 'deck.pptx'), parts({
    'ppt/presentation.xml': `${HEAD}<p:presentation ${NS}><p:sldIdLst>${[3, 2, 4, 5, 6].map((id, at) =>
      `<p:sldId id="${256 + at}" r:id="rId${id}"/>`).join('')}</p:sldIdLst></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': rels([2, 3, 4, 5, 6].map(id => [`rId${id}`, 'slide', `slides/slide${id - 1}.xml`])),
    'ppt/slides/slide1.xml': FIRST.replace('<p:sld ', '<p:sld show="0" '),
    'ppt/slides/slide2.xml': SECOND.replace('<p:sld ', '<p:sld show="1" '),
    'ppt/slides/slide3.xml': bare('x:', 'true', 'Visible'),
    'ppt/slides/slide4.xml': bare('x:', 'false', 'Skipped'),
    'ppt/slides/slide5.xml': bare('', 'off', 'Also skipped'),
  }));
  const pages = result => result.segments.filter(item => item.id.startsWith('s')).map(item => item.id.split(':')[0]);

  const result = await pptx.inspect(input);
  assert.equal(result.slides, 5);
  assert.deepEqual(result.hidden, [2, 4, 5]);
  assert.deepEqual(pages(result), ['s1', 's2', 's2', 's2', 's3', 's4', 's5']);

  const output = path.join(root, 'deck.ko.pptx');
  await pptx.rewrite(input, output, { 's2:1': '안녕', 's4:1': '건너뜀' });
  const after = unpack(output);
  assert.ok(after['ppt/slides/slide1.xml'].toString('utf8').startsWith(SLIDE_OPEN.replace('<p:sld ', '<p:sld show="0" ')));
  assert.equal(after['ppt/slides/slide4.xml'].toString('utf8'), bare('x:', 'false', '건너뜀'));
  const again = await pptx.inspect(output);
  assert.deepEqual(again.hidden, [2, 4, 5]);
  assert.deepEqual(pages(again), pages(result));
  assert.equal(again.segments.find(item => item.id === 's4:1').text, '건너뜀');
});

test('rewrite keeps every element when a translation drops or breaks its marks', async t => {
  const root = workspace(t);
  const input = pack(path.join(root, 'deck.pptx'), parts());
  const output = path.join(root, 'out.pptx');
  await pptx.rewrite(input, output, { 's2:2': '눌러서 <r7>이동</r7></r1>\r\n다음 줄' });
  const slide = unpack(output)['ppt/slides/slide1.xml'].toString('utf8');
  const plainRun = text => `<a:r><a:rPr lang="en-US" dirty="0"/><a:t>${text}</a:t></a:r>`;
  assert.ok(slide.includes(`<a:p>${BULLET}${plainRun('눌러서 ')}${plainRun('이동')}`
    + `${BREAK}${plainRun('다음 줄')}${FIELD.slice(BREAK.length)}`));
  assert.ok(slide.includes(TITLE));
  await pptx.inspect(output);
});

test('unusable input is refused with a Korean message and no output', async t => {
  const root = workspace(t);
  const output = path.join(root, 'out.pptx');
  const plain = path.join(root, 'plain.pptx');
  fs.writeFileSync(plain, 'not a presentation');
  await assert.rejects(pptx.inspect(plain), /PPTX 형식의 파일이 아닙니다/);

  const locked = path.join(root, 'locked.pptx');
  fs.writeFileSync(locked, Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(512),
    Buffer.from('EncryptedPackage', 'utf16le')]));
  await assert.rejects(pptx.inspect(locked), /암호로 보호된/);
  await assert.rejects(pptx.rewrite(locked, output, {}), /암호로 보호된/);

  const document = pack(path.join(root, 'document.pptx'), { '[Content_Types].xml': '<Types/>', 'word/document.xml': '<w/>' });
  await assert.rejects(pptx.inspect(document), /PPTX 형식의 파일이 아닙니다/);

  const entity = pack(path.join(root, 'entity.pptx'), parts({
    'ppt/slides/slide2.xml': `<?xml version="1.0"?><!DOCTYPE p [<!ENTITY a "aaaa">]>${SECOND.slice(HEAD.length)}`,
  }));
  await assert.rejects(pptx.inspect(entity), /손상되었거나/);
  await assert.rejects(pptx.rewrite(entity, output, { 's1:1': '가' }), /손상되었거나/);

  const missing = pack(path.join(root, 'missing.pptx'), parts({ 'ppt/_rels/presentation.xml.rels': rels([]) }));
  await assert.rejects(pptx.inspect(missing), /손상되었거나/);

  await assert.rejects(pptx.inspect(path.join(root, 'legacy.ppt')), /PPTX 파일만/);
  await assert.rejects(pptx.rewrite(plain, plain, {}), /원본 프레젠테이션 위에는/);
  assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('out.pptx')), []);
});

test('a cancelled call rejects with the abort error', async t => {
  const input = pack(path.join(workspace(t), 'deck.pptx'), parts());
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(pptx.inspect(input, { signal: controller.signal }), error => error.name === 'AbortError');
});
