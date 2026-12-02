/* util.js — 职责：通用工具（$ / clamp / two / 时间格式化）。
 * 依赖：无。 */
'use strict';

var $ = function (id) { return document.getElementById(id); };

/* ------------------------------ 工具 ------------------------------ */

function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

function two(n) { return n < 10 ? '0' + n : String(n); }

function fmtTime(ms) {
  var v = Math.max(0, Math.round(ms || 0));
  var m = Math.floor(v / 60000);
  var s = (v % 60000) / 1000;
  return two(m) + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
}

function fmtDur(ms) {
  return (Math.max(0, ms) / 1000).toFixed(2) + 's';
}

function fmtClock(ms) {
  var v = Math.max(0, Math.round(ms || 0));
  var m = Math.floor(v / 60000);
  var s = (v % 60000) / 1000;
  return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
}
