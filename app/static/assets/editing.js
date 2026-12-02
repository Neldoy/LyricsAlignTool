/* editing.js — 职责：撤销栈 + 时间/文本编辑 + 字块条就地改字。
 * 依赖：state.js（S/el/rt）、util.js（clamp）、model.js、status.js、lines.js。 */
'use strict';

import { S, el, rt } from './state.js';
import { clamp } from './util.js';
import { recomputeLine, reflowLine, curLine, curWord, snapshot } from './model.js';
import { toast, markDirty } from './status.js';
import { refresh, scheduleRefresh, renderPanel } from './lines.js';

var UNDO_LIMIT = 60;

/* 字块条上正在就地编辑的字序号（-1 = 无） */
var editingWord = -1;

/* ------------------------------ 撤销 ------------------------------ */

export function pushUndo() {
  S.undo.push(snapshot());
  if (S.undo.length > UNDO_LIMIT) S.undo.shift();
  S.redo.length = 0;
  markDirty();
}

function restore(s) {
  closeWordEditor();
  S.lines = s.lines;
  S.curLine = s.curLine;
  S.curWord = s.curWord;
  markDirty();
  refresh(true);
}

export function undo() {
  if (!S.undo.length) { toast('没有可撤销的操作'); return; }
  S.redo.push(snapshot());
  restore(S.undo.pop());
  toast('已撤销');
}

export function redo() {
  if (!S.redo.length) { toast('没有可重做的操作'); return; }
  S.undo.push(snapshot());
  restore(S.redo.pop());
  toast('已重做');
}

/* --------------------------- 时间编辑 --------------------------- */

/* 所有起止时间修改（拖边界/点按/输入框/键盘/播放头）的唯一入口。
 * 贴合：start 不得进入前字（至少 prev.end+1），end 不得进入后字（至多 next.start-1）；
 * 交换：start 滑过自己的 end（或 end 滑过 start）时两根光标互换身份，永远保持 start ≤ end。
 * 返回编辑后被拖光标的新身份（'start'/'end'），拖拽手势据此在跨越后继续控制同一根光标。 */
export function editWordAt(idx, kind, ms, opts) {
  /* opts.line：字块条上点到别的行时由调用方指定目标行，缺省仍是当前行 */
  var l = (opts && opts.line != null) ? S.lines[opts.line] : curLine();
  if (!l || !l.words || !l.words[idx]) return kind;
  if (!opts || !opts.noUndo) pushUndo();
  var v = Math.round(ms);
  v = clamp(v, 0, S.durationMs || v);
  var w = l.words[idx];
  var prev = idx > 0 ? l.words[idx - 1] : null;
  var next = idx < l.words.length - 1 ? l.words[idx + 1] : null;
  if (kind === 'start') {
    if (prev && v < prev.end_ms + 1) v = prev.end_ms + 1;
    if (v > w.end_ms) {
      var oldEnd = w.end_ms;
      var upper = next ? next.start_ms - 1 : Infinity;
      if (upper > oldEnd) {
        /* 起点滑过终点：两光标交换，被拖光标变成 end，最多贴到后字 start-1 */
        w.start_ms = oldEnd;
        w.end_ms = Math.min(v, upper);
        kind = 'end';
      }
      /* 放不下（后字紧贴/重叠）：不动，宁可拖不动也不压到邻字 */
    } else {
      w.start_ms = v;
    }
  } else {
    if (next && v > next.start_ms - 1) v = next.start_ms - 1;
    if (v < w.start_ms) {
      var oldStart = w.start_ms;
      var lower = prev ? prev.end_ms + 1 : -Infinity;
      if (lower < oldStart) {
        /* 终点滑过起点：两光标交换，被拖光标变成 start，最多贴到前字 end+1 */
        w.start_ms = Math.max(v, lower);
        w.end_ms = oldStart;
        kind = 'start';
      }
      /* 放不下（前字紧贴/重叠）：不动 */
    } else {
      w.end_ms = v;
    }
  }
  recomputeLine(l);
  markDirty();
  scheduleRefresh(false);
  return kind;
}

export function shiftLine(delta, opts) {
  var l = curLine();
  if (!l || !l.words || !l.words.length) return;
  if (!opts || !opts.noUndo) pushUndo();
  var minStart = l.words[0].start_ms;
  for (var i = 1; i < l.words.length; i++) {
    if (l.words[i].start_ms < minStart) minStart = l.words[i].start_ms;
  }
  var d = Math.round(delta);
  if (minStart + d < 0) d = -minStart;
  if (!d) return;
  for (var k = 0; k < l.words.length; k++) {
    l.words[k].start_ms += d;
    l.words[k].end_ms += d;
  }
  recomputeLine(l);
  markDirty();
  scheduleRefresh(false);
}

