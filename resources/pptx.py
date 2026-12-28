#!/usr/bin/env python3
"""Reads and rewrites the text of a .pptx without re-serializing its XML.

    pptx.py inspect <input.pptx>             -> JSON on stdout
    pptx.py rewrite <input.pptx> <out.pptx>  <- JSON {segment id: translated text} on stdin

Every slide and notes part is scanned with expat only to find byte offsets. A rewrite splices new
runs into the original bytes, so namespace declarations, prefixes, paragraph properties, bullets,
images and relationships are untouched. Everything else in the package is copied as it is.

A segment is one paragraph. Its text is plain unless the paragraph mixes formats:
    <rN>...</rN>  text in the N-th other run format (emphasis, a hyperlink, ...); the rest is the
                  paragraph's main format
    <xN/>         an element that is kept as it is (a field, an equation, ...)
    newline       a line break inside the paragraph
Ids are s<page>:<n> for a slide and n<page>:<n> for its speaker notes, pages counted from 1 in the
order of the presentation's slide list, hidden slides included. `inspect` lists the pages of hidden
slides (show="0" on the slide) as `hidden`, when there are any; a rewrite leaves that flag as it is.

Translated notes are put in front of the original notes, which are kept below an empty paragraph.
Python 3.9 standard library only.
"""
import io
import json
import mmap
import os
import posixpath
import re
import sys
import zipfile
import zlib
import xml.etree.ElementTree as ET
from urllib.parse import unquote
from xml.parsers import expat

MAX_INPUT = 1 << 30
MAX_MEMBERS = 20000
MAX_MEMBER = 1 << 30
MAX_TOTAL = 4 << 30
MAX_XML = 64 << 20
MAX_SLIDES = 5000
MAX_TRANSLATIONS = 64 << 20

DRAWING = {
    'http://schemas.openxmlformats.org/drawingml/2006/main',
    'http://purl.oclc.org/ooxml/drawingml/main',
}
PRESENTATION = {
    'http://schemas.openxmlformats.org/presentationml/2006/main',
    'http://purl.oclc.org/ooxml/presentationml/main',
}
OLE = b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1'

NOT_PPTX = 'PPTX 형식의 파일이 아닙니다.'
ENCRYPTED = '암호로 보호된 프레젠테이션은 열 수 없습니다.'
BROKEN = 'PPTX 파일이 손상되었거나 지원하지 않는 구조입니다.'
TOO_LARGE = 'PPTX 파일이 너무 큽니다.'
FAILED = 'PPTX 파일을 처리하지 못했습니다.'

TAG = re.compile(rb'''<(?:[^>"']|"[^"]*"|'[^']*')*>''')
NAME = re.compile(rb'<([^\s/>]+)')
DECLARED = re.compile(rb'''<\?xml[^>]*?encoding\s*=\s*["']([A-Za-z0-9._-]+)["']''')
DECLARATION = re.compile(r'''(<\?xml[^>]*?encoding\s*=\s*["'])[^"']+''')
VOLATILE = re.compile(rb'''\s+(?:lang|altLang|dirty|err|smtClean)\s*=\s*(?:"[^"]*"|'[^']*')''')
EMPTY = re.compile(rb'<[^\s/>]+\s*(?:/>|>\s*</[^>]+>)')
ERR = re.compile(rb'''\s+err\s*=\s*(?:"[^"]*"|'[^']*')''')
MARK = re.compile(r'<(/?)r(\d{1,4})>|<x(\d{1,4})/>')
INVALID = re.compile('[^\t\n\x20-퟿-�\U00010000-\U0010ffff]')


class Failure(Exception):
    pass


# ---------------------------------------------------------------- package

def open_package(path):
    try:
        size = os.path.getsize(path)
        with open(path, 'rb') as file:
            if file.read(8) == OLE:
                with mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as view:
                    locked = view.find('EncryptedPackage'.encode('utf-16-le')) >= 0
                raise Failure(ENCRYPTED if locked else NOT_PPTX)
    except OSError:
        raise Failure('PPTX 파일을 읽을 수 없습니다.')
    if size > MAX_INPUT:
        raise Failure(TOO_LARGE)
    try:
        archive = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError, ValueError):
        raise Failure(NOT_PPTX)
    infos = archive.infolist()
    if len(infos) > MAX_MEMBERS:
        raise Failure(TOO_LARGE)
    members = {}
    total = 0
    for info in infos:
        name = info.filename
        if info.flag_bits & 0x1:
            raise Failure(ENCRYPTED)
        if name.startswith('/') or '..' in name.split('/') or '\x00' in name or name.casefold() in members:
            raise Failure(BROKEN)
        total += info.file_size
        if info.file_size > MAX_MEMBER or total > MAX_TOTAL:
            raise Failure(TOO_LARGE)
        members[name.casefold()] = info
    return archive, members


