/* util.js — 职责：通用工具（$ / clamp / two / 时间格式化）与编辑即暂停。
 * 依赖：state.js（el）。 */
'use strict';

import { el } from './state.js';

var $ = function (id) { return document.getElementById(id); };

export { $ };

/* ------------------------------ 工具 ------------------------------ */

export function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

export function two(n) { return n < 10 ? '0' + n : String(n); }

export function fmtTime(ms) {
  var v = Math.max(0, Math.round(ms || 0));
  var m = Math.floor(v / 60000);
  var s = (v % 60000) / 1000;
  return two(m) + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
}

export function fmtDur(ms) {
  return (Math.max(0, ms) / 1000).toFixed(2) + 's';
}

export function fmtClock(ms) {
  var v = Math.max(0, Math.round(ms || 0));
  var m = Math.floor(v / 60000);
  var s = (v % 60000) / 1000;
  return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
}

/* 编辑即暂停：所有改动（拖边界/增删字/改字/撤销/提交文本框）都不该边播边改，
 * 否则播放推进会把“当前行”从正在编辑的行上带走。 */
export function pausePlayback() {
  var p = el.player;
  if (p && !p.paused) {
    try { p.pause(); } catch (e) { /* ignore */ }
  }
}
