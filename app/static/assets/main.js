/* main.js — 薄入口（拆分后的模块地图）：
 *   state.js    全局状态 S / el / rt.view / rt.bar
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
 *   splitter.js 舞台行/波形行的上下比例拖动条
 *   debug.js    只读调试钩子（window.__*）
 * 依赖：以上全部（ES 模块入口，由 index.html 以 type="module" 加载）。 */
'use strict';

import { S, el, rt } from './state.js';
import { Api } from './api.js';
import { WaveView } from './wave-view.js';
import { WordBar } from './word-bar.js';
import { $ } from './util.js';
import { setStatus, toast } from './status.js';
import { renderPanel, zoomToLine, bindLineList } from './lines.js';
import { insertWord, insertWordAfter, deleteWord, bindWordEditor } from './editing.js';
import { bindEditor } from './editor.js';
import { togglePlay, setLoopChip, switchTrack, saveAll, flushZones, tryCommitForZone, applyRate, bindMedia, loop } from './playback.js';
import { applyRoute, goHome, cleanLocalPath, onStartVideoInput, startImport, loadProjects, exportQrc } from './project.js';
import { updateScroll, bindScroll } from './viewport.js';
import { waveHost, barHost } from './hosts.js';
import { onKeyDown } from './keyboard.js';
import { bindSplitter } from './splitter.js';
import './debug.js';

/* ------------------------------ 绑定 ------------------------------ */

function cacheEls() {
  var ids = [
    'btnHome', 'topTitle', 'btnExport',
    'trackSel', 'zoomFit', 'video', 'player',
    'waveWrap', 'waveCanvas', 'wordWrap', 'wordCanvas',
    'appMain', 'stage', 'waveRow', 'splitter',
    'lineList', 'lineCount',
    'waveScroll', 'waveScrollThumb',
    'btnSync', 'btnAddWordPrev', 'btnAddWordNext', 'btnDelWord',
    'editorPanel', 'editorState', 'btnEditorSync', 'lintSummary', 'lintPop', 'lintPopList',
    'autoFixChip', 'autoFixPop', 'autoFixList',
    'draftEditor', 'draftLint', 'ocrCopy',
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
 * #btnAddWordPrev/#btnAddWordNext = 在当前字前/后插入占位字，无选中时禁用。 */
function bindWaveTools() {
  el.btnSync.addEventListener('click', function () { saveAll(); });
  if (el.btnEditorSync) {
    el.btnEditorSync.addEventListener('click', function () { saveAll(); });
  }
  el.btnAddWordPrev.addEventListener('click', insertWord);
  el.btnAddWordNext.addEventListener('click', insertWordAfter);
  el.btnDelWord.addEventListener('click', deleteWord);
}

/* 切换编辑区（文本区 ↔ 波形区）：双向自动保存（DESIGN D6/D16）。
 * 进入波形区前同步跑提交检测：不过则这次点击整条作废（连移播放头/跳行都不做）并定位报错；
 * 过了再走 saveAll 落盘（失败由 saveAll 报错，点击照常生效）。
 * 进入文本区同样把离开区（波形区）的修改落盘：波形改字/拖边界只改内存，不落盘会随刷新丢失；
 * 文本校验不通过时只报错、不阻塞进入——编辑器正是改错的地方。
 * activeZone 在闸门通过后才更新：检测失败时用户仍停在文本区，不能留下“已在波形区”的假状态
 * （否则下次点波形会因 activeZone 相同而跳过闸门）。 */
var swallowClick = false;
function activateZone(zone, ev) {
  if (zone !== 'wave' && zone !== 'editor') return;
  if (S.activeZone === zone) return;
  if (!S.project) { S.activeZone = zone; return; }
  var commit = null;
  if (zone === 'wave') {
    commit = tryCommitForZone();
    if (!commit) {
      swallowClick = true;
      if (ev) { ev.preventDefault(); ev.stopImmediatePropagation(); }
      return;
    }
  }
  S.activeZone = zone;
  flushZones(commit);
}

/* 区的判定沿用旧版（方案 §4）：文本区 = 编辑器面板 mousedown / 文本框聚焦；
 * 波形区 = 波形画布 / 字块条 / 左列表 / 横向滚动条 mousedown。
 * 用 capture 保证在区内的业务点击之前先提交；提交失败那次 mousedown 被吞掉后，
 * 紧随其后的 click 也要吞（#lineList 的业务监听是 click，拦 mousedown 拦不住它）。 */
function bindZoneSwitch() {
  var toEditor = function () { activateZone('editor'); };
  var toWave = function (e) {
    /* 波形工具条（音轨/缩放/添删字/保存）不是"切区"：文本脏时也不能被闸门吞掉。
     * 改模型的按钮自己已有 waveLocked 守卫；切轨/缩放/播放应始终可用。
     * 不在这里改 activeZone：它要等真正的切区闸门跑过才更新，否则脏文本下一次点波形
     * 会因 activeZone 已是 'wave' 而跳过闸门（也不会自动保存）。 */
    if (e && e.target && e.target.closest && e.target.closest('.wave-tools')) {
      return;
    }
    activateZone('wave', e);
  };
  var eatClick = function (e) {
    if (!swallowClick) return;
    swallowClick = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  /* 每次新的 mousedown 先作废上一次的吞点击标记：mousedown 后没有 click
   * （按下后拖出元素）时旧标记会留到下一次，误吞用户的一次正常点击。 */
  document.addEventListener('mousedown', function () { swallowClick = false; }, true);
  if (el.editorPanel) el.editorPanel.addEventListener('mousedown', toEditor, true);
  if (el.draftEditor) el.draftEditor.addEventListener('focus', toEditor);
  var waveEls = [el.waveWrap, el.wordWrap, el.lineList, el.waveScroll];
  for (var i = 0; i < waveEls.length; i++) {
    if (waveEls[i]) {
      waveEls[i].addEventListener('mousedown', toWave, true);
      waveEls[i].addEventListener('click', eatClick, true);
    }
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
  bindSplitter(); /* 上下比例拖动条：默认 5:5，比例存 localStorage */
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
