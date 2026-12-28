"""Restore heading hierarchy and source emphasis in editable horizontal PDF text."""

import argparse
from collections import Counter, defaultdict
from contextlib import closing
import ctypes
from dataclasses import dataclass
import json
import logging
from pathlib import Path
import re
import sys
import unicodedata

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "dist/pdf-links"))
import pypdfium2 as pdfium
import pypdfium2.raw as raw
from pypdf import PdfReader, PdfWriter
from pypdf.errors import PdfReadError
from pypdf._cmap import get_encoding
from pypdf.generic import (
    ArrayObject,
    ByteStringObject,
    DecodedStreamObject,
    FloatObject,
    NameObject,
    NumberObject,
    RectangleObject,
)
from anchors import VisibleInk, glyphs, union


def key(text):
    return "".join(c for c in unicodedata.normalize("NFKC", text).casefold() if not c.isspace())


def pointer(obj):
    return ctypes.cast(obj, ctypes.c_void_p).value


@dataclass
class Run:
    text: str
    chars: list
    x: float
    y: float
    size: float
    bold: bool
    obj: int


class Page:
    def __init__(self, page):
        self.page = page
        self.ink = VisibleInk(page)
        self.chars = glyphs(page)
        grouped = defaultdict(list)
        self.positions = {}
        for g in self.chars:
            obj = pointer(g.obj)
            self.positions[id(g)] = len(grouped[obj])
            grouped[obj].append(g)
        self.runs = {}
        for obj, chars in grouped.items():
            handle = chars[0].obj
            font = raw.FPDFTextObj_GetFont(handle)
            name = ctypes.create_string_buffer(256)
            raw.FPDFFont_GetBaseFontName(font, name, len(name))
            sz, mat = ctypes.c_float(), raw.FS_MATRIX()
            raw.FPDFTextObj_GetFontSize(handle, ctypes.byref(sz))
            raw.FPDFPageObj_GetMatrix(handle, ctypes.byref(mat))
            bold = (
                raw.FPDFFont_GetWeight(font) >= 600
                or re.search(rb"bold|demi|semibold|black|-medi(?:um)?$", name.value, re.I)
                or raw.FPDFTextObj_GetTextRenderMode(handle) == 2
            )
            self.runs[obj] = Run(
                "".join(g.text for g in chars), chars, mat.e, mat.f, sz.value, bool(bold), obj
            )
        sizes = Counter()
        for run in self.runs.values():
            if 6 <= run.size <= 18 and not run.bold:
                sizes[round(run.size, 2)] += len(run.chars)
        self.body = sizes.most_common(1)[0][0] if sizes else 10
        self.indices = []
        parts = []
        for i, g in enumerate(self.chars):
            part = key(g.text)
            self.indices.extend([i] * len(part))
            parts.append(part)
        self.stream = "".join(parts)

    def run(self, g):
        return self.runs[pointer(g.obj)]

    def spans(self, label):
        needle = key(label)
        if not needle:
            return []
        matches = []
        start = self.stream.find(needle)
        while start >= 0:
            a, b = self.indices[start], self.indices[start + len(needle) - 1] + 1
            chars = self.chars[a:b]
            if self.ink.check(chars[0]) and self.ink.check(chars[-1]):
                matches.append(chars)
            start = self.stream.find(needle, start + 1)
        return matches

    def emphasized(self):
        """Return consecutive bold runs without merging neighboring columns or rows."""
        groups = []
        active = []
        for g in self.chars:
            r = self.run(g)
            eligible = r.bold or r.size > self.body * 1.09
            if active:
                prev = active[-1]
                if (
                    not eligible
                    or self.run(prev).bold != r.bold
                    or abs(self.run(prev).y - r.y) > 1.3
                    or abs(self.run(prev).size - r.size) > 0.3
                    or g.rect[0] < prev.rect[0] - 0.5
                    or g.rect[0] - prev.rect[2] > r.size * 1.35
                ):
                    groups.append(active)
                    active = []
            if eligible:
                active.append(g)
        if active:
            groups.append(active)
        return groups


def string(chars):
    return "".join((" " if g.space else "") + g.text for g in chars).strip()


def nearby(source, matches, radius=64):
    x, y = source[0].rect[:2]
    ranked = sorted(
        ((abs(c[0].rect[1] - y) + abs(c[0].rect[0] - x) * 0.2, i, c) for i, c in enumerate(matches)),
        key=lambda row: (row[0], row[1]),
    )
    if not ranked or ranked[0][0] > radius or (len(ranked) > 1 and ranked[1][0] - ranked[0][0] < 5):
        return None
    return ranked[0][2]


