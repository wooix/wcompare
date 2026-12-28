// src/main/documentFormats.js — PDF가 아닌 문서를 PDF 뷰어로 열고 같은 형식으로 번역하기 위한 창구. electron 미의존.
//
// 뷰어·논문 폴더(paperProjects)는 계속 PDF만 안다. 다른 형식의 문서는 "PDF 미리보기"로 바꿔 열고,
// 원래 파일과 그 정보는 논문 폴더 안에 함께 보관한다:
//
//   <논문 폴더>/original/<이름>.pdf            미리보기 — 기존 paper.source 그대로다
//   <논문 폴더>/original/<이름>.pptx           원래 파일(바이트 그대로)
//   <논문 폴더>/translation/<이름>.ko.pdf      번역 미리보기 — 기존 paper.translation 그대로다
//   <논문 폴더>/translation/<이름>.ko.pptx     번역한 편집 가능 파일
//   <논문 폴더>/ai/document-format.json        기록: 형식·원래 이름·해시·형식별 정보(노트 등)
//   <논문 폴더>/ai/document-translation.json   마지막으로 들인 번역 파일의 해시와 그 번역의 형식별 정보(번역된 노트 등)
//
// 미리보기는 원래 파일의 SHA-256으로 <storageDir>/documents/<해시>/ 에 한 번만 만든다. PDF 끝에 그 해시를
// 주석으로 적어 두므로 서로 다른 원본의 미리보기는 내용(=논문 해시)이 겹치지 않는다. 캐시가 사라져도
// 작업 폴더의 논문에 같은 원본의 미리보기가 있으면 그것을 되살려 쓴다 — 다시 변환하면 바이트가 달라져
// 다른 논문이 되기 때문이다. 논문 폴더 안의 원래 파일을 직접 열면 변환 없이 그 논문의 PDF를 돌려준다.
//
// 어댑터 계약(register로 더한다. 형식은 shared/documentTypes.js의 TYPES에도 있어야 한다):
//   type                                   documentTypes의 종류 이름
//   async preview(input, output, { signal, workDir })
//                                          input을 PDF(output)로 쓰고, 기록에 남길 형식별 정보 객체를 돌려준다
//   describe(record)                       metadata()에 더할 형식별 값(화면에 보일 것). 번역과 함께 보관한 details에도
//                                          불리므로 받은 값을 믿지 말고 걸러서 돌려줘야 한다
//   startTranslation({ paper, record, source, translation }, { output, translateSettings, onProgress })
//                                          → { promise, cancel(), cleanup() }. source가 없거나 record.nativeHash와
//                                            다르면 실패해야 한다. promise는
//                                            { output: 번역 PDF, native: 번역한 원래 형식 파일(임시 위치), partial, … }
//                                            details(선택)는 그 번역의 형식별 정보다 — 호출자에게 주지 않고 commit 때
//                                            기록에 보관했다가 metadata().translated로 내보낸다
//                                          원래 형식 파일을 제자리에 들이는 일(commit)은 이 모듈이 한다.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { documentType, extension, TYPES } = require('../shared/documentTypes');

const FORMAT = 'wcompare-document-format';
const RECORD = 'document-format.json';
const TRANSLATION_RECORD = 'document-translation.json';
const CACHE = 'documents';
const STAMP = '%wcompare-native-sha256:';
const HASH = /^[a-f0-9]{64}$/;
const MAX_SCAN = 20000;
const MAX_DEPTH = 8;

const lstat = (file) => { try { return fs.lstatSync(file); } catch { return null; } };
const isFile = file => !!lstat(file)?.isFile();
const isDir = file => !!lstat(file)?.isDirectory();
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const plainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

