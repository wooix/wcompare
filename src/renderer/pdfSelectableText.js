function compact(text) {
  return text.normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '');
}

function isOccluded(item, rows) {
  const transform = item.transform;
  if (!transform || transform[1] || transform[2] || !item.str?.trim()) return false;
  const text = compact(item.str);
  // A nearby period or isolated letter may also belong to the visible
  // translation. Require a full text match on the same PDF baseline.
  if (text.length < 2) return false;
  const x = transform[4], y = transform[5];
  // A reused run can start with a separately drawn punctuation mark.
  const startTolerance = /^[^\p{L}\p{N}]/u.test(item.str.trimStart())
    ? Math.max(0.9, Math.abs(transform[0]) * 0.45) : 0.9;
  for (const [baseline, chars] of rows) {
    if (Math.abs(baseline - y) > 0.22) continue;
    const end = x + item.width;
    const match = chars.filter(([left]) => left >= x - 0.15 && left < end - 0.12);
    if (match.length && Math.abs(match[0][0] - x) < startTolerance
      && compact(match.map(([, char]) => char).join('')) === text) return true;
  }
  return false;
}

export function excludeOccludedText(doc, { path, sha256 }) {
  const getPage = doc.getPage.bind(doc);
  const patched = new WeakSet();
  doc.getPage = async number => {
    const page = await getPage(number);
    if (patched.has(page)) return page;
    patched.add(page);
    let rowsPromise;
    const streamText = page.streamTextContent.bind(page);
    // Both the displayed text layer and PDF.js search consume this stream.
    // Rendering operators and annotation destinations are kept in the PDF.
    page.streamTextContent = params => {
      rowsPromise ??= window.wcompare.occludedPdfText(path, sha256, number).catch(() => []);
      return streamText(params).pipeThrough(new TransformStream({
        async transform(chunk, output) {
          const rows = await rowsPromise;
          if (!rows.length) { output.enqueue(chunk); return; }
          const hidden = chunk.items.map(item => isOccluded(item, rows));
          const items = chunk.items.filter((item, index) => !hidden[index] && !(
            item.str === ' ' && hidden[index - 1] && hidden[index + 1]
          ));
          output.enqueue({ ...chunk, items });
        },
      }));
    };
    return page;
  };
}
