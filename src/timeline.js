import { formatTime } from './editor.js';

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

export function timeWindow(duration, span, center) {
  const width = Math.min(duration, span);
  const start = clamp(center - width / 2, 0, duration - width);
  return { start, end: start + width, width };
}

export function boundaryTime(item, edge, time, duration) {
  const low = edge === 'start' ? 0 : Math.ceil(item.start * 1000 - 1e-7) + 1;
  const high = Math.floor((edge === 'start' ? Math.min(item.end - 0.001, duration) : duration) * 1000 + 1e-7);
  return high < low ? item[edge] : clamp(Math.round(time * 1000), low, high) / 1000;
}

export const timelineMarkup = `
  <section class="timeline" aria-label="音频波形时间轴" hidden>
    <div class="timeline-head">
      <b id="range-time"></b>
      <div class="timeline-tools">
        <button class="ghost" data-wave="all">全段</button>
        <button class="ghost" data-wave="focus">当前句</button>
        <button class="ghost" data-wave="out" aria-label="缩小波形">−</button>
        <button class="ghost" data-wave="in" aria-label="放大波形">＋</button>
      </div>
    </div>
    <div class="wave-track">
      <canvas id="wave" aria-label="点击波形定位，点击字幕块选句"></canvas>
      <span class="wave-cursor"></span>
      <button class="wave-handle" data-edge="start" aria-label="调整字幕开始时间"></button>
      <button class="wave-handle" data-edge="end" aria-label="调整字幕结束时间"></button>
    </div>
    <div class="timeline-foot">
      <span id="wave-message"></span>
      <button class="ghost" data-action="edit-caption" id="clip-edit">编辑本句</button>
      <button class="ghost" data-action="audition" id="clip-play">回听本句</button>
      <button class="ghost" data-action="recognize-clip" id="clip-run">局部重新识别</button>
      <button class="ghost" data-studio="compare" disabled>多模型对比</button>
      <button class="ghost" id="clip-stop" data-action="stop" hidden>停止等待</button>
    </div>
    <div id="clip-status" role="status" hidden></div>
    <div id="clip-result" hidden>
      <p id="clip-before"></p><p id="clip-after"></p>
      <button class="ghost" data-action="apply-clip">采用本句（可撤销）</button>
      <button class="ghost" data-action="discard-clip">保留原文</button>
    </div>
  </section>`;

