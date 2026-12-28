(() => {
  'use strict';

  // Single-dollar delimiters follow the whitespace and trailing-digit rules
  // used by the app editor to avoid interpreting prices as math.
  const delimiters = /(?<!\\)\$\$([\s\S]+?)\$\$|(?<!\\)\\\[([\s\S]+?)\\\]|(?<!\\)\\\(([^\n]+?)\\\)|(?<![\\$])\$(?![\s$])([^\n$]+?)(?<![\s\\])\$(?![\d$])|(?<!\\)(\\begin\{(align|gather|equation)(\*?)\}[\s\S]+?\\end\{\6\7\})/g;
  const ignored = 'math, .katex, .paper-math, script, style, code, pre, button, textarea';
  let equations = {}, numbers = {}, notation = {}, notationPattern;

  function compile(tex, display, number) {
    const input = tex.trim().replace(/\\label\{[^{}]*\}/g, '');
    if (!input || input.length > 16000) return null;
    const source = input.replace(/^\\begin\{(equation|align|gather)\*?\}([\s\S]*?)\\end\{\1\*?\}$/,
      (_full, environment, body) => {
        if (environment === 'equation') return body;
        const inner = environment === 'align' ? 'aligned' : 'gathered';
        return '\\begin{' + inner + '}' + body.replace(/\\(?:nonumber|notag)\b/g, '') + '\\end{' + inner + '}';
      });
    try {
      const html = window.katex.renderToString(source, {
        displayMode: display, output: 'mathml', throwOnError: true, strict: 'ignore',
        trust: false, maxSize: 10, maxExpand: 1000,
      });
      const wrapper = document.createElement('span');
      wrapper.className = display ? 'paper-math paper-math-display' : 'paper-math';
      wrapper.innerHTML = html;
      if (number) {
        const label = document.createElement('span');
        label.className = 'paper-equation-number';
        label.textContent = '(' + number + ')';
        wrapper.append(label);
      }
      return wrapper;
    } catch {
      return null; // Keep the source visible when a command cannot be rendered.
    }
  }

  function replaceDelimited(node, wholeBlock = false) {
    const text = node.textContent;
    let end = 0;
    const fragment = document.createDocumentFragment();
    for (const match of text.matchAll(delimiters)) {
      if (wholeBlock && (text.slice(0, match.index).trim() || text.slice(match.index + match[0].length).trim())) continue;
      const formula = compile(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5],
        wholeBlock || !!(match[1] ?? match[2] ?? match[5]));
      if (!formula) continue;
      fragment.append(text.slice(end, match.index), formula);
      end = match.index + match[0].length;
    }
    if (end) { fragment.append(text.slice(end)); node.replaceWith(fragment); }
  }

  function render(root) {
    for (const figure of root.querySelectorAll('figure')) {
      const caption = figure.querySelector('figcaption[data-trid]');
      const image = figure.querySelector('img');
      if (!caption || !image || image.hidden) continue;
      const entry = equationFor(caption.dataset.trid, caption.textContent);
      if (!entry) continue;
      const formula = compile(entry.tex, true, entry.number);
      if (formula) { image.before(formula); image.hidden = true; }
    }
    for (const pre of root.querySelectorAll('pre:not(:has(code))')) replaceDelimited(pre, true);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) { return node.parentElement?.closest(ignored) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT; },
    });
    const texts = [];
    while (walker.nextNode()) texts.push(walker.currentNode);
    for (const node of texts) {
      if (/[\\$]/.test(node.data)) replaceDelimited(node);
      else if (notationPattern) replaceNotation(node);
    }
  }

  function replaceNotation(node) {
    let end = 0;
    const fragment = document.createDocumentFragment();
    for (const match of node.data.matchAll(notationPattern)) {
      const formula = compile(notation[match[0]], false);
      if (!formula) continue;
      fragment.append(node.data.slice(end, match.index), formula);
      end = match.index + match[0].length;
    }
    if (end) { fragment.append(node.data.slice(end)); node.replaceWith(fragment); }
  }

  function equationFor(id, caption) {
    if (Object.hasOwn(equations, id)) return equations[id];
    const number = /^\s*식\s*\((\d+)\)(?:\.|\s)/u.exec(caption)?.[1];
    if (number && Object.hasOwn(numbers, number)) return numbers[number];
    return null;
  }

  function original(root, id, caption = '') {
    const entry = equationFor(id, caption);
    const pre = root.querySelector('pre');
    if (entry && pre) {
      const formula = compile(entry.tex, true, entry.number);
      if (formula) pre.replaceWith(formula);
    }
    render(root);
  }

  window.PaperMath = {
    async init(data) {
      try {
        const map = await data('reader-equations.json');
        equations = map.blocks || {};
        numbers = map.numbers || {};
        notation = map.notation || {};
        const words = Object.keys(notation).filter(word => word.length >= 2).sort((a, b) => b.length - a.length);
        if (words.length) {
          const escaped = words.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
          notationPattern = new RegExp('(?<![A-Za-z0-9_])(?:' + escaped.join('|') + ')(?![A-Za-z0-9_])', 'gu');
        }
      } catch { /* A new or uncorrected paper can still use delimited LaTeX. */ }
    },
    render, original,
  };
})();
