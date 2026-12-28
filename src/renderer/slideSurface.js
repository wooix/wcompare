// slideSurface.js — 발표 슬라이드 한 장을 그리는 공용 캔버스.
// 발표자 화면(현재/다음 슬라이드)과 청중 창이 같은 코드로 그려 두 화면이 항상 같은 모양이 된다.
// 프레임의 좌표는 모두 "화면에 맞춘 슬라이드" 기준 0..1 정규화 값이고, 선 굵기는 슬라이드 폭 대비 비율이다.

const STATE_KEYS = ['strokes', 'pointer', 'blank', 'zoom', 'center'];
const DEFAULT_ASPECT = 16 / 9;
const MAX_ZOOM = 8;
const HIGHLIGHTER_ALPHA = 0.35;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const isPoint = (p) => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]);
const isBlank = (v) => v === 'black' || v === 'white';

export function createSlideSurface(host) {
  if (getComputedStyle(host).position === 'static') host.style.position = 'relative';
  const canvas = document.createElement('canvas');
  canvas.className = 'slide-surface';
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';
  host.appendChild(canvas);
  const ctx = canvas.getContext('2d');

  const state = { strokes: [], pointer: null, blank: null, zoom: 1, center: [0.5, 0.5] };
  let image = null;      // 디코드가 끝난 현재 슬라이드
  let imageSrc = null;   // 가장 최근에 요청된 data URL (같은 값 재요청 방지)
  let loadToken = 0;     // 늦게 도착한 이전 슬라이드가 새 슬라이드를 덮어쓰지 못하게 한다
  // 새 슬라이드를 디코드하는 동안 온 상태 변경. 이미지와 함께 한 번에 반영해
  // 이전 슬라이드 위에 새 슬라이드의 판서·확대가 겹치거나, 가림 해제 때 이전 슬라이드가 비치지 않게 한다.
  let staged = null;
  let dprQuery = null;
  let raf = 0;
  let destroyed = false;

  // 호스트 안에서 슬라이드가 차지하는 사각형(CSS px)과 확대 상태.
  function geometry() {
    const w = host.clientWidth, h = host.clientHeight;
    const aspect = image ? image.naturalWidth / image.naturalHeight : DEFAULT_ASPECT;
    const fw = Math.min(w, h * aspect), fh = fw / aspect;
    const zoom = clamp(Number(state.zoom) || 1, 1, MAX_ZOOM);
    // 확대해도 슬라이드 밖 여백이 보이지 않도록 중심을 제한한다.
    const half = 0.5 / zoom;
    const c = isPoint(state.center) ? state.center : [0.5, 0.5];
    return {
      w, h, fx: (w - fw) / 2, fy: (h - fh) / 2, fw, fh, zoom,
      cx: clamp(c[0], half, 1 - half), cy: clamp(c[1], half, 1 - half),
    };
  }

  function drawStroke(g, toX, toY, stroke) {
    const pts = (stroke.points || []).filter(isPoint);
    if (!pts.length) return;
    ctx.save();
    ctx.globalAlpha = stroke.highlighter ? HIGHLIGHTER_ALPHA : 1;
    ctx.strokeStyle = ctx.fillStyle = stroke.color || '#e11d48';
    ctx.lineWidth = Math.max(1, (Number(stroke.width) || 0.004) * g.fw * g.zoom);
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.beginPath();
    if (pts.length === 1) {
      ctx.arc(toX(pts[0][0]), toY(pts[0][1]), ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // 점 사이 중점을 잇는 2차 곡선으로 손떨림 각을 부드럽게 한다.
      ctx.moveTo(toX(pts[0][0]), toY(pts[0][1]));
      for (let i = 1; i < pts.length - 1; i++) {
        const x = toX(pts[i][0]), y = toY(pts[i][1]);
        ctx.quadraticCurveTo(x, y, (x + toX(pts[i + 1][0])) / 2, (y + toY(pts[i + 1][1])) / 2);
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(toX(last[0]), toY(last[1]));
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawPointer(g, x, y) {
    const r = Math.max(5, g.fw * 0.007);
    ctx.save();
    ctx.shadowColor = 'rgba(255, 40, 40, 0.9)';
    ctx.shadowBlur = r * 2.5;
    ctx.fillStyle = '#ff2a2a';
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.beginPath();
    ctx.arc(x, y, r * 0.35, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function draw() {
    raf = 0;
    if (destroyed) return;
    const g = geometry();
    const dpr = window.devicePixelRatio || 1;
    const pw = Math.round(g.w * dpr), ph = Math.round(g.h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
    if (!pw || !ph) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, g.w, g.h);

    if (isBlank(state.blank)) {
      ctx.fillStyle = state.blank === 'white' ? '#fff' : '#000';
      ctx.fillRect(0, 0, g.w, g.h);
      return;
    }

    const sw = g.fw * g.zoom, sh = g.fh * g.zoom;
    const toX = (nx) => g.fx + g.fw / 2 + (nx - g.cx) * sw;
    const toY = (ny) => g.fy + g.fh / 2 + (ny - g.cy) * sh;
    ctx.save();
    ctx.beginPath();
    ctx.rect(g.fx, g.fy, g.fw, g.fh);
    ctx.clip();
    if (image) {
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, toX(0), toY(0), sw, sh);
    }
    if (Array.isArray(state.strokes)) for (const s of state.strokes) if (s) drawStroke(g, toX, toY, s);
    if (isPoint(state.pointer)) drawPointer(g, toX(state.pointer[0]), toY(state.pointer[1]));
    ctx.restore();
  }

  function schedule() {
    if (!raf && !destroyed) raf = requestAnimationFrame(draw);
  }

  function setImage(src) {
    if (src === imageSrc) return;
    imageSrc = src;
    const token = ++loadToken;
    // 가려진 동안 슬라이드가 바뀌면 이전 슬라이드는 다시 보일 일이 없다.
    if (isBlank(state.blank)) image = null;
    // 이미지와 그동안 모아 둔 상태를 한 프레임에 함께 반영한다.
    const commit = (img) => {
      if (token !== loadToken || destroyed) return;
      image = img;
      Object.assign(state, staged);
      staged = null;
      schedule();
    };
    if (typeof src !== 'string' || !src.startsWith('data:image/')) {
      commit(null);
      return;
    }
    // 새 슬라이드가 디코드될 때까지 이전 슬라이드를 (이전 판서·확대 그대로) 유지해 깜빡임을 없앤다.
    staged = staged || {};
    const img = new Image();
    img.onload = () => commit(img.naturalWidth > 0 && img.naturalHeight > 0 ? img : null);
    img.onerror = () => commit(null);
    img.src = src;
  }

  // 배율이 다른 모니터로 옮기면 CSS 크기는 그대로라 ResizeObserver가 울리지 않는다.
  function onDprChange() {
    watchDpr();
    schedule();
  }
  function watchDpr() {
    dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    dprQuery.addEventListener('change', onDprChange, { once: true });
  }

  const resizeObserver = new ResizeObserver(schedule);
  resizeObserver.observe(host);
  watchDpr();
  schedule();

  return {
    // 부분 프레임을 누적 상태에 합친다. 알려진 키 외에는 무시한다.
    update(frame) {
      if (destroyed || !frame || typeof frame !== 'object') return;
      if (frame.image !== undefined) setImage(frame.image);
      const next = {};
      for (const key of STATE_KEYS) if (frame[key] !== undefined) next[key] = frame[key];
      if (staged) {
        Object.assign(staged, next);
        // 화면 가리기만은 디코드를 기다리지 않고 즉시 적용한다. 해제는 새 슬라이드와 함께 반영된다.
        if (isBlank(next.blank)) state.blank = next.blank;
      } else {
        Object.assign(state, next);
      }
      schedule();
    },
    // 마우스/포인터 이벤트 위치를 슬라이드 정규화 좌표로 바꾼다. 슬라이드 밖이면 null.
    point(event) {
      const g = geometry();
      if (!g.fw || !g.fh) return null;
      const rect = canvas.getBoundingClientRect();
      const lx = event.clientX - rect.left, ly = event.clientY - rect.top;
      // 확대 중에는 검은 여백도 0..1 안으로 계산되므로, 화면에 보이는 슬라이드 사각형으로 먼저 거른다.
      if (lx < g.fx || lx > g.fx + g.fw || ly < g.fy || ly > g.fy + g.fh) return null;
      return [
        clamp(g.cx + (lx - g.fx - g.fw / 2) / (g.fw * g.zoom), 0, 1),
        clamp(g.cy + (ly - g.fy - g.fh / 2) / (g.fh * g.zoom), 0, 1),
      ];
    },
    destroy() {
      destroyed = true;
      loadToken++;
      staged = null;
      dprQuery.removeEventListener('change', onDprChange);
      resizeObserver.disconnect();
      if (raf) cancelAnimationFrame(raf);
      canvas.remove();
      image = null;
    },
  };
}
