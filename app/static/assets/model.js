/* model.js — 职责：歌词模型工具（行规范化 / 重拼 / 质量检查 / 快照 / 文档构造）。
 * 依赖：state.js（S）、util.js（clamp / two）。 */
'use strict';

import { S } from './state.js';
import { clamp, two } from './util.js';

/* ---------------------------- 模型工具 ---------------------------- */

/* v2 行扩展字段（方案 §3.2）：加载 / 编辑 / 保存全程保留。 */
var LINE_EXTRA_KEYS = ['ocr_text', 'asr_raw_text', 'ocr_start_ms', 'ocr_end_ms', 'kind', 'aligned', 'flags'];
export function copyLineExtras(dst, raw) {
  if (!raw) return dst;
  for (var i = 0; i < LINE_EXTRA_KEYS.length; i++) {
    var k = LINE_EXTRA_KEYS[i];
    if (!(k in raw)) continue;
    var v = raw[k];
    if (k === 'flags') dst.flags = Array.isArray(v) ? v.slice() : [];
    else dst[k] = v;
  }
  return dst;
}

export function normLine(raw) {
  var words = [];
  var src = (raw && raw.words) || [];
  for (var i = 0; i < src.length; i++) {
    var w = src[i] || {};
    var ch = w.char == null ? '' : String(w.char);
    if (!ch) continue;
    words.push({
      char: ch,
      start_ms: Math.round(Number(w.start_ms) || 0),
      end_ms: Math.round(Number(w.end_ms) || 0)
    });
  }
  var text = raw && raw.text != null ? String(raw.text) : '';
  if (!text) {
    var buf = '';
    for (var j = 0; j < words.length; j++) buf += words[j].char;
    text = buf;
  }
  /* v2 行：行 start 以文档的 start_ms 为准（raw 文本框 [语音] 括号 start），
   * 行 end 取末字 end。 */
  var start = words.length ? words[0].start_ms : Math.round(Number(raw && raw.start_ms) || 0);
  var end = words.length ? words[0].end_ms : Math.round(Number(raw && raw.end_ms) || 0);
  if (words.length) {
    if (raw.start_ms != null) start = Math.round(Number(raw.start_ms) || 0);
    end = words[words.length - 1].end_ms;
  }
  /* 只有行文本、没有逐字数据、且行起止有效时，按行起止均分出字块，保证可编辑。
   * 0 时长（start==end==0）的"待对齐"行保持 words 空，不伪造从 0 开始的假字块。 */
  if (!words.length && text && end > start) {
    var chars = Array.from(text.replace(/\s+/g, ''));
    if (chars.length) {
      var s0 = start;
      var e0 = end;
      var step = (e0 - s0) / chars.length;
      for (var n = 0; n < chars.length; n++) {
        words.push({
          char: chars[n],
          start_ms: Math.round(s0 + n * step),
          end_ms: Math.round(s0 + (n + 1) * step)
        });
      }
      text = chars.join('');
      start = words[0].start_ms;
      end = words[words.length - 1].end_ms;
    }
  }
  return copyLineExtras({ start_ms: start, end_ms: end, text: text, words: words }, raw);
}

export function recomputeLine(l) {
  if (!l.words || !l.words.length) return l;
  var minS = l.words[0].start_ms;
  var maxE = l.words[0].end_ms;
  var text = '';
  for (var i = 0; i < l.words.length; i++) {
    var w = l.words[i];
    if (w.start_ms < minS) minS = w.start_ms;
    if (w.end_ms > maxE) maxE = w.end_ms;
    text += w.char;
  }
  l.start_ms = minS;
  l.end_ms = maxE;
  if (text) l.text = text;
  return l;
}

/* 文本编辑后的行重拼（DESIGN §4.5）：text=逐字拼接，start=首字 start，end=末字 end。
 * 与 recomputeLine 的区别：这里严格取首/末字，而不是全行最小/最大，语义更直白。 */
