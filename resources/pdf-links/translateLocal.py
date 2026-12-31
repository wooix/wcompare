"""Translate selectable PDF text while keeping the source pages and graphics."""

from dataclasses import dataclass
from functools import lru_cache
from itertools import groupby
import json
import os
import re
import statistics
import sys
import urllib.error
import urllib.request

import pymupdf as pdf


ENGLISH = re.compile(r"[A-Za-z]{2,}")
KOREAN = re.compile(r"[가-힣]")
MATH_FONT = re.compile(r"^(?:CMMI|CMSY|CMEX|MSAM|MSBM|LinLibertineTZ|tx(?:sys|sym|mia|exs)|.*Math)", re.I)
SYSTEM_FONTS = (
    ("wcompareMath", "/System/Library/Fonts/Supplemental/STIXTwoMath.otf"),
    ("wcompareExtra", "/System/Library/Fonts/Apple Symbols.ttf"),
)
LITERAL = re.compile(
    r"https?://[^\s<>()]+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|"
    r"\[\s*\d+(?:\s*[,–-]\s*\d+)*\s*\]|"
    r"\([^()]{0,110}?\b(?:19|20)\d{2}[a-z]?\)|"
    r"[−±×÷≤≥∑∏∫∈∞]+|(?<![\w.])\d+(?:[.,]\d+)*(?:%)?(?![\w.])"
)
PLACEHOLDER = re.compile(r"\{v\d+\}")
ALT_PLACEHOLDER = re.compile(r"\[\[?\s*WCP\s*(\d+)\s*\]?\]", re.I)
GLOSSARY = {
    "length generalization": "길이 일반화",
    "positional encoding": "위치 인코딩",
    "attention score": "어텐션 점수",
    "training context": "학습 문맥",
    "inference": "추론",
}
JOIN_STYLE = re.compile(r"(</?b>)")
LAYOUT_TOKEN = re.compile(r"(</?b>|\{v\d+\})")
BULLET = re.compile(r"^[•●◦▪]")


class InvalidTranslation(Exception):
    pass


@dataclass
class Block:
    spans: list
    box: pdf.Rect
    size: float
    centered: bool


@dataclass
class InlineMath:
    box: pdf.Rect
    baseline: float
    size: float


class Typeface:
    def __init__(self):
        self.faces = {"wcompareKorean": pdf.Font("korea"), "wcompareSymbols": pdf.Font("tiro")}
        for name, file in SYSTEM_FONTS:
            if os.path.isfile(file):
                self.faces[name] = pdf.Font(fontfile=file)
        self.select = lru_cache(maxsize=4096)(self.select)

    def select(self, char):
        for name, font in self.faces.items():
            if font.has_glyph(ord(char)):
                return name
        raise InvalidTranslation("PDF 글꼴에 없는 문자")

    def runs(self, text):
        for name, chars in groupby(text, self.select):
            yield name, "".join(chars)

    def length(self, text, size):
        return sum(self.faces[name].text_length(run, fontsize=size) for name, run in self.runs(text))


def report(**message):
    print(json.dumps(message, ensure_ascii=False), flush=True)


def span_text(span):
    # Expand common font ligatures and drop soft hyphens from line breaks.
    return span["text"].replace("\u00ad", "").translate(
        str.maketrans({"ﬁ": "fi", "ﬂ": "fl", "ﬀ": "ff", "ﬃ": "ffi", "ﬄ": "ffl"})
    )


def is_math(span):
    return bool(MATH_FONT.match(span["font"])
                or any(0x1D400 <= ord(char) <= 0x1D7FF for char in span["text"]))


def make_block(lines, page_width):
    spans = [span for line in lines for span in line["spans"] if span["text"].strip()]
    # A closing delimiter belongs to the native equation preceding this prose.
    if (len(spans) > 1 and is_math(spans[0]) and span_text(spans[0]).strip() in (")", "]", "}", "\x01")
            and spans[0]["bbox"][0] - min(s["bbox"][0] for s in spans) > spans[0]["size"] * 1.5):
        spans = spans[1:]
    box = pdf.Rect()
    for span in spans:
        box |= pdf.Rect(span["bbox"])
    prose_sizes = [span["size"] for span in spans if not is_math(span) and ENGLISH.search(span["text"])]
    if prose_sizes:
        cutoff = max(prose_sizes) * .88
        prose_sizes = [size for size in prose_sizes if size >= cutoff]
    size = statistics.median(prose_sizes or [span["size"] for span in spans])
    centered = size >= 11 and len(lines) == 1 and abs((box.x0 + box.x1) - page_width) < 12
    return Block(spans, box, size, centered)


