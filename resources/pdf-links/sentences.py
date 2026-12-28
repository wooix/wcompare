"""Resolve bilingual sentence quotes to actual PDF glyphs and viewer rectangles."""
from contextlib import ExitStack, closing
import json
from pathlib import Path
import sys
import unicodedata

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'dist/pdf-links'))
import pypdfium2 as pdfium
from anchors import VisibleInk, center, glyphs, lines, signature


class Passage:
    def __init__(self, page, chars):
        self.chars = chars
        self.visibility = VisibleInk(page)
        self.bbox = page.get_bbox()
        self.rotation = page.get_rotation()
        self.indices = []
        pieces = []
        for i, g in enumerate(chars):
            part = self.normalize(g.text)
            pieces.append(part)
            self.indices.extend([i] * len(part))
        self.compact = ''.join(pieces)

    @staticmethod
    def normalize(text):
        return ''.join(c for c in unicodedata.normalize('NFKC', text).casefold()
                       if not c.isspace() and c not in '\u00ad‐‑-')

    def spans(self, quote):
        needle = self.normalize(quote)
        if not needle:
            return []
        spans = []
        i = self.compact.find(needle)
        while i >= 0:
            spans.append((self.indices[i], self.indices[i+len(needle)-1]+1))
            i = self.compact.find(needle, i+1)
        if len(spans)>1:
            spans = [(a,b) for a,b in spans if self.visibility.check(self.chars[a])]
        return spans

    def point(self, x, y):
        l,b,r,t = self.bbox
        u,v = (x-l)/(r-l), (y-b)/(t-b)
        return {0:(u,1-v), 90:(v,u), 180:(1-u,v), 270:(1-v,1-u)}[self.rotation]

    def rects(self, start, end):
        boxes = []
        for l,b,r,t in lines(self.chars[start:end]):
            x1,y1 = self.point(l,b)
            x2,y2 = self.point(r,t)
            x,y = max(0,min(x1,x2)), max(0,min(y1,y2))
            w,h = min(1,max(x1,x2))-x, min(1,max(y1,y2))-y
            if w > 0 and h > 0:
                boxes.append(dict(x=x,y=y,w=w,h=h))
        return boxes

    def text(self, indices=None):
        indices = indices if indices is not None else range(len(self.chars))
        return ''.join((' ' if self.chars[i].space else '')+self.chars[i].text for i in indices).strip()


def extract(doc, n, stack, exclude=None):
    page = stack.enter_context(closing(doc[n-1]))
    chars = glyphs(page)
    if exclude:
        added = [g for g in chars if signature(g) not in exclude]
        # A fully unmodified page may contain a shared equation or bibliography.
        if added:
            chars = added
    return Passage(page, chars)


def resolve(source, translated, request):
    n = request['page']
    with pdfium.PdfDocument(source) as src, pdfium.PdfDocument(translated) as dst, ExitStack() as stack:
        if n < 1 or n > len(dst):
            return {}
        originals = {}
        def original(p):
            if p not in originals:
                originals[p] = extract(src,p,stack)
            return originals[p]
        exclude = {signature(g) for g in original(n).chars} if n <= len(src) else None
        target = extract(dst,n,stack,exclude)
        selected = set()
        for i,g in enumerate(target.chars):
            x,y = target.point(*center(g.rect))
            if any(r['x']<=x<=r['x']+r['w'] and r['y']<=y<=r['y']+r['h'] for r in request['rects']):
                if target.visibility.check(g):
                    selected.add(i)
        # Browser selection rectangles can bleed into adjacent lines. Intersect with
        # the selected DOM text whenever it identifies a unique overlapping passage.
        quote = request.get('selection','')
        spans = [(a,b) for a,b in target.spans(quote) if any(a<=i<b for i in selected)]
        if len(spans)==1:
            selected = set(range(*spans[0]))
        if not selected:
            return {}
        found, covered = [], set()
        for pair in request.get('pairs', []):
            if not isinstance(pair,dict) or pair.get('translationPage') != n:
                continue
            page = pair.get('sourcePage')
            if type(page) is not int or not 1 <= page <= len(src):
                continue
            if not all(isinstance(pair.get(k),str) and 0<len(pair[k])<=12000 for k in ('source','translation')):
                continue
            spans = target.spans(pair['translation'])
            occurrence = pair.get('translationOccurrence')
            if type(occurrence) is int and 1<=occurrence<=len(spans):
                spans = [spans[occurrence-1]]
            if len(spans)!=1:
                continue
            hits = [(a,b) for a,b in spans if any(a<=i<b for i in selected)]
            if len(hits)!=1:
                continue
            refs = original(page).spans(pair['source'])
            occurrence = pair.get('sourceOccurrence')
            if type(occurrence) is int and 1<=occurrence<=len(refs):
                refs = [refs[occurrence-1]]
            if len(refs)!=1:
                continue
            rects = original(page).rects(*refs[0])
            if rects:
                found.append(dict(page=page, rects=rects, pair=pair))
                covered.update(range(*hits[0]))
        missing = [i for i in selected-covered if any(c.isalnum() for c in target.chars[i].text)]
        if found and not missing:
            return dict(matches=found)
        context = {}
        for p in range(max(1,n-1),min(len(src),n+1)+1):
            context[p] = original(p).text()
        return dict(selected=target.text(sorted(selected)), translation=target.text(), originals=context)


if __name__ == '__main__':
    print(json.dumps(resolve(sys.argv[1],sys.argv[2],json.loads(Path(sys.argv[3]).read_text())),ensure_ascii=False))
