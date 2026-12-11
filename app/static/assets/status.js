/* status.js — 职责：toast、状态角标（临时消息 / 持久脏状态）与脏位 UI。
 * 依赖：state.js（S/el）、util.js（$ / pausePlayback）。 */
'use strict';

import { S, el } from './state.js';
import { $, pausePlayback } from './util.js';
import { issueLabel, issueWhere } from './checks.js';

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
    el.btnEditorSync.title = pd ? '保存 · 有未保存的修改' : '保存';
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
  S.autoFixes = []; /* 「已自动校正」只代表上一次保存；模型一动就不成立了 */
  updateDirtyUI();
}

export function preTextDirty() {
  if (S.preBaseline == null) return false;
  var val = el.draftEditor ? String(el.draftEditor.value || '') : '';
  return val !== S.preBaseline;
}

/* 波形区锁定（DESIGN D2 / §6.1）：由状态推导——文本脏即锁，不另设 flag。
 * 返回 true = 已锁。带 hint 时按"问题集合变化"去重弹一次提示，不每次 mousedown 都弹。 */
export function waveLocked(hint) {
  if (!preTextDirty()) return false;
  if (hint) notifyBlocked(S.commitIssues || S.precheck || []);
  return true;
}

/* 阻断提示（切区作废 / 锁定期按键共用）：只在错误集合变化时 toast。 */
export function notifyBlocked(issues) {
  issues = issues || [];
  var sig = JSON.stringify(issues.map(function (i) { return i.message; }));
  if (S.lastBlockSig === sig) return;
  S.lastBlockSig = sig;
  toast(issues.length
    ? '波形区已锁定：' + issues[0].message + (issues.length > 1 ? '（还有 ' + (issues.length - 1) + ' 条）' : '')
    : '文本有未提交的修改：波形区已锁定，先保存（Ctrl+S）');
}

/* 文本一变就允许下一次阻断再提示 */
export function resetBlockHint() {
  S.lastBlockSig = undefined;
}

/* ---------------------- #draftLint：提交被拦时的常驻错误条（§6.2） ---------------------- */
/* 只负责文案与显隐；点击定位 / 还原按钮由 editor.js 绑定（它管 textarea 与光标）。 */

export function showLint(issues, total, opts) {
  var box = el.draftLint;
  if (!box) return;
  issues = issues || [];
  if (!issues.length) { hideLint(); return; }
  var more = Math.max(0, (total || issues.length) - 1);
  var msg = box.querySelector('.draft-lint-msg');
  var cnt = box.querySelector('.draft-lint-more');
  if (msg) msg.textContent = issues[0].message;
  if (cnt) cnt.textContent = more > 0 ? '还有 ' + more + ' 条' : '';
  box.title = issues.map(function (i) { return i.message; }).join('\n');
  box.classList.toggle('warn', !!(opts && opts.warn));
  box.hidden = false;
}

export function hideLint() {
  if (el.draftLint) el.draftLint.hidden = true;
}

/* 右上角问题摘要 + 浮层：切行预检（S.precheck）与提交被拦（S.commitIssues）共用。
 * 摘要显示第一条的「第 N 块 · 问题类型」，点开浮层列出全部（每条带完整 message）。
 * 每次按键都会走到这里；问题集合没变就不重建浮层按钮列表。 */
var lintSig = null;

function lintSignature(issues) {
  var parts = [];
  for (var i = 0; i < issues.length; i++) {
    var it = issues[i] || {};
    parts.push((it.code || '') + '|' + (it.block || 0) + '|' +
      (it.blocks || []).join(',') + '|' + (it.message || ''));
  }
  return parts.join('\n');
}

