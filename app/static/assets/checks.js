/* checks.js — 职责：行时间校验（L1 行内 / L2 行间 / 导出体检），纯函数、无 DOM。
 * 依赖：pre_text.js（lineWindow）。
 *
 * L1 与 L2 用同一套算法：首尾边界 + 相邻不重叠，不排序（方案 D13）。
 * 判据是单向的 a.end > b.start，同时抓重叠与倒挂。
 * 每条问题 { code, block, blocks, message }：block = 定位用的块号（1 起），blocks = 涉及的块号。 */
'use strict';

import { lineWindow } from './pre_text.js';

var PLACEHOLDER_MARK = '※';          /* 插字占位符（任何位置都拦；「？」是无语音占位行/普通字） */

/* 解析出来的块（parsePreText）→ 校验用的最小行结构 */
export function blocksToLines(blocks) {
  var out = [];
  for (var i = 0; i < blocks.length; i++) {
    var b = blocks[i];
    out.push({
      start_ms: b.words[0].start_ms,
      end_ms: b.words[b.words.length - 1].end_ms,
      words: b.words,
      win_start_ms: b.winStart,
      win_end_ms: b.winEnd
    });
  }
  return out;
}

/* L1：只看这一行自己。行区间取 start_ms/end_ms，窗口取 lineWindow。 */
export function checkLine(idx, l) {
  var n = idx + 1;
  var w = (l && l.words) || [];
  if (!w.length) {
    return [{ code: 'L1', block: n, blocks: [n], message: '第 ' + n + ' 块没有任何字——想留空位请写 ？(start,dur)' }];
  }
  var out = [];
  var win = lineWindow(l);
  var m = w.length;
  /* 判据 1：行必须有正时长 */
  if (!(win.e > win.s)) {
    out.push({ code: 'L1', block: n, blocks: [n], message: '第 ' + n + ' 块行时长为 ' + (win.e - win.s) + 'ms（窗口 ' + win.s + '–' + win.e + '）——给它一个长度，或整行删掉' });
    return out;
  }
  /* 判据 2 / 3：首字不早于窗口起点、末字不晚于窗口终点 */
  if (w[0].start_ms < win.s) {
    out.push({ code: 'L1', block: n, blocks: [n], message: '第 ' + n + ' 块首字「' + w[0].char + '」' + w[0].start_ms + ' 早于本行窗口起点 ' + win.s });
  }
  if (w[m - 1].end_ms > win.e) {
    out.push({ code: 'L1', block: n, blocks: [n], message: '第 ' + n + ' 块末字「' + w[m - 1].char + '」结束于 ' + w[m - 1].end_ms + '，超出本行窗口终点 ' + win.e });
  }
  /* 判据 4 / 5：每字正时长；相邻字不交叉、不倒挂 */
  for (var i = 0; i < m; i++) {
    if (!(w[i].end_ms > w[i].start_ms)) {
      out.push({ code: 'L1', block: n, blocks: [n], message: '第 ' + n + ' 块第 ' + (i + 1) + ' 字「' + w[i].char + '」时长为 0ms（' + w[i].start_ms + '）' });
    }
    if (i > 0 && w[i - 1].end_ms > w[i].start_ms) {
      out.push({
        code: 'L1', block: n, blocks: [n],
        message: '第 ' + n + ' 块第 ' + (i + 1) + ' 字「' + w[i].char + '」' + w[i].start_ms + '–' + w[i].end_ms +
          ' 与第 ' + i + ' 字「' + w[i - 1].char + '」' + w[i - 1].start_ms + '–' + w[i - 1].end_ms +
          ' 交叉（重叠 ' + (w[i - 1].end_ms - w[i].start_ms) + 'ms）'
      });
    }
  }
  return out;
}

/* L2：相邻两行比较，文本顺序、不排序。无长度的行由 L1 报，这里跳过。 */
export function checkBetween(lines) {
  var out = [];
  for (var i = 0; i + 1 < lines.length; i++) {
    var a = lines[i];
    var b = lines[i + 1];
    if (!a.words || !a.words.length || !b.words || !b.words.length) continue;
    if (a.end_ms <= a.start_ms || b.end_ms <= b.start_ms) continue;
    if (a.end_ms > b.start_ms) {
      out.push({
        code: 'L2', block: i + 2, blocks: [i + 1, i + 2],
        message: '第 ' + (i + 2) + ' 块与第 ' + (i + 1) + ' 块时间交叉或倒挂（第 ' + (i + 1) + ' 块结束 ' + a.end_ms + ' > 第 ' + (i + 2) + ' 块开始 ' + b.start_ms + '）'
      });
    }
  }
  return out;
}

/* 提交检测：L1 全量 + L2 全量 */
export function checkLines(lines) {
  var out = [];
  for (var i = 0; i < lines.length; i++) out.push.apply(out, checkLine(i, lines[i]));
  out.push.apply(out, checkBetween(lines));
  return out;
}

/* 问题分类（右上角摘要 / 浮层用）：只做展示，不参与判据。
 * 返回「哪一块 + 什么问题」里的“什么问题”。 */
export function issueLabel(issue) {
  var code = issue && issue.code;
  var msg = String((issue && issue.message) || '');
  if (code === 'DOT') return '插字占位符';
  if (code === 'L0') return '语法错误';
  if (code === 'BE') return '后端体检';
  if (code === 'L2') return '行时间重叠/倒挂';
  if (code === 'L1') {
    if (/行时长为 0ms/.test(msg)) return '行时长为 0';
    if (/交叉|重叠/.test(msg)) return '字块重叠';
    if (/时长为 0ms/.test(msg)) return '字时长为 0';
    if (/窗口起点|窗口终点/.test(msg)) return '字超出本行窗口';
    if (/没有任何字/.test(msg)) return '空行没有字';
    return '行内时间问题';
  }
  return '时间问题';
}

/* 问题涉及的位置：单块「第 3 块」，相邻两块「第 3–4 块」，无块号「全文」。 */
export function issueWhere(issue) {
  var bs = (issue && issue.blocks) || [];
  if (!bs.length) {
    if (issue && issue.block > 0) return '第 ' + issue.block + ' 块';
    /* L0 的“无法识别”只带物理行号（block=0），从文案里取出来别显示成“全文” */
    var m = /^第\s*(\d+)\s*行/.exec(String((issue && issue.message) || ''));
    return m ? '第 ' + m[1] + ' 行' : '全文';
  }
  var lo = bs[0];
  var hi = bs[0];
  for (var i = 1; i < bs.length; i++) {
    if (bs[i] < lo) lo = bs[i];
    if (bs[i] > hi) hi = bs[i];
  }
  return lo === hi ? '第 ' + lo + ' 块' : '第 ' + lo + '–' + hi + ' 块';
}

/* 导出体检：在 L1/L2 之上再拦插字占位符「※」（HANDOVER §6.2：导出前必须拦截）。
 * 「？」是无语音占位行/普通字，不当作插字占位符。 */
export function checkModel(lines) {
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    var w = (lines[i] && lines[i].words) || [];
    for (var k = 0; k < w.length; k++) {
      if (w[k].char === PLACEHOLDER_MARK) {
        out.push({ code: 'DOT', block: i + 1, blocks: [i + 1], message: '第 ' + (i + 1) + ' 块第 ' + (k + 1) + ' 字还是插字占位符「※」，先改成真正的字' });
      }
    }
  }
  out.push.apply(out, checkLines(lines));
  return out;
}
