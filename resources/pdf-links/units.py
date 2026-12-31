"""Read a translated PDF as ordered text and image units that the HTML reader reuses verbatim.

extract  source.pdf translation.pdf output.json [--pairs sentence-pairs.json]
render   translation.pdf requests.json output-directory

Source text that the translation covers up is left out. Figures, tables and display equations are
kept as regions of the translated page, because extracted glyphs do not preserve their layout.
"""
import argparse
from collections import Counter, defaultdict
from contextlib import closing
import ctypes
from ctypes import byref
import hashlib
from html import escape
import json
import math
from pathlib import Path
import re
import statistics
import struct
import sys
import unicodedata
import zlib

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'dist/pdf-links'))
import pypdfium2 as pdfium
import pypdfium2.raw as raw
from anchors import glyphs, signature
from occludedText import copied_objects, unchanged_pixels
from sentences import Passage

VERSION = 2  # src/main/translationUnits.js; saved units of another version are extracted again
CAPTION = re.compile(r'^(?:그림|표|알고리즘|Figure|Fig\.|Table|Algorithm)\s*[\dA-Z]', re.I)
LIST_START = re.compile(r'^(?:\[\d{1,3}\]|[•●▪◦‣])')
MATH_FONT = re.compile(rb'CMMI|CMSY|CMEX|MSBM|MSAM|Math|Symbol', re.I)
BOLD_FONT = re.compile(rb'bold|demi|black|-medi(?:um)?$', re.I)
CLOSING = set('.,;:!?)]}%’”』」》…')


def hangul(text):
    return sum('가' <= c <= '힣' for c in text)


class Char:
    __slots__ = ('text', 'box', 'y', 'size', 'space', 'real', 'bold', 'math', 'obj')

    def __init__(self, text, box, y, size, space, real, bold, math_font, obj=None):
        self.text, self.box, self.y, self.size = text, box, y, size
        self.space, self.real, self.bold, self.obj = space, real, bold, obj
        self.math = (math_font or unicodedata.category(text) == 'Sm' or '\u0370' <= text <= '\u03ff'
                     or '\U0001d400' <= text <= '\U0001d7ff')


def font_style(handle):
    font = raw.FPDFTextObj_GetFont(handle)
    name = ctypes.create_string_buffer(256)
    raw.FPDFFont_GetBaseFontName(font, name, len(name))
    bold = raw.FPDFFont_GetWeight(font) >= 600 or bool(BOLD_FONT.search(name.value))
    return bold, bool(MATH_FONT.search(name.value))


def page_chars(page, hidden=frozenset()):
    result, seen, fonts = [], {}, {}
    space = real = False
    with closing(page.get_textpage()) as text:
        for i in range(text.count_chars()):
            code = raw.FPDFText_GetUnicode(text, i)
            char = '-' if code == 2 else chr(code)  # PDFium reports a line-end hyphen as U+0002.
            if char.isspace():
                space = True
                real = real or raw.FPDFText_IsGenerated(text, i) == 0
                continue
            if not char.isprintable():
                continue
            obj = raw.FPDFText_GetTextObject(text, i)
            if not obj or raw.FPDFTextObj_GetTextRenderMode(obj) in (3, 7):
                continue
            box = text.get_charbox(i)
            if box[2] <= box[0] or box[3] <= box[1]:
                continue
            key = char, tuple(round(v, 1) for v in box)
            if key in hidden:
                continue
            matrix = raw.FS_MATRIX()
            scale = 1
            if raw.FPDFText_GetMatrix(text, i, byref(matrix)):
                if abs(matrix.b) > abs(matrix.a) * .15:
                    continue  # Vertical stamps and axis labels stay in the page image.
                scale = math.hypot(matrix.c, matrix.d) or 1
            size = raw.FPDFText_GetFontSize(text, i) * scale
            if not 2 <= size <= 200:
                size = max(4, (box[3] - box[1]) * 1.3)
            x, y = ctypes.c_double(), ctypes.c_double()
            if not raw.FPDFText_GetCharOrigin(text, i, byref(x), byref(y)):
                y.value = box[1]
            address = ctypes.cast(obj, ctypes.c_void_p).value
            if address not in fonts:
                fonts[address] = font_style(obj)
            item = Char(char, box, y.value, size, space, real, *fonts[address], address)
            space = real = False
            if key in seen:
                result[seen[key]] = item
            else:
                seen[key] = len(result)
                result.append(item)
    return result