def prose_baseline(spans):
    # A superscript can precede the first full-size word in extraction order.
    first = spans[0]
    first_line = []
    for span in spans:
        if abs(span["origin"][1] - first["origin"][1]) > .85 * max(span["size"], first["size"]):
            break
        first_line.append(span)
    largest = max(first_line, key=lambda s: s["size"])
    for span in first_line:
        if span["size"] >= largest["size"] * .9 and not is_math(span) and ENGLISH.search(span["text"]):
            return span["origin"][1]
    return largest["origin"][1]


def inline_continuation(left, right):
    if left["dir"][0] < .99 or right["dir"][0] < .99 or left["wmode"] or right["wmode"]:
        return False
    before, after = left["spans"], right["spans"]
    size = max(s["size"] for s in before)
    gap = right["bbox"][0] - left["bbox"][2]
    if gap > .65 * size:
        return False
    if not any(is_math(s) for s in before[-3:] + after[:1]):
        return False
    if not any(not is_math(s) and s["size"] >= size * .9 and ENGLISH.search(s["text"]) for s in before):
        return False
    # A detached lower index may start inside the preceding upper index.
    script = max(s["size"] for s in after) < .9 * size
    if script:
        base = next((s for s in reversed(before) if s["size"] >= .9 * size), None)
        if not base or not is_math(base) or gap > .25 * size or right["bbox"][0] < base["bbox"][0] - 1:
            return False
    elif gap < -2 * size or right["bbox"][2] <= left["bbox"][2]:
        return False
    return abs(prose_baseline(before) - prose_baseline(after)) <= size * (.65 if script else .28)


def paragraph_lines(page):
    # Reassemble a physical line before filtering short math-only fragments.
    # MuPDF can put a subscript and the rest of the sentence in a new block.
    pending = []
    for entry in page.get_text("dict", flags=pdf.TEXTFLAGS_DICT & ~pdf.TEXT_PRESERVE_IMAGES)["blocks"]:
        if entry["type"] != 0:
            continue
        new_paragraph = True
        for line in entry["lines"]:
            line["spans"] = [s for s in line["spans"] if s["text"].strip()]
            if not line["spans"]:
                continue
            if pending and inline_continuation(pending[-1], line):
                last = pending[-1]
                if any(s["size"] >= 7.8 and not is_math(s) and ENGLISH.search(s["text"]) for s in line["spans"]):
                    new_paragraph = False
                last["spans"].extend(line["spans"])
                last["bbox"] = tuple(pdf.Rect(last["bbox"]) | pdf.Rect(line["bbox"]))
                continue
            if new_paragraph and pending:
                yield pending
                pending = []
            pending.append(line)
            new_paragraph = False
    if pending:
        yield pending


def extracted_blocks(page):
    for lines in paragraph_lines(page):
        group = []
        # PDF extractors can put adjacent table cells in the same text block.
        # Keep each cell independent when a row contains distinct columns.
        cell_rows = any(
            abs(a["bbox"][1] - b["bbox"][1]) < 1 and
            b["bbox"][0] - a["bbox"][2] > max(5, (a["bbox"][3] - a["bbox"][1]) * .6)
            for a, b in zip(lines, lines[1:])
        )
        for line in lines:
            spans = line["spans"]
            horizontal = line["wmode"] == 0 and line["dir"][0] > .99
            largest = max(s["size"] for s in spans)
            math = any(is_math(s) for s in spans)
            prose = " ".join(s["text"] for s in spans if not is_math(s) and s["size"] >= .88 * largest)
            # Display equations remain native PDF content. Prose with inline math is eligible.
            if horizontal and largest >= 7.8 and (not math or len(ENGLISH.findall(prose)) >= 2):
                if re.fullmatch(r"\(\d+[a-z]?\)", prose.strip()) and not math:
                    if group:
                        yield make_block(group, page.rect.width)
                        group = []
                    yield make_block([line], page.rect.width)
                    continue
                if group and (cell_rows or BULLET.match(spans[0]["text"].strip())):
                    yield make_block(group, page.rect.width)
                    group = []
                group.append(line)
            else:
                if group:
                    yield make_block(group, page.rect.width)
                    group = []
        if group:
            yield make_block(group, page.rect.width)


