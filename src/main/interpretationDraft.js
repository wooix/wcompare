// 모델이 쓴 해설 초안(interpretation.json)과 번역본의 본문 단위를 합쳐 paper-helper의 paper.json을 만든다.
// 본문은 언제나 번역 PDF에서 뽑은 글과 그림이다. 초안은 단위의 ID로만 본문을 가리킬 수 있고, 본문을 직접 적거나
// 없는 단위·같은 단위를 두 번 쓰거나 읽는 순서를 바꾸면 거부한다. 초안이 빠뜨린 단위는 앱이 읽는 순서대로 제자리에 넣는다.
const MAX_NOTE = 20000;
const MAX_DEPTH = 4;

class DraftError extends Error {}
const fail = message => { throw new DraftError(message); };

function object(value, keys, where) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${where}: 객체가 필요합니다.`);
  const extra = Object.keys(value).filter(key => !keys.includes(key));
  if (extra.length) fail(`${where}: 허용하지 않는 항목 ${extra.join(', ')}. 본문은 unit ID로만 넣고 글을 직접 적지 마세요.`);
  return value;
}
function text(value, where, { required = false, max = MAX_NOTE } = {}) {
  if (value == null || value === '') return required ? fail(`${where}: 내용이 필요합니다.`) : '';
  if (typeof value !== 'string' || value.length > max) fail(`${where}: ${max}자 이하의 글이어야 합니다.`);
  return value.trim() || (required ? fail(`${where}: 내용이 필요합니다.`) : '');
}
function list(value, where) {
  if (value == null) return [];
  if (!Array.isArray(value)) fail(`${where}: 배열이 필요합니다.`);
  return value;
}

function assemble(draft, units, { key, sourceHash, title: fallbackTitle = '논문' }) {
  object(draft, ['paper', 'front', 'chapters', 'glossary'], 'interpretation.json');
  const byId = new Map(units.map(unit => [unit.id, unit]));
  const order = new Map(units.map((unit, index) => [unit.id, index]));
  const placed = new Set();
  const lists = []; // 본문 단위가 놓일 수 있는 자리. 빠진 단위를 넣을 때 쓴다.
  const sections = []; // 제목으로 쓴 단위와 그 절의 첫 자리
  let previous = '';
  const noteCount = new Map();

  const claim = (id, where) => {
    if (typeof id !== 'string' || !byId.has(id)) fail(`${where}: translation-units.json에 없는 unit ID ${JSON.stringify(id)}`);
    if (placed.has(id)) fail(`${where}: unit ${id}를 두 번 썼습니다. 각 unit은 한 번만 넣으세요.`);
    // claim은 화면에 놓이는 순서(제목 → items → 하위 절)로 불린다.
    if (previous && order.get(id) < order.get(previous)) {
      fail(`${where}: 읽는 순서가 아닙니다. unit ${id}는 앞에 놓은 ${previous}보다 먼저 나와야 합니다. 모든 heading과 unit을 translation-units.json의 순서대로 놓으세요.`);
    }
    placed.add(id);
    previous = id;
    return byId.get(id);
  };

  // 읽기 화면의 하이라이트는 블록 ID에 묶인다. 본문은 단위의 ID를, 해설은 바로 앞 단위의 ID를 이어받는다.
  function item(raw, where) {
    object(raw, ['unit', 'view', 'note'], where);
    if (Object.hasOwn(raw, 'note')) {
      if (raw.unit != null || raw.view != null) fail(`${where}: note와 unit은 다른 항목으로 나누세요.`);
      const anchor = previous || 'start';
      const count = (noteCount.get(anchor) || 0) + 1;
      noteCount.set(anchor, count);
      return { note: text(raw.note, `${where}.note`, { required: true }), name: `note-${anchor}${count > 1 ? `-${count}` : ''}` };
    }
    const ids = Array.isArray(raw.unit) ? raw.unit : [raw.unit];
    if (!ids.length || ids.length > 20) fail(`${where}: unit은 ID 하나 또는 이어지는 ID의 배열이어야 합니다.`);
    if (raw.view != null && raw.view !== 'image') fail(`${where}: view에는 "image"만 쓸 수 있습니다.`);
    const group = ids.map(id => claim(id, where));
    if (group.length > 1 && group.some(unit => unit.kind !== 'text' || raw.view)) fail(`${where}: 글 단위만 이어 붙일 수 있습니다.`);
    // 사이의 단위를 건너뛰고 붙이면 그 단위가 들어갈 제자리가 없어진다.
    const gap = group.findIndex((unit, i) => i && order.get(unit.id) !== order.get(group[i - 1].id) + 1);
    if (gap > 0) fail(`${where}: ${group[gap - 1].id}와 ${group[gap].id}는 translation-units.json에서 바로 이어지지 않아 붙일 수 없습니다. 각각 다른 항목으로 나누고 사이의 unit도 순서대로 놓으세요.`);
    return { units: group, image: raw.view === 'image' || group[0].kind === 'visual' };
  }
  function items(raw, where) {
    const rows = [];
    lists.push(rows);
    list(raw, where).forEach((value, index) => rows.push(item(value, `${where}[${index}]`)));
    return rows;
  }
  // 제목은 번역본에 있는 글을 쓴다. 번역본에 제목이 없는 부분에만 title로 이름을 붙인다.
  function heading(raw, where) {
    if (raw.heading == null) return { title: text(raw.title, `${where}.title`, { required: true, max: 300 }), unit: null };
    if (raw.title != null) fail(`${where}: heading이 있으면 title을 쓰지 마세요.`);
    const unit = claim(raw.heading, `${where}.heading`);
    if (unit.kind !== 'text') fail(`${where}: 그림이나 수식 unit은 제목이 될 수 없습니다.`);
    return { title: unit.text, unit };
  }
  function section(raw, where, depth) {
    object(raw, ['heading', 'title', 'items', 'sections', 'recap'], where);
    if (depth > MAX_DEPTH) fail(`${where}: 절은 장 아래 ${MAX_DEPTH}단계까지만 나눌 수 있습니다.`);
    const head = heading(raw, where);
    const rows = items(raw.items, `${where}.items`);
    if (head.unit) sections.push({ id: head.unit.id, rows });
    return { head, rows, sections: list(raw.sections, `${where}.sections`).map((child, i) => section(child, `${where}.sections[${i}]`, depth + 1)),
      recap: text(raw.recap, `${where}.recap`) };
  }

  const front = items(draft.front, 'front');
  const chapters = list(draft.chapters, 'chapters').map((raw, index) => {
    const where = `chapters[${index}]`;
    object(raw, ['kind', 'heading', 'title', 'intro', 'takeaways', 'next', 'items', 'sections'], where);
    const kind = raw.kind ?? 'main';
    if (!['main', 'appendix'].includes(kind)) fail(`${where}.kind: main 또는 appendix만 쓸 수 있습니다.`);
    const main = kind === 'main';
    const head = heading(raw, where);
    const rows = items(raw.items, `${where}.items`);
    if (head.unit) sections.push({ id: head.unit.id, rows });
    const takeaways = list(raw.takeaways, `${where}.takeaways`).map((value, i) => text(value, `${where}.takeaways[${i}]`, { required: true }));
    const intro = text(raw.intro, `${where}.intro`, { required: main });
    if (main && !takeaways.length) fail(`${where}.takeaways: 절의 정리가 필요합니다.`);
    return { kind, head, rows, intro, takeaways, next: text(raw.next, `${where}.next`),
      sections: list(raw.sections, `${where}.sections`).map((child, i) => section(child, `${where}.sections[${i}]`, 1)) };
  });
  if (!chapters.some(chapter => chapter.kind === 'main')) fail('chapters: 본문 장이 하나 이상 필요합니다.');

  // 빠진 단위를 읽는 순서에서 바로 앞 단위의 뒤에 넣는다. 앞 단위에 붙은 해설은 그 단위와 떼지 않는다.
  const added = [];
  const place = (unit, index) => {
    const row = { units: [unit], image: unit.kind === 'visual' };
    for (let at = index - 1; at >= 0; at--) {
      const before = units[at].id;
      const owner = sections.find(entry => entry.id === before);
      if (owner) { owner.rows.unshift(row); return; }
      const holds = value => value.units?.some(({ id }) => id === before);
      const rows = lists.find(entry => entry.some(holds));
      if (!rows) continue;
      let next = rows.findIndex(holds) + 1;
      while (rows[next]?.note) next++;
      rows.splice(next, 0, row);
      return;
    }
    front.unshift(row);
  };
  units.forEach((unit, index) => {
    if (placed.has(unit.id)) return;
    place(unit, index);
    placed.add(unit.id);
    added.push(unit.id);
  });

  const inventory = {};
  const images = [];
  const anchors = new Map(); // 단위 ID → 읽기 화면의 위치
  function record(group) {
    const [first] = group;
    const sources = group.filter(unit => unit.source);
    const html = sources.map(unit => unit.source.html).join(' ');
    inventory[first.id] = { location: `page=${sources[0]?.source.page || first.page}`,
      html: `<p>${html || '이 부분에 대응하는 영어 원문은 원문 PDF에서 확인하세요.'}</p>` };
    return first.id;
  }
  const blocks = (chapter, rows) => rows.map(row => {
    if (row.note) return { id: `${chapter}-${row.name}`, type: 'html', origin: 'ai', html: row.note };
    const sourceId = record(row.units);
    const id = `${chapter}-${sourceId}`;
    for (const unit of row.units) anchors.set(unit.id, id);
    if (!row.image) return { id, type: 'paragraph', sourceId, html: row.units.map(unit => unit.html).join(' ') };
    const [unit] = row.units;
    const name = `${unit.id}.png`;
    images.push({ name, page: unit.page, rect: unit.rect });
    return { id, type: 'figure', sourceId, src: `media/${name}`, html: '',
      alt: unit.text.slice(0, 2000) || `번역본 ${unit.page}쪽의 그림` };
  });
  const title = (head, id) => {
    if (head.unit) anchors.set(head.unit.id, id);
    return head.unit ? { sourceId: record([head.unit]) } : {};
  };
  const buildSection = (value, chapter, id) => ({ id, title: value.head.title, ...title(value.head, id),
    blocks: blocks(chapter, value.rows),
    sections: value.sections.map((child, i) => buildSection(child, chapter, `${id}.${i + 1}`)),
    ...(value.recap && { recap: value.recap }) });

  const abstract = blocks('abstract1', front);
  const numbers = { main: 0, appendix: 0 };
  const built = chapters.map(value => {
    const id = (value.kind === 'main' ? 'S' : 'A') + ++numbers[value.kind];
    const page = value.head.unit?.page || value.rows.find(row => row.units)?.units[0].page;
    return { id, kind: value.kind, label: value.head.title, ...title(value.head, id),
      subtitle: value.head.unit?.source?.text || (page ? `번역본 ${page}쪽부터` : value.head.title),
      ...(value.intro && value.takeaways.length && { guide: { intro: value.intro, takeaways: value.takeaways, ...(value.next && { next: value.next }) } }),
      blocks: blocks(id, value.rows),
      sections: value.sections.map((child, i) => buildSection(child, id, `${id}.${i + 1}`)) };
  });

  const about = object(draft.paper ?? {}, ['title', 'shortTitle', 'subject', 'authors', 'date', 'citation', 'license'], 'paper');
  const license = object(about.license ?? {}, ['label', 'url'], 'paper.license');
  const sourceUrl = `paper://${key}/source.pdf`;
  const paperTitle = text(about.title, 'paper.title', { max: 500 }) || fallbackTitle;
  const shortTitle = text(about.shortTitle, 'paper.shortTitle', { max: 200 }) || paperTitle;
  const authors = list(about.authors, 'paper.authors').map((name, i) => text(name, `paper.authors[${i}]`, { required: true, max: 200 }));
  const licenseUrl = text(license.url, 'paper.license.url', { max: 2000 });
  const glossary = list(draft.glossary, 'glossary').map((raw, i) => {
    object(raw, ['term', 'description', 'target'], `glossary[${i}]`);
    if (!anchors.has(raw.target)) fail(`glossary[${i}].target: translation-units.json의 unit ID가 필요합니다.`);
    return { term: text(raw.term, `glossary[${i}].term`, { required: true, max: 300 }),
      description: text(raw.description, `glossary[${i}].description`, { required: true }), target: anchors.get(raw.target) };
  });
  const paper = {
    schemaVersion: 1,
    paper: {
      id: `interpretation-${sourceHash.slice(0, 24)}`, version: '1', title: paperTitle, shortTitle,
      subject: text(about.subject, 'paper.subject', { max: 200 }) || '논문', authors: authors.length ? authors : ['저자 정보는 원문에서 확인하세요.'],
      date: text(about.date, 'paper.date', { max: 100 }) || '날짜 정보 없음', citation: text(about.citation, 'paper.citation', { max: 2000 }) || paperTitle,
      sourceUrl, pdfUrl: sourceUrl,
      license: { label: text(license.label, 'paper.license.label', { max: 300 }) || '원문 PDF에서 이용 조건을 확인하세요.',
        url: /^https?:\/\//.test(licenseUrl) ? licenseUrl : sourceUrl },
      cover: { title: shortTitle, subtitle: '논문해석', description: paperTitle, question: shortTitle },
    },
    groups: [{ id: 'body', title: '본문', description: '원문의 순서대로 읽습니다.', chapters: built.filter(value => value.kind === 'main').map(value => value.id) }],
    abstract, chapters: built, sourceInventory: inventory, glossary, references: [],
  };
  return { paper, images, added };
}

