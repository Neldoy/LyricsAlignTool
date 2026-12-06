/* lines.js — 职责：行列表渲染、当前行 / 选字状态、列表-波形-编辑器三向联动。
 * 依赖：state.js（S/el/rt）、util.js（clamp / fmtDur）、model.js、status.js、editor.js、playback.js。 */
'use strict';

import { S, el, rt } from './state.js';
import { clamp, fmtDur } from './util.js';
import { curWord, lineQuality, findPlayingLine } from './model.js';
import { updateDirtyUI, preTextDirty } from './status.js';
import { renderPreText, editorValue, draftRowTop, scheduleDraftHl } from './editor.js';
import { preBlockMeta, preBlockAtCaret } from './pre_text.js';
import { seekTo } from './playback.js';

var rafId = 0;
var pendingRebuild = false;

/* ------------------------------ 渲染 ------------------------------ */

export function refresh(rebuild) {
  if (rebuild) renderList();
  /* 预处理模式：模型变了（波形拖时间等）且 textarea 未聚焦时重生成内容；
   * 聚焦时不覆盖用户正在编辑的文本（方案：聚焦优先）。 */
  if (S.rev !== S.preGenRev) renderPreText(false);
  renderPanel();
  if (rt.view) rt.view.draw();
  if (rt.bar) rt.bar.draw();
}

export function scheduleRefresh(rebuild) {
  pendingRebuild = pendingRebuild || !!rebuild;
  if (rafId) return;
  rafId = requestAnimationFrame(function () {
    rafId = 0;
    var rb = pendingRebuild;
    pendingRebuild = false;
    refresh(rb);
  });
}

/* 行列表的逐行渲染缓存：行数不变时只写真正变了的行。
 * 播放推进/拖动每次换行都会 refresh，整列 5000 行重写 textContent 会明显卡；
 * 缓存里存已渲染的文本/时长/title/class，未变化就完全不碰 DOM。 */
var listCache = [];
var listActive = -1;
var listCountText = null;
var listEmpty = false;   /* 首次 0 行也要渲染“暂无歌词行”，不能只看 cache 是否非空 */

function renderList() {
  var n = S.lines.length;
  var i;
  if (!n) {
    if (!listEmpty) {
      var empty = document.createElement('div');
      empty.className = 'line-empty';
      empty.textContent = '暂无歌词行';
      el.lineList.replaceChildren(empty);
      listCache = [];
      listActive = -1;
      listEmpty = true;
    }
    if (listCountText !== '0 行') {
      el.lineCount.textContent = '0 行';
      listCountText = '0 行';
    }
    return;
  }
  /* 行数不变时原地更新，不重建节点：避免选中/拖动刷新时整列 DOM 重建（闪烁、滚动位置丢失） */
  var rows = el.lineList.querySelectorAll('.line-item');
  var rebuilt = rows.length !== n;
  if (rebuilt) {
    var frag = document.createDocumentFragment();
    for (i = 0; i < n; i++) {
      var row = document.createElement('div');
      row.className = 'line-item';
      row.setAttribute('data-i', String(i));
      var no = document.createElement('span');
      no.className = 'li-no';
      var tx = document.createElement('span');
      tx.className = 'li-text';
      var du = document.createElement('span');
      du.className = 'li-dur';
      row.appendChild(no);
      row.appendChild(tx);
      row.appendChild(du);
      frag.appendChild(row);
    }
    el.lineList.replaceChildren(frag);
    rows = el.lineList.querySelectorAll('.line-item');
    listCache = new Array(n);
    listActive = -1;
    listEmpty = false;
  }
  for (i = 0; i < n; i++) {
    var l = S.lines[i];
    var q = lineQuality(l);
    var text = l.text || '';
    var dur = fmtDur(l.end_ms - l.start_ms);
    var title = q.reasons.length ? q.reasons.join('；') : '';
    var cls = i === S.curLine ? 'line-item active' : 'line-item';
    var noText = String(i + 1);
    var cached = listCache[i];
    if (cached && cached.text === text && cached.dur === dur &&
        cached.title === title && cached.cls === cls && cached.no === noText) {
      continue;
    }
    var elRow = rows[i];
    /* 质量告警只留在 title 里，不再给行加 bad/warn 配色（列表保持黑字灰号） */
    if (cached ? cached.cls !== cls : elRow.className !== cls) elRow.className = cls;
    if (cached ? cached.title !== title : elRow.title !== title) elRow.title = title;
    if (cached ? cached.no !== noText : elRow.children[0].textContent !== noText) {
      elRow.children[0].textContent = noText;
    }
    if (cached ? cached.text !== text : elRow.children[1].textContent !== text) {
      elRow.children[1].textContent = text;
    }
    if (cached ? cached.dur !== dur : elRow.children[2].textContent !== dur) {
      elRow.children[2].textContent = dur;
    }
    listCache[i] = { text: text, dur: dur, title: title, cls: cls, no: noText };
  }
  var countText = lineCountText();
  if (countText !== listCountText) {
    el.lineCount.textContent = countText;
    listCountText = countText;
  }
  /* 当前行是唯一状态（选中与播放同一行）；只有活动行变了才滚动，避免每帧抢滚动位置 */
  var active = S.curLine >= 0 && S.curLine < n ? S.curLine : -1;
  if (rebuilt || active !== listActive) {
    if (active >= 0 && rows[active] && rows[active].scrollIntoView) {
      rows[active].scrollIntoView({ block: 'nearest' });
    }
    listActive = active;
  }
}