def numbered(row):
    return re.match(r"^((?:[0-9]+|[A-Z])(?:\.[0-9]+)*)(?:\.?\s+|(?=[가-힣]))", string(row))


def heading_candidates(source, target, chars):
    number = numbered(chars)
    if not number:
        return []
    y = source.run(chars[0]).y
    rows = defaultdict(list)
    for run in target.runs.values():
        if abs(run.y - y) < 23 and run.size >= target.body * 0.75:
            rows[round(run.y, 1)].extend(run.chars)
    matches = []
    for row in rows.values():
        row.sort(key=lambda g: g.rect[0])
        # A changed single column is only eligible if the heading begins at the source margin.
        if abs(row[0].rect[0] - chars[0].rect[0]) > 14:
            continue
        if not any("가" <= g.text <= "힣" for g in row):
            continue
        if any(b.rect[0] - a.rect[2] > target.body * 2.5 for a, b in zip(row, row[1:])):
            continue
        other = numbered(row)
        if other and other[1] == number[1] and target.ink.check(row[0]) and target.ink.check(row[-1]):
            matches.append(row)
    return matches


# The stroke adds weight without changing glyph advance or line breaks.
EMPHASIS_STROKE = 0.069
LEGACY_STROKE = 0.038


@dataclass
class LabelGap:
    objects: set
    start: float
    end: float
    bottom: float
    top: float
    shift: float

    @property
    def scale(self):
        return 1 - self.shift / (self.end - self.start)

    def x(self, x):
        return x + self.shift * max(0, min(1, (self.end - x) / (self.end - self.start)))

    def intersects(self, rect):
        l, b, r, t = rect
        return l < self.end and r > self.start and b < self.top and t > self.bottom


def following_line(page, label):
    first = page.run(label[0])
    if (
        abs(page.run(label[-1]).y - first.y) > 0.65
        or page.positions[id(label[-1])] != len(page.run(label[-1]).chars) - 1
    ):
        return []
    label_end = label[-1].rect[2]
    last_x = label_end
    row = sorted(
        (
            run
            for run in page.runs.values()
            if abs(run.y - first.y) < 0.65 and page.ink.check(run.chars[0])
        ),
        key=lambda run: run.chars[0].rect[0],
    )
    # Require a leading label. A large space before it can mark a separate column.
    if any(
        run.obj != first.obj
        and run.chars[-1].rect[2] < label[0].rect[0]
        and run.chars[-1].rect[2] > label[0].rect[0] - page.body * 2.5
        for run in row
    ):
        return []
    body = []
    for run in row:
        x = run.chars[0].rect[0]
        if x < label_end:
            continue
        if x < last_x - 1:
            return []
        if x - last_x > page.body * 2.5:
            break
        body.append(run)
        last_x = run.chars[-1].rect[2]
    return body


def label_spacing(source, target, source_label, target_label):
    # A run-in label has a deliberate source gap, unlike bold inside a sentence.
    if not any("가" <= g.text <= "힣" for g in target_label):
        return None
    after_source = following_line(source, source_label)
    if not after_source or after_source[0].bold:
        return None
    gap_em = (after_source[0].chars[0].rect[0] - source_label[-1].rect[2]) / source.body
    if gap_em < 0.56:
        return None
    after_target = following_line(target, target_label)
    if not after_target or not after_target[0].chars[0].space:
        return None
    bounds = union([g.rect for run in after_target for g in run.chars])
    start = after_target[0].x
    end = bounds[2]
    desired = target.body * (min(gap_em, 1.05) + EMPHASIS_STROKE / 2)
    existing = bounds[0] - target_label[-1].rect[2]
    shift = min(desired - existing, (end - start) * 0.045)
    if shift < 0.8:
        return None
    return LabelGap({run.obj for run in after_target}, start, end, bounds[1] - 1, bounds[3] + 1, shift)


