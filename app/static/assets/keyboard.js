/* keyboard.js — 职责：全局键盘快捷键（保存/撤销/播放/选字/微调/预览）。
 * 依赖：state.js（S/rt）、lines.js、editing.js、playback.js。 */
'use strict';

import { S, rt } from './state.js';
import { refresh, stepWord, gotoLine, zoomToLine } from './lines.js';
import { undo, redo, editWordAt, nudgeWord, insertWord, deleteWord, splitLine, mergeNextLine, mergePrevLine, openWordEditorAtCurrent } from './editing.js';
import { seekTo, togglePlay, playLine, preview, saveAll } from './playback.js';

/* ------------------------------ 键盘 ------------------------------ */

export function onKeyDown(e) {
  var tag = (e.target && e.target.tagName) || '';
  var typing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag);
  var onBtn = tag === 'BUTTON' || tag === 'A';
  var ctrl = e.ctrlKey || e.metaKey;
  var key = e.key || '';
  var code = e.code || '';
  var k = key.length === 1 ? key.toLowerCase() : key;
  var isEnter = key === 'Enter' || code === 'NumpadEnter';

  /* Ctrl+S = 保存：两个按钮与快捷键统一走 saveAll（方案 §5.5）。文本框聚焦时同样生效。 */
  if (ctrl && k === 's') {
    e.preventDefault();
    saveAll();
    return;
  }

  /* 焦点在输入框时其余快捷键一律不拦截：Ctrl+Z/Y 走文本框原生撤销（DESIGN §4.2/§5（复核 B4）），
   * Enter 由字块条就地输入框自己提交（见 #wordEdit） */
  if (typing) return;
  if (ctrl && k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
  if (ctrl && k === 'y') { e.preventDefault(); redo(); return; }
  /* Esc = 取消选中字（回到导航态：点击波形只移播放轴） */
  if (code === 'Escape') {
    e.preventDefault();
    if (S.curWord >= 0) { S.curWord = -1; refresh(true); }
    return;
  }
  /* 焦点在按钮上时，空格/回车留给按钮自身的点击 */
  if (onBtn && (isEnter || code === 'Space')) return;
  if (e.altKey) return;

  if (ctrl) {
    if (isEnter) { e.preventDefault(); splitLine(); return; }
    if (k === 'm') { e.preventDefault(); if (e.shiftKey) mergePrevLine(); else mergeNextLine(); return; }
    return;
  }

  if (isEnter) { e.preventDefault(); openWordEditorAtCurrent(); return; }
  if (code === 'Insert') { e.preventDefault(); insertWord(); return; }
  if (code === 'Delete') { e.preventDefault(); deleteWord(); return; }

  if (code === 'Space' || key === ' ') { e.preventDefault(); togglePlay(); return; }
  if (code === 'Tab') { e.preventDefault(); stepWord(e.shiftKey ? -1 : 1); return; }
  if (code === 'ArrowLeft') { e.preventDefault(); seekTo(S.playhead - (e.shiftKey ? 5000 : 1000), true); return; }
  if (code === 'ArrowRight') { e.preventDefault(); seekTo(S.playhead + (e.shiftKey ? 5000 : 1000), true); return; }
  if (code === 'ArrowUp') { e.preventDefault(); gotoLine(S.curLine - 1); return; }
  if (code === 'ArrowDown') { e.preventDefault(); gotoLine(S.curLine + 1); return; }
  if (code === 'BracketLeft' || key === '[') { e.preventDefault(); nudgeWord('start', e.shiftKey ? -50 : -10); return; }
  if (code === 'BracketRight' || key === ']') { e.preventDefault(); nudgeWord('start', e.shiftKey ? 50 : 10); return; }
  if (code === 'Semicolon' || key === ';' || key === '；') { e.preventDefault(); nudgeWord('end', e.shiftKey ? -50 : -10); return; }
  if (code === 'Quote' || key === "'" || key === '’') { e.preventDefault(); nudgeWord('end', e.shiftKey ? 50 : 10); return; }
  if (k === 'i') { e.preventDefault(); editWordAt(S.curWord, 'start', S.playhead); return; }
  if (k === 'o') { e.preventDefault(); editWordAt(S.curWord, 'end', S.playhead); return; }
  if (k === 's') { e.preventDefault(); playLine(); return; }
  if (k === 'q') { e.preventDefault(); preview('Q'); return; }
  if (k === 'w') { e.preventDefault(); preview('W'); return; }
  if (k === 'e') { e.preventDefault(); preview('E'); return; }
  if (k === 'd') { e.preventDefault(); preview('D'); return; }
  if (k === 'f') { e.preventDefault(); if (rt.view) rt.view.fit(); return; }
  if (k === 'z') { e.preventDefault(); zoomToLine(); return; }
}
