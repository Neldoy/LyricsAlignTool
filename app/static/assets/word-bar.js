/* word-bar.js — 职责：字块条（WordBar）的 canvas 渲染与鼠标交互。
 * 依赖：canvas.js（C / cssNum / fitCanvas / localX / observeResize / hitWordBoundary）。
 * 字块条与波形共用同一根时间轴：x 一律取 view.timeToX（同一个 viewStartMs /
 * pxPerMs），不再按“当前行铺满整条宽度”自己算比例。视图缩放 / 平移 / 滚动条
 * 拖动 / resize 之后由 main.js 在 view.onViewChange 里调 draw() 跟着重画。
 * 整条只有一条横带：遍历所有行的所有字，只画与可见区间相交的块；
 * 当前行白底+边框，其它行灰一档，当前字再加强调色。 */
'use strict';

import { C, cssNum, fitCanvas, localX, observeResize, hitWordBoundary, linkNeighbor } from './canvas.js';

var WB = {
  otherFill: '#dfe3ea',
  otherText: '#5f6b7a',
  lineFill: '#ffffff',
  lineBorder: '#d9dce3',
  lineText: '#1d2129',
  activeFill: '#fdecea',
  activeText: '#e24b4a',
  gap: '#f0f2f5'
};
var BAR_HEAD_H = 20;      /* 顶部标题占用高度 */
var BAR_FOOT_H = 14;      /* 底部留白 */
var BAR_TEXT_MIN_W = 6;   /* 块宽 < 6px 只画色块，不画字 */

function roundRect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function WordBar(canvas, host, view) {
  this.cv = canvas;
  this.ctx = canvas.getContext('2d');
  this.host = host;
  this.view = view || null;
  this.dpr = 1;
  this.w = 0;
  this.h = 0;
  this.drag = null;
  this.pendingClick = null;
  /* 联动预告（D18）：hover / 拖动中的边界会把哪个紧贴邻居一起带走；
   * { line, word, ref, owner }（ref = 字对象引用，owner = 当时的选中字），
   * 交由 linkWord() 在画前验真，模型/选中变了就自动失效。 */
  this.linkHover = null;
  this.attach();
}

WordBar.prototype.attach = function () {
  var self = this;
  this.cv.addEventListener('mousedown', function (e) { self.onDown(e); });
  window.addEventListener('mousemove', function (e) { if (self.drag) self.dragMove(e); });
  window.addEventListener('mouseup', function (e) {
    if (self.drag) {
      self.endDrag(e);
    } else if (self.pendingClick) {
      /* 点击选中延后到松开：位移 ≤3px 才算点击，拖动不抢选中 */
      var pc = self.pendingClick;
      self.pendingClick = null;
      if (Math.abs(self.localX(e) - pc.startX) <= 3) self.host.onClickWord(pc.line, pc.word);
    }
  });
  this.cv.addEventListener('mousemove', function (e) {
    if (self.drag) return;
    var hit = self.hitBoundary(self.localX(e));
    self.setLinkHover(hit && hit.link ? self.makeLink(hit.line, hit.link.word) : null);
    if (hit) { self.cv.style.cursor = 'ew-resize'; return; }
    self.cv.style.cursor = self.wordAt(self.localX(e)) ? 'pointer' : 'default';
  });
  this.cv.addEventListener('mouseleave', function () {
    if (self.drag) return;
    self.cv.style.cursor = 'default';
    self.setLinkHover(null);
  });
  this.cv.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  this.cv.addEventListener('dblclick', function (e) { self.onDblClick(e); });
  this.ro = observeResize(this.cv, function () { self.resize(); });
  this.resize();
};

WordBar.prototype.resize = function () {
  var m = fitCanvas(this.cv);
  this.dpr = m.dpr;
  this.w = m.w;
  this.h = m.h;
  this.draw();
};

WordBar.prototype.localX = function (e) {
  return localX(this.cv, e);
};

