// src/renderer/recentProjects.js — 빈 PDF 화면의 "최근 프로젝트" 목록(최대 5개).
// 목록의 원본은 main이다: recents()로 읽고, 고르면 openRecent(id)만 부른다(여는 일은 main의 몫).
// 열린 문서가 하나도 없을 때만 켜지며(setActive), 꺼져 있는 동안에는 IPC를 부르지 않는다.
import './recentProjects.css';

const MAX_ITEMS = 5;

export function createRecentProjects(parentEl) {
  const el = document.createElement('nav');
  el.className = 'recent-projects';
  el.setAttribute('aria-label', '최근 프로젝트');
  el.hidden = true;
  const title = document.createElement('div');
  title.className = 'recent-projects-title';
  title.textContent = '최근 프로젝트';
  const list = document.createElement('div');
  list.className = 'recent-projects-list';
  const error = document.createElement('div');
  error.className = 'recent-projects-error';
  error.setAttribute('role', 'alert');
  error.hidden = true;
  el.append(title, error, list);
  parentEl.appendChild(el);

  // 부모 패널(.pdf-url)은 pointer-events:none이라 휠이 스크롤로 이어지지 않을 수 있다 —
  // 목록 위의 휠은 직접 패널을 굴린다. (패널 자체는 그대로 두어 파일 드래그&드롭이 통과한다.)
  el.addEventListener('wheel', (e) => {
    if (e.ctrlKey || !e.deltaY) return; // 핀치 확대는 건드리지 않는다
    const scroller = el.closest('.pdf-url') || parentEl;
    if (scroller.scrollHeight <= scroller.clientHeight) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? scroller.clientHeight : 1;
    scroller.scrollTop += e.deltaY * unit;
    e.preventDefault(); // 기본 스크롤과 겹쳐 두 번 움직이지 않게
  }, { passive: false });

  function showError(text) {
    error.textContent = text; // 고정 문구 + 이름만 — HTML로 해석하지 않는다
    error.hidden = !text;
  }

  const api = () => window.wcompare?.project;
  let active = false;
  let run = 0; // 늦게 도착한 옛 응답이 새 목록을 덮지 않게 한다

  function render(items) {
    list.replaceChildren(...items.map((item) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'recent-project';
      btn.textContent = item.name; // 이름은 사용자 데이터 — HTML로 해석하지 않는다
      btn.title = item.name;
      btn.addEventListener('click', () => open(item, btn));
      return btn;
    }));
    el.hidden = !items.length && error.hidden; // 목록이 비어도 실패 안내는 보여 준다
  }

  async function open(item, btn) {
    if (btn.disabled) return;
    btn.disabled = true; // 연타로 같은 프로젝트를 두 번 열지 않게
    showError('');
    try { await api()?.openRecent?.(item.id); }
    catch {
      // 읽을 수 없는 프로젝트는 main이 대화상자 없이 거절한다 — 여기서 알리고 목록을 다시 맞춘다.
      // 오류 원문(경로 등)은 싣지 않는다.
      showError(`“${item.name}” 프로젝트를 열 수 없습니다. 파일이 옮겨졌거나 손상되었을 수 있어요.`);
    }
    finally { btn.disabled = false; refresh(); }
  }

  async function refresh() {
    if (!active) return;
    const mine = ++run;
    let items = [];
    try { items = await api()?.recents?.() ?? []; } catch { items = []; }
    if (mine !== run || !active) return;
    render((Array.isArray(items) ? items : [])
      .filter((it) => it && it.id != null && typeof it.name === 'string' && it.name)
      .slice(0, MAX_ITEMS));
  }

  function setActive(on) {
    on = !!on;
    if (on === active) return; // 쪽 이동·확대처럼 잦은 상태 알림에서는 여기서 끝난다
    active = on;
    if (on) refresh();
    else { run++; showError(''); el.hidden = true; }
  }

  window.addEventListener('focus', refresh);
  api()?.onRecentsChanged?.(refresh);

  return { setActive, refresh };
}
