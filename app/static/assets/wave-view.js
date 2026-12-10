/* wave-view.js — 职责：波形 / 行区间 / 选区 / 播放头的 canvas 渲染与鼠标交互（WaveView）。
 * 依赖：canvas.js（C / clamp / cssNum / fitCanvas / localX / observeResize / hitWordBoundary）。
 * 原生 canvas，无任何第三方依赖。视图模型：pxPerMs + viewStartMs，
 * 所有命中测试都走 timeToX / xToTime，不散落硬编码。 */
'use strict';

import { C, clamp, cssNum, fitCanvas, localX, observeResize, hitWordBoundary, linkNeighbor } from './canvas.js';

var RULER_H = 18;
/* 缩放上限对应的最小可见区间：再放大就看不见上下文了（DESIGN §4.6） */
var MIN_SPAN_MS = 200;

function niceStep(pxPerMs) {
  var steps = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000];
  for (var i = 0; i < steps.length; i++) {
    if (steps[i] * pxPerMs >= 72) return steps[i];
  }
  return steps[steps.length - 1];
}

function fmtTick(ms, step) {
  var sec = Math.max(0, ms) / 1000;
  if (step >= 1000) {
    var m = Math.floor(sec / 60);
    var s = Math.floor(sec % 60);
    return m + ':' + (s < 10 ? '0' : '') + s;
  }
  return sec.toFixed(step >= 100 ? 1 : 2);
}

/* ============================ WaveView ============================ */

function WaveView(canvas, host) {
  this.cv = canvas;
  this.ctx = canvas.getContext('2d');
  this.host = host;
  this.dpr = 1;
  this.w = 0;
  this.h = 0;
  this.pxPerMs = 0.02;
  this.viewStart = 0;
  this.playheadMs = 0;
  this.drag = null;
  this.previewSel = null;
  /* 联动预告（D18）：当前 hover / 拖动中的边界会把哪个紧贴邻居一起带走。
   * 存 { line, word, ref, owner }（ref = 字对象引用，owner = 当时的选中字），
   * 交由 linkWord() 在画前验真：锁定 / 切行 / 改字对象 / 换选中都会让它自动失效。 */
  this.linkHover = null;
  this._raf = 0;
  /* 视图（viewStart / pxPerMs）变化时通知外部刷新滚动条，由 main.js 注入 */
  this.onViewChange = null;
  this.attach();
}

WaveView.prototype.attach = function () {
  var self = this;
  this._down = function (e) { self.onDown(e); };
  this._dbl = function (e) { e.preventDefault(); self.fit(); };
  this._wheel = function (e) { self.onWheel(e); };
  this._ctxMenu = function (e) { e.preventDefault(); };
  this._hover = function (e) { if (!self.drag) self.updateHover(e); };
  this._winMove = function (e) { if (self.drag) self.dragMove(e); };
  this._winUp = function (e) { if (self.drag) self.endDrag(e); };

  this.cv.addEventListener('mousedown', this._down);
  this.cv.addEventListener('dblclick', this._dbl);
  this.cv.addEventListener('wheel', this._wheel, { passive: false });
  this.cv.addEventListener('contextmenu', this._ctxMenu);
  this.cv.addEventListener('mousemove', this._hover);
  this.cv.addEventListener('mouseleave', function () {
    if (self.drag) return;
    self.cv.style.cursor = 'default';
    self.setLinkHover(null);
  });
  window.addEventListener('mousemove', this._winMove);
  window.addEventListener('mouseup', this._winUp);

  this.ro = observeResize(this.cv, function () { self.resize(); });
  this.resize();
};

WaveView.prototype.resize = function () {
  var m = fitCanvas(this.cv);
  this.dpr = m.dpr;
  this.w = m.w;
  this.h = m.h;
  this.clampView();
  this.draw();
  this.notify();
};

WaveView.prototype.notify = function () {
  if (typeof this.onViewChange === 'function') this.onViewChange();
};

WaveView.prototype.timeToX = function (ms) {
  return (ms - this.viewStart) * this.pxPerMs;
};

WaveView.prototype.xToTime = function (x) {
  return this.viewStart + x / this.pxPerMs;
};

WaveView.prototype.viewEnd = function () {
  return this.viewStart + this.w / this.pxPerMs;
};

