/* editor.js — 职责：单文本框编辑器（raw 文本生成 / 解析 / 应用、光标行高亮、行号槽、绑定）。
 * 依赖：state.js（S/el）、util.js（pausePlayback）、model.js（copyLineExtras / copyWords）、
 *       status.js（markDirty / updateDirtyUI / clearStatus / preTextDirty）、
 *       lines.js（refresh / adoptCaretLine / selectLine）。 */
'use strict';

import { S, el } from './state.js';
import { pausePlayback } from './util.js';
import { copyLineExtras, copyWords } from './model.js';
import { markDirty, updateDirtyUI, clearStatus, preTextDirty } from './status.js';
import { refresh, adoptCaretLine, selectLine } from './lines.js';

/* ==================== 预处理 v2：单文本框 raw 编辑器 ====================
 * 复用 #draftWrap/#draftEditor 的视觉、滚动与光标高亮，但内容不是 QRC 文件，
 * 而是每行"字幕 + 语音"两块（块间空一行）：
 *   [字幕] [ocr_start_ms, ocr_dur_ms]OCR 文本
 *   [语音] [start_ms, dur_ms]穆(39800,120)桂(40080,560)英(41080,620)
 * [语音] 行逐字含时间（与输入对比文件同口径）；时间一律毫秒。
 * 按块显示行号槽与分隔线（每块一个号，见 syncDraftGutter），不做 QRC 行解析。 */

