/* repair.js — 职责：保存/预检前的自动校正（纯函数、无 DOM、无全局状态）。
 * 依赖：无。
 *
 * 原则（DESIGN D19）：start 是准的、dur 是不准的——所有校正只改 dur，不动 start。
 *   行内相邻字交叉        → 缩短前字 dur 到后字 start（后字 start 赢）
 *   行内「新接缝」缝隙 ≤50ms → 拉长前字 dur 补上（新接缝 = 本次提交才变相邻的两字）
 *   0 时长字              → 按后字 start 补齐，最多补 SEAM_GAP_MS
 *   行间交叉              → 缩短前一行的末字 dur 到后一行首字 start
 *   win_*                 → 恒等于首末字（D14 已废，派生显示字段）
 * dur 数学无解的三类（同 start / 倒挂 / 行间压到 ≤0）一律原样不动，交给 checks 报错。
 * 只改 dur / win_* / 行 start·end·text；不增删行、不动 map/bin/扩展字段。
 * 输入行一律深拷贝（纯波形路径传进来的可能是模型数组的浅拷贝）。 */
'use strict';

/* 与 editing.js 插字的「紧贴」门槛同源：50ms 以下的缝隙单独成不了字，视为噪声 */
export var SEAM_GAP_MS = 50;

function tok(w, s, e) {
  return String(w.char) + '(' + s + ',' + Math.max(0, e - s) + ')';
}

function wordTok(w) {
  return tok(w, w.start_ms, w.end_ms);
}

function copyLine(l) {
  var src = (l && l.words) || [];
  var words = [];
  var i;
  for (i = 0; i < src.length; i++) {
    words.push({ char: src[i].char, start_ms: src[i].start_ms, end_ms: src[i].end_ms });
  }
  var out = {};
  for (var k in l) {
    if (!Object.prototype.hasOwnProperty.call(l, k)) continue;
    var v = l[k];
    out[k] = Array.isArray(v) ? v.slice() : v; /* flags 等行级数组不能与模型共享同一个对象 */
  }
  out.words = words;
  return out;
}