WaveView.prototype.fit = function () {
  var dur = this.host.getDurationMs();
  if (!dur || !this.w) return;
  this.pxPerMs = this.w / dur;
  this.viewStart = 0;
  this.draw();
  this.notify();
};

/* 缩放上下限：下限=全曲适配；上限=可见区间不小于 MIN_SPAN_MS（DESIGN §4.6） */
WaveView.prototype.minPxPerMs = function () {
  var dur = this.host.getDurationMs();
  return dur > 0 ? this.w / dur : 0.0001;
};

WaveView.prototype.maxPxPerMs = function () {
  var minPx = this.minPxPerMs();
  return Math.max(minPx, this.w / MIN_SPAN_MS);
};

WaveView.prototype.zoomAt = function (factor, x) {
  var dur = this.host.getDurationMs();
  if (!dur || !this.w) return;
  var t = this.xToTime(x);
  this.pxPerMs = clamp(this.pxPerMs * factor, this.minPxPerMs(), this.maxPxPerMs());
  this.viewStart = t - x / this.pxPerMs;
  this.clampView();
  this.draw();
  this.notify();
};

/* 把 [a,b] 这段区间铺满可见宽度（越界自动夹到全曲，过窄按 MIN_SPAN_MS 撑开） */
WaveView.prototype.zoomToRange = function (a, b) {
  var dur = this.host.getDurationMs();
  if (!dur || !this.w) return;
  var lo = clamp(Math.min(a, b), 0, dur);
  var hi = clamp(Math.max(a, b), 0, dur);
  if (hi - lo < MIN_SPAN_MS) {
    var mid = (lo + hi) / 2;
    lo = clamp(mid - MIN_SPAN_MS / 2, 0, Math.max(0, dur - MIN_SPAN_MS));
    hi = Math.min(dur, lo + MIN_SPAN_MS);
  }
  this.pxPerMs = clamp(this.w / (hi - lo), this.minPxPerMs(), this.maxPxPerMs());
  this.viewStart = (lo + hi) / 2 - this.w / this.pxPerMs / 2;
  this.clampView();
  this.draw();
  this.notify();
};

WaveView.prototype.panBy = function (dxPx) {
  this.setViewStart(this.viewStart - dxPx / this.pxPerMs);
};

/* 横向滚动条 / 外部跳转的统一入口：改 viewStart、夹在 [0, dur-span]、重绘并通知。
 * 比 panBy(像素) 稳，因为跨度（pxPerMs）保持不变。 */
WaveView.prototype.setViewStart = function (ms) {
  var dur = this.host.getDurationMs();
  if (!dur || !this.w) return;
  var span = this.w / this.pxPerMs;
  var maxStart = Math.max(0, dur - span);
  this.viewStart = clamp(ms, 0, maxStart);
  this.draw();
  this.notify();
};

WaveView.prototype.clampView = function () {
  var dur = this.host.getDurationMs();
  if (!dur || !this.w) { this.viewStart = 0; return; }
  var span = this.w / this.pxPerMs;
  if (span >= dur) { this.viewStart = 0; return; }
  this.viewStart = clamp(this.viewStart, 0, dur - span);
};

WaveView.prototype.setPlayhead = function (ms) {
  this.playheadMs = ms;
  this.draw();
};

WaveView.prototype.localX = function (e) {
  return localX(this.cv, e);
};

/* ------------------------------ 绘制 ------------------------------ */

WaveView.prototype.draw = function () {
  var ctx = this.ctx;
  if (!this.w || !this.h) return;
  ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  ctx.clearRect(0, 0, this.w, this.h);
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, this.w, this.h);

  this.drawGrid();
  this.drawWave();

  this.drawRuler();
  this.drawLineWords();
  this.drawSelection();
  this.drawPlayhead();
  this.drawHint();
};

