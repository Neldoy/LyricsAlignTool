/* project.js — 职责：工程切换、启动页列表、URL 路由（#/p/）、导入与导出。
 * 依赖：state.js（S/el/rt）、api.js（Api）、util.js、status.js、editor.js、lines.js、
 *       playback.js、editing.js、viewport.js、checks.js（导出体检）、draft.js（删工程清草稿）。 */
'use strict';

import { S, el, rt } from './state.js';
import { Api } from './api.js';
import { fmtTime, fmtDur, pausePlayback } from './util.js';
import { toast, setStatus, clearStatus, updateDirtyUI, preTextDirty, showLint } from './status.js';
import { resetEditor } from './editor.js';
import { refresh } from './lines.js';
import { cancelPendingTrackSeek, setLoopChip, buildTracks, pickDefaultTrack, loadPeaks, loadLyrics, saveAll, flushZones } from './playback.js';
import { closeWordEditor } from './editing.js';
import { updateScroll } from './viewport.js';
import { checkModel } from './checks.js';
import { repairLines } from './repair.js';
import { clearDraft } from './draft.js';

function selectProject(id) {
  var p = null;
  for (var i = 0; i < S.projects.length; i++) {
    if (S.projects[i].id === id) p = S.projects[i];
  }
  if (!p) return Promise.resolve();
  if (S.project && (S.dirty || preTextDirty())) {
    /* 切换工程前先自动同步；失败则中止切换并报错（§4.2） */
    return flushZones().then(function (ok) {
      if (!ok) {
        setStatus('同步失败，已取消切换工程', true);
        toast('同步失败，已取消切换工程');
        return;
      }
      return doSelectProject(p);
    });
  }
  return doSelectProject(p);
}

function doSelectProject(p) {
  closeWordEditor();
  /* 上一工程还在等 metadata 的 seek 必须先作废：<audio> 是同一个元素，
   * 否则 A 的 resumeAt 会在 B 的 metadata 上执行，甚至自动 play() 起来 */
  cancelPendingTrackSeek();
  S.project = p;
  S.durationMs = p.duration_ms || 0;
  S.peaks = null;
  S.selection = null;
  S.playRange = null;
  S.lines = [];
  S.curLine = -1;
  S.curWord = -1;
  S.playhead = 0;
  S.undo = [];
  S.redo = [];
  S.dirty = false;
  el.topTitle.textContent = p.name || p.id;
  el.topTitle.title = '当前项目：' + (p.name || p.id);
  S.track = pickDefaultTrack(buildTracks(p.tracks));
  el.trackSel.value = String(S.track);
  el.timeTotal.textContent = fmtTime(S.durationMs);
  el.timeCur.textContent = fmtTime(0);
  el.video.src = Api.videoUrl(p.id);
  el.player.src = Api.audioUrl(p.id, S.track);
  el.player.load();
  S.activeZone = 'wave'; /* 新工程默认在波形区 */
  S.rev = 0;
  S.navGuard = 0;
  /* 只锁编辑器，等 loadLyrics 的 applyLyrics 再 unlock：
   * 旧实现在歌词回来前就 applyEditorUI，用户可在空模型上输入，随后被载入结果覆盖。 */
  resetEditor();
  clearStatus();
  updateDirtyUI();
  setLoopChip();
  setStatus('载入…');
  refresh(true);
  updateScroll();
  return Promise.all([loadPeaks(S.track), loadLyrics()]).then(function () {
    if (rt.view) rt.view.fit();
  });
}

/* ---------------------------- 启动输入页 ---------------------------- */

function renderStartList() {
  el.startList.replaceChildren();
  if (!S.projects.length) {
    var ph = document.createElement('span');
    ph.className = 'muted';
    ph.textContent = '暂无项目，先导入素材。';
    el.startList.appendChild(ph);
    return;
  }
  for (var i = 0; i < S.projects.length; i++) {
    (function (p) {
      var row = document.createElement('div');
      row.className = 'start-item-row';

      var b = document.createElement('button');
      b.className = 'start-item';
      b.textContent = (p.name || p.id) + (p.duration_ms ? '  ·  ' + fmtDur(p.duration_ms) : '');
      b.addEventListener('click', function () { enterProject(p.id); });

      var del = document.createElement('button');
      del.className = 'start-item-del';
      del.textContent = '删除';
      del.title = '删除该项目';
      del.addEventListener('click', function (ev) {
        ev.stopPropagation();
        deleteProject(p);
      });

      row.appendChild(b);
      row.appendChild(del);
      el.startList.appendChild(row);
    })(S.projects[i]);
  }
}

