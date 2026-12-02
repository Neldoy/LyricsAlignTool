/* main.js — 薄入口（拆分后的模块地图）：
 *   state.js    全局状态 S / el / view / bar
 *   util.js     $ / clamp / two / 时间格式化
 *   status.js   toast / 状态角标 / 脏位 UI
 *   model.js    歌词模型工具
 *   viewport.js 横向滚动条
 *   editor.js   单文本框编辑器（raw 文本、光标行高亮、行号槽）
 *   lines.js    行列表与当前行 / 三向联动
 *   editing.js  撤销 + 时间/文本编辑 + 就地改字
 *   playback.js 播放 / 音轨 / 波形数据 / 歌词加载与保存
 *   project.js  工程切换 / 启动页 / 路由 / 导入导出
 *   api.js      后端 HTTP 接口封装（Api）
 *   canvas.js   WaveView / WordBar 共用的 canvas 工具与主题色
 *   wave-view.js 波形视图（WaveView）
 *   word-bar.js 字块条视图（WordBar）
 *   hosts.js    WaveView / WordBar host 适配器
 *   keyboard.js 全局快捷键
 *   debug.js    只读调试钩子（window.__*）
 * 依赖：以上全部（ES 模块入口，由 index.html 以 type="module" 加载）。 */
'use strict';

import { S, el, rt } from './state.js';
import { Api } from './api.js';
import { WaveView } from './wave-view.js';
import { WordBar } from './word-bar.js';
import { $ } from './util.js';
import { setStatus, toast, preTextDirty } from './status.js';
import { renderPanel, zoomToLine, bindLineList } from './lines.js';
import { insertWord, deleteWord, bindWordEditor } from './editing.js';
import { bindEditor } from './editor.js';
import { togglePlay, setLoopChip, switchTrack, saveAll, applyRate, bindMedia, loop } from './playback.js';
import { applyRoute, goHome, cleanLocalPath, onStartVideoInput, startImport, loadProjects, exportQrc } from './project.js';
import { updateScroll, bindScroll } from './viewport.js';
import { waveHost, barHost } from './hosts.js';
import { onKeyDown } from './keyboard.js';
import './debug.js';

/* ------------------------------ 绑定 ------------------------------ */

function cacheEls() {
  var ids = [
    'btnHome', 'topTitle', 'btnExport',
    'trackSel', 'zoomFit', 'video', 'player',
    'waveWrap', 'waveCanvas', 'wordWrap', 'wordCanvas',
    'lineList', 'lineCount',
    'waveScroll', 'waveScrollThumb',
    'btnSync', 'btnAddWord', 'btnDelWord',
    'editorPanel', 'editorState', 'btnEditorSync', 'draftEditor',
    'draftWrap', 'draftHl', 'draftMirror', 'draftCaret',
    'draftGutter', 'draftGutterInner', 'draftGrid', 'draftGridInner',
    'wordEdit', 'btnZoomLine',
    'btnPlay', 'timeCur', 'timeTotal', 'speedSel', 'loopChip', 'btnLoopClear',
    'startMask', 'startVideo', 'startLyric', 'startName', 'btnStartUpload', 'startStatus', 'startList'
  ];
  for (var i = 0; i < ids.length; i++) el[ids[i]] = $(ids[i]);
}

function bindToolbar() {
  el.btnHome.addEventListener('click', goHome);
  el.trackSel.addEventListener('change', function () {
    el.trackSel.title = '音轨';
    switchTrack(parseInt(el.trackSel.value, 10));
  });
  /* 音频加载失败以前完全静默：波形能画出来却没声音，用户只会以为"这轨是空的" */
  el.player.addEventListener('error', function () {
    if (!S.project) return;
    /* 旧 src 的错误事件可能切轨后才派发：① 当前媒体真的出错时 player.error 才非空
     * （换 src 走的是 abort/emptied，error 为空）；② 再核对 src 是否就是当前音轨。两道都过才报。 */
    if (!el.player.error) return;
    if ((el.player.getAttribute('src') || '') !== Api.audioUrl(S.project.id, S.track)) return;
    setStatus('音频加载失败（音轨 ' + (S.track + 1) + '）', true);
    toast('音频加载失败，换条音轨或稍后重试');
  });
  el.btnExport.addEventListener('click', exportQrc);
  el.zoomFit.addEventListener('click', function () { if (rt.view) rt.view.fit(); });
  el.btnZoomLine.addEventListener('click', zoomToLine);
  el.btnPlay.addEventListener('click', togglePlay);
  /* 倍速必须同时写 defaultPlaybackRate：切轨/换项目会 load()，
   * 媒体加载算法会把 playbackRate 重置回 defaultPlaybackRate，只改 playbackRate 切轨后就丢 */
  el.speedSel.addEventListener('change', applyRate);
  el.btnLoopClear.addEventListener('click', function () {
    S.selection = null;
    S.playRange = null;
    setLoopChip();
    if (rt.view) rt.view.draw();
  });
}

