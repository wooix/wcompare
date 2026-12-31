// 논문해석 패널. The reader owns its terminology, highlights and reading position on a separate origin.
// 새로 만드는 자료는 논문해석뿐이다. 예전에 저장한 웹 설명은 읽기 전용으로 열 수 있다.
const LABEL = { interpretation: '논문해석', web: '이전 웹 설명' };

export function createExplanationPanel(host, { getPages, getOutline = async () => [], onGenerated = () => {} }) {
  const el = document.createElement('section');
  el.className = 'pdf-explanation';
  el.setAttribute('aria-label', LABEL.interpretation);
  el.innerHTML = `<header class="explanation-header"><strong></strong><span class="explanation-status" role="status"></span><button class="explanation-legacy" title="예전에 저장한 웹 설명을 읽습니다. 새로 만들거나 바꾸지 않습니다" hidden></button><button class="explanation-browser" title="이 자료를 기본 웹 브라우저에서 엽니다" hidden>브라우저에서 보기</button><button class="explanation-generate" title="한국어 번역본을 본문으로 쓰고 해설을 작성합니다. 번역본이 없으면 먼저 번역합니다"></button><button class="explanation-cancel" hidden>취소</button></header>
    <div class="explanation-empty"></div>
    <iframe sandbox="allow-scripts allow-same-origin allow-popups" hidden></iframe>`;
  host.append(el);
  const status = el.querySelector('.explanation-status');
  const empty = el.querySelector('.explanation-empty');
  const generateButton = el.querySelector('.explanation-generate');
  const cancelButton = el.querySelector('.explanation-cancel');
  const browserButton = el.querySelector('.explanation-browser');
  const legacyButton = el.querySelector('.explanation-legacy');
  const frame = el.querySelector('iframe');
  const heading = el.querySelector('strong');
  let shownKind = 'interpretation'; // 'web'은 이전 웹 설명을 읽는 동안뿐이다
  let hasLegacy = false;
  let documentKey = null;
  let documentPath = null;
  let revision = 0;
  let result = null;
  let loading = false;
  let running = null;
  let opening = null; // the shown result being opened in the browser
  let pendingLoad = Promise.resolve();
  const errorText = error => String(error?.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');
  const label = () => LABEL[shownKind];

  function controls() {
    heading.textContent = label();
    browserButton.hidden = !result;
    browserButton.disabled = !result || opening === result;
    legacyButton.hidden = !hasLegacy;
    legacyButton.disabled = loading;
    legacyButton.textContent = shownKind === 'web' ? '논문해석으로' : '이전 웹 설명';
    generateButton.hidden = shownKind === 'web';
    generateButton.textContent = result ? '다시 생성' : '논문해석 생성';
    generateButton.disabled = !documentPath || loading || !!running;
    cancelButton.hidden = !running;
    cancelButton.title = running ? '논문해석 생성 취소' : '';
    if (running && running.documentKey === documentKey) {
      status.textContent = shownKind === 'web' ? '논문해석 생성 중…' : running.message;
    }
  }
  const savedText = shown => (shown.stale ? '이전 번역본으로 만든 논문해석입니다. 다시 생성하면 지금 번역본을 사용합니다.' : '저장된 논문해석');
  function show(next) {
    result = next;
    frame.src = next.url + '?revision=' + encodeURIComponent(next.savedAt);
    frame.hidden = false;
    empty.hidden = true;
    status.textContent = shownKind === 'web' ? '예전에 저장한 자료 · 읽기 전용' : savedText(next);
  }
  function clear() {
    result = null;
    frame.title = label();
    frame.hidden = true;
    frame.removeAttribute('src');
    empty.hidden = false;
    empty.textContent = documentPath ? '논문해석 생성 버튼을 누르면 한국어 번역본에 해설을 붙인 자료를 만듭니다. 번역본이 없으면 먼저 번역합니다.'
      : 'PDF를 열면 논문해석을 함께 볼 수 있습니다.';
    status.textContent = '';
  }
  async function generate(force = false, { strict = false } = {}) {
    const sourcePath = documentPath;
    const key = documentKey;
    await pendingLoad;
    if (!sourcePath || key !== documentKey || running) {
      if (strict) throw new Error(running ? '논문해석 생성이 이미 진행 중입니다.' : '먼저 PDF를 여세요.');
      return;
    }
    if (shownKind === 'web') await showKind('interpretation');
    if (key !== documentKey || running) {
      if (strict) throw new Error('문서가 바뀌어 논문해석을 시작하지 않았습니다.');
      return;
    }
    const job = { path: sourcePath, documentKey: key, message: '논문해석 생성 준비 중…',
      cancelled: false, cancelCollection: null, promise: null };
    running = job;
    controls();
    job.promise = (async () => {
      const [sourcePages, sourceOutline] = await Promise.race([
        Promise.all([getPages(sourcePath), getOutline(sourcePath)]),
        new Promise((_resolve, reject) => { job.cancelCollection = () => reject(new Error('논문해석 생성이 취소되었습니다.')); }),
      ]);
      job.cancelCollection = null;
      if (job.cancelled || key !== documentKey) throw new Error('문서가 바뀌어 논문해석 생성을 취소했습니다.');
      return window.wcompare.explanation.generate({ path: sourcePath, force, sourcePages, sourceOutline });
    })();
    try {
      const next = await job.promise;
      if (key === documentKey) {
        if (shownKind === 'interpretation') {
          // A cache read started while generation was running must not replace the new result.
          revision++;
          loading = false;
          show(next);
        } else status.textContent = '논문해석 생성 완료';
      }
      return next;
    } catch (error) {
      if (key === documentKey) status.textContent = errorText(error);
      if (strict) throw error;
    } finally {
      job.cancelCollection = null;
      if (running === job) running = null;
      controls();
      onGenerated();
    }
  }
  // Works while a new version is being generated: the shown result stays valid until it is replaced.
  async function openInBrowser() {
    const shown = result;
    if (!shown || opening === shown) return;
    opening = shown;
    controls();
    // The outcome belongs to the result that was clicked, not to one shown since.
    const report = message => { if (result === shown) status.textContent = message; };
    report('브라우저에서 여는 중…');
    let outcome = '기본 브라우저에서 열었습니다.';
    try { await window.wcompare.explanation.openBrowser(documentPath, shownKind, shown.savedAt); }
    catch (error) { outcome = errorText(error); }
    if (opening === shown) opening = null;
    controls();
    report(outcome);
  }
  // 저장된 자료를 읽기만 한다. 번역도 생성도 시작하지 않는다.
  async function read(ticket) {
    try {
      const cached = documentPath && await window.wcompare.explanation.load(documentPath, shownKind);
      if (ticket !== revision) return;
      if (cached) show(cached);
      else if (documentPath) status.textContent = shownKind === 'web' ? '이전 웹 설명을 열 수 없습니다.' : '저장된 논문해석이 없습니다.';
    } catch (error) {
      if (ticket === revision) status.textContent = errorText(error);
    } finally {
      if (ticket === revision) {
        loading = false;
        controls();
      }
    }
  }
  function showKind(kind) {
    if (kind === shownKind || (kind === 'web' && !hasLegacy)) return pendingLoad;
    const ticket = ++revision;
    shownKind = kind;
    clear();
    loading = true;
    controls();
    pendingLoad = read(ticket);
    return pendingLoad;
  }
  async function loadDocument(doc, key) {
    const ticket = ++revision;
    documentKey = key;
    documentPath = doc?.path || null;
    shownKind = 'interpretation';
    hasLegacy = false;
    clear();
    loading = true;
    controls();
    if (running && running.documentKey !== key) {
      const previous = running;
      await cancel();
      try { await previous.promise; } catch { /* Cancellation belongs to the previous document. */ }
    }
    if (ticket !== revision) return;
    if (documentPath) {
      window.wcompare.explanation.hasLegacy(documentPath).catch(() => false).then(found => {
        if (key === documentKey) { hasLegacy = found; controls(); }
      });
    }
    await read(ticket);
  }
  function setDocument(doc) {
    const key = doc?.path ? `${doc.path}:${doc.hash}` : '';
    if (key === documentKey) return pendingLoad;
    pendingLoad = loadDocument(doc, key);
    return pendingLoad;
  }
  // 원문은 그대로인데 번역본만 바뀌었을 수 있다. 보던 해석과 읽던 자리는 두고 안내만 새로 한다. 생성은 하지 않는다.
  async function refresh() {
    const key = documentKey;
    await pendingLoad;
    const shown = result;
    if (key !== documentKey || !shown || loading || running || shownKind !== 'interpretation') return;
    const ticket = revision;
    const next = await window.wcompare.explanation.load(documentPath, 'interpretation').catch(() => null);
    if (!next || ticket !== revision || result !== shown || running) return;
    if (next.savedAt !== shown.savedAt) show(next); // 다른 창에서 새로 만들었다
    else if (!!next.stale !== !!shown.stale) {
      shown.stale = next.stale;
      if (opening !== shown) status.textContent = savedText(shown);
    }
    controls();
  }
  window.wcompare.explanation.onProgress(progress => {
    if (running && progress.path === running.path) {
      running.message = progress.message;
      controls();
    }
  });
  browserButton.onclick = () => void openInBrowser();
  legacyButton.onclick = () => void showKind(shownKind === 'web' ? 'interpretation' : 'web');
  generateButton.onclick = () => void generate(!!result);
  function cancel() {
    if (running) {
      running.cancelled = true;
      running.cancelCollection?.();
    }
    return window.wcompare.explanation.cancel();
  }
  cancelButton.onclick = cancel;
  clear();
  controls();
  return { el, setDocument, generate, refresh, cancel };
}
