/* editor.js — 职责：单文本框编辑器（raw 文本生成 / 提交候选 / 光标行高亮 / 行号槽 / 切行预检 / 草稿暂存 / 绑定）。
 * 依赖：state.js（S/el）、util.js（pausePlayback）、status.js（updateDirtyUI / clearStatus /
 *       preTextDirty / hideLint / syncEditorBadge / resetBlockHint）、
 *       lines.js（adoptCaretLine / selectLine / focusLineSoft / linkageMismatch / syncLineCount）、
 *       pre_text.js、text_sync.js、checks.js、draft.js。
 *
 * 提交语义（12-03）：保存 = 提交。L0 语法 → 合并结构 → L1 行内 → L2 行间 四步串联，
 * 全过才由 playback.saveAll 写进 S.lines / 落盘；这里只产出"候选行"，不改模型（§3 关键顺序）。 */
'use strict';

import { S, el } from './state.js';
import { pausePlayback } from './util.js';
import { updateDirtyUI, clearStatus, preTextDirty, hideLint, syncEditorBadge, resetBlockHint, toast } from './status.js';
import { adoptCaretLine, selectLine, focusLineSoft, linkageMismatch, syncLineCount } from './lines.js';
import { buildPreText, parsePreText, preBlockMeta, preBlockAtCaret, ocrCopyPlan } from './pre_text.js';
import { mergeLines } from './text_sync.js';
import { checkLines } from './checks.js';
import { repairLines } from './repair.js';
import { loadDraft, saveDraft, clearDraft } from './draft.js';

/* ==================== 预处理 v2：单文本框 raw 编辑器 ====================
 * 复用 #draftWrap/#draftEditor 的视觉、滚动与光标高亮，内容是预处理后的文档：
 *   [字幕] [ocr_start_ms, ocr_dur_ms]OCR 文本        （可选）
 *   [语音] [start_ms, dur_ms]穆(39800,120)桂(40080,560)英(41080,620)
 * [语音] 行逐字含时间；时间一律毫秒。块号 = 第几条 [语音] 行。 */

/* 重新生成 textarea 内容。force=false 时：文本框有未提交修改或处于聚焦状态，
 * 一律不覆盖用户输入。 */
export function renderPreText(force) {
  if (!el.draftEditor) return;
  if (!force && (preTextDirty() || document.activeElement === el.draftEditor)) return;
  var txt = buildPreText(S.lines);
  S.preGenRev = S.rev;
  if (force || document.activeElement !== el.draftEditor) {
    if (el.draftEditor.value !== txt) el.draftEditor.value = txt;
    S.preBaseline = txt;
    /* 程序化重写不是"用户移动光标"：光标放到当前行块首，块号记为已同步，避免导航回环 */
    var meta = preBlockMeta(editorValue());
    var bi = (S.curLine >= 0 && S.curLine < meta.length) ? meta[S.curLine] : null;
    var pos0 = bi ? bi.charStart : 0;
    try { el.draftEditor.selectionStart = pos0; el.draftEditor.selectionEnd = pos0; } catch (e) { /* ignore */ }
    S.lastPreBlock = preBlockAtCaret(pos0, meta);
    setPrecheck(null);
    scheduleDraftHl();
  }
}

/* 文本 → 候选模型（纯计算，不改 S.lines、不发请求）。
 * 文本脏：解析（L0）→ 合并结构（§5）→ 候选行 = 合并结果，win_* 取 [语音] 括号（D14）。
 * 文本不脏（纯波形编辑）：候选行 = 当前模型，win_* 按首末字重算（复核 B1/B2）。
 * 两条路径都跑 L1 + L2。返回 { ok, issues, total, lines, textDirty, added, removed, map, bin }。 */
