/* playback.js — 职责：播放控制、音轨切换、波形数据、歌词加载与保存。
 * 依赖：state.js（S/el/rt）、api.js（Api）、util.js、model.js、status.js、editor.js、
 *       lines.js、editing.js、checks.js（导出体检）、text_sync.js（mapCurrent）、draft.js。 */
'use strict';

import { S, el, rt } from './state.js';
import { Api } from './api.js';
import { clamp, fmtTime } from './util.js';
import { normLine, curLine, curWord, buildDoc } from './model.js';
import { toast, setStatus, clearStatus, updateDirtyUI, preTextDirty, showLint, hideLint, resetBlockHint, markDirty } from './status.js';
import { renderPreText, applyEditorUI, editorValue, commitText, cancelStash, maybeRestoreDraft, invalidateGutter, locateBlock } from './editor.js';
import { refresh, followPlayhead, syncLineCount } from './lines.js';
import { closeWordEditor } from './editing.js';
import { checkModel } from './checks.js';
import { repairLines } from './repair.js';
import { mapCurrent } from './text_sync.js';
import { clearDraft } from './draft.js';

/* 已触发“首帧解码 seek”的视频 src：同一 src 只做一次，避免每次播放都 seek 干扰同步 */
var videoPrimedSrc = '';

/* 等音频元数据到位再执行的 seek { ms, src }：工程首次载入时歌词可能先到、音频后到，
 * 直接写 currentTime 会被忽略，音频停在 0，首帧 timeupdate 又把播放头拉回去。
 * 记下目标位置与当时的 src，loadedmetadata 到达后只对同一 src 生效（换工程/换轨即作废）。 */
var pendingAudioSeekMs = null;

/* ---------------------------- 播放控制 ---------------------------- */

/* 音频 seek 的唯一入口：元数据未就绪就排队，就绪则立即执行。 */
function seekAudioTo(ms) {
  var a = el.player;
  var src = a.getAttribute('src');
  if (!src) { pendingAudioSeekMs = null; return; }
  var target = { ms: Math.round(ms), src: src };
  pendingAudioSeekMs = target;
  if (a.readyState < 1) return; /* 等 loadedmetadata */
  try {
    a.currentTime = target.ms / 1000;
    if (pendingAudioSeekMs === target) pendingAudioSeekMs = null;
  } catch (e) { /* seek 失败：保留 pending，等下一次元数据事件 */ }
}

export function seekTo(ms, seekAudio, opts) {
  var v = Math.round(ms);
  if (S.durationMs) v = clamp(v, 0, S.durationMs);
  else if (v < 0) v = 0;
  S.playhead = v;
  if (seekAudio) seekAudioTo(v);
  el.timeCur.textContent = fmtTime(v);
  if (rt.view) rt.view.setPlayhead(v);
  if (rt.bar) rt.bar.draw();
  if (!opts || opts.follow !== false) followPlayhead(v); /* 当前行 = 播放头所在行 */
  syncVideo(true);
}

function syncVideo(force) {
  var a = el.player;
  var v = el.video;
  var src = v.getAttribute('src');
  if (!src) return;
  if (v.readyState < 1) return; /* 元数据未就绪时 seek 无效，交给 loadedmetadata 里的首帧 seek */
  var t = a.currentTime || 0;
  /* 首帧已 seek 到 0.05s（0s 处常是黑帧），这一刻别同步回 0 把画面打黑 */
  if (t < 0.06 && videoPrimedSrc === src && v.currentTime > 0) return;
  if (force || Math.abs(v.currentTime - t) > 0.35) {
    try { v.currentTime = t; } catch (e) { /* ignore */ }
  }
}

function onTick(ms) {
  S.playhead = Math.max(0, Math.round(ms));
  el.timeCur.textContent = fmtTime(S.playhead);
  if (rt.view) rt.view.setPlayhead(S.playhead);
  if (rt.bar) rt.bar.draw();
  followPlayhead(S.playhead); /* 播放推进跨行时当前行跟着走 */
  syncVideo(false);
}

