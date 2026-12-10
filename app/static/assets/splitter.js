/* splitter.js — 职责：舞台行（视频+文本）与波形行（歌词行+波形）之间的上下比例分隔条。
 * 依赖：state.js（el）、util.js（clamp）。
 *
 * 设计（12-05）：上下两段高度不再由 :root 里的死 px 决定。两行都是 flex-basis:0，
 * 由 .app-main 上的 --stage-flex / --wave-flex 两个"份数"分剩余空间；本模块只负责算份数：
 *   份数 = r : (1-r)，r = 舞台行占"两行合计高度"的比例，默认 0.5（上下各一半）。
 * 拖动只改这两个 CSS 变量（不写内联 height），所以窗口再缩放比例照样保持——
 * flex 分配的是剩余空间，resize 时不用重算，也不用监听 window resize。
 * 份数存 localStorage（全局，不按工程），刷新后保持；双击分隔条回到 5:5。
 * 波形行的 .wave-wrap 是弹性块，拖大下半区时变大的是波形本身，字块条/播放条保持原高。 */
'use strict';

import { el } from './state.js';
import { clamp } from './util.js';

var KEY = 'lyricsAlign.splitRatio';
var DEFAULT_RATIO = 0.5;
var MIN_RATIO = 0.15; /* 极端下限：拖成一条线后就找不到分隔条了 */
var MAX_RATIO = 0.85;
var MIN_STAGE = 180; /* 舞台行最小高：视频不至于被压成一条缝 */
var MIN_WAVE = 280; /* 波形行最小高：波形 ~110 + 滚动条 14 + 字块条 88 + 播放条 48 + 三处间距 20 */

function readRatio() {
  try {
    var v = parseFloat(window.localStorage.getItem(KEY));
    if (isFinite(v) && v > 0 && v < 1) return clamp(v, MIN_RATIO, MAX_RATIO);
  } catch (e) {
    /* 隐私模式/禁用 localStorage：用默认比例 */
  }
  return DEFAULT_RATIO;
}

function saveRatio(r) {
  try {
    window.localStorage.setItem(KEY, String(r));
  } catch (e) {
    /* 存不了就算了，不影响当前会话 */
  }
}

function applyRatio(r) {
  if (!el.appMain) return;
  el.appMain.style.setProperty('--stage-flex', String(r));
  el.appMain.style.setProperty('--wave-flex', String(1 - r));
  /* 无障碍：分隔条靠方向键改变状态，要让读屏器能把新比例读出来 */
  var sp = el.splitter;
  if (sp) sp.setAttribute('aria-valuenow', String(Math.round(r * 100)));
}

function currentRatio() {
  var v = el.appMain ? parseFloat(el.appMain.style.getPropertyValue('--stage-flex')) : NaN;
  return isFinite(v) ? v : DEFAULT_RATIO;
}

function setRatio(r, persist) {
  var v = clamp(r, MIN_RATIO, MAX_RATIO);
  applyRatio(v);
  if (persist) saveRatio(v);
}

/* 指针位置换算比例：分母取"两行合计高度"（不含顶栏/内边距/分隔条），
 * 这样指针始终咬住分隔条，不会越拖越偏。
 * 两行的最小高度在这里换算成比例上下限，所以拖到底也压不坏布局。
 * 放不下时返回 null（而不是 0.5）：调用方跳过本次应用，
 * 否则矮窗口下随便一拖就会把用户存在 localStorage 的比例默默重置成 5:5。 */
function ratioFromY(clientY) {
  var st = el.stage.getBoundingClientRect();
  var total = st.height + el.waveRow.getBoundingClientRect().height;
  if (total <= 0) return null;
  var lo = Math.max(MIN_RATIO, MIN_STAGE / total);
  var hi = Math.min(MAX_RATIO, 1 - MIN_WAVE / total);
  if (lo >= hi) return null; /* 窗口矮到两行最小高都放不下：保留当前比例不动 */
  return clamp((clientY - st.top) / total, lo, hi);
}

export function bindSplitter() {
  var sp = el.splitter;
  if (!sp || !el.appMain || !el.stage || !el.waveRow) return;

  setRatio(readRatio(), false);

  var dragging = false;
  var moved = false; /* 拖动期间是否真的应用过比例（矮到放不下时一次都不会应用） */

  sp.addEventListener('pointerdown', function (e) {
    if (e.button !== 0) return;
    e.preventDefault();
    /* preventDefault 会抑制默认聚焦，但 tooltip 承诺了"聚焦后 ↑↓ 微调"，
     * 所以鼠标按下时手动聚焦（preventScroll 避免抢走页面滚动） */
    try {
      sp.focus({ preventScroll: true });
    } catch (err) {
      /* ignore */
    }
    dragging = true;
    moved = false;
    document.body.classList.add('split-dragging');
    try {
      sp.setPointerCapture(e.pointerId);
    } catch (err) {
      /* 老浏览器不支持指针捕获时仍能靠 pointermove 兜住 */
    }
  });

  sp.addEventListener('pointermove', function (e) {
    if (!dragging) return;
    e.preventDefault();
    var next = ratioFromY(e.clientY);
    if (next !== null) {
      applyRatio(next); /* null = 两行最小高都放不下，本次忽略 */
      moved = true;
    }
  });

  var endDrag = function (e) {
    if (!dragging) return;
    dragging = false;
    document.body.classList.remove('split-dragging');
    try {
      sp.releasePointerCapture(e.pointerId);
    } catch (err) {
      /* ignore */
    }
    /* 只在真的动过比例时存盘：否则矮到放不下时一次空洞的拖动
     * 会把用户之前存的比例默默写成当前值（0.85 → 0.5）。 */
    if (moved) saveRatio(currentRatio());
    moved = false;
  };
  sp.addEventListener('pointerup', endDrag);
  sp.addEventListener('pointercancel', endDrag);

  /* 双击恢复 5:5（同时把记忆写成默认值，免得下次刷新又被旧比例盖回去） */
  sp.addEventListener('dblclick', function () {
    setRatio(DEFAULT_RATIO, true);
  });

  /* 键盘：↑ 舞台变小 / ↓ 舞台变大（Shift 跨 5%），Home 回默认。
   * 分隔条自身带 tabindex，所以只有聚焦在它上面时才响应，不抢全局快捷键。 */
  sp.addEventListener('keydown', function (e) {
    var base = currentRatio();
    var step = e.shiftKey ? 0.05 : 0.02;
    var next;
    if (e.key === 'ArrowUp') next = base - step;
    else if (e.key === 'ArrowDown') next = base + step;
    else if (e.key === 'Home') next = DEFAULT_RATIO;
    else return;
    e.preventDefault();
    /* 必须拦断冒泡：keyboard.js 在 document 上监听 ↑↓ 做“上一行/下一行 + seek”，
     * 且不检查 defaultPrevented；不拦就会出现“拖比例的同时把当前行和播放头也改了”。 */
    e.stopPropagation();
    setRatio(next, true);
  });
}
