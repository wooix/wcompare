#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""학습 보고서(Word .docx) 내보내기 워커.

사용: /usr/bin/python3 -I study_export.py  < data.json  > report.docx

stdin  : UTF-8 JSON {title, source, notes:{general, review, pages}, summary:{overview, narrative, sections}}
stdout : docx 바이너리 (성공 시에만 기록)
stderr : 짧은 한국어 오류 메시지, 종료 코드 != 0

표준 라이브러리(zipfile)만으로 OOXML을 직접 만든다. 입력은 전부 데이터로만 다루며
실행하지 않는다. 수식·코드는 변환하지 않고 원문 그대로 남긴다.
"""

import datetime
import io
import json
import re
import sys
import zipfile

REVIEW_TEMPLATE = '강점\n-\n-\n-\n\n약점\n-\n-\n-\n\n제안\n-'
REVIEW_LABELS = ('강점', '약점', '제안')

NAVY = '1F3864'
BLUE = '2E74B5'
GREY = '595959'
FONT_KO = '맑은 고딕'
FONT_LATIN = 'Malgun Gothic'
FONT_MONO = 'Consolas'

W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'


class ExportError(Exception):
    """사용자에게 그대로 보여 줄 수 있는 오류."""


# ── 텍스트 정리 ─────────────────────────────────────────────────────────────

# XML 1.0에 쓸 수 없는 문자(제어 문자, 짝 없는 서러게이트 등)
_INVALID_XML = re.compile('[^\t\n\x20-\uD7FF\uE000-\uFFFD\U00010000-\U0010FFFF]')
_LINE_BREAKS = re.compile('\r\n|[\r\x0b\x0c\u2028\u2029]')


def clean(value):
    """문자열이 아니면 빈 문자열. 줄바꿈을 \\n으로 통일하고 XML 금지 문자를 지운다."""
    if not isinstance(value, str):
        return ''
    return _INVALID_XML.sub('', _LINE_BREAKS.sub('\n', value))


def esc(text):
    return text.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')


def esc_attr(text):
    return esc(text).replace('"', '&quot;')


def basename(name):
    return re.split(r'[\\/]', name.strip())[-1]


# ── OOXML 조각 ──────────────────────────────────────────────────────────────

def run(text, bold=False, mono=False):
    if not text:
        return ''
    props = ''
    if mono:
        props += '<w:rFonts w:ascii="%s" w:hAnsi="%s" w:cs="%s"/>' % (FONT_MONO, FONT_MONO, FONT_MONO)
    if bold:
        props += '<w:b/><w:bCs/>'
    body = '<w:tab/>'.join(
        '<w:t xml:space="preserve">%s</w:t>' % esc(part) if part else ''
        for part in text.split('\t'))
    return '<w:r>%s%s</w:r>' % ('<w:rPr>%s</w:rPr>' % props if props else '', body)


def para(runs, style=None, list_level=None):
    props = ''
    if style:
        props += '<w:pStyle w:val="%s"/>' % style
    if list_level is not None:
        props += '<w:numPr><w:ilvl w:val="%d"/><w:numId w:val="1"/></w:numPr>' % list_level
    return '<w:p>%s%s</w:p>' % ('<w:pPr>%s</w:pPr>' % props if props else '', runs)


# ── 요약용 가벼운 마크다운 ──────────────────────────────────────────────────

# 코드·수식 구간은 통째로 보호하고, 그 밖에서만 **굵게**를 해석한다.
_INLINE = re.compile(
    r'(?P<code>(`+)(?P<code_body>.+?)\2)'
    r'|(?P<math>\$\$.+?\$\$|\\\(.+?\\\)|\\\[.+?\\\]|\$(?=\S)[^$\n]+?(?<=\S)\$)'
    r'|\*\*(?=\S)(?P<bold>.+?)(?<=\S)\*\*')
_HEADING = re.compile(r'^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$')
_BULLET = re.compile(r'^(\s*)[-*+•]\s+(.*)$')
_ORDERED = re.compile(r'^\s*\d{1,3}[.)]\s+\S')
_RULE = re.compile(r'^\s*([-*_])(\s*\1){2,}\s*$')
_FENCE = re.compile(r'^\s*(```|~~~)')


def inline_runs(text):
    out, pos = [], 0
    for m in _INLINE.finditer(text):
        out.append(run(text[pos:m.start()]))
        if m.group('code'):
            out.append(run(m.group('code_body'), mono=True))
        elif m.group('math'):
            out.append(run(m.group('math')))
        else:
            out.append(run(m.group('bold'), bold=True))
        pos = m.end()
    out.append(run(text[pos:]))
    return ''.join(out)


def _math_block_end(line):
    """여러 줄 수식 블록을 여는 줄이면 닫는 표식을, 아니면 None."""
    if line.count('$$') % 2 == 1:
        return '$$'
    if r'\[' in line and r'\]' not in line:
        return r'\]'
    return None


def _heading_key(text):
    """제목 비교용 — 강조 표식·끝 구두점·공백 차이를 무시한다."""
    return re.sub(r'[\s*_`]+', '', text).rstrip(':：.').casefold()


def without_leading_label(lines, label):
    """첫 내용 줄이 구획 이름과 같은 마크다운 제목이면 그 줄만 뺀다(제목 중복 방지)."""
    for i, line in enumerate(lines):
        if not line.strip():
            continue
        m = _HEADING.match(line)
        if m and _heading_key(m.group(2)) == _heading_key(label):
            return lines[i + 1:]
        break
    return lines


def summary_paragraphs(text, label=''):
    out = []
    fence = None      # 열려 있는 코드 펜스 표식
    math_end = None   # 열려 있는 여러 줄 수식의 닫는 표식
    for line in without_leading_label(text.split('\n'), label):
        if fence:
            if line.strip().startswith(fence):
                fence = None
            else:
                out.append(para(run(line), 'CodeBlock'))
            continue
        if math_end:
            out.append(para(run(line)))
            if math_end in line:
                math_end = None
            continue
        m = _FENCE.match(line)
        if m:
            fence = m.group(1)
            continue
        if not line.strip() or _RULE.match(line):
            continue
        math_end = _math_block_end(line)
        if math_end:
            out.append(para(run(line)))
            continue
        m = _HEADING.match(line)
        if m:
            style = 'Heading3' if len(m.group(1)) <= 3 else 'SubHeading'
            out.append(para(inline_runs(m.group(2)), style))
            continue
        m = _BULLET.match(line)
        if m:
            level = min(len(m.group(1).replace('\t', '  ')) // 2, 2)
            out.append(para(inline_runs(m.group(2)), 'ListItem', list_level=level))
            continue
        if _ORDERED.match(line):
            out.append(para(inline_runs(line.strip()), 'ListLiteral'))
            continue
        if line.lstrip().startswith('>'):
            out.append(para(inline_runs(line.lstrip()[1:].strip()), 'Quote'))
            continue
        out.append(para(inline_runs(line.strip())))
    return out


# ── 학습 노트: 글자를 바꾸지 않고 줄 단위로 그대로 싣는다 ────────────────

def note_lines(text):
    """앞뒤 빈 줄을 떼고 연속된 빈 줄은 하나로 줄인 줄 목록."""
    lines = []
    for line in text.split('\n'):
        line = line.rstrip()
        if line or (lines and lines[-1]):
            lines.append(line)
    while lines and not lines[-1]:
        lines.pop()
    return lines


def review_text(text):
    """빈 템플릿이면 '' — 일부만 채웠으면 안 채운 '-' 줄과 내용 없는 항목 제목을 뺀다."""
    normalized = '\n'.join(line.rstrip() for line in text.strip().split('\n'))
    if normalized == REVIEW_TEMPLATE:
        return ''
    kept, has_content = [], False
    for line in reversed(text.split('\n')):
        s = line.strip()
        if s in ('-', '*', '•'):
            continue
        if s in REVIEW_LABELS:
            if has_content:
                kept.append(line)
            has_content = False
            continue
        if s:
            has_content = True
        kept.append(line)
    return '\n'.join(reversed(kept)).strip('\n')


def note_paragraphs(text, labels=()):
    return [para(run(line, bold=line.strip() in labels), 'NoteText')
            for line in note_lines(text)]


def page_notes(pages):
    """[(정렬된 쪽 라벨, 본문)] — 숫자 쪽은 수치 순, 그 밖의 키는 뒤에."""
    if not isinstance(pages, dict):
        return []
    items = []
    for key, value in pages.items():
        key, body = clean(str(key)).strip(), clean(value)
        if not key or not body.strip():
            continue
        numeric = re.fullmatch(r'\d{1,9}', key)
        items.append(((0, int(key), '') if numeric else (1, 0, key),
                      '%d쪽' % int(key) if numeric else key, body))
    items.sort(key=lambda item: item[0])
    return [(label, body) for _, label, body in items]


# ── 문서 조립 ───────────────────────────────────────────────────────────────

def build_body(data):
    notes = data.get('notes') if isinstance(data.get('notes'), dict) else {}
    summary = data.get('summary') if isinstance(data.get('summary'), dict) else {}
    source = basename(clean(data.get('source')))
    title = clean(data.get('title')).strip() or re.sub(r'\.[^.]+$', '', source) or '학습 보고서'

    summary_parts = [(label, clean(summary.get(key)))
                     for key, label in (('overview', '개요'), ('narrative', '전개'), ('sections', '섹션별 요약'))]
    summary_parts = [(label, text) for label, text in summary_parts if text.strip()]
    general = clean(notes.get('general'))
    review = review_text(clean(notes.get('review')))
    pages = page_notes(notes.get('pages'))

    if not (summary_parts or general.strip() or review.strip() or pages):
        raise ExportError('내보낼 내용이 없습니다. 학습 노트를 작성하거나 논문 요약을 먼저 만든 뒤 다시 시도해 주세요.')

    today = datetime.date.today()
    meta = '작성일  %d. %d. %d.' % (today.year, today.month, today.day)
    if source:
        meta = '원문  %s    |    %s' % (source, meta)
    body = [
        para(run('학습 보고서'), 'Kicker'),
        para(run(title.replace('\n', ' ')), 'Title'),
        para(run(meta), 'Meta'),
    ]

    if summary_parts:
        body.append(para(run('논문 요약'), 'Heading1'))
        for label, text in summary_parts:
            body.append(para(run(label), 'Heading2'))
            body.extend(summary_paragraphs(text, label))

    # 구획 이름은 앱의 노트 탭 이름(일반 메모·페이지 메모·리뷰 메모)과 맞춘다.
    if general.strip() or review.strip() or pages:
        body.append(para(run('나의 학습 노트'), 'Heading1'))
        if general.strip():
            body.append(para(run('일반 메모'), 'Heading2'))
            body.extend(note_paragraphs(general))
        if pages:
            body.append(para(run('페이지 메모'), 'Heading2'))
            for label, text in pages:  # 원문 파일명은 머리말에 이미 있으므로 쪽 제목만 단다
                body.append(para(run(label), 'Heading3'))
                body.extend(note_paragraphs(text))
        if review.strip():
            body.append(para(run('리뷰 메모'), 'Heading2'))
            body.extend(note_paragraphs(review, REVIEW_LABELS))

    return title, ''.join(body)


def _style(style_id, name, ppr='', rpr='', based_on='Normal', next_style='Normal', kind='paragraph', extra=''):
    return ('<w:style w:type="%s" w:styleId="%s"%s><w:name w:val="%s"/>%s%s<w:qFormat/>%s%s</w:style>' % (
        kind, style_id, extra, name,
        '<w:basedOn w:val="%s"/>' % based_on if based_on else '',
        '<w:next w:val="%s"/>' % next_style if next_style else '',
        '<w:pPr>%s</w:pPr>' % ppr if ppr else '',
        '<w:rPr>%s</w:rPr>' % rpr if rpr else ''))


def _size(half_points):
    return '<w:sz w:val="%d"/><w:szCs w:val="%d"/>' % (half_points, half_points)


def styles_xml():
    fonts = '<w:rFonts w:ascii="%s" w:hAnsi="%s" w:eastAsia="%s" w:cs="%s"/>' % (FONT_LATIN, FONT_LATIN, FONT_KO, FONT_LATIN)
    bold = '<w:b/><w:bCs/>'
    styles = [
        _style('Normal', 'Normal', based_on=None, next_style=None, extra=' w:default="1"'),
        _style('Kicker', 'Report Kicker',
               '<w:spacing w:before="0" w:after="40"/>',
               bold + '<w:color w:val="%s"/><w:spacing w:val="40"/>' % BLUE + _size(20)),
        _style('Title', 'Title',
               '<w:pBdr><w:bottom w:val="single" w:sz="12" w:space="8" w:color="%s"/></w:pBdr>'
               '<w:spacing w:before="0" w:after="120" w:line="276" w:lineRule="auto"/>' % NAVY,
               bold + '<w:color w:val="%s"/>' % NAVY + _size(52), next_style='Meta'),
        _style('Meta', 'Report Meta',
               '<w:spacing w:before="0" w:after="240"/>',
               '<w:color w:val="%s"/>' % GREY + _size(19)),
        _style('Heading1', 'heading 1',
               '<w:keepNext/><w:keepLines/>'
               '<w:pBdr><w:bottom w:val="single" w:sz="8" w:space="4" w:color="%s"/></w:pBdr>'
               '<w:spacing w:before="480" w:after="120" w:line="276" w:lineRule="auto"/><w:outlineLvl w:val="0"/>' % BLUE,
               bold + '<w:color w:val="%s"/>' % NAVY + _size(32)),
        _style('Heading2', 'heading 2',
               '<w:keepNext/><w:keepLines/>'
               '<w:spacing w:before="320" w:after="100" w:line="276" w:lineRule="auto"/><w:outlineLvl w:val="1"/>',
               bold + '<w:color w:val="%s"/>' % BLUE + _size(26)),
        _style('Heading3', 'heading 3',
               '<w:keepNext/><w:keepLines/>'
               '<w:spacing w:before="240" w:after="80" w:line="276" w:lineRule="auto"/><w:outlineLvl w:val="2"/>',
               bold + '<w:color w:val="%s"/>' % NAVY + _size(23)),
        _style('SubHeading', 'Sub Heading',
               '<w:keepNext/><w:spacing w:before="160" w:after="60"/>', bold),
        _style('NoteText', 'Note Text',
               '<w:pBdr><w:left w:val="single" w:sz="18" w:space="10" w:color="%s"/></w:pBdr>'
               '<w:shd w:val="clear" w:color="auto" w:fill="F3F7FB"/>'
               '<w:spacing w:before="0" w:after="0" w:line="330" w:lineRule="auto"/>'
               '<w:ind w:left="240" w:right="120"/>' % BLUE,
               next_style='NoteText'),
        _style('ListItem', 'List Item',
               '<w:spacing w:before="0" w:after="60"/>', next_style='ListItem'),
        _style('ListLiteral', 'List Literal',
               '<w:spacing w:before="0" w:after="60"/><w:ind w:left="360"/>', next_style='ListLiteral'),
        _style('Quote', 'Quote',
               '<w:spacing w:before="60" w:after="120"/><w:ind w:left="420" w:right="420"/>',
               '<w:i/><w:iCs/><w:color w:val="%s"/>' % GREY),
        _style('CodeBlock', 'Code Block',
               '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>'
               '<w:spacing w:before="0" w:after="0" w:line="280" w:lineRule="auto"/><w:ind w:left="240"/>',
               '<w:rFonts w:ascii="%s" w:hAnsi="%s" w:cs="%s"/>' % (FONT_MONO, FONT_MONO, FONT_MONO) + _size(19),
               next_style='CodeBlock'),
        _style('Footer', 'footer',
               '<w:spacing w:before="0" w:after="0"/><w:jc w:val="center"/>',
               '<w:color w:val="%s"/>' % GREY + _size(18)),
    ]
    return (XML_HEAD + '<w:styles xmlns:w="%s"><w:docDefaults>'
            '<w:rPrDefault><w:rPr>%s<w:color w:val="262626"/>%s'
            '<w:lang w:val="en-US" w:eastAsia="ko-KR"/></w:rPr></w:rPrDefault>'
            '<w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="350" w:lineRule="auto"/></w:pPr></w:pPrDefault>'
            '</w:docDefaults>%s</w:styles>' % (W_NS, fonts, _size(21), ''.join(styles)))


def numbering_xml():
    levels = ''.join(
        '<w:lvl w:ilvl="%d"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="%s"/>'
        '<w:lvlJc w:val="left"/><w:pPr><w:ind w:left="%d" w:hanging="260"/></w:pPr>'
        '<w:rPr><w:color w:val="%s"/></w:rPr></w:lvl>' % (i, glyph, 460 + 380 * i, BLUE)
        for i, glyph in enumerate(('•', '–', '·')))
    return (XML_HEAD + '<w:numbering xmlns:w="%s"><w:abstractNum w:abstractNumId="0">'
            '<w:multiLevelType w:val="hybridMultilevel"/>%s</w:abstractNum>'
            '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>' % (W_NS, levels))


def build_docx(data):
    title, body = build_body(data)
    document = (XML_HEAD + '<w:document xmlns:w="%s" xmlns:r="%s"><w:body>%s<w:sectPr>'
                '<w:footerReference w:type="default" r:id="rId3"/>'
                '<w:pgSz w:w="11906" w:h="16838"/>'
                '<w:pgMar w:top="1440" w:right="1304" w:bottom="1440" w:left="1304"'
                ' w:header="720" w:footer="720" w:gutter="0"/>'
                '</w:sectPr></w:body></w:document>' % (W_NS, R_NS, body))
    footer = (XML_HEAD + '<w:ftr xmlns:w="%s"><w:p><w:pPr><w:pStyle w:val="Footer"/></w:pPr>'
              '<w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p></w:ftr>' % W_NS)
    settings = (XML_HEAD + '<w:settings xmlns:w="%s"><w:defaultTabStop w:val="720"/>'
                '<w:characterSpacingControl w:val="compressPunctuation"/>'
                '<w:themeFontLang w:val="en-US" w:eastAsia="ko-KR"/></w:settings>' % W_NS)
    pkg = 'http://schemas.openxmlformats.org/package/2006'
    doc_rel = R_NS + '/'
    ct = 'application/vnd.openxmlformats-officedocument.wordprocessingml.'
    parts = [
        ('[Content_Types].xml', XML_HEAD + '<Types xmlns="%s/content-types">'
         '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
         '<Default Extension="xml" ContentType="application/xml"/>'
         '<Override PartName="/word/document.xml" ContentType="%sdocument.main+xml"/>'
         '<Override PartName="/word/styles.xml" ContentType="%sstyles+xml"/>'
         '<Override PartName="/word/numbering.xml" ContentType="%snumbering+xml"/>'
         '<Override PartName="/word/footer1.xml" ContentType="%sfooter+xml"/>'
         '<Override PartName="/word/settings.xml" ContentType="%ssettings+xml"/>'
         '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
         '</Types>' % (pkg, ct, ct, ct, ct, ct)),
        ('_rels/.rels', XML_HEAD + '<Relationships xmlns="%s/relationships">'
         '<Relationship Id="rId1" Type="%sofficeDocument" Target="word/document.xml"/>'
         '<Relationship Id="rId2" Type="%s/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
         '</Relationships>' % (pkg, doc_rel, pkg)),
        ('docProps/core.xml', XML_HEAD + '<cp:coreProperties xmlns:cp="%s/metadata/core-properties"'
         ' xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>%s</dc:title>'
         '<dc:creator>wcompare</dc:creator></cp:coreProperties>' % (pkg, esc(title.replace('\n', ' ')))),
        ('word/document.xml', document),
        ('word/_rels/document.xml.rels', XML_HEAD + '<Relationships xmlns="%s/relationships">'
         '<Relationship Id="rId1" Type="%sstyles" Target="styles.xml"/>'
         '<Relationship Id="rId2" Type="%snumbering" Target="numbering.xml"/>'
         '<Relationship Id="rId3" Type="%sfooter" Target="footer1.xml"/>'
         '<Relationship Id="rId4" Type="%ssettings" Target="settings.xml"/>'
         '</Relationships>' % (pkg, doc_rel, doc_rel, doc_rel, doc_rel)),
        ('word/styles.xml', styles_xml()),
        ('word/numbering.xml', numbering_xml()),
        ('word/footer1.xml', footer),
        ('word/settings.xml', settings),
    ]
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as zf:
        for name, xml in parts:
            info = zipfile.ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            zf.writestr(info, xml.encode('utf-8'))
    return buf.getvalue()


def main():
    try:
        try:
            data = json.loads(sys.stdin.buffer.read().decode('utf-8'))
        except ValueError:
            raise ExportError('내보내기 데이터를 읽지 못했습니다.')
        if not isinstance(data, dict):
            raise ExportError('내보내기 데이터 형식이 올바르지 않습니다.')
        docx = build_docx(data)
    except ExportError as err:
        message, code = str(err), 2
    except Exception:  # 내부 오류 세부는 노출하지 않는다
        message, code = 'Word 보고서를 만들지 못했습니다.', 1
    else:
        sys.stdout.buffer.write(docx)
        sys.stdout.buffer.flush()
        return 0
    sys.stderr.buffer.write((message + '\n').encode('utf-8'))
    return code


if __name__ == '__main__':
    sys.exit(main())
