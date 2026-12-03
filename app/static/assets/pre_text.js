/* pre_text.js — 职责：预处理文本框的纯文本生成与解析（无 DOM / 无全局状态）。
 * 依赖：无（ES 模块，无 import）。
 *
 * 文本格式（每块两行，块间空一行）：
 *   [字幕] [ocr_start_ms, ocr_dur_ms]OCR 文本
 *   [语音] [start_ms, dur_ms]字(start_ms,dur_ms)字(start_ms,dur_ms)...
 */
'use strict';

var PRE_LINE_RE = /^\[(字幕|语音)\]\s*\[(\d+),(\d+)\](.*)$/;
var PRE_WORD_RE = /([^()]*)\((\d+),(\d+)\)/g;

export function preBlockText(l) {
  var ocrS = l.ocr_start_ms != null ? Math.round(Number(l.ocr_start_ms) || 0) : Math.round(Number(l.start_ms) || 0);
  var ocrE = l.ocr_end_ms != null ? Math.round(Number(l.ocr_end_ms) || 0) : Math.round(Number(l.end_ms) || 0);
  var ocrText = l.ocr_text != null ? String(l.ocr_text) : '';
  if (!ocrText && l.kind === 'placeholder') ocrText = '？';
  var st = Math.round(Number(l.start_ms) || 0);
  var en = Math.round(Number(l.end_ms) || 0);
  var tokens = '';
  var words = l.words || [];
  for (var i = 0; i < words.length; i++) {
    var w = words[i];
    var ws = Math.round(Number(w.start_ms) || 0);
    var we = Math.round(Number(w.end_ms) || 0);
    tokens += String(w.char == null ? '' : w.char) + '(' + ws + ',' + Math.max(0, we - ws) + ')';
  }
  return '[字幕] [' + ocrS + ',' + Math.max(0, ocrE - ocrS) + ']' + ocrText + '\n' +
    '[语音] [' + st + ',' + Math.max(0, en - st) + ']' + tokens;
}

export function buildPreText(lines) {
  var blocks = [];
  for (var i = 0; i < lines.length; i++) blocks.push(preBlockText(lines[i]));
  return blocks.join('\n\n');
}

/* 解析 [语音] 行尾的逐字标注：char(start,dur)，文本=字拼接。
 * 有任何无时间的字符或括号残留 → 抛错（不静默丢字）。 */
export function parsePreWords(body, blockNo) {
  var words = [];
  var m;
  PRE_WORD_RE.lastIndex = 0;
  while ((m = PRE_WORD_RE.exec(body))) {
    var ch = m[1];
    var cps = Array.from(ch.trim());
    if (cps.length !== 1) {
      throw new Error('第 ' + blockNo + ' 块[语音]行有非单字标注：' + ch.slice(0, 20));
    }
    var ws = parseInt(m[2], 10);
    var dur = parseInt(m[3], 10);
    words.push({ char: cps[0], start_ms: ws, end_ms: ws + Math.max(0, dur) });
  }
  var leftover = body.replace(PRE_WORD_RE, '');
  if (leftover.trim() !== '' || /[()]/.test(leftover)) {
    throw new Error('第 ' + blockNo + ' 块[语音]行存在无时间的字符：' + leftover.trim().slice(0, 20));
  }
  return words;
}

/* 解析 textarea：空行分隔块，每块恰好 [字幕] + [语音] 两行。
 * 先整体校验，任何错误都抛错（调用方不改模型、不落盘）。
 * expectedLines 非 null 时校验块数（与模型行数一致）。
 * 行 start 以首字 start 为准（[语音] 括号只是展示，手改文本后不参与）；
 * [语音] 行没有任何字（空行）视为格式错误，阻止保存。 */
export function parsePreText(text, expectedLines) {
  var src = String(text == null ? '' : text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  var rawBlocks = src.split(/\n[ \t]*\n/);
  var blocks = [];
  for (var bi = 0; bi < rawBlocks.length; bi++) {
    var rows = rawBlocks[bi].split('\n');
    var kept = [];
    for (var ri = 0; ri < rows.length; ri++) {
      if (rows[ri].trim() !== '') kept.push(rows[ri].trim());
    }
    if (!kept.length) continue; /* 连续空行留下的空块 */
    var no = blocks.length + 1;
    if (kept.length !== 2) {
      throw new Error('第 ' + no + ' 块应为 2 行（[字幕] + [语音]），实际 ' + kept.length + ' 行');
    }
    var first = kept[0].match(PRE_LINE_RE);
    var second = kept[1].match(PRE_LINE_RE);
    if (!first) throw new Error('第 ' + no + ' 块第 1 行格式破损：' + kept[0].slice(0, 40));
    if (!second) throw new Error('第 ' + no + ' 块第 2 行格式破损：' + kept[1].slice(0, 40));
    if (first[1] !== '字幕') throw new Error('第 ' + no + ' 块第 1 行必须是 [字幕]');
    if (second[1] !== '语音') throw new Error('第 ' + no + ' 块第 2 行必须是 [语音]');
    var words = parsePreWords(second[4], no);
    if (!words.length) throw new Error('第 ' + no + ' 块[语音]行为空');
    var textOut = '';
    for (var wi = 0; wi < words.length; wi++) textOut += words[wi].char;
    blocks.push({
      ocrStart: parseInt(first[2], 10),
      ocrDur: parseInt(first[3], 10),
      ocrText: first[4].trim(),
      start: words[0].start_ms,
      dur: parseInt(second[3], 10),
      words: words,
      text: textOut
    });
  }
  if (expectedLines != null && blocks.length !== expectedLines) {
    throw new Error('块数 ' + blocks.length + ' 与模型行数 ' + expectedLines + ' 不一致');
  }
  return blocks;
}

/* 文本框块元数据：返回每块 {block, charStart, charEnd}。
 * charStart = [字幕] 行首 offset，charEnd = [语音] 行尾 offset（不含换行）。 */
export function preBlockMeta(text) {
  var lines = String(text == null ? '' : text).split('\n');
  var offsets = [];
  var off = 0;
  for (var i = 0; i < lines.length; i++) {
    offsets.push(off);
    off += lines[i].length + 1;
  }
  var blocks = [];
  var cur = null;
  for (var k = 0; k < lines.length; k++) {
    var s = lines[k].trim();
    var lineStart = offsets[k];
    var lineEnd = lineStart + lines[k].length;
    if (/^\[字幕\]/.test(s)) {
      cur = { block: blocks.length + 1, charStart: lineStart, charEnd: lineEnd };
      blocks.push(cur);
    } else if (/^\[语音\]/.test(s) && cur) {
      cur.charEnd = lineEnd;
      cur = null;
    }
  }
  return blocks;
}

/* selectionStart 所属块号（1..N）；块间空行/块外返回 -1。 */
export function preBlockAtCaret(pos, meta) {
  var list = meta || [];
  pos = Math.max(0, Math.round(Number(pos) || 0));
  for (var i = 0; i < list.length; i++) {
    if (pos >= list[i].charStart && pos <= list[i].charEnd) return list[i].block;
  }
  return -1;
}
