// scripts/pack-mac.mjs — 의존성 없는 로컬 개발용 macOS .app 어셈블러.
// 프리빌트 node_modules/electron/dist/Electron.app 을 복제 → 실행 파일 rename →
// 앱 소스(src/main, src/preload, dist, package.json) 주입 → Info.plist 패치 → 서명.
// 서명은 기본 ad-hoc, WCOMPARE_SIGN_IDENTITY 를 주면 그 로컬 ID로 서명(5단계 참고). 공증/dmg 없음. 런타임 외부 npm 의존성이 없어(esbuild가 dist에 인라인) node_modules는 넣지 않는다.
import { execFileSync } from 'node:child_process';
import { cpSync, rmSync, renameSync, mkdirSync, mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');
const APP_NAME = pkg.name;            // wcompare → wcompare.app
const BUNDLE_ID = 'com.wooix.wcompare';

const ROOT = path.resolve('.');
const electronBin = require('electron');                          // .../dist/Electron.app/Contents/MacOS/Electron
const electronApp = path.resolve(electronBin, '..', '..', '..');  // .../dist/Electron.app
const OUT = path.resolve(process.env.WCOMPARE_PACKAGE_DIR || path.join(ROOT, 'release'));
const APP = path.join(OUT, `${APP_NAME}.app`);

// 1) 클린 후 Electron.app 복제 (번들 구조/심링크 보존 위해 ditto 사용)
rmSync(APP, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
execFileSync('ditto', [electronApp, APP]);

const CONTENTS = path.join(APP, 'Contents');
const MACOS = path.join(CONTENTS, 'MacOS');
const RES = path.join(CONTENTS, 'Resources');

// 2) 실행 파일 rename: Electron → wcompare
renameSync(path.join(MACOS, 'Electron'), path.join(MACOS, APP_NAME));

// 3) 기본 placeholder 제거 + 앱 소스 주입 (Resources/app/ 이 default_app.asar보다 우선 로드됨)
rmSync(path.join(RES, 'default_app.asar'), { force: true });
const APPDIR = path.join(RES, 'app');
mkdirSync(APPDIR, { recursive: true });
cpSync(path.join(ROOT, 'package.json'), path.join(APPDIR, 'package.json'));
const skip = (s) =>
  /\.map$/.test(s) ||
  /dist\/(demo|demo-pdf|spike|spike-pdf)\.png$/.test(s);
// src/ 전체 복사 — 메인 프로세스의 require 그래프(src/main → src/shared 등)가 번들 안에서 모두 해소되도록.
// (src/renderer 소스는 런타임 미사용이지만 KB 단위라 함께 복사: 누락 리스크 제거가 우선)
// 사전은 외부 앱(ShortcutDictionary)에 위임하므로 번들에 사전 데이터(assets)는 넣지 않는다.
for (const d of ['src', 'dist', 'resources']) {
  cpSync(path.join(ROOT, d), path.join(APPDIR, d), { recursive: true, filter: (s) => !skip(s) });
}

// 3.5) 앱 아이콘: resources/wcompare-icon.png → Resources/wcompare.icns (sips + iconutil, 서명 전).
//      원본은 1254² 투명 여백 안에 타일(x155..1078, y180..1080)이 있어, 중심 (620,630)의
//      1110px 정사각형으로 잘라 여백을 정규화한 뒤 16~512@2x로 줄인다.
const ICON_SRC = path.join(ROOT, 'resources', 'wcompare-icon.png');
const ICON_FILE = `${APP_NAME}.icns`;
{
  const tmp = mkdtempSync(path.join(tmpdir(), 'wcompare-icon-'));
  try {
    const CROP = 1110, CX = 620, CY = 630;
    const cropped = path.join(tmp, 'cropped.png');
    const iconset = path.join(tmp, 'icon.iconset');
    mkdirSync(iconset);
    const sips = (args) => execFileSync('sips', args, { stdio: ['ignore', 'ignore', 'inherit'] });
    // --cropOffset 은 좌상단 기준 (Y, X)
    sips(['-c', String(CROP), String(CROP), '--cropOffset', String(CY - CROP / 2), String(CX - CROP / 2),
      ICON_SRC, '--out', cropped]);
    for (const base of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const px = String(base * scale);
        const name = `icon_${base}x${base}${scale === 2 ? '@2x' : ''}.png`;
        sips(['-s', 'format', 'png', '-z', px, px, cropped, '--out', path.join(iconset, name)]);
      }
    }
    execFileSync('iconutil', ['-c', 'icns', iconset, '-o', path.join(RES, ICON_FILE)], { stdio: 'inherit' });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  rmSync(path.join(RES, 'electron.icns'), { force: true });
  // 헤더 브랜드 이미지(app://bundle/wcompare-icon.png)가 dist 빌드 시점과 무관하게 항상 들어가도록.
  mkdirSync(path.join(APPDIR, 'dist', 'renderer'), { recursive: true });
  cpSync(ICON_SRC, path.join(APPDIR, 'dist', 'renderer', 'wcompare-icon.png'));
}

// 4) Info.plist 패치
const plist = path.join(CONTENTS, 'Info.plist');
const set = (k, v) => execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${k} ${v}`, plist]);
set('CFBundleIconFile', ICON_FILE);
set('CFBundleExecutable', APP_NAME);
set('CFBundleName', APP_NAME);
set('CFBundleDisplayName', APP_NAME);
set('CFBundleIdentifier', BUNDLE_ID);
set('CFBundleShortVersionString', pkg.version);
set('CFBundleVersion', pkg.version);

// PDF를 이 앱으로 열 수 있다고 선언한다. 이 선언이 없으면 Finder의 "다음으로 열기" 목록에
// wcompare가 아예 나타나지 않아, 사용자가 기본 앱으로 고르는 것 자체가 불가능하다.
//  - CFBundleTypeRole=Viewer: 읽기 전용으로 다룬다(원본을 고쳐 쓰지 않는다는 사실 그대로).
//  - LSHandlerRank=Default: "기본 앱이 될 만하다"는 선언일 뿐 강제하지 않는다. Preview를
//    밀어내지 않으며, 최종 선택은 언제나 사용자 몫이다.
//  - UTI와 확장자를 함께 적는다: 서명 없는 PDF 등 UTI 판정이 흔들리는 경우의 보험.
// Set은 없는 키에 실패하므로 Add를 쓴다. 재빌드에서 중복되지 않게 먼저 지운다.
const plb = (cmd) => execFileSync('/usr/libexec/PlistBuddy', ['-c', cmd, plist]);
try { plb('Delete :CFBundleDocumentTypes'); } catch { /* 첫 빌드에는 없다 */ }
const bundleType = `${BUNDLE_ID}.project-bundle`;
for (const cmd of [
  'Add :CFBundleDocumentTypes array',
  'Add :CFBundleDocumentTypes:0 dict',
  'Add :CFBundleDocumentTypes:0:CFBundleTypeName string PDF Document',
  'Add :CFBundleDocumentTypes:0:CFBundleTypeRole string Viewer',
  'Add :CFBundleDocumentTypes:0:LSHandlerRank string Default',
  'Add :CFBundleDocumentTypes:0:LSItemContentTypes array',
  'Add :CFBundleDocumentTypes:0:LSItemContentTypes:0 string com.adobe.pdf',
  'Add :CFBundleDocumentTypes:0:CFBundleTypeExtensions array',
  'Add :CFBundleDocumentTypes:0:CFBundleTypeExtensions:0 string pdf',
  'Add :CFBundleDocumentTypes:1 dict',
  'Add :CFBundleDocumentTypes:1:CFBundleTypeName string wcompare Project Bundle',
  'Add :CFBundleDocumentTypes:1:CFBundleTypeRole string Viewer',
  'Add :CFBundleDocumentTypes:1:LSHandlerRank string Owner',
  'Add :CFBundleDocumentTypes:1:LSItemContentTypes array',
  `Add :CFBundleDocumentTypes:1:LSItemContentTypes:0 string ${bundleType}`,
  // PowerPoint(.pptx·.ppt)도 "다음으로 열기"에 나타나게 한다. LSHandlerRank=Alternate: 열 수는 있지만
  // 기본 앱 후보로 나서지 않는다 — Keynote·PowerPoint의 연결을 가로채지 않는다. UTI는 시스템이 이미
  // 선언한 것을 가리킬 뿐이라 UTImportedTypeDeclarations는 두지 않는다.
  'Add :CFBundleDocumentTypes:2 dict',
  'Add :CFBundleDocumentTypes:2:CFBundleTypeName string PowerPoint Presentation',
  'Add :CFBundleDocumentTypes:2:CFBundleTypeRole string Viewer',
  'Add :CFBundleDocumentTypes:2:LSHandlerRank string Alternate',
  'Add :CFBundleDocumentTypes:2:LSItemContentTypes array',
  'Add :CFBundleDocumentTypes:2:LSItemContentTypes:0 string org.openxmlformats.presentationml.presentation',
  'Add :CFBundleDocumentTypes:2:LSItemContentTypes:1 string com.microsoft.powerpoint.ppt',
  'Add :CFBundleDocumentTypes:2:CFBundleTypeExtensions array',
  'Add :CFBundleDocumentTypes:2:CFBundleTypeExtensions:0 string pptx',
  'Add :CFBundleDocumentTypes:2:CFBundleTypeExtensions:1 string ppt',
  'Add :UTExportedTypeDeclarations array',
  'Add :UTExportedTypeDeclarations:0 dict',
  `Add :UTExportedTypeDeclarations:0:UTTypeIdentifier string ${bundleType}`,
  'Add :UTExportedTypeDeclarations:0:UTTypeDescription string wcompare Project Bundle',
  'Add :UTExportedTypeDeclarations:0:UTTypeConformsTo array',
  'Add :UTExportedTypeDeclarations:0:UTTypeConformsTo:0 string public.data',
  'Add :UTExportedTypeDeclarations:0:UTTypeConformsTo:1 string public.content',
  'Add :UTExportedTypeDeclarations:0:UTTypeTagSpecification dict',
  'Add :UTExportedTypeDeclarations:0:UTTypeTagSpecification:public.filename-extension array',
  'Add :UTExportedTypeDeclarations:0:UTTypeTagSpecification:public.filename-extension:0 string wcbundle',
]) plb(cmd);

// Apple Events 사용 사유. 이 문자열이 없으면 macOS가 Chrome 자동화 동의 창을 띄우지 않고
// 요청을 조용히 거부한다(-1743). Set은 없는 키에 실패하므로 지우고 Add 한다.
try { plb('Delete :NSAppleEventsUsageDescription'); } catch { /* 기본 plist에는 없다 */ }
plb('Add :NSAppleEventsUsageDescription string '
  + 'wcompare가 저장된 영상을 PDF 오른쪽에 나란히 열기 위해 Google Chrome을 제어합니다.');

// 5) 재서명 (arm64는 유효 서명 없으면 실행 차단; 번들 수정으로 기존 서명이 깨졌음)
//    기본은 ad-hoc('-'). ad-hoc 서명의 designated requirement는 cdhash에 묶여 빌드마다 바뀌므로
//    macOS TCC(파일/폴더·Google Drive 접근 등) 동의가 재빌드할 때마다 무효가 된다.
//    WCOMPARE_SIGN_IDENTITY 에 키체인의 서명 ID(인증서 이름 또는 SHA-1 해시)를 주면 그 ID로 서명해
//    DR이 번들 ID + 인증서에 고정되어 동의가 유지된다. ID는 자동으로 고르지 않는다 —
//    명시한 값만 쓰고, 없거나 '-' 이면 ad-hoc. 서명/검증 실패는 예외로 빌드를 중단시킨다.
const SIGN_IDENTITY = (process.env.WCOMPARE_SIGN_IDENTITY || '').trim() || '-';
const AD_HOC = SIGN_IDENTITY === '-';
try {
  execFileSync('codesign', ['--force', '--deep', '--sign', SIGN_IDENTITY, APP], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', APP], { stdio: 'inherit' });
} catch (err) {
  console.error(`[pack-mac] FAIL — codesign (${AD_HOC ? 'ad-hoc' : `identity "${SIGN_IDENTITY}"`}): ${err.message}`);
  if (!AD_HOC) console.error('[pack-mac] 사용 가능한 ID 확인: security find-identity -v -p codesigning');
  process.exit(1);
}
console.log(`[pack-mac] signed (${AD_HOC ? 'ad-hoc' : SIGN_IDENTITY}), verify ok`);

// 6) 자가검증: 메인 프로세스 require 그래프가 번들 안에서 전부 해소되는지 정적 추적.
//    (누락 모듈은 Electron 실행 시 GUI 다이얼로그 크래시로만 드러나 놓치기 쉬움 → 빌드 시점에 차단)
{
  const APPDIR = path.join(RES, 'app');
  const seen = new Set();
  const missing = [];
  const resolveReq = (from, spec) => {
    const base = path.resolve(path.dirname(from), spec);
    for (const c of [base, base + '.js', path.join(base, 'index.js')]) if (existsSync(c)) return c;
    return null;
  };
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const re = /require\((['"])([^'"]+)\1\)/g;
    let m;
    const src = readFileSync(file, 'utf8');
    while ((m = re.exec(src))) {
      const spec = m[2];
      if (!spec.startsWith('.')) continue; // builtin / electron / npm
      const r = resolveReq(file, spec);
      if (!r) missing.push(`${path.relative(APPDIR, file)} -> ${spec}`);
      else walk(r);
    }
  };
  walk(path.join(APPDIR, 'src', 'main', 'main.js'));
  if (missing.length) {
    console.error('[pack-mac] FAIL — 번들에 누락된 모듈:');
    for (const x of missing) console.error('  ' + x);
    process.exit(1);
  }
  console.log(`[pack-mac] require graph ok (${seen.size} files)`);
}

// 7) 타임스탬프 정규화. 프리빌트 Electron.app은 ZIP 배포라 파일 mtime이 1980-01-01(ZIP 최소일)로
//    찍혀 있고, ditto 복제가 이를 물려받아 .app 폴더 수정일이 1980으로 보인다("빌드 안 된 듯"한 오해).
//    번들 전체를 현재 시각으로 맞춘다. codesign은 내용 해시 기반이라 mtime 변경에 영향받지 않는다.
execFileSync('find', [APP, '-exec', 'touch', '{}', '+']);

console.log(`[pack-mac] built ${path.relative(ROOT, APP)}`);
