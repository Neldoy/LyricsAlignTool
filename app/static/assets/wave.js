/* wave.js — 波形 / 频谱 / 字边界 / 播放头的 canvas 渲染与鼠标交互
 * 原生 canvas，无任何第三方依赖。视图模型：pxPerMs + viewStartMs，
 * 所有命中测试都走 timeToX / xToTime，不散落硬编码。 */
(function () {
  'use strict';

  var RULER_H = 18;
  /* 缩放上限对应的最小可见区间：再放大就看不见上下文了（DESIGN §4.6） */
  var MIN_SPAN_MS = 200;
  /* 后端 audio.spectrum 返回 mat.tobytes(order="C")，mat 形状 (cols, rows)，
   * 即 data[frame*rows + bin]：帧优先、每帧内 bin 0 是低频。
   * 绘制时翻转到“高频在上”。若后端改成 DESIGN §2 字面的 rows×cols 行优先，
   * 把 SPECTRUM_FRAME_MAJOR 改成 false 即可。 */
  var SPECTRUM_FRAME_MAJOR = true;
  var SPECTRUM_FLIP_Y = true;

  var C = {
    bg: '#ffffff',
    wave: '#3d4553',
    playhead: '#185fa5',
    accent: '#e24b4a',
    textLabel: '#86909c',
    grid: '#eef0f4',
    rulerBg: '#fafbfc',
    selFill: 'rgba(24,95,165,0.10)',
    selLine: 'rgba(24,95,165,0.55)',
    /* 行区间标注：当前行铺浅蓝底纹，非当前行只画顶部细色条，波形始终是主角 */
    lineBand: 'rgba(24,95,165,0.10)',
    lineTick: 'rgba(24,95,165,0.22)',
    wordBand: 'rgba(226,75,74,0.10)',
    wordLine: 'rgba(226,75,74,0.38)',
    gap: '#f0f2f5',
    blockFill: '#ffffff',
    blockBorder: '#d9dce3',
    barBg: '#fafbfc',
    hint: '#b7bec9'
  };

  function clamp(v, a, b) {
    return v < a ? a : (v > b ? b : v);
  }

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

  function b64ToU8(s) {
    if (!s) return new Uint8Array(0);
    var bin = atob(s);
    var n = bin.length;
    var out = new Uint8Array(n);
    for (var i = 0; i < n; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /* 能量 0..255 -> 颜色查找表：深蓝(低) → 蓝 → 青 → 黄 → 亮白(高) */
  var LUT = (function () {
    var stops = [
      [0.00, 8, 16, 48],
      [0.22, 16, 44, 110],
      [0.45, 32, 108, 190],
      [0.65, 90, 180, 220],
      [0.82, 240, 208, 70],
      [1.00, 255, 252, 230]
    ];
    var t = new Uint8Array(256 * 3);
    for (var v = 0; v < 256; v++) {
      var x = v / 255;
      var done = false;
      for (var i = 1; i < stops.length && !done; i++) {
        if (x <= stops[i][0] || i === stops.length - 1) {
          var a = stops[i - 1];
          var b = stops[i];
          var span = (b[0] - a[0]) || 1;
          var k = clamp((x - a[0]) / span, 0, 1);
          t[v * 3] = Math.round(a[1] + (b[1] - a[1]) * k);
          t[v * 3 + 1] = Math.round(a[2] + (b[2] - a[2]) * k);
          t[v * 3 + 2] = Math.round(a[3] + (b[3] - a[3]) * k);
          done = true;
        }
      }
    }
    return t;
  })();

  /* base64 uint8 频谱 -> 离屏 canvas（逐像素着色，高频在上） */
  function buildSpectrumImage(sp) {
    var cols = Math.max(1, sp.cols | 0);
    var rows = Math.max(1, sp.rows | 0);
    var data = b64ToU8(sp.data || '');
    var cv = document.createElement('canvas');
    cv.width = cols;
    cv.height = rows;
    var g = cv.getContext('2d');
    var img = g.createImageData(cols, rows);
    var d = img.data;
    for (var y = 0; y < rows; y++) {
      var bin = SPECTRUM_FLIP_Y ? (rows - 1 - y) : y;
      var dstBase = y * cols;
      for (var x = 0; x < cols; x++) {
        var v = SPECTRUM_FRAME_MAJOR ? (data[x * rows + bin] || 0) : (data[bin * cols + x] || 0);
        var o = (dstBase + x) * 4;
        d[o] = LUT[v * 3];
        d[o + 1] = LUT[v * 3 + 1];
        d[o + 2] = LUT[v * 3 + 2];
        d[o + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    return { cols: cols, rows: rows, img: cv, duration_ms: sp.duration_ms || 0, hop_ms: sp.hop_ms || 0 };
  }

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

  function cssNum(ms) {
    return (Math.round(ms) / 1000).toFixed(2) + 's';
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
      if (!self.drag) { self.cv.style.cursor = 'default'; }
    });
    window.addEventListener('mousemove', this._winMove);
    window.addEventListener('mouseup', this._winUp);

    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(function () { self.resize(); });
      this.ro.observe(this.cv.parentElement || this.cv);
    }
    window.addEventListener('resize', function () { self.resize(); });
    this.resize();
  };

  WaveView.prototype.resize = function () {
    var rect = this.cv.getBoundingClientRect();
    var dpr = window.devicePixelRatio || 1;
    var w = Math.max(1, Math.round(rect.width));
    var h = Math.max(1, Math.round(rect.height));
    this.dpr = dpr;
    this.w = w;
    this.h = h;
    var pw = Math.round(w * dpr);
    var ph = Math.round(h * dpr);
    if (this.cv.width !== pw || this.cv.height !== ph) {
      this.cv.width = pw;
      this.cv.height = ph;
    }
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

  WaveView.prototype.zoomBy = function (factor) {
    this.zoomAt(factor, this.w / 2);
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
    var r = this.cv.getBoundingClientRect();
    return e.clientX - r.left;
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
    if (this.host.getMode() === 'spectrum') this.drawSpectrum();
    else this.drawWave();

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

  WaveView.prototype.drawSpectrum = function () {
    var sp = this.host.getSpectrum();
    if (!sp || !sp.img) return;
    var ctx = this.ctx;
    var dur = sp.duration_ms || this.host.getDurationMs() || 1;
    var top = RULER_H + 1;
    var h = this.h - top - 1;
    if (h <= 0) return;
    var t0 = clamp(this.viewStart / dur, 0, 1);
    var t1 = clamp(this.viewEnd() / dur, 0, 1);
    if (t1 <= t0) return;
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(sp.img, t0 * sp.cols, 0, Math.max(1, (t1 - t0) * sp.cols), sp.rows, 0, top, this.w, h);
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
    if (this.host.getMode() === 'spectrum') return;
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
    var hasData = this.host.getMode() === 'spectrum'
      ? !!this.host.getSpectrum()
      : !!(this.host.getPeaks() && this.host.getPeaks().points && this.host.getPeaks().points.length);
    if (hasData) return;
    var ctx = this.ctx;
    ctx.fillStyle = C.hint;
    ctx.font = '12px "Microsoft YaHei", -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(this.host.getMode() === 'spectrum' ? '频谱未加载' : '波形未加载', this.w / 2, this.h / 2);
    ctx.textAlign = 'left';
  };

  /* ---------------------------- 鼠标交互 ---------------------------- */

  /* 边界命中只查当前选中字（只有选中字的边界可拖）。
   * 紧贴字共享同一毫秒时（前字 end == 后字 start），归属当前选中字，避免被邻居抢走。 */
  WaveView.prototype.hitBoundary = function (x) {
    var cur = this.host.getCurrent();
    var line = this.host.getLines()[cur.line];
    if (!line || !line.words || !line.words.length) return null;
    if (cur.word < 0 || !line.words[cur.word]) return null;
    var wd = line.words[cur.word];
    var best = null;
    var pairs = [[wd.start_ms, 'start'], [wd.end_ms, 'end']];
    for (var p = 0; p < 2; p++) {
      var d = Math.abs(this.timeToX(pairs[p][0]) - x);
      if (d <= 5.5 && (!best || d < best.dist)) {
        best = { kind: pairs[p][1], word: cur.word, dist: d };
      }
    }
    return best;
  };

  WaveView.prototype.snapTime = function (t, hit) {
    var cur = this.host.getCurrent();
    var line = this.host.getLines()[cur.line];
    if (!line) return t;
    var th = 8 / this.pxPerMs;
    var best = t;
    var bestD = th;
    for (var k = 0; k < line.words.length; k++) {
      var wd = line.words[k];
      var vals = [wd.start_ms, wd.end_ms];
      for (var p = 0; p < 2; p++) {
        if (k === hit.word && ((p === 0 && hit.kind === 'start') || (p === 1 && hit.kind === 'end'))) continue;
        var d = Math.abs(vals[p] - t);
        if (d < bestD) { bestD = d; best = vals[p]; }
      }
    }
    return best;
  };

  WaveView.prototype.updateHover = function (e) {
    var hit = this.hitBoundary(this.localX(e));
    this.cv.style.cursor = hit ? 'ew-resize' : 'crosshair';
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
        /* 跨越自己的另一端时光标交换，拖拽继续控制同一根光标 */
        d.hit.kind = this.host.onSetWordBoundary(d.hit.kind, t, { noUndo: true }) || d.hit.kind;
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

  /* ============================= WordBar =============================
   * 字块条与波形共用同一根时间轴：x 一律取 view.timeToX（同一个 viewStartMs /
   * pxPerMs），不再按“当前行铺满整条宽度”自己算比例。视图缩放 / 平移 / 滚动条
   * 拖动 / resize 之后由 main.js 在 view.onViewChange 里调 draw() 跟着重画。
   * 整条只有一条横带：遍历所有行的所有字，只画与可见区间相交的块；
   * 当前行白底+边框，其它行灰一档，当前字再加强调色。 */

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
      if (hit) { self.cv.style.cursor = 'ew-resize'; return; }
      self.cv.style.cursor = self.wordAt(self.localX(e)) ? 'pointer' : 'default';
    });
    this.cv.addEventListener('mouseleave', function () {
      if (!self.drag) self.cv.style.cursor = 'default';
    });
    this.cv.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    this.cv.addEventListener('dblclick', function (e) { self.onDblClick(e); });
    if (typeof ResizeObserver !== 'undefined') {
      this.ro = new ResizeObserver(function () { self.resize(); });
      this.ro.observe(this.cv.parentElement || this.cv);
    }
    window.addEventListener('resize', function () { self.resize(); });
    this.resize();
  };

  WordBar.prototype.resize = function () {
    var rect = this.cv.getBoundingClientRect();
    var dpr = window.devicePixelRatio || 1;
    var w = Math.max(1, Math.round(rect.width));
    var h = Math.max(1, Math.round(rect.height));
    this.dpr = dpr;
    this.w = w;
    this.h = h;
    var pw = Math.round(w * dpr);
    var ph = Math.round(h * dpr);
    if (this.cv.width !== pw || this.cv.height !== ph) {
      this.cv.width = pw;
      this.cv.height = ph;
    }
    this.draw();
  };

  WordBar.prototype.localX = function (e) {
    var r = this.cv.getBoundingClientRect();
    return e.clientX - r.left;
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

  /* 边界命中只看当前选中字（同 WaveView：只有选中字的边界可拖） */
  WordBar.prototype.hitBoundary = function (x) {
    var cur = this.host.getCurrent();
    var line = (this.host.getLines() || [])[cur.line];
    if (!line || !line.words) return null;
    if (cur.word < 0 || !line.words[cur.word]) return null;
    var wd = line.words[cur.word];
    var best = null;
    var pairs = [[wd.start_ms, 'start'], [wd.end_ms, 'end']];
    for (var p = 0; p < 2; p++) {
      var d = Math.abs(this.timeToX(pairs[p][0]) - x);
      if (d <= 5.5 && (!best || d < best.dist)) {
        best = { kind: pairs[p][1], word: cur.word, dist: d, line: cur.line };
      }
    }
    return best;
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
    /* 跨越自己的另一端时光标交换，拖拽继续控制同一根光标 */
    d.kind = this.host.onEditWord(d.line, d.word, d.kind, t) || d.kind;
  };

  WordBar.prototype.endDrag = function () {
    var d = this.drag;
    this.drag = null;
    this.cv.style.cursor = 'pointer';
    if (d && !d.armed) this.host.onClickWord(d.line, d.word); /* 没拖 = 点击（toggle 选中） */
  };

  WaveView.buildSpectrumImage = buildSpectrumImage;
  window.WaveView = WaveView;
  window.WordBar = WordBar;
})();