def shares_math_line(left, right):
    end, start = left.spans[-1], right.spans[0]
    size = left.size
    return (not left.centered and not right.centered
            and abs(size - right.size) < size * .12
            and abs(end["origin"][1] - start["origin"][1]) <= size * .78
            and -size <= start["origin"][0] - end["bbox"][2] <= size * 1.5
            and start["origin"][0] > left.box.x0 + size * 2
            and (is_math(start) or is_math(end)))


def blocks(page):
    previous = None
    for block in extracted_blocks(page):
        if (block and previous and block.centered and previous.centered
                and block.size >= 15 and abs(block.size - previous.size) < .6
                and -.5 <= block.box.y0 - previous.box.y1 <= block.size * .42):
            previous = Block(previous.spans + block.spans, previous.box | block.box, previous.size, True)
            continue
        if previous and shares_math_line(previous, block):
            previous = Block(previous.spans + block.spans, previous.box | block.box, previous.size, False)
            continue
        if previous:
            yield previous
        previous = block
    if previous:
        yield previous


def source_for(block):
    literals = {}

    def protect(value):
        token = "{v" + str(len(literals)) + "}"
        literals[token] = value
        return token

    parts = []
    previous = None
    math = []
    def flush_math():
        if not math:
            return
        box = pdf.Rect()
        for span in math:
            box |= pdf.Rect(span["bbox"])
        regular = max(math, key=lambda span: span["size"])
        parts.append(protect(InlineMath(box, regular["origin"][1], block.size)))
        math.clear()
    for index, span in enumerate(block.spans):
        value = span_text(span).strip()
        if not value:
            continue
        x, y = span["origin"]
        adjacent = block.spans[index + 1] if index + 1 < len(block.spans) else None
        subscript = span["size"] < block.size * .88 and (
            (math and abs(y - math[-1]["origin"][1]) <= block.size * .6)
            or (adjacent and is_math(adjacent) and abs(y - adjacent["origin"][1]) <= block.size * .6
                and 0 <= adjacent["origin"][0] - span["bbox"][2] <= block.size * .3))
        formula_punctuation = (math and span["font"] == "LinLibertineT"
                               and re.fullmatch(r"[\d.,:+=−-]+", value)
                               and abs(y - math[-1]["origin"][1]) <= block.size * .6)
        accent = value in ("ˆ", "˜") and adjacent and is_math(adjacent)
        math_span = (is_math(span) or subscript or formula_punctuation or accent) and not BULLET.fullmatch(value)
        if previous:
            new_line = abs(y - previous["origin"][1]) > block.size * .4
            stacked = math and math_span and span["size"] < block.size * .9 and any(
                s["bbox"][0] - 1 <= x <= s["bbox"][2] + 1
                and abs(y - s["origin"][1]) < block.size * 1.1 for s in math)
            if math and not stacked and (not math_span or x < previous["origin"][0] - block.size * .25
                         or abs(y - previous["origin"][1]) > block.size * .75):
                flush_math()
            if new_line and previous["text"].rstrip().endswith("-") and re.match(r"[a-z]", value):
                pass
            elif not math and (new_line or x - previous["bbox"][2] > block.size * .12):
                parts.append(" ")
            elif not math and (previous["text"][-1:].isspace() or span["text"][:1].isspace()):
                parts.append(" ")
        if math_span:
            math.append(span)
        else:
            value = LITERAL.sub(lambda match: protect(match[0]), value)
            if span["flags"] & pdf.TEXT_FONT_BOLD or re.search("bold|medi", span["font"], re.I):
                value = f"<b>{value}</b>"
            parts.append(value)
        previous = span
    flush_math()
    text = "".join(parts)
    # A bold run crossing line boundaries should remain one emphasized phrase.
    return re.sub(r"</b>(\s*)<b>", r"\1", text), literals


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def read_completion_stream(response):
    fragments = []
    finish_reason = None
    for line in response:
        if not line.startswith(b"data:"):
            continue
        data = line[5:].strip()
        if data == b"[DONE]":
            break
        event = json.loads(data)
        if event.get("error"):
            raise RuntimeError("PDF 번역 서버에서 생성에 실패했습니다.")
        choices = event.get("choices")
        if not choices:
            continue
        choice = choices[0]
        if choice.get("finish_reason") is not None:
            finish_reason = choice["finish_reason"]
        content = choice.get("delta", {}).get("content")
        if isinstance(content, str):
            fragments.append(content)
    if finish_reason is None:
        raise RuntimeError("PDF 번역 서버의 스트림이 생성 도중 끊겼습니다.")
    return {"finish_reason": finish_reason, "message": {"content": "".join(fragments)}}