export function commitText() {
  var dirty = preTextDirty();
  var lines;
  var added = 0;
  var removed = 0;
  var map = null; /* 文本路径：旧下标 → 新下标的映射（§5 第 8 条，当前行保持用） */
  var bin = null; /* 文本路径的回收站副本：校验通过才由 saveAll 提交，失败不污染会话状态 */
  if (dirty) {
    var parsed = parsePreText(editorValue());
    if (parsed.errors.length) {
      return { ok: false, issues: parsed.errors, total: parsed.errorTotal, textDirty: true, stage: 'L0' };
    }
    if (!parsed.blocks.length) {
      return {
        ok: false, textDirty: true, stage: 'L0', total: 1,
        issues: [{ code: 'L0', block: 0, blocks: [], message: '文本里没有任何 [语音] 行：要清空请删除工程，不要靠保存' }]
      };
    }
    bin = Object.assign({}, S.lineBin);
    var merged = mergeLines(S.lines, parsed.blocks, bin);
    lines = merged.lines;
    added = merged.added;
    removed = merged.removed;
    map = merged.map;
  } else {
    /* 纯波形路径：win_* 已在编辑当下按行同步（editing.syncLineWindow），
     * 这里原样使用模型，不再在保存时整表重算——否则未编辑行的宽窗口会被缩窄。 */
    lines = S.lines.slice();
  }
  /* 空模型保护要覆盖两条路径（复核：文本不脏且 S.lines 为空时曾直接 ok=true，
   * 会把空 JSON 写盘、把 QRC 改名成 <base>_0_qrc.txt 并删掉旧交付物）。 */
  if (!lines.length) {
    return {
      ok: false, textDirty: dirty, stage: 'L0', total: 1,
      issues: [{ code: 'L0', block: 0, blocks: [], message: '当前没有任何歌词行：要清空请删除工程，不要靠保存' }]
    };
  }
  /* 自动校正（DESIGN D19）：只改 dur、不动 start，数学上无解的三类原样留给 checkLines 报。 */
  var repaired = repairLines(lines, S.lines, map);
  lines = repaired.lines;
  var issues = checkLines(lines);
  return {
    ok: !issues.length, issues: issues, total: issues.length, lines: lines, textDirty: dirty,
    added: added, removed: removed, map: map, bin: bin, fixes: repaired.fixes
  };
}

/* 切行预检（§4.6）：对整篇文本跑 L0 + L1 + L2，只显示不阻断、不落盘。
 * 与 commitText 同源：先合并结构得到候选行（含窗口跟随），再跑校验。 */
export function runPrecheck() {
  if (!preTextDirty()) { setPrecheck(null); return null; }
  var parsed = parsePreText(editorValue());
  var issues = parsed.errors.slice();
  if (!parsed.errors.length) {
    if (!parsed.blocks.length) {
      /* 与 commitText 同口径：只有 [字幕]/空行时保存会被拦，预检也要提前显示 */
      issues.push({ code: 'L0', block: 0, blocks: [], message: '文本里没有任何 [语音] 行：要清空请删除工程，不要靠保存' });
    } else {
      /* 预检用独立回收站副本：不读也不改会话 lineBin；自动校正后再判（只显示修不掉的） */
      var merged = mergeLines(S.lines, parsed.blocks, {});
      issues = issues.concat(checkLines(repairLines(merged.lines, S.lines, merged.map).lines));
    }
  }
  setPrecheck(issues);
  return issues;
}

function setPrecheck(issues) {
  S.precheck = issues && issues.length ? issues : null;
  invalidateGutter();
  syncEditorBadge();
}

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
  setPrecheck(null);
  hideLint();
  renderPreText(true);
  updateDirtyUI();
}

export function editorValue() {
  return el.draftEditor ? String(el.draftEditor.value || '') : '';
}

/* 光标行高亮（12-02）：用 #draftMirror 量出光标所在"视觉行"的 y。
 * 绝不能按 "\n" 数行——一行可能较长，软折行会把 1 个逻辑行拆成 2~3 个视觉行。 */
export function draftRowTop(text) {
  var m = el.draftMirror;
  var c = el.draftCaret;
  if (!m || !c) return 0;
  m.textContent = text;
  m.appendChild(c); /* 光标位置的小标记，量它的 offsetTop 就是该视觉行的顶 */
  return c.offsetTop;
}

/* 量出来的行位置缓存：滚动只改 translateY。缓存键 = 整串文本 + 光标位 + 内容宽 + 行高。 */
var draftHlCache = { val: null, pos: -1, cw: -1, lh: 0, topA: 0, h: 0 };
var draftHlRaf = 0;

/* 同一帧内的多次触发（滚动会连发）只量一次 */
export function scheduleDraftHl() {
  if (draftHlRaf) return;
  draftHlRaf = requestAnimationFrame(function () { draftHlRaf = 0; syncDraftHl(); });
}

