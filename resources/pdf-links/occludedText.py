"""Find source text that is still present in a translated PDF but paints no pixels."""

from collections import defaultdict
from contextlib import closing
from ctypes import byref, c_double, cast, c_void_p
import json
from pathlib import Path
import sys
import unicodedata

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "dist/pdf-links"))
import pypdfium2 as pdfium
import pypdfium2.raw as raw
from anchors import glyphs, signature


def copied_objects(page, original):
    chars = defaultdict(list)
    handles = {}
    with closing(page.get_textpage()) as text:
        for i in range(text.count_chars()):
            char = chr(raw.FPDFText_GetUnicode(text, i))
            if char.isspace() or not char.isprintable():
                continue
            handle = raw.FPDFText_GetTextObject(text, i)
            if not handle:
                continue
            address = cast(handle, c_void_p).value
            x, y = c_double(), c_double()
            if not raw.FPDFText_GetCharOrigin(text, i, byref(x), byref(y)):
                continue
            rect = text.get_charbox(i)
            chars[address].append((char, x.value, y.value, rect))
            handles[address] = handle
    if not any("가" <= char <= "힣" for row in chars.values() for char, *_ in row):
        return []
    groups = defaultdict(list)
    for address, row in chars.items():
        signatures = tuple((c, tuple(round(d, 1) for d in r)) for c, _, _, r in row)
        groups[signatures].append(address)
    # Confirm pixels for copied objects and hide all equivalent overprinted copies
    # in one comparison. Disabling one would leave the other copy painting ink.
    return [
        (chars[addresses[0]], [handles[a] for a in addresses])
        for signs, addresses in groups.items()
        if len(signs) >= 2 and sum(s in original for s in signs) >= len(signs) * 0.9
    ]


def unchanged_pixels(page, candidates, budget=80):
    def render():
        with closing(page.render(scale=2)) as bitmap:
            return bytes(bitmap.buffer)

    original = render()
    hidden = []
    remaining = budget

    def compare(batch):
        nonlocal remaining
        if remaining <= 0:
            return
        remaining -= 1
        handles = [obj for _, copies in batch for obj in copies]
        disabled = []
        try:
            for obj in handles:
                if raw.FPDFPageObj_SetIsActive(obj, 0):
                    disabled.append(obj)
            same = len(disabled) == len(handles) and render() == original
        finally:
            for obj in disabled:
                raw.FPDFPageObj_SetIsActive(obj, 1)
        if same:
            hidden.extend(row for row, _ in batch)
        elif len(batch) > 1:
            middle = len(batch) // 2
            compare(batch[:middle])
            compare(batch[middle:])

    compare(candidates)
    return hidden


def hidden_spans(source, translation, n):
    with pdfium.PdfDocument(source) as src, pdfium.PdfDocument(translation) as dst:
        if not 1 <= n <= min(len(src), len(dst)):
            return []
        with closing(src[n - 1]) as a, closing(dst[n - 1]) as b:
            width, height = b.get_size()
            if (
                width * height > 1_000_000
                or a.get_rotation()
                or b.get_rotation()
                or a.get_bbox() != b.get_bbox()
            ):
                return []
            originals = {signature(g) for g in glyphs(a)}
            candidates = copied_objects(b, originals)
            if not candidates:
                return []
            if len(candidates) > 450:
                return []
            rows = defaultdict(list)
            for row in unchanged_pixels(b, candidates):
                for char, x, y, _ in row:
                    rows[round(y, 1)].append([round(x, 2), unicodedata.normalize("NFKC", char)])
            return [[y, sorted(row, key=lambda position: position[0])] for y, row in rows.items()]


if __name__ == "__main__":
    print(json.dumps(hidden_spans(sys.argv[1], sys.argv[2], int(sys.argv[3])), ensure_ascii=False))