export function togglePlay() {
  var p = el.player;
  if (!p.getAttribute('src')) return;
  if (p.paused) {
    S.playRange = null;
    var pr = p.play();
    if (pr && pr.catch) pr.catch(function (e) { toast('播放失败：' + e.message); });
  } else {
    p.pause();
  }
}

function playRange(a, b) {
  var a0 = Math.round(a);
  var b0 = Math.round(b);
  if (S.durationMs) {
    a0 = clamp(a0, 0, S.durationMs);
    b0 = clamp(b0, 0, S.durationMs);
  }
  if (b0 <= a0) b0 = a0 + 30;
  S.playRange = { a: a0, b: b0 };
  var p = el.player;
  if (!p.getAttribute('src')) return;
  try { p.currentTime = a0 / 1000; } catch (e) { /* ignore */ }
  var pr = p.play();
  if (pr && pr.catch) pr.catch(function (e) { toast('播放失败：' + e.message); });
  seekTo(a0, false);
}

export function playLine() {
  var l = curLine();
  if (!l) return;
  playRange(l.start_ms, l.end_ms);
}

export function preview(q) {
  var l = curLine();
  var w = curWord();
  if (!l || !w) return;
  if (q === 'Q') playRange(w.start_ms - 500, w.start_ms);
  else if (q === 'W') playRange(w.end_ms, w.end_ms + 500);
  else if (q === 'E') playRange(l.start_ms, l.start_ms + 500);
  else if (q === 'D') playRange(l.end_ms - 500, l.end_ms);
}

export function setLoopChip() {
  if (S.selection) {
    el.loopChip.textContent = '循环 ' + fmtTime(S.selection.a) + ' – ' + fmtTime(S.selection.b);
    el.loopChip.classList.add('on');
  } else {
    el.loopChip.textContent = '';
    el.loopChip.classList.remove('on');
  }
}

export function setSelection(a, b) {
  var lo = Math.round(Math.min(a, b));
  var hi = Math.round(Math.max(a, b));
  if (S.durationMs) {
    lo = clamp(lo, 0, S.durationMs);
    hi = clamp(hi, 0, S.durationMs);
  }
  if (hi - lo < 20) return;
  S.selection = { a: lo, b: hi };
  S.playRange = null;
  setLoopChip();
  if (rt.view) rt.view.draw();
  /* 选区循环：从选区起点开播，到 b 后由 loop() 回绕到 a，不暂停 */
  var p = el.player;
  if (p.getAttribute('src')) {
    try { p.currentTime = lo / 1000; } catch (e) { /* ignore */ }
    var pr = p.play();
    if (pr && pr.catch) pr.catch(function (e) { toast('播放失败：' + e.message); });
    seekTo(lo, false);
  }
}

export function loop() {
  var a = el.player;
  if (!a.paused) {
    var ms = a.currentTime * 1000;
    if (S.playRange) {
      if (ms >= S.playRange.b - 10) {
        var r = S.playRange;
        S.playRange = null;
        a.pause();
        try { a.currentTime = r.a / 1000; } catch (e) { /* ignore */ }
        seekTo(r.a, false);
        ms = r.a;
      }
    } else if (S.selection && ms >= S.selection.b) {
      try { a.currentTime = S.selection.a / 1000; } catch (e) { /* ignore */ }
      ms = S.selection.a;
    }
    onTick(ms);
  }
  requestAnimationFrame(loop);
}

/* ---------------------------- 数据加载 ---------------------------- */

/* 音轨下拉：只铺选项，选中值由调用方（载入工程 / 用户切换）决定 */
export function buildTracks(tracks) {
  el.trackSel.replaceChildren();
  var list = (Array.isArray(tracks) && tracks.length) ? tracks : [{ index: 0, label: '原音' }];
  for (var i = 0; i < list.length; i++) {
    var t = list[i] || {};
    var o = document.createElement('option');
    o.value = String(t.index != null ? t.index : i);
    o.textContent = t.label || ('音轨 ' + (t.index != null ? t.index : i));
    el.trackSel.appendChild(o);
  }
  el.trackSel.value = String(S.track || 0);
  el.trackSel.title = '音轨';
  return list;
}