WaveView.prototype.drawWave = function () {
  var pk = this.host.getPeaks();
  var ctx = this.ctx;
  if (!pk || !pk.points || !pk.points.length) return;
  var dur = pk.duration_ms || this.host.getDurationMs() || 1;
  var pts = pk.points;
  var n = pts.length;
  var top = RULER_H + 6;
  var bottom = this.h - 6;
  if (bottom <= top) return;
  var mid = (top + bottom) / 2;
  var half = (bottom - top) / 2;
  ctx.fillStyle = C.wave;
  for (var x = 0; x < this.w; x += 1) {
    var t0 = this.xToTime(x);
    var t1 = this.xToTime(x + 1);
    var i0 = Math.floor(t0 / dur * n);
    var i1 = Math.ceil(t1 / dur * n);
    if (i1 <= 0 || i0 >= n) continue;
    i0 = clamp(i0, 0, n - 1);
    i1 = clamp(i1, i0 + 1, n);
    var v = 0;
    for (var i = i0; i < i1; i++) if (pts[i] > v) v = pts[i];
    if (v <= 0.002) continue;
    var hh = Math.max(0.5, v * half);
    ctx.fillRect(x, mid - hh, 1, hh * 2);
  }
};

WaveView.prototype.drawRuler = function () {
  var ctx = this.ctx;
  var w = this.w;
  ctx.fillStyle = C.rulerBg;
  ctx.fillRect(0, 0, w, RULER_H);
  ctx.strokeStyle = C.grid;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, RULER_H - 0.5);
  ctx.lineTo(w, RULER_H - 0.5);
  ctx.stroke();

  var step = niceStep(this.pxPerMs);
  var start = Math.ceil(this.viewStart / step) * step;
  ctx.font = '10px "Microsoft YaHei", -apple-system, sans-serif';
  ctx.textBaseline = 'middle';
  for (var t = start; t <= this.viewEnd(); t += step) {
    var x = Math.round(this.timeToX(t)) + 0.5;
    if (x < 0 || x > w) continue;
    ctx.strokeStyle = '#d9dce3';
    ctx.beginPath();
    ctx.moveTo(x, RULER_H - 5);
    ctx.lineTo(x, RULER_H);
    ctx.stroke();
    ctx.fillStyle = C.textLabel;
    ctx.fillText(fmtTick(t, step), x + 3, 9);
  }
};

/* 竖向网格线画在波形下面，避免浅灰线压在深色波形上 */
WaveView.prototype.drawGrid = function () {
  var ctx = this.ctx;
  var step = niceStep(this.pxPerMs);
  var start = Math.ceil(this.viewStart / step) * step;
  ctx.strokeStyle = C.grid;
  ctx.lineWidth = 1;
  for (var t = start; t <= this.viewEnd(); t += step) {
    var x = Math.round(this.timeToX(t)) + 0.5;
    if (x < 0 || x > this.w) continue;
    ctx.beginPath();
    ctx.moveTo(x, RULER_H);
    ctx.lineTo(x, this.h);
    ctx.stroke();
  }
};

