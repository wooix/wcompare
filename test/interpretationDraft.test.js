const { test } = require('node:test');
const assert = require('node:assert/strict');
const { assemble, verifyBody } = require('../src/main/interpretationDraft');
const { sampleUnits } = require('./helpers/explanationFixture');

const options = { key: 'k'.repeat(64), sourceHash: 'a'.repeat(64), title: 'paper' };
const chapter = (items, extra = {}) => ({ kind: 'main', title: '장', intro: '논지', takeaways: ['정리'], items, ...extra });
const [one, two, three] = sampleUnits();
const build = (draft, units = sampleUnits()) => assemble(draft, units, options);

test('body text comes from the translation units, never from the draft', () => {
  const { paper, added } = build({ chapters: [chapter([{ unit: one.id }, { note: '<p>해설</p>' }, { unit: two.id }, { unit: three.id }])] });
  const blocks = paper.chapters[0].blocks;
  assert.deepEqual(blocks.map(block => block.id), [`S1-${one.id}`, `S1-note-${one.id}`, `S1-${two.id}`, `S1-${three.id}`]);
  assert.equal(blocks[0].html, one.html);
  assert.equal(blocks[1].origin, 'ai');
  assert.deepEqual(added, []);
  assert.match(paper.sourceInventory[one.id].html, /Source of page 1/);
});

test('drafts that write, invent or repeat body text are rejected', () => {
  const reject = (items, pattern) => assert.throws(() => build({ chapters: [chapter(items)] }), pattern);
  reject([{ unit: one.id, html: '<p>고친 번역</p>' }], /허용하지 않는 항목 html/);
  reject([{ unit: one.id, text: '고친 번역' }], /허용하지 않는 항목 text/);
  reject([{ unit: 'p09-deadbeef' }], /없는 unit ID/);
  reject([{ unit: one.id }, { unit: one.id }], /두 번/);
  reject([{ unit: one.id, note: '<p>섞기</p>' }], /나누세요/);
  reject([{ unit: [two.id, one.id] }], /읽는 순서/);
  assert.throws(() => build({ chapters: [] }), /본문 장/);
  assert.throws(() => build({ chapters: [chapter([], { intro: '' })] }), /intro/);
});

test('the body cannot be reordered across items, headings, sections or chapters', () => {
  const reject = (chapters, front = []) => assert.throws(() => build({ front, chapters }), /읽는 순서/);
  reject([chapter([{ unit: three.id }, { unit: two.id }, { unit: one.id }])]);
  reject([chapter([{ unit: one.id }], { title: undefined, heading: two.id })]);
  reject([chapter([{ unit: three.id }], { sections: [{ title: '절', items: [{ unit: two.id }] }] })]);
  reject([chapter([{ unit: two.id }]), chapter([{ unit: one.id }])]);
  reject([chapter([{ unit: one.id }])], [{ unit: two.id }]);
});

test('only adjacent units can be joined, so a skipped unit always has a place', () => {
  assert.throws(() => build({ chapters: [chapter([{ unit: [one.id, three.id] }])] }), /바로 이어지지 않아/);
  const { paper, added } = build({ chapters: [chapter([{ unit: [one.id, two.id] }])] });
  assert.deepEqual(added, [three.id]);
  assert.deepEqual(paper.chapters[0].blocks.map(block => block.html), [`${one.html} ${two.html}`, three.html]);
});

test('units the draft forgot are inserted in reading order without separating a note from its passage', () => {
  const { paper, added } = build({ chapters: [chapter([{ unit: one.id }, { note: '<p>해설</p>' }, { unit: three.id }])] });
  assert.deepEqual(added, [two.id]);
  assert.deepEqual(paper.chapters[0].blocks.map(block => block.sourceId || 'note'), [one.id, 'note', two.id, three.id]);
  const front = build({ chapters: [chapter([{ unit: two.id }, { unit: three.id }])] });
  assert.deepEqual(front.paper.abstract.map(block => block.sourceId), [one.id]);
});

test('visual units and image views become crops of the translated page', () => {
  const units = sampleUnits();
  units[1] = { ...two, kind: 'visual', text: '표의 글' };
  const { paper, images } = build({ chapters: [chapter([{ unit: one.id, view: 'image' }, { unit: two.id }, { unit: three.id }])] }, units);
  assert.deepEqual(images.map(image => [image.name, image.page]), [[`${one.id}.png`, 1], [`${two.id}.png`, 2]]);
  assert.equal(paper.chapters[0].blocks[1].alt, '표의 글');
  assert.throws(() => build({ chapters: [chapter([], { title: undefined, heading: two.id })] }, units), /제목이 될 수 없습니다/);
});

test('glossary targets point at the block that shows the unit', () => {
  const draft = { chapters: [chapter([{ unit: one.id }, { unit: two.id }, { unit: three.id }])],
    glossary: [{ term: 'Queue (대기열)', description: '줄', target: two.id }] };
  assert.equal(build(draft).paper.glossary[0].target, `S1-${two.id}`);
  draft.glossary[0].target = 'nowhere';
  assert.throws(() => build(draft), /glossary\[0\]\.target/);
});

test('the built reader is compared with the translation letter by letter', () => {
  const units = sampleUnits();
  const { paper } = build({ chapters: [chapter(units.map(unit => ({ unit: unit.id })))] }, units);
  const html = change => paper.chapters[0].blocks.map(block => `<p class="ltx_p" data-trid="${block.id}">${change(block.html)}</p>`).join('');
  assert.equal(verifyBody(paper, units, () => html(value => value)), 3);
  assert.throws(() => verifyBody(paper, units, () => html(value => value.replace('둘째', '두번째'))), /번역본과 다릅니다/);
  assert.throws(() => verifyBody(paper, units, () => ''), /결과에 없습니다/);
});

test('the check covers headings, every joined unit, order and completeness', () => {
  const units = sampleUnits();
  const { paper } = build({ chapters: [chapter([{ unit: [two.id, three.id] }], { title: undefined, heading: one.id })] }, units);
  const [block] = paper.chapters[0].blocks;
  const html = title => `<h2>${title}</h2><p data-trid="${block.id}">${block.html}</p>`;
  assert.equal(verifyBody(paper, units, () => html(one.text)), 1);
  assert.throws(() => verifyBody(paper, units, () => html('다른 제목')), /제목 .*다릅니다/);
  assert.throws(() => verifyBody(paper, [units[0], units[1], { ...units[2], html: '다른 글' }], () => html(one.text)), /번역본과 다릅니다/);
  assert.throws(() => verifyBody(paper, [units[1], units[0], units[2]], () => html(one.text)), /순서/);
  assert.throws(() => verifyBody(paper, [...units, { ...three, id: 'p04-dddddddd' }], () => html(one.text)), /결과에 없습니다/);
});
