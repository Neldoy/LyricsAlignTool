/* checks.js — 职责：行时间校验（L1 行内 / L2 行间 / 导出体检），纯函数、无 DOM。
 * 依赖：无。
 *
 * L1 与 L2 用同一套算法：按文本顺序判、不排序（D13），判据是单向的 a.end > b.start。
 * 窗口判据已删（D14 废）：win_* 是首末字的派生显示字段，repair.js 保存时无条件重算。
 * 能自动校正的（交叉 / 新接缝缝隙 / 0 时长字 / 行间重叠）在 repair.js 处理，这里只报修不掉的。
 * 文案统一用 QRC token 语法「字(开始,持续)」，并尽量给出算好的建议值，用户不必自己做减法。
 * 每条问题 { code, block, blocks, message }：block = 定位用的块号（1 起），blocks = 涉及的块号。 */
'use strict';

var PLACEHOLDER_MARK = '※';          /* 插字占位符（任何位置都拦；「？」是无语音占位行/普通字） */

/* token 语法 = QRC 语法：dur 原样输出（脏值也不夹 0，否则文案自相矛盾） */
function tok(w, s, e) {
  return String(w.char) + '(' + s + ',' + (e - s) + ')';
}

/* 建议的结束时刻：至少 1ms，且不越过下一个字的 start（否则会造出新的无解类） */
function suggestEnd(start, dur, nextStart) {
  var end = start + Math.max(1, dur);
  if (nextStart != null && nextStart > start) end = Math.min(end, nextStart);
  return Math.max(start + 1, end);
}

function wordTok(w) {
  return tok(w, w.start_ms, w.end_ms);
}

/* L1：只看这一行自己。 */
export function checkLine(idx, l) {
  var n = idx + 1;
  var w = (l && l.words) || [];
  if (!w.length) {
    return [{
      code: 'L1', block: n, blocks: [n],
      message: '第 ' + n + ' 块[语音]行没有任何字：把字搬回来，或删掉这条 [语音] 行（想留空位请写 ？(start,dur)）'
    }];
  }
  var out = [];
  var m = w.length;
  /* 判据：每字正时长；相邻字不交叉、不倒挂（后者 dur 数学上无解，得人来修） */
  for (var i = 0; i < m; i++) {
    if (!(w[i].end_ms > w[i].start_ms)) {
      var dur = w[i].end_ms - w[i].start_ms;
      var nextW = w[i + 1] || null;
      out.push({
        code: 'L1', block: n, blocks: [n],
        message: '第 ' + n + ' 块第 ' + (i + 1) + ' 字「' + w[i].char + '」时长为 ' + dur + 'ms：' +
          wordTok(w[i]) + ' → 建议 ' +
          tok(w[i], w[i].start_ms,
            suggestEnd(w[i].start_ms, (nextW ? nextW.start_ms - w[i].start_ms : 50), nextW && nextW.start_ms))
      });
    }
    if (i > 0 && w[i - 1].end_ms > w[i].start_ms) {
      var prev = w[i - 1];
      var cur = w[i];
      if (cur.start_ms <= prev.start_ms) {
        out.push({
          code: 'L1', block: n, blocks: [n],
          message: '第 ' + n + ' 块第 ' + (i + 1) + ' 字「' + cur.char + '」start ' + cur.start_ms +
            ' 不晚于第 ' + i + ' 字「' + prev.char + '」start ' + prev.start_ms +
            '，持续时间吸收不了：' + wordTok(prev) + ' 与 ' + wordTok(cur) +
            ' → 建议 ' + tok(cur, prev.end_ms, suggestEnd(prev.end_ms, cur.end_ms - cur.start_ms, null))
        });
      } else {
        out.push({
          code: 'L1', block: n, blocks: [n],
          message: '第 ' + n + ' 块第 ' + (i + 1) + ' 字「' + cur.char + '」与第 ' + i + ' 字「' + prev.char +
            '」交叉（重叠 ' + (prev.end_ms - cur.start_ms) + 'ms）：' + wordTok(prev) + ' 与 ' + wordTok(cur) +
            ' → 建议 ' + tok(prev, prev.start_ms, cur.start_ms)
        });
      }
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
      var lastA = a.words[a.words.length - 1];
      var firstB = b.words[0];
      out.push({
        code: 'L2', block: i + 2, blocks: [i + 1, i + 2],
        message: '第 ' + (i + 2) + ' 块与第 ' + (i + 1) + ' 块时间交叉或倒挂：第 ' + (i + 1) + ' 块末字 ' +
          wordTok(lastA) + ' 与第 ' + (i + 2) + ' 块首字 ' + wordTok(firstB) +
          (firstB.start_ms > lastA.start_ms
            ? ' → 建议 ' + tok(lastA, lastA.start_ms, firstB.start_ms)
            : '，持续时间吸收不了，请挪一侧 start')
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
    if (/没有任何字/.test(msg)) return '空行没有字';
    if (/吸收不了/.test(msg)) return '字时间倒挂';
    if (/交叉|重叠/.test(msg)) return '字块重叠';
    if (/时长/.test(msg)) return '字时长为 0';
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