/* 默认音轨：人声（打歌词最准，12-02 D13）。没有该轨就退回第 0 轨 */
export function pickDefaultTrack(list) {
  for (var i = 0; i < list.length; i++) {
    var lab = String((list[i] && list[i].label) || '');
    if (lab.indexOf('人声') === 0) return list[i].index != null ? +list[i].index : i;
  }
  return 0;
}

/* 上一个切轨遗留的 loadedmetadata 监听清理器：连切两次时旧监听必须作废，
 * 否则第二次的 seek 会被第一个 once 抢走（播放头跳到上一次的 resumeAt） */
var trackPendingSeek = null;

/* 作废在途的切轨 seek（切工程 / 换轨前调用）。 */
export function cancelPendingTrackSeek() {
  if (trackPendingSeek) { trackPendingSeek(); trackPendingSeek = null; }
  pendingAudioSeekMs = null;
}

/* 切轨（12-02 D14）：只换音频与波形数据，保留 pxPerMs/viewStart/选区/循环/播放头/播放状态。
 * #trackSel change 与"默认轨加载失败回退"共用此入口。 */
export function switchTrack(t, onOk) {
  t = parseInt(t, 10);
  if (!isFinite(t)) t = 0;
  if (t === S.track) return;
  cancelPendingTrackSeek();
  var resumeAt = S.playhead;
  var wasPlaying = !el.player.paused && !el.player.ended;
  S.track = t;
  el.trackSel.value = String(t);
  S.peaks = null; /* 新波形到位前按空态画，免得旧轨波形配新轨声音 */
  if (rt.view) rt.view.draw();
  if (!S.project) return;
  var onMeta = function () {
    var voice = el.player;
    voice.removeEventListener('loadedmetadata', onMeta);
    if (trackPendingSeek === cleanup) trackPendingSeek = null;
    try { voice.currentTime = Math.max(0, resumeAt) / 1000; } catch (e) { /* ignore */ }
    if (wasPlaying) {
      var pr = voice.play();
      if (pr && pr.catch) pr.catch(function () { /* 自动播放被拒就静默 */ });
    }
  };
  var cleanup = function () { el.player.removeEventListener('loadedmetadata', onMeta); };
  trackPendingSeek = cleanup;
  el.player.addEventListener('loadedmetadata', onMeta);
  el.player.src = Api.audioUrl(S.project.id, t);
  el.player.load();
  loadPeaks(t, true, onOk);
}

export function loadPeaks(track, keepView, onOk) {
  if (!S.project) return Promise.resolve();
  var id = S.project.id;
  /* 护栏：切工程后旧工程的在途响应必须丢掉，否则 A 轨的波形会画到 B 工程上 */
  var stale = function () { return !S.project || S.project.id !== id || S.track !== track; };
  return Api.peaks(id, track).then(function (pk) {
    if (!pk || stale()) return;
    S.peaks = { points: pk.points || [], duration_ms: pk.duration_ms || 0 };
    if (!S.durationMs && pk.duration_ms) {
      S.durationMs = pk.duration_ms;
      el.timeTotal.textContent = fmtTime(S.durationMs);
    }
    if (!rt.view) return;
    /* 切轨走 keepView：保住当前缩放和视口，别把人弹回全曲（12-02 D14） */
    if (keepView) rt.view.draw(); else rt.view.fit();
    if (typeof onOk === 'function') onOk();
  }).catch(function (e) {
    if (stale()) return;
    /* 默认轨（人声）抽不出来时退回原音，别让人开工程就空着无波形。
     * 回退是"已自救"而不是"失败"，状态别留成红字（回退那条若也失败会走到下面报错）。 */
    if (!keepView && track !== 0) {
      el.trackSel.value = '0';
      /* 提示必须等原音轨真的加载成功再发，否则"已切到原音"后面紧跟一条红字错误会自相矛盾 */
      switchTrack(0, function () {
        /* 只留"为什么换轨"的说明，不去动状态条：这期间音频/歌词可能已经报错，
         * 无条件写"就绪"会把真错误盖掉 */
        el.trackSel.title = '音轨（人声轨不可用，已自动切到原音）';
        toast('人声轨不可用，已切到原音');
      });
      return;
    }
    setStatus('波形加载失败：' + e.message, true);
  });
}

