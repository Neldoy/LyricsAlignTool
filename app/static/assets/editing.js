/* editing.js — 职责：撤销栈 + 时间/文本编辑 + 字块条就地改字。
 * 依赖：state.js（S/el/rt）、util.js（clamp）、model.js、status.js、lines.js。 */
'use strict';

import { S, el, rt } from './state.js';
import { clamp } from './util.js';
import { recomputeLine, reflowLine, syncLineWindow, curLine, curWord, snapshot } from './model.js';
import { toast, markDirty, waveLocked } from './status.js';
import { refresh, scheduleRefresh, renderPanel } from './lines.js';

var UNDO_LIMIT = 60;

/* 插字占位符：新插入的字默认用「※」，在字块条/文本框里比「·」醒目，且真实唱词里几乎不会出现。
 * 「？」不是插字占位符：单个「？」成行是合法的无语音占位行，多字行里的「？」就是普通字。 */
var PLACEHOLDER_CHAR = '※';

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
  if (waveLocked(true)) return; /* 锁定期撤销栈是旧模型快照，一撤就与文本分叉（D2） */
  if (!S.undo.length) { toast('没有可撤销的操作'); return; }
  S.redo.push(snapshot());
  restore(S.undo.pop());
  toast('已撤销');
}

export function redo() {
  if (waveLocked(true)) return;
  if (!S.redo.length) { toast('没有可重做的操作'); return; }
  S.undo.push(snapshot());
  restore(S.redo.pop());
  toast('已重做');
}

/* --------------------------- 时间编辑 --------------------------- */

/* 所有起止时间修改（拖边界/点按/输入框/键盘/播放头）的唯一入口。
 * 区间为左闭右开 [start, end)：start 不得早于前字 end，end 不得晚于后字 start，
 * 相邻字首尾相接（prev.end == cur.start）合法；
 * 交换：start 滑过自己的 end（或 end 滑过 start）时两根光标互换身份，永远保持 start ≤ end。
 * 返回编辑后被拖光标的新身份（'start'/'end'），拖拽手势据此在跨越后继续控制同一根光标。
 *
 * opts.link（DESIGN §4.1 联动拖动 / D18）：只有鼠标拖动边界才传，键盘 / I/O 不传。
 * 规则是"推得动邻居才联动，退让只动自己"：
 *   拖 start 向左且 v < prev.end  → prev.end = cur.start = v（前字被推着走）
 *   拖 start 向右                 → 单侧（造出缺口）
 *   拖 end   向右且 v > next.start → next.start = cur.end = v（后字被推着走）
 *   拖 end   向左                 → 单侧（造出缺口）
 * 可移动范围以"被推邻居缩到只剩 1ms"为界（prev.start+1 / next.end-1）：中间毫秒值原样生效，
 * 只有推过头才被截住——不是吸附到 1ms。联动方向因此永远到不了"交换"，交换只留在单侧方向。
 */
export function editWordAt(idx, kind, ms, opts) {
  if (waveLocked(true)) return kind;
  /* opts.line：字块条上点到别的行时由调用方指定目标行，缺省仍是当前行 */
  var l = (opts && opts.line != null) ? S.lines[opts.line] : curLine();
  if (!l || !l.words || !l.words[idx]) return kind;
  if (!opts || !opts.noUndo) pushUndo();
  var v = Math.round(ms);
  v = clamp(v, 0, S.durationMs || v);
  var oldLineStart = l.start_ms;
  var oldLineEnd = l.end_ms;
  var w = l.words[idx];
  var prev = idx > 0 ? l.words[idx - 1] : null;
  var next = idx < l.words.length - 1 ? l.words[idx + 1] : null;
  /* 联动：先按方向决定要不要带邻居，再落值。判据与 canvas.linkNeighbor 同一把尺子：
   * 只有**严格共线**（prev.end === cur.start / cur.end === next.start）才联动，
   * 重叠/倒挂的坏数据一律退化为单侧（否则“向右拖 start”会反而把前字往回拉）。
   * 邻居地板：推过头的值夹到“邻居还剩 1ms”（lo / hi），中间的毫秒值原样生效、不吸附；
   * 夹完当前字自己也放不下（倒挂或总长 ≤1ms 的字）就退化为单侧，让人能修数据。
   */
  if (opts && opts.link) {
    if (kind === 'start' && prev && prev.end_ms === w.start_ms && v < prev.end_ms) {
      var lo = Math.max(v, prev.start_ms + 1);
      if (lo <= w.end_ms - 1) {
        prev.end_ms = lo;
        w.start_ms = lo;
        recomputeLine(l);
        if (l.start_ms !== oldLineStart || l.end_ms !== oldLineEnd) syncLineWindow(l);
        markDirty();
        scheduleRefresh(false);
        return kind;
      }
    } else if (kind === 'end' && next && w.end_ms === next.start_ms && v > next.start_ms) {
      var hi = Math.min(v, next.end_ms - 1);
      if (hi >= w.start_ms + 1) {
        next.start_ms = hi;
        w.end_ms = hi;
        recomputeLine(l);
        if (l.start_ms !== oldLineStart || l.end_ms !== oldLineEnd) syncLineWindow(l);
        markDirty();
        scheduleRefresh(false);
        return kind;
      }
    }
  }
  if (kind === 'start') {
    if (prev && v < prev.end_ms) v = prev.end_ms;
    if (v > w.end_ms) {
      var oldEnd = w.end_ms;
      var upper = next ? next.start_ms : Infinity;
      if (upper > oldEnd) {
        /* 起点滑过终点：两光标交换，被拖光标变成 end，最多贴到后字 start */
        w.start_ms = oldEnd;
        w.end_ms = Math.min(v, upper);
        kind = 'end';
      }
      /* 放不下（后字紧贴/重叠）：不动，宁可拖不动也不压到邻字 */
    } else if (v < w.end_ms) {
      /* 拖到与终点相等也不动：每字至少 1ms（DESIGN §4.4 连带修复） */
      w.start_ms = v;
    }
  } else {
    if (next && v > next.start_ms) v = next.start_ms;
    if (v < w.start_ms) {
      var oldStart = w.start_ms;
      var lower = prev ? prev.end_ms : -Infinity;
      if (lower < oldStart) {
        /* 终点滑过起点：两光标交换，被拖光标变成 start，最多贴到前字 end */
        w.start_ms = Math.max(v, lower);
        w.end_ms = oldStart;
        kind = 'start';
      }
      /* 放不下（前字紧贴/重叠）：不动 */
    } else if (v > w.start_ms) {
      w.end_ms = v;
    }
  }
  recomputeLine(l);
  /* 行区间变了才同步该行窗口；只拖中间字边界（首末字没动）保持原窗口。 */
  if (l.start_ms !== oldLineStart || l.end_ms !== oldLineEnd) syncLineWindow(l);
  markDirty();
  scheduleRefresh(false);
  return kind;
}