WaveView.prototype.drawLineWords = function () {
  var lines = this.host.getLines();
  if (!lines || !lines.length) return;
  var cur = this.host.getCurrent();
  var ctx = this.ctx;
  var top = RULER_H;
  var bottom = this.h;

  /* 非当前行：不铺满矩形，只在标尺下方画 2px 区间条 + 两端 7px 短竖线。
   * 这样每行占哪一段仍然一眼可辨，又不会把波形盖成“马赛克”。 */
  ctx.fillStyle = C.lineTick;
  for (var i = 0; i < lines.length; i++) {
    if (i === cur.line) continue;
    var ln = lines[i];
    if (!ln) continue;
    var ls = this.timeToX(ln.start_ms);
    var le = this.timeToX(ln.end_ms);
    if (le <= 0 || ls >= this.w) continue;
    var xa = Math.max(0, ls);
    var xb = Math.min(this.w, le);
    if (xb - xa >= 1) ctx.fillRect(xa, top + 2, xb - xa, 2);
    ctx.fillRect(clamp(Math.round(ls), 0, this.w - 1), top + 2, 1, 7);
    ctx.fillRect(clamp(Math.round(le) - 1, 0, this.w - 1), top + 2, 1, 7);
  }

  var line = lines[cur.line];
  if (!line || !line.words || !line.words.length) return;
  var x0 = this.timeToX(line.start_ms);
  var x1 = this.timeToX(line.end_ms);
  if (x1 > 0 && x0 < this.w) {
    ctx.fillStyle = C.lineBand;
    ctx.fillRect(x0, top, Math.max(1, x1 - x0), bottom - top);
  }

  /* 只给当前字铺窄底纹（宽度 = 该字时长，alpha 0.10），其它字不铺，
   * 波形起伏始终可读。 */
  var curWord = line.words[cur.word];
  if (curWord) {
    var cs = this.timeToX(curWord.start_ms);
    var ce = this.timeToX(curWord.end_ms);
    if (ce > cs) {
      ctx.fillStyle = C.wordBand;
      ctx.fillRect(cs, top, ce - cs, bottom - top);
    }
  }

  /* 字边界：同一条边界只画 1px 竖线（相邻字的 end/start 重合时去重，
   * 有停顿的字之间则各留一条）；当前字的两条边界用 2px 强调色。
   * 不再画通高色带、不再把字压在波形上——底部字块条已经标了字。 */
  var marks = {};
  for (var k = 0; k < line.words.length; k++) {
    var wdk = line.words[k];
    var isCur = k === cur.word;
    marks[wdk.start_ms] = marks[wdk.start_ms] || isCur;
    marks[wdk.end_ms] = marks[wdk.end_ms] || isCur;
  }
  for (var key in marks) {
    var tx = this.timeToX(+key);
    if (tx < -2 || tx > this.w + 2) continue;
    var emph = marks[key];
    ctx.strokeStyle = emph ? C.accent : C.wordLine;
    ctx.lineWidth = emph ? 2 : 1;
    /* 1px 线落在半像素上才锐利；2px 线以整数像素为中线，恰好占两列 */
    var px = emph ? Math.round(tx) : Math.round(tx) + 0.5;
    ctx.beginPath();
    ctx.moveTo(px, top);
    ctx.lineTo(px, bottom);
    ctx.stroke();
  }
  ctx.lineWidth = 1;

  /* 联动预告（D18）：给紧贴的那个邻居字块描一圈虚线，表示"拖这条边界会把它一起带走"。
   * 被牵动的边界和当前边界在同一个 x 上，画竖线看不出区别，所以只能靠字块描边表达。
   * 目标字块经 linkWord() 校验（当前行 / 同一个字对象 / 未锁），模型变了就自动失效。 */
  var nw = this.linkWord();
  if (nw) {
    var nx0 = this.timeToX(nw.start_ms);
    var nx1 = this.timeToX(nw.end_ms);
    if (nx1 > 0 && nx0 < this.w) {
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.round(nx0) + 0.5, top + 0.5, Math.max(1, Math.round(nx1 - nx0) - 1), bottom - top - 1);
      ctx.restore();
    }
  }
};

WaveView.prototype.drawSelection = function () {
  var sel = this.previewSel || this.host.getSelection();
  if (!sel) return;
  var a = Math.min(sel.a, sel.b);
  var b = Math.max(sel.a, sel.b);
  if (b <= a) return;
  var ctx = this.ctx;
  var x0 = this.timeToX(a);
  var x1 = this.timeToX(b);
  if (x1 < 0 || x0 > this.w) return;
  ctx.fillStyle = C.selFill;
  ctx.fillRect(x0, RULER_H, x1 - x0, this.h - RULER_H);
  ctx.strokeStyle = C.selLine;
  ctx.lineWidth = 1;
  ctx.setLineDash([5, 3]);
  ctx.beginPath();
  ctx.moveTo(Math.round(x0) + 0.5, RULER_H);
  ctx.lineTo(Math.round(x0) + 0.5, this.h);
  ctx.moveTo(Math.round(x1) + 0.5, RULER_H);
  ctx.lineTo(Math.round(x1) + 0.5, this.h);
  ctx.stroke();
  ctx.setLineDash([]);
  var label = cssNum(a) + ' → ' + cssNum(b);
  ctx.font = '11px "Microsoft YaHei", -apple-system, sans-serif';
  var tw = ctx.measureText(label).width;
  ctx.fillStyle = 'rgba(24,95,165,0.85)';
  ctx.fillRect(x0 + 3, RULER_H + 3, tw + 8, 16);
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, x0 + 7, RULER_H + 11);
};

WaveView.prototype.drawPlayhead = function () {
  var x = this.timeToX(this.playheadMs);
  if (x < -1 || x > this.w + 1) return;
  var ctx = this.ctx;
  var px = Math.round(x) + 0.5;
  ctx.strokeStyle = C.playhead;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(px, 0);
  ctx.lineTo(px, this.h);
  ctx.stroke();
  ctx.fillStyle = C.playhead;
  ctx.beginPath();
  ctx.moveTo(px - 4, 0);
  ctx.lineTo(px + 4, 0);
  ctx.lineTo(px, 6);
  ctx.closePath();
  ctx.fill();
};

