/* debug.js — 职责：调试钩子（window.__*，供手工/自动化断言；多数只读，__saveAll 会触发保存）。
 * 依赖：state.js、model.js、status.js、editor.js、lines.js、playback.js、hosts.js。 */
'use strict';

import { S, el, rt } from './state.js';
import { curLine } from './model.js';
import { preTextDirty } from './status.js';
import { commitText, editorValue, resetToSaved, runPrecheck, syncDraftGutter, syncDraftHl } from './editor.js';
import { ocrCopyPlan } from './pre_text.js';
import { followPlayhead } from './lines.js';
import { saveAll } from './playback.js';
import { barHost } from './hosts.js';

/* ---------------------------- 只读调试钩子 ---------------------------- */

window.__lyricsState = function () { return JSON.parse(JSON.stringify(S.lines)); };
window.__waveState = function () {
  if (!rt.view) return null;
  return {
    pxPerMs: rt.view.pxPerMs,
    viewStartMs: rt.view.viewStart,
    viewEndMs: rt.view.viewEnd(),
    spanMs: rt.view.w / rt.view.pxPerMs,
    width: rt.view.w
  };
};
/* 以下 4 个钩子（__curState/__wordBarRect/__wordBarRectOf/__alignProbe）仅供手工调试：
 * 仓库内脚本与冒烟均不依赖，勿在自动化里新增引用。 */
