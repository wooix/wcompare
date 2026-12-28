const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { convert, findSoffice, sofficeCandidates, sofficeEnv } = require('../src/main/officeConvert');

// LibreOffice 없이 검증한다: soffice 자리에 받은 인자·프로필을 기록하고 형식별 가짜 결과를 쓰는 스크립트를 둔다.
const FAKE = `#!${process.execPath}
const fs = require('fs'), path = require('path'), { fileURLToPath } = require('url');
const args = process.argv.slice(2);
const to = args[args.indexOf('--convert-to') + 1].split(':')[0];
const outdir = args[args.indexOf('--outdir') + 1], source = args[args.length - 1];
const profile = fileURLToPath(args.find(arg => arg.startsWith('-env:UserInstallation=')).slice('-env:UserInstallation='.length));
fs.writeFileSync(process.env.LOG + '.part', JSON.stringify({ args, cwd: process.cwd(),
  fontconfig: [process.env.FONTCONFIG_FILE || null, process.env.FONTCONFIG_PATH || null], source: fs.readFileSync(source, 'utf8'),
  settings: fs.readFileSync(path.join(profile, 'user', 'registrymodifications.xcu'), 'utf8') }));
fs.renameSync(process.env.LOG + '.part', process.env.LOG);
const mode = process.env.MODE;
if (mode === 'hang') setInterval(() => {}, 1000);
else if (mode === 'error') { process.stderr.write('source file could not be loaded'); process.exitCode = 1; }
else if (mode !== 'missing') {
  const body = { pdf: Buffer.from('%PDF-1.7\\nfake slides\\n%%EOF\\n'), pptx: Buffer.from('504b030400000000', 'hex'), ppt: Buffer.from('d0cf11e0a1b11ae100', 'hex') }[to];
  fs.writeFileSync(path.join(outdir, path.basename(source, path.extname(source)) + '.' + to), mode === 'bad' ? 'not a document' : body);
}
`;