export function nudgeWord(kind, delta) {
  var w = curWord();
  if (!w) return;
  editWordAt(S.curWord, kind, (kind === 'start' ? w.start_ms : w.end_ms) + delta);
}

/* ------------------------ 文本编辑（DESIGN §4.5） ------------------------ */

/* 所有文本类编辑（改字/改整行/插/删/拆/并）都走 commitEdit：
 * 快照 → 变更 → 清理空行 → 重拼行 → 入撤销栈 → 重绘。
 * opts.keepEmpty：保留 0 字行 —— "待对齐"行 words 为空，不能被当垃圾清掉。 */
function commitEdit(mutate, opts) {
  var keepEmpty = !!(opts && opts.keepEmpty);
  if (!S.lines.length && !keepEmpty) return false;
  var before = snapshot();
  var plan = mutate();
  if (!plan) { refresh(true); return false; }
  var i;
  var removed = 0;
  if (!keepEmpty) {
    for (i = S.lines.length - 1; i >= 0; i--) {
      var ln = S.lines[i];
      if (!ln.words || !ln.words.length) {
        /* 有文本的 0 字行 = "待对齐"行（DESIGN §4.5）——任何编辑入口都不清掉，
         * 否则下一次保存会把该行从模型里永久写没；只清真正无字无文本的空行 */
        if (ln.text) continue;
        S.lines.splice(i, 1);
        if (i < plan.line) removed++;
      }
    }
  }
  for (i = 0; i < S.lines.length; i++) {
    /* 0 字行（待对齐）没有字可拼，text 原样保留 */
    if (S.lines[i].words && S.lines[i].words.length) reflowLine(S.lines[i]);
  }
  if (!S.lines.length) {
    S.curLine = -1;
    S.curWord = 0;
  } else {
    S.curLine = clamp(plan.line - removed, 0, S.lines.length - 1);
    S.curWord = clamp(plan.word, 0, Math.max(0, S.lines[S.curLine].words.length - 1));
  }
  S.undo.push(before);
  if (S.undo.length > UNDO_LIMIT) S.undo.shift();
  S.redo.length = 0;
  markDirty();
  refresh(true);
  return true;
}

/* 改字：1 个字 = 原位替换（时间完全不动）；N>1 = 拆成 N 个字，只在自身区间内均分 */
function opReplaceWord(idx, chars) {
  var l = curLine();
  if (!l || !l.words || !l.words[idx] || !chars || !chars.length) return null;
  var w = l.words[idx];
  if (chars.length === 1) {
    if (w.char === chars[0]) return null;
    w.char = chars[0];
  } else {
    var s = w.start_ms;
    var e = w.end_ms;
    var n = chars.length;
    var arr = [];
    for (var i = 0; i < n; i++) {
      arr.push({
        char: chars[i],
        start_ms: Math.round(s + (e - s) * i / n),
        end_ms: Math.round(s + (e - s) * (i + 1) / n)
      });
    }
    arr[0].start_ms = s;
    arr[n - 1].end_ms = e;
    l.words.splice.apply(l.words, [idx, 1].concat(arr));
  }
  return { line: S.curLine, word: idx };
}

/* 插字：在当前字之前插入占位字。
 * 前面空隙 ≥50ms：新字填满整个空隙；
 * 空隙 <50ms（含拖动贴合的 end+1 状态）或行首：空隙连同当前字前 40% 一起给新字，
 * 当前字保留后 60%。50ms 以下单独成字没有意义，视为紧贴。 */
function opInsertWord(idx) {
  var l = curLine();
  if (!l || !l.words || !l.words.length) return null;
  idx = clamp(idx, 0, l.words.length);
  var prev = idx > 0 ? l.words[idx - 1] : null;
  var cur = l.words[idx] || null;
  var w;
  if (cur && prev && cur.start_ms - prev.end_ms >= 50) {
    w = { char: '·', start_ms: prev.end_ms, end_ms: cur.start_ms };
  } else if (cur) {
    var cut = Math.round(cur.start_ms + (cur.end_ms - cur.start_ms) * 0.4);
    w = { char: '·', start_ms: prev ? prev.end_ms : cur.start_ms, end_ms: cut };
    cur.start_ms = cut + 1; /* 与相邻字至少留 1ms 贴合间隙 */
  } else {
    var t = prev ? prev.end_ms : l.start_ms;
    w = { char: '·', start_ms: t, end_ms: t };
  }
  l.words.splice(idx, 0, w);
  return { line: S.curLine, word: idx };
}