export function syncDraftHl() {
  var ta = el.draftEditor;
  var hl = el.draftHl;
  var wrap = el.draftWrap;
  if (!ta || !hl || !wrap || !el.draftMirror || !el.draftCaret) return;

  /* 文本框 → 左列表/波形：光标跨块才同步（同一块内移动不重复缩放）。
   * 跨块时先跑只读预检（红点 + 角标计数）。
   * 列表/波形写到编辑器时会先把 lastPreBlock 设成目标块，这里就不会反向触发。
   * 文本块数 ≠ 模型行数时索引联动禁用（§6.5）：只把当前行挪过去给波形展开，不反向 seek。 */
  if (!S.navGuard) {
    var navPos = ta.selectionStart == null ? 0 : ta.selectionStart;
    if (navPos > ta.value.length) navPos = ta.value.length;
    var navMeta = preBlockMeta(ta.value);
    var blkNo = preBlockAtCaret(navPos, navMeta);
    if (blkNo !== S.lastPreBlock) {
      S.lastPreBlock = blkNo;
      runPrecheck();
      if (blkNo > 0) {
        if (linkageMismatch()) focusLineSoft(blkNo - 1);
        else selectLine(blkNo - 1, { seek: true });
      }
    }
  }
  syncDraftGutter(); /* 行号槽与光标行高亮共用同一次调度 */
  if (ta.readOnly || !ta.value) { hl.hidden = true; return; }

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
    /* 逻辑行被折成多行时整段高亮；行数按行高归一化再乘回去，避免 offsetTop 取整误差累积 */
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

/* ---------------------- 行号槽（按块显示，块 = [语音] 行） ---------------------- */
var GUTTER_MIN_W = 380;   /* 编辑区比这窄就整列藏掉（撞视频上限的窗口只剩 272px） */
var gutterCache = { val: null, cw: -1, spanByLine: null };
var gutterActive = null;

export function invalidateGutter() {
  gutterCache.val = null;
}

/* 全文灌进镜像层、每行行首插一个零尺寸标记，读回每个逻辑行的视觉行顶。 */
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

/* 每条 [语音] 行一个号：紧邻上方有 [字幕] 就把号标在字幕行（语音行也高亮同一个号），
 * 否则标在语音行自己。分隔线画在每条 [语音] 行之后（末块下不画）。
 * 预检有问题的块（S.precheck）号上加红点。 */
function buildPreGutterRows(val) {
  var measured = measureGutterLines(val);
  var parts = measured.parts;
  var tops = measured.tops;
  var rows = [];
  var blocks = [];
  var subLine = -1;
  var no = 0;
  for (var i = 0; i < parts.length; i++) {
    var s = parts[i].trim();
    if (/^\[字幕\]/.test(s)) {
      subLine = i;
    } else if (/^\[语音\]/.test(s)) {
      no++;
      var at = subLine >= 0 ? subLine : i;
      /* 块上方空行：胶囊定位用它（方案 §7.3）。块 1 由 buildPreText 前置 '\n' 提供槽位；
       * 用户删掉分隔空行时为 null，胶囊暂时消失，保存后自动恢复。 */
      var prev = at - 1;
      var blankTop = (prev >= 0 && parts[prev].trim() === '') ? tops[prev] : null;
      blocks.push({ startLine: at, voiceLine: i, no: no, blankTop: blankTop });
      rows.push({ line: at, no: no, top: tops[at] });
      subLine = -1;
    } else if (s) {
      subLine = -1;
    }
  }
  var separators = [];
  for (var k = 0; k < blocks.length; k++) {
    var v = blocks[k].voiceLine;
    if (k < blocks.length - 1 && v + 1 < parts.length) separators.push(tops[v + 1]);
  }
  return { rows: rows, tops: tops, separators: separators, blocks: blocks };
}

function precheckBlocks() {
  var set = {};
  var issues = S.precheck || [];
  for (var i = 0; i < issues.length; i++) {
    var bs = issues[i].blocks || [];
    for (var k = 0; k < bs.length; k++) set[bs[k]] = true;
  }
  return set;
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
  if (ta.readOnly || !ta.value) { g.hidden = true; gr.hidden = true; hideOcrCopy(); return; }
  g.hidden = false;
  gr.hidden = false;

  var cw = ta.clientWidth;
  var cs = window.getComputedStyle(ta);
  var lh = parseFloat(cs.lineHeight);
  if (!isFinite(lh) || lh <= 0) lh = (parseFloat(cs.fontSize) || 15) * 1.9;

  var bad = precheckBlocks();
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
      if (bad[rows[i].no]) s.classList.add('bad');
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

    var grid = document.createDocumentFragment();
    for (i = 0; i < built.separators.length; i++) {
      var ln = document.createElement('div');
      ln.className = 'draft-grid-line';
      ln.style.top = built.separators[i] + 'px';
      grid.appendChild(ln);
    }
    gri.replaceChildren(grid);

    gutterCache = { val: ta.value, cw: cw, spanByLine: spanByLine, blocks: built.blocks };
    gutterActive = null;
  }

  /* 光标所在逻辑行 → 它有没有号 */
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
  syncOcrCopy(ta, lh);
}

