/* text_sync.js — 职责：结构合并（文本块 → 模型行），纯函数、无 DOM。
 * 依赖：model.js（copyWords）。
 *
 * 方案 §5：语音行数可与模型行数不等；按"逐字文本"签名做 LCS 锚定，
 * 锚点之间的剩余旧行与新块按顺序一对一配对（视为同一行改了内容，保留 kind /
 * asr_raw_text / flags / aligned）；多出的旧行进回收站（bin），多出的新块 kind='manual'。
 * ocr_* 永远以文本块为准；win_* 采信文本块括号，仅当配对的旧行首/末字变化时
 * 由 boundaryWindow 跟随（D3 / D14）。行数与顺序严格跟随文本。 */
'use strict';

import { copyWords } from './model.js';

export var PLACEHOLDER_CHAR = '？';

/* 签名：只用逐字文本（不含 ocrText、不含时间）。
 * String() 本身已按 UTF-16 原样保留，不需要 Array.from 再拼回去。 */
export function lineSig(text) {
  return String(text == null ? '' : text);
}

export function isPlaceholderText(text) {
  var s = String(text || '');
  return s.length === 1 && s === PLACEHOLDER_CHAR;
}

/* 进回收站的扩展字段（不含 ocr_* / win_* / 时间） */
function pickExtras(l) {
  return {
    kind: l.kind || '',
    asr_raw_text: l.asr_raw_text || '',
    aligned: !!l.aligned,
    flags: Array.isArray(l.flags) ? l.flags.slice() : []
  };
}

/* LCS 锚点（升序 [旧下标, 新下标]）。前向回溯，平局先跳过旧行 → 并列时取更早的旧行。
 * 常见路径是"整篇只改一两行"：先剥掉公共前缀（原回溯从 (0,0) 起逐行配对，必然锚定）
 * 与"两侧剩余部分里都只出现一次"的公共后缀，中间通常只剩 1 行，避免整篇 O(n×m)。
 * 后缀有重复时不能裁：重复行会走更早的匹配，必须留给原回溯，保证锚点与旧实现一致。 */
