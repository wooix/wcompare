const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const units = require('../src/main/translationUnits');
const links = require('../src/main/pdfTranslationLinks');
const { makePdf } = require('./helpers/makePdf');
const { sampleUnits } = require('./helpers/explanationFixture');

const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
function paperIn(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-units-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paper = { root, source: path.join(root, 'paper.pdf'), translation: path.join(root, 'paper.ko.pdf'), aiDir: path.join(root, 'ai') };
  fs.mkdirSync(paper.aiDir);
  fs.writeFileSync(paper.source, makePdf(3, { lines: 20 }));
  fs.writeFileSync(paper.translation, makePdf(3, { lines: 15 }));
  paper.data = { sourceHash: sha(paper.source) };
  return paper;
}
const store = (paper, value) => fs.writeFileSync(path.join(paper.aiDir, 'translation-units.json'), JSON.stringify(value));

test('saved units are reused only for the same source and translation', async t => {
  const paper = paperIn(t);
  const saved = { version: units.VERSION, units: sampleUnits(), sourceHash: paper.data.sourceHash, outputHash: sha(paper.translation) };
  store(paper, saved);
  assert.deepEqual(await units.ensure(paper), saved);
  fs.rmSync(paper.translation);
  await assert.rejects(units.ensure(paper), /번역본을 찾을 수 없습니다/);
});

test('malformed unit lists are not accepted', () => {
  const good = { version: units.VERSION, units: sampleUnits() };
  assert.ok(units.valid(good));
  assert.ok(!units.valid({ ...good, version: 0 }));
  assert.ok(!units.valid({ ...good, units: [] }));
  assert.ok(!units.valid({ ...good, units: [good.units[0], good.units[0]] }));
  assert.ok(!units.valid({ ...good, units: [{ ...good.units[0], id: '../x' }] }));
});

test('an interpretation is stale only when the translation it used was replaced', t => {
  const paper = paperIn(t);
  const before = sha(paper.translation);
  assert.equal(units.isStale(paper, { translationHash: before }), false);
  assert.equal(units.isStale(paper, {}), false); // 번역 해시가 없는 예전 해석
  fs.writeFileSync(paper.translation, makePdf(3, { lines: 9 }));
  assert.equal(units.isStale(paper, { translationHash: before }), true);
  // 링크 보정은 번역문을 바꾸지 않는다.
  links.writeJson(links.reportPath(paper), { sourceHash: paper.data.sourceHash, inputHash: before, outputHash: sha(paper.translation) });
  assert.equal(units.isStale(paper, { translationHash: before }), false);
  fs.rmSync(paper.translation);
  assert.equal(units.isStale(paper, { translationHash: before }), false);
});

const pymupdf = process.env.WCOMPARE_LOCAL_PYTHON
  || path.join(os.homedir(), '.local/share/wcompare/pdf-runtime/bin/python3');
const canWrite = links.supported && spawnSync(pymupdf, ['-c', 'import pymupdf']).status === 0;

test('one printed Korean line stays one unit', { skip: !canWrite }, async t => {
  const paper = paperIn(t);
  const line = '검증용 번역 417번. 번역은 한 번이면 충분합니다.';
  execFileSync(pymupdf, ['-B', '-c', `
import sys, pymupdf
doc = pymupdf.open()
doc.new_page().insert_text((50, 146), sys.argv[2], fontsize=12, fontname='korea')
doc.save(sys.argv[1])
`, paper.translation, line]);
  const { units: found } = await units.ensure(paper);
  assert.deepEqual(found.map(unit => unit.text), [line]);
});

test('a row reads left to right, wide printed spaces do not split it, and columns keep their order', { skip: !links.supported }, () => {
  execFileSync(process.env.WCOMPARE_PYTHON || '/usr/bin/python3', ['-B', '-c', `
import sys
sys.path.insert(0, sys.argv[1])
from units import Block, Char, Item, Line, reading_order, text_lines

def glyph(text, x, y=700, width=9, top=8, space=False, obj=1):
    return Char(text, (x, y, x + width, y + top), y, 10, space, space, False, False, obj)

def item(text, x, y, top=8):
    block = Block(Line([glyph(text, x, y, top=top)]))
    return Item(block.box, [block], False)

def order(items):
    return ''.join(i.blocks[0].text for i in reading_order(items, 300))

def sentence(obj):
    return [glyph('가', 50), glyph('.', 60, width=1, top=1), glyph('나', 81, space=True, obj=obj)]

assert [line.text for line in text_lines(sentence(1))] == ['가. 나']
assert len(text_lines(sentence(2))) == 2  # separately printed text across a column gap
assert order([item('나', 200, 700, 9), item('가', 50, 700, 7)]) == '가나'
assert order([item('나', 50, 688), item('가', 50, 700)]) == '가나'
columns = [item(c, 50, y) for c, y in zip('가나다', (700, 680, 660))] + [item(c, 320, y) for c, y in zip('라마바', (701, 681, 661))]
assert order(columns) == '가나다라마바', order(columns)
`, path.resolve(__dirname, '../resources/pdf-links')]);
});

test('the PDF tool reads the translated page in order with stable IDs and crops images', { skip: !links.supported }, async t => {
  const paper = paperIn(t);
  const first = await units.ensure(paper);
  assert.deepEqual([...new Set(first.units.map(unit => unit.page))], [1, 2, 3]);
  const body = first.units.filter(unit => unit.kind === 'text').map(unit => unit.text).join(' ');
  assert.match(body, /Line 1 of page 1 lorem ipsum.*Line 15 of page 1 lorem ipsum.*Line 1 of page 2/s);
  assert.ok(!body.includes('Line 16')); // 번역본에 없는 원문은 들어오지 않는다
  assert.ok(first.units.some(unit => unit.source?.text.includes('Line 1 of page 1')));
  fs.rmSync(path.join(paper.aiDir, 'translation-units.json'));
  const again = await units.ensure(paper);
  assert.deepEqual(again.units.map(unit => unit.id), first.units.map(unit => unit.id));
  const media = path.join(paper.root, 'media');
  await units.renderImages(paper.translation, [{ name: `${first.units[0].id}.png`, page: 1, rect: first.units[0].rect }], media);
  assert.equal(fs.readFileSync(path.join(media, `${first.units[0].id}.png`)).subarray(1, 4).toString(), 'PNG');
  assert.deepEqual(fs.readdirSync(paper.aiDir).filter(name => name.startsWith('.units-')), []);
});