def utf8(data):
    """The part as UTF-8 bytes without a byte order mark. Parts with a DTD are refused."""
    if data[:3] == b'\xef\xbb\xbf':
        data = data[3:]
    codec = None
    if data[:2] in (b'\xff\xfe', b'\xfe\xff'):
        codec = 'utf-16'
    else:
        declared = DECLARED.match(data)
        if declared and declared.group(1).lower() not in (b'utf-8', b'utf8'):
            codec = declared.group(1).decode('ascii')
    if codec:
        try:
            text = data.decode(codec)
        except (LookupError, UnicodeError):
            raise Failure(BROKEN)
        data = DECLARATION.sub(r'\1UTF-8', text.lstrip('﻿'), count=1).encode('utf-8')
    if b'<!DOCTYPE' in data or b'<!ENTITY' in data:
        raise Failure(BROKEN)
    return data


def read_xml(package, name):
    archive, members = package
    info = members.get(name.casefold())
    if info is None:
        raise Failure(BROKEN)
    if info.file_size > MAX_XML:
        raise Failure(TOO_LARGE)
    try:
        with archive.open(info) as file:
            data = file.read(MAX_XML + 1)
    except (zipfile.BadZipFile, zlib.error, RuntimeError, NotImplementedError, OSError, EOFError):
        raise Failure(BROKEN)
    if len(data) > MAX_XML:
        raise Failure(TOO_LARGE)
    return utf8(data)


def tree(package, name):
    try:
        return ET.fromstring(read_xml(package, name))
    except ET.ParseError:
        raise Failure(BROKEN)


def resolve(part, target):
    target = unquote(target)
    if target.startswith('/'):
        return posixpath.normpath(target[1:])
    return posixpath.normpath(posixpath.join(posixpath.dirname(part), target))


def relationships(package, part):
    """[(id, type, part name)] of the internal relationships of a part ('' is the package)."""
    name = posixpath.join(posixpath.dirname(part), '_rels', posixpath.basename(part) + '.rels')
    if name.casefold() not in package[1]:
        return []
    found = []
    for item in tree(package, name):
        if item.tag.endswith('}Relationship') and item.get('TargetMode') != 'External' and item.get('Target'):
            found.append((item.get('Id'), item.get('Type') or '', resolve(part, item.get('Target'))))
    return found


def stored(package, name):
    info = package[1].get(name.casefold())
    return info.filename if info else None


def slide_parts(package):
    """[(slide part, notes part or None)] in presentation order, hidden slides included."""
    main = next((target for _, kind, target in relationships(package, '') if kind.endswith('/officeDocument')),
                'ppt/presentation.xml')
    if not stored(package, main):
        raise Failure(NOT_PPTX)
    root = tree(package, main)
    if not root.tag.endswith('}presentation'):
        raise Failure(NOT_PPTX)
    targets = {key: target for key, _, target in relationships(package, main)}
    parts = []
    for holder in root:
        if not holder.tag.endswith('}sldIdLst'):
            continue
        for entry in holder:
            key = next((value for name, value in entry.attrib.items() if name.endswith('}id')), None)
            slide = stored(package, targets.get(key, ''))
            if not entry.tag.endswith('}sldId') or not slide:
                raise Failure(BROKEN)
            notes = next((stored(package, target) for _, kind, target in relationships(package, slide)
                          if kind.endswith('/notesSlide')), None)
            parts.append((slide, notes))
            if len(parts) > MAX_SLIDES:
                raise Failure(TOO_LARGE)
    return parts