class LocalTranslator:
    def __init__(self):
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        self.url = os.environ["WCOMPARE_LLAMA_BASE_URL"] + "/chat/completions"
        self.remote = os.environ.get("WCOMPARE_LLAMA_REMOTE") == "true"
        self.key = os.environ["WCOMPARE_LLAMA_KEY"]
        self.model = os.environ["WCOMPARE_LLAMA_MODEL"]

    def request(self, prompt, limit):
        payload = {
            "model": self.model, "messages": [{"role": "user", "content": prompt}],
            "temperature": 0, "stream": self.remote,
        }
        if self.remote and self.model.lower() in {"inkling-2-mini", "inkling-2-mini-4bit"}:
            payload["reasoning_effort"] = "none"
        elif not self.remote:
            payload["max_tokens"] = limit
            payload["chat_template_kwargs"] = {"enable_thinking": False}
        elif self.model.lower() != "qwen4-35b-a3b":
            payload["max_tokens"] = limit
            payload["reasoning_effort"] = "low"
        data = json.dumps(payload).encode()
        headers = {"Content-Type": "application/json"}
        if self.key:
            headers["Authorization"] = "Bearer " + self.key
        if self.remote:
            headers["User-Agent"] = "wcompare/0.1.0"
        request = urllib.request.Request(self.url, data, headers=headers)
        try:
            with self.opener.open(request, timeout=240) as response:
                answer = (read_completion_stream(response)
                          if response.headers.get_content_type() == "text/event-stream"
                          else json.load(response)["choices"][0])
            if answer.get("finish_reason") == "length":
                raise InvalidTranslation("번역 길이 한도")
            content = answer["message"]["content"]
            if not isinstance(content, str) or not content.strip():
                raise InvalidTranslation("번역 텍스트 누락")
            return content.strip()
        except (OSError, KeyError, ValueError, IndexError, TypeError) as error:
            raise RuntimeError(f"PDF 번역 모델 응답 오류: {error}") from error

    def translate(self, source, literals, *, compact=False):
        bold_count = source.count("<b>")
        constraints = [
            "Translate every clause as clear academic Korean. Preserve claims, negation and conditions.",
        ]
        if literals:
            constraints.append("Copy each protected token exactly once, including its brackets.")
        if bold_count:
            constraints.append("Preserve the <b> and </b> tags around the corresponding translated terms.")
        glossary = [f"{word} -> {target}" for word, target in GLOSSARY.items() if word in source.lower()]
        if glossary:
            constraints.append("Terminology mapping: " + ", ".join(glossary))
        if compact:
            constraints.append("Use short Korean phrasing for a narrow PDF column. Keep all facts, quantities and placeholders.")
        limit = min(3600, max(256, len(source) * 2))
        tokens = {key: f"[[WCP{key[2:-1]}]]" for key in literals}
        for attempt in range(2):
            marked = source if attempt == 0 else PLACEHOLDER.sub(lambda match: tokens.get(match[0], match[0]), source)
            protected = literals.keys() if attempt == 0 else tokens.values()
            rules = list(constraints)
            if protected:
                rules.append("Copy these tokens verbatim: " + ", ".join(protected))
            rules = "\n".join(f"{index}. [Hard Constraint] {rule}" for index, rule in enumerate(rules, 1))
            prompt = f"Please translate the following English academic text into Korean and strictly follow all constraints.\n\n[Source]\n{marked}\n\n[Constraints]\n{rules}\n\nOutput only the translation without any explanation."
            try:
                result = self.request(prompt, limit)
                if attempt:
                    result = ALT_PLACEHOLDER.sub(lambda match: "{v" + match[1] + "}", result)
                if not KOREAN.search(result) or sorted(PLACEHOLDER.findall(result)) != sorted(literals):
                    raise InvalidTranslation("표식 또는 한국어 출력 누락")
                if not bold_count:
                    return JOIN_STYLE.sub("", result)
                bold = 0
                for token in JOIN_STYLE.split(result):
                    if token == "<b>":
                        bold += 1
                    if token == "</b>":
                        bold -= 1
                    if bold not in (0, 1):
                        raise InvalidTranslation("강조 표식 형식 오류")
                if bold or result.count("<b>") != bold_count:
                    raise InvalidTranslation("강조 표식 누락")
                return result
            except InvalidTranslation:
                if attempt == 1:
                    raise


