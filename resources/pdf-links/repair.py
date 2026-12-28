"""Repair copied PDF link rectangles without repainting the translated pages."""
from contextlib import closing
import argparse
import json
from pathlib import Path
import re
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'dist/pdf-links'))
import pypdfium2 as pdfium
from pypdf import PdfReader, PdfWriter
from pypdf.generic import ArrayObject, DictionaryObject, NameObject, NumberObject, RectangleObject, TextStringObject
from anchors import bibliography_title, PageText, VisibleInk, center, choose, glyphs, inside, listed_reference, norm, phrases, signature, union


def destination(annot, page_ids):
    action = annot.get('/A', {})
    action = action.get_object() if action else {}
    if action.get('/S') == '/URI':
        return ('uri', str(action.get('/URI', '')))
    dest = annot.get('/Dest', action.get('/D'))
    if dest is None or action.get('/S') not in (None, '/GoTo'):
        return None
    dest = dest.get_object()
    if isinstance(dest, list) and dest:
        number = page_ids.get(getattr(dest[0], 'idnum', None))
        return ('page', number, tuple(map(str, dest[1:]))) if number is not None else None
    return ('named', str(dest)) if isinstance(dest, str) else None


def annotations(page, ids):
    result = []
    for ref in page['/Annots'] if '/Annots' in page else []:
        a = ref.get_object()
        if a.get('/Subtype') != '/Link':
            continue
        result.append((ref, destination(a, ids), tuple(map(float,a['/Rect']))))
    return result


def same_rect(a,b):
    return max(abs(x-y) for x,y in zip(a,b)) < 1.1


def bracketed_match(target, match):
    first = target.indices[match.start]
    last = target.indices[match.end - 1]
    glyphs = target.glyphs
    if first == 0 or last + 1 == len(glyphs):
        return False
    opening, closing = glyphs[first - 1], glyphs[last + 1]
    line_y = center(glyphs[first].rect)[1]
    return (opening.text in '[［' and closing.text in ']］'
            and max(glyphs[first].rect[0] - opening.rect[2], closing.rect[0] - glyphs[last].rect[2]) <= 8
            and all(abs(center(glyph.rect)[1] - line_y) <= 6 for glyph in glyphs[first - 1:last + 2]))


def safe_new_action(key, names, src_annot, dst):
    if key[0] == 'named' and key[1] in names:
        return {'/S':NameObject('/GoTo'), '/D':TextStringObject(key[1])}
    if key[0] == 'page':
        source_action = src_annot.get('/A')
        dest = src_annot.get('/Dest') or (source_action.get_object().get('/D') if source_action else None)
        if dest is not None and 0 <= key[1] < len(dst.pages):
            args = dest.get_object()[1:]
            if args and isinstance(args[0], NameObject) and all(isinstance(v,(str,int,float)) or type(v).__name__=='NullObject' for v in args):
                return {'/S':NameObject('/GoTo'), '/D':ArrayObject([dst.pages[key[1]].indirect_reference, *args])}
    if key[0] == 'uri' and re.match(r'^(https?://|mailto:)', key[1], re.I):
        return {'/S':NameObject('/URI'), '/URI':TextStringObject(key[1])}
    return None


def apply_group(writer, page, old_refs, new_boxes, new_action):
    array = page['/Annots'] if '/Annots' in page else ArrayObject()
    prototype = old_refs[0].get_object() if old_refs else DictionaryObject({
        NameObject('/Type'):NameObject('/Annot'), NameObject('/Subtype'):NameObject('/Link'),
        NameObject('/A'):DictionaryObject({NameObject(k):v for k,v in new_action.items()}),
        NameObject('/Border'):ArrayObject([NumberObject(0)]*3)})
    for i, box in enumerate(new_boxes):
        a = old_refs[i].get_object() if i < len(old_refs) else DictionaryObject(prototype)
        a[NameObject('/Rect')] = RectangleObject(box)
        a.pop('/QuadPoints', None)
        if i >= len(old_refs):
            array.append(writer._add_object(a))
    for ref in old_refs[len(new_boxes):]:
        array.remove(ref)
    page[NameObject('/Annots')] = array


