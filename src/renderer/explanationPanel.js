// The reader owns its terminology, highlights and reading position on a separate origin.
export function createExplanationPanel(host, { getPages, getOutline = async () => [] }) {
  const el = document.createElement('section');
  el.className = 'pdf-explanation';
  el.setAttribute('aria-label', '논문 설명');
  el.innerHTML = `<header class="explanation-header"><strong>설명</strong><span class="explanation-status" role="status"></span><button class="explanation-generate">설명 생성</button><button class="explanation-cancel" hidden>취소</button></header>
    <div class="explanation-empty">PDF를 열면 paper-helper 설명을 함께 볼 수 있습니다.</div>
    <iframe title="paper-helper 논문 설명" sandbox="allow-scripts allow-same-origin allow-popups" hidden></iframe>`;
  host.append(el);
  const status = el.querySelector('.explanation-status');
  const empty = el.querySelector('.explanation-empty');
  const generateButton = el.querySelector('.explanation-generate');
  const cancelButton = el.querySelector('.explanation-cancel');
  const frame = el.querySelector('iframe');
  const heading = el.querySelector('strong');
  let documentKind = 'web';
  const label = (kind = documentKind) => kind === 'interpretation' ? '논문 해석' : '웹 설명';
  let documentKey = '';
  let documentSourceKey = '';
  let documentPath = null;
  let revision = 0;
  let result = null;
  let loading = false;
  let running = null;
  let pendingLoad = Promise.resolve();

  function controls() {
    heading.textContent = label();
    generateButton.textContent = result ? '다시 생성' : `${label()} 생성`;
    generateButton.disabled = !documentPath || loading || !!running;
    cancelButton.hidden = !running;
    cancelButton.title = running ? `${label(running.kind)} 생성 취소` : '';
    if (running && running.sourceKey === documentSourceKey) {
      status.textContent = running.kind === documentKind ? running.message : `${label(running.kind)} 생성 중…`;
    }
  }
  function show(next) {
    result = next;
    frame.src = next.url + '?revision=' + encodeURIComponent(next.savedAt);
    frame.hidden = false;
    empty.hidden = true;
    status.textContent = `저장된 ${label()}`;
  }
  async function generate(force = false, { strict = false } = {}) {
    const sourcePath = documentPath;
    const sourceKey = documentSourceKey;
    const kind = documentKind;
    await pendingLoad;
    if (!sourcePath || sourceKey !== documentSourceKey || running) {
      if (strict) throw new Error(running ? '설명 생성이 이미 진행 중입니다.' : '먼저 PDF를 여세요.');
      return;
    }
    const job = { path: sourcePath, sourceKey, kind, message: `${label(kind)} 생성 준비 중…`,
      cancelled: false, cancelCollection: null, promise: null };
    running = job;
    controls();
    job.promise = (async () => {
      const [sourcePages, sourceOutline] = await Promise.race([
        Promise.all([getPages(sourcePath), getOutline(sourcePath)]),
        new Promise((_resolve, reject) => { job.cancelCollection = () => reject(new Error('설명 생성이 취소되었습니다.')); }),
      ]);
      job.cancelCollection = null;
      if (job.cancelled || sourceKey !== documentSourceKey) throw new Error('문서가 바뀌어 설명 생성을 취소했습니다.');
      return window.wcompare.explanation.generate({ path: sourcePath, kind, force, sourcePages, sourceOutline });
    })();
    try {
      const next = await job.promise;
      if (sourceKey === documentSourceKey) {
        if (kind === documentKind) {
          // A cache read started while generation was running must not replace the new result.
          revision++;
          loading = false;
          show(next);
        } else {
          status.textContent = `${label(kind)} 생성 완료`;
        }
      }
      return next;
    } catch (error) {
      if (sourceKey === documentSourceKey) status.textContent = String(error.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');
      if (strict) throw error;
    } finally {
      job.cancelCollection = null;
      if (running === job) running = null;
      controls();
    }
  }
  async function loadDocument(doc) {
    const key = doc ? `${doc.path}:${doc.hash}:${doc.kind || 'web'}` : `empty:${doc?.kind || 'web'}`;
    if (key === documentKey) return;
    const ticket = ++revision;
    const sourceKey = doc?.path ? `${doc.path}:${doc.hash}` : '';
    documentKey = key;
    documentSourceKey = sourceKey;
    documentPath = doc?.path || null;
    documentKind = doc?.kind || 'web';
    frame.title = `paper-helper ${label()}`;
    result = null;
    frame.hidden = true;
    frame.removeAttribute('src');
    empty.hidden = false;
    empty.textContent = documentPath ? `${label()} 생성 버튼을 누르면 이 논문의 자료를 만듭니다.` : `PDF를 열면 ${label()}을 함께 볼 수 있습니다.`;
    status.textContent = '';
    loading = true;
    controls();
    if (running && running.sourceKey !== sourceKey) {
      const previous = running;
      await cancel();
      try { await previous.promise; } catch { /* Cancellation belongs to the previous document. */ }
    }
    if (ticket !== revision) return;
    try {
      const cached = documentPath && await window.wcompare.explanation.load(documentPath, documentKind);
      if (ticket !== revision) return;
      if (cached) show(cached);
      else if (documentPath) status.textContent = `저장된 ${label()}이 없습니다.`;
    } catch (error) {
      if (ticket === revision) status.textContent = error.message || String(error);
    } finally {
      if (ticket === revision) {
        loading = false;
        controls();
      }
    }
  }
  function setDocument(doc) {
    const key = doc ? `${doc.path}:${doc.hash}:${doc.kind || 'web'}` : `empty:${doc?.kind || 'web'}`;
    if (key === documentKey) return pendingLoad;
    pendingLoad = loadDocument(doc);
    return pendingLoad;
  }
  window.wcompare.explanation.onProgress(progress => {
    if (running && progress.path === running.path && (!progress.kind || progress.kind === running.kind)) {
      running.message = progress.message;
      controls();
    }
  });
  generateButton.onclick = () => void generate(!!result);
  function cancel() {
    if (running) {
      running.cancelled = true;
      running.cancelCollection?.();
    }
    return window.wcompare.explanation.cancel();
  }
  cancelButton.onclick = cancel;
  controls();
  return { el, setDocument, generate, cancel, getKind: () => documentKind };
}
