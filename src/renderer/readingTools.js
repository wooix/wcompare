// src/renderer/readingTools.js — PDF 툴바의 Done 토글과 동영상 링크.
//
// createReadingTools() → { setProject(visibleProject, view), metadata() }
//  - setProject: 화면의 프로젝트가 바뀔 때 app.js가 부른다. visibleProject는 .wcproj의 절대경로(없으면 null —
//    두 버튼을 잠근다), view는 프로젝트 보기 상태(.done, .videoUrl은 선택).
//  - metadata(): 명시적 저장에 함께 넣을 { done, videoUrl }.
//
// 두 값은 누르는 즉시 project.updateState(path, patch)로 그 프로젝트 파일에 기록한다(수동 저장에 기대지 않는다).
// 요청마다 시작할 때의 경로를 잡아 두므로, 응답이 오기 전에 다른 프로젝트로 넘어가도 새 프로젝트 화면을 건드리지 않는다.
// Done이 바뀌면 window에 'wcompare:project-done' { path, done, settled }를 알린다 — 작업 폴더 트리(workspace.js)가
// 파일 감시를 기다리지 않고 ✅를 붙이고 뗀다. settled=false는 낙관적 표시, true는 기록이 끝난(또는 되돌린) 값이다.
//
// 동영상 주소는 http(s)만 받고, 아이디·비밀번호가 든 주소는 거절한다. 쿠키·로그인 정보는 다루지 않는다.
// 프로젝트를 다시 열어도 자동으로 띄우지 않는다 — Chrome은 "저장하고 열기"를 눌렀을 때만 연다.

import './readingTools.css';

export const DONE_EVENT = 'wcompare:project-done';
const MAX_URL = 2048; // 메인 프로세스의 한도와 같다

const reason = (error) => String(error?.message || error || '알 수 없는 오류')
  .replace(/^Error invoking remote method '[^']+':\s*(?:[A-Za-z]*Error:\s*)?/, '');

// 입력한 글자 → { url } 또는 { error }. 'youtube.com/…'처럼 프로토콜을 뺀 주소는 https로 본다.
export function parseVideoUrl(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return { error: '동영상 주소를 입력하세요.' };
  if (/\s/.test(text)) return { error: '주소에 공백이 들어 있습니다.' };
  const explicit = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  if (!explicit) {
    // 'javascript:…' 같은 다른 프로토콜은 거절하고, 'localhost:3000'의 포트 번호는 프로토콜로 보지 않는다.
    if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text)) return { error: 'http 또는 https 주소만 사용할 수 있습니다.' };
    text = `https://${text}`;
  }
  let url;
  try { url = new URL(text); } catch { return { error: '올바른 주소가 아닙니다. 예: https://www.youtube.com/watch?v=…' }; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: 'http 또는 https 주소만 사용할 수 있습니다.' };
  if (url.username || url.password) return { error: '아이디·비밀번호가 포함된 주소는 저장할 수 없습니다.' };
  // 프로토콜을 직접 적은 주소는 'http://nas/…' 같은 내부 호스트도 받는다. 프로토콜을 뺀 한 단어는 오타로 본다.
  if (!explicit && !/\.|^localhost$|^\[/.test(url.hostname)) return { error: '올바른 주소가 아닙니다. 예: https://www.youtube.com/watch?v=…' };
  if (url.href.length > MAX_URL) return { error: `주소가 너무 깁니다(최대 ${MAX_URL}자).` };
  return { url: url.href };
}