def repair(source, translated, output, hints=None, audit=None):
    src, dst = PdfReader(source), PdfReader(translated)
    stats = dict(moved=0, restored=0, unplaced=0, unchanged=0)
    if src.is_encrypted or dst.is_encrypted or len(src.pages) != len(dst.pages):
        return dict(stats, skipped='incompatible documents')
    if any(field.get('/FT') == '/Sig' for field in (dst.get_fields() or {}).values()):
        return dict(stats, skipped='signed document')
    src_ids = {p.indirect_reference.idnum:i for i,p in enumerate(src.pages)}
    dst_ids = {p.indirect_reference.idnum:i for i,p in enumerate(dst.pages)}
    names = dst.named_destinations
    writer = None
    with pdfium.PdfDocument(source) as source_doc, pdfium.PdfDocument(translated) as target_doc:
        for i, (sp,tp) in enumerate(zip(src.pages,dst.pages)):
            slinks = annotations(sp,src_ids)
            if not slinks or list(sp.mediabox)!=list(tp.mediabox) or sp.rotation!=tp.rotation:
                continue
            tlinks = annotations(tp,dst_ids)
            with closing(source_doc[i]) as a, closing(target_doc[i]) as b:
                old, final = glyphs(a), glyphs(b)
                visibility = VisibleInk(b)
                old_sigs = {signature(g) for g in old}
                added = [g for g in final if signature(g) not in old_sigs]
                translated_text = PageText(added)
                final_sigs = {signature(g) for g in final}
                writer_refs = None
                entries = []
                for idx, (_,key,rect) in enumerate(slinks):
                    if key is None:
                        continue
                    hits = [j for j,g in enumerate(old) if inside(center(g.rect),rect)]
                    label = ''.join(old[j].text for j in hits)
                    prefix = ''.join(g.text for g in old[max(0,hits[0]-30):hits[0]]) if hits else ''
                    existing = next((n for n,(_,k,r) in enumerate(tlinks) if k==key and same_rect(r,rect)),None)
                    # An engine which already positioned the link is authoritative.
                    if existing is None and any(k==key and not any(sk==k and same_rect(sr,r) for _,sk,sr in slinks)
                                                for _,k,r in tlinks):
                        continue
                    hint = (hints or {}).get((i+1,idx+1))
                    entries.append(dict(source=slinks[idx][0].get_object(),key=key,rect=rect,label=label,prefix=prefix,existing=existing,hint=hint, start=hits[0] if hits else None, end=hits[-1] if hits else None))
                # TeX often gives the author and the year separate rectangles for the same citation.
                groups = []
                for e in entries:
                    first = groups[-1][-1] if groups else None
                    adjacent_title = (first and first['key'][0] == 'uri' and first['end'] is not None and
                                      e['start'] is not None and 0 < e['start']-first['end'] <= 4)
                    if (first and first['key']==e['key'] and not (first['hint'] or e['hint']) and
                            (adjacent_title or (not re.search(r'\d{4}[a-z]?$',first['label']) and
                            re.fullmatch(r'[,(]*\d{4}[a-z]?[),.]*', e['label'],re.I) and
                            abs(center(first['rect'])[1]-center(e['rect'])[1]) < 24))):
                        groups[-1].append(e)
                    else:
                        groups.append([e])
                for group in groups:
                    e = group[0]; key=e['key']
                    label = ''.join(item['label'] for item in group)
                    original_boxes = [item['rect'] for item in group]
                    existing = [item['existing'] for item in group if item['existing'] is not None]
                    hint = e['hint']
                    variants = [hint['text']] if hint else phrases(label,e['prefix'])
                    korean_variants = [text for text in variants if re.search('[가-힣]', text)]
                    matches = translated_text.matches(korean_variants) or translated_text.matches(variants)
                    numeric_citation = not hint and key[0] == 'named' and key[1].startswith('cite.') and re.fullmatch(r'\d{1,3}', label)
                    if key[0]=='named' and key[1].startswith(('figure.', 'table.')) and len(matches)>1:
                        # The numbered caption is the destination, not a body reference.
                        def is_caption(m):
                            index = translated_text.indices[m.end-1]+1
                            return index < len(added) and added[index].text in ':：'
                        matches = [m for m in matches if not is_caption(m)]
                    if key[0]=='named' and re.fullmatch(r'et.?al.?[,.(]*\d{4}[a-z]?[).,]*',label,re.I):
                        author = re.match(r'cite\.([A-Za-z-]+)\d{4}',key[1])
                        if author:
                            matches = translated_text.matches([author[1]+v for v in variants]) or matches
                    # A short bare digit/letter is insufficient evidence unless it is the
                    # unchanged label or explicitly identified by the translator.
                    if numeric_citation:
                        matches = [match for match in matches if bracketed_match(translated_text, match)]
                    elif not hint and max(map(lambda x:len(norm(x)),variants),default=0) < 2:
                        matches = []
                    if key[0]=='named' and key[1].startswith('Hfootnote.') and re.fullmatch(r'\d',label):
                        superscript = label.translate(str.maketrans('0123456789','⁰¹²³⁴⁵⁶⁷⁸⁹'))
                        matches = [m for m in translated_text.matches([superscript]) if added[translated_text.indices[m.start]].text == superscript]
                    if matches and not (hint and hint.get('occurrence')):
                        matches = [m for m in matches if visibility.check(added[translated_text.indices[m.start]])]
                    match = choose(matches,e['rect'],hint.get('occurrence') if hint else None)
                    if not hint and len(matches) > 1:
                        repeated = [g for g in groups if g[0]['key']==key and
                                    norm(''.join(v['label'] for v in g))==norm(label)]
                        if len(repeated)==len(matches):
                            match = sorted(matches,key=lambda m:m.start)[repeated.index(group)]
                    if match and not hint and not numeric_citation and re.fullmatch(r'[\d]+[a-z]?',label,re.I) and len(variants)==1:
                        # An isolated year inside a chart must not jump to a body citation.
                        if abs(center(match.rects[0])[1]-center(e['rect'])[1]) > 35:
                            match = None
                    if not hint:
                        match = listed_reference(label,e['prefix'],translated_text,e['rect']) or match
                    if not match and key[0]=='uri':
                        match = bibliography_title(old, group, translated_text)
                    # If the passage was not translated, its original annotation remains valid.
                    changed_under = any(inside(center(g.rect),r) for g in added for r in original_boxes)
                    action = safe_new_action(key,names,e['source'],dst) if not existing else None
                    if not match:
                        still_printed = all(any(signature(g) in final_sigs for g in old if inside(center(g.rect),r)) for r in original_boxes)
                        if not changed_under and existing and (still_printed or not label):
                            stats['unchanged'] += len(existing)
                            continue
                        if not changed_under and still_printed and label and not existing and action:
                            if writer is None:
                                writer = PdfWriter(dst, incremental=True)
                            wp = writer.pages[i]
                            if writer_refs is None:
                                writer_refs = [ref for ref,_,_ in annotations(wp,dst_ids)]
                            apply_group(writer,wp,[],original_boxes,action)
                            stats['restored'] += len(group)
                            continue
                        stats['unplaced'] += len(group)
                        if audit is not None:
                            audit.append([i+1,key,label,'unplaced'])
                        # Do not send clicks on unrelated Korean words to this destination.
                        if not label or not existing:
                            continue
                        boxes = []
                    else:
                        boxes = match.rects
                        if not existing and not action:
                            stats['unplaced'] += len(group)
                            continue
                        if len(boxes)==len(existing) and all(same_rect(r,tlinks[n][2]) for r,n in zip(boxes,existing)):
                            stats['unchanged'] += len(existing)
                            continue
                        stats['moved'] += len(existing)
                        stats['restored'] += len(group)-len(existing)
                        if audit is not None:
                            audit.append([i+1,key,label,boxes])
                    if writer is None:
                        writer = PdfWriter(dst, incremental=True)
                    wp = writer.pages[i]
                    # Annotation indices above refer to the unchanged input array.
                    if writer_refs is None:
                        writer_refs = [ref for ref,_,_ in annotations(wp,dst_ids)]
                    refs = [writer_refs[n] for n in existing]
                    apply_group(writer,wp,refs,boxes,action)
    if writer is not None:
        writer.write(output)
    return stats


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    for arg in ('source','translated','output'):
        parser.add_argument(arg)
    parser.add_argument('--hints')
    parser.add_argument('--audit')
    args=parser.parse_args()
    hints={}
    if args.hints and Path(args.hints).is_file():
        for h in json.loads(Path(args.hints).read_text()):
            if (isinstance(h,dict) and isinstance(h.get('text'),str) and 0<len(h['text'])<=1000 and
                    isinstance(h.get('page'),int) and isinstance(h.get('link'),int) and
                    ('occurrence' not in h or isinstance(h['occurrence'],int))):
                hints[(h['page'],h['link'])]=h
    audit=[] if args.audit else None
    print(json.dumps(repair(args.source,args.translated,args.output,hints,audit)))
    if args.audit:
        Path(args.audit).write_text(json.dumps(audit,ensure_ascii=False))