/* ---------------------- 「字幕→语音」胶囊（方案 §3/§4/§5） ----------------------
 * 位置：当前块上方空行的左端（文本列起点），随 textarea 滚动平移（与行号槽共用一次测量）。
 * 只改文本框文本：不自动保存、不落盘、不提交；写入走 execCommand 以保住原生 Ctrl+Z。 */
var ocrCopyCache = { val: null, block: -1, plan: null };

function ocrCopyPlanFor(val, blockNo) {
  if (ocrCopyCache.val === val && ocrCopyCache.block === blockNo) return ocrCopyCache.plan;
  var plan = ocrCopyPlan(val, blockNo);
  ocrCopyCache = { val: val, block: blockNo, plan: plan };
  return plan;
}

function hideOcrCopy() {
  if (el.ocrCopy && !el.ocrCopy.hidden) el.ocrCopy.hidden = true;
}

function syncOcrCopy(ta, lh) {
  var b = el.ocrCopy;
  if (!b) return;
  var blockNo = S.lastPreBlock; /* syncDraftHl 已在本函数之前更新块号 */
  var blk = (blockNo > 0 && gutterCache.blocks) ? gutterCache.blocks[blockNo - 1] : null;
  if (ta.readOnly || !ta.value || !blk || blk.blankTop == null) { hideOcrCopy(); return; }
  var plan = ocrCopyPlanFor(ta.value, blockNo);
  if (!plan.ok) { hideOcrCopy(); return; }
  b.hidden = false;
  var pillH = b.offsetHeight || 22;
  var top = blk.blankTop + (lh - pillH) / 2 - (ta.scrollTop || 0);
  b.style.top = Math.round(top) + 'px';
  var deltaText = plan.delta == null ? '' : '，起点差 ' + (plan.delta >= 0 ? '+' : '') + plan.delta + 'ms';
  b.title = '第 ' + blockNo + ' 块：OCR ' + plan.count + ' 字 / 语音 ' + plan.count + ' 字' +
    deltaText + '；按顺序写入，时间不变';
}

/* 写入：保存/恢复光标与 scrollTop；execCommand 触发原生 input 与撤销栈，失败降级 setRangeText。
 * 返回是否真的改到了文本（两条路径都失败时不弹"已替换"）。 */
function applyOcrCopy(ta, plan) {
  var selS = ta.selectionStart == null ? 0 : ta.selectionStart;
  var selE = ta.selectionEnd == null ? selS : ta.selectionEnd;
  var scroll = ta.scrollTop || 0;
  var before = ta.value;
  ta.focus();
  try { ta.setSelectionRange(plan.bodyStart, plan.lineEnd); } catch (e) { /* ignore */ }
  try {
    if (document.execCommand) document.execCommand('insertText', false, plan.body);
  } catch (err) { /* ignore */ }
  /* 以"文本是否真的变了"为准：有的环境 execCommand 返回 false 但其实已插入，避免重复写一次 */
  if (ta.value === before) {
    try {
      ta.setRangeText(plan.body, plan.bodyStart, plan.lineEnd, 'preserve');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    } catch (e2) { /* ignore */ }
  }
  var changed = ta.value !== before;
  var len = ta.value.length;
  try {
    ta.setSelectionRange(Math.min(selS, len), Math.min(selE, len));
  } catch (e3) { /* ignore */ }
  ta.scrollTop = scroll;
  return changed;
}

/* 胶囊事件：mousedown 阻止默认，保持 textarea 焦点与光标；click 重新判定后写入。 */
export function bindOcrCopy() {
  var b = el.ocrCopy;
  if (!b) return;
  b.addEventListener('mousedown', function (e) { e.preventDefault(); });
  b.addEventListener('click', function () {
    var ta = el.draftEditor;
    if (!ta || ta.readOnly || !S.project) return;
    var blockNo = S.lastPreBlock;
    var plan = ocrCopyPlan(ta.value, blockNo);
    if (!plan.ok) { hideOcrCopy(); return; }
    if (!applyOcrCopy(ta, plan)) { toast('替换失败，请手动改这一行'); return; }
    toast('第 ' + blockNo + ' 块：已用字幕替换 ' + plan.count + ' 个字');
    scheduleDraftHl();
  });
}