// 만들어진 읽기 화면의 제목과 본문이 번역본의 단위와 순서·글자까지 같은지 확인한다(빌더의 결과를 다시 읽는다).
const plain = html => html.replace(/<[^>]*>/g, '')
  .replace(/&(?:amp|lt|gt|quot|#x27|#39);/g, entity => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' })[entity] || "'")
  .replace(/\s+/g, '');
function verifyBody(paper, units, chapterHtml) {
  const seen = new Map();
  let at = 0;
  const next = id => {
    const unit = units[at++];
    if (unit?.id !== id) fail(`본문 ${id}의 순서가 번역본과 다릅니다.`);
    return unit;
  };
  const visit = (chapter, holder) => {
    if (holder.sourceId) {
      const pattern = holder.id === chapter ? /<h2[^>]*>([\s\S]*?)<\/h2>/
        : new RegExp(`<h\\d[^>]*\\sdata-trid="${holder.id.replace(/[.]/g, '-')}-title"[^>]*>([\\s\\S]*?)</h\\d>`);
      const title = pattern.exec(chapterHtml(chapter));
      if (!title) fail(`제목 ${holder.sourceId}이 결과에 없습니다.`);
      if (plain(title[1]) !== next(holder.sourceId).text.replace(/\s+/g, '')) fail(`제목 ${holder.sourceId}이 번역본과 다릅니다.`);
    }
    for (const block of holder.blocks || []) if (block.sourceId) {
      const match = new RegExp(`<(p|figcaption)[^>]*\\sdata-trid="${block.id.replace(/[.]/g, '\\.')}"[^>]*>([\\s\\S]*?)</\\1>`).exec(chapterHtml(chapter));
      if (!match) fail(`본문 ${block.sourceId}이 결과에 없습니다.`);
      seen.set(block.sourceId, plain(match[2]));
      if (plain(match[2]) !== plain(block.html)) fail(`본문 ${block.sourceId}이 번역본과 다릅니다.`);
      const first = next(block.sourceId);
      if (block.type !== 'paragraph') continue;
      // 이어 붙인 문단은 바로 뒤 단위들의 글까지 모두 같아야 한다.
      const shown = plain(match[2]);
      let expected = plain(first.html);
      while (expected.length < shown.length && at < units.length) expected += plain(units[at++].html);
      if (expected !== shown) fail(`본문 ${block.sourceId}이 번역본과 다릅니다.`);
    }
    for (const child of holder.sections || []) visit(chapter, child);
  };
  visit('abstract1', { blocks: paper.abstract });
  for (const chapter of paper.chapters) visit(chapter.id, chapter);
  if (at !== units.length) fail(`본문 ${units[at].id}이 결과에 없습니다.`);
  return seen.size;
}

module.exports = { assemble, verifyBody, DraftError };
