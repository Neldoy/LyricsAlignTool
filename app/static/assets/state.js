/* state.js — 职责：全局应用状态（S）与 DOM / 视图 / 字块条引用（el / rt.view / rt.bar）。
 * 依赖：无（ES 模块，无 import）。 */
'use strict';

export const S = {
  projects: [],
  project: null,
  track: 0,
  durationMs: 0,
  peaks: null,
  lines: [],
  meta: { title: '', artist: '', offset_ms: 0 },
  curLine: -1,
  curWord: 0,
  selection: null,
  playhead: 0,
  playRange: null,
  undo: [],
  redo: [],
  offsetApplied: 0,
  dirty: false,
  /* ---- 预处理 v2：单文本框（方案 §5） ---- */
  startAutoLyric: '',      // 启动页上次自动带出的歌词路径（判断用户是否手动改过）
  activeZone: 'wave',      // 当前编辑区：'wave'（波形/字块/列表）| 'editor'（文本框）
  statusMsg: null,         // 临时状态消息 {text, err, detail}；null 时角标显示持久脏状态
  rev: 0,                  // 模型修订号：每次置脏自增（保存在途期间的新编辑据此避免被回灌覆盖）
  savingAll: null,         // saveAll 在途 promise（防重入）
  preBaseline: null,       // textarea 基线（上次生成/保存的内容）
  preGenRev: -1,           // 上次把 textarea 内容从模型生成时的 S.rev
  lastPreBlock: -1,        // 编辑器上次所在块号（1..N，-1 无）；三方导航防回环
  navGuard: 0,             // 导航同步重入保护（列表/波形 → 编辑器）
  /* ---- 提交语义（12-03）：行时间校验 + 草稿/回收站 ---- */
  precheck: null,          // 切行预检结果（问题数组；null = 未跑/已清），只显示不阻断
  commitIssues: null,      // 最近一次提交被拦的问题（锁定提示文案用）
  autoFixes: [],           // 最近一次成功保存时被自动校正的地方（repair.js 的 fixes）
  lastBlockSig: undefined, // 上次已提示过的问题集合签名（同集合不重复弹）
  lineBin: {}              // 本次会话被删行的扩展字段回收站（按签名）
};

export const el = {};
export const rt = { view: null, bar: null };