/* 把光标放到某块（1 起）的 [语音] 行首并滚入可视；定位提示 / #draftLint 点击用 */
export function locateBlock(blockNo) {
  var ta = el.draftEditor;
  if (!ta) return false;
  var b = preBlockMeta(ta.value)[blockNo - 1];
  if (!b) return false;
  var pos = b.voiceStart;
  S.navGuard++;
  try {
    S.lastPreBlock = b.block;
    ta.selectionStart = pos;
    ta.selectionEnd = pos;
    var top = draftRowTop(ta.value.slice(0, pos));
    var cs = window.getComputedStyle(ta);
    var lh = parseFloat(cs.lineHeight);
    if (!isFinite(lh) || lh <= 0) lh = 28.5;
    if (top < ta.scrollTop) ta.scrollTop = Math.max(0, top - 4);
    else if (top + lh > ta.scrollTop + ta.clientHeight) {
      ta.scrollTop = Math.max(0, top + lh - ta.clientHeight + 4);
    }
    ta.focus();
    /* 定位不只挪文本光标：当前行/播放头/波形展开也要跟到出问题的块（方案 §4.1）。
     * 显式定位与左列表同口径：同一行也强制缩放，否则视口被拖走后点了没反应。 */
    selectLine(b.block - 1, { seek: true, zoomAll: true });
    S.navGuard++;
    try {
      ta.selectionStart = pos;
      ta.selectionEnd = pos;
    } finally {
      S.navGuard--;
    }
    scheduleDraftHl();
  } finally {
    S.navGuard--;
  }
  return true;
}

/* textarea.value 赋值后浏览器会把光标移到末尾；这里放回当前行对应块首，
 * 并记下块号，避免下一帧 syncDraftHl 把当前行带到末块并 seek。 */
function resetCaretToCurrentBlock() {
  var ta = el.draftEditor;
  if (!ta) return;
  var meta = preBlockMeta(ta.value);
  var idx = S.curLine >= 0 && S.curLine < meta.length ? S.curLine : 0;
  var pos = meta[idx] ? meta[idx].charStart : 0;
  try { ta.selectionStart = pos; ta.selectionEnd = pos; } catch (e) { /* ignore */ }
  S.lastPreBlock = preBlockAtCaret(pos, meta);
}

/* 「还原到已保存版本」：文本框回到基线（模型未动），退出脏态 / 锁定，清草稿 */
export function resetToSaved() {
  if (S.preBaseline == null || !el.draftEditor) return;
  cancelStash();
  if (S.project) clearDraft(S.project.id);
  el.draftEditor.value = S.preBaseline;
  S.preGenRev = S.rev;
  S.commitIssues = null;
  S.lastBlockSig = undefined;
  S.autoFixes = [];
  setPrecheck(null);
  hideLint();
  clearStatus();
  syncLineCount();
  updateDirtyUI();
  resetCaretToCurrentBlock();
  scheduleDraftHl();
}

/* ---------------------- 草稿暂存（§6.4） ---------------------- */
var stashTimer = 0;

function scheduleStash() {
  if (stashTimer) clearTimeout(stashTimer);
  stashTimer = setTimeout(function () {
    stashTimer = 0;
    if (S.project && preTextDirty()) saveDraft(S.project.id, editorValue());
  }, 1000);
}

export function cancelStash() {
  if (stashTimer) { clearTimeout(stashTimer); stashTimer = 0; }
}

/* 进入工程后：有草稿且与刚生成的内容不同 → 问是否恢复；恢复则填入文本框并进入锁定态。 */
export function maybeRestoreDraft() {
  if (!S.project || !el.draftEditor) return false;
  var d = loadDraft(S.project.id);
  if (!d) return false;
  if (d.text === editorValue()) { clearDraft(S.project.id); return false; }
  var when = d.savedAt ? d.savedAt.replace('T', ' ').slice(5, 16) : '时间未知';
  if (!window.confirm('有未提交的草稿（' + when + '），恢复？\n「取消」= 放弃草稿，用已保存版本。')) {
    clearDraft(S.project.id);
    return false;
  }
  el.draftEditor.value = d.text;
  S.commitIssues = null;
  S.lastBlockSig = undefined;
  setPrecheck(null);
  hideLint();
  syncLineCount();
  updateDirtyUI();
  resetCaretToCurrentBlock();
  scheduleDraftHl();
  return true;
}