def styled_words(text, literals):
    bold = False
    for token in LAYOUT_TOKEN.split(text):
        if token in ("<b>", "</b>"):
            bold = token == "<b>"
        else:
            value = literals.get(token, token)
            if isinstance(value, InlineMath):
                yield value, bold
            else:
                yield from ((piece, bold) for piece in re.findall(r"\S+|\s+", value))


def wrap(words, width, typeface, size, indent=0):
    lines = [[]]
    used = indent
    for word, bold in words:
        if isinstance(word, InlineMath):
            advance = word.box.width * size / word.size
            if advance > width:
                raise InvalidTranslation("수식이 본문 열의 너비를 초과합니다.")
            if used + advance > width and used:
                lines.append([])
                used = 0
            lines[-1].append((word, bold, advance))
            used += advance
            continue
        advance = typeface.length(word, size)
        # Long Korean words may wrap at a syllable boundary.
        units = [(word, advance)] if advance <= width else [(c, typeface.length(c, size)) for c in word]
        for piece, step in units:
            if used + step > width and used:
                lines.append([])
                used = 0
            if used or not piece.isspace():
                lines[-1].append((piece, bold, step))
                used += step
    return lines


def fit(page, block, text, typeface, literals, width):
    box = block.box
    # Single-line headings that are otherwise isolated get a little horizontal room.
    if block.centered:
        width = min(page.rect.width - 2 * 20, width)
    height = max(box.height, block.size * 1.08)
    words = list(styled_words(text, literals))
    top_baseline = prose_baseline(block.spans)
    # The first line may continue a native formula kept on the left.
    offset = block.spans[0]["bbox"][0] - box.x0
    indent = offset if offset > block.size * 1.5 and not block.centered else 0
    for scale in (1, .96, .92, .88, .84, .80, .76, .72):
        size = block.size * scale
        if any(isinstance(word, InlineMath) and word.box.width * size / word.size > width for word, _ in words):
            continue
        rows = wrap(words, width, typeface, size, indent)
        baselines = []
        bottom = box.y0
        for row in rows:
            ascent, descent = .81 * size, .19 * size
            for token, _, _ in row:
                if isinstance(token, InlineMath):
                    ascent = max(ascent, (token.baseline - token.box.y0) * size / token.size)
                    descent = max(descent, (token.box.y1 - token.baseline) * size / token.size)
            baseline = max(top_baseline, bottom + ascent) if not baselines else bottom + .18 * size + ascent
            baselines.append(baseline)
            bottom = baseline + descent
        if bottom > box.y0 + height + .8:
            continue
        result = []
        for n, (baseline, row) in enumerate(zip(baselines, rows)):
            while row and isinstance(row[-1][0], str) and row[-1][0].isspace():
                row.pop()
            x = (box.x0 + box.x1 - sum(part[2] for part in row)) / 2 if block.centered else box.x0
            if n == 0:
                x += indent
            for token, bold, advance in row:
                if isinstance(token, InlineMath):
                    result.append((x, baseline, False, None, token))
                    x += advance
                    continue
                for name, run in typeface.runs(token):
                    if result and result[-1][1:4] == (baseline, bold, name):
                        result[-1] = (*result[-1][:4], result[-1][-1] + run)
                    else:
                        result.append((x, baseline, bold, name, run))
                    x += typeface.faces[name].text_length(run, fontsize=size)
        return size, result
    raise InvalidTranslation("원래 텍스트 영역에 맞지 않음")


def column_width(block, entries):
    # Text often ends early on a paragraph's last line. Borrow space only from
    # adjacent rows of this column and never from another block on the same rows.
    box, size = block.box, block.size
    if block.centered:
        return box.width
    right = box.x1
    limit = right + size * 28
    for other in entries:
        if other is block:
            continue
        candidate = other.box
        if candidate.y0 < box.y1 - 2 and candidate.y1 > box.y0 + 2:
            if candidate.x0 >= box.x1 - 1:
                limit = min(limit, candidate.x0 - 2)
        elif not other.centered and abs(candidate.x0 - box.x0) <= size * 1.1 and candidate.width >= size * 12:
            right = max(right, candidate.x1)
    return max(box.width, min(right, limit) - box.x0)


