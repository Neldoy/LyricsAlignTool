/* model.js — 职责：歌词模型工具（行规范化 / 重拼 / 质量检查 / 快照 / 文档构造）。
 * 依赖：state.js（S）、util.js（clamp / two）。 */
'use strict';

import { S } from './state.js';
import { clamp, two } from './util.js';

var MAX_MS = 0x7fffffff; /* 与 pre_text.js / 后端 common.MAX_MS 一致 */

function ms(v) {
  return Math.min(MAX_MS, Math.max(0, Math.round(Number(v) || 0)));
}

/* ---------------------------- 模型工具 ---------------------------- */

/* v2 行扩展字段（方案 §3.2）：加载 / 编辑 / 保存全程保留。
 * win_start_ms / win_end_ms：**派生显示字段**（D14 已废，D19），恒等于首末字；不参与判据、导出不读。 */
var LINE_EXTRA_KEYS = ['ocr_text', 'asr_raw_text', 'ocr_start_ms', 'ocr_end_ms', 'kind', 'aligned', 'flags', 'win_start_ms', 'win_end_ms'];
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
      start_ms: ms(w.start_ms),
      end_ms: ms(w.end_ms)
    });
  }
  var text = raw && raw.text != null ? String(raw.text) : '';
  /* v2 不变量：有 words 时 text 恒由 words 拼接（后端 normalize 同口径）；
   * 旧文档/手改 json 的 stale text 在这里自愈，列表与导出不再各说各话。 */
  if (words.length) {
    var buf = '';
    for (var j = 0; j < words.length; j++) buf += words[j].char;
    text = buf;
  }
  /* v2 行：行 start 取首字 start、行 end 取末字 end（导出/落盘 QRC 的不变量）。
   * [语音] 括号只是展示：win_* 是首末字的派生字段（D19），保存时无条件重算。 */
  var start = words.length ? words[0].start_ms : ms(raw && raw.start_ms);
  var end = words.length ? words[words.length - 1].end_ms : ms(raw && raw.end_ms);
  /* 只有行文本、没有逐字数据、且行起止有效时，按行起止均分出字块，保证可编辑。
   * 每字至少 1ms（DESIGN §4.4 连带修复）：时长不够分的行不伪造字块，
   * words 留空后由加载迁移丢弃（D17）。 */
  if (!words.length && text && end > start) {
    var chars = Array.from(text.replace(/\s+/g, ''));
    if (chars.length && end - start >= chars.length) {
      splitEvenly(words, chars, start, end);
      text = chars.join('');
      start = words[0].start_ms;
      end = words[words.length - 1].end_ms;
    }
  }
  var out = copyLineExtras({ start_ms: start, end_ms: end, text: text, words: words }, raw);
  /* 窗口兜底：旧数据缺 win_* 时用首末字（视为已自愈） */
  if (out.win_start_ms == null || out.win_end_ms == null) {
    out.win_start_ms = out.start_ms;
    out.win_end_ms = out.end_ms;
  }
  return out;
}

/* 在 [s,e] 内把 chars 均分成字块：边界按比例取整，相邻至少差 1ms，首尾严格贴 s/e */
export function splitEvenly(words, chars, s, e) {
  var n = chars.length;
  var bounds = [s];
  for (var i = 1; i < n; i++) {
    var b = Math.round(s + (e - s) * i / n);
    bounds.push(Math.max(b, bounds[i - 1] + 1));
  }
  for (var k = 0; k < n; k++) {
    words.push({ char: chars[k], start_ms: bounds[k], end_ms: k === n - 1 ? e : bounds[k + 1] });
  }
  return words;
}

/* 波形编辑改了行区间后，把该行 [语音] 权威窗口同步到新首末字（D14）。
 * 只对真正变过行 start/end 的行调用：未编辑行保持原窗口，1:1 改字不改窗口。
 * 这样模型与 renderPreText 生成的文本始终一致，不会出现“改完波形再切文本改字就被
 * 自己生成的旧括号拦住”的组合问题。 */
export function syncLineWindow(l) {
  if (!l || !l.words || !l.words.length) return l;
  l.win_start_ms = l.words[0].start_ms;
  l.win_end_ms = l.words[l.words.length - 1].end_ms;
  return l;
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
  if (!l.words || !l.words.length) return { level: level, reasons: reasons };
  /* 只保留"不阻断"的信息（DESIGN §4.3）：行时长 < 500ms、时间越出整片。
   * 0 时长 / 同行字交叉倒挂已升级为 L1 阻断（提交时 checks.js 报），这里不再重复。 */
  if (l.end_ms - l.start_ms < 500) { level = 'warn'; reasons.push('行时长 < 500ms'); }
  for (var i = 0; i < l.words.length; i++) {
    var w = l.words[i];
    if (S.durationMs && (w.start_ms < 0 || w.end_ms > S.durationMs)) {
      if (level !== 'error') level = 'warn';
      if (reasons.indexOf('时间越界') < 0) reasons.push('时间越界');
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
    /* 左闭右开 [s, e)：播放头正好落在 e 时归下一行；零时长行走“最近行”兜底。 */
    if (ms >= s && ms < e) return i;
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
   * text 由 words 拼接、行 start = 首字 start、行 end = 末字 end（不变量，
   * 覆盖波形拖拽等所有编辑路径）。 */
  /* win_* 是派生显示字段（D19）：落盘前一律按首末字重算——纯波形路径的候选行不会整体回写，
   * 不在这里派生就会把旧窗口写盘，UI 与 json 互相矛盾。 */
  for (i = 0; i < S.lines.length; i++) {
    var ln = S.lines[i];
    reflowLine(ln);
    if (ln.words && ln.words.length) {
      ln.win_start_ms = ln.words[0].start_ms;
      ln.win_end_ms = ln.words[ln.words.length - 1].end_ms;
    }
  }
  var meta = Object.assign({}, S.meta);
  meta.title = S.meta.title || '';
  meta.artist = S.meta.artist || '';
  meta.offset_ms = S.offsetApplied || 0;
  meta.updated_at = stamp;
  return { version: 2, meta: meta, lines: S.lines };
}