WaveView.prototype.drawHint = function () {
  var pk = this.host.getPeaks();
  if (pk && pk.points && pk.points.length) return;
  var ctx = this.ctx;
  ctx.fillStyle = C.hint;
  ctx.font = '12px "Microsoft YaHei", -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('波形未加载', this.w / 2, this.h / 2);
  ctx.textAlign = 'left';
};

/* ---------------------------- 鼠标交互 ---------------------------- */

/* 边界命中只查当前选中字（只有选中字的边界可拖），公共逻辑见 canvas.js。 */
WaveView.prototype.hitBoundary = function (x) {
  if (this.host.isLocked && this.host.isLocked()) return null; /* 锁定期：边界不可拖，按普通点击处理 */
  var cur = this.host.getCurrent();
  return hitWordBoundary(x, this.timeToX.bind(this), this.host.getLines(), cur.line, cur.word);
};

WaveView.prototype.snapTime = function (t, hit) {
  var cur = this.host.getCurrent();
  var line = this.host.getLines()[cur.line];
  if (!line) return t;
  /* 联动边界（D18）：被带走的那侧邻居边界不参与吸附——它就压在光标的起始位置上，
   * 吸附上去等于把联动钉死。 */
  var lk = linkNeighbor(line, hit.word, hit.kind);
  var th = 8 / this.pxPerMs;
  var best = t;
  var bestD = th;
  for (var k = 0; k < line.words.length; k++) {
    var wd = line.words[k];
    var vals = [wd.start_ms, wd.end_ms];
    for (var p = 0; p < 2; p++) {
      if (k === hit.word && ((p === 0 && hit.kind === 'start') || (p === 1 && hit.kind === 'end'))) continue;
      if (lk && k === lk.word && ((p === 1 && lk.kind === 'end') || (p === 0 && lk.kind === 'start'))) continue;
      var d = Math.abs(vals[p] - t);
      if (d < bestD) { bestD = d; best = vals[p]; }
    }
  }
  return best;
};

WaveView.prototype.updateHover = function (e) {
  var hit = this.hitBoundary(this.localX(e));
  this.cv.style.cursor = hit ? 'ew-resize' : 'crosshair';
  var cur = this.host.getCurrent();
  var line = this.host.getLines()[cur.line];
  var link = hit && hit.link && line && line.words ? line.words[hit.link.word] : null;
  this.setLinkHover(link ? { line: cur.line, word: hit.link.word, ref: link, owner: cur.word } : null);
};

/* 联动预告只在目标变化时重画（mousemove 很密，不能每次重画整张波形） */
WaveView.prototype.setLinkHover = function (lk) {
  var a = this.linkHover;
  var same = (!a && !lk) ||
    (a && lk && a.line === lk.line && a.word === lk.word && a.ref === lk.ref && a.owner === lk.owner);
  if (same) return;
  this.linkHover = lk;
  this.draw();
};

/* 联动预告指向的字块：锁定、换行、改选中字、删/插字（字对象没了）后自动失效，
 * 不会把虚线留在错字或非当前行上（不用到处手写清理）。 */
WaveView.prototype.linkWord = function () {
  var lk = this.linkHover;
  if (!lk) return null;
  if (this.host.isLocked && this.host.isLocked()) return null;
  var cur = this.host.getCurrent();
  if (lk.line !== cur.line || lk.owner !== cur.word) return null;
  var line = this.host.getLines()[lk.line];
  var wd = line && line.words ? line.words[lk.word] : null;
  return wd && wd === lk.ref ? wd : null;
};

/* 拖动中按当前模型重新判定真实联动对象：紧贴才提示，造出缺口就自动撤掉 */
WaveView.prototype.syncDragLink = function (d) {
  var cur = this.host.getCurrent();
  var line = this.host.getLines()[cur.line];
  var nxt = (line && line.words) ? linkNeighbor(line, d.hit.word, d.hit.kind) : null;
  this.linkHover = nxt ? { line: cur.line, word: nxt.word, ref: line.words[nxt.word], owner: cur.word } : null;
};

