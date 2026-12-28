const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const links = require('../src/main/pdfTranslationLinks');
const { readBytes } = require('../src/main/fileService');

test('opening an existing translation restores hierarchy and selective bold, retaining links and sentence cache', { skip: !links.supported }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-type-test-'));
  try {
    const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PYTHONPATH: [
      path.resolve(__dirname,'../dist/pdf-links'), path.resolve(__dirname,'../resources/pdf-links'),
    ].join(path.delimiter) };
    const python = process.env.WCOMPARE_PYTHON || '/usr/bin/python3';
    execFileSync(python, [path.join(__dirname,'helpers/typographyFixture.py'),root], { env });
    const source = path.join(root,'source.pdf'), translation = path.join(root,'translation.pdf');
    const sourceHash = readBytes(source).sha256, inputHash = readBytes(translation).sha256;
    const paper = { source, translation, data: { sourceHash }, aiDir: path.join(root,'ai') };
    const pairs = [{ page:1,source:'Architecture',translation:'구조' }];
    links.writeJson(path.join(paper.aiDir,'translation-typography.json'),{ sourceHash, outputHash:inputHash, pairs });
    links.writeJson(path.join(paper.aiDir,'sentence-pairs.json'),{ sourceHash, outputHash:inputHash, pairs:[] });
    links.saveReport(paper,{ version:1,sourceHash,inputHash,outputHash:inputHash,moved:3 });
    const report = await links.ensureStoredLinks(paper);
    assert.equal(report.moved,3);
    assert.equal(report.typography.headings,1);
    assert.equal(report.typography.emphasisRuns,3);
    assert.equal(report.typography.spacedLabels,1);
    const script = [
      'import sys,json,typography as t',
      'doc=t.pdfium.PdfDocument(sys.argv[1])',
      'page=doc[0]',
      'text=t.Page(page)',
      'print(json.dumps([[round(text.run(m[0]).size,1),all(text.run(c).bold for c in m)] for label in ["2 배경","구조","ALiBi","We use a decoder"] for m in text.spans(label)]))',
    ].join('\n');
    const styles = JSON.parse(execFileSync(python,['-c',script,translation],{ env,encoding:'utf8' }));
    assert.deepEqual(styles, [[14,true],[10,true],[10,true],[10,false],[10,false]]);
    const geometryCheck = [
      'import ctypes, sys, json, typography as t',
      'doc=t.pdfium.PdfDocument(sys.argv[1])',
      'page=doc[0]',
      'text=t.Page(page)',
      'heading=text.spans("구조")[0]',
      'following=text.spans("We use a decoder")[0]',
      'width=ctypes.c_float()',
      't.raw.FPDFPageObj_GetStrokeWidth(heading[0].obj,ctypes.byref(width))',
      'link=t.PdfReader(sys.argv[1]).pages[0]["/Annots"][0].get_object()',
      'print(json.dumps([following[0].rect[0]-heading[-1].rect[2],width.value,float(link["/Rect"][0]),str(link["/A"]["/URI"])]))',
    ].join('\n');
    const [gap, stroke, linkStart, uri] = JSON.parse(execFileSync(python,
      ['-c',geometryCheck,translation],{ env,encoding:'utf8' }));
    assert.ok(gap >= 9);
    assert.ok(stroke >= 0.68);
    assert.ok(linkStart > 43);
    assert.equal(uri,'https://example.com/');
    assert.equal(links.readJson(path.join(paper.aiDir,'sentence-pairs.json')).outputHash,report.outputHash);
    assert.equal(readBytes(source).sha256,sourceHash);
    assert.equal(readBytes(path.join(paper.aiDir,'translation-history',inputHash+'.pdf')).sha256,inputHash);
    assert.deepEqual(await links.ensureStoredLinks(paper),report);
  } finally { fs.rmSync(root,{ recursive:true, force:true }); }
});