def plan(source, target, hints):
    emphasis = defaultdict(set)
    headings = []
    gaps = []

    def add(chars, original=None):
        for g in chars:
            if not target.run(g).bold:
                emphasis[pointer(g.obj)].add(target.positions[id(g)])
        if original is not None:
            gap = label_spacing(source, target, original, chars)
            if gap:
                gaps.append(gap)

    def add_heading(src, dst):
        first = target.run(dst[0])
        desired = round(source.run(src[0]).size / source.body * target.body, 2)
        if abs(desired - first.size) < 0.2 or desired < first.size or desired > first.size * 1.8:
            return
        # Resize only complete, single-line runs. Bound expansion by the printable
        # line width and by the next text on that baseline (including a second column).
        objects = {pointer(g.obj) for g in dst}
        if any(len(target.runs[o].chars) != sum(pointer(g.obj) == o for g in dst) for o in objects):
            return
        if any(
            abs(target.runs[o].y - first.y) > 1 or abs(target.runs[o].size - first.size) > 0.25
            for o in objects
        ):
            return
        l, b, r, t = union([g.rect for g in dst])
        right = target.page.get_bbox()[2] - 12
        above = target.page.get_bbox()[3]
        for run in target.runs.values():
            if run.obj in objects:
                continue
            rl, rb, rr, rt = union([g.rect for g in run.chars])
            if abs(run.y - first.y) < 2 and rl > r:
                right = min(right, rl - 2)
            if rl < l + (r - l) * desired / first.size and rr > l and rb > t:
                above = min(above, rb - 1)
        scale = min(
            desired / first.size,
            (right - first.x) / max(1, r - first.x),
            (above - first.y) / max(1, t - first.y),
        )
        if scale > 1.018:
            headings.append((objects, first.x, first.y, scale))

    for group in source.emphasized():
        if len(group) < 2:
            continue
        if numbered(group) or source.run(group[0]).size > source.body * 1.09:
            row = nearby(group, heading_candidates(source, target, group), 24)
            if row:
                if source.run(group[0]).bold:
                    add(row)
                add_heading(group, row)
            continue
        text = string(group)
        # Repeated terms must be tied to the particular source occurrence.
        match = nearby(group, target.spans(text), 35)
        if match and len(key(text)) >= 3:
            add(match, group)
    for h in hints:
        if not isinstance(h, dict) or not all(
            isinstance(h.get(k), str) and 0 < len(h[k]) <= 600 for k in ("source", "translation")
        ):
            continue
        sources = [m for m in source.spans(h["source"]) if all(source.run(g).bold for g in m)]
        targets = target.spans(h["translation"])
        if type(h.get("sourceOccurrence")) is int:
            all_sources = source.spans(h["source"])
            n = h["sourceOccurrence"]
            sources = (
                [all_sources[n - 1]]
                if 1 <= n <= len(all_sources) and all(source.run(g).bold for g in all_sources[n - 1])
                else []
            )
        if len(sources) != 1:
            continue
        n = h.get("translationOccurrence")
        if type(n) is int:
            chosen = targets[n - 1] if 1 <= n <= len(targets) else None
        else:
            chosen = nearby(sources[0], targets)
        if chosen:
            add(chosen, sources[0])
            if h.get("role") == "heading":
                add_heading(sources[0], chosen)
    return emphasis, headings, gaps


def chunks(args, op, font, encoding):
    parts = args[0] if op == b"TJ" else args[:1]
    identity = font.get("/Encoding") == "/Identity-H"
    if font.get("/Subtype") == "/Type0" and not identity:
        return None
    step = 2 if identity else 1
    enc, cmap = encoding
    output = []
    for part in parts:
        if isinstance(part, (int, float)):
            output.append((part, None))
            continue
        data = part if isinstance(part, bytes) else part.original_bytes
        if len(data) % step:
            return None
        for i in range(0, len(data), step):
            rawbytes = data[i : i + step]
            code = chr(int.from_bytes(rawbytes, "big"))
            if identity:
                char = cmap.get(code, code)
            elif isinstance(enc, dict):
                mapped = enc.get(rawbytes[0], code)
                char = cmap.get(mapped, mapped)
            else:
                char = cmap.get(code, rawbytes.decode(enc, errors="replace"))
            output.append((rawbytes, char))
    return output