export function createTimeline({ $, state, duration, selected, jump, commit, checkPlaybackEnd, preview }) {
  const root = $('.timeline');
  const track = $('.wave-track');
  const canvas = $('#wave');
  const ctx = canvas.getContext('2d');
  const cursor = $('.wave-cursor');
  const handles = [...track.querySelectorAll('[data-edge]')];
  let view, drag, lastId, frame;
  let center = 0, span = 30;
  const x = (time) => (time - view.start) / view.width;
  const visible = (time) => time >= view.start && time <= view.end;
  const current = () => drag?.preview || selected();

  function focus() {
    const item = selected();
    center = item ? (item.start + item.end) / 2 : state.current;
    span = item ? Math.max(5, (item.end - item.start) * 2) : 30;
    draw();
  }

  function draw() {
    const length = duration();
    root.hidden = !length && !state.project.audioBlob;
    if (root.hidden) return;
    const item = current();
    if (lastId !== item?.id) {
      lastId = item?.id;
      if (item) {
        center = (item.start + item.end) / 2;
        if (span < length) span = Math.max(span, 1.4 * (item.end - item.start));
      }
    }
    view = timeWindow(length || 1, span, center);
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    ctx.scale(dpr, dpr);
    $('#range-time').textContent = item ? `${formatTime(item.start)} – ${formatTime(item.end)}` : '音频波形';
    $('#wave-message').textContent = state.waveMessage || (item ? '点击定位 · 拖动两端调时间' : '点击波形定位播放位置');
    $('[data-wave="focus"]').disabled = !item;
    $('[data-wave="out"]').disabled = view.width >= length;
    $('[data-wave="in"]').disabled = view.width <= 1;
    for (const handle of handles) {
      const time = item?.[handle.dataset.edge];
      handle.hidden = !item || !visible(time);
      if (!handle.hidden) {
        handle.style.left = x(time) * 100 + '%';
        handle.title = formatTime(time) + ' · 拖动或用方向键调整';
      }
    }

    // Choose a tick interval wide enough for each label, including on mobile.
    const step = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600]
      .find((s) => s * w / view.width >= 68) || view.width;
    ctx.font = '10px monospace';
    const firstTick = Math.ceil(view.start / step) * step;
    for (let i = 0; i <= Math.ceil(w / 68); i++) {
      const tick = firstTick + i * step;
      const left = Math.round(x(tick) * w);
      if (left > w) break;
      ctx.fillStyle = '#292c36'; ctx.fillRect(left, 17, 1, h - 17);
      ctx.fillStyle = '#a2a6b5'; if (w - left > 50) ctx.fillText(formatTime(tick, step < 1 ? 1 : 0), left + 3, 12);
    }
    const mid = (h - 10) / 2;
    ctx.fillStyle = '#3c404b'; ctx.fillRect(0, mid, w, 1);
    if (item) {
      ctx.fillStyle = '#e9f55a12';
      ctx.fillRect(x(item.start) * w, 17, (item.end - item.start) * w / view.width, h - 17);
    }
    if (state.track) {
      const { peaks, binsPerSecond } = state.track;
      for (let px = 0; px < w; px += 2) {
        const t = view.start + px * view.width / w;
        const stop = Math.min(peaks.length, Math.ceil((t + 2 * view.width / w) * binsPerSecond));
        let peak = 0;
        for (let k = Math.floor(t * binsPerSecond); k < stop; k++) peak = Math.max(peak, peaks[k]);
        const size = Math.sqrt(peak) * (mid - 19);
        ctx.fillStyle = item && t >= item.start && t <= item.end ? '#e9f55a' : '#9294c0';
        ctx.fillRect(px, mid - size, 1.5, size * 2);
      }
    }
    function block(row, active) {
      if (row.end < view.start || row.start > view.end) return;
      const left = Math.max(0, x(row.start) * w);
      const width = Math.max(1, Math.min(w, x(row.end) * w) - left - 2);
      ctx.fillStyle = active ? '#e9f55a' : '#363948';
      ctx.fillRect(left, h - 24, width, 22);
      if (width < 24) return;
      ctx.save(); ctx.beginPath(); ctx.rect(left, h - 24, width - 4, 22); ctx.clip();
      ctx.fillStyle = active ? '#242616' : '#e1e2ed';
      ctx.font = '12px sans-serif'; ctx.fillText(row.text.slice(0, 200), left + 6, h - 9); ctx.restore();
    }
    for (const row of state.project.lines) if (row.id !== item?.id) block(row, false);
    if (item) block(item, true);
    position(state.current);
  }

  function position(time) {
    if (!view || root.hidden) return;
    cursor.hidden = !visible(time);
    if (!cursor.hidden) cursor.style.left = x(time) * 100 + '%';
  }
  function follow() {
    frame = null;
    if (!state.audio || state.audio.paused) return;
    checkPlaybackEnd();
    const time = state.audio.currentTime;
    if (view && !drag && !visible(time) && $('#follow').checked) { center = time; draw(); }
    position(time);
    preview?.(time);
    frame = requestAnimationFrame(follow);
  }
  function sync(seeking = false) {
    if (seeking && view && !visible(state.current)) { center = state.current; draw(); }
    position(state.current);
    if (state.audio && !state.audio.paused && !frame) frame = requestAnimationFrame(follow);
  }
  root.addEventListener('click', (event) => {
    const mode = event.target.dataset.wave;
    if (!mode || !view) return;
    if (!duration()) return;
    if (mode === 'focus') return focus();
    const item = selected();
    const mid = item && (item.start + item.end) / 2;
    center = item && visible(mid) && !visible(state.current) ? mid :
      visible(state.current) ? state.current : (view.start + view.end) / 2;
    span = mode === 'all' ? duration() : clamp(view.width * (mode === 'in' ? 0.5 : 2), 1, duration());
    draw();
  });
  canvas.addEventListener('click', (event) => {
    const time = view.start + event.offsetX / canvas.clientWidth * view.width;
    const contains = (row) => row && row.start <= time && time < row.end;
    const item = event.offsetY >= canvas.clientHeight - 25 && (contains(selected()) ? selected() : state.project.lines.findLast(contains));
    jump(time, item?.id);
  });

  function finish(apply) {
    if (!drag) return;
    const { item, edge, preview, pointer, handle } = drag;
    drag = null;
    if (handle.hasPointerCapture(pointer)) handle.releasePointerCapture(pointer);
    if (apply && selected() === item && item[edge] !== preview[edge]) commit(edge, preview[edge]);
    draw();
  }
  for (const handle of handles) {
    const edge = handle.dataset.edge;
    handle.addEventListener('pointerdown', (event) => {
      const item = selected();
      if (!item || drag || event.button !== 0) return;
      state.audio?.pause(); state.audition = null;
      handle.setPointerCapture(event.pointerId);
      drag = { item, edge, preview: { ...item }, pointer: event.pointerId, handle, origin: event.clientX, scale: view.width / canvas.clientWidth };
    });
    function preview(event) {
      if (event.pointerId !== drag?.pointer) return;
      const time = drag.item[edge] + (event.clientX - drag.origin) * drag.scale;
      drag.preview[edge] = boundaryTime(drag.item, edge, clamp(time, view.start, view.end), duration());
      draw();
    }
    handle.addEventListener('pointermove', preview);
    handle.addEventListener('pointerup', (event) => {
      if (event.pointerId !== drag?.pointer) return;
      if (event.clientX !== drag.origin || drag.preview[edge] !== drag.item[edge]) preview(event);
      finish(true);
    });
    for (const type of ['pointercancel', 'lostpointercapture']) handle.addEventListener(type, (event) => {
      if (event.pointerId === drag?.pointer) finish(false);
    });
    handle.addEventListener('keydown', (event) => {
      const item = selected();
      if (!item || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault();
      const delta = (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 0.1 : 0.01);
      const value = boundaryTime(item, edge, item[edge] + delta, duration());
      if (value !== item[edge]) commit(edge, value);
    });
  }
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') finish(false); });
  new ResizeObserver(draw).observe(track);
  return { draw, sync, focus, reset() { finish(false); center = 0; span = 30; lastId = null; draw(); } };
}