def covered_text(page, original):
    """Signatures of source glyphs that remain in the page content but cannot be read on the page."""
    candidates = copied_objects(page, original)
    if not candidates:
        return frozenset()
    width, height = page.get_size()
    rows = unchanged_pixels(page, candidates, 240) if width * height <= 1_000_000 else []
    hidden = {(c, tuple(round(v, 1) for v in rect)) for row in rows for c, _, _, rect in row}
    # The pixel budget can run out. Source glyphs printed through by new glyphs are not readable text.
    copied = {(c, tuple(round(v, 1) for v in rect)) for row, _ in candidates for c, _, _, rect in row}
    grid = defaultdict(list)
    for glyph in glyphs(page):
        if signature(glyph) in copied:
            continue
        l, b, r, t = glyph.rect
        for column in range(int(l // 20), int(r // 20) + 1):
            for line in range(int(b // 20), int(t // 20) + 1):
                grid[column, line].append(glyph.rect)
    for row, _ in candidates:
        struck = 0
        for _, _, _, (l, b, r, t) in row:
            near = grid.get((int((l + r) / 2 // 20), int((b + t) / 2 // 20)), ())
            struck += any((min(r, q[2]) - max(l, q[0])) > 0 and (min(t, q[3]) - max(b, q[1])) > 0
                          and (min(r, q[2]) - max(l, q[0])) * (min(t, q[3]) - max(b, q[1])) > .25 * (r - l) * (t - b)
                          for q in near)
        if struck >= max(2, .4 * len(row)):
            hidden.update((c, tuple(round(v, 1) for v in rect)) for c, _, _, rect in row)
    return frozenset(hidden)


def join_boxes(boxes):
    boxes = list(boxes)
    return (min(b[0] for b in boxes), min(b[1] for b in boxes), max(b[2] for b in boxes), max(b[3] for b in boxes))


class Line:
    def __init__(self, chars):
        self.chars = chars
        self.measure()

    def measure(self):
        sizes = Counter(round(c.size, 1) for c in self.chars)
        self.size = max(sizes, key=lambda value: (sizes[value], value))
        body = [c.y for c in self.chars if c.size >= self.size * .8]
        self.base = statistics.median(body or [c.y for c in self.chars])
        self.box = join_boxes(c.box for c in self.chars)
        self.left, _, self.right, _ = self.box
        self.bold = sum(c.bold for c in self.chars) >= .8 * len(self.chars)

    @property
    def text(self):
        return ''.join((' ' if i and c.space else '') + c.text for i, c in enumerate(self.chars))


def text_lines(chars):
    runs = []
    for c in chars:
        if runs:
            run = runs[-1]
            previous = run[-1]
            size = max(previous.size, c.size)
            base = max(run[-6:], key=lambda item: item.size).y
            gap = c.box[0] - previous.box[2]
            # A full-width period and a full-width space leave almost 2 em blank inside one printed string.
            limit = 2.6 if c.real and c.obj is not None and c.obj == previous.obj else 1.8 if c.space else 1
            if abs(c.y - base) < .55 * size and -.6 * size < gap < limit * size:
                run.append(c)
                continue
        runs.append([c])
    lines = []
    for run in sorted(map(Line, runs), key=lambda line: line.left):
        best = None
        for line in lines:
            size = max(line.size, run.size)
            distance = abs(line.base - run.base)
            if distance < .5 * size and -.3 * size < run.left - line.right < size:
                if best is None or distance < best[0]:
                    best = distance, line
        if best:
            line = best[1]
            run.chars[0].space = run.left - line.right > .16 * line.size
            line.chars += run.chars
            line.measure()
        else:
            lines.append(run)
    return lines


class Block:
    def __init__(self, line):
        self.lines = [line]

    @property
    def box(self):
        return join_boxes(line.box for line in self.lines)

    @property
    def chars(self):
        return [c for line in self.lines for c in line.chars]

    @property
    def text(self):
        return ' '.join(line.text for line in self.lines)

    def accepts(self, line):
        last = self.lines[-1]
        size = max(last.size, line.size)
        gap = last.base - line.base
        if not .75 * size <= gap <= 1.85 * size or min(last.size, line.size) < .86 * size or last.bold != line.bold:
            return None
        overlap = min(last.right, line.right) - max(last.left, line.left)
        if overlap < .5 * min(last.right - last.left, line.right - line.left) or LIST_START.match(line.text):
            return None
        if len(self.lines) > 1:
            leading = self.lines[-2].base - last.base
            if not .7 * leading <= gap <= 1.3 * leading:
                return None
            left = min(item.left for item in self.lines)
            centered = abs((line.left + line.right) - (last.left + last.right)) < 2 * size
            if not centered and .9 * size < line.left - left < 5 * size and last.left - left < .3 * size:
                return None  # indented first line of the next paragraph
            if last.left - line.left > .9 * size and abs(self.lines[0].left - line.left) < .3 * size and not centered:
                return None  # next entry of a hanging list
        return gap


def text_blocks(lines):
    blocks = []
    for line in sorted(lines, key=lambda item: (-item.base, item.left)):
        options = [(gap, i) for i, block in enumerate(blocks) for gap in [block.accepts(line)] if gap is not None]
        if options:
            blocks[min(options)[1]].lines.append(line)
        else:
            blocks.append(Block(line))
    return blocks


def words(text):
    return len(re.findall(r'[A-Za-z]{4,}', text))


def overlaps(a, b, pad_x=0, pad_y=0):
    return (min(a[2], b[2]) - max(a[0], b[0]) > -pad_x) and (min(a[3], b[3]) - max(a[1], b[1]) > -pad_y)


def contains(region, box):
    x, y = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    return region[0] <= x <= region[2] and region[1] <= y <= region[3]


def merge_regions(regions, pad_x=4, pad_y=4):
    regions = list(regions)
    changed = True
    while changed:
        changed = False
        for i in range(len(regions)):
            for j in range(len(regions) - 1, i, -1):
                if overlaps(regions[i][0], regions[j][0], pad_x, pad_y):
                    regions[i] = join_boxes([regions[i][0], regions[j][0]]), regions[i][1] or regions[j][1]
                    regions.pop(j)
                    changed = True
    return regions


def bounds(obj):
    values = [ctypes.c_float() for _ in range(4)]
    return tuple(v.value for v in values) if raw.FPDFPageObj_GetBounds(obj, *map(byref, values)) else None


def drawn_path(obj):
    fill, stroke = ctypes.c_int(), ctypes.c_int()
    if not raw.FPDFPath_GetDrawMode(obj, byref(fill), byref(stroke)):
        return False
    for used, read in ((stroke.value, raw.FPDFPageObj_GetStrokeColor), (fill.value, raw.FPDFPageObj_GetFillColor)):
        color = [ctypes.c_uint() for _ in range(4)]
        # White boxes are what overlay translators put over the source text.
        if used and read(obj, *map(byref, color)) and color[3].value and min(c.value for c in color[:3]) < 250:
            return True
    return False


def drawing_weight(obj, depth=0):
    kind = raw.FPDFPageObj_GetType(obj)
    if kind in (raw.FPDF_PAGEOBJ_IMAGE, raw.FPDF_PAGEOBJ_SHADING):
        return 100
    if kind == raw.FPDF_PAGEOBJ_PATH:
        return int(drawn_path(obj))
    if kind == raw.FPDF_PAGEOBJ_FORM and depth < 3:
        return sum(drawing_weight(raw.FPDFFormObj_GetObject(obj, i), depth + 1)
                   for i in range(min(2000, max(0, raw.FPDFFormObj_CountObjects(obj)))))
    return 0


def drawn_regions(page):
    """Boxes of figures and ruled tables as (box, is_table)."""
    left, bottom, right, top = page.get_bbox()
    area = (right - left) * (top - bottom)
    regions, paths = [], []
    for i in range(raw.FPDFPage_CountObjects(page)):
        obj = raw.FPDFPage_GetObject(page, i)
        kind = raw.FPDFPageObj_GetType(obj)
        if kind == raw.FPDF_PAGEOBJ_TEXT:
            continue
        box = bounds(obj)
        if not box:
            continue
        box = max(left, box[0]), max(bottom, box[1]), min(right, box[2]), min(top, box[3])
        if box[2] < box[0] or box[3] < box[1]:
            continue
        share = (box[2] - box[0]) * (box[3] - box[1]) / area
        if kind == raw.FPDF_PAGEOBJ_PATH:
            if share < .85 and drawn_path(obj):
                paths.append(box)
        elif .004 < share < .85 and drawing_weight(obj) >= 8:
            regions.append((box, False))
    # Connected drawings on an 8 pt grid; plots can contain thousands of path objects.
    owner = {}
    parent = list(range(len(paths)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i, (l, b, r, t) in enumerate(paths):
        for x in range(int((l - 3) // 8), int((r + 3) // 8) + 1):
            for y in range(int((b - 3) // 8), int((t + 3) // 8) + 1):
                other = owner.setdefault((x, y), i)
                if other != i:
                    parent[find(i)] = find(other)
    groups = defaultdict(list)
    for i, box in enumerate(paths):
        groups[find(i)].append(box)
    for group in groups.values():
        across = sum(b[3] - b[1] < 2 and b[2] - b[0] > 20 for b in group)
        down = sum(b[2] - b[0] < 2 and b[3] - b[1] > 8 for b in group)
        grid = across >= 3 and down >= 2 and across + down >= .8 * len(group)
        if len(group) >= 12 or grid:
            regions.append((join_boxes(group), grid))
    rules = sorted((b for b in paths if b[3] - b[1] < 3 and b[2] - b[0] > 80), key=lambda b: -b[1])
    used = set()
    for i, first in enumerate(rules):
        if i in used:
            continue
        table = [first]
        for j in range(i + 1, len(rules)):
            b = rules[j]
            if abs(b[0] - first[0]) < 4 and abs(b[2] - first[2]) < 4 and table[-1][1] - b[1] < 300:
                table.append(b)
                used.add(j)
        if len({round(b[1]) for b in table}) >= 3:
            regions.append((join_boxes(table), True))
    return [(box, table) for box, table in merge_regions(regions)
            if box[2] - box[0] > 30 and box[3] - box[1] > 15 and (box[2] - box[0]) * (box[3] - box[1]) < .85 * area]


def is_equation(block):
    text = block.text
    return (len(text) <= 400 and not hangul(text) and words(text) <= 2 and len(block.chars) >= 2
            and any(c.math for c in block.chars) and not LIST_START.match(text))


class Item:
    def __init__(self, box, blocks, visual):
        self.box, self.blocks, self.visual = box, blocks, visual


def page_items(page, hidden):
    blocks = text_blocks(text_lines(page_chars(page, hidden)))
    sizes = Counter()
    for block in blocks:
        sizes[round(block.lines[0].size)] += len(block.chars)
    body = sizes.most_common(1)[0][0] if sizes else 10
    items = []

    def take(region, limit=None):
        inside = [b for b in blocks if contains(region, b.box) and (limit is None or limit(b))]
        for block in inside:
            blocks.remove(block)
        return inside

    for region, table in drawn_regions(page):
        inside = [b for b in blocks if contains(region, b.box)]
        prose = any(len(b.lines) >= 4 and len(b.chars) >= 220 and b.box[2] - b.box[0] > .55 * (region[2] - region[0])
                    for b in inside)
        if prose and not table:
            continue  # a frame or background around ordinary paragraphs
        inside = take(region, lambda b: not CAPTION.match(b.text))
        # Axis titles and legends sit just outside the drawing itself.
        padded = region[0] - 14, region[1] - 14, region[2] + 14, region[3] + 14
        near = [] if table else [b for b in blocks if overlaps(padded, b.box) and len(b.chars) < 40
                                 and b.lines[0].size < .97 * body and not CAPTION.match(b.text)]
        for block in near:
            blocks.remove(block)
        inside += near
        items.append(Item(join_boxes([region, *(b.box for b in inside)]), inside, True))

    formulas = [b for b in blocks if is_equation(b)]
    for region, _ in merge_regions([(b.box, False) for b in formulas], 3 * body, .6 * body):
        inside = take(region, lambda b: not hangul(b.text) and words(b.text) <= 2)
        band = [b for b in blocks if len(b.chars) <= 14 and not hangul(b.text) and not words(b.text)
                and region[1] - 2 <= (b.box[1] + b.box[3]) / 2 <= region[3] + 2 and overlaps(region, b.box, 12 * body, 2)]
        for block in band:
            blocks.remove(block)
        inside += band
        if inside:
            items.append(Item(join_boxes([region, *(b.box for b in inside)]), inside, True))
    items += [Item(block.box, [block], False) for block in blocks]
    return items


def row_top(item):
    """Top of an item's first line, taken from the baseline because glyph tops differ along a line."""
    if item.visual:
        return item.box[3]
    line = item.blocks[0].lines[0]
    return line.base + .8 * line.size


def same_row(a, b):
    if min(a.box[2], b.box[2]) - max(a.box[0], b.box[0]) > 1:
        return False
    if a.visual or b.visual:
        return abs(row_top(a) - row_top(b)) < 3
    first, second = a.blocks[0].lines[0], b.blocks[0].lines[0]
    return abs(first.base - second.base) < .4 * min(first.size, second.size)


def top_down(items):
    rows = []
    for item in sorted(items, key=lambda i: (-row_top(i), i.box[0])):
        if rows and all(same_row(item, other) for other in rows[-1]):
            rows[-1].append(item)
        else:
            rows.append([item])
    return [item for row in rows for item in sorted(row, key=lambda i: i.box[0])]


def reading_order(items, middle):
    left = [i for i in items if i.box[2] <= middle + 6]
    right = [i for i in items if i.box[0] >= middle - 6]
    if len(left) < 3 or len(right) < 3:
        return top_down(items)
    result, band = [], []

    def flush():
        result.extend(top_down(i for i in band if i.box[2] <= middle + 6))
        result.extend(top_down(i for i in band if i.box[2] > middle + 6))
        band.clear()

    for item in top_down(items):
        if item in left or item in right:
            band.append(item)
        else:
            flush()
            result.append(item)
    flush()
    return result


def word_wrapped(block):
    """Whether lines end between words (True), inside words (False), or it cannot be told (None)."""
    lines = block.lines
    if len(lines) < 2:
        return None
    right, size = max(line.right for line in lines), lines[0].size
    if any(right - line.right > 1.1 * size for line in lines[:-1]):
        return True
    if len(lines) < 3:
        return None
    blanks = []
    for line in lines[:-1]:
        gaps = [c.box[0] - p.box[2] for p, c in zip(line.chars, line.chars[1:]) if c.space]
        if gaps:
            blanks.append(statistics.mean(gaps))
    return max(blanks) - min(blanks) > .12 * size if len(blanks) > 1 else None


def flow(block, wraps):
    """Characters of a block as [text, space before, script], with line breaks resolved."""
    result = []
    decided = word_wrapped(block)
    wraps = wraps if decided is None else decided
    for line in block.lines:
        for i, c in enumerate(line.chars):
            space = c.space
            if not i and result:
                previous = result[-1][0]
                if previous == '-' and len(result) > 1 and result[-2][0].islower() and result[-2][0].isascii() \
                        and c.text.islower() and c.text.isascii():
                    result.pop()
                    space = False
                elif previous in '-‐/([' or c.text in CLOSING:
                    space = False
                elif hangul(previous) and hangul(c.text):
                    space = c.real or wraps
                else:
                    space = c.real or wraps or not (hangul(previous) or hangul(c.text))
            script = ''
            if c.size < .82 * line.size:
                shift = c.y - line.base
                script = 'sup' if shift > .12 * line.size else 'sub' if shift < -.07 * line.size else ''
            result.append([c.text, bool(space), script])
    return result


class Text:
    """A unit's characters, searchable without spaces so verified sentence pairs can be matched."""
    def __init__(self, chars):
        self.chars = chars
        self.indices, parts = [], []
        for i, (char, _, _) in enumerate(chars):
            part = Passage.normalize(char)
            parts.append(part)
            self.indices.extend([i] * len(part))
        self.compact = ''.join(parts)

    def find(self, quote):
        start = self.compact.find(quote) if quote else -1
        return start if start >= 0 and self.compact.find(quote, start + 1) < 0 else -1

    def spacing(self, start, quote):
        """Take the word spacing from a pair whose letters are exactly these letters."""
        at, pending, previous = start, False, None
        for char in unicodedata.normalize('NFKC', quote).casefold():
            if char.isspace():
                pending = True
                continue
            if not Passage.normalize(char):
                continue
            if at >= len(self.indices):
                return
            index = self.indices[at]
            if index != previous and previous is not None:
                self.chars[index][1] = pending
            pending, previous = False, index
            at += 1

    @property
    def html(self):
        result, script = [], ''
        for i, (char, space, kind) in enumerate(self.chars):
            if kind != script or space:
                if script:
                    result.append(f'</{script}>')
                if i and space:
                    result.append(' ')
                if kind:
                    result.append(f'<{kind}>')
                script = kind
            result.append(escape(char, quote=False))
        if script:
            result.append(f'</{script}>')
        return ''.join(result)

    @property
    def text(self):
        return ''.join((' ' if i and space else '') + char for i, (char, space, _) in enumerate(self.chars))


def flat(item, wraps):
    chars = []
    for block in item.blocks:
        part = flow(block, wraps)
        if part:
            part[0][1] = True
        chars += part
    return Text(chars)


def furniture(pages):
    """Running heads and page numbers: short margin text that repeats from page to page."""
    counts, edges = Counter(), []
    for bottom, height, items in pages:
        for item in items:
            if item.visual or len(item.blocks[0].chars) > 160 or len(item.blocks[0].lines) > 2:
                continue
            if item.box[1] - bottom > .92 * height or item.box[3] - bottom < .08 * height:
                key = re.sub(r'\d+', '#', Passage.normalize(item.blocks[0].text))
                edges.append((item, key))
                counts[key] += 1
    needed = max(3, .3 * len(pages))
    return {id(item) for item, key in edges if key == '#' or counts[key] >= needed}


def read_pairs(path):
    if not path:
        return []
    rows = json.loads(Path(path).read_text())
    return [row for row in rows if isinstance(row, dict)
            and all(isinstance(row.get(k), str) and 0 < len(row[k]) <= 12000 for k in ('source', 'translation'))
            and all(type(row.get(k)) is int for k in ('sourcePage', 'translationPage'))]


def extract(source, translation, pairs):
    pages, originals = [], {}
    with pdfium.PdfDocument(source) as src, pdfium.PdfDocument(translation) as dst:
        for n in range(1, len(dst) + 1):
            with closing(dst[n - 1]) as page:
                left, bottom, right, top = page.get_bbox()
                original = set()
                if n <= len(src):
                    with closing(src[n - 1]) as before:
                        original = {signature(g) for g in glyphs(before)}
                        originals[n] = text_blocks(text_lines(page_chars(before)))
                rotated = page.get_rotation()
                items = [] if rotated else page_items(page, covered_text(page, original))
                if not items and (rotated or raw.FPDFPage_CountObjects(page)):
                    # A rotated or scanned page has no usable text geometry; keep the page itself.
                    items = [Item((left, bottom, right, top), [], True)]
                pages.append((bottom, top - bottom, reading_order(items, (left + right) / 2)))
    skipped = furniture(pages)
    votes = [w for _, _, items in pages for i in items if not i.visual for w in [word_wrapped(i.blocks[0])] if w is not None]
    wraps = sum(votes) * 2 >= len(votes)
    units, dropped, texts, used = [], [], defaultdict(list), Counter()
    for n, (_, _, items) in enumerate(pages, 1):
        for item in items:
            text = flat(item, wraps)
            if id(item) in skipped:
                dropped.append({'page': n, 'text': text.text})
                continue
            mark = text.compact or ','.join(str(round(v)) for v in item.box)
            identifier = f'p{n:02d}-{hashlib.sha256(mark.encode()).hexdigest()[:8]}'
            used[identifier] += 1
            if used[identifier] > 1:
                identifier += f'-{used[identifier]}'
            unit = {'id': identifier, 'page': n, 'kind': 'visual' if item.visual else 'text',
                    'rect': [round(v, 2) for v in item.box], 'source': None}
            units.append(unit)
            texts[n].append((unit, text, item))

    owners = defaultdict(list)
    sources = {n: [(block, Text(flow(block, True))) for block in blocks] for n, blocks in originals.items()}
    ballots = defaultdict(Counter)
    for pair in pairs:
        quote = Passage.normalize(pair['translation'])
        hits = [(unit, text, start) for unit, text, _ in texts.get(pair['translationPage'], ())
                for start in [text.find(quote)] if start >= 0]
        if len(hits) != 1:
            continue
        unit, text, start = hits[0]
        text.spacing(start, pair['translation'])
        wanted = Passage.normalize(pair['source'])
        found = [i for i, (_, original) in enumerate(sources.get(pair['sourcePage'], ())) if original.find(wanted) >= 0]
        if len(found) == 1:
            ballots[pair['sourcePage'], found[0]][unit['id']] += len(wanted)
    for n, blocks in sources.items():
        here = texts.get(n, ())
        for index, (block, original) in enumerate(blocks):
            if ballots[n, index]:
                owners[ballots[n, index].most_common(1)[0][0]].append((n, original))
                continue
            if not here:
                continue
            l, b, r, t = block.box

            def distance(row):
                box = row[2].box
                shared = max(0, min(r, box[2]) - max(l, box[0])) * max(0, min(t, box[3]) - max(b, box[1]))
                dx = max(0, box[0] - r, l - box[2])
                dy = max(0, box[1] - t, b - box[3])
                return -shared, dy + 3 * dx
            nearest = min(here, key=distance)
            if -distance(nearest)[0] > 0 or distance(nearest)[1] < 60:
                owners[nearest[0]['id']].append((n, original))
    for rows in texts.values():
        for unit, text, _ in rows:
            unit['html'], unit['text'] = text.html, text.text
            found = owners.get(unit['id'])
            if found:
                unit['source'] = {'page': found[0][0], 'html': ' '.join(t.html for _, t in found),
                                  'text': ' '.join(t.text for _, t in found)}
    return {'version': VERSION, 'pages': len(pages), 'units': units, 'omitted': dropped}


def png(path, bitmap):
    width, height, stride, channels = bitmap.width, bitmap.height, bitmap.stride, bitmap.n_channels
    data = bytes(bitmap.buffer)
    rows = b''.join(b'\0' + data[y * stride:y * stride + width * channels] for y in range(height))

    def chunk(name, body):
        return struct.pack('>I', len(body)) + name + body + struct.pack('>I', zlib.crc32(name + body))
    color = {1: 0, 3: 2, 4: 6}[channels]
    path.write_bytes(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, color, 0, 0, 0))
                     + chunk(b'IDAT', zlib.compress(rows, 6)) + chunk(b'IEND', b''))


def render(translation, requests, output):
    with pdfium.PdfDocument(translation) as document:
        for request in requests:
            if not re.fullmatch(r'[A-Za-z0-9-]+\.png', request['name']):
                raise ValueError('Invalid image name')
            with closing(document[request['page'] - 1]) as page:
                crop = (0, 0, 0, 0)
                if not page.get_rotation():
                    l, b, r, t = request['rect']
                    left, bottom, right, top = page.get_bbox()
                    crop = tuple(max(0, v - 4) for v in (l - left, b - bottom, right - r, top - t))
                visible = max(1, page.get_size()[0] - crop[0] - crop[2])
                with closing(page.render(scale=min(3, 2400 / visible), crop=crop, rev_byteorder=True)) as bitmap:
                    png(output / request['name'], bitmap)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['extract', 'render'])
    parser.add_argument('paths', nargs=3)
    parser.add_argument('--pairs')
    args = parser.parse_args()
    if args.command == 'extract':
        result = extract(args.paths[0], args.paths[1], read_pairs(args.pairs))
        Path(args.paths[2]).write_text(json.dumps(result, ensure_ascii=False), encoding='utf-8')
        print(json.dumps({'units': len(result['units'])}))
    else:
        requests = json.loads(Path(args.paths[1]).read_text(encoding='utf-8'))
        render(args.paths[0], requests, Path(args.paths[2]))
        print(json.dumps({'images': len(requests)}))