window.__curState = function () { return { line: S.curLine, word: S.curWord }; };
/* 字块条上第 k 个字块的矩形（CSS px，相对 #wordCanvas）；手工调试专用 */
window.__wordBarRect = function (k) { return rt.bar ? rt.bar.wordRect(S.curLine, k) : null; };
window.__wordBarRectOf = function (line, k) { return rt.bar ? rt.bar.wordRect(line, k) : null; };
/* 时间轴一致性探针：字块条与波形对同一个 ms 的 x，必须逐像素一致；手工调试专用 */
window.__alignProbe = function (line, word) {
  if (!rt.bar || !rt.view) return null;
  var li = line == null ? S.curLine : line;
  var wi = word == null ? 1 : word;
  var l = S.lines[li];
  if (!l || !l.words || !l.words[wi]) return null;
  var ms = l.words[wi].start_ms;
  var wx = rt.bar.timeToX(ms);
  var vx = rt.view.timeToX(ms);
  return {
    line: li,
    word: wi,
    char: l.words[wi].char,
    ms: ms,
    endMs: l.words[wi].end_ms,
    wordX: wx,
    waveX: vx,
    diff: Math.abs(wx - vx),
    blockW: (l.words[wi].end_ms - ms) * rt.view.pxPerMs,
    pxPerMs: rt.view.pxPerMs,
    viewStartMs: rt.view.viewStart,
    barW: rt.bar.w,
    waveW: rt.view.w
  };
};
window.__editState = function () {
  var l = curLine();
  return {
    line: S.curLine,
    word: S.curWord,
    lines: S.lines.length,
    words: l && l.words ? l.words.length : 0,
    undo: S.undo.length,
    redo: S.redo.length
  };
};
/* 预处理 raw 编辑器状态（只读调试钩子）：供手工/自动化断言 */
window.__preEditorState = function () {
  return {
    dirty: !!S.dirty,
    textDirty: preTextDirty(),
    locked: preTextDirty(),
    editorState: el.editorState ? el.editorState.textContent : '',
    btnSyncDisabled: el.btnSync ? !!el.btnSync.disabled : null,
    btnEditorSyncDisabled: el.btnEditorSync ? !!el.btnEditorSync.disabled : null,
    draftVisible: !!(el.draftWrap && !el.draftWrap.hidden),
    rawPre: !!(el.draftWrap && el.draftWrap.classList.contains('raw-pre')),
    readOnly: !!(el.draftEditor && el.draftEditor.readOnly),
    curLine: S.curLine,
    curWord: S.curWord,
    playhead: S.playhead,
    activeZone: S.activeZone,
    lastPreBlock: S.lastPreBlock,
    lineCount: el.lineCount ? el.lineCount.textContent : '',
    selectionStart: el.draftEditor && el.draftEditor.selectionStart != null ? el.draftEditor.selectionStart : null,
    value: editorValue()
  };
};
/* 提交相关只读钩子（改版方案）：#draftLint 文案 / 预检结果 / 提交检测结果（不改模型、不落盘） */
window.__draftLint = function () {
  var box = el.draftLint;
  if (!box) return null;
  return {
    hidden: !!box.hidden,
    warn: box.classList.contains('warn'),
    text: (box.querySelector('.draft-lint-msg') || {}).textContent || '',
    more: (box.querySelector('.draft-lint-more') || {}).textContent || ''
  };
};
window.__precheck = function () { return JSON.parse(JSON.stringify(S.precheck || [])); };
/* 右上角问题摘要 / 浮层（只读）：摘要文案、浮层开合、全部条目 */
window.__lintSummary = function () {
  var btn = el.lintSummary;
  if (!btn) return null;
  var items = el.lintPopList ? Array.prototype.slice.call(el.lintPopList.children) : [];
  return {
    hidden: !!btn.hidden,
    text: btn.textContent || '',
    popHidden: el.lintPop ? !!el.lintPop.hidden : null,
    items: items.map(function (n) {
      var h = n.querySelector('.lint-item-head');
      var m = n.querySelector('.lint-item-msg');
      return {
        block: parseInt(n.getAttribute('data-block'), 10) || 0,
        head: h ? h.textContent : '',
        msg: m ? m.textContent : ''
      };
    })
  };
};
window.__commitText = function () {
  var r = commitText();
  return { ok: r.ok, stage: r.stage || null, textDirty: r.textDirty, added: r.added, removed: r.removed,
    lines: r.lines ? r.lines.length : null, issues: JSON.parse(JSON.stringify(r.issues || [])) };
};
window.__runPrecheck = function () { return JSON.parse(JSON.stringify(runPrecheck() || [])); };
window.__resetToSaved = resetToSaved;
/* 行号槽状态（只读调试钩子）：供手工/自动化断言号列、分隔线与窄模式 */
window.__gutterState = function () {
  syncDraftGutter();
  var gi = el.draftGutterInner;
  var gri = el.draftGridInner;
  var wrap = el.draftWrap;
  var nums = gi ? Array.prototype.slice.call(gi.children) : [];
  var seps = gri ? Array.prototype.slice.call(gri.children) : [];
  var active = gi ? gi.querySelector('.draft-gutter-no.on') : null;
  return {
    hidden: el.draftGutter ? !!el.draftGutter.hidden : null,
    noGutter: !!(wrap && wrap.classList.contains('no-gutter')),
    numbers: nums.map(function (n) {
      return { text: n.textContent, top: parseFloat(n.style.top) };
    }),
    separators: seps.map(function (n) { return parseFloat(n.style.top); }),
    active: active ? active.textContent : '',
    markTops: el.draftMirror
      ? Array.prototype.slice.call(el.draftMirror.querySelectorAll('.ln-mark')).map(function (m) { return m.offsetTop; })
      : []
  };
};
window.__saveAll = function () { return saveAll(); };
/* 「字幕→语音」胶囊状态（只读调试钩子）：显隐、文案、位置与当前块的替换计划，供手工/自动化断言 */
window.__ocrCopyState = function () {
  var b = el.ocrCopy;
  if (!b) return null;
  var r = b.getBoundingClientRect();
  var wrap = el.draftWrap ? el.draftWrap.getBoundingClientRect() : null;
  var blockNo = S.lastPreBlock;
  var plan = null;
  try { plan = ocrCopyPlan(editorValue(), blockNo); } catch (e) { plan = { ok: false, reason: 'error' }; }
  return {
    hidden: !!b.hidden,
    text: b.textContent || '',
    title: b.title || '',
    top: parseFloat(b.style.top) || 0,
    height: r.height,
    width: r.width,
    left: r.left,
    right: r.right,
    wrapLeft: wrap ? wrap.left : null,
    wrapRight: wrap ? wrap.right : null,
    block: blockNo,
    plan: plan
  };
};
/* 三方导航调试钩子：手动跑一帧编辑器同步 / 模拟波形时间与字块点击 */
window.__syncPreNav = function () {
  syncDraftHl();
  return { curLine: S.curLine, curWord: S.curWord, lastPreBlock: S.lastPreBlock };
};
window.__preNavFromTime = function (ms) {
  followPlayhead(ms);
  return { curLine: S.curLine, curWord: S.curWord, lastPreBlock: S.lastPreBlock };
};
window.__barClickWord = function (line, word) {
  barHost.onClickWord(line, word);
  return { curLine: S.curLine, curWord: S.curWord, lastPreBlock: S.lastPreBlock };
};
