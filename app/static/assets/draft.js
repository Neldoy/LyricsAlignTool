/* draft.js — 职责：编辑器草稿暂存（localStorage，按工程 id），方案 §6.4。
 * 依赖：无（叶子模块）。锁定期间文本只能靠提交解锁，误关页面会全丢——输入防抖 1s 写一份。 */
'use strict';

var PREFIX = 'lyricsDraft:';

function key(id) { return PREFIX + String(id == null ? '' : id); }

export function loadDraft(id) {
  try {
    var raw = window.localStorage.getItem(key(id));
    if (!raw) return null;
    var d = JSON.parse(raw);
    if (!d || typeof d.text !== 'string') return null;
    return { text: d.text, savedAt: typeof d.savedAt === 'string' ? d.savedAt : '' };
  } catch (e) {
    return null;
  }
}

export function saveDraft(id, text) {
  try {
    window.localStorage.setItem(key(id), JSON.stringify({ text: String(text == null ? '' : text), savedAt: new Date().toISOString() }));
  } catch (e) { /* 配额满 / 隐私模式：暂存失败不阻断编辑 */ }
}

export function clearDraft(id) {
  try { window.localStorage.removeItem(key(id)); } catch (e) { /* ignore */ }
}