/* 联动预告只在目标变化时重画（mousemove 很密，字块条重画很便宜，但仍不白白重画） */
WordBar.prototype.setLinkHover = function (lk) {
  var a = this.linkHover;
  var same = (!a && !lk) || (a && lk && a.line === lk.line && a.word === lk.word && a.ref === lk.ref);
  if (same) return;
  this.linkHover = lk;
  this.draw();
};

/* 预告目标带上字对象引用与选中字，供 linkWord() 在模型/选中变动后验真 */
WordBar.prototype.makeLink = function (line, word) {
  var ln = (this.host.getLines() || [])[line];
  var wd = ln && ln.words ? ln.words[word] : null;
  var cur = this.host.getCurrent();
  return wd ? { line: line, word: word, ref: wd, owner: cur.word } : null;
};

/* 联动预告指向的字块：锁定、换行、改选中字、删/插字（字对象没了）后自动失效 */
WordBar.prototype.linkWord = function () {
  var lk = this.linkHover;
  if (!lk) return null;
  if (this.host.isLocked && this.host.isLocked()) return null;
  var cur = this.host.getCurrent();
  if (lk.line !== cur.line || lk.owner !== cur.word) return null;
  var ln = (this.host.getLines() || [])[lk.line];
  var wd = ln && ln.words ? ln.words[lk.word] : null;
  return wd && wd === lk.ref ? wd : null;
};

/* 拖动中按当前模型重新判定真实联动对象：紧贴才提示，造出缺口就自动撤掉 */
WordBar.prototype.syncDragLink = function (d) {
  var line = (this.host.getLines() || [])[d.line];
  var nxt = (line && line.words) ? linkNeighbor(line, d.word, d.kind) : null;
  var cur = this.host.getCurrent();
  this.linkHover = nxt ? { line: d.line, word: nxt.word, ref: line.words[nxt.word], owner: cur.word } : null;
};

/* 字块条的横带几何（CSS px）：标题下方一整条，底部留一点白 */
WordBar.prototype.band = function () {
  var top = BAR_HEAD_H;
  var bottom = Math.max(top + 8, this.h - BAR_FOOT_H);
  return { top: top, h: bottom - top };
};

/* 与波形逐像素一致：直接转发 WaveView 的映射，不另算比例 */
WordBar.prototype.timeToX = function (ms) {
  return this.view ? this.view.timeToX(ms) : 0;
};

WordBar.prototype.xToTime = function (x) {
  return this.view ? this.view.xToTime(x) : 0;
};