def skipped(data):
    """Whether a slide part is hidden from the slide show: show="0" (or false, off) on its root."""
    try:
        root = next(ET.iterparse(io.BytesIO(data), events=('start',)))[1]
    except (ET.ParseError, StopIteration):
        raise Failure(BROKEN)
    uri, _, local = root.tag[1:].partition('}')
    return (local == 'sld' and uri in PRESENTATION
            and root.get('show', '').strip().lower() in ('0', 'false', 'off'))


# ---------------------------------------------------------------- paragraphs

class Paragraph:
    __slots__ = ('start', 'end', 'close', 'prefix', 'body', 'items')


class Item:
    """A child of a paragraph: a text run, a line break, or anything else (kept as it is)."""
    __slots__ = ('kind', 'start', 'end', 'close', 'key', 'text', 'name', 't_start', 't_end', 'sub')

    def __init__(self, kind, start, close):
        self.kind, self.start, self.close = kind, start, close
        self.end = self.t_start = self.t_end = self.name = self.sub = None
        self.key, self.text = b'', ''


def split(name):
    uri, _, local = name.rpartition(' ')
    return uri, local


def format_key(raw):
    """Run properties without the attributes that do not change how the text looks."""
    raw = VOLATILE.sub(b'', raw)
    return b'' if EMPTY.fullmatch(raw) else raw


class Scanner:
    """Finds the byte ranges of every DrawingML paragraph and of its runs."""

    def __init__(self, data):
        self.data = data
        self.paragraphs = []
        self.depth = 0
        self.para = None
        self.level = 0
        self.item = None
        self.text = None
        self.shapes = 0
        self.body = None
        parser = expat.ParserCreate(namespace_separator=' ')
        parser.StartElementHandler = self.start
        parser.EndElementHandler = self.end
        parser.CharacterDataHandler = self.chars
        self.parser = parser
        try:
            parser.Parse(data, True)
        except expat.ExpatError:
            raise Failure(BROKEN)

    def closing(self, at):
        """The end offset of an empty-element tag that starts at `at`, else None."""
        end = TAG.match(self.data, at).end()
        return end if self.data[end - 2:end] == b'/>' else None

    def finish(self, close):
        # For an empty element expat reports the end event past the tag, so its end is taken from the
        # start tag. For any other element the event is at its closing tag.
        return close or TAG.match(self.data, self.parser.CurrentByteIndex).end()

    def start(self, name, attributes):
        self.depth += 1
        at = self.parser.CurrentByteIndex
        uri, local = split(name)
        drawing = uri in DRAWING
        if self.para is None:
            if drawing and local == 'p':
                para = Paragraph()
                para.start, para.close, para.body, para.items = at, self.closing(at), self.body, []
                tag = NAME.match(self.data, at).group(1)
                para.prefix = tag[:tag.rfind(b':') + 1]
                self.para, self.level = para, self.depth
            elif uri in PRESENTATION and local == 'sp':
                self.shapes += 1
                self.body = None
            elif uri in PRESENTATION and local == 'ph' and attributes.get('type') == 'body':
                self.body = self.shapes
            return
        offset = self.depth - self.level
        if offset == 1:
            if drawing and local in ('pPr', 'endParaRPr'):
                self.item = None
            else:
                kind = local if drawing and local in ('r', 'br') else 'raw'
                self.item = Item(kind, at, self.closing(at))
        elif offset == 2 and drawing and self.item is not None and self.item.kind == 'r' and local in ('rPr', 't'):
            self.item.sub = (at, self.closing(at))
            if local == 't':
                self.item.name = NAME.match(self.data, at).group(1)
                self.text = []

    def end(self, name):
        uri, local = split(name)
        if self.para is None:
            if uri in PRESENTATION and local == 'sp':
                self.body = None
        else:
            offset = self.depth - self.level
            item = self.item
            if offset == 0:
                self.para.end = self.finish(self.para.close)
                self.paragraphs.append(self.para)
                self.para = None
            elif offset == 1 and item is not None:
                item.end = self.finish(item.close)
                if item.kind == 'r' and item.t_start is None:
                    item.kind = 'raw'
                self.para.items.append(item)
                self.item = None
            elif offset == 2 and item is not None and item.sub is not None:
                start, close = item.sub
                end = self.finish(close)
                item.sub = None
                if local == 't':
                    item.t_start, item.t_end = start, end
                    item.text = ''.join(self.text)
                    self.text = None
                else:
                    item.key = format_key(self.data[start:end])
        self.depth -= 1

    def chars(self, value):
        if self.text is not None:
            self.text.append(value)


