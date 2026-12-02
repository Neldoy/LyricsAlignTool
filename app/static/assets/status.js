/* status.js — 职责：toast、状态角标（临时消息 / 持久脏状态）与脏位 UI。
 * 依赖：state.js（S/el）、util.js（$ / pausePlayback）。 */
'use strict';

import { S, el } from './state.js';
import { $, pausePlayback } from './util.js';

var toastTimer = 0;

export function toast(msg) {
  var t = $('toast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'toast';
    t.className = 'toast';
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { t.classList.remove('show'); }, 1800);
}

/* 状态角标（编辑器头部右上角，原顶栏 #saveState 已合并进来）：
 * 有临时消息就显示消息（保存中 / 保存失败 / 载入…），没有就显示持久脏状态。
 * 临时消息不会自己过期：文本框一改（旧消息已不代表当前内容）或保存成功/载入完成时清掉。 */
export function setStatus(msg, isErr, detail) {
  S.statusMsg = msg ? { text: msg, err: !!isErr, detail: detail || msg } : null;
  syncEditorBadge();
}

export function clearStatus() {
  if (!S.statusMsg) return;
  S.statusMsg = null;
  syncEditorBadge();
}

/* 脏状态：模型或 textarea 较上次落盘有改动。两个保存按钮都走 saveAll，
 * 只在本区脏时启用，脏时描橙圈。 */
export function updateDirtyUI() {
  var pd = !!S.dirty || preTextDirty();
  if (el.btnSync) {
    el.btnSync.disabled = !pd || !S.project;
    el.btnSync.classList.toggle('dirty', pd);
    el.btnSync.title = pd ? '保存 (Ctrl+S) · 有未保存的修改' : '保存 (Ctrl+S)';
  }
  if (el.btnEditorSync) {
    el.btnEditorSync.disabled = !pd || !S.project;
    el.btnEditorSync.classList.toggle('dirty', pd);
    el.btnEditorSync.title = pd ? '保存修改 · 有未保存的修改' : '保存修改';
  }
  syncEditorBadge();
}

/* opts.noPause：保存时把文本框改动并入模型的场景不算“动手编辑”，不打断播放 */
export function markDirty(opts) {
  if (!opts || !opts.noPause) {
    pausePlayback(); /* 编辑即暂停：模型一改就停播放，避免当前行被播放推进抢走 */
  }
  S.dirty = true;
  S.rev++;
  updateDirtyUI();
}

export function preTextDirty() {
  if (S.preBaseline == null) return false;
  var val = el.draftEditor ? String(el.draftEditor.value || '') : '';
  return val !== S.preBaseline;
}

/* 状态角标唯一渲染口：临时消息优先，其次 未载入 / 有修改 / 已保存。 */
function syncEditorBadge() {
  if (!el.editorState) return;
  var st = S.statusMsg;
  var text, cls = '', title;
  if (st) {
    text = st.text;
    if (st.err) cls = 'err';
    title = st.detail || st.text;
  } else {
    var dirty = !!S.project && (!!S.dirty || preTextDirty());
    text = !S.project ? '未载入' : (dirty ? '有修改' : '已保存');
    if (dirty) cls = 'warn';
    title = text === '有修改'
      ? '有未保存的修改（Ctrl+S 保存）'
      : (text === '已保存' ? '内容与上次保存一致' : '字幕 / 语音文本框');
  }
  if (el.editorState.textContent !== text) el.editorState.textContent = text;
  el.editorState.classList.toggle('warn', cls === 'warn');
  el.editorState.classList.toggle('err', cls === 'err');
  el.editorState.title = title;
}
