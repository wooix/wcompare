"""Publish the manuscript view from paper-helper's verified chapter fragments."""
import argparse
import json
import shutil
import sys
from pathlib import Path

ASSETS = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
sys.path.insert(0, str(ASSETS.parent / "paper-helper/scripts"))
from build_site import Fragment, SITE, make_offline, verify_lock


def complete(output, css, scripts, katex, equations):
    if katex:
        shutil.copyfile(katex, output / "katex.min.js")
        for name in ("reader-math.js", "reader-math.css"):
            shutil.copyfile(SITE / name, output / name)
        if equations:
            shutil.copyfile(equations, output / "reader-equations.json")
        else:
            (output / "reader-equations.json").write_text("{}")
        index = output / "index.html"
        first_script = '  <script src="reading-core.js" defer></script>'
        dependencies = (
            '  <link rel="stylesheet" href="reader-math.css">\n'
            '  <script src="katex.min.js" defer></script>\n'
            '  <script src="reader-math.js" defer></script>\n'
        )
        html = index.read_text().replace(first_script, dependencies + first_script, 1)
        index.write_text(html)
        css = [*css, "reader-math.css"]
        scripts = ["katex.min.js", "reader-math.js", *scripts]
    make_offline(output, css, scripts)


def build(source, output, kind="interpretation", katex=None, equations=None, supplement=None):
    version = verify_lock()
    # The source is a verified site, including already published pre-manuscript readers.
    for name in ("book.json", "originals.json", "references.json", "terminology.json",
                 "reading-index.json", "build-report.json"):
        shutil.copyfile(source / name, output / name)
    for name in ("chapters", "media"):
        shutil.copytree(source / name, output / name)
    book_file = output / "book.json"
    book = json.loads(book_file.read_text())
    if supplement:
        extra = json.loads(supplement.read_text())
        book["supplement"] = {"title": str(extra["title"]), "html": Fragment(extra["html"], remove_ids=True).html}
        book_file.write_text(json.dumps(book, ensure_ascii=False))
    elif "supplement" in book:
        del book["supplement"]
        book_file.write_text(json.dumps(book, ensure_ascii=False))
    report = json.loads((output / "build-report.json").read_text())
    report["templateVersion"] = version
    (output / "build-report.json").write_text(json.dumps(report, ensure_ascii=False))
    if kind == "web":
        shutil.copytree(SITE, output, dirs_exist_ok=True)
        shutil.copyfile(source / "search.json", output / "search.json")
        (output / ".paper-reader-build.json").write_text(json.dumps({"paperId": report["paperId"], "templateVersion": version}))
        complete(output, ["fonts.css", "design-tokens.css", "styles.css", "reading-tools.css"],
                 ["reading-core.js", "reading-tools.js", "reading-position.js", "app.js"], katex, equations)
        return
    shutil.copytree(SITE / "fonts", output / "fonts")
    for name in ("fonts.css", "reading-core.js", "reading-tools.js"):
        shutil.copyfile(SITE / name, output / name)
    for name in ("index.html", "manuscript.css", "manuscript.js"):
        shutil.copyfile(ASSETS / name, output / name)
    book = json.loads((output / "book.json").read_text())
    for chapter in book["chapters"]:
        if not (output / "chapters" / (chapter["id"] + ".html")).is_file():
            raise ValueError("Missing chapter: " + chapter["id"])
    complete(output, ["fonts.css", "manuscript.css"],
             ["reading-core.js", "reading-tools.js", "manuscript.js"], katex, equations)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--kind", choices=["web","interpretation"], default="interpretation")
    parser.add_argument("--katex", type=Path)
    parser.add_argument("--equations", type=Path)
    parser.add_argument("--supplement", type=Path)
    args = parser.parse_args()
    build(args.source, args.output, args.kind, args.katex, args.equations, args.supplement)
