'use strict';
(async function readManuscript() {
  const byId = id => document.getElementById(id);
  const reader = byId('reader');
  const data = async name => {
    if (Object.hasOwn(window.PAPER_OFFLINE || {}, name)) return window.PAPER_OFFLINE[name];
    const response = await fetch(name);
    if (!response.ok) throw new Error(name);
    return name.endsWith('.json') ? response.json() : response.text();
  };
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text != null) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  try {
    const [book, originals, index, references, abstract] = await Promise.all(
      ['book.json', 'originals.json', 'reading-index.json', 'references.json', 'chapters/abstract1.html'].map(data));
    await window.PaperMath?.init(data);
    const chapterHTML = await Promise.all(book.chapters.map(ch => data('chapters/' + ch.id + '.html')));
    const key = 'paper-reader-state-v1:' + book.id;
    const minFont = 14, maxFont = 32;
    const defaultFont = 18;
    const state = { font:defaultFont, dark:false, compare:false, read:[] };
    try { Object.assign(state, JSON.parse(localStorage.getItem(key))); } catch {}
    state.font = Number.isFinite(state.font)
      ? Math.min(maxFont, Math.max(minFont, state.font)) : defaultFont;
    function save() { try { localStorage.setItem(key, JSON.stringify(state)); } catch {} }
    const toc = byId('toc');
    const outline = [];
    let current;
    const tree = element('ul', null, 'toc-tree');
    toc.append(tree);
    const branch = [{ depth:-1, list:tree }];
    // Titles that already carry the paper's own number: "1. Introduction", "2 Related Work", "제3장", "IV. Results", "부록 A".
    const numbered = /^\s*(?:(?:제\s*)?\d{1,2}(?:\.\d+)*(?:[.)장절:]|\s)|[IVXLC]+[.)]|[A-Z][.)]\s|(?:appendix|부록)\s*[A-Z\d])/i;
    // A foldable tree. An entry becomes a <details> once something is nested below it.
    // ReadingTools marks the current entry and handles the expand, collapse and locate buttons.
    function entry(node, title, depth = 0, chapter) {
      while (branch.length > 1 && branch[branch.length - 1].depth >= depth) branch.pop();
      const parent = branch[branch.length - 1];
      if (!parent.list) {
        const details = element('details');
        details.open = true;
        details.dataset.treeId = parent.id;
        const summary = element('summary');
        parent.list = element('ul');
        parent.leaf.replaceWith(details);
        summary.append(parent.link);
        details.append(summary, parent.list);
      }
      const link = element('a', null, 'tree-link' + (depth ? '' : ' tree-chapter'));
      link.href = '#' + encodeURIComponent(node.id);
      link.dataset.section = node.id;
      const number = element('span', chapter && !numbered.test(title) ? chapter.id.replace(/^S/, '').padStart(2, '0') : '', 'tree-number');
      if (chapter) { link.dataset.chapter = chapter.id; number.dataset.number = number.textContent; }
      link.append(number, element('span', title, 'toc-label'));
      const leaf = element('div', null, 'tree-leaf');
      leaf.append(link);
      const item = element('li');
      item.append(leaf);
      parent.list.append(item);
      branch.push({ depth, id:node.id, link, leaf, list:null });
      outline.push({ node, link, title, chapter:chapter?.id || (depth ? outline[outline.length - 1]?.chapter : '') });
    }
    const mainChapters = book.chapters.filter(ch => ch.kind === 'main').map(ch => ch.id);
    function readProgress() {
      const done = mainChapters.filter(id => state.read.includes(id)).length;
      byId('read-count').textContent = '읽은 장 ' + done + ' / ' + mainChapters.length;
      byId('book-progress').style.width = done / mainChapters.length * 100 + '%';
      for (const link of toc.querySelectorAll('[data-chapter]')) {
        const number = link.querySelector('.tree-number');
        number.textContent = state.read.includes(link.dataset.chapter) ? '✓' : number.dataset.number;
      }
    }
    function addSection(id, title) {
      const section = element('section');
      section.id = id;
      section.append(element('h2', title));
      reader.append(section);
      entry(section, title);
      return section;
    }
    const title = element('header', null, 'paper-title');
    title.id = 'start';
    title.append(element('h1', book.title), element('p', book.authors.join(', '), 'byline'),
      element('p', [book.citation, book.date].filter(Boolean).join(' · '), 'byline'));
    document.title = book.shortTitle + ' · 논문해석';
    reader.replaceChildren(title);
    entry(title, '논문 처음');
    if (abstract.trim()) addSection('abstract1', '초록').insertAdjacentHTML('beforeend', abstract);

    // The section's argument, its recap and the passage commentary each have their own colour.
    function note(label, items, kind) {
      const aside = element('aside', null, 'manuscript-note ' + kind);
      aside.append(element('span', label, 'note-label'));
      for (const [id, text] of items) {
        const line = element('p', text);
        line.dataset.readId = id;
        aside.append(line);
      }
      return aside;
    }
    // Previously generated chapters can open with the same text already held
    // in guide.intro. Keep the authored block (including its source location).
    const introText = text => text.normalize('NFKC')
      .replace(/\s*\(원문(?:\s*PDF)?\s*(?:\d+(?:\s*[-–~]\s*\d+)?)\s*(?:쪽|페이지)(?:부터)?\)\s*$/u, '')
      .replace(/[\s.。]+$/u, '').replace(/\s+/gu, ' ').trim();
    const readBlock = id => reader.querySelector(
      '[data-read-id="' + CSS.escape(id) + '"], [data-read-alias="' + CSS.escape(id) + '"]');
    book.chapters.forEach((ch, i) => {
      reader.insertAdjacentHTML('beforeend', chapterHTML[i]);
      const section = byId(ch.id);
      const heading = section.querySelector('h2');
      if (originals[ch.id + '-title']) {
        heading.dataset.trid = heading.dataset.readId = ch.id + '-title';
      }
      const subtitle = element('p', ch.subtitle, 'chapter-subtitle');
      heading.after(subtitle);
      if (ch.guide) {
        const introId = 'guide-' + ch.id + '-intro';
        const intro = introText(ch.guide.intro);
        const existingIntro = [...section.querySelectorAll('[data-read-id]')].find(block => {
          if (index[block.dataset.readId]?.kind !== 'ai') return false;
          const copy = block.cloneNode(true);
          copy.querySelector(':scope > p:first-child > strong:first-child')?.remove();
          return introText(copy.textContent) === intro;
        });
        if (existingIntro) existingIntro.dataset.readAlias = introId;
        else subtitle.after(note('이 절의 논지', [[introId, ch.guide.intro]], 'thesis-note'));
        const items = ch.guide.takeaways.map((value, n) => ['guide-' + ch.id + '-takeaway-' + n, value]);
        if (ch.guide.next) items.push(['guide-' + ch.id + '-next', ch.guide.next]);
        section.append(note('이 절의 정리', items, 'recap-note'));
      }
      if (ch.kind === 'main') {
        const mark = element('button', '읽은 장 표시', 'read-mark');
        const reflect = () => mark.setAttribute('aria-pressed', String(state.read.includes(ch.id)));
        reflect();
        mark.onclick = () => {
          state.read = state.read.includes(ch.id) ? state.read.filter(id => id !== ch.id) : [...state.read, ch.id];
          reflect();
          readProgress();
          save();
        };
        section.append(mark);
      }
      entry(section, ch.label, 0, ch);
      for (const item of ch.toc) entry(byId(item.id), item.title, item.depth + 1);
    });
    if (Object.keys(references).length) {
      const list = element('ol');
      list.innerHTML = Object.values(references).join('');
      addSection('references', '참고문헌').append(list);
    }
    if (book.glossary.length) {
      const list = element('dl');
      for (const item of book.glossary) {
        const term = element('dt');
        const link = element('a', item.term);
        link.href = '#' + encodeURIComponent(item.target);
        term.append(link);
        list.append(term, element('dd', item.description));
      }
      addSection('glossary', '용어 풀이').append(list);
    }
    if (book.supplement) {
      const supplement = addSection('supplement', book.supplement.title);
      supplement.classList.add('paper-supplement');
      supplement.insertAdjacentHTML('beforeend', book.supplement.html);
    }
    const attribution = element('footer', book.citation + ' · ', 'byline');
    const license = element('a', book.license.label);
    license.href = book.license.url;
    license.target = '_blank';
    license.rel = 'noopener';
    attribution.append(license);
    reader.append(attribution);

    function cleanCommentaryLabel(label) {
      if (!label) return;
      const text = label.textContent.trim();
      const parts = text.split(/\s*[·|]\s*/);
      const headings = parts.filter(part => !/^AI\s*(?:보조\s*)?(?:설명|해설)$/i.test(part));
      if (headings.length === parts.length) return;
      const clean = headings.join(' · ');
      if (clean) label.textContent = clean;
      else {
        if (label.nextElementSibling?.tagName === 'BR') label.nextElementSibling.remove();
        label.remove();
      }
    }
    for (const label of reader.querySelectorAll('.recap-label, .callout-title')) cleanCommentaryLabel(label);

    for (const block of reader.querySelectorAll('[data-read-id]')) {
      const id = block.dataset.readId;
      if (index[id]?.kind === 'ai' && !block.closest('.manuscript-note,.section-recap')) {
        const aside = element('aside', null, 'ai-block' + (block.dataset.readAlias ? ' thesis-note' : ''));
        block.before(aside);
        cleanCommentaryLabel(block.querySelector(':scope > p:first-child > strong:first-child'));
        aside.append(block);
      }
      const original = originals[block.dataset.trid];
      if (!original) continue;
      const detail = element('details', null, 'original');
      detail.dataset.block = id;
      const location = String(original.source || '');
      const locatorLabel = location.replace(/^page=([1-9]\d*)$/i, '$1쪽');
      const summary = element('summary', '영어 원문' + (locatorLabel ? ' · ' + locatorLabel : ''));
      const body = element('div', null, 'original-inline');
      body.lang = 'en';
      body.innerHTML = original.html;
      window.PaperMath?.original(body, block.dataset.trid, block.textContent);
      detail.append(summary, body);
      const page = /(?:^|[^a-z0-9])(?:page\s*[=.:]?|p\.?|pp\.)\s*([1-9]\d*)\b/i.exec(location)
        || /(?:^|\s)([1-9]\d*)\s*(?:쪽|페이지)/.exec(location);
      if (page && book.pdf) {
        const link = element('a', 'PDF ' + page[1] + '쪽 열기 ↗');
        link.href = book.pdf.split('#')[0] + '#page=' + page[1];
        link.target = '_blank';
        link.rel = 'noopener';
        const footer = element('footer');
        footer.append(link);
        detail.append(footer);
      }
      if (block.tagName === 'FIGCAPTION') block.parentElement.after(detail);
      else block.after(detail);
    }
    // Keep each author passage and its adjacent commentary together as the pane changes width.
    for (const aside of reader.querySelectorAll('.ai-block')) {
      const original = aside.previousElementSibling;
      if (!original?.matches('details.original')) continue;
      const source = original.previousElementSibling;
      if (!source || source.matches('h2,h3,h4,h5,h6')) continue;
      const pair = element('div', null, 'annotated-passage');
      const passage = element('div', null, 'passage');
      source.before(pair);
      passage.append(source, original);
      pair.append(passage, aside);
    }
    // Figures, tables and equations cut from the translated PDF follow the text size instead of their pixel size.
    for (const caption of reader.querySelectorAll('figure > figcaption[data-read-id]')) {
      if (!/-p\d{2,}-[a-f0-9]{8}(?:-\d+)?$/.test(caption.dataset.readId)) continue;
      const image = caption.parentElement.querySelector('img');
      const fit = () => { if (image.naturalWidth) image.style.width = 'min(100%, ' + image.naturalWidth * .03 + ' * var(--text-size))'; };
      if (image.complete) fit(); else image.addEventListener('load', fit, {once:true});
    }
    const details = reader.querySelectorAll('details.original');
    const side = byId('side-panel');
    const toast = message => { byId('toast').textContent = message; clearTimeout(toast.timer);
      toast.timer = setTimeout(() => { byId('toast').textContent = ''; }, 2300); };
    function goto(id) {
      const target = byId(id) || readBlock(id);
      target?.scrollIntoView({block:'start'});
    }
    await ReadingTools.init({
      book, data, escape: value => { const node = element('span', value); return node.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;'); },
      toast, getState: () => state, getChapter: () => current?.chapter || '', showPanel: () => { if (!side.open) side.showModal(); },
      closePanel: () => side.close(), goto, showAiSourceLabel: false,
      extraTerms: book.glossary.flatMap(term => [term.term, term.description])
    });
    await ReadingTools.enhance(reader);
    // An inline formula wider than its line scrolls by itself. The box is capped at the line width in either state,
    // so its size changes, and this runs, whenever the column, text size or an opened original changes that.
    const fitFormulas = new ResizeObserver(entries => requestAnimationFrame(() => {
      const wide = entries.map(({target}) => target.scrollWidth > target.clientWidth + 1);
      entries.forEach(({target}, i) => target.classList.toggle('math-scroll', wide[i]));
    }));
    for (const formula of reader.querySelectorAll('.paper-math:not(.paper-math-display)')) fitFormulas.observe(formula);
    ReadingTools.decorate(toc);
    readProgress();
    // Wide: a side column that can be put away. Narrow: a drawer over the text.
    const wide = matchMedia('(min-width:1180px)');
    const outlineButton = byId('outline-button');
    function showOutline(open, focus = false) {
      const drawer = !wide.matches;
      if (!drawer && focus) { state.tocHidden = !open; save(); }
      document.body.classList.toggle('toc-hidden', !drawer && !!state.tocHidden);
      document.body.classList.toggle('toc-open', drawer && open);
      byId('toc-scrim').hidden = !(drawer && open);
      outlineButton.setAttribute('aria-expanded', String(drawer ? open : !state.tocHidden));
      if (focus && drawer) (open ? toc.querySelector('[aria-current]') || byId('toc-expand') : outlineButton).focus({preventScroll:true});
    }
    const outlineOpen = () => outlineButton.getAttribute('aria-expanded') === 'true';
    outlineButton.onclick = () => showOutline(!outlineOpen(), true);
    byId('toc-scrim').onclick = () => showOutline(false, true);
    wide.addEventListener('change', () => showOutline(false));
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && document.body.classList.contains('toc-open') && !document.querySelector('dialog[open]')) showOutline(false, true);
    });
    new ResizeObserver(() => document.documentElement.style.setProperty('--bar-height',
      document.querySelector('.folio-bar').offsetHeight + 'px')).observe(document.querySelector('.folio-bar'));
    showOutline(false);
    function preferences() {
      document.documentElement.classList.toggle('dark', state.dark);
      document.documentElement.style.setProperty('--text-size', state.font + 'px');
      byId('theme-toggle').setAttribute('aria-pressed', String(state.dark));
      byId('original-toggle').setAttribute('aria-pressed', String(state.compare));
      byId('font-size').value = state.font + ' px';
      byId('font-down').disabled = state.font <= minFont;
      byId('font-up').disabled = state.font >= maxFont;
    }
    preferences();
    for (const detail of details) detail.open = state.compare;
    const find = byId('find-text');
    const results = byId('find-results');
    const englishByBlock = new Map([...details].map(detail => [detail.dataset.block, detail.querySelector('.original-inline').textContent]));
    const passages = [...reader.querySelectorAll('.reading-block')].map(block => ({
      block, english: englishByBlock.get(block.dataset.trid) || ''
    }));
    find.oninput = () => {
      const query = find.value.trim().toLocaleLowerCase();
      results.replaceChildren();
      if (!query) return;
      for (const {block, english} of passages) {
        const text = [block.textContent, english].find(value => value.toLocaleLowerCase().includes(query));
        if (!text) continue;
        const start = Math.max(0, text.toLocaleLowerCase().indexOf(query) - 18);
        const link = element('button', text.slice(start, start + 110));
        link.onclick = () => { byId('tools').close(); block.scrollIntoView({block:'center'}); };
        results.append(link);
        if (results.children.length === 30) break;
      }
      if (!results.childElementCount) results.textContent = '일치하는 문장이 없습니다.';
    };
    document.addEventListener('keydown', event => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
        byId('tools').showModal();
        find.focus();
      }
    });
    byId('tools-button').onclick = () => byId('tools').showModal();
    byId('theme-toggle').onclick = () => { state.dark = !state.dark; preferences(); save(); };
    byId('font-down').onclick = () => changeFont(-2);
    byId('font-up').onclick = () => changeFont(2);
    byId('original-toggle').onclick = () => {
      state.compare = !state.compare;
      for (const detail of details) detail.open = state.compare;
      preferences(); save();
      byId('tools').close();
    };
    document.addEventListener('click', event => {
      const target = event.target;
      if (target.closest('[data-close]')) target.closest('dialog').close();
      const panel = target.closest('[data-panel]');
      if (panel) { byId('tools').close(); ReadingTools.openPanel(panel.dataset.panel); }
      if (target.closest('#toc a') && document.body.classList.contains('toc-open')) showOutline(false);
      if (target.matches('figure img')) {
        byId('panel-title').textContent = '원문 그림';
        byId('panel-label').textContent = '';
        byId('panel-content').replaceChildren(target.cloneNode());
        side.showModal();
      }
    });
    // Headings and reading blocks are in document order, so finding the reading line takes logarithmic time.
    const blocks = [...reader.querySelectorAll('.reading-block')].filter(node => !node.closest('.annotated-passage > .ai-block'));
    function active(items, nodeOf, line) {
      let lo = 0, hi = items.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (nodeOf(items[mid]).getBoundingClientRect().top <= line) lo = mid + 1;
        else hi = mid;
      }
      return items[Math.max(0, lo - 1)];
    }
    const readingLine = () => document.querySelector('.folio-bar').getBoundingClientRect().bottom + 12;
    function changeFont(delta) {
      const line = readingLine();
      const block = active(blocks, node => node, line);
      const section = active(outline, item => item.node, line)?.node;
      const anchor = block && section && block.getBoundingClientRect().top > section.getBoundingClientRect().top
        ? block : section;
      const top = anchor?.getBoundingClientRect().top;
      const atStart = scrollY === 0;
      state.font = Math.min(maxFont, Math.max(minFont, state.font + delta));
      preferences();
      if (!atStart && anchor) scrollBy(0, anchor.getBoundingClientRect().top - top);
      remember();
    }
    let timer;
    function remember() {
      const line = readingLine();
      const here = active(outline, item => item.node, line + 8);
      if (here !== current) {
        current = here;
        ReadingTools.setCurrent(here.node.id); // marks the entry, opens its branch and keeps it in view
        byId('current-location-label').textContent = here.title;
      }
      const block = active(blocks, node => node, line);
      state.manuscriptPosition = { id:block?.dataset.readId, offset:block ? line-block.getBoundingClientRect().top : 0, scroll:scrollY };
      save();
    }
    // Reuse the previous reader's paragraph anchor after upgrading an existing paper.
    const last = state.manuscriptPosition || state.last?.anchor;
    const target = last?.id && readBlock(last.id);
    await document.fonts.ready;
    if (location.hash) goto(decodeURIComponent(location.hash.slice(1)));
    else if (target && (state.manuscriptPosition?.scroll !== 0)) {
      scrollBy(0, target.getBoundingClientRect().top + (last.offset || 0) - document.querySelector('.folio-bar').offsetHeight - 12);
    } else if (!target && state.last?.chapter) goto(state.last.chapter);
    reader.setAttribute('aria-busy', 'false');
    remember();
    window.addEventListener('scroll', () => { clearTimeout(timer); timer = setTimeout(remember, 90); }, {passive:true});
    window.addEventListener('pagehide', remember);
  } catch (error) {
    console.error(error);
    reader.setAttribute('aria-busy', 'false');
    reader.textContent = '논문해석을 열지 못했습니다. 화면을 다시 열어 주세요.';
  }
})();
