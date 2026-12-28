// PowerPoint 파일을 LibreOffice(soffice)로 PDF·PPTX·PPT로 변환한다. electron 미의존(순수 node).
// PowerPoint 앱 자동화는 쓰지 않는다. 변환마다 임시 폴더에 새 프로필을 만들어 창 없이 실행하므로
// 사용자의 LibreOffice 설정·잠금 파일·다른 변환 작업과 섞이지 않고, 원본 폴더에는 아무것도 남기지 않는다.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024 * 1024;
const INPUTS = new Set(['pptx', 'ppt']);
const ZIP = Buffer.from('504b0304', 'hex');
const OLE = Buffer.from('d0cf11e0a1b11ae1', 'hex');
// 숨긴 슬라이드도 PDF로 내보내야 PDF 쪽 번호가 PPTX의 슬라이드 순번(발표자 노트·번역 대응)과 일치한다.
const FORMATS = {
  pdf: {
    filter: 'impress_pdf_Export:' + JSON.stringify({ ExportHiddenSlides: { type: 'boolean', value: 'true' } }),
    valid: (head, tail) => head.includes('%PDF-') && tail.includes('%%EOF'),
  },
  pptx: { filter: 'Impress MS PowerPoint 2007 XML', valid: head => head.subarray(0, ZIP.length).equals(ZIP) },
  ppt: { filter: 'MS PowerPoint 97', valid: head => head.subarray(0, OLE.length).equals(OLE) },
};

// 새 프로필에 미리 써 두는 설정: 매크로 보안 "매우 높음"+실행 차단, 신뢰하지 않는 외부 링크 차단, 온라인 업데이트 확인 끔.
const PROFILE_SETTINGS = [
  ['/org.openoffice.Office.Common/Security/Scripting', 'MacroSecurityLevel', 3],
  ['/org.openoffice.Office.Common/Security/Scripting', 'DisableMacrosExecution', true],
  ['/org.openoffice.Office.Common/Security/Scripting', 'BlockUntrustedRefererLinks', true],
  ["/org.openoffice.Office.Jobs/Jobs/org.openoffice.Office.Jobs:Job['UpdateCheck']/Arguments", 'AutoCheckEnabled', false],
];
const PROFILE_XML = '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n' +
  PROFILE_SETTINGS.map(([item, name, value]) =>
    `<item oor:path="${item}"><prop oor:name="${name}" oor:op="fuse"><value>${value}</value></prop></item>\n`).join('') +
  '</oor:items>\n';

const extension = file => path.extname(file).slice(1).toLowerCase();

function sofficeCandidates(env = process.env, platform = process.platform) {
  const home = env.HOME || os.homedir();
  const mac = platform !== 'darwin' ? [] : [
    '/Applications/LibreOffice.app',
    path.join(home, 'Library/Application Support/wcompare/LibreOffice.app'),
    path.join(home, '.cache/codex-runtimes/codex-primary-runtime/dependencies/native/libreoffice-headless/libreoffice/LibreOfficeDev.app'),
  ].map(app => path.join(app, 'Contents/MacOS/soffice'));
  const onPath = (env.PATH || '').split(path.delimiter).filter(Boolean)
    .flatMap(dir => ['soffice', 'libreoffice'].map(name => path.join(dir, name)));
  return [...mac, ...onPath];
}

function executable(file) {
  try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
}

// WCOMPARE_SOFFICE를 지정했으면 그 경로만 쓴다(없으면 다른 설치본으로 몰래 넘어가지 않고 실패한다).
function findSoffice(env = process.env, platform = process.platform) {
  const candidates = env.WCOMPARE_SOFFICE ? [env.WCOMPARE_SOFFICE] : sofficeCandidates(env, platform);
  return candidates.find(executable) || null;
}

// macOS 앱 번들 안의 soffice는 번들에 든 fontconfig 설정을 스스로 찾지 못해 한글이 모든 슬라이드에서 보이지 않게 렌더링된다.
// 실행 파일의 실제 위치(심볼릭 링크 해제) 기준 ../Resources/fontconfig/fonts.conf가 있으면 이 실행에만 그 설정을 지정한다.
// 사용자가 FONTCONFIG_FILE·FONTCONFIG_PATH 중 하나라도 직접 지정했으면 건드리지 않는다.
function sofficeEnv(bin, env = process.env, platform = process.platform) {
  if (platform !== 'darwin' || env.FONTCONFIG_FILE || env.FONTCONFIG_PATH) return env;
  let dir;
  try { dir = path.dirname(fs.realpathSync(bin)); } catch { return env; }
  const fontconfig = path.resolve(dir, '..', 'Resources', 'fontconfig');
  const file = path.join(fontconfig, 'fonts.conf');
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return env;
  return { ...env, FONTCONFIG_FILE: file, FONTCONFIG_PATH: fontconfig };
}

