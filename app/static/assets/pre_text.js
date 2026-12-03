/* pre_text.js — 职责：预处理文本框的纯文本生成与解析（无 DOM / 无全局状态）。
 * 依赖：无（ES 模块，无 import）。
 *
 * 文本格式（一条 [语音] 行 = 一行歌词；[字幕] 行是挂在它上面的可选对照）：
 *   [字幕] [ocr_start_ms, ocr_dur_ms]OCR 文本     ← 可选；括号读不出就不带括号
 *   [语音] [start_ms, dur_ms]字(start_ms,dur_ms)字(start_ms,dur_ms)...
 * 空行只是排版。块号 = 第几条 [语音] 行（方案 D11）。
 * [语音] 括号是权威窗口（D14）：解析成 winStart/winDur 持久化到模型 win_*。
 */
'use strict';

var PRE_WORD_RE = /([^()]*)\((\d+),(\d+)\)/g;
var TAG_RE = /^\[(字幕|语音)\]\s*(.*)$/;
var BRACKET_RE = /^\[(\d+),(\d+)\](.*)$/;
var PLACEHOLDER_MARK = '※';          /* 插字占位符（任何位置都拦；「？」是无语音占位行/普通字） */
export var L0_MAX_ERRORS = 5;

function r0(v) { return Math.round(Number(v) || 0); }

/* 窗口：优先 win_*（D14），旧数据缺字段时用首末字兜底（视为已自愈）。 */
export function lineWindow(l) {
  var words = l.words || [];
  if (l.win_start_ms != null && l.win_end_ms != null) {
    return { s: r0(l.win_start_ms), e: r0(l.win_end_ms) };
  }
  if (words.length) return { s: r0(words[0].start_ms), e: r0(words[words.length - 1].end_ms) };
  return { s: r0(l.start_ms), e: r0(l.end_ms) };
}

export function preBlockText(l) {
  l = l || {};
  var win = lineWindow(l);
  var tokens = '';
  var words = l.words || [];
  for (var i = 0; i < words.length; i++) {
    var w = words[i];
    var ws = r0(w.start_ms);
    var we = r0(w.end_ms);
    tokens += String(w.char == null ? '' : w.char) + '(' + ws + ',' + Math.max(0, we - ws) + ')';
  }
  /* ocr_text 为空就不输出 [字幕] 行（D3/§5 第 6 条）：不能给 placeholder 补 `？`，
   * 否则删掉字幕行后一保存又复活成 `[字幕] ？`。占位字在 [语音] 行里（words）。 */
  var ocrText = l.ocr_text != null ? String(l.ocr_text) : '';
  var out = '';
  if (ocrText) {
    if (l.ocr_start_ms != null && l.ocr_end_ms != null) {
      var os = r0(l.ocr_start_ms);
      var oe = r0(l.ocr_end_ms);
      out = '[字幕] [' + os + ',' + Math.max(0, oe - os) + ']' + ocrText + '\n';
    } else {
      /* 删过 [字幕] 行 / 括号读不出：只输出文本，不伪造括号（方案 §5 第 6 条） */
      out = '[字幕] ' + ocrText + '\n';
    }
  }
  return out + '[语音] [' + win.s + ',' + Math.max(0, win.e - win.s) + ']' + tokens;
}

export function buildPreText(lines) {
  var blocks = [];
  for (var i = 0; i < lines.length; i++) blocks.push(preBlockText(lines[i]));
  return blocks.join('\n\n');
}

/* 解析 [语音] 行尾的逐字标注：char(start,dur)，文本=字拼接。
 * token 文本不要求单码点：预处理会原样保留多字/英文 ASR token（如「你好」「Feel」），
 * 格式本身由 `(start,dur)` 定界、无歧义，这里必须能往返（2026-12-03 复核 H1）。
 * 有任何无时间的字符或括号残留 → 抛错（不静默丢字）。 */
export function parsePreWords(body, blockNo) {
  var words = [];
  var m;
  PRE_WORD_RE.lastIndex = 0;
  while ((m = PRE_WORD_RE.exec(body))) {
    var ch = m[1].trim();
    if (!ch) {
      throw new Error('第 ' + blockNo + ' 块[语音]行有空标注：' + m[0].slice(0, 20));
    }
    var ws = parseInt(m[2], 10);
    var dur = parseInt(m[3], 10);
    if (!isFinite(ws) || !isFinite(dur)) {
      throw new Error('第 ' + blockNo + ' 块[语音]行时间超出范围：' + m[0].slice(0, 24));
    }
    words.push({ char: ch, start_ms: ws, end_ms: ws + Math.max(0, dur) });
  }
  var leftover = body.replace(PRE_WORD_RE, '');
  if (leftover.trim() !== '' || /[()]/.test(leftover)) {
    throw new Error('第 ' + blockNo + ' 块[语音]行存在无时间的字符：' + leftover.trim().slice(0, 20));
  }
  return words;
}

/* 解析 textarea（D11：按行标记配对，不按空行分块，不校验块数）。
 * 返回 { blocks, errors, errorTotal }：
 *   blocks   解析成功的 [语音] 行（顺序 = 文本顺序）
 *   errors   L0 语法问题（最多 L0_MAX_ERRORS 条；全部收集，不 fail-fast）
 * 块号 = 第几条 [语音] 标记行（括号破损的 [语音] 行也占号，与行号槽一致）。 */