/* 配对旧行的相邻字对计数：「字\0字」→ 次数。用来判断一对相邻字是不是本次才变相邻的 */
function pairCounts(line) {
  var out = {};
  var ws = (line && line.words) || [];
  for (var i = 1; i < ws.length; i++) {
    var k = ws[i - 1].char + '\u0000' + ws[i].char;
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

/* 生成一条明细；同一个字被连锁改两次（0 时长补齐 → 行间让位）时合并成一条：
 * from 保留最早的用户原值，to 取最终值，绝不让 chip 出现用户从未输入过的中间值。 */
function makeFix(block, idx, kind, fromText, w, note) {
  return {
    block: block, word: idx + 1, kind: kind, from: fromText, to: wordTok(w), note: note,
    text: '第 ' + block + ' 块 第 ' + (idx + 1) + ' 字 ' + fromText + ' → ' + wordTok(w) + ' ｜ ' + note
  };
}

/* candLines：候选行（文本路径 = mergeLines 结果；纯波形路径 = 模型浅拷贝）。
 * oldLines：提交前的模型行；map：旧下标 → 新下标（纯波形路径传 null，按下标对齐）。
 * 返回 { lines（新数组，可安全写盘）, fixes（[fix]） }。 */
export function repairLines(candLines, oldLines, map) {
  var fixes = [];
  var fixAt = {}; /* block:word → fixes 下标（连锁修正合并用） */
  function note(block, idx, kind, fromText, w, noteText) {
    var key = block + ':' + idx;
    var hit = fixAt[key];
    if (hit != null) {
      var f = fixes[hit];
      f.to = wordTok(w);
      f.note = f.note + '＋' + noteText;
      f.text = '第 ' + block + ' 块 第 ' + (idx + 1) + ' 字 ' + f.from + ' → ' + f.to + ' ｜ ' + f.note;
      return;
    }
    fixAt[key] = fixes.length;
    fixes.push(makeFix(block, idx, kind, fromText, w, noteText));
  }
  var lines = [];
  var i, k;
  var src = candLines || [];
  for (i = 0; i < src.length; i++) lines.push(copyLine(src[i]));

  /* 新下标 → 配对的旧行 */
  var oldOf = {};
  var olds = oldLines || [];
  if (map && map.length) {
    for (i = 0; i < map.length; i++) if (map[i] >= 0) oldOf[map[i]] = i;
  } else {
    for (i = 0; i < olds.length; i++) oldOf[i] = i;
  }

  /* ① 行内：0 时长字 + 相邻字交叉 / 新接缝缝隙 */
  for (i = 0; i < lines.length; i++) {
    var ws = lines[i].words;
    if (!ws.length) continue;
    var no = i + 1;
    for (k = 0; k < ws.length; k++) {
      var w = ws[k];
      if (w.end_ms > w.start_ms) continue;
      var nextW = ws[k + 1] || null;
      var limit = nextW ? nextW.start_ms - w.start_ms : SEAM_GAP_MS;
      if (!(limit > 0)) continue;
      var add = Math.min(limit, SEAM_GAP_MS);
      var from0 = wordTok(w);
      w.end_ms = w.start_ms + add;
      note(no, k, 'zeroDur', from0, w, (nextW ? '按后字补齐 ' : '行末字补 ') + add + 'ms');
    }
    var pairs = pairCounts(olds[oldOf[i]]);
    for (k = 1; k < ws.length; k++) {
      var prev = ws[k - 1];
      var cur = ws[k];
      var pk = prev.char + '\u0000' + cur.char;
      var wasAdjacent = (pairs[pk] || 0) > 0;
      if (wasAdjacent) pairs[pk]--;
      if (prev.end_ms > cur.start_ms) {
        /* 同 start / 倒挂：dur 无解，原样留给 checks 报 */
        if (cur.start_ms > prev.start_ms) {
          var fromO = wordTok(prev);
          var overlap = prev.end_ms - cur.start_ms;
          prev.end_ms = cur.start_ms;
          note(no, k - 1, 'overlap', fromO, prev, '吸收 ' + overlap + 'ms 行内重叠');
        }
        continue;
      }
      if (wasAdjacent) continue; /* 既有接缝的缝隙是真实数据（可能是用户有意留的），不动 */
      var gap = cur.start_ms - prev.end_ms;
      if (!(gap > 0 && gap <= SEAM_GAP_MS)) continue;
      var fromG = wordTok(prev);
      prev.end_ms = cur.start_ms;
      note(no, k - 1, 'seamGap', fromG, prev, '补上 ' + gap + 'ms 行内缝隙');
    }
  }

  /* ② 行间：前一行的末字让位（不跨行吸收缝隙，行间 30/40ms 的换气是真实数据） */
  for (i = 0; i + 1 < lines.length; i++) {
    var a = lines[i].words;
    var b = lines[i + 1].words;
    if (!a.length || !b.length) continue;
    var lastA = a[a.length - 1];
    var firstB = b[0];
    if (!(lastA.end_ms > firstB.start_ms)) continue;
    if (!(firstB.start_ms > lastA.start_ms)) continue; /* 压到 ≤0：dur 无解 */
    var fromL = wordTok(lastA);
    var cut = lastA.end_ms - firstB.start_ms;
    lastA.end_ms = firstB.start_ms;
    note(i + 1, a.length - 1, 'l2', fromL, lastA, '让开 ' + cut + 'ms 行间重叠');
  }

  /* ③ 行 start/end/text 与 win_* 一律派生自首末字（D14 已废） */
  for (i = 0; i < lines.length; i++) {
    var l = lines[i];
    var w2 = l.words;
    if (!w2.length) continue;
    var text = '';
    for (k = 0; k < w2.length; k++) text += w2[k].char;
    l.text = text;
    l.start_ms = w2[0].start_ms;
    l.end_ms = w2[w2.length - 1].end_ms;
    l.win_start_ms = l.start_ms;
    l.win_end_ms = l.end_ms;
  }
  return { lines: lines, fixes: fixes };
}