/* 波形区右端竖排按钮条（方案 D12）：#btnSync / #btnEditorSync 都走 saveAll；
 * #btnAddWord/#btnDelWord = 现有 opInsertWord/opDeleteWord，作用于当前选中字，无选中时禁用。 */
function bindWaveTools() {
  el.btnSync.addEventListener('click', function () { saveAll(); });
  if (el.btnEditorSync) {
    el.btnEditorSync.addEventListener('click', function () { saveAll(); });
  }
  el.btnAddWord.addEventListener('click', insertWord);
  el.btnDelWord.addEventListener('click', deleteWord);
}

/* 切换编辑区（文本区 ↔ 波形区）：离开区有未保存修改就先走 saveAll。
 * 预处理模式只有一个保存入口，和切工程前的 flushZones 同口径；
 * 失败时 saveAll 自己报错，当前区照常切换（不阻塞点击）。 */
function activateZone(zone) {
  if (zone !== 'wave' && zone !== 'editor') return;
  if (S.activeZone === zone) return;
  S.activeZone = zone;
  if (!S.project) return;
  if (S.dirty || preTextDirty()) saveAll();
}

/* 区的判定沿用旧版（方案 §4）：文本区 = 编辑器面板 mousedown / 文本框聚焦；
 * 波形区 = 波形画布 / 字块条 / 左列表 / 横向滚动条 mousedown。
 * 用 capture 保证在区内的业务点击之前先落盘。 */
function bindZoneSwitch() {
  var toEditor = function () { activateZone('editor'); };
  var toWave = function () { activateZone('wave'); };
  if (el.editorPanel) el.editorPanel.addEventListener('mousedown', toEditor, true);
  if (el.draftEditor) el.draftEditor.addEventListener('focus', toEditor);
  var waveEls = [el.waveWrap, el.wordWrap, el.lineList, el.waveScroll];
  for (var i = 0; i < waveEls.length; i++) {
    if (waveEls[i]) waveEls[i].addEventListener('mousedown', toWave, true);
  }
}

/* ------------------------------ 启动 ------------------------------ */

function init() {
  cacheEls();
  rt.view = new WaveView(el.waveCanvas, waveHost);
  rt.bar = new WordBar(el.wordCanvas, barHost, rt.view);
  /* 视图一变（缩放 / 平移 / 滚动条 / resize）滚动条和字块条都要跟着刷 */
  rt.view.onViewChange = function () {
    updateScroll();
    if (rt.bar) rt.bar.draw();
  };
  bindToolbar();
  bindScroll();
  bindLineList();
  bindWordEditor();
  bindWaveTools();
  bindEditor();
  bindZoneSwitch(); /* 文本区 ↔ 波形区切换时自动保存离开区的修改 */
  bindMedia();
  applyRate(); /* 启动即应用 footer 的默认倍速（0.5） */
  renderPanel(); /* 初始态：无工程 → 编辑器"未载入"、添字/删字禁用 */
  el.btnStartUpload.addEventListener('click', startImport);
  el.startVideo.addEventListener('input', onStartVideoInput);
  el.startVideo.addEventListener('blur', function () {
    el.startVideo.value = cleanLocalPath(el.startVideo.value);
  });
  document.addEventListener('keydown', onKeyDown);
  updateScroll();
  requestAnimationFrame(loop);
  /* 刷新 / 前进后退 / 直接粘贴 #/p/<id> 链接时回到对应工程 */
  window.addEventListener('popstate', applyRoute);
  window.addEventListener('hashchange', applyRoute);
  loadProjects().then(applyRoute);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