function digest(file) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(1 << 20);
  const handle = fs.openSync(file, 'r');
  try {
    for (let size; (size = fs.readSync(handle, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, size));
  } finally { fs.closeSync(handle); }
  return hash.digest('hex');
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

// 미리보기 PDF에 적어 둔 원본 해시. 없거나 우리가 만든 PDF가 아니면 null.
function stampOf(pdf) {
  try {
    const handle = fs.openSync(pdf, 'r');
    try {
      const { size } = fs.fstatSync(handle);
      const tail = Buffer.alloc(Math.min(size, 160));
      fs.readSync(handle, tail, 0, tail.length, size - tail.length);
      const match = /%wcompare-native-sha256:([a-f0-9]{64})\n$/.exec(tail.toString('latin1'));
      return match ? match[1] : null;
    } finally { fs.closeSync(handle); }
  } catch { return null; }
}

// 미리보기 이름은 원래 이름의 줄기를 쓴다. '.ko.pdf'로 끝나면 번역본으로 오인되므로 그 모양만 피한다.
function previewName(name) {
  const stem = path.basename(name, path.extname(name)).replace(/[\x00-\x1f]/g, '_').replace(/\.ko$/i, '-ko');
  return `${stem || 'document'}.pdf`;
}

function validRecord(record, adapters) {
  if (!record || record.format !== FORMAT || !adapters.has(record.type)) return null;
  const { name, preview } = record;
  if (typeof name !== 'string' || !name || path.basename(name) !== name || !TYPES[record.type]?.includes(extension(name))) return null;
  if (typeof preview !== 'string' || path.basename(preview) !== preview || !/\.pdf$/i.test(preview)) return null;
  return HASH.test(record.nativeHash) && HASH.test(record.previewHash) ? record : null;
}

function nativePaths(paper, record) {
  const ext = path.extname(record.name);
  return {
    source: path.join(paper.root, 'original', record.name),
    translation: path.join(path.dirname(paper.translation), `${path.basename(record.name, ext)}.ko${ext}`),
  };
}

function create(options = {}) {
  const adapters = new Map();
  const pending = new Map(); // 같은 원본을 동시에 열어도 한 번만 변환한다
  const readPaper = root => (options.readPaper || require('./paperProjects').read)(root);

  function register(adapter) {
    if (!adapter || !TYPES[adapter.type] || adapter.type === 'pdf') throw new Error('등록할 수 없는 문서 형식입니다.');
    for (const method of ['preview', 'describe', 'startTranslation']) {
      if (typeof adapter[method] !== 'function') throw new Error(`문서 형식 어댑터에 ${method}가 없습니다.`);
    }
    adapters.set(adapter.type, adapter);
    return adapter;
  }

  const recordAt = root => validRecord(readJson(path.join(root, 'ai', RECORD)), adapters);

  // 이 논문의 기록. 미리보기가 이 논문의 원본일 때만 인정한다(다른 논문에서 복사돼 온 기록은 무시).
  function recordOf(paper) {
    if (!paper || typeof paper.root !== 'string' || !path.isAbsolute(paper.root) || typeof paper.translation !== 'string') return null;
    const record = recordAt(paper.root);
    return record && record.previewHash === paper.data?.sourceHash ? record : null;
  }

  // ── 캐시 ──

  function cached(dir, nativeHash) {
    const record = validRecord(readJson(path.join(dir, RECORD)), adapters);
    if (!record || record.nativeHash !== nativeHash) return null;
    return stampOf(path.join(dir, record.preview)) === nativeHash ? record : null;
  }

  // 숨김 임시 폴더에 다 만든 뒤 한 번의 rename으로 올린다. 반쯤 만든 캐시는 쓰이지 않는다.
  async function install(dir, nativeHash, fill) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const staging = path.join(path.dirname(dir), `.${crypto.randomUUID()}.tmp`);
    fs.mkdirSync(staging);
    try {
      writeJson(path.join(staging, RECORD), await fill(staging));
      if (lstat(dir) && !cached(dir, nativeHash)) fs.rmSync(dir, { recursive: true, force: true }); // 망가진 캐시만 치운다
      try { fs.renameSync(staging, dir); } catch (error) { if (!cached(dir, nativeHash)) throw error; }
    } finally { fs.rmSync(staging, { recursive: true, force: true }); }
    const record = cached(dir, nativeHash);
    if (!record) throw new Error('문서 미리보기를 저장하지 못했습니다.');
    return record;
  }

  // 작업 폴더(공용 stash와 프로젝트 폴더들의 stash)에서 같은 원본으로 만든 미리보기를 찾는다.
  function findInWorkspace(workspaceDir, nativeHash) {
    if (typeof workspaceDir !== 'string' || !path.isAbsolute(workspaceDir)) return null;
    let budget = MAX_SCAN;
    const inStash = (stash) => {
      for (const name of fs.readdirSync(stash).sort()) {
        if (!HASH.test(name) || (budget -= 1) < 0) continue;
        const root = path.join(stash, name);
        const record = recordAt(root);
        if (!record || record.nativeHash !== nativeHash || record.previewHash !== name) continue;
        const preview = path.join(root, 'original', record.preview);
        if (isFile(preview) && stampOf(preview) === nativeHash && digest(preview) === record.previewHash) return { record, preview };
      }
      return null;
    };
    const walk = (dir, depth) => {
      let names;
      try { names = fs.readdirSync(dir).sort(); } catch { return null; }
      const ordered = [...names.filter(name => name === 'stash'), ...names.filter(name => name !== 'stash')];
      for (const name of ordered) {
        if (name.startsWith('.') || (budget -= 1) < 0) continue;
        const target = path.join(dir, name);
        if (!isDir(target)) continue;
        const found = name === 'stash' ? inStash(target) : depth < MAX_DEPTH ? walk(target, depth + 1) : null;
        if (found) return found;
      }
      return null;
    };
    try { return walk(workspaceDir, 0); } catch { return null; }
  }

  function restore(dir, nativeHash, workspaceDir) {
    const found = findInWorkspace(workspaceDir, nativeHash);
    if (!found) return null;
    return install(dir, nativeHash, (staging) => {
      fs.copyFileSync(found.preview, path.join(staging, found.record.preview), fs.constants.COPYFILE_EXCL);
      return found.record;
    }).catch(() => null); // 되살리지 못하면 새로 변환한다
  }

  function build(dir, adapter, native, name, nativeHash, signal) {
    return install(dir, nativeHash, async (staging) => {
      const preview = previewName(name);
      const output = path.join(staging, preview);
      const workDir = path.join(staging, 'work');
      fs.mkdirSync(workDir);
      const details = await adapter.preview(native, output, { signal, workDir });
      signal?.throwIfAborted();
      fs.rmSync(workDir, { recursive: true, force: true });
      if (!isFile(output) || !fs.readFileSync(output).subarray(0, 5).equals(Buffer.from('%PDF-'))) {
        throw new Error('문서를 PDF로 변환하지 못했습니다.');
      }
      if (digest(native) !== nativeHash) throw new Error('변환하는 동안 원본 파일이 변경되었습니다. 다시 열어 주세요.');
      fs.appendFileSync(output, `\n${STAMP}${nativeHash}\n`);
      return { ...details, format: FORMAT, version: 1, type: adapter.type, name, nativeHash, preview, previewHash: digest(output) };
    });
  }

  // 논문 폴더 안에 보관된 원래 파일(또는 우리가 들인 번역 파일)을 직접 연 경우, 그 논문의 PDF.
  function privateDocument(native, nativeHash) {
    const folder = path.dirname(native);
    const kind = path.basename(folder);
    if (kind !== 'original' && kind !== 'translation') return null;
    const root = path.dirname(folder);
    if (!recordAt(root)) return null;
    const paper = readPaper(root);
    const record = recordOf(paper);
    if (!record) return null;
    const paths = nativePaths(paper, record);
    if (native === paths.source) return record.nativeHash === nativeHash && isFile(paper.source) ? paper.source : null;
    if (native !== paths.translation || !isFile(paper.translation)) return null;
    // 사용자가 번역 파일을 고쳤다면 보관된 번역 PDF와 내용이 다르다 — 그때는 새 문서로 연다.
    return readJson(path.join(root, 'ai', TRANSLATION_RECORD))?.translationHash === nativeHash ? paper.translation : null;
  }

  // 논문이 정해진 뒤 원래 파일과 기록을 그 논문 폴더에 들인다. 이미 있는 다른 파일은 덮어쓰지 않는다.
  function attach(paper, record, native) {
    if (!paper || typeof paper.root !== 'string' || paper.data?.sourceHash !== record.previewHash) {
      throw new Error('문서 미리보기와 논문 정보가 맞지 않아 원본을 보관하지 못했습니다.');
    }
    const target = path.join(paper.root, 'original', record.name);
    if (lstat(target)) {
      if (!isFile(target) || digest(target) !== record.nativeHash) {
        throw new Error(`같은 이름의 다른 파일이 있어 원본을 보관하지 못했습니다: ${record.name}`);
      }
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const temporary = `${target}.${crypto.randomUUID()}.tmp`;
      try {
        fs.copyFileSync(native, temporary, fs.constants.COPYFILE_EXCL);
        if (digest(temporary) !== record.nativeHash) throw new Error('원본 파일이 변경되었습니다. 다시 열어 주세요.');
        if (lstat(target)) throw new Error(`같은 이름의 다른 파일이 있어 원본을 보관하지 못했습니다: ${record.name}`);
        fs.renameSync(temporary, target);
      } finally { fs.rmSync(temporary, { force: true }); }
    }
    const file = path.join(paper.root, 'ai', RECORD);
    if (JSON.stringify(readJson(file)) !== JSON.stringify(record)) writeJson(file, record);
  }

  /**
   * 문서를 뷰어가 열 PDF로 준비한다. PDF는 받은 경로 그대로다.
   * @returns {Promise<{ path: string, attach(paper): void }>} attach는 논문(paperProjects.ensure 결과)이 정해진 뒤 부른다.
   */
  async function prepare(input, { storageDir, workspaceDir, signal } = {}) {
    if (typeof input !== 'string' || !path.isAbsolute(input)) throw new Error('문서 경로가 올바르지 않습니다.');
    const type = documentType(input);
    if (type === 'pdf') return { path: input, attach() {} };
    const adapter = adapters.get(type);
    if (!adapter) throw new Error('지원하지 않는 문서 형식입니다.');
    signal?.throwIfAborted();
    const native = fs.realpathSync(input);
    if (!isFile(native)) throw new Error('문서 파일을 찾을 수 없습니다.');
    const nativeHash = digest(native);
    const own = privateDocument(native, nativeHash);
    if (own) return { path: own, attach() {} };
    if (typeof storageDir !== 'string' || !path.isAbsolute(storageDir)) throw new Error('문서 미리보기를 저장할 폴더가 올바르지 않습니다.');

    const dir = path.join(storageDir, CACHE, nativeHash);
    if (!pending.has(dir)) {
      const work = (async () => cached(dir, nativeHash) || await restore(dir, nativeHash, workspaceDir)
        || build(dir, adapter, native, path.basename(input), nativeHash, signal))();
      pending.set(dir, work.finally(() => pending.delete(dir)));
    }
    const record = await pending.get(dir);
    signal?.throwIfAborted();
    return { path: path.join(dir, record.preview), attach: paper => attach(paper, record, native) };
  }

  /**
   * 논문의 원래 문서 정보. 보통 PDF면 null.
   * @returns {null | { type, name, source, translation, …형식별 값, translated? }} source·translation은 원래 형식 파일의
   *   절대경로. translated는 마지막으로 들인 번역의 형식별 값(번역된 노트 등)이고, 보관된 것이 없으면 빠진다.
   */
  function metadata(paper) {
    const record = recordOf(paper);
    if (!record) return null;
    const adapter = adapters.get(record.type);
    // 번역 정보는 이 원본의 번역으로 기록된 것만, 어댑터가 다시 걸러 낸 값으로 쓴다.
    const marker = readJson(path.join(paper.root, 'ai', TRANSLATION_RECORD));
    const translated = marker?.nativeHash === record.nativeHash && plainObject(marker.details) ? adapter.describe(marker.details) : null;
    return { type: record.type, name: record.name, ...nativePaths(paper, record), ...adapter.describe(record),
      ...(translated && { translated }) };
  }

  // 렌더러에 넘겨도 되는 부분만(경로 없음).
  function summary(paper) {
    const meta = metadata(paper);
    if (!meta) return null;
    const safe = { ...meta };
    delete safe.source;
    delete safe.translation;
    return safe;
  }

  /**
   * 원래 형식 그대로 번역한다. 보통 PDF면 null(기존 PDF 번역 경로를 쓴다).
   * promise는 { output: 번역 PDF(staging), partial, … }로 끝난다. 호출자는 commit(paper.translation)으로
   * 번역한 원래 형식 파일과 그 PDF를 짝으로 제자리에 들인 뒤, 성공·실패와 무관하게 cleanup()을 부른다.
   */
  function startTranslation(paper, { output, translateSettings, onProgress } = {}) {
    const record = recordOf(paper);
    if (!record) return null;
    if (typeof output !== 'string' || !path.isAbsolute(output)) throw new Error('번역 결과 경로가 올바르지 않습니다.');
    const paths = nativePaths(paper, record);
    const staged = path.join(path.dirname(paths.translation), `.${crypto.randomUUID()}${path.extname(record.name)}.tmp`);
    const marker = path.join(paper.root, 'ai', TRANSLATION_RECORD);
    const job = adapters.get(record.type).startTranslation({ paper, record, ...paths }, { output, translateSettings, onProgress });
    let stagedHash = null;
    let stagedDetails = null;

    const cleanup = () => {
      fs.rmSync(staged, { force: true });
      try { job.cleanup?.(); } catch { /* 임시 폴더 정리는 실패해도 결과에 영향이 없다 */ }
    };
    const promise = job.promise.then(({ native, details, ...result }) => {
      if (!isFile(native) || !isFile(result.output)) throw new Error('번역한 문서를 만들지 못했습니다.');
      fs.mkdirSync(path.dirname(staged), { recursive: true });
      fs.copyFileSync(native, staged, fs.constants.COPYFILE_EXCL);
      stagedHash = digest(staged);
      stagedDetails = plainObject(details) ? details : null;
      return result;
    }).catch((error) => { cleanup(); throw error; });

    /**
     * 번역한 원래 형식 파일을 제자리에 들인다. pdf(번역 PDF의 최종 경로)를 주면 staging의 번역 PDF도 함께 올린다 —
     * 둘은 짝이므로 도중에 실패하면 옮긴 것을 모두 되돌려 이전 짝(과 사용자가 고친 번역)을 그대로 둔다.
     * 기록(marker)은 마지막에 쓴다: 그것이 실패해도 되돌릴 것은 파일 이동뿐이다. 실패한 뒤 다시 불러도 된다.
     */
    function commit(pdf) {
      if (!stagedHash || !isFile(staged)) throw new Error('들일 번역 문서가 없습니다.');
      if (pdf !== undefined) {
        if (typeof pdf !== 'string' || !path.isAbsolute(pdf)) throw new Error('번역 결과 경로가 올바르지 않습니다.');
        if (!isFile(output)) throw new Error('들일 번역 PDF가 없습니다.');
      }
      const undo = [];   // 실패하면 거꾸로 되돌릴 이동들
      const stale = [];  // 성공하면 지울, 옆으로 치워 둔 이전 파일들
      const move = (from, to) => {
        fs.renameSync(from, to);
        undo.push(() => fs.renameSync(to, from));
      };
      const setAside = (file) => {
        const aside = path.join(path.dirname(file), `.${crypto.randomUUID()}.old.tmp`);
        move(file, aside);
        stale.push(aside);
      };
      try {
        if (lstat(paths.translation)) {
          if (isFile(paths.translation) && digest(paths.translation) === readJson(marker)?.translationHash) {
            setAside(paths.translation);
          } else {
            // 우리가 들인 것과 내용이 다른 기존 파일(사용자가 고친 번역)은 이름을 바꿔 남긴다.
            const ext = path.extname(paths.translation);
            const stem = paths.translation.slice(0, -ext.length);
            let kept = `${stem}.backup-${Date.now()}${ext}`;
            for (let n = 2; lstat(kept); n += 1) kept = `${stem}.backup-${Date.now()}-${n}${ext}`;
            move(paths.translation, kept);
          }
        }
        move(staged, paths.translation);
        if (pdf !== undefined) {
          fs.mkdirSync(path.dirname(pdf), { recursive: true });
          if (lstat(pdf)) setAside(pdf);
          move(output, pdf);
        }
        writeJson(marker, { nativeHash: record.nativeHash, translationHash: stagedHash, savedAt: new Date().toISOString(),
          ...(stagedDetails && { details: stagedDetails }) });
      } catch (error) {
        for (const revert of undo.reverse()) {
          try { revert(); } catch (failure) { console.warn('번역 문서를 이전 상태로 되돌리지 못했습니다:', failure.message); }
        }
        throw error;
      }
      stagedHash = null;
      for (const file of stale) {
        try { fs.rmSync(file, { recursive: true, force: true }); } catch { /* 숨김 임시 파일 — 남아도 결과에 영향이 없다 */ }
      }
    }

    return { promise, cancel: () => job.cancel(), commit, cleanup };
  }

  return { register, prepare, metadata, summary, startTranslation };
}

const formats = create();
formats.register(require('./powerpointFormat').create());

// 이 PDF가 원래 형식 문서에서 만든 미리보기인가. 기록이 사라진 논문을 일반 PDF로 번역하지 않도록 가리는 데 쓴다.
const isPreview = pdf => typeof pdf === 'string' && !!stampOf(pdf);

module.exports = { ...formats, create, isPreview, RECORD, TRANSLATION_RECORD };
