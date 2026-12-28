"""One translated page with a covered source paragraph and a visible copied label."""

from pathlib import Path
import sys

from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject


def font(name):
    return DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/" + name),
        }
    )


def draw(face, y, text):
    return f"BT /{face} 13 Tf 1 0 0 1 28 {y} Tm ({text}) Tj ET\n"


def make(file, translated):
    writer = PdfWriter()
    page = writer.add_blank_page(width=320, height=420)

    def stream(text):
        data = DecodedStreamObject()
        data.set_data(text.encode("ascii"))
        return writer._add_object(data)

    korean = font("Helvetica")
    korean[NameObject("/ToUnicode")] = stream(
        "/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n"
        "1 begincodespacerange\n<00> <FF>\nendcodespacerange\n4 beginbfchar\n"
        "<43> <D55C>\n<44> <AE00>\n<45> <C120>\n<46> <D0DD>\n"
        "endbfchar\nendcmap end end"
    )
    page[NameObject("/Resources")] = DictionaryObject(
        {
            NameObject("/Font"): DictionaryObject(
                {
                    NameObject("/O"): writer._add_object(font("Helvetica")),
                    NameObject("/K"): writer._add_object(korean),
                }
            ),
        }
    )
    shadow = "".join(draw("O", 362 - i * 14, f"Underlying English line {i + 1}") for i in range(6))
    content = shadow
    if translated:
        content += shadow + "q 1 g 20 271 280 110 re f Q\n"
        content += "".join(draw("K", 362 - i * 16, "CD CD EF EF") for i in range(6))
    content += draw("O", 238, "Visible English label")
    page[NameObject("/Contents")] = stream(content)
    writer.write(file)


directory = Path(sys.argv[1])
make(directory / "layered.pdf", False)
make(directory / "layered.ko.pdf", True)