function preBlockText(l) {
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

function buildPreText() {
  var blocks = [];
  for (var i = 0; i < S.lines.length; i++) blocks.push(preBlockText(S.lines[i]));
  return blocks.join('\n\n');
}

/* 重新生成 textarea 内容。force=false 时：文本框有未提交修改或处于聚焦状态，
 * 一律不覆盖用户输入（否则点添字/删字、拖字块后模型 rev 变化会把文本改动静默冲掉）。 */
export function renderPreText(force) {
  if (!el.draftEditor) return;
  if (!force && (preTextDirty() || document.activeElement === el.draftEditor)) return;
  var txt = buildPreText();
  S.preGenRev = S.rev;
  if (force || document.activeElement !== el.draftEditor) {
    if (el.draftEditor.value !== txt) el.draftEditor.value = txt;
    S.preBaseline = txt;
    /* 程序化重写（载入/保存/波形改时间后的重生成）不应被当成"用户移动光标"：
     * 把光标放到当前行块的 [字幕] 行首，并把块号记为已同步，避免导航回环。 */
    var meta = preBlockMeta();
    var bi = (S.curLine >= 0 && S.curLine < meta.length) ? meta[S.curLine] : null;
    var pos0 = bi ? bi.charStart : 0;
    try { el.draftEditor.selectionStart = pos0; el.draftEditor.selectionEnd = pos0; } catch (e) { /* ignore */ }
    S.lastPreBlock = preBlockAtCaret(pos0, meta);
    scheduleDraftHl();
  }
}

/* 文本框块元数据：返回每块 {block, charStart, charEnd}。
 * charStart = [字幕] 行首 offset，charEnd = [语音] 行尾 offset（不含换行）。 */
export function preBlockMeta() {
  var val = editorValue();
  var lines = val.split('\n');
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
  var list = meta || preBlockMeta();
  pos = Math.max(0, Math.round(Number(pos) || 0));
  for (var i = 0; i < list.length; i++) {
    if (pos >= list[i].charStart && pos <= list[i].charEnd) return list[i].block;
  }
  return -1;
}

var PRE_LINE_RE = /^\[(字幕|语音)\]\s*\[(\d+),(\d+)\](.*)$/;
var PRE_WORD_RE = /([^()]*)\((\d+),(\d+)\)/g;

/* 解析 [语音] 行尾的逐字标注：char(start,dur)，文本=字拼接。
 * 有任何无时间的字符或括号残留 → 抛错（不静默丢字）。 */
function parsePreWords(body, blockNo) {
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
 * 先整体校验，任何错误都抛错（调用方不改模型、不落盘）。 */
function parsePreText(text) {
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
    var textOut = '';
    for (var wi = 0; wi < words.length; wi++) textOut += words[wi].char;
    blocks.push({
      ocrStart: parseInt(first[2], 10),
      ocrDur: parseInt(first[3], 10),
      ocrText: first[4].trim(),
      start: parseInt(second[2], 10),
      dur: parseInt(second[3], 10),
      words: words,
      text: textOut
    });
  }
  if (blocks.length !== S.lines.length) {
    throw new Error('块数 ' + blocks.length + ' 与模型行数 ' + S.lines.length + ' 不一致');
  }
  return blocks;
}

/* textarea → 模型（不落盘）。[字幕] 只改 ocr_text / OCR 窗口；
 * [语音] 的逐字时间完全以文本框为准（words 直接替换），行 start 取括号 start，
 * 行 end 取末字 end；扩展字段（asr_raw_text/kind/flags 等）保留。 */
export function applyPreText(text) {
  var blocks = parsePreText(text); /* 先整体校验，失败不改模型 */
  var model = [];
  for (var i = 0; i < S.lines.length; i++) {
    var l = S.lines[i];
    var b = blocks[i];
    var lineEnd = b.words.length ? b.words[b.words.length - 1].end_ms : b.start + Math.max(0, b.dur);
    var merged = copyLineExtras({
      start_ms: b.start,
      end_ms: lineEnd,
      text: b.text,
      words: copyWords(b.words)
    }, l);
    merged.ocr_text = b.ocrText;
    merged.ocr_start_ms = b.ocrStart;
    merged.ocr_end_ms = b.ocrStart + Math.max(0, b.ocrDur);
    model.push(merged);
  }
  S.lines = model;
  markDirty({ noPause: true }); /* 模型已变；随后 saveAll 会把模型写盘 */
  refresh(true);
}

/* 编辑器装配：#draftWrap 加 raw-pre 标记，行号槽/分隔线按块显示（每块一个号）。 */
export function applyEditorUI() {
  if (el.draftWrap) {
    el.draftWrap.hidden = false;
    el.draftWrap.classList.add('raw-pre');
  }
  if (el.draftEditor) {
    el.draftEditor.readOnly = false;
    el.draftEditor.classList.remove('disabled');
    if (el.draftWrap) el.draftWrap.classList.remove('disabled');
  }
  renderPreText(true);
  updateDirtyUI();
}

export function editorValue() {
  return el.draftEditor ? String(el.draftEditor.value || '') : '';
}

/* 光标行高亮（12-02）：用 #draftMirror 量出光标所在"视觉行"的 y。
 * 绝不能按 "\n" 数行——一行可能较长，软折行会把 1 个逻辑行拆成 2~3 个视觉行，
 * 每折一次高亮就会整体错位上移一行（12-02 实测 34 逻辑行排成 39 视觉行）。 */
export function draftRowTop(text) {
  var m = el.draftMirror;
  var c = el.draftCaret;
  if (!m || !c) return 0;
  m.textContent = text;
  m.appendChild(c); /* 光标位置的小标记，量它的 offsetTop 就是该视觉行的顶 */
  return c.offsetTop;
}

/* 量出来的行位置缓存：滚动只改 translateY，不必每次把上万字重新灌进镜像层。
 * 缓存有效性按"整串文本 + 光标位 + 内容宽 + 行高"判：只比长度会漏掉等长替换/粘贴。 */
var draftHlCache = { val: null, pos: -1, cw: -1, lh: 0, topA: 0, h: 0 };
var draftHlRaf = 0;

/* 同一帧内的多次触发（滚动会连发）只量一次 */
export function scheduleDraftHl() {
  if (draftHlRaf) return;
  draftHlRaf = requestAnimationFrame(function () { draftHlRaf = 0; syncDraftHl(); });
}

export function syncDraftHl() {
  syncDraftGutter(); /* 行号槽与光标行高亮共用同一次调度（同一帧只跑一遍） */
  var ta = el.draftEditor;
  var hl = el.draftHl;
  var wrap = el.draftWrap;
  if (!ta || !hl || !wrap || !el.draftMirror || !el.draftCaret) return;
  if (ta.readOnly || !ta.value) { hl.hidden = true; return; }

  /* 文本框 → 左列表/波形：光标跨块才同步（同一块内移动不重复缩放）。
   * 列表/波形写到编辑器时会先把 lastPreBlock 设成目标块，这里就不会反向触发。 */
  if (!S.navGuard) {
    var navPos = ta.selectionStart == null ? 0 : ta.selectionStart;
    if (navPos > ta.value.length) navPos = ta.value.length;
    var navMeta = preBlockMeta();
    var blkNo = preBlockAtCaret(navPos, navMeta);
    if (blkNo !== S.lastPreBlock) {
      S.lastPreBlock = blkNo;
      if (blkNo > 0 && blkNo <= S.lines.length) {
        /* 光标跨块 = 选择该行：当前行与播放头一起移过去（合并后只有一个状态） */
        selectLine(blkNo - 1, { seek: true });
      }
    }
  }
  var val = ta.value;
  var pos = ta.selectionStart == null ? 0 : ta.selectionStart;
  if (pos > val.length) pos = val.length;
  var cw = ta.clientWidth;

  var cs = window.getComputedStyle(ta);
  var lh = parseFloat(cs.lineHeight);
  if (!isFinite(lh) || lh <= 0) lh = (parseFloat(cs.fontSize) || 13.5) * 1.8;

  var fresh = draftHlCache.val === val && draftHlCache.pos === pos &&
    draftHlCache.cw === cw && draftHlCache.lh === lh;
  if (!fresh) {
    /* 镜像层宽度取 textarea 的内容宽（clientWidth 已扣掉滚动条），折行点才一致 */
    el.draftMirror.style.width = cw + 'px';
    var lineStart = pos > 0 ? val.lastIndexOf('\n', pos - 1) + 1 : 0;
    var nl = val.indexOf('\n', pos);
    var lineEnd = nl < 0 ? val.length : nl;
    var topA = draftRowTop(val.slice(0, lineStart));
    var topB = draftRowTop(val.slice(0, lineEnd));
    /* 逻辑行被折成多行时整段高亮（与编辑器的"当前行"语义一致）。
     * 行数按行高归一化再乘回去，避免 offsetTop 取整误差逐行累积（3 行以上会看出偏）。 */
    var rows = Math.max(1, Math.round((topB - topA) / lh) + 1);
    draftHlCache = { val: val, pos: pos, cw: cw, lh: lh, topA: topA, h: rows * lh };
  }

  var top = draftHlCache.topA - (ta.scrollTop || 0);
  var h = draftHlCache.h;
  if (top + h < 0 || top > wrap.clientHeight) { hl.hidden = true; return; }
  hl.hidden = false;
  hl.style.height = h + 'px';
  hl.style.transform = 'translateY(' + Math.round(top) + 'px)';
}

/* ---------------------- 行号槽（按块显示） ----------------------
 * 每块（[字幕]+[语音]）一个号，位置靠 #draftMirror 逐行插零尺寸标记后读
 * offsetTop（写一次 + 读 N 次 = 一次布局），软折行不会让后面的号整体上移。
 * 滚动只改 inner 的 translateY，和 #draftHl 完全同一套机制。 */
var GUTTER_MIN_W = 380;   /* 编辑区比这窄就整列藏掉（撞视频上限的窗口只剩 272px） */
var gutterCache = { val: null, cw: -1, spanByLine: null };
var gutterActive = null;

/* 全文灌进镜像层、每行行首插一个零尺寸标记，读回每个逻辑行的视觉行顶。
 * 软折行时 tops[i] 仍是该逻辑行首所在视觉行的顶（不按行高乘）。 */
function measureGutterLines(val) {
  var m = el.draftMirror;
  var parts = val.split('\n');
  var i;
  var frag = document.createDocumentFragment();
  var marks = [];
  for (i = 0; i < parts.length; i++) {
    var mk = document.createElement('span');
    mk.className = 'ln-mark';
    frag.appendChild(mk);
    marks.push(mk);
    if (parts[i]) frag.appendChild(document.createTextNode(parts[i]));
    if (i < parts.length - 1) frag.appendChild(document.createTextNode('\n'));
  }
  m.replaceChildren(frag);
  var tops = [];
  for (i = 0; i < parts.length; i++) tops.push(marks[i].offsetTop);
  return { parts: parts, tops: tops };
}

/* preprocessed：每块一个号，只标在该块 [字幕] 行；[语音] 与块间空行留空。
 * 分隔线画在每块 [语音] 行之后（块与块之间），末块下不画。 */
function buildPreGutterRows(val) {
  var measured = measureGutterLines(val);
  var parts = measured.parts;
  var tops = measured.tops;
  var rows = [];
  var blocks = [];
  var cur = null;
  var no = 0;
  for (var i = 0; i < parts.length; i++) {
    var s = parts[i].trim();
    if (/^\[字幕\]/.test(s)) {
      no++;
      cur = { startLine: i, voiceLine: -1, no: no };
      blocks.push(cur);
      rows.push({ line: i, no: no, top: tops[i] });
    } else if (/^\[语音\]/.test(s) && cur && cur.voiceLine < 0) {
      cur.voiceLine = i;
    }
  }
  var separators = [];
  for (var k = 0; k < blocks.length - 1; k++) {
    var v = blocks[k].voiceLine;
    if (v >= 0 && v + 1 < parts.length) separators.push(tops[v + 1]);
  }
  return { rows: rows, tops: tops, separators: separators, blocks: blocks };
}

export function syncDraftGutter() {
  var ta = el.draftEditor;
  var g = el.draftGutter;
  var gi = el.draftGutterInner;
  var gr = el.draftGrid;
  var gri = el.draftGridInner;
  var wrap = el.draftWrap;
  if (!ta || !g || !gi || !gr || !gri || !wrap) return;
  /* 窄模式只藏号列（.no-gutter），分隔线保留——它不占宽度 */
  wrap.classList.toggle('no-gutter', wrap.clientWidth > 0 && wrap.clientWidth < GUTTER_MIN_W);
  if (ta.readOnly || !ta.value) { g.hidden = true; gr.hidden = true; return; }
  g.hidden = false;
  gr.hidden = false;

  var cw = ta.clientWidth;
  var cs = window.getComputedStyle(ta);
  var lh = parseFloat(cs.lineHeight);
  if (!isFinite(lh) || lh <= 0) lh = (parseFloat(cs.fontSize) || 15) * 1.9;

  if (gutterCache.val !== ta.value || gutterCache.cw !== cw) {
    /* 与高亮层同一口径：content 宽取 textarea 的 clientWidth（已扣掉自身滚动条） */
    el.draftMirror.style.width = cw + 'px';
    var built = buildPreGutterRows(ta.value);
    var rows = built.rows;
    var box = document.createDocumentFragment();
    var spanByLine = {};
    var i;
    for (i = 0; i < rows.length; i++) {
      var s = document.createElement('span');
      s.className = 'draft-gutter-no';
      s.textContent = String(rows[i].no);
      s.style.top = rows[i].top + 'px';
      s.style.height = lh + 'px';
      s.style.lineHeight = lh + 'px';
      box.appendChild(s);
      spanByLine[rows[i].line] = s;
    }
    /* 光标落在 [语音] 行时也高亮本块号（块内两行同一号） */
    for (i = 0; i < built.blocks.length; i++) {
      var blk = built.blocks[i];
      var sp = spanByLine[blk.startLine];
      if (!sp) continue;
      if (blk.voiceLine >= 0) spanByLine[blk.voiceLine] = sp;
    }
    gi.replaceChildren(box);

    /* 分隔线画在每块 [语音] 之后（末块下不画） */
    var grid = document.createDocumentFragment();
    for (i = 0; i < built.separators.length; i++) {
      var ln = document.createElement('div');
      ln.className = 'draft-grid-line';
      ln.style.top = built.separators[i] + 'px';
      grid.appendChild(ln);
    }
    gri.replaceChildren(grid);

    gutterCache = { val: ta.value, cw: cw, spanByLine: spanByLine };
    gutterActive = null;
  }

  /* 光标所在逻辑行 → 它有没有号（元信息/壳行没有，就不高亮任何号） */
  var pos = ta.selectionStart == null ? 0 : ta.selectionStart;
  if (pos > ta.value.length) pos = ta.value.length;
  var line = 0;
  for (var p = ta.value.indexOf('\n'); p >= 0 && p < pos; p = ta.value.indexOf('\n', p + 1)) line++;
  var cur = gutterCache.spanByLine ? gutterCache.spanByLine[line] : null;
  if (cur !== gutterActive) {
    if (gutterActive) gutterActive.classList.remove('on');
    if (cur) cur.classList.add('on');
    gutterActive = cur;
  }
  var ty = 'translateY(' + Math.round(-(ta.scrollTop || 0)) + 'px)';
  gi.style.transform = ty;
  gri.style.transform = ty;
}

/* 切换工程时先清空编辑器（载入完成前不可编辑） */
export function resetEditor() {
  S.preBaseline = null;
  S.preGenRev = -1;
  S.lastPreBlock = -1;
  draftHlCache = { val: null, pos: -1, cw: -1, lh: 0, topA: 0, h: 0 };
  if (el.draftEditor) {
    el.draftEditor.readOnly = true;
    el.draftEditor.classList.add('disabled');
    if (el.draftWrap) el.draftWrap.classList.add('disabled');
    el.draftEditor.value = '载入中…';
    syncDraftHl();
  }
  updateDirtyUI();
}

/* 编辑器 textarea：脏位、光标行高亮、软折行重算。 */
export function bindEditor() {
  if (!el.draftEditor) return;
  /* 编辑框内容变化 → 编辑即暂停、脏位/按钮，并重算高亮（走节流） */
  el.draftEditor.addEventListener('input', function () {
    pausePlayback();   /* 编辑即暂停 */
    adoptCaretLine();  /* 播放跟随可能把当前行带走，动手时以光标所在块为准 */
    clearStatus();     /* 内容一变，旧的保存错误/提示就不再代表当前文本 */
    updateDirtyUI();
    scheduleDraftHl();
  });
  /* 光标行高亮：点、敲、选、滚 都要重算（补 document 级 selectionchange 兜住方向键）。
   * 全部走 rAF 节流：滚动一行会连发几次事件，每帧只量一次就够。 */
  ['keyup', 'mouseup', 'click', 'select', 'scroll'].forEach(function (ev) {
    el.draftEditor.addEventListener(ev, scheduleDraftHl);
  });
  el.draftEditor.addEventListener('focus', scheduleDraftHl);
  document.addEventListener('selectionchange', function () {
    if (document.activeElement === el.draftEditor) scheduleDraftHl();
  });
  /* 宽度一变折行点就全变（窗口缩放）——必须重算 */
  if (typeof ResizeObserver !== 'undefined' && el.draftWrap) {
    new ResizeObserver(function () { scheduleDraftHl(); }).observe(el.draftWrap);
  }
}