export function syncLintSummary() {
  var issues = (S.commitIssues && S.commitIssues.length ? S.commitIssues : (S.precheck || []));
  var btn = el.lintSummary;
  var pop = el.lintPop;
  var list = el.lintPopList;
  if (!btn) return;
  var sig = lintSignature(issues);
  if (sig === lintSig) return;
  lintSig = sig;
  if (!issues.length) {
    btn.hidden = true;
    if (pop) pop.hidden = true;
    if (list) list.replaceChildren();
    return;
  }
  var first = issues[0];
  var head = issueWhere(first) + ' · ' + issueLabel(first);
  btn.textContent = head + (issues.length > 1 ? '（还有 ' + (issues.length - 1) + ' 条）' : '');
  btn.title = issues.map(function (i) { return i.message; }).join('\n');
  btn.hidden = false;
  if (!list) return;
  var frag = document.createDocumentFragment();
  for (var k = 0; k < issues.length; k++) {
    var it = issues[k];
    var item = document.createElement('button');
    item.type = 'button';
    item.className = 'lint-item';
    item.setAttribute('data-block', String(it.block || 0));
    var h = document.createElement('span');
    h.className = 'lint-item-head';
    h.textContent = issueWhere(it) + ' · ' + issueLabel(it);
    var m = document.createElement('span');
    m.className = 'lint-item-msg';
    m.textContent = it.message || '';
    item.appendChild(h);
    item.appendChild(m);
    frag.appendChild(item);
  }
  list.replaceChildren(frag);
}

/* 状态角标唯一渲染口：临时消息优先，其次 未载入 / 预检问题 / 未提交锁定 / 有修改 / 已保存。 */
export function syncEditorBadge() {
  if (!el.editorState) return;
  var st = S.statusMsg;
  var text, cls = '', title;
  if (st) {
    text = st.text;
    if (st.err) cls = 'err';
    title = st.detail || st.text;
  } else {
    var td = !!S.project && preTextDirty();
    var dirty = !!S.project && (S.dirty || td);
    var issues = S.precheck || [];
    if (!S.project) text = '未载入';
    else if (td && issues.length) text = issues.length + ' 个问题';
    else if (td) text = '未提交 · 波形区已锁定';
    else text = dirty ? '有修改' : '已保存';
    if (dirty) cls = 'warn';
    title = text === '有修改'
      ? '有未保存的修改（Ctrl+S 保存）'
      : (text === '已保存' ? '内容与上次保存一致'
        : (issues.length ? '切行预检发现问题；保存时以提交那一刻的检测为准' : '文本有未提交修改：波形区只读，Ctrl+S 提交后解锁'));
  }
  if (el.editorState.textContent !== text) el.editorState.textContent = text;
  el.editorState.classList.toggle('warn', cls === 'warn');
  el.editorState.classList.toggle('err', cls === 'err');
  el.editorState.title = title;
  syncLintSummary();
  syncAutoFixChip();
}

/* 「已自动校正 N 处」小标签 + 明细浮层（DESIGN D19）：只报上次保存时被 repair.js 改过的地方，
 * 下一次编辑就清掉（editor.js 的 input 处理）。点开逐条看「改前 → 改后」，数字可对账。 */
var autoFixSig = null;

export function syncAutoFixChip() {
  var chip = el.autoFixChip;
  if (!chip) return;
  var fixes = S.autoFixes || [];
  var sig = fixes.map(function (f) { return f.text; }).join('\n');
  if (sig === autoFixSig) return;
  autoFixSig = sig;
  var pop = el.autoFixPop;
  var list = el.autoFixList;
  if (!fixes.length) {
    chip.hidden = true;
    if (pop) pop.hidden = true;
    if (list) list.replaceChildren();
    return;
  }
  chip.textContent = '已自动校正 ' + fixes.length + ' 处';
  chip.title = fixes.map(function (f) { return f.text; }).join('\n');
  chip.hidden = false;
  if (!list) return;
  var frag = document.createDocumentFragment();
  for (var i = 0; i < fixes.length; i++) {
    var item = document.createElement('div');
    item.className = 'lint-item';
    item.textContent = fixes[i].text;
    frag.appendChild(item);
  }
  list.replaceChildren(frag);
}
