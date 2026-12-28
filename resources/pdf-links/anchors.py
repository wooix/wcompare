"""Match the text beneath a source link against glyphs in the translated PDF."""
from collections import namedtuple
import math
import re
import unicodedata

import pypdfium2.raw as pdfium

Glyph = namedtuple('Glyph', 'text rect space obj', defaults=[False, None])
Match = namedtuple('Match', 'start end rects')


def norm(text):
    return ''.join(c for c in unicodedata.normalize('NFKC', text).casefold()
                   if not c.isspace() and c not in ',;.:()[]{}‐‑-')


def glyphs(page):
    text = page.get_textpage()
    result = []
    seen = {}
    space = False
    for i in range(text.count_chars()):
        char = chr(pdfium.FPDFText_GetUnicode(text, i))
        if char.isspace():
            space = True
            continue
        if not char.isprintable():
            continue
        obj = pdfium.FPDFText_GetTextObject(text, i)
        if not obj or pdfium.FPDFTextObj_GetTextRenderMode(obj) in (3, 7):
            continue
        rect = text.get_charbox(i)
        if rect[2] <= rect[0] or rect[3] <= rect[1]:
            continue
        g = Glyph(char, rect, space, obj)
        space = False
        key = signature(g)
        if key not in seen:
            seen[key] = len(result)
            result.append(g)
        else:
            result[seen[key]] = g
    text.close()
    return result


def signature(glyph):
    return glyph.text, tuple(round(x, 1) for x in glyph.rect)


def center(rect):
    return (rect[0]+rect[2])/2, (rect[1]+rect[3])/2


def inside(point, rect):
    x, y = point
    return rect[0] <= x <= rect[2] and rect[1] <= y <= rect[3]


def union(rects):
    return (min(r[0] for r in rects), min(r[1] for r in rects),
            max(r[2] for r in rects), max(r[3] for r in rects))


def lines(glyph_list):
    groups = []
    for glyph in glyph_list:
        rect = glyph.rect
        if groups:
            prev = groups[-1][-1]
            height = max(prev[3]-prev[1], rect[3]-rect[1], 2)
            if (abs(center(prev)[1]-center(rect)[1]) < height * .6 and
                    prev[0]-2 <= rect[0] <= prev[2]+height*1.4):
                groups[-1].append(rect)
                continue
        groups.append([rect])
    # Slight vertical padding keeps punctuation and short glyphs easy to click.
    return [(l-.35, b-.8, r+.35, t+.8) for l,b,r,t in map(union, groups)]


class PageText:
    def __init__(self, chars):
        self.glyphs = chars
        self.stream = ''
        self.indices = []
        parts = []
        for i, glyph in enumerate(chars):
            part = norm(glyph.text)
            parts.append(part)
            self.indices.extend([i]*len(part))
        self.stream = ''.join(parts)

    def matches(self, phrases):
        found = {}
        for phrase in phrases:
            needle = norm(phrase)
            if not needle:
                continue
            start = self.stream.find(needle)
            while start != -1:
                end = start + len(needle)
                # Do not match a reference digit inside a year, or Fig. 1 inside Fig. 12.
                first, last = self.indices[start], self.indices[end-1]
                before = self.glyphs[first-1] if first else None
                after = self.glyphs[last+1] if last+1 < len(self.glyphs) else None
                in_number = ((needle[0].isdigit() and before and before.text.isdigit() and not self.glyphs[first].space)
                             or (needle[-1].isdigit() and after and after.text.isdigit() and not after.space))
                if not in_number:
                    glyphs = self.glyphs[self.indices[start]:self.indices[end-1]+1]
                    rects = lines(glyphs)
                    # Do not construct a phrase across unrelated text objects or columns.
                    if all(abs(center(a)[1]-center(b)[1]) < max(24, 2*(a[3]-a[1]))
                           for a,b in zip(rects, rects[1:])):
                        found[(start,end)] = Match(start,end,rects)
                start = self.stream.find(needle, start+1)
        return list(found.values())


def phrases(label, prefix):
    variants = [label]
    if re.search(r'et\s*al', label, re.I):
        variants.append(re.sub(r'et\s*al\.?', '등', label, flags=re.I))
    labels = {'figure':'그림','fig':'그림','table':'표','section':'절','sec':'절',
              'appendix':'부록','equation':'식','eq':'식','algorithm':'알고리즘',
              'theorem':'정리','lemma':'보조정리','chapter':'장'}
    # Sometimes only the number is inside the source annotation.
    contextual = re.search(r'(figure|fig|table|section|sec|appendix|equation|eq|algorithm|theorem|lemma|chapter)\.?$', prefix, re.I)
    label = re.sub(r'^(figures|tables|sections|equations)(?=[A-Z\d(])', lambda m:m[1][:-1], label, flags=re.I).strip('(),')
    ref = (contextual.group()+label if contextual and re.fullmatch(r'[A-Z\d][.\d]*', label) else label)
    ref = ref.replace('(', '').replace(')', '').rstrip('.,')
    match = re.fullmatch(r'(figure|fig|table|section|sec|appendix|equation|eq|algorithm|theorem|lemma|chapter)\.?([A-Z\d][.\d]*)', ref, re.I)
    if match:
        kind, number = match.groups()
        word = labels[kind.lower()]
        variants = [ref, word+number]
        if word in ('절','장','식'):
            variants.append(number+word)
        if word == '절':
            variants += ['섹션'+number, number+'장']
    return variants