export function parsePreText(text) {
  var src = String(text == null ? '' : text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  var rows = src.split('\n');
  var blocks = [];
  var errors = [];
  var errorTotal = 0;
  var pending = null; /* 上一条 [字幕]：{ocrStart, ocrDur, ocrText, hasOcr} */
  var pendingDup = false; /* 同一条 [语音] 上方出现了多条 [字幕]：不静默丢文本 */
  var no = 0;

  function err(block, message) {
    errorTotal++;
    if (errors.length < L0_MAX_ERRORS) errors.push({ code: 'L0', block: block, blocks: block > 0 ? [block] : [], message: message });
  }

  for (var ri = 0; ri < rows.length; ri++) {
    var s = rows[ri].trim();
    if (!s) continue; /* 空行：纯排版 */
    var tag = s.match(TAG_RE);
    if (!tag) {
      err(0, '第 ' + (ri + 1) + ' 行无法识别：' + s.slice(0, 40));
      pending = null;
      pendingDup = false;
      continue;
    }
    var rest = tag[2] || '';
    var br = rest.match(BRACKET_RE);
    if (tag[1] === '字幕') {
      /* 装饰行（D3）：文本采信；括号读不出就置空，不报错、不兜底。
       * 连续多条 [字幕] 只有最后一条能配对，前面的会被静默丢弃——报 L0 让用户删掉。 */
      if (pending) pendingDup = true;
      pending = br
        ? { ocrStart: parseInt(br[1], 10), ocrDur: parseInt(br[2], 10), ocrText: br[3].trim(), hasOcr: true }
        : { ocrStart: 0, ocrDur: 0, ocrText: rest.trim(), hasOcr: false };
      continue;
    }
    no++;
    var dup = pendingDup;
    pendingDup = false;
    if (!br) {
      err(no, '第 ' + no + ' 块[语音]行格式破损：' + s.slice(0, 40));
      pending = null;
      continue;
    }
    var words;
    try {
      words = parsePreWords(br[3], no);
    } catch (e) {
      err(no, e.message);
      pending = null;
      continue;
    }
    if (!words.length) {
      err(no, '第 ' + no + ' 块[语音]行没有任何字（想留空位请写 ？(start,dur)）');
      pending = null;
      continue;
    }
    if (dup) err(no, '第 ' + no + ' 块上方有多条 [字幕]：只采信最后一条，前面的会被丢弃');
    var textOut = '';
    var dot = -1;
    for (var wi = 0; wi < words.length; wi++) {
      textOut += words[wi].char;
      /* 「※」是插字占位符，任何位置都拦；「？」是普通字/无语音占位行，不拦 */
      if (dot < 0 && words[wi].char === PLACEHOLDER_MARK) dot = wi;
    }
    if (dot >= 0) {
      err(no, '第 ' + no + ' 块第 ' + (dot + 1) + ' 字是插字占位符「' + words[dot].char + '」，先改成真正的字');
      pending = null;
      continue;
    }
    var winStart = parseInt(br[1], 10);
    var winDur = parseInt(br[2], 10);
    if (!isFinite(winStart) || !isFinite(winDur)) {
      err(no, '第 ' + no + ' 块[语音]行窗口时间超出范围：' + br[0].slice(0, 24));
      pending = null;
      continue;
    }
    blocks.push({
      ocrStart: pending ? pending.ocrStart : 0,
      ocrDur: pending ? pending.ocrDur : 0,
      ocrText: pending ? pending.ocrText : '',
      hasOcr: !!(pending && pending.hasOcr),
      winStart: winStart,
      winDur: winDur,
      winEnd: winStart + winDur,
      words: words,
      text: textOut,
      lineNo: ri + 1
    });
    pending = null; /* 文件末尾孤立的 [字幕] 忽略（不报错、不占号） */
  }
  return { blocks: blocks, errors: errors, errorTotal: errorTotal };
}

/* 文本框块元数据：返回每块 {block, charStart, charEnd, voiceStart}。
 * 块 = 一条 [语音] 标记行；charStart = 紧邻其上的 [字幕] 行首（有则含它），否则 [语音] 行首；
 * charEnd = [语音] 行尾（不含换行）；voiceStart = [语音] 行首。 */
export function preBlockMeta(text) {
  /* 与 parsePreText 共用换行归一：CRLF 下 split('\n') 会把 \r 留在行尾，偏移量全体错位 */
  var src = String(text == null ? '' : text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  var lines = src.split('\n');
  var offsets = [];
  var off = 0;
  for (var i = 0; i < lines.length; i++) {
    offsets.push(off);
    off += lines[i].length + 1;
  }
  var blocks = [];
  var subStart = -1;
  for (var k = 0; k < lines.length; k++) {
    var s = lines[k].trim();
    var lineStart = offsets[k];
    var lineEnd = lineStart + lines[k].length;
    if (/^\[字幕\]/.test(s)) {
      subStart = lineStart;
    } else if (/^\[语音\]/.test(s)) {
      blocks.push({ block: blocks.length + 1, charStart: subStart >= 0 ? subStart : lineStart, charEnd: lineEnd, voiceStart: lineStart });
      subStart = -1;
    } else if (s) {
      subStart = -1; /* 中间夹了无关文本：字幕与语音不再配对 */
    }
  }
  return blocks;
}

/* selectionStart 所属块号（1..N）；块外返回 -1。 */
export function preBlockAtCaret(pos, meta) {
  var list = meta || [];
  pos = Math.max(0, Math.round(Number(pos) || 0));
  for (var i = 0; i < list.length; i++) {
    if (pos >= list[i].charStart && pos <= list[i].charEnd) return list[i].block;
  }
  return -1;
}