WaveView.prototype.onDown = function (e) {
  var x = this.localX(e);
  if (x < 0 || x > this.w) return;
  if (e.button === 2) {
    /* 点击（含右键）永不改字：end 用 O 键 / 输入框 / 拖边界 */
    e.preventDefault();
    this.draw();
    return;
  }
  if (e.button !== 0) return;
  if (e.detail > 1) return; /* 双击交给 dblclick 处理，避免重复落 start */
  var hit = this.hitBoundary(x);
  if (hit) {
    /* 只有当前选中字的边界线可拖；按下先不进入编辑，拖动超过阈值才激活
     * （单击=只移播放轴）。其他字的边界不可拖，先选中才能编辑。 */
    this.drag = {
      mode: 'boundary',
      hit: hit,
      startX: x,
      lastT: this.xToTime(x),
      alt: e.altKey,
      pendingUndo: true,
      armed: false
    };
    this.cv.style.cursor = 'ew-resize';
    return;
  }
  this.drag = {
    mode: 'click',
    startX: x,
    startT: this.xToTime(x),
    moved: false
  };
  this.cv.style.cursor = 'crosshair';
};

WaveView.prototype.dragMove = function (e) {
  var d = this.drag;
  if (!d) return;
  var x = this.localX(e);
  if (Math.abs(x - d.startX) > 3) d.moved = true;

  if (d.mode === 'click' && d.moved) {
    d.mode = 'select';
    this.previewSel = { a: d.startT, b: this.xToTime(x) };
    this.draw();
    return;
  }
  if (d.mode === 'select') {
    this.previewSel = {
      a: Math.min(d.startT, this.xToTime(x)),
      b: Math.max(d.startT, this.xToTime(x))
    };
    this.draw();
    return;
  }
  if (d.mode === 'boundary') {
    if (!d.armed) {
      if (Math.abs(x - d.startX) <= 3) return; /* 还在点击容差内，不算拖 */
      d.armed = true;
    }
    var t = this.xToTime(x);
    if (d.alt || e.altKey) {
      var delta = t - d.lastT;
      if (Math.abs(delta) >= 1) {
        if (d.pendingUndo) { this.host.beginEdit(); d.pendingUndo = false; }
        this.host.onShiftLine(delta, { noUndo: true });
        d.lastT = t;
        this.draw();
      }
      return;
    }
    if (e.shiftKey) t = this.snapTime(t, d.hit);
    t = Math.round(t);
    if (t !== d.lastT) {
      if (d.pendingUndo) { this.host.beginEdit(); d.pendingUndo = false; }
      /* 跨越自己的另一端时光标交换，拖拽继续控制同一根光标。
       * link = 联动拖动（D18）：只有方向在"侵犯紧贴邻居"时才会带走邻居，其余仍单侧。 */
      d.hit.kind = this.host.onSetWordBoundary(d.hit.kind, t, { noUndo: true, link: true }) || d.hit.kind;
      this.syncDragLink(d);
      d.lastT = t;
      this.draw();
    }
  }
};

WaveView.prototype.endDrag = function (e) {
  var d = this.drag;
  this.drag = null;
  if (!d) return;
  if (d.mode === 'boundary') {
    if (d.armed) {
      this.host.endEdit();
      if (this.linkHover) { this.linkHover = null; this.draw(); }
    } else {
      /* 在边界线上单击（没拖）：只移动播放轴，不切换选中、不改字 */
      this.host.onSeek(Math.round(d.lastT), true);
    }
  } else if (d.mode === 'select') {
    var sel = this.previewSel;
    this.previewSel = null;
    if (sel && sel.b - sel.a > 20) this.host.onSelection(sel.a, sel.b);
    else this.draw();
  } else if (d.mode === 'click' && !d.moved) {
    var t = Math.round(d.startT);
    /* 点击波形永不改字：只移动播放轴（起止用拖边界/右栏/I·O 键调） */
    this.host.onSeek(t, true);
  }
  this.cv.style.cursor = 'crosshair';
};

WaveView.prototype.onWheel = function (e) {
  e.preventDefault();
  if (!this.host.getDurationMs()) return;
  var x = clamp(this.localX(e), 0, this.w);
  if (e.shiftKey) {
    this.panBy(e.deltaY !== 0 ? e.deltaY : e.deltaX);
  } else {
    this.zoomAt(Math.exp(-e.deltaY * 0.0015), x);
  }
};

export { WaveView };