/* 逐行规范化为新数组（不改入参）。D17 加载迁移：跑完 normLine 后 words 仍为空的行直接丢弃
 * （"有文本、无字"的待对齐行在 UI 上没法编辑，也不给 L0/L1/L2 开例外）。
 * 返回 { lines, dropped }。 */
function normalizeLines(list) {
  var out = [];
  var dropped = 0;
  for (var i = 0; i < list.length; i++) {
    var l = normLine(list[i]);
    if (!l.words.length) { dropped++; continue; }
    out.push(l);
  }
  return { lines: out, dropped: dropped };
}

/* 导入 / 载入后的只读体检（§8.4）：不阻断，但让人知道"这份数据一保存就会被拦" */
function reportHealth(lines) {
  /* 自动校正能吸收的问题不算「一保存就会被拦」（map=null：既有接缝，不会改任何既有缝隙） */
  var issues = checkModel(repairLines(lines, lines, null).lines);
  if (!issues.length) return;
  setStatus('数据体检：' + issues[0].message + (issues.length > 1 ? '（还有 ' + (issues.length - 1) + ' 条）' : ''), true,
    issues.map(function (i) { return i.message; }).join('\n'));
}

function applyLyrics(res) {
  res = res || {};
  closeWordEditor();
  S.meta = Object.assign({ title: '', artist: '', offset_ms: 0 }, res.meta || {});
  S.offsetApplied = Number(S.meta.offset_ms) || 0;
  var norm = normalizeLines(res.lines || []);
  S.lines = norm.lines;
  S.curLine = S.lines.length ? 0 : -1;
  S.curWord = -1; /* 打开项目默认不选中字：点击波形只移播放轴 */
  S.selection = null;
  S.playRange = null;
  S.undo = [];
  S.redo = [];
  S.dirty = false;
  applyEditorUI(); /* 模型就绪后再生成 textarea，建立本次加载的基线 */
  clearStatus();
  if (norm.dropped) toast('已丢弃 ' + norm.dropped + ' 行无字行');
  reportHealth(S.lines);
  setLoopChip();
  refresh(true);
  if (rt.view) rt.view.fit();
  /* 歌词到位后对齐音频：元数据未就绪时由 pendingAudioSeekMs 兜底 */
  seekTo(S.lines.length ? S.lines[0].start_ms : 0, true);
  maybeRestoreDraft(); /* 有未提交草稿且与已保存内容不同 → 问是否恢复（§6.4） */
}

export function loadLyrics() {
  if (!S.project) return Promise.resolve();
  var id = S.project.id;
  return Api.lyrics(id).then(function (res) {
    if (!S.project || S.project.id !== id) return null; /* 切工程丢旧响应 */
    applyLyrics(res);
    /* 不要再 clearStatus：applyLyrics 里的 reportHealth 刚把“数据体检”错误写进状态 */
    return null;
  }).catch(function (e) {
    if (!S.project || S.project.id !== id) return;
    /* 歌词请求失败时 resetEditor 已把编辑器锁成“载入中…”；这里必须解锁，
     * 否则用户只能刷新页面。空模型下保存仍会被 L0 拦住，不会写坏数据。 */
    applyEditorUI();
    setStatus('歌词加载失败：' + e.message + '（可切到其它工程再回来重试）', true);
  });
}