/* 删字：删掉当前字；只剩这一个字时整行一起删（DESIGN §4.5） */
function opDeleteWord(idx) {
  var l = curLine();
  if (!l || !l.words || !l.words[idx]) return null;
  l.words.splice(idx, 1);
  if (!l.words.length) {
    /* 删空整行：连行一起删——若只留"有文本 0 字行"，重载后会被当行级时间行
     * 重新展开，删掉的字会复活 */
    S.lines.splice(S.curLine, 1);
    return { line: S.curLine, word: 0 };
  }
  return { line: S.curLine, word: Math.max(0, Math.min(idx, l.words.length - 1)) };
}

var PLACEHOLDER_CHAR = '·';

/* 输入 1 个字 = 替换；N>1 = 拆字；空 = 删除该字（等价于删字操作） */
function editWordText(idx, chars) {
  if (!chars || !chars.length) {
    commitEdit(function () { return opDeleteWord(idx); });
    toast('已删除该字');
    return;
  }
  commitEdit(function () { return opReplaceWord(idx, chars); });
}

export function insertWord() {
  if (S.curWord < 0) { toast('先选中一个字再插字'); return; }
  if (!commitEdit(function () { return opInsertWord(S.curWord); })) toast('无法插字');
}

export function deleteWord() {
  if (!commitEdit(function () { return opDeleteWord(S.curWord); })) toast('无法删字');
}

export function splitLine() {
  toast('暂不支持拆行（会丢失 OCR/ASR 对照字段）');
}

export function mergeNextLine() {
  toast('暂不支持并行（会丢失 OCR/ASR 对照字段）');
}

export function mergePrevLine() {
  toast('暂不支持并行（会丢失 OCR/ASR 对照字段）');
}

/* 改字（Enter）：#wEdit 输入框已随"当前字"面板删除，
 * 改字统一走字块条上的就地输入框（与双击同一入口）；空值提交 = 删除该字。 */
export function openWordEditorAtCurrent() {
  var w = curWord();
  if (!w) { toast('先选中一个字再改字'); return; }
  if (!rt.bar) return;
  var rect = rt.bar.wordRect(S.curLine, S.curWord);
  if (!rect || rect.x + rect.w < 0 || rect.x > rt.bar.w) {
    toast('当前字不在可见范围内');
    return;
  }
  openWordEditor(S.curLine, S.curWord, rect);
}

/* ---------------------- 字块条就地改字（双击） ---------------------- */

export function openWordEditor(line, word, rect) {
  var l = S.lines[line];
  if (!l || !l.words || !l.words[word] || !rect) return;
  S.curLine = line;
  S.curWord = word;
  renderPanel();
  if (rt.bar) rt.bar.draw();
  var inp = el.wordEdit;
  inp.value = l.words[word].char === PLACEHOLDER_CHAR ? '' : l.words[word].char;
  inp.style.left = Math.max(0, Math.round(rect.x)) + 'px';
  inp.style.top = Math.round(rect.y) + 'px';
  inp.style.width = Math.max(38, Math.round(rect.w)) + 'px';
  inp.style.height = Math.round(rect.h) + 'px';
  inp.hidden = false;
  editingWord = word;
  requestAnimationFrame(function () {
    inp.focus();
    inp.select();
  });
}

export function closeWordEditor() {
  editingWord = -1;
  if (el.wordEdit) el.wordEdit.hidden = true;
}

function submitWordEditor() {
  if (editingWord < 0) return;
  var idx = editingWord;
  var chars = Array.from(String(el.wordEdit.value || '').replace(/\s+/g, ''));
  closeWordEditor();
  editWordText(idx, chars);
}

function cancelWordEditor() {
  closeWordEditor();
  renderPanel();
  if (rt.bar) rt.bar.draw();
}

export function bindWordEditor() {
  /* 改字入口：字块条双击后的就地输入框（#wEdit 已随"当前字"面板删除，Enter 走同一入口） */
  el.wordEdit.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      submitWordEditor();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      cancelWordEditor();
    }
  });
  el.wordEdit.addEventListener('blur', function () { if (editingWord >= 0) submitWordEditor(); });
}