/* 切换工程时先清空编辑器（载入完成前不可编辑） */
export function resetEditor() {
  cancelStash();
  S.preBaseline = null;
  S.preGenRev = -1;
  S.lastPreBlock = -1;
  S.commitIssues = null;
  S.lastBlockSig = undefined;
  S.lineBin = {};
  S.autoFixes = [];
  S.savingAll = null; /* 切工程后旧工程的在途保存不得挡住新工程的第一次保存 */
  draftHlCache = { val: null, pos: -1, cw: -1, lh: 0, topA: 0, h: 0 };
  setPrecheck(null);
  hideLint();
  if (el.draftEditor) {
    el.draftEditor.readOnly = true;
    el.draftEditor.classList.add('disabled');
    if (el.draftWrap) el.draftWrap.classList.add('disabled');
    el.draftEditor.value = '载入中…';
    syncDraftHl();
  }
  updateDirtyUI();
}

/* 编辑器 textarea：脏位、草稿暂存、光标行高亮、软折行重算、#draftLint 交互。 */
export function bindEditor() {
  if (!el.draftEditor) return;
  /* 编辑框内容变化 → 编辑即暂停、脏位/按钮，并重算高亮（走节流）。
   * 旧的保存错误 / 预检结果不再代表当前文本：一并清掉（D7：输入过程中不报错）。 */
  el.draftEditor.addEventListener('input', function () {
    pausePlayback();   /* 编辑即暂停 */
    adoptCaretLine();  /* 播放跟随可能把当前行带走，动手时以光标所在块为准 */
    clearStatus();
    resetBlockHint();
    S.commitIssues = null;
    S.autoFixes = [];
    hideLint();
    setPrecheck(null);
    syncLineCount();
    updateDirtyUI();
    scheduleStash();
    scheduleDraftHl();
  });
  /* 光标行高亮：点、敲、选、滚 都要重算（补 document 级 selectionchange 兜住方向键） */
  ['keyup', 'mouseup', 'click', 'select', 'scroll'].forEach(function (ev) {
    el.draftEditor.addEventListener(ev, scheduleDraftHl);
  });
  el.draftEditor.addEventListener('focus', scheduleDraftHl);
  document.addEventListener('selectionchange', function () {
    if (document.activeElement === el.draftEditor) scheduleDraftHl();
  });
  /* 右上角问题摘要：点开/收起浮层；浮层条目点击 → 定位到该块；点外部收起 */
  if (el.lintSummary) {
    el.lintSummary.addEventListener('click', function (e) {
      e.stopPropagation();
      if (el.lintPop) el.lintPop.hidden = !el.lintPop.hidden;
    });
    document.addEventListener('click', function (e) {
      if (!el.lintPop || el.lintPop.hidden) return;
      if (el.lintPop.contains(e.target) || el.lintSummary.contains(e.target)) return;
      el.lintPop.hidden = true;
    });
  }
  if (el.lintPopList) {
    el.lintPopList.addEventListener('click', function (e) {
      var item = e.target && e.target.closest ? e.target.closest('.lint-item') : null;
      if (!item) return;
      var n = parseInt(item.getAttribute('data-block'), 10);
      if (el.lintPop) el.lintPop.hidden = true;
      if (n > 0) locateBlock(n);
    });
  }
  /* 「已自动校正 N 处」标签：点开/收起明细浮层；点外部收起 */
  if (el.autoFixChip) {
    el.autoFixChip.addEventListener('click', function (e) {
      e.stopPropagation();
      if (el.autoFixPop) el.autoFixPop.hidden = !el.autoFixPop.hidden;
    });
    document.addEventListener('click', function (e) {
      if (!el.autoFixPop || el.autoFixPop.hidden) return;
      if (el.autoFixPop.contains(e.target) || el.autoFixChip.contains(e.target)) return;
      el.autoFixPop.hidden = true;
    });
  }
  /* #draftLint：点整条 → 定位到第一条问题的块；右侧按钮 → 还原到已保存版本 */
  if (el.draftLint) {
    el.draftLint.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('.draft-lint-reset')) {
        resetToSaved();
        return;
      }
      var issues = S.commitIssues || [];
      var first = issues[0];
      if (first && first.block > 0) locateBlock(first.block);
    });
  }
  /* 宽度一变折行点就全变（窗口缩放）——必须重算 */
  if (typeof ResizeObserver !== 'undefined' && el.draftWrap) {
    new ResizeObserver(function () { scheduleDraftHl(); }).observe(el.draftWrap);
  }
  bindOcrCopy();
}
