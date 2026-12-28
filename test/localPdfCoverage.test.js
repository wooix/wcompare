const { test } = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');

const python = process.env.WCOMPARE_LOCAL_PYTHON
  || path.join(os.homedir(), '.local/share/wcompare/pdf-runtime/bin/python3');
const available = spawnSync(python, ['-c', 'import pymupdf']).status === 0;

test('local PDF joins prose split by stacked indices and leaves room for tall formulas', { skip: !available }, () => {
  const workerDir = path.resolve(__dirname, '../resources/pdf-links');
  execFileSync(python, ['-B', '-c', `
import sys
sys.path.insert(0, sys.argv[1])
from translateLocal import *

def span(text, x, end, y, size=10, font="Helvetica"):
    return dict(text=text, origin=(x,y), bbox=(x,y-size*.8,end,y+size*.2), size=size, font=font, flags=0)

def line(*spans):
    box = pdf.Rect()
    for item in spans:
        box |= pdf.Rect(item["bbox"])
    return dict(spans=list(spans), bbox=tuple(box), wmode=0, dir=(1,0))

class Page:
    rect = pdf.Rect(0,0,600,800)
    def get_text(self, *args, **kwargs):
        first = line(span("The operator",54,113,100), span("Φ",116,125,100,10,"Math"),
                     span("score",125,145,96,8))
        index = line(span("t",125,129,103,8,"Math"))
        rest = line(span("ranks the",148,195,100))
        more = line(span("remaining assets.",54,180,112))
        return {"blocks":[dict(type=0, lines=[first]), dict(type=0, lines=[index,rest,more])]}

page = Page()
block, = blocks(page)
source, literals = source_for(block)
assert source == "The operator {v0} ranks the remaining assets.", source
formula = literals["{v0}"]
assert formula.box.y0 < 90 and formula.box.y1 > 104
size, runs = fit(page,block,"연산자 {v0}는 나머지 자산의 순위를 매긴다.",Typeface(),literals,block.box.width)
first, second = sorted(set(r[1] for r in runs))
assert first >= 100
assert second - first >= (formula.box.y1-formula.baseline)*size/formula.size + .95*size
assert not inline_continuation(line(span("First term",54,110,100),span("Φ",111,120,100,10,"Math")),
                               line(span("Other column",318,430,100)))
`, workerDir]);
});

test('local PDF retains inline formula appearance while translating its surrounding text', { skip: !available }, () => {
  const workerDir = path.resolve(__dirname, '../resources/pdf-links');
  execFileSync(python, ['-B', '-c', [
    'import re, sys',
    'sys.path.insert(0, sys.argv[1])',
    'from translateLocal import *',
    'face = Typeface()',
    'with pdf.open() as document:',
    '    page = document.new_page()',
    '    page.insert_font(fontname="STIXMath", fontbuffer=face.faces["wcompareMath"].buffer)',
    '    page.insert_text((54, 76), "We define the predicted output", fontsize=10)',
    '    page.insert_text((194, 76), "𝑝", fontsize=10, fontname="STIXMath")',
    '    page.insert_text((201, 78), "1", fontsize=7)',
    '    page.insert_text((209, 76), "as the input probability.", fontsize=10)',
    '    page.draw_rect((54, 108, 290, 145), color=(0, 0, 1))',
    '    class Translator:',
    '        def translate(self, source, literals, **options):',
    '            assert len(literals) == 1 and isinstance(literals["{v0}"], InlineMath), (source, literals)',
    '            assert "predicted output" in source and "input probability" in source, source',
    '            return "예측 출력 {v0}을 입력 확률로 정의한다."',
    '    assert translate_page(page, Translator(), face) == (1, 0)',
    '    reopened = pdf.open(stream=document.tobytes(), filetype="pdf")',
    '    target = reopened[0]',
    '    assert "예측 출력" in target.get_text() and "입력 확률" in target.get_text()',
    '    assert "predicted output" not in target.get_text()',
    '    assert len(target.get_images()) == 1 and len(target.get_drawings()) == 1',
    '    assert face.select("⃝") and face.select("𝑝")',
    '    first = Block([{"origin": (180, 76), "bbox": (180, 68, 187, 78), "font": "STIXMath", "text": "𝑝"}], pdf.Rect(54, 65, 187, 78), 10, False)',
    '    second = Block([{"origin": (188, 78), "font": "Helvetica", "text": "1"}], pdf.Rect(54, 70, 290, 89), 10, False)',
    '    assert shares_math_line(first, second)',
    '    second.spans[0]["origin"] = (320, 78)',
    '    assert not shares_math_line(first, second)',
    '    fallback = object.__new__(LocalTranslator)',
    '    replies = iter(["원래 표식이 없습니다", "예측 확률 [[WCP0]]을 정의한다."])',
    '    fallback.request = lambda *args: next(replies)',
    '    assert fallback.translate("Define probability {v0}.", {"{v0}": "0.51"}) == "예측 확률 {v0}을 정의한다."',
    '    def extra_bold(prompt, limit):',
    '        assert "Preserve the <b>" not in prompt',
    '        return "<b>어텐션 점수</b>를 계산한다."',
    '    fallback.request = extra_bold',
    '    assert fallback.translate("Calculate the attention score.", {}) == "어텐션 점수를 계산한다."',
  ].join('\n'), workerDir], { stdio: 'pipe' });
});

test('local PDF keeps columns and adjacent table cells separate', { skip: !available }, () => {
  const workerDir = path.resolve(__dirname, '../resources/pdf-links');
  execFileSync(python, ['-B', '-c', [
    'import sys',
    'sys.path.insert(0, sys.argv[1])',
    'from translateLocal import Block, blocks, column_width, pdf',
    'left = Block([], pdf.Rect(54, 150, 280, 390), 9, False)',
    'title = Block([], pdf.Rect(55, 85, 557, 120), 17, True)',
    'right = Block([], pdf.Rect(318, 170, 550, 250), 9, False)',
    'wide = Block([], pdf.Rect(54, 450, 555, 470), 9, False)',
    'for entries in ([title, wide, left, right], [right, wide, title, left]):',
    '    assert left.box.x0 + column_width(left, entries) <= right.box.x0 - 2',
    'doc = pdf.open()',
    'page = doc.new_page()',
    'for x, y, text in [(385,220,"Model"), (458,220,"AUROC"), (385,231,"GBDT"), (458,231,"0.59")]:',
    '    page.insert_text((x,y), text, fontsize=9)',
    'cells = list(blocks(page))',
    'assert [b.spans[0]["text"] for b in cells] == ["Model", "AUROC", "GBDT", "0.59"]',
  ].join('\n'), workerDir]);
});