def stroked(units, indices, size, old_width):
    # Preserve every character advance and TJ kerning value. Use the existing
    # embedded glyph outlines in fill-and-stroke mode, including subset CJK fonts.
    output = []
    batch = ArrayObject()
    bold = False
    index = 0
    for data, char in units:
        if char is None:
            batch.append(data)
            continue
        active = index in indices if not char.isspace() else bold
        if not char.isspace():
            index += 1
        if active != bold:
            if batch:
                output.append(([batch], b"TJ"))
                batch = ArrayObject()
            output.extend(
                [
                    ([FloatObject(size * EMPHASIS_STROKE if active else old_width)], b"w"),
                    ([NumberObject(2 if active else 0)], b"Tr"),
                ]
            )
            bold = active
        if batch and isinstance(batch[-1], ByteStringObject):
            batch[-1] = ByteStringObject(bytes(batch[-1]) + data)
        else:
            batch.append(ByteStringObject(data))
    if batch:
        output.append(([batch], b"TJ"))
    if bold:
        output.extend([([FloatObject(old_width)], b"w"), ([NumberObject(0)], b"Tr")])
    return output


def edit(page, target, emphasis, headings, gaps, encodings, legacy_stroke):
    if not emphasis and not headings and not gaps:
        # Previously applied synthetic bold can still need upgrading.
        if not legacy_stroke or not any(
            raw.FPDFTextObj_GetTextRenderMode(g.obj) == 2 for g in target.chars
        ):
            return None, 0, 0, []
    stream = page.get_contents()
    if stream is None:
        return None, 0, 0, []
    ops = stream.operations
    required = set(emphasis)
    for objects, *_ in headings:
        required.update(objects)
    for gap in gaps:
        required.update(gap.objects)
    by_origin = defaultdict(list)
    for obj in required:
        run = target.runs[obj]
        by_origin[round(run.y)].append(run)
    fonts = page["/Resources"].get("/Font")
    if not fonts:
        return None, 0, 0, []
    state = dict(font=None, size=0, mode=0, width=1, fill=True, stroke=True, identity=True)
    stack = []
    tm = None
    located = {}
    replacements = {}
    for i, (args, op) in enumerate(ops):
        if op == b"q":
            stack.append(state.copy())
        elif op == b"Q" and stack:
            state = stack.pop()
            tm = None
        elif op == b"cm":
            state["identity"] &= tuple(map(float, args)) == (1, 0, 0, 1, 0, 0)
        elif op == b"Tf":
            state["font"], state["size"] = args[0], float(args[1])
        elif op == b"Tr":
            state["mode"] = int(args[0])
        elif op == b"w":
            state["width"] = float(args[0])
            if (
                legacy_stroke
                and state["mode"] == 0
                and 6 <= state["size"] <= 22
                and abs(state["width"] - state["size"] * LEGACY_STROKE) < 0.00005
                and i + 1 < len(ops)
                and ops[i + 1] == ([2], b"Tr")
            ):
                replacements[i] = [([FloatObject(state["size"] * EMPHASIS_STROKE)], b"w")]
        elif op in (b"g", b"rg", b"G", b"RG", b"k", b"K", b"sc", b"SC", b"scn", b"SCN", b"cs", b"CS"):
            prop = "stroke" if op.isupper() else "fill"
            state[prop] = op.lower() in (b"g", b"rg") and all(float(v) == 0 for v in args)
        elif op == b"Tm":
            tm = (i, args)
        elif op in (b"BT", b"ET", b"Td", b"TD", b"T*", b"'", b'"'):
            tm = None
        elif op in (b"Tj", b"TJ"):
            if (
                tm is not None
                and state["identity"]
                and state["mode"] == 0
                and state["fill"]
                and state["stroke"]
            ):
                ix, m = tm
                if m[1] or m[2] or m[0] <= 0 or m[3] <= 0:
                    tm = None
                    continue
                x, y = float(m[4]), float(m[5])
                candidates = [
                    r
                    for k in (round(y) - 1, round(y), round(y) + 1)
                    for r in by_origin.get(k, ())
                    if abs(r.x - x) < 0.015 and abs(r.y - y) < 0.015
                ]
                if candidates and state["font"] in fonts.get_object():
                    font = fonts.get_object()[state["font"]]
                    ref = font.indirect_reference
                    cache = (ref.idnum, ref.generation) if ref else id(font)
                    if cache not in encodings:
                        encodings[cache] = get_encoding(font)
                    units = chunks(args, op, font, encodings[cache])
                    if units is not None:
                        decoded = "".join(c for _, c in units if c is not None and not c.isspace())
                        matching = [
                            r
                            for r in candidates
                            if decoded == r.text and abs(state["size"] - r.size) < 0.03
                        ]
                        if len(matching) == 1:
                            obj = matching[0].obj
                            # Indistinguishable overprinted draws are unsafe to edit.
                            located[obj] = (i, ix, state.copy(), units) if obj not in located else None
            tm = None
    scales = {}
    used = set()
    for objs, x, y, scale in headings:
        if objs & used or not all(located.get(obj) for obj in objs):
            continue
        # The next draw must explicitly position its own text, so size changes cannot shift body text.
        if not all(
            next(
                (
                    op
                    for _, op in ops[located[o][0] + 1 :]
                    if op in (b"Tm", b"ET", b"TJ", b"Tj", b"'", b'"')
                ),
                None,
            )
            in (b"Tm", b"ET")
            for o in objs
        ):
            continue
        for o in objs:
            scales[o] = (x, y, scale)
        used.update(objs)
    spaced = []
    moved = set()
    for gap in gaps:
        if gap.objects & (used | moved) or not all(located.get(o) for o in gap.objects):
            continue
        # Preserve text painted relative to the last draw. Only rows with
        # independently positioned draws can have their body uniformly condensed.
        if not all(
            next(
                (
                    op
                    for _, op in ops[located[o][0] + 1 :]
                    if op in (b"Tm", b"ET", b"TJ", b"Tj", b"Td", b"TD", b"T*", b"'", b'"')
                ),
                None,
            )
            in (b"Tm", b"ET")
            for o in gap.objects
        ):
            continue
        spaced.append(gap)
        moved.update(gap.objects)
        for obj in gap.objects:
            _, index, _, _ = located[obj]
            matrix = list(ops[index][0])
            matrix[0] = FloatObject(float(matrix[0]) * gap.scale)
            matrix[4] = FloatObject(gap.x(float(matrix[4])))
            replacements[index] = [(matrix, b"Tm")]
    changed = len(replacements) - len(moved)
    for obj, item in located.items():
        if not item:
            continue
        i, ix, st, units = item
        draw = [ops[i]]
        if emphasis.get(obj):
            draw = stroked(units, emphasis[obj], st["size"], st["width"])
            changed += 1
        if obj in scales:
            x, y, factor = scales[obj]
            m = list(ops[ix][0])
            m[4] = FloatObject(x + (float(m[4]) - x) * factor)
            m[5] = FloatObject(y + (float(m[5]) - y) * factor)
            replacements[ix] = [(m, b"Tm")]
            draw = [
                ([st["font"], FloatObject(st["size"] * factor)], b"Tf"),
                *draw,
                ([st["font"], FloatObject(st["size"])], b"Tf"),
            ]
        replacements[i] = draw
    if not changed and not used:
        return None, 0, 0, []
    stream.operations = [entry for i, entry in enumerate(ops) for entry in replacements.get(i, [entry])]
    return stream, changed, len([1 for objs, *_ in headings if objs <= used]), spaced