/* ------------------------------- 保存（方案 §5.5） ------------------------------- */

/* 保存响应回灌：doc = v2 文档（normalize 后的权威版本）。 */
function applySavedDoc(doc, hadWin) {
  if (!doc) { S.dirty = false; updateDirtyUI(); return; }
  S.meta = Object.assign({ title: '', artist: '', offset_ms: 0 }, doc.meta || {});
  S.offsetApplied = Number(S.meta.offset_ms) || 0;
  var list = doc.lines || [];
  var norm = normalizeLines(list);
  S.lines = norm.lines;
  S.dirty = false;
  /* 后端白名单没带 win_*（旧进程没重启）：响应会缺字段，前端回灌时就把窗口丢掉、
   * 静默退回首末字。报一次错，别让人以为"改了没生效"。 */
  if (hadWin && norm.lines.length && list.length && !('win_start_ms' in (list[0] || {}))) {
    setStatus('后端未重启：响应缺少 win_* 字段，行窗口按首末字兜底。请重启后端再保存一次', true);
  }
  if (!S.lines.length) {
    S.curLine = -1;
    S.curWord = -1;
  } else {
    S.curLine = clamp(S.curLine, 0, S.lines.length - 1);
    var l = S.lines[S.curLine];
    var maxW = l.words && l.words.length ? l.words.length - 1 : 0;
    S.curWord = S.curWord < 0 ? -1 : clamp(S.curWord, 0, maxW);
  }
  S.commitIssues = null;
  S.lastBlockSig = undefined;
  cancelStash();
  if (S.project) clearDraft(S.project.id);
  hideLint();
  renderPreText(true); /* 基线随响应 doc 重置；文本规范化重排 + 解锁 */
  refresh(true);
  syncLineCount();
  followPlayhead(S.playhead); /* 时间行变了也要让当前行跟播放头一致 */
  updateDirtyUI();
}

/* 提交被拦：#draftLint 常驻第一条（+ 还有 N 条）、角标、红点、光标定位；toast 只在问题集合变化时弹。
 * 内存模型与文本框都保持原样。 */
function reportCommitFailure(r) {
  S.commitIssues = r.issues;
  S.precheck = r.issues.length ? r.issues : null;
  S.autoFixes = [];
  showLint(r.issues, r.total || r.issues.length);
  invalidateGutter();
  updateDirtyUI();
  var sig = JSON.stringify(r.issues.map(function (i) { return i.message; }));
  if (S.lastBlockSig !== sig) {
    S.lastBlockSig = sig;
    toast('保存被拦：' + (r.issues.length ? r.issues[0].message : '') + (r.issues.length > 1 ? '（还有 ' + (r.issues.length - 1) + ' 条）' : ''));
  }
  var first = r.issues[0];
  if (first && first.block > 0) locateBlock(first.block);
}

/* 唯一提交入口（DESIGN §5）：#btnSync / #btnEditorSync / Ctrl+S / 切区 / 切工程 / 导出前都走这里。
 *  1. commitText() 在临时数组上完成 L0 → 合并 → L1 → L2，任何一条不过：模型与文本框都不动，只报错；
 *  2. 全过：S.lines = 候选行（文本路径按锚点映射当前行），记下修订号后 POST /lyrics/save；
 *  3. 响应回来时若期间模型或文本又变了，不回灌、不清脏；
 *  4. 网络/后端失败：模型已是合并结果 → 重生成文本并解锁，再按普通"保存失败"提示，重按保存即可。 */