def translated_layout(page, block, translator, typeface, width):
    source, literals = source_for(block)
    prose = JOIN_STYLE.sub("", PLACEHOLDER.sub("", source))
    if not ENGLISH.search(prose) or KOREAN.search(prose) and len(ENGLISH.findall(prose)) < 3:
        return None
    if len(source) > 7000:
        raise InvalidTranslation("본문이 번역 문맥 길이를 초과합니다.")
    def renderable_translation(compact=False):
        try:
            return translator.translate(source, literals, compact=compact)
        except InvalidTranslation:
            if "<b>" not in source:
                raise
        plain_source = JOIN_STYLE.sub("", source)
        plain = translator.translate(plain_source, literals, compact=compact)
        return f"<b>{plain}</b>" if re.fullmatch(r"<b>[^<>]*</b>", source) else plain

    def attempt(compact=False):
        text = renderable_translation(compact)
        bullet = BULLET.match(source)
        if bullet and not BULLET.match(text):
            text = bullet[0] + " " + text
        return fit(page, block, text, typeface, literals, width)

    try:
        return attempt()
    except InvalidTranslation:
        return attempt(compact=True)


def translate_page(page, translator, typeface):
    plans = []
    failed = 0
    if page.rotation:
        return 0, int(bool(ENGLISH.search(page.get_text())))
    entries = list(blocks(page))
    for block in entries:
        if ("@" in "".join(span["text"] for span in block.spans)
                and sum(len(ENGLISH.findall(span["text"])) for span in block.spans) < 9):
            continue
        try:
            layout = translated_layout(page, block, translator, typeface, column_width(block, entries))
            if layout is None:
                continue
            plans.append((block, layout))
        except InvalidTranslation as error:
            failed += 1
            if os.environ.get("WCOMPARE_LOCAL_DIAGNOSTICS"):
                print(f"page {page.number+1}, y={block.box.y0:.0f}: {error}", file=sys.stderr)
    if not plans:
        return 0, failed
    formulas = {}
    for _, (_, rows) in plans:
        for _, _, _, name, word in rows:
            if name is None:
                formulas[id(word)] = page.get_pixmap(clip=word.box, matrix=pdf.Matrix(5, 5), alpha=True)
    for block, _ in plans:
        for span in block.spans:
            x0, _, x1, _ = span["bbox"]
            baseline = span["origin"][1]
            # The narrow baseline band intersects these glyphs without catching adjacent lines.
            page.add_redact_annot(pdf.Rect(x0, baseline - span["size"] * .48,
                                          x1, baseline + span["size"] * .035), fill=False, cross_out=False)
    page.apply_redactions(images=0, graphics=0, text=0)
    for name in {row[3] for _, (_, rows) in plans for row in rows if row[3] is not None}:
        page.insert_font(fontname=name, fontbuffer=typeface.faces[name].buffer)
    shape = page.new_shape()
    for _, (size, rows) in plans:
        for x, baseline, bold, name, text in rows:
            if name is None:
                scale = size / text.size
                y0 = baseline + (text.box.y0 - text.baseline) * scale
                rect = pdf.Rect(x, y0, x + text.box.width * scale, y0 + text.box.height * scale)
                page.insert_image(rect, pixmap=formulas[id(text)], keep_proportion=False)
                continue
            shape.insert_text((x, baseline), text, fontname=name, fontsize=size,
                              color=(0, 0, 0), render_mode=2 if bold else 0, border_width=.045)
    shape.commit()
    return len(plans), failed


def translate_pdf(source, output):
    translator = LocalTranslator()
    typeface = Typeface()
    translated = failed = affected_pages = 0
    with pdf.open(source) as document:
        if document.needs_pass:
            raise RuntimeError("암호로 보호된 PDF는 로컬 번역을 할 수 없습니다.")
        for number, page in enumerate(document, 1):
            added, skipped = translate_page(page, translator, typeface)
            translated += added
            failed += skipped
            affected_pages += bool(skipped)
            report(done=number, total=len(document))
        if not translated:
            if failed:
                raise RuntimeError("번역문이나 수식을 원문 페이지에 안전하게 배치할 수 없었습니다.")
            raise RuntimeError("번역할 수 있는 영어 본문 영역을 찾지 못했습니다. 텍스트를 선택할 수 있는 PDF가 필요합니다.")
        document.subset_fonts(fallback=False)
        document.save(output, garbage=3, deflate=True)
        report(result=dict(partial=bool(failed), pages=len(document), translatedBlocks=translated,
                           untranslatedBlocks=failed, affectedPages=affected_pages))


if __name__ == "__main__":
    try:
        translate_pdf(*sys.argv[1:])
    except Exception as error:
        report(error=str(error))
        sys.exit(1)
