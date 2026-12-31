const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makePdf } = require('./makePdf');

const HELPER = path.resolve(__dirname, '../../resources/paper-helper');
const QUEUE_DEMO = path.join(HELPER, 'examples/queue-demo.json');

// 실제 Codex 대신 쓰는 실행 파일. 프롬프트로 두 가지 일을 구별한다.
//  - 해설: translation-units.json을 읽어 interpretation.json을 쓴다(calls()에 기록).
//  - 번역: 준비해 둔 PDF를 translated.pdf로 내놓는다(translations()에 기록).
const STUB = `#!${process.execPath}
const fs = require('node:fs');
let prompt = '';
process.stdin.on('data', data => prompt += data);
process.stdin.on('end', () => {
  const interpreting = prompt.includes('translation-units.json');
  fs.appendFileSync(interpreting ? process.env.EXPLANATION_LOG : process.env.TRANSLATION_LOG,
    JSON.stringify({ args: process.argv.slice(2), prompt, cwd: process.cwd() }) + '\\n');
  const mode = (interpreting ? process.env.EXPLANATION_MODE : process.env.TRANSLATION_MODE) || '';
  if (mode === 'hang') { setInterval(() => {}, 1000); return; }
  if (mode === 'error') { process.exitCode = 1; return; }
  setTimeout(() => {
    if (!interpreting) { fs.copyFileSync(process.env.TRANSLATION_FIXTURE, 'translated.pdf'); return; }
    const extra = process.env.EXPLANATION_NOTES ? JSON.parse(process.env.EXPLANATION_NOTES) : [];
    const ids = JSON.parse(fs.readFileSync('translation-units.json')).map(unit => unit.id);
    if (mode === 'reverse' && !prompt.includes('검사 실패')) ids.reverse(); // 첫 초안만 순서가 틀리다
    if (mode === 'tamper') fs.writeFileSync('translation.pdf', 'changed by the model');
    const [first, second, ...rest] = ids;
    fs.writeFileSync('interpretation.json', JSON.stringify({
      paper: { title: 'Queue demo', shortTitle: 'Queue', authors: ['Fixture'] },
      front: [],
      chapters: [
        { kind: 'main', title: process.env.EXPLANATION_TITLE || '대기열 읽기', intro: '대기열이 왜 필요한지 묻는다.', takeaways: ['대기열은 순서를 지킨다.'],
          items: [{ unit: first }, { note: '<p>Queue (대기열)는 먼저 온 것을 먼저 처리한다.</p>' }, ...extra.map(note => ({ note }))],
          sections: second ? [{ title: '대기열의 예', items: [{ unit: second }], recap: '예시로 순서를 확인했다.' }] : [] },
        ...(rest.length ? [{ kind: 'main', title: '결과 읽기', intro: '결과를 확인한다.', takeaways: ['순서가 유지된다.'],
          items: rest.map(unit => ({ unit })) }] : []),
      ],
      glossary: [{ term: 'Queue (대기열)', description: '먼저 들어온 것을 먼저 내보내는 줄', target: first }],
    }));
  }, Number((interpreting ? process.env.EXPLANATION_DELAY_MS : process.env.TRANSLATION_DELAY_MS) || 0));
});
`;

function explanationFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-explanation-'));
  const input = path.join(dir, 'paper.pdf');
  const translated = path.join(dir, 'paper.ko.pdf');
  const translation = path.join(dir, 'codex-result.pdf'); // 원문 옆에 두지 않아 번역본으로 가져가지 않는다
  fs.writeFileSync(input, makePdf(3, { lines: 20 }));
  fs.writeFileSync(translated, makePdf(3, { lines: 15 }));
  fs.copyFileSync(translated, translation);
  const stub = path.join(dir, 'codex');
  fs.writeFileSync(stub, STUB, { mode: 0o755 });
  const log = path.join(dir, 'calls.jsonl');
  const translationLog = path.join(dir, 'translations.jsonl');
  const read = file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return {
    dir, input, translated, log, cache: path.join(dir, 'cache'),
    env: { ...process.env, WCOMPARE_CODEX: stub, WCOMPARE_NODE: process.execPath,
      WCOMPARE_TRANSPAPER: path.join(dir, 'no-transpaper'), // 실수로도 실제 번역기를 부르지 않는다
      WCOMPARE_WORKSPACE_DIR: path.join(dir, 'workspace'), // 실행끼리 작업 폴더를 나눠 쓰지 않는다
      EXPLANATION_LOG: log, TRANSLATION_LOG: translationLog, TRANSLATION_FIXTURE: translation },
    calls: () => read(log), // 해설 작성만 센다
    translations: () => read(translationLog),
  };
}

// 번역본에서 뽑은 본문 단위의 예. PDF 도구가 없는 환경의 단위 테스트에서 쓴다.
function sampleUnits() {
  const unit = (page, hash, text, kind = 'text') => ({ id: `p0${page}-${hash}`, page, kind, rect: [24, 100, 280, 700],
    source: { page, html: `Source of page ${page}`, text: `Source of page ${page}` }, html: text, text });
  return [unit(1, 'aaaaaaaa', '첫 쪽의 본문입니다.'), unit(2, 'bbbbbbbb', '둘째 쪽의 본문입니다.'), unit(3, 'cccccccc', '셋째 쪽의 본문입니다.')];
}

// 예전 버전이 저장한 '웹 설명'을 만든다. 앱에는 이제 만드는 길이 없으므로 그때의 빌더를 직접 돌린다.
// 결과는 dir/<key>/current.json과 dir/<key>/<generation>/site에 놓인다.
function saveLegacyReader(input, dir, { kind = 'web', edit = paper => paper } = {}) {
  const crypto = require('node:crypto');
  const { identity } = require('../../src/main/paperExplanation');
  const id = identity(input, undefined, kind);
  const generation = crypto.randomUUID();
  const root = path.join(dir, id.key);
  const folder = path.join(root, generation);
  const site = path.join(folder, 'site');
  fs.mkdirSync(folder, { recursive: true });
  const paper = edit(JSON.parse(fs.readFileSync(QUEUE_DEMO, 'utf8')));
  const sourceUrl = `paper://${id.key}/source.pdf`;
  Object.assign(paper.paper, { id: `paper-${id.sourceHash.slice(0, 24)}`, sourceUrl, pdfUrl: sourceUrl });
  const file = path.join(folder, 'paper.json');
  fs.writeFileSync(file, JSON.stringify(paper));
  fs.writeFileSync(path.join(folder, 'source-inventory.json'), JSON.stringify(paper.sourceInventory));
  execFileSync('/usr/bin/python3', [path.join(HELPER, 'scripts/build_site.py'), '--input', file, '--output', site, '--node', process.execPath]);
  const files = {};
  const visit = prefix => {
    for (const entry of fs.readdirSync(path.join(site, prefix), { withFileTypes: true })) {
      const name = path.join(prefix, entry.name);
      if (entry.isDirectory()) visit(name);
      else files[name] = crypto.createHash('sha256').update(fs.readFileSync(path.join(site, name))).digest('hex');
    }
  };
  visit('');
  const meta = { ...id, generation, savedAt: '2026-01-02T03:04:05.000Z',
    report: JSON.parse(fs.readFileSync(path.join(site, 'build-report.json'), 'utf8')), files };
  fs.writeFileSync(path.join(root, 'current.json'), JSON.stringify(meta));
  return { ...meta, site };
}

module.exports = { explanationFixture, sampleUnits, saveLegacyReader };