/* 删除历史项目：确认后连同目录里的视频/歌词一起删掉，不转移到回收站。 */
function deleteProject(p) {
  var name = p.name || p.id;
  if (!window.confirm('删除项目「' + name + '」？\n该项目的视频和歌词文件会一起删掉，不能恢复。')) return;
  Api.deleteProject(p.id).then(function () {
    clearDraft(p.id); /* 草稿暂存跟着工程一起走 */
    toast('已删除项目 ' + name);
    if (S.project && S.project.id === p.id) {
      /* 当前工程被删：先清 hash 再刷新，否则刷新后又会尝试恢复这个已不存在的工程 */
      setHashProject('', true);
      location.reload();
      return;
    }
    return Api.projects().then(function (list) { fillProjects(list); });
  }).catch(function (e) {
    toast('删除失败：' + e.message);
  });
}

/* ---------------------------- URL 路由（#/p/<id>） ----------------------------
 * 进入工程时把 id 写进 hash，刷新 / 前进后退 / 直接粘贴链接都能回到同一工程。
 * 不写 hash 时（启动页）保持当前地址不变。
 */

var HASH_PREFIX = '#/p/';

function projectHash(id) {
  return HASH_PREFIX + encodeURIComponent(String(id == null ? '' : id));
}

/* 当前地址里的工程 id；不是 #/p/ 形式时返回空串（视为启动页）。 */
function hashProjectId() {
  var h = String(location.hash || '');
  if (h.indexOf(HASH_PREFIX) !== 0) return '';
  try {
    return decodeURIComponent(h.slice(HASH_PREFIX.length));
  } catch (e) {
    return '';
  }
}

/* 用 pushState 改地址，避免 hashchange 再触发一次选工程；
 * replace=true 走 replaceState（刷新恢复 / 失败回滚都不新增历史记录）。 */
function setHashProject(id, replace) {
  var next = id ? projectHash(id) : '';
  if (String(location.hash || '') === next) return;
  var url = location.pathname + location.search + next;
  if (history.pushState) {
    if (replace) history.replaceState(null, '', url);
    else history.pushState(null, '', url);
  } else {
    location.hash = next;
  }
}

/* 按地址栏恢复：无 hash 显示启动页；hash 指向的工程不存在则清 hash 回启动页。 */
export function applyRoute() {
  var id = hashProjectId();
  if (id && S.project && String(S.project.id) === id) {
    /* 已经在这个工程上（例如后退到首页后再前进）：只需把启动遮罩收起来 */
    el.startMask.classList.add('hidden');
    return;
  }
  if (!id) {
    el.startMask.classList.remove('hidden');
    return;
  }
  var exists = false;
  for (var i = 0; i < S.projects.length; i++) {
    if (S.projects[i].id === id) exists = true;
  }
  if (!exists) {
    setHashProject('', true);
    el.startMask.classList.remove('hidden');
    toast('项目不存在或已删除');
    return;
  }
  /* 工程在地址栏里出现（刷新 / 前进后退 / 粘贴链接）：选中成功后不再 push 历史 */
  enterProject(id, true);
}

/* fromRoute=true 表示地址已经是目标工程（刷新恢复 / popstate），不再 push。 */
function enterProject(id, fromRoute) {
  el.startMask.classList.add('hidden');
  var want = String(id == null ? '' : id);
  return selectProject(want).then(function () {
    var ok = !!(S.project && String(S.project.id) === want);
    if (ok) {
      setHashProject(want, !!fromRoute);
      return true;
    }
    /* 没选上（工程不存在 / 切换前同步失败）：地址栏回到当前工程或首页 */
    setHashProject(S.project ? S.project.id : '', true);
    if (!S.project) el.startMask.classList.remove('hidden');
    return false;
  });
}

/* 顶栏“返回”：回启动页（导入 / 项目列表）。按切工程同口径先自动保存；
 * 保存失败就留在当前工程（角标显示具体错误）——带着坏文本回首页会导致
 * 既不能改也不能切工程。 */
export function goHome() {
  var go = function () {
    pausePlayback();
    closeWordEditor();
    setHashProject('', true);
    clearStatus();
    el.topTitle.textContent = '—';
    el.topTitle.title = '当前项目';
    el.startMask.classList.remove('hidden');
  };
  if (S.project && (S.dirty || preTextDirty())) {
    flushZones().then(function (ok) {
      if (!ok) { toast('保存失败，已取消返回首页'); return; }
      go();
    });
    return;
  }
  go();
}

