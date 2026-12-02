/* viewport.js — 职责：横向滚动条（滑块几何与拖动 / 滚轮交互）。
 * 依赖：state.js（S/el/rt）、util.js（clamp / fmtClock）。 */
'use strict';

import { S, el, rt } from './state.js';
import { clamp, fmtClock } from './util.js';

/* ---------------------------- 横向滚动条 ---------------------------- */

/* 滑块几何：left = viewStart / dur，宽 = 可见跨度 / dur；最小 24px 便于深处抓取 */
export function updateScroll() {
  var track = el.waveScroll;
  var thumb = el.waveScrollThumb;
  if (!track || !thumb) return;
  var dur = S.durationMs;
  var trackW = track.clientWidth;
  if (!rt.view || !dur || !trackW || !rt.view.w) {
    track.style.visibility = 'hidden';
    return;
  }
  track.style.visibility = 'visible';
  var span = Math.min(rt.view.w / rt.view.pxPerMs, dur);
  var start = clamp(rt.view.viewStart, 0, dur);
  var w = Math.min(trackW, Math.max(24, span / dur * trackW));
  var left = start / dur * trackW;
  if (left + w > trackW) left = Math.max(0, trackW - w);
  thumb.style.left = left.toFixed(1) + 'px';
  thumb.style.width = w.toFixed(1) + 'px';
  track.title = fmtClock(start) + ' – ' + fmtClock(start + span) + ' / ' + fmtClock(dur);
}

export function bindScroll() {
  var track = el.waveScroll;
  var thumb = el.waveScrollThumb;
  if (!track || !thumb) return;
  var drag = null;

  function trackW() { return track.clientWidth || 1; }

  /* 拖滑块：跨度不变，只改 viewStart；像素→时间按整条轨道宽换算 */
  thumb.addEventListener('mousedown', function (e) {
    if (e.button !== 0 || !rt.view || !S.durationMs) return;
    e.preventDefault();
    e.stopPropagation();
    drag = { startX: e.clientX, startView: rt.view.viewStart };
    track.classList.add('dragging');
    document.body.style.cursor = 'grabbing';
  });

  /* 点轨道空白：该处居中，夹在 [0, dur-span]（setViewStart 内部已夹） */
  track.addEventListener('mousedown', function (e) {
    if (e.button !== 0 || !rt.view || !S.durationMs) return;
    e.preventDefault();
    var rect = track.getBoundingClientRect();
    var t = (e.clientX - rect.left) / trackW() * S.durationMs;
    var span = rt.view.w / rt.view.pxPerMs;
    rt.view.setViewStart(t - span / 2);
  });

  /* 滑块上滚轮：横向平移（向上/向左 = 左移），方便触控板 */
  track.addEventListener('wheel', function (e) {
    if (!rt.view || !S.durationMs) return;
    e.preventDefault();
    var d = e.deltaY !== 0 ? e.deltaY : e.deltaX;
    rt.view.panBy(-d);
  }, { passive: false });

  window.addEventListener('mousemove', function (e) {
    if (!drag || !rt.view) return;
    var dx = e.clientX - drag.startX;
    rt.view.setViewStart(drag.startView + dx / trackW() * S.durationMs);
  });

  window.addEventListener('mouseup', function () {
    if (!drag) return;
    drag = null;
    track.classList.remove('dragging');
    document.body.style.cursor = '';
  });
}