def layout(para):
    """(segment text, run templates with the main format first, kept elements), or None."""
    weight, templates = {}, {}
    for item in para.items:
        if item.kind == 'r' and item.text.strip():
            weight[item.key] = weight.get(item.key, 0) + len(item.text)
            templates.setdefault(item.key, item)
    if not templates:
        return None
    base = max(weight, key=weight.get)
    formats = [base] + [key for key in templates if key != base]
    index = {key: number for number, key in enumerate(formats)}
    out, raws, state = [], [], [0]

    def switch(number):
        if number != state[0]:
            if state[0]:
                out.append('</r%d>' % state[0])
            if number:
                out.append('<r%d>' % number)
            state[0] = number

    for item in para.items:
        if item.kind == 'r':
            if item.text.strip():  # blank runs take the format of the text before them
                switch(index[item.key])
            out.append(item.text)
        else:
            switch(0)
            if item.kind == 'br':
                out.append('\n')
            else:
                raws.append(item)
                out.append('<x%d/>' % len(raws))
    switch(0)
    return ''.join(out), [templates[key] for key in formats], raws


def plain(para):
    return ''.join(item.text if item.kind == 'r' else '\n' if item.kind == 'br' else '' for item in para.items)


def pieces(text, formats, raws):
    """[(format number, text)] and (-n, '') for the n-th kept element, in the order of the text."""
    out, used, current, position = [], set(), 0, 0
    for mark in MARK.finditer(text):
        if mark.start() > position:
            out.append((current, text[position:mark.start()]))
        position = mark.end()
        if mark.group(3):
            number = int(mark.group(3))
            if 1 <= number <= raws and number not in used:
                used.add(number)
                out.append((-number, ''))
        elif mark.group(1):
            current = 0
        else:
            number = int(mark.group(2))
            current = number if 1 <= number <= formats else 0
    if position < len(text):
        out.append((current, text[position:]))
    # An element the translation dropped is kept at the end instead of being lost.
    out.extend((-number, '') for number in range(1, raws + 1) if number not in used)
    return out


def escape(text):
    return text.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').encode('utf-8')


def render(data, para, shape, value):
    """The new children of a paragraph, built from copies of its own runs."""
    _, templates, raws = shape
    line_break = next((data[item.start:item.end] for item in para.items if item.kind == 'br'),
                      b'<' + para.prefix + b'br/>')
    value = INVALID.sub('', value.replace('\r\n', '\n').replace('\r', '\n'))
    out = []
    for number, text in pieces(value, len(templates) - 1, len(raws)):
        if number < 0:
            kept = raws[-number - 1]
            out.append(data[kept.start:kept.end])
            continue
        run = templates[number]
        head = ERR.sub(b'', data[run.start:run.t_start]) + b'<' + run.name + b'>'
        tail = b'</' + run.name + b'>' + data[run.t_end:run.end]
        for line, part in enumerate(text.split('\n')):
            if line:
                out.append(line_break)
            if part:
                out.append(head + escape(part) + tail)
    return b''.join(out)


def collect(data, tag, notes):
    paragraphs = Scanner(data).paragraphs
    if notes:
        paragraphs = [para for para in paragraphs if para.body is not None]
    found = []
    for para in paragraphs:
        shape = layout(para)
        if shape:
            found.append(('%s:%d' % (tag, len(found) + 1), para, shape))
    return paragraphs, found


def splice(data, edits):
    out, position = [], 0
    for start, end, value in sorted(edits, key=lambda edit: edit[:2]):
        out.append(data[position:start])
        out.append(value)
        position = end
    out.append(data[position:])
    return b''.join(out)


def translate(data, tag, notes, translations):
    """The rewritten part, or None when no translation applies to it."""
    paragraphs, found = collect(data, tag, notes)
    edits, fresh = [], {}
    for key, para, shape in found:
        value = translations.get(key)
        if not isinstance(value, str) or not value.strip():
            continue
        content = render(data, para, shape, value)
        if not content:
            continue
        first, last = para.items[0], para.items[-1]
        if notes:
            fresh[para.start] = data[para.start:first.start] + content + data[last.end:para.end]
        else:
            edits.append((first.start, last.end, content))
    for body in sorted({para.body for para in paragraphs if para.start in fresh}):
        group = [para for para in paragraphs if para.body == body]
        block = b''.join(fresh.get(para.start, data[para.start:para.end]) for para in group)
        edits.append((group[0].start, group[0].start, block + b'<' + group[0].prefix + b'p/>'))
    return splice(data, edits) if edits else None