export function createReadingTools() {
  const $ = id => document.getElementById(id);
  const api = () => window.wcompare.project;
  const doneBtn = $('btn-done');
  const videoBtn = $('btn-video');
  const dialog = $('video-dialog');
  const form = $('video-form');
  const input = $('video-url');
  const msg = $('video-msg');
  const saveBtn = $('video-save');
  const clearBtn = $('video-clear');
  const cancelBtn = $('video-cancel');

  let project = null; // 화면의 프로젝트(절대경로)
  let done = false;
  let videoUrl = '';
  let busy = false; // 동영상 저장·열기·지우기 요청 중
  let flashTimer = null;
  const jobs = new Map(); // 경로 → { base(디스크에 있는 값), want, busy } — Done 기록은 프로젝트마다 한 줄로 세운다

  function flash(text) {
    const status = $('toolbar-status');
    if (!status) return;
    clearTimeout(flashTimer);
    status.textContent = text;
    flashTimer = setTimeout(() => { if (status.textContent === text) status.textContent = ''; }, 6000);
  }

  function announce(path, value, settled) {
    window.dispatchEvent(new CustomEvent(DONE_EVENT, { detail: { path, done: value, settled } }));
  }

  function paint() {
    const on = !!project && done;
    doneBtn.disabled = !project;
    doneBtn.classList.toggle('on', on);
    doneBtn.setAttribute('aria-pressed', String(on));
    doneBtn.title = !project ? '프로젝트를 열면 완료 표시를 할 수 있습니다'
      : on ? '완료로 표시됨 — 다시 누르면 표시를 지웁니다' : '이 프로젝트를 다 읽었다고 표시합니다 (작업 폴더에 ✅)';
    const has = !!project && !!videoUrl;
    videoBtn.disabled = !project;
    videoBtn.classList.toggle('has-url', has);
    videoBtn.title = !project ? '프로젝트를 열면 동영상 링크를 저장할 수 있습니다'
      : has ? `동영상 링크 열기 · 수정\n${videoUrl}` : '프로젝트의 동영상 링크를 저장하고 Chrome에서 엽니다';
  }

  // ----- Done -----
  async function runDone(path, job) {
    job.busy = true;
    let final;
    try {
      // 기록하는 사이 다시 눌렀으면 마지막 값이 디스크에 닿을 때까지 이어서 쓴다.
      while (job.base !== job.want) {
        const want = job.want;
        const merged = await api().updateState(path, { done: want });
        if (!merged) throw new Error('프로젝트 파일에 기록할 수 없습니다.');
        job.base = want;
      }
      final = job.base;
    } catch (error) {
      final = job.base; // 마지막으로 기록된 값으로 되돌린다
      flash(`Done 표시를 저장하지 못했습니다 — ${reason(error)}`);
    }
    jobs.delete(path);
    if (project === path) { done = final; paint(); }
    announce(path, final, true);
  }

  function toggleDone() {
    const path = project;
    if (!path) return;
    let job = jobs.get(path);
    if (!job) { job = { base: done, want: done, busy: false }; jobs.set(path, job); }
    job.want = !done;
    done = job.want;
    paint();
    announce(path, done, false);
    if (!job.busy) runDone(path, job);
  }

  // ----- 동영상 -----
  function setMsg(text) {
    msg.textContent = text || '';
    if (text) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  function setBusy(next) {
    busy = next;
    form.setAttribute('aria-busy', String(next));
    input.readOnly = next;
    saveBtn.disabled = next;
    cancelBtn.disabled = next;
    clearBtn.disabled = next || !videoUrl;
  }

  function openDialog() {
    if (!project || dialog.open) return;
    input.value = videoUrl;
    setMsg('');
    if (!busy) setBusy(false);
    dialog.showModal();
    input.focus();
    input.select();
  }

  async function saveAndOpen() {
    if (busy || !project) return;
    const parsed = parseVideoUrl(input.value);
    if (parsed.error) { setMsg(parsed.error); input.focus(); return; }
    const path = project;
    const { url } = parsed;
    const here = () => project === path;
    input.value = url;
    setMsg('');
    setBusy(true);
    try {
      if (url !== videoUrl) {
        const merged = await api().updateState(path, { videoUrl: url });
        if (!merged) throw new Error('프로젝트 파일에 기록할 수 없습니다.');
        if (here()) { videoUrl = url; paint(); }
      }
    } catch (error) {
      setBusy(false);
      if (here() && dialog.open) { setMsg(`링크를 저장하지 못했습니다 — ${reason(error)}`); input.focus(); }
      return;
    }
    if (!here()) { setBusy(false); return; } // 그 사이 다른 프로젝트로 넘어갔다 — 저장만 하고 띄우지 않는다
    try {
      const result = await api().openVideo(url);
      if (result && result.ok === false) throw new Error(result.message || 'Chrome을 열 수 없습니다.');
      setBusy(false);
      if (here() && dialog.open) dialog.close();
      flash(result?.message || (result?.tiled ? 'Chrome을 화면 오른쪽에 열었습니다.' : 'Chrome에서 동영상을 열었습니다.'));
    } catch (error) {
      setBusy(false);
      if (here() && dialog.open) { setMsg(`링크는 저장했지만 Chrome을 열지 못했습니다 — ${reason(error)}`); input.focus(); }
      else flash(`Chrome을 열지 못했습니다 — ${reason(error)}`);
    }
  }

  async function clearVideo() {
    if (busy || !project || !videoUrl) return;
    const path = project;
    setBusy(true);
    try {
      const merged = await api().updateState(path, { videoUrl: '' });
      if (!merged) throw new Error('프로젝트 파일에 기록할 수 없습니다.');
      if (project === path) {
        videoUrl = '';
        paint();
        if (dialog.open) dialog.close();
      }
      setBusy(false);
      flash('동영상 링크를 지웠습니다.');
    } catch (error) {
      setBusy(false);
      if (project === path && dialog.open) { setMsg(`링크를 지우지 못했습니다 — ${reason(error)}`); input.focus(); }
    }
  }

  doneBtn.addEventListener('click', toggleDone);
  videoBtn.addEventListener('click', openDialog);
  form.addEventListener('submit', (event) => { event.preventDefault(); saveAndOpen(); }); // 입력 칸의 Enter도 여기로 온다
  clearBtn.addEventListener('click', clearVideo);
  cancelBtn.addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); }); // 요청 중의 Esc
  input.addEventListener('input', () => setMsg(''));
  paint();

  return {
    setProject(visibleProject, view) {
      const next = typeof visibleProject === 'string' && visibleProject ? visibleProject : null;
      const changed = next !== project;
      project = next;
      const job = next ? jobs.get(next) : null;
      done = job ? job.want : view?.done === true; // 기록 중이면 방금 누른 값이 낡은 view보다 새것이다
      videoUrl = next && typeof view?.videoUrl === 'string' ? view.videoUrl.trim() : '';
      if (changed && dialog.open) dialog.close(); // 주소는 프로젝트마다 다르다
      else if (dialog.open && !busy) clearBtn.disabled = !videoUrl;
      paint();
    },
    metadata: () => ({ done, videoUrl }),
  };
}