function setup(mode = 'ok', { from = 'pptx', to = 'pdf' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-office-test-'));
  const input = path.join(dir, `발표 자료.${from}`), output = path.join(dir, 'result', `발표 자료.${to}`), bin = path.join(dir, 'soffice');
  fs.writeFileSync(input, 'original deck');
  fs.mkdirSync(path.dirname(output));
  fs.writeFileSync(bin, FAKE, { mode: 0o755 });
  const env = { ...process.env, WCOMPARE_SOFFICE: bin, MODE: mode, LOG: path.join(dir, 'log') };
  return { dir, input, output, env, log: () => JSON.parse(fs.readFileSync(env.LOG, 'utf8')) };
}
const cleanup = s => fs.rmSync(s.dir, { recursive: true, force: true });

test('PowerPoint becomes a PDF at the exact output path through a headless, isolated LibreOffice profile', async () => {
  const s = setup();
  try {
    const result = await convert(s.input, s.output, { env: s.env });
    const log = s.log();
    assert.equal(result.output, s.output);
    assert.ok(fs.readFileSync(s.output, 'utf8').startsWith('%PDF-'));
    assert.deepEqual(fs.readdirSync(path.dirname(s.output)), [path.basename(s.output)]);
    assert.equal(fs.readFileSync(s.input, 'utf8'), 'original deck');
    assert.deepEqual(fs.readdirSync(s.dir).map(name => name.normalize('NFC')).sort(), [path.basename(s.input), 'log', 'result', 'soffice'].sort());

    for (const flag of ['--headless', '--invisible', '--norestore', '--nolockcheck']) assert.ok(log.args.includes(flag), flag);
    const filter = log.args[log.args.indexOf('--convert-to') + 1];
    assert.ok(filter.startsWith('pdf:impress_pdf_Export:'));
    assert.deepEqual(JSON.parse(filter.slice('pdf:impress_pdf_Export:'.length)), { ExportHiddenSlides: { type: 'boolean', value: 'true' } });
    assert.equal(log.source, 'original deck');
    assert.match(log.settings, /MacroSecurityLevel[^\n]*<value>3<\/value>/);
    assert.match(log.settings, /DisableMacrosExecution[^\n]*<value>true<\/value>/);
    assert.match(log.settings, /BlockUntrustedRefererLinks[^\n]*<value>true<\/value>/);
    assert.match(log.settings, /AutoCheckEnabled[^\n]*<value>false<\/value>/);
    // 프로필·입력 사본·출력은 모두 작업마다 새로 만든 임시 폴더 안에 있고, 끝나면 폴더째 사라진다.
    const profile = log.args[0].slice('-env:UserInstallation=file://'.length);
    assert.ok(decodeURI(profile).startsWith(log.cwd + path.sep));
    assert.ok(log.args.at(-1).startsWith(log.cwd + path.sep));
    assert.ok(!log.args.at(-1).includes('발표'));
    assert.ok(!fs.existsSync(log.cwd));
  } finally { cleanup(s); }
});

for (const [from, to, filter, magic] of [
  ['ppt', 'pptx', 'pptx:Impress MS PowerPoint 2007 XML', '504b0304'],
  ['pptx', 'ppt', 'ppt:MS PowerPoint 97', 'd0cf11e0a1b11ae1'],
  ['PPT', 'PDF', null, Buffer.from('%PDF-').toString('hex')],
]) test(`${from} converts to ${to} with the matching export filter`, async () => {
  const s = setup('ok', { from, to });
  try {
    await convert(s.input, s.output, { env: s.env });
    const args = s.log().args;
    if (filter) assert.equal(args[args.indexOf('--convert-to') + 1], filter);
    assert.ok(args.at(-1).endsWith(`source.${from.toLowerCase()}`));
    assert.ok(fs.readFileSync(s.output).toString('hex').startsWith(magic));
  } finally { cleanup(s); }
});

for (const [mode, message] of [['error', /변환 실패 \(exit 1\)[\s\S]*could not be loaded/], ['missing', /만들지 않았습니다/], ['bad', /완성되지 않았습니다/]])
  test(`LibreOffice ${mode}: reject, keep the previous output and clean up`, async () => {
    const s = setup(mode);
    try {
      fs.writeFileSync(s.output, 'existing result');
      await assert.rejects(convert(s.input, s.output, { env: s.env }), message);
      assert.equal(fs.readFileSync(s.output, 'utf8'), 'existing result');
      assert.deepEqual(fs.readdirSync(path.dirname(s.output)), [path.basename(s.output)]);
      assert.ok(!fs.existsSync(s.log().cwd));
    } finally { cleanup(s); }
  });

test('abort and timeout stop LibreOffice, keep the previous output and clean up', async () => {
  for (const cancel of [true, false]) {
    const s = setup('hang');
    try {
      fs.writeFileSync(s.output, 'existing result');
      const controller = new AbortController();
      const job = convert(s.input, s.output, { env: s.env, signal: controller.signal, timeoutMs: cancel ? 30000 : 1500, killGraceMs: 200 });
      const check = assert.rejects(job, cancel ? { name: 'AbortError', message: /취소/ } : /시간이 초과/);
      // 가짜 soffice가 실제로 뜬 뒤(로그를 쓴 뒤)에 취소해, 실행 중인 프로세스를 끝내는 경로를 확인한다.
      if (cancel) (function abortWhenRunning() {
        if (fs.existsSync(s.env.LOG)) controller.abort(); else setTimeout(abortWhenRunning, 20);
      })();
      await check;
      assert.equal(fs.readFileSync(s.output, 'utf8'), 'existing result');
      assert.ok(!fs.existsSync(s.log().cwd));
    } finally { cleanup(s); }
  }
});

test('an already aborted signal never launches LibreOffice', async () => {
  const s = setup();
  try {
    await assert.rejects(convert(s.input, s.output, { env: s.env, signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.ok(!fs.existsSync(s.env.LOG));
    assert.ok(!fs.existsSync(s.output));
  } finally { cleanup(s); }
});

test('unsupported inputs and outputs are rejected before LibreOffice runs', async () => {
  const s = setup();
  try {
    await assert.rejects(convert(path.join(s.dir, 'paper.pdf'), s.output, { env: s.env }), /PowerPoint 파일/);
    await assert.rejects(convert(s.input, path.join(s.dir, 'out.docx'), { env: s.env }), /지원하지 않는/);
    await assert.rejects(convert(s.input, s.input, { env: s.env }), /경로가 같습니다/);
    await assert.rejects(convert(path.join(s.dir, 'none.pptx'), s.output, { env: s.env }), /찾지 못했습니다: none\.pptx/);
    assert.ok(!fs.existsSync(s.env.LOG));
  } finally { cleanup(s); }
});

test('a missing LibreOffice is explained in Korean with how to fix it', async () => {
  const s = setup();
  try {
    const empty = { HOME: path.join(s.dir, 'home'), PATH: path.join(s.dir, 'bin') };
    assert.equal(findSoffice(empty, 'linux'), null);
    await assert.rejects(convert(s.input, s.output, { env: { ...empty, WCOMPARE_SOFFICE: path.join(s.dir, 'gone') } }),
      { code: 'SOFFICE_MISSING', message: /WCOMPARE_SOFFICE로 지정한 LibreOffice[\s\S]*gone/ });
    if (!findSoffice(empty)) await assert.rejects(convert(s.input, s.output, { env: empty }),
      { code: 'SOFFICE_MISSING', message: /LibreOffice를 찾지 못했습니다[\s\S]*libreoffice\.org[\s\S]*WCOMPARE_SOFFICE/ });
    assert.ok(!fs.existsSync(s.output));
  } finally { cleanup(s); }
});

test('a macOS app-bundle soffice is launched with the bundled fontconfig so Korean text renders', async () => {
  const s = setup();
  try {
    // Codex 런타임과 같은 배치: …/LibreOfficeDev.app/Contents/MacOS/soffice + Contents/Resources/fontconfig/fonts.conf
    const contents = path.join(fs.realpathSync(s.dir), 'libreoffice', 'LibreOfficeDev.app', 'Contents');
    const bin = path.join(contents, 'MacOS', 'soffice'), fontconfig = path.join(contents, 'Resources', 'fontconfig');
    const file = path.join(fontconfig, 'fonts.conf');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, FAKE, { mode: 0o755 });
    const base = { HOME: s.dir, PATH: '/usr/bin' };

    assert.equal(sofficeEnv(bin, base, 'darwin'), base); // 번들에 fonts.conf가 없으면 그대로
    fs.mkdirSync(fontconfig, { recursive: true });
    fs.writeFileSync(file, '<fontconfig/>');
    assert.deepEqual(sofficeEnv(bin, base, 'darwin'), { ...base, FONTCONFIG_FILE: file, FONTCONFIG_PATH: fontconfig });
    assert.deepEqual(base, { HOME: s.dir, PATH: '/usr/bin' }); // 받은 env 객체는 바꾸지 않는다

    // 심볼릭 링크로 가리킨 실행 파일도 실제 위치 기준으로 찾는다.
    const link = path.join(s.dir, 'soffice-link');
    fs.symlinkSync(bin, link);
    assert.equal(sofficeEnv(link, base, 'darwin').FONTCONFIG_FILE, file);

    // 다른 플랫폼, 사용자가 직접 지정한 값, 없는 실행 파일은 건드리지 않는다.
    assert.equal(sofficeEnv(bin, base, 'linux'), base);
    for (const own of [{ FONTCONFIG_FILE: '/my/fonts.conf' }, { FONTCONFIG_PATH: '/my/fontconfig' }]) {
      const env = { ...base, ...own };
      assert.equal(sofficeEnv(bin, env, 'darwin'), env);
    }
    assert.equal(sofficeEnv(path.join(s.dir, 'gone'), base, 'darwin'), base);

    // 실제 변환 실행에도 전달된다(macOS에서만). 부모 프로세스의 환경은 그대로다.
    const { FONTCONFIG_FILE, FONTCONFIG_PATH, ...clean } = s.env;
    const before = [process.env.FONTCONFIG_FILE, process.env.FONTCONFIG_PATH];
    await convert(s.input, s.output, { env: { ...clean, WCOMPARE_SOFFICE: bin } });
    assert.deepEqual(s.log().fontconfig, process.platform === 'darwin' ? [file, fontconfig] : [null, null]);
    assert.deepEqual([process.env.FONTCONFIG_FILE, process.env.FONTCONFIG_PATH], before);
    fs.rmSync(s.env.LOG);
    await convert(s.input, s.output, { env: { ...clean, WCOMPARE_SOFFICE: bin, FONTCONFIG_FILE: '/my/fonts.conf' } });
    assert.deepEqual(s.log().fontconfig, ['/my/fonts.conf', null]);
  } finally { cleanup(s); }
});

test('macOS looks in /Applications, the wcompare support folder and the Codex runtime, in that order', () => {
  const s = setup();
  try {
    const home = path.join(s.dir, 'home'), env = { HOME: home, PATH: '' };
    assert.deepEqual(sofficeCandidates(env, 'darwin'), [
      '/Applications/LibreOffice.app/Contents/MacOS/soffice',
      path.join(home, 'Library/Application Support/wcompare/LibreOffice.app/Contents/MacOS/soffice'),
      path.join(home, '.cache/codex-runtimes/codex-primary-runtime/dependencies/native/libreoffice-headless/libreoffice/LibreOfficeDev.app/Contents/MacOS/soffice'),
    ]);
    assert.deepEqual(sofficeCandidates({ HOME: home, PATH: '/opt/bin' }, 'linux'), ['/opt/bin/soffice', '/opt/bin/libreoffice']);

    const own = sofficeCandidates(env, 'darwin')[1];
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, '', { mode: 0o644 });
    assert.notEqual(findSoffice(env, 'darwin'), own);
    fs.chmodSync(own, 0o755);
    if (!fs.existsSync('/Applications/LibreOffice.app/Contents/MacOS/soffice')) assert.equal(findSoffice(env, 'darwin'), own);
    assert.equal(findSoffice({ ...env, WCOMPARE_SOFFICE: s.env.WCOMPARE_SOFFICE }, 'darwin'), s.env.WCOMPARE_SOFFICE);
  } finally { cleanup(s); }
});
