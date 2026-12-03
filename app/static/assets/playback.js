/* playback.js — 职责：播放控制、音轨切换、波形数据、歌词加载与保存。
 * 依赖：state.js（S/el/rt）、api.js（Api）、util.js、model.js、status.js、editor.js、
 *       lines.js、editing.js。 */
'use strict';

import { S, el, rt } from './state.js';
import { Api } from './api.js';
import { clamp, fmtTime } from './util.js';
import { normLine, curLine, curWord, buildDoc } from './model.js';
import { toast, setStatus, clearStatus, updateDirtyUI, preTextDirty } from './status.js';
import { renderPreText, applyPreText, applyEditorUI, editorValue } from './editor.js';
import { refresh, followPlayhead } from './lines.js';
import { closeWordEditor } from './editing.js';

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

/* 逐行规范化为新数组（不改入参）。 */
function normalizeLines(list) {
  var out = [];
  for (var i = 0; i < list.length; i++) out.push(normLine(list[i]));
  return out;
}

function applyLyrics(res) {
  res = res || {};
  closeWordEditor();
  S.meta = Object.assign({ title: '', artist: '', offset_ms: 0 }, res.meta || {});
  S.offsetApplied = Number(S.meta.offset_ms) || 0;
  S.lines = normalizeLines(res.lines || []);
  S.curLine = S.lines.length ? 0 : -1;
  S.curWord = -1; /* 打开项目默认不选中字：点击波形只移播放轴 */
  S.selection = null;
  S.playRange = null;
  S.undo = [];
  S.redo = [];
  S.dirty = false;
  applyEditorUI(); /* 模型就绪后再生成 textarea，建立本次加载的基线 */
  clearStatus();
  setLoopChip();
  refresh(true);
  if (rt.view) rt.view.fit();
  /* 歌词到位后对齐音频：元数据未就绪时由 pendingAudioSeekMs 兜底 */
  seekTo(S.lines.length ? S.lines[0].start_ms : 0, true);
}

export function loadLyrics() {
  if (!S.project) return Promise.resolve();
  var id = S.project.id;
  return Api.lyrics(id).then(function (res) {
    if (!S.project || S.project.id !== id) return null; /* 切工程丢旧响应 */
    applyLyrics(res);
    clearStatus();
    return null;
  }).catch(function (e) {
    if (!S.project || S.project.id !== id) return;
    setStatus('歌词加载失败：' + e.message, true);
  });
}

/* ------------------------------- 保存（方案 §5.5） ------------------------------- */

/* 保存响应回灌：doc = v2 文档（normalize 后的权威版本）。 */
function applySavedDoc(doc) {
  if (!doc) { S.dirty = false; updateDirtyUI(); return; }
  S.meta = Object.assign({ title: '', artist: '', offset_ms: 0 }, doc.meta || {});
  S.offsetApplied = Number(S.meta.offset_ms) || 0;
  var list = doc.lines || [];
  S.lines = normalizeLines(list);
  S.dirty = false;
  if (!S.lines.length) {
    S.curLine = -1;
    S.curWord = -1;
  } else {
    S.curLine = clamp(S.curLine, 0, S.lines.length - 1);
    var l = S.lines[S.curLine];
    var maxW = l.words && l.words.length ? l.words.length - 1 : 0;
    S.curWord = S.curWord < 0 ? -1 : clamp(S.curWord, 0, maxW);
  }
  renderPreText(true); /* 基线随响应 doc 重置 */
  refresh(true);
  followPlayhead(S.playhead); /* 时间行变了也要让当前行跟播放头一致 */
  updateDirtyUI();
}

/* 新工程唯一保存入口：#btnSync / #btnEditorSync / Ctrl+S / 导出前都走这里。
 * 1) textarea 脏就先解析并更新模型（解析失败直接中止，不改模型）；
 * 2) 记下修订号（S.rev）后 POST /lyrics/save；
 * 3) 响应回来时若期间模型或文本又变了，不回灌、不清脏。 */
export function saveAll() {
  if (!S.project) return Promise.resolve(false);
  if (S.savingAll) return S.savingAll;
  if (preTextDirty()) {
    try {
      applyPreText(editorValue());
    } catch (e) {
      setStatus('保存失败：' + e.message, true);
      toast('保存失败，内容未保存：' + e.message);
      return Promise.resolve(false);
    }
  }
  var id = S.project.id;
  var rev = S.rev;               /* 本次请求对应的模型版本 */
  var submitted = editorValue(); /* 本次请求对应的文本框内容（防在途输入被覆盖） */
  setStatus('保存中…');
  S.savingAll = Api.savePreprocessed(id, buildDoc()).then(function (res) {
    if (!S.project || S.project.id !== id) return false;
    if (S.rev !== rev || editorValue() !== submitted) {
      /* 保存在途期间又有新修改：磁盘是旧版本，内存更新。
       * 不能整体回灌（会丢新编辑），保持脏状态让用户再保存一次。 */
      setStatus('已保存，但保存期间有新修改，请再保存一次', true);
      toast('保存成功，但保存期间有新修改，请再保存一次');
      return false;
    }
    var doc = (res && res.doc) ? res.doc : res;
    applySavedDoc(doc);
    clearStatus(); /* 成功：角标回到持久状态（已保存），旧错误不再残留 */
    toast(res && res.qrc_name ? ('已保存 · QRC：' + res.qrc_name) : '已保存');
    return true;
  }).catch(function (e) {
    setStatus('保存失败：' + e.message, true);
    toast('保存失败：' + e.message);
    return false;
  }).finally(function () {
    S.savingAll = null;
  });
  return S.savingAll;
}

/* 切工程前把脏区落盘（文本区优先：先合并文本再整模型写盘，避免互相覆盖） */
export function flushZones() {
  return (S.dirty || preTextDirty()) ? saveAll() : Promise.resolve(true);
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