export function saveAll(precommit) {
  if (!S.project) return Promise.resolve(false);
  var id = S.project.id;
  /* 只对同一工程的在途保存去重：切工程后旧 promise 不能挡住新工程的保存 */
  if (S.savingAll && S.savingAll.projectId === id) return S.savingAll;
  /* 切区闸门已经跑过一次 commitText（可能含 O(n×m) 合并和全量校验）；
   * 同一同步点击里直接复用，别在 saveAll 里再算一遍。 */
  var r = precommit || commitText();
  if (!r.ok) {
    reportCommitFailure(r);
    return Promise.resolve(false);
  }
  if (r.textDirty) {
    var oldCur = S.curLine;
    S.lines = r.lines;
    S.lineBin = r.bin || S.lineBin; /* 校验通过后才提交回收站副本（失败不污染会话状态） */
    /* 文本框提交没进模型撤销栈，旧快照一旦撤销就会把刚提交的模型改回去 */
    S.undo = [];
    S.redo = [];
    /* 当前行保持（§5 第 8 条）：用户正在编辑的块优先，其次旧当前行按锚点映射 */
    S.curLine = (S.lastPreBlock > 0 && S.lastPreBlock <= r.lines.length)
      ? S.lastPreBlock - 1
      : mapCurrent(r.map, oldCur);
    if (!(S.curLine >= 0)) S.curLine = r.lines.length ? 0 : -1;
    markDirty({ noPause: true }); /* 模型已变；随后 saveAll 把模型写盘 */
    hideLint();
    refresh(true);
    syncLineCount();
  }
  /* 纯波形路径：文本框是模型的派生视图，可能还没跟上（模型刚改完，rAF 重生成还没跑）。
   * 先同步再记 submitted，否则响应回来时会把这次重生成误判成"保存期间有新修改"、
   * 让已经落盘的保存停在脏状态（切区自动保存紧跟一次波形微调时必现）。 */
  if (!r.textDirty) {
    /* 纯波形路径的自动校正要落进模型：commitText 给的是候选数组，不回写就等于修了又丢，
     * 磁盘上仍是旧值、chip 却报「已自动校正」。 */
    if (r.fixes && r.fixes.length) {
      S.lines = r.lines;
      markDirty({ noPause: true });
      refresh(true);
    }
    renderPreText(false);
  }
  var rev = S.rev;               /* 本次请求对应的模型版本 */
  var submitted = editorValue(); /* 本次请求对应的文本框内容（防在途输入被覆盖） */
  var hadWin = S.lines.some(function (l) { return l.win_start_ms != null; });
  resetBlockHint();
  setStatus('保存中…');
  var p = Api.savePreprocessed(id, buildDoc()).then(function (res) {
    if (!S.project || S.project.id !== id) return false;
    if (S.rev !== rev || editorValue() !== submitted) {
      /* 保存在途期间又有新修改：磁盘是旧版本，内存更新。
       * 不能整体回灌（会丢新编辑），保持脏状态让用户再保存一次。 */
      setStatus('已保存，但保存期间有新修改，请再保存一次', true);
      toast('保存成功，但保存期间有新修改，请再保存一次');
      return false;
    }
    var doc = (res && res.doc) ? res.doc : res;
    clearStatus(); /* 先清掉“保存中…”；applySavedDoc 若发现后端没重启还会再写错误状态 */
    S.autoFixes = (r && r.fixes) || []; /* 本次被自动校正的地方（角标 chip 明细） */
    applySavedDoc(doc, hadWin);
    var warns = (res && Array.isArray(res.warnings)) ? res.warnings : [];
    if (warns.length) {
      /* 后端镜像只报警、不阻断（§3）：防前端 JS bug，不是第二道闸门 */
      showLint(warns.map(function (m) { return { code: 'BE', block: 0, blocks: [], message: '后端体检：' + m }; }), warns.length, { warn: true });
    }
    toast(res && res.qrc_name ? ('已保存 · QRC：' + res.qrc_name) : '已保存');
    return true;
  }).catch(function (e) {
    /* 旧工程的失败请求不得作用到新工程 */
    if (!S.project || S.project.id !== id) return false;
    /* 请求在途期间用户又改了文本：保留用户输入与脏态，不能用合并模型覆盖 */
    if (S.rev !== rev || editorValue() !== submitted) {
      setStatus('保存失败：' + e.message + '（保存期间有新修改，文本已保留）', true);
      toast('保存失败：' + e.message);
      return false;
    }
    /* 模型已是合并结果：先把文本重生成到与模型一致（解锁），再报失败 */
    S.autoFixes = (r && r.fixes) || [];
    renderPreText(true);
    syncLineCount();
    updateDirtyUI();
    setStatus('保存失败：' + e.message, true);
    toast('保存失败：' + e.message);
    return false;
  }).finally(function () {
    if (S.savingAll === p) S.savingAll = null;
  });
  p.projectId = id;
  S.savingAll = p;
  return p;
}

