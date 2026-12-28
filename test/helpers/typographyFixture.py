"""Tiny synthetic PDF pair with a Korean ToUnicode map and a repeated body keyword."""

from pathlib import Path
import sys

from pypdf import PdfWriter
from pypdf.annotations import Link
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject


def make(path, translated):
    writer = PdfWriter()
    page = writer.add_blank_page(width=320, height=420)

    def stream(data):
        entry = DecodedStreamObject()
        entry.set_data(data.encode("ascii"))
        return writer._add_object(entry)

    fonts = DictionaryObject()
    for tag, name in [("Regular", "Helvetica"), ("Bold", "Helvetica-Bold"), ("Korean", "Helvetica")]:
        f = DictionaryObject(
            {
                NameObject("/Type"): NameObject("/Font"),
                NameObject("/Subtype"): NameObject("/Type1"),
                NameObject("/BaseFont"): NameObject("/" + name),
            }
        )
        if tag == "Korean":
            f[NameObject("/ToUnicode")] = stream(
                "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n"
                "1 begincodespacerange\n<00> <FF>\nendcodespacerange\n4 beginbfchar\n"
                "<43> <BC30>\n<44> <ACBD>\n<45> <AD6C>\n<46> <C870>\nendbfchar\nendcmap end end"
            )
        fonts[NameObject("/" + tag)] = writer._add_object(f)
    page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): fonts})

    def draw(font, size, y, text, x=24):
        return f"BT /{font} {size} Tf 1 0 0 1 {x} {y} Tm ({text}) Tj ET\n"

    text = (
        draw("Korean", 10, 360, "2 CD") + draw("Korean", 10, 315, "EF")
        if translated
        else draw("Bold", 14, 360, "2 Background") + draw("Bold", 10, 315, "Architecture")
    )
    text += draw("Regular", 10, 315, "We use a decoder and the same method.", 43 if translated else 100)
    if translated:
        writer.add_annotation(0, Link(rect=(43, 313, 76, 323), url="https://example.com/"))
    text += draw("Regular" if translated else "Bold", 10, 270, "ALiBi")
    text += draw("Regular", 10, 190, "ALiBi occurs here in ordinary text.")
    page[NameObject("/Contents")] = stream(text)
    writer.write(path)


folder = Path(sys.argv[1])
make(folder / "source.pdf", False)
make(folder / "translation.pdf", True)