export function reflowLine(l) {
  if (!l) return l;
  if (!l.words || !l.words.length) { l.text = ''; return l; }
  var buf = '';
  for (var i = 0; i < l.words.length; i++) buf += l.words[i].char;
  l.text = buf;
  l.start_ms = l.words[0].start_ms;
  l.end_ms = l.words[l.words.length - 1].end_ms;
  return l;
}

export function curLine() {
  return S.curLine >= 0 && S.curLine < S.lines.length ? S.lines[S.curLine] : null;
}

export function curWord() {
  var l = curLine();
  if (!l || !l.words || !l.words.length) return null;
  if (S.curWord < 0) return null; /* -1 = 未选中任何字（导航态） */
  return l.words[clamp(S.curWord, 0, l.words.length - 1)] || null;
}

export function lineQuality(l) {
  var level = 'ok';
  var reasons = [];
  if (!l.words || !l.words.length) {
    if (l.end_ms <= l.start_ms) { level = 'error'; reasons.push('行时长 ≤ 0'); }
    return { level: level, reasons: reasons };
  }
  if (l.end_ms <= l.start_ms) { level = 'error'; reasons.push('行 end ≤ start'); }
  else if (l.end_ms - l.start_ms < 500) { level = 'warn'; reasons.push('行时长 < 500ms'); }
  for (var i = 0; i < l.words.length; i++) {
    var w = l.words[i];
    if (w.end_ms <= w.start_ms) { level = 'error'; reasons.push('第' + (i + 1) + '字 end ≤ start'); }
    if (S.durationMs && (w.start_ms < 0 || w.end_ms > S.durationMs)) {
      if (level !== 'error') level = 'warn';
      if (reasons.indexOf('时间越界') < 0) reasons.push('时间越界');
    }
    if (i > 0 && w.start_ms < l.words[i - 1].end_ms) {
      if (level !== 'error') level = 'warn';
      if (reasons.indexOf('字重叠') < 0) reasons.push('字重叠');
    }
  }
  return { level: level, reasons: reasons };
}

/* --------------------- 播放头 → 当前行（方案 §5.3/§5.4） --------------------- */

export function findPlayingLine(ms) {
  var best = -1;
  var bestD = Infinity;
  for (var i = 0; i < S.lines.length; i++) {
    var l = S.lines[i];
    var s = Number(l.start_ms) || 0;
    var e = Number(l.end_ms) || 0;
    if (e < s) e = s;
    if (ms >= s && ms <= e) return i;
    var d = ms < s ? (s - ms) : (ms - e);
    if (d < bestD) { bestD = d; best = i; }
  }
  return best;
}

export function snapshot() {
  return {
    lines: JSON.parse(JSON.stringify(S.lines)),
    curLine: S.curLine,
    curWord: S.curWord
  };
}

export function copyWords(words) {
  var out = [];
  for (var i = 0; i < (words || []).length; i++) {
    out.push({ char: words[i].char, start_ms: words[i].start_ms, end_ms: words[i].end_ms });
  }
  return out;
}

export function buildDoc() {
  var i;
  var now = new Date();
  var stamp = now.getFullYear() + '-' + two(now.getMonth() + 1) + '-' + two(now.getDate()) +
    'T' + two(now.getHours()) + ':' + two(now.getMinutes()) + ':' + two(now.getSeconds());
  /* v2 文档。行字段（words/text/start/end + ocr/asr 扩展字段）原样带上；
   * text 由 words 拼接、行 end = 末字 end；行 start 保留模型值
   * （raw 文本框的 [语音] 括号 start 是行起点，不按首字重推）。 */
  for (i = 0; i < S.lines.length; i++) {
    var pl = S.lines[i];
    if (pl.words && pl.words.length) {
      var buf = '';
      for (var wi = 0; wi < pl.words.length; wi++) buf += pl.words[wi].char;
      pl.text = buf;
      pl.end_ms = pl.words[pl.words.length - 1].end_ms;
    }
  }
  var meta = Object.assign({}, S.meta);
  meta.title = S.meta.title || '';
  meta.artist = S.meta.artist || '';
  meta.offset_ms = S.offsetApplied || 0;
  meta.updated_at = stamp;
  return { version: 2, meta: meta, lines: S.lines };
}