def improve(source, translation, output, hints, marks=(), legacy_stroke=False):
    src, dst = PdfReader(source), PdfReader(translation)
    result = dict(headings=0, emphasisRuns=0, spacedLabels=0, pages=[])
    if src.is_encrypted or dst.is_encrypted or len(src.pages) != len(dst.pages):
        return result
    if any(v.get("/FT") == "/Sig" for v in (dst.get_fields() or {}).values()):
        return result
    writer = None
    encodings = {}
    with pdfium.PdfDocument(source) as a, pdfium.PdfDocument(translation) as b:
        for n, (original, translated) in enumerate(zip(src.pages, dst.pages), 1):
            if (
                list(original.mediabox) != list(translated.mediabox)
                or original.rotation
                or translated.rotation
            ):
                continue
            with closing(a[n - 1]) as left, closing(b[n - 1]) as right:
                source_page = Page(left)
                target_page = Page(right)
                if not any("가" <= g.text <= "힣" for g in target_page.chars):
                    continue
                bold, headings, gaps = plan(
                    source_page,
                    target_page,
                    [h for h in hints if isinstance(h, dict) and h.get("page") == n],
                )
                annotations = (
                    [ref.get_object() for ref in translated["/Annots"]]
                    if "/Annots" in translated
                    else []
                )
                blockers = [
                    tuple(map(float, a["/Rect"]))
                    for a in annotations
                    if a.get("/Subtype") != "/Link" and a.get("/Rect")
                ]
                x, y, right_edge, top_edge = right.get_bbox()
                width, height = right_edge - x, top_edge - y
                for mark in marks:
                    if mark.get("page") == n:
                        for r in mark.get("rects", []):
                            blockers.append(
                                (
                                    x + r["x"] * width,
                                    top_edge - (r["y"] + r["h"]) * height,
                                    x + (r["x"] + r["w"]) * width,
                                    top_edge - r["y"] * height,
                                )
                            )
                links = [
                    tuple(map(float, a["/Rect"]))
                    for a in annotations
                    if a.get("/Subtype") == "/Link" and a.get("/Rect")
                ]
                gaps = [
                    g
                    for g in gaps
                    if not any(g.intersects(rect) for rect in blockers)
                    and all(
                        not g.intersects(rect)
                        or (
                            g.bottom <= (rect[1] + rect[3]) / 2 <= g.top
                            and rect[3] - rect[1] <= (g.top - g.bottom) * 1.6
                        )
                        for rect in links
                    )
                ]
                try:
                    stream, count, titles, spaced = edit(
                        translated, target_page, bold, headings, gaps, encodings, legacy_stroke
                    )
                except PdfReadError:
                    continue
                if stream is not None:
                    if writer is None:
                        writer = PdfWriter(dst, incremental=True)
                    encoded = DecodedStreamObject()
                    encoded.set_data(stream.get_data())
                    writer.pages[n - 1][NameObject("/Contents")] = writer._add_object(
                        encoded.flate_encode()
                    )
                    edited = writer.pages[n - 1]
                    for ref in edited["/Annots"] if "/Annots" in edited else ():
                        annotation = ref.get_object()
                        if annotation.get("/Subtype") != "/Link" or not annotation.get("/Rect"):
                            continue
                        l, bottom, r, t = map(float, annotation["/Rect"])
                        gap = next((g for g in spaced if g.intersects((l, bottom, r, t))), None)
                        if gap:
                            annotation[NameObject("/Rect")] = RectangleObject(
                                (gap.x(l), bottom, gap.x(r), t)
                            )
                            if "/QuadPoints" in annotation:
                                annotation[NameObject("/QuadPoints")] = ArrayObject(
                                    [
                                        FloatObject(gap.x(float(v)) if i % 2 == 0 else float(v))
                                        for i, v in enumerate(annotation["/QuadPoints"])
                                    ]
                                )
                    result["spacedLabels"] += len(spaced)
                    result["headings"] += titles
                    result["emphasisRuns"] += count
                    result["pages"].append(n)
    if writer:
        writer.write(output)
        # A content stream may contain a legacy font encoding. Publish the revision
        # only if PDFium still extracts every letter in the same reading order.
        with pdfium.PdfDocument(translation) as old, pdfium.PdfDocument(output) as new:
            for n in result["pages"]:
                with closing(old[n - 1]) as a, closing(new[n - 1]) as b:
                    with closing(a.get_textpage()) as first, closing(b.get_textpage()) as second:
                        if key(first.get_text_bounded()) != key(second.get_text_bounded()):
                            Path(output).unlink()
                            return dict(
                                headings=0, emphasisRuns=0, pages=[], skipped="text verification failed"
                            )
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source")
    parser.add_argument("translation", nargs="?")
    parser.add_argument("output", nargs="?")
    parser.add_argument("--inventory", action="store_true")
    parser.add_argument("--hints")
    parser.add_argument("--marks")
    parser.add_argument("--legacy-stroke", action="store_true")
    args = parser.parse_args()
    logging.getLogger("pypdf").setLevel(logging.ERROR)
    if args.inventory:
        inventory = []
        with pdfium.PdfDocument(args.source) as doc:
            for n in range(len(doc)):
                with closing(doc[n]) as page:
                    spec = Page(page)
                    runs = [
                        dict(
                            source=string(chars),
                            size=round(spec.run(chars[0]).size, 2),
                            bold=spec.run(chars[0]).bold,
                        )
                        for chars in spec.emphasized()
                        if len(chars) >= 2
                    ]
                    if runs:
                        inventory.append(dict(page=n + 1, bodySize=spec.body, runs=runs))
        print(json.dumps(inventory, ensure_ascii=False))
        sys.exit(0)
    if not (args.translation and args.output):
        parser.error("translation and output are required for repair")
    hints = json.loads(Path(args.hints).read_text()) if args.hints else []
    marks = json.loads(Path(args.marks).read_text()) if args.marks else []
    print(
        json.dumps(improve(args.source, args.translation, args.output, hints, marks, args.legacy_stroke))
    )