WordBar.prototype.draw = function () {
  var ctx = this.ctx;
  if (!this.w || !this.h) return;
  ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  ctx.clearRect(0, 0, this.w, this.h);
  ctx.fillStyle = C.barBg;
  ctx.fillRect(0, 0, this.w, this.h);

  var lines = this.host.getLines() || [];
  var cur = this.host.getCurrent();
  if (!this.view || !lines.length) {
    ctx.fillStyle = C.hint;
    ctx.font = '12px "Microsoft YaHei", -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('未选中歌词行', this.w / 2, this.h / 2);
    ctx.textAlign = 'left';
    return;
  }

  var b = this.band();
  var top = b.top;
  var bh = b.h;
  var v0 = this.view.viewStart;
  var v1 = this.view.viewEnd();
  var i, k, ln, x0, x1;
  var self = this;

  /* 行区间先铺一层浅灰：字与字之间的空隙露出来的就是它（DESIGN §4.4） */
  ctx.fillStyle = WB.gap;
  for (i = 0; i < lines.length; i++) {
    ln = lines[i];
    if (!ln) continue;
    if (ln.end_ms < v0 || ln.start_ms > v1) continue;
    x0 = Math.max(0, this.timeToX(ln.start_ms));
    x1 = Math.min(this.w, this.timeToX(ln.end_ms));
    if (x1 > x0) ctx.fillRect(x0, top, x1 - x0, bh);
  }

  function paintLine(li, isCurLine) {
    var line = lines[li];
    if (!line || !line.words) return;
    for (var j = 0; j < line.words.length; j++) {
      var wd = line.words[j];
      var a = wd.start_ms;
      var z = wd.end_ms;
      if (z <= a) continue;                    /* 0 时长字没有宽度 */
      var sx0 = self.timeToX(a);
      var sx1 = self.timeToX(z);
      if (sx1 <= 0 || sx0 >= self.w) continue;  /* 不可见 */
      var bw = sx1 - sx0;
      if (isCurLine) {
        roundRect(ctx, sx0, top, bw, bh, 3);
        ctx.fillStyle = j === cur.word ? WB.activeFill : WB.lineFill;
        ctx.fill();
        ctx.strokeStyle = j === cur.word ? C.accent : WB.lineBorder;
        ctx.lineWidth = j === cur.word ? 2 : 1;
        ctx.stroke();
        ctx.lineWidth = 1;
      } else {
        /* 非当前行：实心灰块平铺，块与块相邻不留 pad，也不重叠 */
        ctx.fillStyle = WB.otherFill;
        ctx.fillRect(sx0, top, bw, bh);
      }
      if (bw >= BAR_TEXT_MIN_W) {
        var big = bw >= 20;
        var fs = big ? 14 : (bw >= 10 ? 11 : 9);
        var emph = isCurLine && j === cur.word;
        ctx.font = (emph ? 'bold ' : '') + fs + 'px "Microsoft YaHei", -apple-system, sans-serif';
        ctx.fillStyle = emph ? WB.activeText : (isCurLine ? WB.lineText : WB.otherText);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        /* 窄块用 maxWidth 把字压进块内，避免糊成一片 */
        ctx.fillText(wd.char, sx0 + bw / 2, top + bh / 2, Math.max(4, bw - 2));
        ctx.textAlign = 'left';
      }
    }
  }

  /* 先画其它行，再画当前行：时间上真的撞在一起时当前行压在上面 */
  for (i = 0; i < lines.length; i++) if (i !== cur.line) paintLine(i, false);
  if (cur.line >= 0 && cur.line < lines.length) paintLine(cur.line, true);

  /* 联动预告（D18）：紧贴的邻居字块描虚线，表示"拖这条边界会把它一起带走"。
   * 目标字块经 linkWord() 校验（当前行 / 同一个字对象 / 未锁），模型变了就自动失效。 */
  var nw2 = this.linkWord();
  if (nw2) {
    var n0 = self.timeToX(nw2.start_ms);
    var n1 = self.timeToX(nw2.end_ms);
    if (n1 > 0 && n0 < self.w) {
      ctx.save();
      ctx.setLineDash([4, 3]);
      ctx.strokeStyle = C.accent;
      ctx.lineWidth = 1;
      roundRect(ctx, n0, top, Math.max(2, n1 - n0), bh, 3);
      ctx.stroke();
      ctx.restore();
    }
  }

  /* 播放头 */
  var px = this.timeToX(this.host.getPlayhead());
  if (px >= 0 && px <= this.w) {
    ctx.strokeStyle = C.playhead;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(px) + 0.5, top);
    ctx.lineTo(Math.round(px) + 0.5, top + bh);
    ctx.stroke();
  }

  ctx.fillStyle = C.textLabel;
  ctx.font = '11px "Microsoft YaHei", -apple-system, sans-serif';
  ctx.textBaseline = 'middle';
  ln = lines[cur.line];
  ctx.fillText(
    '第 ' + (cur.line + 1) + '/' + lines.length + ' 行' +
    (ln && ln.words ? ' · ' + ln.words.length + ' 字 · ' + cssNum(ln.end_ms - ln.start_ms) : ''),
    8, 10);
};

/* 边界命中只看当前选中字（同 WaveView：只有选中字的边界可拖）。
 * 公共逻辑在 canvas.js，这里补上 WordBar 拖拽需要的 line。 */
