/* hosts.js — 职责：WaveView / WordBar 的 host 适配器（视图 ↔ 模型桥接）。
 * 依赖：state.js（S）、status.js（preTextDirty）、editing.js、lines.js、playback.js。 */
'use strict';

import { S } from './state.js';
import { preTextDirty } from './status.js';
import { pushUndo, editWordAt, shiftLine, openWordEditor } from './editing.js';
import { refresh, setCurrent, scrollListToLine, highlightPreBlock } from './lines.js';
import { seekTo, setSelection } from './playback.js';

/* 文本未提交 = 波形区锁定（DESIGN D2）：视图据此不进入拖拽手势（否则 beginEdit→pushUndo 会脏撤销栈）。
 * 真正改模型的函数在 editing.js 里还有一道守卫，这里只是让手势别启动。 */
function locked() { return preTextDirty(); }

var waveHost = {
  getDurationMs: function () { return S.durationMs; },
  getLines: function () { return S.lines; },
  getCurrent: function () { return { line: S.curLine, word: S.curWord }; },
  getSelection: function () { return S.selection; },
  getPeaks: function () { return S.peaks; },
  isLocked: locked,
  beginEdit: function () { pushUndo(); },
  endEdit: function () { /* 拖动结束，快照已在 beginEdit 压栈 */ },
  onSeek: function (ms, seekAudio) {
    seekTo(ms, seekAudio !== false); /* seekTo 内部已把当前行同步到播放头 */
  },
  onSetWordBoundary: function (kind, ms, opts) { return editWordAt(S.curWord, kind, ms, opts); },
  onShiftLine: function (delta, opts) { shiftLine(delta, opts); },
  onSelection: function (a, b) { setSelection(a, b); }
};

var barHost = {
  getDurationMs: function () { return S.durationMs; },
  getLines: function () { return S.lines; },
  getCurrent: function () { return { line: S.curLine, word: S.curWord }; },
  getPlayhead: function () { return S.playhead; },
  isLocked: locked,
  beginEdit: function () { pushUndo(); },
  onEditWord: function (line, word, kind, ms, opts) {
    return editWordAt(word, kind, ms, { noUndo: true, line: line, link: !!(opts && opts.link) });
  },
  /* 点击字块 = 选中/再点取消（toggle）；边界拖动只对选中字开放 */
  onClickWord: function (line, word) {
    if (S.curLine === line && S.curWord === word) {
      S.curWord = -1;
      refresh(true);
    } else {
      /* 合并后跨行选字也要把播放头带过去，保持“当前行 = 播放头所在行” */
      setCurrent(line, word, { seek: line !== S.curLine });
    }
    /* 波形点字 → 左列表 active/滚动 + 文本框高亮所在块 */
    scrollListToLine(line);
    highlightPreBlock(line);
  },
  onEditText: function (line, word, rect) { openWordEditor(line, word, rect); }
};

export { waveHost, barHost };
