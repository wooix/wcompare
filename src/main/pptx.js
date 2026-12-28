// Native .pptx text access. The work is done by resources/pptx.py, which edits the slide XML in place
// (no re-serialization), so layout, bullets, images and links of the presentation are kept.
//
// A segment is one paragraph, in slide order: ids `s<page>:<n>` for a slide and `n<page>:<n>` for its
// speaker notes. Its text is plain, except in a paragraph that mixes formats or holds fixed elements:
//   <rN>…</rN>  text in another run format (emphasis, a hyperlink, …)
//   <xN/>       an element kept as it is (a field, an equation, …)
//   newline     a line break inside the paragraph
// A translation should keep these marks; text outside them takes the paragraph's main format, and a
// dropped <xN/> is kept at the end of the paragraph.
const path = require('node:path');
const { execFile } = require('node:child_process');

const worker = path.resolve(__dirname, '../../resources/pptx.py');
const FAILED = 'PPTX 파일을 처리하지 못했습니다.';
const isPptx = file => typeof file === 'string' && path.extname(file).toLowerCase() === '.pptx';

function run(args, { signal, input = '' } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.env.WCOMPARE_PYTHON || '/usr/bin/python3', ['-I', worker, ...args], {
      signal, timeout: 10 * 60 * 1000, maxBuffer: 256 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if (error.name === 'AbortError' || error.code === 'ABORT_ERR') return reject(error);
      if (error.code === 'ENOENT') return reject(new Error('PPTX 처리를 위한 Python 3을 찾지 못했습니다.'));
      const message = String(stderr || '').trim();
      reject(new Error(message && message.length < 300 && !message.includes('Traceback') ? message : FAILED));
    });
    child.stdin?.on('error', () => {}); // the worker may exit before reading its input
    child.stdin?.end(input);
  });
}

// -> { slides, notes: { [1-based page]: text }, segments: [{ id, text }], hidden?: [1-based page] }
// `hidden` lists the slides a slide show skips, and is left out when there are none. Hidden slides
// keep their page number and their segments, so the page order is the same with or without them.
async function inspect(input, { signal } = {}) {
  if (!isPptx(input)) throw new Error('PPTX 파일만 읽을 수 있습니다.');
  let result;
  try { result = JSON.parse(await run(['inspect', path.resolve(input)], { signal })); }
  catch (error) { throw error instanceof SyntaxError ? new Error(FAILED) : error; }
  if (!Number.isInteger(result?.slides) || !Array.isArray(result.segments) || typeof result.notes !== 'object'
    || (result.hidden !== undefined && !(Array.isArray(result.hidden) && result.hidden.every(Number.isInteger)))) {
    throw new Error(FAILED);
  }
  return result;
}

// Writes a copy of `input` to the new file `output` with the given segments ({ id: text }) replaced.
// Segments without a translation keep their text. Translated speaker notes go above the original notes.
async function rewrite(input, output, translations, { signal } = {}) {
  if (!isPptx(input) || !isPptx(output)) throw new Error('PPTX 파일만 다시 쓸 수 있습니다.');
  const source = path.resolve(input);
  const target = path.resolve(output);
  if (source === target) throw new Error('원본 프레젠테이션 위에는 저장할 수 없습니다.');
  const texts = Object.fromEntries(Object.entries(translations || {}).filter(([, text]) => typeof text === 'string'));
  await run(['rewrite', source, target], { signal, input: JSON.stringify(texts) });
  return target;
}

module.exports = { inspect, rewrite };