WordBar.prototype.hitBoundary = function (x) {
  if (this.host.isLocked && this.host.isLocked()) return null; /* 锁定期：边界不可拖 */
  var cur = this.host.getCurrent();
  var hit = hitWordBoundary(x, this.timeToX.bind(this), this.host.getLines() || [], cur.line, cur.word);
  if (hit) hit.line = cur.line;
  return hit;
};

/* 命中的字：先看当前行，再看其它行（行间时间重叠时优先当前行） */
WordBar.prototype.wordAt = function (x) {
  var lines = this.host.getLines() || [];
  var cur = this.host.getCurrent();
  var order = [];
  var i;
  if (cur.line >= 0 && cur.line < lines.length) order.push(cur.line);
  for (i = 0; i < lines.length; i++) if (i !== cur.line) order.push(i);
  for (i = 0; i < order.length; i++) {
    var words = (lines[order[i]] && lines[order[i]].words) || [];
    for (var k = words.length - 1; k >= 0; k--) {
      var x0 = this.timeToX(words[k].start_ms);
      var x1 = Math.max(this.timeToX(words[k].end_ms), x0 + 3);
      if (x >= x0 && x <= x1) return { line: order[i], word: k };
    }
  }
  return null;
};

/* 字块在画布坐标系里的矩形（CSS px），给 DOM 覆盖输入框定位用 */
WordBar.prototype.wordRect = function (line, word) {
  var ln = (this.host.getLines() || [])[line];
  if (!ln || !ln.words || !ln.words[word]) return null;
  var b = this.band();
  var x0 = this.timeToX(ln.words[word].start_ms);
  var x1 = this.timeToX(ln.words[word].end_ms);
  return { x: x0, y: b.top, w: Math.max(2, x1 - x0), h: b.h };
};

WordBar.prototype.onDblClick = function (e) {
  var hit = this.wordAt(this.localX(e));
  if (!hit) return;
  e.preventDefault();
  this.drag = null;
  this.host.onEditText(hit.line, hit.word, this.wordRect(hit.line, hit.word));
};

WordBar.prototype.onDown = function (e) {
  if (e.button !== 0) return;
  this.pendingClick = null;
  var x = this.localX(e);
  var hit = this.hitBoundary(x);
  if (hit) {
    /* 只有选中字的边界可拖；拖动超过阈值才激活（单击 = 点击行为） */
    this.drag = {
      line: hit.line,
      kind: hit.kind,
      word: hit.word,
      startX: x,
      lastT: this.xToTime(x),
      pendingUndo: true,
      armed: false
    };
    this.cv.style.cursor = 'ew-resize';
    return;
  }
  var at = this.wordAt(x);
  /* 点击选中延后到 mouseup（拖过未选中字只算拖动，不抢选中） */
  if (at) this.pendingClick = { line: at.line, word: at.word, startX: x };
};

WordBar.prototype.dragMove = function (e) {
  var d = this.drag;
  if (!d) return;
  var x = this.localX(e);
  if (!d.armed) {
    if (Math.abs(x - d.startX) <= 3) return;
    d.armed = true;
  }
  var t = Math.round(this.xToTime(x));
  if (t === d.lastT) return;
  if (d.pendingUndo) { this.host.beginEdit(); d.pendingUndo = false; }
  d.lastT = t;
  /* 跨越自己的另一端时光标交换，拖拽继续控制同一根光标；
   * link = 联动拖动（D18）：只有方向在"侵犯紧贴邻居"时才会带走邻居，其余仍单侧。 */
  d.kind = this.host.onEditWord(d.line, d.word, d.kind, t, { link: true }) || d.kind;
  this.syncDragLink(d);
  this.draw();
};

WordBar.prototype.endDrag = function () {
  var d = this.drag;
  this.drag = null;
  this.cv.style.cursor = 'pointer';
  if (d && !d.armed) this.host.onClickWord(d.line, d.word); /* 没拖 = 点击（toggle 选中） */
  if (this.linkHover) { this.linkHover = null; this.draw(); }
};

export { WordBar };