/* 左列表标题：文本里语音行数与模型行数不一致时把两个数都写出来（§6.1），否则用户以为新行丢了 */
function lineCountText() {
  var n = S.lines.length;
  if (preTextDirty() && el.draftEditor) {
    var c = preBlockMeta(editorValue()).length;
    if (c !== n) return n + ' 行 · 文本 ' + c + ' 条语音行（未提交）';
  }
  return n + ' 行';
}

/* 文本框输入后只刷这个标题（不重建列表） */
export function syncLineCount() {
  if (el.lineCount) el.lineCount.textContent = lineCountText();
}

/* 索引型联动的门（§6.5）：文本脏且块数 ≠ 行数时，第 i 块 ≠ 第 i 行，禁用按索引挪光标；
 * 块数相等（只改数字/只改字）时索引精确，联动保留。 */
export function linkageMismatch() {
  if (!preTextDirty() || !el.draftEditor) return false;
  return preBlockMeta(editorValue()).length !== S.lines.length;
}

/* 只把"当前行"挪到 idx 给波形展开 / 列表高亮用：不 seek、不动文本光标（§6.5 脏期）。
 * 行没变就不动视口：脏期光标在同一块内移动时，别把放大看细节的视口弹回整行。 */
export function focusLineSoft(idx) {
  if (!S.lines.length) return;
  var next = clamp(idx, 0, S.lines.length - 1);
  var sameLine = next === S.curLine;
  S.curLine = next;
  S.curWord = -1;
  renderList();
  renderPanel();
  if (rt.bar) rt.bar.draw();
  if (!sameLine) zoomToLineIndex(S.curLine);
  scrollListToLine(S.curLine);
}

export function scrollListToLine(i) {
  if (!el.lineList) return;
  var row = el.lineList.querySelector('.line-item[data-i="' + i + '"]');
  if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
}

/* 与 zoomToLine 同口径，但按行索引（不需要先选中字；不 seek、不播放）。 */
function zoomToLineIndex(i) {
  var l = S.lines[i];
  if (!rt.view || !l) return;
  rt.view.zoomToRange(l.start_ms - 300, l.end_ms + 300);
}

/* 列表/波形 → 文本框：把光标放到该块 [字幕] 行首（不 focus），滚入可视，
 * 并刷新 #draftHl；同时记录块号，让下一帧 editor 同步不反过来触发导航。 */
export function highlightPreBlock(i) {
  if (!S.lines[i] || !el.draftEditor) return;
  if (linkageMismatch()) { scrollListToLine(i); return; } /* 块数 ≠ 行数：索引不可信，只滚列表 */
  var meta = preBlockMeta(editorValue());
  var b = meta[i];
  if (!b) return;
  var ta = el.draftEditor;
  S.navGuard++;
  try {
    S.lastPreBlock = b.block;
    S.curLine = i;
    ta.selectionStart = b.charStart;
    ta.selectionEnd = b.charStart;
    scrollListToLine(i);
    var top = draftRowTop(ta.value.slice(0, b.charStart));
    var cs = window.getComputedStyle(ta);
    var lh = parseFloat(cs.lineHeight);
    if (!isFinite(lh) || lh <= 0) lh = 28.5;
    if (top < ta.scrollTop) ta.scrollTop = Math.max(0, top - 4);
    else if (top + lh > ta.scrollTop + ta.clientHeight) {
      ta.scrollTop = Math.max(0, top + lh - ta.clientHeight + 4);
    }
    scheduleDraftHl();
  } finally {
    S.navGuard--;
  }
}

/* 合并后的唯一状态：当前行 = 播放头所在行（选中与播放同一行）。
 * 播放推进/拖动播放头跨行时，左列表、本行波形、文本框高亮、波形展开一起换到新行；
 * 行没变就什么都不做。编辑器聚焦时不抢光标（用户正在输入）。 */
export function followPlayhead(ms) {
  if (!S.lines.length) return false;
  var idx = findPlayingLine(Math.max(0, Math.round(ms || 0)));
  if (idx < 0 || idx === S.curLine) return false;
  S.curLine = idx;
  S.curWord = -1;
  renderList();               /* 只刷左列表 active/滚动，不重建文本框 */
  renderPanel();
  if (rt.bar) rt.bar.draw();        /* 清掉字块条上的旧当前字 */
  zoomToLineIndex(idx);       /* 波形展开到当前句（播放推进只在换行时动一次） */
  scrollListToLine(idx);
  if (document.activeElement !== el.draftEditor) highlightPreBlock(idx);
  return true;
}

