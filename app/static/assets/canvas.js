/* canvas.js — 职责：WaveView / WordBar 共用的 canvas 工具与主题色。
 * 依赖：无（纯原生 canvas / DOM 工具，无第三方依赖）。
 * 这里只放两边逐字相同的公共逻辑：主题色、数值夹取、时间格式化、画布尺寸适配、
 * 鼠标横向坐标、resize 监听、当前字的边界命中。绘制算法仍各自留在视图文件里。 */
'use strict';

export const C = {
  bg: '#ffffff',
  wave: '#3d4553',
  playhead: '#185fa5',
  accent: '#e24b4a',
  textLabel: '#86909c',
  grid: '#eef0f4',
  rulerBg: '#fafbfc',
  selFill: 'rgba(24,95,165,0.10)',
  selLine: 'rgba(24,95,165,0.55)',
  /* 行区间标注：当前行铺浅蓝底纹，非当前行只画顶部细色条，波形始终是主角 */
  lineBand: 'rgba(24,95,165,0.10)',
  lineTick: 'rgba(24,95,165,0.22)',
  wordBand: 'rgba(226,75,74,0.10)',
  wordLine: 'rgba(226,75,74,0.38)',
  gap: '#f0f2f5',
  blockFill: '#ffffff',
  blockBorder: '#d9dce3',
  barBg: '#fafbfc',
  hint: '#b7bec9'
};

export function clamp(v, a, b) {
  return v < a ? a : (v > b ? b : v);
}

export function cssNum(ms) {
  return (Math.round(ms) / 1000).toFixed(2) + 's';
}

/* 画布尺寸适配：按 CSS 尺寸 × dpr 设置位图大小，只设尺寸不 draw。
 * 返回 { dpr, w, h }，调用方据此保存视图尺寸并决定何时重绘。 */
export function fitCanvas(cv) {
  var rect = cv.getBoundingClientRect();
  var dpr = window.devicePixelRatio || 1;
  var w = Math.max(1, Math.round(rect.width));
  var h = Math.max(1, Math.round(rect.height));
  var pw = Math.round(w * dpr);
  var ph = Math.round(h * dpr);
  if (cv.width !== pw || cv.height !== ph) {
    cv.width = pw;
    cv.height = ph;
  }
  return { dpr: dpr, w: w, h: h };
}

export function localX(cv, e) {
  var r = cv.getBoundingClientRect();
  return e.clientX - r.left;
}

/* 监听画布所在容器尺寸变化（外加窗口 resize），有变化就回调。
 * 没有 ResizeObserver 时只保留 window resize，返回 null。 */
export function observeResize(cv, cb) {
  var ro = null;
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(function () { cb(); });
    ro.observe(cv.parentElement || cv);
  }
  window.addEventListener('resize', function () { cb(); });
  return ro;
}

/* 边界命中只查当前选中字（只有选中字的边界可拖）。
 * 紧贴字共享同一毫秒时（前字 end == 后字 start），归属当前选中字，避免被邻居抢走。
 * 命中返回 { kind, word, dist }；WordBar 需要的话再自行补 line。 */
export function hitWordBoundary(x, timeToX, lines, curLine, curWord) {
  var line = lines[curLine];
  if (!line || !line.words) return null;
  if (curWord < 0 || !line.words[curWord]) return null;
  var wd = line.words[curWord];
  var best = null;
  var pairs = [[wd.start_ms, 'start'], [wd.end_ms, 'end']];
  for (var p = 0; p < 2; p++) {
    var d = Math.abs(timeToX(pairs[p][0]) - x);
    if (d <= 5.5 && (!best || d < best.dist)) {
      best = { kind: pairs[p][1], word: curWord, dist: d };
    }
  }
  return best;
}
