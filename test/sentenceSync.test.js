const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { makePdf } = require('./helpers/makePdf');
const { align } = require('../src/main/sentenceSync');
const { readBytes } = require('../src/main/fileService');
const { supported } = require('../src/main/pdfTranslationLinks');

test('legacy translation accepts only verifiable bilingual quotes and reuses them offline', { skip: !supported }, async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-align-legacy-'));
  const saved = process.env.WCOMPARE_CODEX;
  try {
    const source = path.join(work, 'source.pdf');
    const translation = path.join(work, 'translation.pdf');
    fs.writeFileSync(source, makePdf(2, { linkTo: 2, linkText: 'Source text.' }));
    fs.writeFileSync(translation, makePdf(2, { linkTo: 2, linkText: 'Target text.', linkX: 105, linkOffset: 202 }));
    const paper = { source, translation, document: 'translation', aiDir: path.join(work,'ai'), data: { sourceHash: readBytes(source).sha256 } };
    const bin = path.join(work, 'codex');
    process.env.WCOMPARE_CODEX = bin;
    const pair = { sourcePage: 1, translationPage: 1, source: 'Source text.', translation: 'Target text.' };
    function reply(rows) {
      fs.writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\nprintf '%s' '${JSON.stringify(rows)}'\n`, { mode: 0o755 });
    }
    const marker = { id: 'mk123', kind: 'highlight', color: '#fd0', page: 1, rects: [{ x:.345, y:.20, w:.16, h:.028 }] };
    const resolve = () => align(paper, marker, 'Target', { engine: 'codex' });
    reply([{ ...pair, source: 'A sentence missing from this PDF.' }]);
    assert.equal(await resolve(), null);
    assert.equal(fs.existsSync(path.join(paper.aiDir, 'sentence-pairs.json')), false);
    reply([pair]);
    const first = await resolve();
    assert.equal(first.original.length, 1);
    assert.ok(first.original[0].rects[0].x < .10);
    assert.ok(first.original[0].rects[0].y < .15);
    fs.unlinkSync(bin);
    assert.deepEqual(await resolve(), first);
  } finally {
    if (saved === undefined) delete process.env.WCOMPARE_CODEX; else process.env.WCOMPARE_CODEX = saved;
    fs.rmSync(work, { recursive:true, force:true });
  }
});