/* 切工程前把脏区落盘（文本区优先：先提交文本再整模型写盘，避免互相覆盖）。
 * precommit 是刚刚跑过的 commitText 结果（切区闸门用），避免重复计算。 */
export function flushZones(precommit) {
  return (S.dirty || preTextDirty()) ? saveAll(precommit) : Promise.resolve(true);
}

/* 切区用（main.js activateZone，D16）：同步跑一次提交检测。
 * 通过返回 commitText 结果（供紧接着的 flushZones 复用），不过则报错并返回 null
 * （这次点击整条作废）。 */
export function tryCommitForZone() {
  var r = commitText();
  if (r.ok) return r;
  reportCommitFailure(r);
  return null;
}

export function applyRate() {
  var r = parseFloat(el.speedSel.value);
  if (!isFinite(r) || r <= 0) return;
  el.player.defaultPlaybackRate = r;
  el.player.playbackRate = r;
  el.video.playbackRate = r;
}

export function bindMedia() {
  var a = el.player;
  var v = el.video;

  a.addEventListener('loadedmetadata', function () {
    var d = a.duration;
    if (isFinite(d) && d > 0 && !S.durationMs) {
      S.durationMs = Math.round(d * 1000);
      el.timeTotal.textContent = fmtTime(S.durationMs);
      if (rt.view) rt.view.fit();
    }
    /* 歌词先到、元数据后到的时序：把排队中的音频 seek 落到底。
     * src 不匹配说明已经换工程/换轨，旧目标直接丢弃。 */
    if (pendingAudioSeekMs) {
      if (pendingAudioSeekMs.src === a.getAttribute('src')) {
        var pend = pendingAudioSeekMs;
        try {
          a.currentTime = pend.ms / 1000;
          if (pendingAudioSeekMs === pend) pendingAudioSeekMs = null;
        } catch (e) { /* 保留 pending，等下一次元数据事件 */ }
      } else {
        pendingAudioSeekMs = null;
      }
    }
  });
  a.addEventListener('timeupdate', function () {
    if (a.paused) return;
    onTick(a.currentTime * 1000);
  });
  a.addEventListener('play', function () {
    el.btnPlay.textContent = '暂停';
    if (v.getAttribute('src')) {
      /* 小窗与音轨同速，否则 0.5 倍时画面会跑在声音前面 */
      v.playbackRate = a.playbackRate;
      var pr = v.play();
      if (pr && pr.catch) pr.catch(function () { /* ignore */ });
    }
  });
  a.addEventListener('pause', function () {
    el.btnPlay.textContent = '播放';
    if (!v.paused) v.pause();
  });
  a.addEventListener('seeked', function () { syncVideo(true); });
  a.addEventListener('ended', function () {
    el.btnPlay.textContent = '播放';
    S.playRange = null;
  });
  /* 首次拿到元数据后 seek 到 0.05s：强制解码出一帧，避免小窗停在黑帧。
   * 按 src 去重，只在换视频时做一次，不参与播放中的音画同步。 */
  v.addEventListener('loadedmetadata', function () {
    var src = v.getAttribute('src');
    if (!src || videoPrimedSrc === src) return;
    videoPrimedSrc = src;
    try { v.currentTime = 0.05; } catch (e) { /* ignore */ }
  });
  v.addEventListener('click', function () { togglePlay(); });
}