export function lcsPairs(a, b) {
  var n0 = a.length;
  var m0 = b.length;

  /* 完全相同：原回溯就是逐行配对，直接返回 */
  if (n0 === m0) {
    var same = true;
    for (var q = 0; q < n0; q++) {
      if (a[q] !== b[q]) { same = false; break; }
    }
    if (same) {
      var all = [];
      for (var r = 0; r < n0; r++) all.push([r, r]);
      return all;
    }
  }

  var pre = 0;
  var i;
  while (pre < n0 && pre < m0 && a[pre] === b[pre]) pre++;

  /* 后缀只在剩余区间内两边都唯一时裁，避免改变重复行的配对 */
  var freqA = new Map();
  var freqB = new Map();
  for (i = pre; i < n0; i++) freqA.set(a[i], (freqA.get(a[i]) || 0) + 1);
  for (i = pre; i < m0; i++) freqB.set(b[i], (freqB.get(b[i]) || 0) + 1);
  var suf = 0;
  while (suf < n0 - pre && suf < m0 - pre &&
         a[n0 - 1 - suf] === b[m0 - 1 - suf] &&
         freqA.get(a[n0 - 1 - suf]) === 1 && freqB.get(b[m0 - 1 - suf]) === 1) suf++;

  var out = [];
  var i, j;
  for (i = 0; i < pre; i++) out.push([i, i]);

  var n = n0 - pre - suf;
  var m = m0 - pre - suf;
  if (!n || !m) {
    for (j = 0; j < suf; j++) out.push([n0 - suf + j, m0 - suf + j]);
    return out;
  }

  /* LCS 长度不会超过 min(n,m)；超 65535 行时换 32 位，避免计数回绕 */
  var Row = (n > 65535 || m > 65535) ? Uint32Array : Uint16Array;
  var dp = [];
  for (i = 0; i <= n; i++) dp.push(new Row(m + 1));
  for (i = n - 1; i >= 0; i--) {
    var row = dp[i];
    var below = dp[i + 1];
    for (j = m - 1; j >= 0; j--) {
      row[j] = a[pre + i] === b[pre + j]
        ? below[j + 1] + 1
        : Math.max(below[j], row[j + 1]);
    }
  }
  i = 0;
  j = 0;
  while (i < n && j < m) {
    if (a[pre + i] === b[pre + j]) { out.push([pre + i, pre + j]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  for (j = 0; j < suf; j++) out.push([n0 - suf + j, m0 - suf + j]);
  return out;
}

/* 边界字增删时让窗口跟随（方案 §3.2/§3.3）：只比首/末字的「字 + 时间」，
 * 变化时越界才扩、回缩就收紧；边界字没动时原样采信文本框括号。
 * 不做「窗口必须包住字」的兜底，字本身的问题留给 L1 逐字判据。 */
export function boundaryWindow(oldWords, newWords, typedS, typedE) {
  var s = typedS;
  var e = typedE;
  if (!oldWords || !oldWords.length || !newWords || !newWords.length) return { s: s, e: e };

  var o0 = oldWords[0];
  var n0 = newWords[0];
  if (n0.char !== o0.char || n0.start_ms !== o0.start_ms) {
    if (n0.start_ms < o0.start_ms) s = Math.min(typedS, n0.start_ms);
    else if (n0.start_ms > o0.start_ms) s = n0.start_ms;
  }

  var oL = oldWords[oldWords.length - 1];
  var nL = newWords[newWords.length - 1];
  if (nL.char !== oL.char || nL.end_ms !== oL.end_ms) {
    if (nL.end_ms > oL.end_ms) e = Math.max(typedE, nL.end_ms);
    else if (nL.end_ms < oL.end_ms) e = nL.end_ms;
  }
  return { s: s, e: e };
}

/* 一个文本块 → 一行模型；src = 配对的旧模型行（继承扩展字段 + 边界窗口基线），
 * 新增块 / 从回收站恢复时只传扩展字段对象或 null。 */
function buildLine(b, src) {
  var words = copyWords(b.words);
  var win = boundaryWindow(src && src.words, words, b.winStart, b.winEnd);
  var line = {
    start_ms: words[0].start_ms,
    end_ms: words[words.length - 1].end_ms,
    text: b.text,
    words: words,
    win_start_ms: win.s,
    win_end_ms: win.e,
    ocr_text: b.ocrText,
    ocr_start_ms: b.hasOcr ? b.ocrStart : null,
    ocr_end_ms: b.hasOcr ? b.ocrStart + Math.max(0, b.ocrDur) : null,
    asr_raw_text: '',
    kind: 'manual',
    aligned: false,
    flags: ['manual']
  };
  if (src) {
    line.kind = src.kind || 'manual';
    line.asr_raw_text = src.asr_raw_text || '';
    line.aligned = !!src.aligned;
    line.flags = Array.isArray(src.flags) ? src.flags.slice() : [];
  }
  /* 把 ？ 改成真字：占位行身份一并换掉，否则导出仍按占位行处理（§5 第 5 条） */
  if (line.kind === 'placeholder' && !isPlaceholderText(line.text)) {
    line.kind = 'manual';
    line.flags = line.flags.filter(function (f) { return f !== 'no_voice'; });
    if (!line.flags.length) line.flags.push('manual');
  }
  return line;
}

/* 合并。bin：回收站对象（按签名），会被本函数读写；不需要传 {}。
 * 返回 { lines, map, added, removed }：map[旧下标] = 新下标（被删为 -1）。 */
export function mergeLines(oldLines, blocks, bin) {
  oldLines = oldLines || [];
  blocks = blocks || [];
  bin = bin || {};
  var oldSig = oldLines.map(function (l) { return lineSig(l && l.text); });
  var newSig = blocks.map(function (b) { return lineSig(b.text); });
  var anchors = lcsPairs(oldSig, newSig);
  var lines = [];
  var map = new Array(oldLines.length).fill(-1);
  var added = 0;
  var removed = 0;
  var oi = 0;
  var bi = 0;

  /* 两个锚点之间（含首尾）的未锚定旧行 [oi,oEnd) 与新块 [bi,bEnd) 按顺序配对 */
  function flush(oEnd, bEnd) {
    var k = Math.min(oEnd - oi, bEnd - bi);
    var p;
    for (p = 0; p < k; p++) {
      lines.push(buildLine(blocks[bi + p], oldLines[oi + p] || null));
      map[oi + p] = lines.length - 1;
    }
    for (; p < oEnd - oi; p++) {
      var old = oldLines[oi + p];
      removed++;
      bin[lineSig(old && old.text)] = pickExtras(old || {});
    }
    for (; p < bEnd - bi; p++) {
      var b = blocks[bi + p];
      var sig = lineSig(b.text);
      /* 回收站一条只恢复一次（§5 第 7 条：同名块再次出现时恢复一份）；
       * 不消费的话，一次删除的扩展字段会复制给所有同名新增块。 */
      var restored = bin[sig] || null;
      if (restored) delete bin[sig];
      lines.push(buildLine(b, restored));
      added++;
    }
    oi = oEnd;
    bi = bEnd;
  }

  for (var a = 0; a < anchors.length; a++) {
    flush(anchors[a][0], anchors[a][1]);
    lines.push(buildLine(blocks[anchors[a][1]], oldLines[anchors[a][0]] || null));
    map[anchors[a][0]] = lines.length - 1;
    oi = anchors[a][0] + 1;
    bi = anchors[a][1] + 1;
  }
  flush(oldLines.length, blocks.length);
  return { lines: lines, map: map, added: added, removed: removed };
}

/* 旧当前行 → 新下标：自身存活就跟随；被删则落到它后面第一个存活的旧行，再不行夹到末尾 */
export function mapCurrent(map, oldCur) {
  if (!map || !map.length) return oldCur;
  if (oldCur < 0) return map.length ? 0 : -1;
  if (oldCur < map.length && map[oldCur] >= 0) return map[oldCur];
  for (var i = oldCur + 1; i < map.length; i++) if (map[i] >= 0) return map[i];
  for (var j = oldCur - 1; j >= 0; j--) if (map[j] >= 0) return map[j];
  return -1;
}