# ---------------------------------------------------------------- commands

def inspect(source):
    package = open_package(source)
    with package[0]:
        parts = slide_parts(package)
        segments, notes, hidden = [], {}, []
        for number, (slide, note) in enumerate(parts, 1):
            data = read_xml(package, slide)
            found = collect(data, 's%d' % number, False)[1]
            if skipped(data):
                hidden.append(number)
            if note:
                paragraphs, spoken = collect(read_xml(package, note), 'n%d' % number, True)
                text = '\n'.join(plain(para) for para in paragraphs).strip()
                if text:
                    notes[str(number)] = text
                found += spoken
            segments += [{'id': key, 'text': shape[0]} for key, _, shape in found]
        result = {'slides': len(parts), 'notes': notes, 'segments': segments}
        if hidden:
            result['hidden'] = hidden
        return result


def rewrite(source, output, translations):
    if not isinstance(translations, dict):
        raise Failure('번역 결과의 형식이 올바르지 않습니다.')
    if os.path.exists(output) and os.path.samefile(source, output):
        raise Failure('원본 프레젠테이션 위에는 저장할 수 없습니다.')
    package = open_package(source)
    pending = '%s.%d.tmp' % (output, os.getpid())
    try:
        with package[0] as archive:
            changed = {}
            seen = set()
            for number, (slide, note) in enumerate(slide_parts(package), 1):
                for part, tag in ((slide, 's'), (note, 'n')):
                    if not part or part in seen:
                        continue
                    seen.add(part)
                    data = translate(read_xml(package, part), '%s%d' % (tag, number), tag == 'n', translations)
                    if data is not None:
                        changed[part] = data
            with zipfile.ZipFile(pending, 'w', zipfile.ZIP_DEFLATED) as target:
                for info in archive.infolist():
                    entry = zipfile.ZipInfo(info.filename, info.date_time)
                    entry.external_attr = info.external_attr
                    entry.compress_type = (zipfile.ZIP_STORED if info.compress_type == zipfile.ZIP_STORED
                                           else zipfile.ZIP_DEFLATED)
                    if info.is_dir():
                        target.writestr(entry, b'')
                    elif info.filename in changed:
                        target.writestr(entry, changed[info.filename])
                    else:
                        left = MAX_MEMBER
                        with archive.open(info) as reader, target.open(entry, 'w') as writer:
                            while True:
                                chunk = reader.read(1 << 20)
                                if not chunk:
                                    break
                                left -= len(chunk)
                                if left < 0:
                                    raise Failure(TOO_LARGE)
                                writer.write(chunk)
        os.replace(pending, output)
    except (zipfile.BadZipFile, zlib.error, RuntimeError, NotImplementedError, EOFError):
        raise Failure(BROKEN)
    except OSError:
        raise Failure('번역한 프레젠테이션을 저장하지 못했습니다.')
    finally:
        try:
            os.unlink(pending)
        except OSError:
            pass


def main(arguments):
    if len(arguments) == 2 and arguments[0] == 'inspect':
        sys.stdout.write(json.dumps(inspect(arguments[1])))
    elif len(arguments) == 3 and arguments[0] == 'rewrite':
        raw = sys.stdin.buffer.read(MAX_TRANSLATIONS + 1)
        if len(raw) > MAX_TRANSLATIONS:
            raise Failure('번역 결과가 너무 큽니다.')
        try:
            translations = json.loads(raw.decode('utf-8'))
        except ValueError:
            raise Failure('번역 결과의 형식이 올바르지 않습니다.')
        rewrite(arguments[1], arguments[2], translations)
    else:
        raise Failure('사용법: pptx.py inspect <입력> | rewrite <입력> <출력>')


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except Failure as failure:
        sys.stderr.buffer.write(str(failure).encode('utf-8') + b'\n')
        sys.exit(1)
    except Exception:  # never show a traceback to the reader
        sys.stderr.buffer.write(FAILED.encode('utf-8') + b'\n')
        sys.exit(1)