function fail(message, code) {
  const error = new Error(message);
  if (code) error.code = code;
  return error;
}
function aborted() {
  const error = fail('문서 변환이 취소되었습니다.', 'ABORT_ERR');
  error.name = 'AbortError';
  return error;
}
function missingSoffice(env) {
  return fail(env.WCOMPARE_SOFFICE
    ? `WCOMPARE_SOFFICE로 지정한 LibreOffice를 실행할 수 없습니다: ${env.WCOMPARE_SOFFICE}`
    : 'LibreOffice를 찾지 못했습니다. PowerPoint 파일을 열거나 변환하려면 LibreOffice가 필요합니다. ' +
      'https://www.libreoffice.org/download 에서 받아 응용 프로그램(/Applications) 폴더에 설치한 뒤 다시 시도하세요. ' +
      '다른 위치에 설치했다면 환경 변수 WCOMPARE_SOFFICE에 soffice 실행 파일 경로를 지정하세요.', 'SOFFICE_MISSING');
}

// soffice를 자기 프로세스 그룹으로 띄워, 취소·시간 초과 때 자식(soffice.bin 등)까지 함께 끝낸다.
function runSoffice(bin, args, { cwd, env, signal, timeoutMs, killGraceMs }) {
  return new Promise((resolve, reject) => {
    let stopped = null, tail = '', killTimer;
    const child = spawn(bin, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = sig => {
      if (!child.pid) return;
      try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
    };
    const stop = error => {
      if (stopped) return;
      stopped = error;
      kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), killGraceMs);
    };
    const onAbort = () => stop(aborted());
    const timer = setTimeout(() => stop(fail('LibreOffice 변환 시간이 초과되었습니다.', 'ETIMEDOUT')), timeoutMs);
    const settle = () => {
      clearTimeout(timer); clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    const collect = chunk => { tail = (tail + chunk.toString()).slice(-4000); };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    child.on('error', error => { settle(); reject(stopped || fail(`LibreOffice 실행 실패 (${error.code || 'spawn'})`)); });
    child.on('close', code => {
      settle();
      if (stopped) { kill('SIGKILL'); reject(stopped); }
      else if (code !== 0) reject(fail(`LibreOffice 변환 실패 (exit ${code})\n${tail.slice(-1800)}`.trim()));
      else resolve(tail);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

// 결과 전체를 읽지 않고 앞·뒤 일부만 읽어 형식 서명을 확인한다.
function checkResult(file, format, log) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) throw fail(('LibreOffice가 결과 파일을 만들지 않았습니다.\n' + log.slice(-1200)).trim());
  if (!stat.isFile() || stat.size < 8 || stat.size > MAX_OUTPUT_BYTES) throw fail('LibreOffice 변환 결과가 유효한 파일이 아닙니다.');
  const fd = fs.openSync(file, 'r');
  try {
    const read = (length, position) => {
      const buffer = Buffer.alloc(Math.min(length, stat.size));
      return buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, Math.max(0, position)));
    };
    if (!format.valid(read(1024, 0), read(2048, stat.size - 2048))) throw fail('LibreOffice 변환 결과가 완성되지 않았습니다.');
  } finally { fs.closeSync(fd); }
}

// input(.pptx/.ppt)을 output의 확장자(.pdf/.pptx/.ppt) 형식으로 변환해 정확히 output 경로에 쓴다.
// 실패·취소 때는 이미 있던 output을 건드리지 않는다.
async function convert(input, output, { signal, env = process.env, timeoutMs = 10 * 60 * 1000, killGraceMs = 3000 } = {}) {
  const source = path.resolve(input), target = path.resolve(output);
  const from = extension(source), to = extension(target), format = FORMATS[to];
  if (!INPUTS.has(from)) throw fail('PowerPoint 파일(.pptx, .ppt)만 변환할 수 있습니다.');
  if (!format) throw fail(`지원하지 않는 변환 형식입니다: ${path.extname(target) || path.basename(target)}`);
  if (source === target) throw fail('원본과 출력 경로가 같습니다.');
  if (signal?.aborted) throw aborted();
  if (!fs.statSync(source, { throwIfNoEntry: false })?.isFile()) throw fail(`변환할 파일을 찾지 못했습니다: ${path.basename(source)}`);
  const bin = findSoffice(env);
  if (!bin) throw missingSoffice(env);

  // realpath: macOS의 /var → /private/var 링크를 풀어, 프로필 URL과 soffice가 보는 실제 경로를 일치시킨다.
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wcompare-office-')));
  const staging = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    const profile = path.join(work, 'profile'), out = path.join(work, 'out');
    const copy = path.join(work, 'in', `source.${from}`);
    for (const dir of [path.join(profile, 'user'), out, path.dirname(copy)]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(profile, 'user', 'registrymodifications.xcu'), PROFILE_XML);
    fs.copyFileSync(source, copy);
    const log = await runSoffice(bin, [
      `-env:UserInstallation=${pathToFileURL(profile).href}`,
      '--headless', '--invisible', '--norestore', '--nologo', '--nodefault', '--nolockcheck', '--nofirststartwizard',
      '--convert-to', `${to}:${format.filter}`, '--outdir', out, copy,
    ], { cwd: work, env: sofficeEnv(bin, env), signal, timeoutMs, killGraceMs });
    const result = path.join(out, `source.${to}`);
    checkResult(result, format, log);
    if (signal?.aborted) throw aborted();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(result, staging, fs.constants.COPYFILE_EXCL);
    fs.renameSync(staging, target);
    return { output: target };
  } finally {
    fs.rmSync(staging, { force: true });
    fs.rmSync(work, { recursive: true, force: true });
  }
}

module.exports = { convert, findSoffice, sofficeCandidates, sofficeEnv };