/* Windows「复制文件地址」会带包裹引号，去掉首尾引号和空白（后端也会再清一次）。 */
export function cleanLocalPath(raw) {
  return String(raw == null ? '' : raw).trim().replace(/^["']+|["']+$/g, '').trim();
}

/* 视频路径 → 同名歌词：去掉最后一个后缀，拼 _ocr.txt。
 * ep01.mp4 / ep01.ts / ep01_v2.mkv → ep01_ocr.txt / ep01_ocr.txt / ep01_v2_ocr.txt */
function deriveOcrPath(raw) {
  var p = cleanLocalPath(raw);
  if (!p) return '';
  var sep = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  var dir = p.slice(0, sep + 1);
  var name = p.slice(sep + 1);
  var dot = name.lastIndexOf('.');
  if (dot > 0) name = name.slice(0, dot);
  return dir + name + '_ocr.txt';
}

/* 输入视频路径时自动带出歌词路径；用户手动改过歌词框后不再覆盖
 * （只有当前歌词为空、或仍等于上次自动值时才跟随）。 */
export function onStartVideoInput() {
  var derived = deriveOcrPath(el.startVideo.value);
  var cur = el.startLyric.value.trim();
  if (derived && (!cur || cur === S.startAutoLyric)) {
    el.startLyric.value = derived;
    S.startAutoLyric = derived;
  }
}

export function startImport() {
  var vpath = cleanLocalPath(el.startVideo.value);
  var lpath = cleanLocalPath(el.startLyric.value);
  if (!vpath) { el.startStatus.textContent = '先填写视频文件路径'; return; }
  if (!lpath) { el.startStatus.textContent = '先填写歌词文件路径'; return; }
  el.startVideo.value = vpath;
  el.startLyric.value = lpath;
  el.btnStartUpload.disabled = true;
  el.startStatus.textContent = '导入中…';
  Api.importProject(vpath, lpath, el.startName.value).then(function (res) {
    return Api.projects().then(function (list) {
      fillProjects(list);
      var pp = res && res.preprocess;
      var qq = res && res.qrc;
      toast(pp ? ('预处理完成：' + pp.ocr_lines + ' 条字幕 / ' + pp.asr_tokens + ' 个语音 token / ' +
        pp.replaced + ' 处替换') :
        qq ? ('已导入 QRC：' + qq.lines + ' 行 / ' + qq.words + ' 字 / 首字 ' +
          (res.first_ms || 0) + ' ms（未做预处理）') : '素材已导入');
      return enterProject(res.id);
    });
  }).catch(function (e) {
    el.startStatus.textContent = '导入失败：' + e.message;
  }).then(function () {
    el.btnStartUpload.disabled = false;
  });
}

function fillProjects(list) {
  S.projects = Array.isArray(list) ? list : [];
  if (!S.projects.length) {
    setStatus('还没有项目，先在启动页导入素材', true);
    renderStartList();
    return;
  }
  renderStartList();
}

export function loadProjects() {
  /* 启动不自动进项目：先停在启动输入页，由用户传素材或点已有项目 */
  return Api.projects().then(function (list) {
    fillProjects(list);
  }).catch(function (e) {
    setStatus('项目列表加载失败：' + e.message, true);
    refresh(true);
  });
}

/* ---------------------------- 保存 / 导出 ---------------------------- */

/* 保存统一走 saveAll（POST /lyrics/save，写 lyrics.json + 交付 QRC）。 */

function triggerExport() {
  var a = document.createElement('a');
  a.href = Api.exportUrl(S.project.id);
  a.download = '';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  toast('已请求导出 QRC');
}

export function exportQrc() {
  if (!S.project) return;
  if (!S.lines.length && !preTextDirty()) { toast('没有歌词可导出'); return; }
  /* /lyrics/export 读磁盘 _qrc.txt。有未保存修改时先保存，保存成功（且期间没有新修改）才下载；
   * 然后无条件跑一次只读体检（含干净工程，防磁盘历史脏数据 / 残留「※」占位），有问题阻止下载。
   * 下载名仍由 Content-Disposition 决定（方案 §3.3）。 */
  var health = function () {
    var issues = checkModel(S.lines);
    if (issues.length) {
      S.commitIssues = issues;
      showLint(issues, issues.length);
      toast('已阻止导出：' + issues[0].message + (issues.length > 1 ? '（还有 ' + (issues.length - 1) + ' 条）' : ''));
      return;
    }
    triggerExport();
  };
  /* 干净工程里也可能有能被自动校正的历史脏值：先走一次保存把它修正落盘，再体检导出 */
  var repairable = repairLines(S.lines, S.lines, null).fixes.length > 0;
  if (!S.dirty && !preTextDirty() && !repairable) { health(); return; }
  saveAll().then(function (ok) {
    if (ok) health();
    else toast('保存未完成，已取消导出');
  });
}