/* 编辑时把当前行拉回光标所在块：播放跟随可能把当前行带走，
 * 动手编辑（编辑即暂停）后以光标块为准，并把它 seek 到播放头。 */
export function adoptCaretLine() {
  if (!el.draftEditor || !S.lines.length) return;
  var pos = el.draftEditor.selectionStart == null ? 0 : el.draftEditor.selectionStart;
  var b = preBlockAtCaret(pos, preBlockMeta(editorValue()));
  if (b <= 0 || b > S.lines.length) return;
  var mismatch = linkageMismatch();
  S.lastPreBlock = b;
  if (mismatch) { focusLineSoft(b - 1); return; }
  if (b - 1 !== S.curLine) selectLine(b - 1, { seek: true });
}

/* 右侧面板是字幕/语音文本框（#editorPanel / #draftEditor）。
 * 这里只刷新随选中状态联动的东西：竖条"前/后添字、删字"可用性、脏位/角标/按钮。 */
export function renderPanel() {
  var w = curWord();
  var hasWord = !!w;
  if (el.btnAddWordPrev) el.btnAddWordPrev.disabled = !hasWord;
  if (el.btnAddWordNext) el.btnAddWordNext.disabled = !hasWord;
  if (el.btnDelWord) el.btnDelWord.disabled = !hasWord;
  /* 本行波形：按当前句（S.curLine）展开，不要求选中字。 */
  if (el.btnZoomLine) {
    var hasLine = !!(S.lines.length && S.curLine >= 0 && S.curLine < S.lines.length);
    el.btnZoomLine.disabled = !hasLine;
    el.btnZoomLine.title = '本行波形：展开到当前句';
  }
  updateDirtyUI(); /* 含 #editorState 角标 */
}

/* 显式选择某行：合并后“当前行”同时是编辑对象和播放位置，
 * 选择即把播放头带到该行，让左列表/本行波形/波形展开/文本框高亮一致。
 * opts.word：要选中的字（缺省不选字）；opts.seek=false 只用于同一行内选字；
 * opts.zoomAll：显式跳转（左列表 / 问题定位），同一行也强制缩放到整行。
 * 默认只在“行变了”时缩放，同一行内选字不动视口（放大看细节时不被弹回整行）。 */
export function selectLine(idx, opts) {
  opts = opts || {};
  if (!S.lines.length) return;
  idx = clamp(idx, 0, S.lines.length - 1);
  var l = S.lines[idx];
  var sameLine = idx === S.curLine;
  S.curLine = idx;
  if (opts.word != null) {
    var maxW = l.words && l.words.length ? l.words.length - 1 : 0;
    S.curWord = clamp(opts.word, 0, maxW);
  } else {
    S.curWord = -1;
  }
  if (opts.seek) {
    var w = (S.curWord >= 0 && l.words) ? l.words[S.curWord] : null;
    seekTo(w ? w.start_ms : l.start_ms, true, { follow: false });
  }
  renderList();
  renderPanel();
  if (rt.bar) rt.bar.draw();
  if (!sameLine || opts.zoomAll) zoomToLineIndex(idx);
  scrollListToLine(idx);
}

export function setCurrent(line, word, opts) {
  selectLine(line, {
    word: word == null ? 0 : word,
    seek: !!(opts && opts.seek),
    zoomAll: !!(opts && opts.zoomAll)
  });
}

export function stepWord(dir) {
  if (!S.lines.length) return;
  var l = S.lines[S.curLine];
  var n = l.words ? l.words.length : 0;
  var line = S.curLine;
  var word = S.curWord;
  if (word < 0) word = 0; /* 未选中时走字从本行首字开始 */
  if (dir > 0) {
    if (word < n - 1) word++;
    else if (line < S.lines.length - 1) { line++; word = 0; }
  } else {
    if (word > 0) word--;
    else if (line > 0) {
      line--;
      var prev = S.lines[line].words || [];
      word = Math.max(0, prev.length - 1);
    }
  }
  setCurrent(line, word, { seek: true });
}

export function gotoLine(line) {
  if (!S.lines.length) return;
  setCurrent(clamp(line, 0, S.lines.length - 1), 0, { seek: true });
}

/* ------------------------------ 缩放 ------------------------------ */

/* 按当前句（行）展开，不要求选中字。 */
export function zoomToLine() {
  if (S.curLine >= 0 && S.curLine < S.lines.length) zoomToLineIndex(S.curLine);
}

export function bindLineList() {
  el.lineList.addEventListener('click', function (e) {
    var row = e.target && e.target.closest ? e.target.closest('.line-item') : null;
    if (!row) return;
    var idx = parseInt(row.getAttribute('data-i'), 10);
    if (!isFinite(idx)) return;
    setCurrent(idx, 0, { seek: true, zoomAll: true });
    highlightPreBlock(idx);   /* 光标落到该块 [字幕] 行首（不 focus）；波形由 selectLine 展开 */
  });
}