export function shiftLine(delta, opts) {
  if (waveLocked(true)) return;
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
  syncLineWindow(l); /* 整行平移改了首末字，窗口立即跟上（D14 行级同步） */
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
 * 锁定期（文本未提交）一律拒绝（D2 总闸）。 */
function commitEdit(mutate, opts) {
  var keepEmpty = !!(opts && opts.keepEmpty);
  if (waveLocked(true)) return false;
  if (!S.lines.length && !keepEmpty) return false;
  /* 行对象在编辑中保持不变（只改 words/char 或整行 splice），用引用判断它是否还活着 */
  var editedLine = S.lines[S.curLine] || null;
  var oldStart = editedLine ? editedLine.start_ms : 0;
  var oldEnd = editedLine ? editedLine.end_ms : 0;
  var before = snapshot();
  var plan = mutate();
  if (!plan) { refresh(true); return false; }
  var i;
  var removed = 0;
  if (!keepEmpty) {
    /* 加载迁移（D17）后模型里不存在"有文本、无字"的行，无字行一律是编辑残留的真空行 */
    for (i = S.lines.length - 1; i >= 0; i--) {
      var ln = S.lines[i];
      if (!ln.words || !ln.words.length) {
        S.lines.splice(i, 1);
        if (i < plan.line) removed++;
      }
    }
  }
  for (i = 0; i < S.lines.length; i++) reflowLine(S.lines[i]);
  if (!S.lines.length) {
    S.curLine = -1;
    S.curWord = 0;
  } else {
    S.curLine = clamp(plan.line - removed, 0, S.lines.length - 1);
    S.curWord = clamp(plan.word, 0, Math.max(0, S.lines[S.curLine].words.length - 1));
  }
  /* 只同步真正改过行首末字的行：1:1 改字不动窗口，删中间字也不动。 */
  if (editedLine && S.lines.indexOf(editedLine) >= 0 &&
      (editedLine.start_ms !== oldStart || editedLine.end_ms !== oldEnd)) {
    syncLineWindow(editedLine);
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
  /* QRC 用 ASCII 括号分隔 `字(start,dur)`，字本身不能含括号（复核 H2）：
   * 否则导出的 token 会被消费端解析错位，文本也无法再解析回来。 */
  for (var ci = 0; ci < chars.length; ci++) {
    if (/[()]/.test(chars[ci])) {
      toast('字里不能有英文括号 ( )（QRC 用它们包时间）');
      return null;
    }
  }
  var w = l.words[idx];
  if (chars.length === 1) {
    if (w.char === chars[0]) return null;
    w.char = chars[0];
  } else {
    var s = w.start_ms;
    var e = w.end_ms;
    var n = chars.length;
    /* 每段至少 1ms（§4.1 连带修复）：原字时长不够分就拒绝，别造 0 段 */
    if (e - s < n) {
      toast('该字只有 ' + (e - s) + 'ms，拆不成 ' + n + ' 个字（每字至少 1ms）');
      return null;
    }
    var arr = [];
    for (var i = 0; i < n; i++) arr.push({ char: chars[i], start_ms: 0, end_ms: 0 });
    var bounds = [s];
    for (var b = 1; b < n; b++) {
      bounds.push(Math.max(Math.round(s + (e - s) * b / n), bounds[b - 1] + 1));
    }
    for (var k = 0; k < n; k++) {
      arr[k].start_ms = bounds[k];
      arr[k].end_ms = k === n - 1 ? e : bounds[k + 1];
    }
    arr[0].start_ms = s;
    arr[n - 1].end_ms = e;
    l.words.splice.apply(l.words, [idx, 1].concat(arr));
  }
  return { line: S.curLine, word: idx };
}

/* 插字：在 idx 位置（该字之前）插入占位字「※」。
 * 前面空隙 ≥50ms：新字填满整个空隙；
 * 空隙 <50ms（含贴合，前字 end == 当前字 start）或行首：空隙连同当前字前 40% 一起给新字，
 * 当前字保留后 60%。50ms 以下单独成字没有意义，视为紧贴。
 * 新字与当前字都至少 1ms（§4.1 连带修复）：放不下就不插。
 * 导出供单测直接覆盖紧贴分支；生产入口仍是 insertWord。 */
export function opInsertWord(idx) {
  var l = curLine();
  if (!l || !l.words || !l.words[idx]) return null;
  var cur = l.words[idx];
  var prev = idx > 0 ? l.words[idx - 1] : null;
  var w;
  if (prev && cur.start_ms - prev.end_ms >= 50) {
    w = { char: PLACEHOLDER_CHAR, start_ms: prev.end_ms, end_ms: cur.start_ms };
  } else {
    var from = prev ? prev.end_ms : cur.start_ms;
    var cut = clamp(Math.round(cur.start_ms + (cur.end_ms - cur.start_ms) * 0.4), from + 1, cur.end_ms - 1);
    if (cut < from + 1 || cut > cur.end_ms - 1) return null; /* 当前字太短，分不出两段 */
    w = { char: PLACEHOLDER_CHAR, start_ms: from, end_ms: cut };
    cur.start_ms = cut; /* 左闭右开：新字结束即当前字开始，不额外留间隙 */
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

/* 输入 1 个字 = 替换；N>1 = 拆字；空 = 删除该字（等价于删字操作） */
function editWordText(idx, chars) {
  if (!chars || !chars.length) {
    commitEdit(function () { return opDeleteWord(idx); });
    toast('已删除该字');
    return;
  }
  commitEdit(function () { return opReplaceWord(idx, chars); });
}

/* 前添字：在当前选中字之前插占位字（快捷键 Insert） */
export function insertWord() {
  if (waveLocked(true)) return;
  if (S.curWord < 0) { toast('先选中一个字再插字'); return; }
  if (!commitEdit(function () { return opInsertWord(S.curWord); })) toast('无法插字（相邻字太短，分不出 1ms）');
}

/* 后添字：前添字的完全镜像（时间轴左右翻转）。
 * 后面空隙 ≥50ms：新字填满整个空隙；
 * 空隙 <50ms（含贴合）或行末：分走当前字后 40%（新字吸收那段小空隙），
 * 当前字保留前 60%。50ms 以下单独成字没有意义，视为紧贴。
 * 新字与当前字都至少 1ms：放不下就不插。行末不占用窗口余量（与"前添字行首不用窗口余量"镜像）。
 * 导出供单测直接覆盖紧贴分支；生产入口仍是 insertWordAfter。 */
export function opInsertWordAfter(idx) {
  var l = curLine();
  if (!l || !l.words || !l.words[idx]) return null;
  var cur = l.words[idx];
  var next = idx < l.words.length - 1 ? l.words[idx + 1] : null;
  var w;
  if (next && next.start_ms - cur.end_ms >= 50) {
    w = { char: PLACEHOLDER_CHAR, start_ms: cur.end_ms, end_ms: next.start_ms };
  } else {
    var to = next ? next.start_ms : cur.end_ms;
    var cut = clamp(Math.round(cur.end_ms - (cur.end_ms - cur.start_ms) * 0.4), cur.start_ms + 1, to - 1);
    if (cut < cur.start_ms + 1 || cut > to - 1) return null; /* 当前字太短，分不出两段 */
    w = { char: PLACEHOLDER_CHAR, start_ms: cut, end_ms: to };
    cur.end_ms = cut; /* 左闭右开：当前字结束即新字开始，不额外留间隙 */
  }
  l.words.splice(idx + 1, 0, w);
  return { line: S.curLine, word: idx + 1 };
}

/* 后添字按钮入口 */
export function insertWordAfter() {
  if (waveLocked(true)) return;
  if (S.curWord < 0) { toast('先选中一个字再插字'); return; }
  if (!commitEdit(function () { return opInsertWordAfter(S.curWord); })) toast('无法插字（当前字太短，分不出 1ms）');
}

export function deleteWord() {
  if (waveLocked(true)) return;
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
  if (waveLocked(true)) return;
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
  if (waveLocked(true)) return;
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