def choose(matches, rect, occurrence=None):
    if occurrence is not None:
        ordered = sorted(matches, key=lambda m:m.start)
        return ordered[occurrence-1] if 0 < occurrence <= len(ordered) else None
    x,y = center(rect)
    def distance(m):
        mx,my = center(m.rects[0])
        return math.hypot((mx-x)*.28, my-y)
    ranked = sorted(matches, key=distance)
    if not ranked:
        return None
    if len(ranked) == 1:
        return ranked[0]
    if distance(ranked[0]) > 82 or distance(ranked[1]) - distance(ranked[0]) < 6:
        return None
    return ranked[0]


def bibliography_title(old, group, target):
    """A translated bibliography title starts after the same authors and year.
    Only claim the title when its source start and its translated terminator are identifiable.
    """
    start = group[0]['start']
    if start is None:
        return None
    prefix = ''.join(g.text for g in old[max(0,start-70):start])
    year = re.search(r'(\d{4}[a-z]?)\.$', prefix, re.I)
    if not year:
        return None
    end = group[-1]['end']
    after = ''.join(g.text for g in old[end+1:end+10])
    if not after.startswith(('.', '?', '!')) and old[end].text not in '.?!':
        return None
    before = norm(prefix)
    anchors = []
    for length in (24,18,12,8):
        anchors = target.matches([before[-length:]])
        if len(anchors)==1:
            break
    if len(anchors)!=1:
        return None
    begin = target.indices[anchors[0].end-1]+1
    chars = target.glyphs
    while begin < len(chars) and chars[begin].text in '.,:':
        begin += 1
    # Skip periods in decimal numbers and URLs. Require Korean text within the title.
    for stop in range(begin+1,min(len(chars),begin+260)):
        if chars[stop].text not in '.?!。！？':
            continue
        if chars[stop].text == '.' and chars[stop-1].text.isdigit() and stop+1<len(chars) and chars[stop+1].text.isdigit():
            continue
        fragment=chars[begin:stop]
        if not any('가' <= g.text <= '힣' for g in fragment):
            continue
        boxes=lines(fragment)
        if (len(boxes) <= 5 and abs(center(boxes[0])[1]-center(group[0]['rect'])[1]) < 85 and
                all(abs(center(a)[1]-center(b)[1]) < 25 for a,b in zip(boxes,boxes[1:]))):
            return Match(begin,stop,boxes)
        return None
    return None

def listed_reference(label, prefix, target, rect):
    """For 'Figures 1 and 2' the second link often covers only '2' in both languages."""
    number = label.strip('(),.')
    if not re.fullmatch(r'[0-9]+', number):
        return None
    prior = re.search(r'(Figures?|Tables?|Equations?)\(?([0-9]+)\)?(?:and|,)$',prefix,re.I)
    if not prior:
        return None
    word = {'figure':'그림','table':'표','equation':'식'}[prior[1].lower().rstrip('s')]
    variants = [word+prior[2]+j+number for j in ('과','와','및','·',',')]
    hit = choose(target.matches(variants),rect)
    if not hit:
        return None
    start = hit.end-len(number)
    return Match(start,hit.end,lines(target.glyphs[target.indices[start]:target.indices[hit.end-1]+1]))

class VisibleInk:
    """Distinguish identical quotes painted at different locations in layered PDFs."""
    def __init__(self, page):
        self.page = page
        self.cache = {}
        self.width, self.height = page.get_size()
        self.bbox = page.get_bbox()

    def check(self, glyph):
        # Crop is in the rotated viewport; leave unfamiliar geometries to text matching.
        if self.page.get_rotation() or self.bbox[:2] != (0.,0.):
            return True
        key = signature(glyph)
        if key in self.cache:
            return self.cache[key]
        x,y,r,t = glyph.rect
        crop = tuple(max(0,math.floor(v)-1) for v in (x,y,self.width-r,self.height-t))
        if crop[0]+crop[2]>=self.width or crop[1]+crop[3]>=self.height:
            return False
        def render():
            bitmap = self.page.render(scale=2, crop=crop)
            try:
                return bytes(bitmap.buffer)
            finally:
                bitmap.close()
        original = render()
        if not pdfium.FPDFPageObj_SetIsActive(glyph.obj, 0):
            return True
        try:
            without = render()
        finally:
            pdfium.FPDFPageObj_SetIsActive(glyph.obj, 1)
        result = any(abs(a-b)>12 for a,b in zip(original,without))
        self.cache[key] = result
        return result
