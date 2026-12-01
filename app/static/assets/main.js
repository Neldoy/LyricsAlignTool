/* main.js — 页面装配：行列表、字属性、撤销、播放、保存/导出、键盘
 * 依赖：api.js（window.Api）、wave.js（window.WaveView / window.WordBar） */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };

  var S = {
    projects: [],
    project: null,
    track: 0,
    durationMs: 0,
    peaks: null,
    spectrum: null,
    mode: 'wave',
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
    dirty: false
  };

  var UNDO_LIMIT = 60;
  var el = {};
  var view = null;
  var bar = null;
  var rafId = 0;
  var pendingRebuild = false;
  var toastTimer = 0;
  /* 字块条上正在就地编辑的字序号（-1 = 无） */
  var editingWord = -1;
  /* 已触发“首帧解码 seek”的视频 src：同一 src 只做一次，避免每次播放都 seek 干扰同步 */
  var videoPrimedSrc = '';

  /* ------------------------------ 工具 ------------------------------ */

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  function two(n) { return n < 10 ? '0' + n : String(n); }

  function fmtTime(ms) {
    var v = Math.max(0, Math.round(ms || 0));
    var m = Math.floor(v / 60000);
    var s = (v % 60000) / 1000;
    return two(m) + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
  }

  function fmtDur(ms) {
    return (Math.max(0, ms) / 1000).toFixed(2) + 's';
  }

  function toast(msg) {
    var t = $('toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'toast';
      t.className = 'toast';
      document.body.appendChild(t);
    }
    t.textContent = msg;
    t.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 1800);
  }

  function setStatus(msg, isErr, detail) {
    /* 顶栏空间有限：主文本保持短句，完整内容（含时间戳）放 title 里 */
    el.saveState.textContent = msg;
    el.saveState.title = detail || msg;
    el.saveState.classList.toggle('err', !!isErr);
    if (!isErr) el.saveState.classList.remove('dirty');
  }

  function markDirty() {
    S.dirty = true;
    el.saveState.textContent = '未保存修改';
    el.saveState.title = '有未保存的修改';
    el.saveState.classList.remove('err');
    el.saveState.classList.add('dirty');
  }

  /* ---------------------------- 模型工具 ---------------------------- */

  function normLine(raw) {
    var words = [];
    var src = (raw && raw.words) || [];
    for (var i = 0; i < src.length; i++) {
      var w = src[i] || {};
      var ch = w.char == null ? '' : String(w.char);
      if (!ch) continue;
      words.push({
        char: ch,
        start_ms: Math.round(Number(w.start_ms) || 0),
        end_ms: Math.round(Number(w.end_ms) || 0)
      });
    }
    var text = raw && raw.text != null ? String(raw.text) : '';
    if (!text) {
      var buf = '';
      for (var j = 0; j < words.length; j++) buf += words[j].char;
      text = buf;
    }
    var start = words.length ? words[0].start_ms : Math.round(Number(raw && raw.start_ms) || 0);
    var end = words.length ? words[0].end_ms : Math.round(Number(raw && raw.end_ms) || 0);
    for (var k = 0; k < words.length; k++) {
      if (words[k].start_ms < start) start = words[k].start_ms;
      if (words[k].end_ms > end) end = words[k].end_ms;
    }
    /* 只有行文本、没有逐字数据时，按行起止均分出字块，保证可编辑 */
    if (!words.length && text) {
      var chars = Array.from(text.replace(/\s+/g, ''));
      if (chars.length) {
        var s0 = start;
        var e0 = end > start ? end : start + chars.length * 200;
        var step = (e0 - s0) / chars.length;
        for (var n = 0; n < chars.length; n++) {
          words.push({
            char: chars[n],
            start_ms: Math.round(s0 + n * step),
            end_ms: Math.round(s0 + (n + 1) * step)
          });
        }
        text = chars.join('');
        start = words[0].start_ms;
        end = words[words.length - 1].end_ms;
      }
    }
    return { start_ms: start, end_ms: end, text: text, words: words };
  }

  function recomputeLine(l) {
    if (!l.words || !l.words.length) return l;
    var minS = l.words[0].start_ms;
    var maxE = l.words[0].end_ms;
    var text = '';
    for (var i = 0; i < l.words.length; i++) {
      var w = l.words[i];
      if (w.start_ms < minS) minS = w.start_ms;
      if (w.end_ms > maxE) maxE = w.end_ms;
      text += w.char;
    }
    l.start_ms = minS;
    l.end_ms = maxE;
    if (text) l.text = text;
    return l;
  }

  /* 文本编辑后的行重拼（DESIGN §4.5）：text=逐字拼接，start=首字 start，end=末字 end。
   * 与 recomputeLine 的区别：这里严格取首/末字，而不是全行最小/最大，语义更直白。 */
  function reflowLine(l) {
    if (!l) return l;
    if (!l.words || !l.words.length) { l.text = ''; return l; }
    var buf = '';
    for (var i = 0; i < l.words.length; i++) buf += l.words[i].char;
    l.text = buf;
    l.start_ms = l.words[0].start_ms;
    l.end_ms = l.words[l.words.length - 1].end_ms;
    return l;
  }

  function curLine() {
    return S.curLine >= 0 && S.curLine < S.lines.length ? S.lines[S.curLine] : null;
  }

  function curWord() {
    var l = curLine();
    if (!l || !l.words || !l.words.length) return null;
    if (S.curWord < 0) return null; /* -1 = 未选中任何字（导航态） */
    return l.words[clamp(S.curWord, 0, l.words.length - 1)] || null;
  }

  function lineQuality(l) {
    var level = 'ok';
    var reasons = [];
    if (!l.words || !l.words.length) {
      if (l.end_ms <= l.start_ms) { level = 'error'; reasons.push('行时长 ≤ 0'); }
      return { level: level, reasons: reasons };
    }
    if (l.end_ms <= l.start_ms) { level = 'error'; reasons.push('行 end ≤ start'); }
    else if (l.end_ms - l.start_ms < 500) { level = 'warn'; reasons.push('行时长 < 500ms'); }
    for (var i = 0; i < l.words.length; i++) {
      var w = l.words[i];
      if (w.end_ms <= w.start_ms) { level = 'error'; reasons.push('第' + (i + 1) + '字 end ≤ start'); }
      if (S.durationMs && (w.start_ms < 0 || w.end_ms > S.durationMs)) {
        if (level !== 'error') level = 'warn';
        if (reasons.indexOf('时间越界') < 0) reasons.push('时间越界');
      }
      if (i > 0 && w.start_ms < l.words[i - 1].end_ms) {
        if (level !== 'error') level = 'warn';
        if (reasons.indexOf('字重叠') < 0) reasons.push('字重叠');
      }
    }
    return { level: level, reasons: reasons };
  }

  /* ------------------------------ 渲染 ------------------------------ */

  function refresh(rebuild) {
    if (rebuild) renderList();
    renderPanel();
    if (view) view.draw();
    if (bar) bar.draw();
  }

  function scheduleRefresh(rebuild) {
    pendingRebuild = pendingRebuild || !!rebuild;
    if (rafId) return;
    rafId = requestAnimationFrame(function () {
      rafId = 0;
      var rb = pendingRebuild;
      pendingRebuild = false;
      refresh(rb);
    });
  }

  function renderList() {
    var n = S.lines.length;
    var i;
    if (!n) {
      var empty = document.createElement('div');
      empty.className = 'line-empty';
      empty.textContent = '暂无歌词行';
      el.lineList.replaceChildren(empty);
      el.lineCount.textContent = '0 行';
      return;
    }
    /* 行数不变时原地更新，不重建节点：否则单击选中会替换 DOM，
     * 双击的第二下落在新节点上，浏览器就不再派发 dblclick（双击改整行文本会失效）。 */
    var rows = el.lineList.querySelectorAll('.line-item');
    if (rows.length !== n) {
      var frag = document.createDocumentFragment();
      for (i = 0; i < n; i++) {
        var row = document.createElement('div');
        row.className = 'line-item';
        row.setAttribute('data-i', String(i));
        var no = document.createElement('span');
        no.className = 'li-no';
        var tx = document.createElement('span');
        tx.className = 'li-text';
        var du = document.createElement('span');
        du.className = 'li-dur';
        row.appendChild(no);
        row.appendChild(tx);
        row.appendChild(du);
        frag.appendChild(row);
      }
      el.lineList.replaceChildren(frag);
      rows = el.lineList.querySelectorAll('.line-item');
    }
    for (i = 0; i < n; i++) {
      var l = S.lines[i];
      var q = lineQuality(l);
      var elRow = rows[i];
      var cls = 'line-item';
      if (i === S.curLine) cls += ' active';
      if (q.level === 'error') cls += ' bad';
      else if (q.level === 'warn') cls += ' warn';
      if (elRow.className !== cls) elRow.className = cls;
      if (q.reasons.length) elRow.title = q.reasons.join('；');
      else if (elRow.title) elRow.title = '';
      elRow.children[0].textContent = String(i + 1);
      elRow.children[1].textContent = l.text || '';
      elRow.children[2].textContent = fmtDur(l.end_ms - l.start_ms);
    }
    el.lineCount.textContent = n + ' 行';
    var active = el.lineList.querySelector('.line-item.active');
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest' });
  }

  function renderPanel() {
    var l = curLine();
    var w = curWord();
    el.wChar.textContent = w ? w.char : '—';
    el.wDur.textContent = w ? (w.end_ms - w.start_ms) + ' ms' : '';
    if (document.activeElement !== el.wStart) el.wStart.value = w ? String(w.start_ms) : '';
    if (document.activeElement !== el.wEnd) el.wEnd.value = w ? String(w.end_ms) : '';
    if (document.activeElement !== el.wEdit) el.wEdit.value = w ? w.char : '';
    el.wEdit.disabled = !w;
    if (document.activeElement !== el.lineText) el.lineText.value = l ? (l.text || '') : '';
    el.lineText.disabled = !l;
    el.btnApplyText.disabled = !l;
    el.lineTimeInfo.textContent = l
      ? fmtTime(l.start_ms) + ' → ' + fmtTime(l.end_ms) + ' · ' + fmtDur(l.end_ms - l.start_ms)
      : '';
    var editBtns = [el.btnInsertWord, el.btnDeleteWord, el.btnSplitLine, el.btnMergeNext, el.btnMergePrev];
    for (var i = 0; i < editBtns.length; i++) if (editBtns[i]) editBtns[i].disabled = !w;
  }

  /* ------------------------------ 撤销 ------------------------------ */

  function snapshot() {
    return {
      lines: JSON.parse(JSON.stringify(S.lines)),
      curLine: S.curLine,
      curWord: S.curWord
    };
  }

  function pushUndo() {
    S.undo.push(snapshot());
    if (S.undo.length > UNDO_LIMIT) S.undo.shift();
    S.redo.length = 0;
    markDirty();
  }

  function restore(s) {
    closeWordEditor();
    S.lines = s.lines;
    S.curLine = s.curLine;
    S.curWord = s.curWord;
    markDirty();
    refresh(true);
    /* 撤销/重做会换掉整份数据，右栏输入框若还停在旧值上必须同步回来 */
    var w = curWord();
    if (el.wEdit && document.activeElement !== el.wEdit) el.wEdit.value = w ? w.char : '';
  }

  function undo() {
    if (!S.undo.length) { toast('没有可撤销的操作'); return; }
    S.redo.push(snapshot());
    restore(S.undo.pop());
    toast('已撤销');
  }

  function redo() {
    if (!S.redo.length) { toast('没有可重做的操作'); return; }
    S.undo.push(snapshot());
    restore(S.redo.pop());
    toast('已重做');
  }

  /* --------------------------- 时间编辑 --------------------------- */

  /* 所有起止时间修改（拖边界/点按/输入框/键盘/播放头）的唯一入口。
   * 贴合：start 不得进入前字（至少 prev.end+1），end 不得进入后字（至多 next.start-1）；
   * 交换：start 滑过自己的 end（或 end 滑过 start）时两根光标互换身份，永远保持 start ≤ end。
   * 返回编辑后被拖光标的新身份（'start'/'end'），拖拽手势据此在跨越后继续控制同一根光标。 */
  function editWordAt(idx, kind, ms, opts) {
    /* opts.line：字块条上点到别的行时由调用方指定目标行，缺省仍是当前行 */
    var l = (opts && opts.line != null) ? S.lines[opts.line] : curLine();
    if (!l || !l.words || !l.words[idx]) return kind;
    if (!opts || !opts.noUndo) pushUndo();
    var v = Math.round(ms);
    v = clamp(v, 0, S.durationMs || v);
    var w = l.words[idx];
    var prev = idx > 0 ? l.words[idx - 1] : null;
    var next = idx < l.words.length - 1 ? l.words[idx + 1] : null;
    if (kind === 'start') {
      if (prev && v < prev.end_ms + 1) v = prev.end_ms + 1;
      if (v > w.end_ms) {
        var oldEnd = w.end_ms;
        var upper = next ? next.start_ms - 1 : Infinity;
        if (upper > oldEnd) {
          /* 起点滑过终点：两光标交换，被拖光标变成 end，最多贴到后字 start-1 */
          w.start_ms = oldEnd;
          w.end_ms = Math.min(v, upper);
          kind = 'end';
        }
        /* 放不下（后字紧贴/重叠）：不动，宁可拖不动也不压到邻字 */
      } else {
        w.start_ms = v;
      }
    } else {
      if (next && v > next.start_ms - 1) v = next.start_ms - 1;
      if (v < w.start_ms) {
        var oldStart = w.start_ms;
        var lower = prev ? prev.end_ms + 1 : -Infinity;
        if (lower < oldStart) {
          /* 终点滑过起点：两光标交换，被拖光标变成 start，最多贴到前字 end+1 */
          w.start_ms = Math.max(v, lower);
          w.end_ms = oldStart;
          kind = 'start';
        }
        /* 放不下（前字紧贴/重叠）：不动 */
      } else {
        w.end_ms = v;
      }
    }
    recomputeLine(l);
    markDirty();
    scheduleRefresh(false);
    return kind;
  }

  function shiftLine(delta, opts) {
    var l = curLine();
    if (!l || !l.words || !l.words.length) return;
    if (!opts || !opts.noUndo) pushUndo();
    var minStart = l.words[0].start_ms;
    for (var i = 1; i < l.words.length; i++) {
      if (l.words[i].start_ms < minStart) minStart = l.words[i].start_ms;
    }
    var d = Math.round(delta);
    if (minStart + d < 0) d = -minStart;
    if (!d) return;
    for (var k = 0; k < l.words.length; k++) {
      l.words[k].start_ms += d;
      l.words[k].end_ms += d;
    }
    recomputeLine(l);
    markDirty();
    scheduleRefresh(false);
  }

  function nudgeWord(kind, delta) {
    var w = curWord();
    if (!w) return;
    editWordAt(S.curWord, kind, (kind === 'start' ? w.start_ms : w.end_ms) + delta);
  }

  function setCurrent(line, word, opts) {
    if (!S.lines.length) return;
    line = clamp(line, 0, S.lines.length - 1);
    var l = S.lines[line];
    var maxW = l.words && l.words.length ? l.words.length - 1 : 0;
    S.curLine = line;
    S.curWord = clamp(word || 0, 0, maxW);
    if (opts && opts.seek) {
      var w = l.words && l.words[S.curWord];
      seekTo(w ? w.start_ms : l.start_ms, true);
    }
    refresh(true);
  }

  function stepWord(dir) {
    if (!S.lines.length) return;
    var l = S.lines[S.curLine];
    var n = l.words ? l.words.length : 0;
    var line = S.curLine;
    var word = S.curWord;
    if (word < 0) word = 0; /* 未选中时走字从本行首字开始 */
    if (dir > 0) {
      if (word < n - 1) word++;
      else if (line < S.lines.length - 1) { line++; word = 0; }
    } else {
      if (word > 0) word--;
      else if (line > 0) {
        line--;
        var prev = S.lines[line].words || [];
        word = Math.max(0, prev.length - 1);
      }
    }
    setCurrent(line, word, { seek: true });
  }

  function gotoLine(line) {
    if (!S.lines.length) return;
    setCurrent(clamp(line, 0, S.lines.length - 1), 0, { seek: true });
  }

  /* ------------------------ 文本编辑（DESIGN §4.5） ------------------------ */

  /* 所有文本类编辑（改字/改整行/插/删/拆/并）都走 commitEdit：
   * 快照 → 变更 → 清理空行 → 重拼行 → 入撤销栈 → 重绘。 */
  function commitEdit(mutate) {
    if (!S.lines.length) return false;
    var before = snapshot();
    var plan = mutate();
    if (!plan) { refresh(true); return false; }
    var i;
    var removed = 0;
    for (i = S.lines.length - 1; i >= 0; i--) {
      var ln = S.lines[i];
      if (!ln.words || !ln.words.length) {
        S.lines.splice(i, 1);
        if (i < plan.line) removed++;
      }
    }
    for (i = 0; i < S.lines.length; i++) reflowLine(S.lines[i]);
    if (!S.lines.length) {
      S.curLine = -1;
      S.curWord = 0;
    } else {
      S.curLine = clamp(plan.line - removed, 0, S.lines.length - 1);
      S.curWord = clamp(plan.word, 0, Math.max(0, S.lines[S.curLine].words.length - 1));
    }
    S.undo.push(before);
    if (S.undo.length > UNDO_LIMIT) S.undo.shift();
    S.redo.length = 0;
    markDirty();
    refresh(true);
    return true;
  }

  /* 改字：1 个字 = 原位替换（时间完全不动）；N>1 = 拆成 N 个字，只在自身区间内均分 */
  function opReplaceWord(idx, chars) {
    var l = curLine();
    if (!l || !l.words || !l.words[idx] || !chars || !chars.length) return null;
    var w = l.words[idx];
    if (chars.length === 1) {
      if (w.char === chars[0]) return null;
      w.char = chars[0];
    } else {
      var s = w.start_ms;
      var e = w.end_ms;
      var n = chars.length;
      var arr = [];
      for (var i = 0; i < n; i++) {
        arr.push({
          char: chars[i],
          start_ms: Math.round(s + (e - s) * i / n),
          end_ms: Math.round(s + (e - s) * (i + 1) / n)
        });
      }
      arr[0].start_ms = s;
      arr[n - 1].end_ms = e;
      l.words.splice.apply(l.words, [idx, 1].concat(arr));
    }
    return { line: S.curLine, word: idx };
  }

  /* 字数不同时的对齐：保留公共前缀/后缀的逐字时间，只有中间被替换的那段在
   * 自己原有的时间区间内重新均分；纯插入时把新字放进原间隙（无间隙 => 0 时长）。 */
  function realignWords(old, chars) {
    var p = 0;
    while (p < old.length && p < chars.length && old[p].char === chars[p]) p++;
    var s = 0;
    while (s < old.length - p && s < chars.length - p &&
      old[old.length - 1 - s].char === chars[chars.length - 1 - s]) s++;
    var out = old.slice(0, p);
    var oldMid = old.slice(p, old.length - s);
    var newMid = chars.slice(p, chars.length - s);
    var q, t0, t1;
    if (!newMid.length) {
      /* 纯删除：中间段直接消失，前后时间不动 */
    } else if (!oldMid.length) {
      /* 纯插入：挤进“前字 end ~ 后字 start”这段空隙 */
      t0 = p > 0 ? old[p - 1].end_ms : (old.length ? old[0].start_ms : 0);
      t1 = p < old.length ? old[p].start_ms : t0;
      if (t1 < t0) t1 = t0;
      var gstep = (t1 - t0) / newMid.length;
      for (q = 0; q < newMid.length; q++) {
        out.push({
          char: newMid[q],
          start_ms: Math.round(t0 + gstep * q),
          end_ms: Math.round(t0 + gstep * (q + 1))
        });
      }
    } else {
      t0 = oldMid[0].start_ms;
      t1 = oldMid[oldMid.length - 1].end_ms;
      var mstep = (t1 - t0) / newMid.length;
      for (q = 0; q < newMid.length; q++) {
        out.push({
          char: newMid[q],
          start_ms: Math.round(t0 + mstep * q),
          end_ms: Math.round(t0 + mstep * (q + 1))
        });
      }
      out[out.length - 1].end_ms = t1;
    }
    for (q = old.length - s; q < old.length; q++) out.push(old[q]);
    return out;
  }

  /* 改整行：字数相同 => 按位替换，时间逐字保留；字数不同 => realignWords */
  function opSetLineText(text) {
    var l = curLine();
    if (!l || !l.words || !l.words.length) return null;
    var chars = Array.from(String(text == null ? '' : text).replace(/\s+/g, ''));
    if (!chars.length) return null;
    var old = l.words;
    var i;
    if (old.length === chars.length) {
      var changed = false;
      for (i = 0; i < chars.length; i++) if (old[i].char !== chars[i]) changed = true;
      if (!changed) return null;
      for (i = 0; i < chars.length; i++) old[i].char = chars[i];
    } else {
      l.words = realignWords(old, chars);
      if (!l.words.length) return null;
    }
    return { line: S.curLine, word: Math.min(S.curWord, l.words.length - 1) };
  }

  /* 插字：在当前字之前插入占位字。
   * 前面空隙 ≥50ms：新字填满整个空隙；
   * 空隙 <50ms（含拖动贴合的 end+1 状态）或行首：空隙连同当前字前 40% 一起给新字，
   * 当前字保留后 60%。50ms 以下单独成字没有意义，视为紧贴。 */
  function opInsertWord(idx) {
    var l = curLine();
    if (!l || !l.words || !l.words.length) return null;
    idx = clamp(idx, 0, l.words.length);
    var prev = idx > 0 ? l.words[idx - 1] : null;
    var cur = l.words[idx] || null;
    var w;
    if (cur && prev && cur.start_ms - prev.end_ms >= 50) {
      w = { char: '·', start_ms: prev.end_ms, end_ms: cur.start_ms };
    } else if (cur) {
      var cut = Math.round(cur.start_ms + (cur.end_ms - cur.start_ms) * 0.4);
      w = { char: '·', start_ms: prev ? prev.end_ms : cur.start_ms, end_ms: cut };
      cur.start_ms = cut + 1; /* 与相邻字至少留 1ms 贴合间隙 */
    } else {
      var t = prev ? prev.end_ms : l.start_ms;
      w = { char: '·', start_ms: t, end_ms: t };
    }
    l.words.splice(idx, 0, w);
    return { line: S.curLine, word: idx };
  }

  /* 删字：删掉当前字；只剩这一个字时整行一起删（commitEdit 清理空行） */
  function opDeleteWord(idx) {
    var l = curLine();
    if (!l || !l.words || !l.words[idx]) return null;
    l.words.splice(idx, 1);
    return { line: S.curLine, word: Math.max(0, Math.min(idx, l.words.length - 1)) };
  }

  /* 从当前字拆行：原行留前段，新的下一行从当前字开始 */
  function opSplitLine(idx) {
    var l = curLine();
    if (!l || !l.words || !l.words.length) return null;
    if (idx <= 0 || idx >= l.words.length) return null;
    var tail = l.words.splice(idx);
    var nl = {
      start_ms: tail[0].start_ms,
      end_ms: tail[tail.length - 1].end_ms,
      text: '',
      words: tail
    };
    reflowLine(l);
    reflowLine(nl);
    S.lines.splice(S.curLine + 1, 0, nl);
    return { line: S.curLine + 1, word: 0 };
  }

  function opMergeNext() {
    var l = curLine();
    if (!l || !l.words || !l.words.length) return null;
    if (S.curLine >= S.lines.length - 1) return null;
    var nx = S.lines[S.curLine + 1];
    var at = l.words.length;
    l.words = l.words.concat((nx && nx.words) || []);
    S.lines.splice(S.curLine + 1, 1);
    return { line: S.curLine, word: at };
  }

  function opMergePrev() {
    var l = curLine();
    if (!l || S.curLine <= 0) return null;
    var pv = S.lines[S.curLine - 1];
    if (!pv) return null;
    var at = pv.words ? pv.words.length : 0;
    pv.words = (pv.words || []).concat(l.words || []);
    S.lines.splice(S.curLine, 1);
    return { line: S.curLine - 1, word: at };
  }

  var PLACEHOLDER_CHAR = '·';

  function isPlaceholder(w) {
    return !!w && w.char === PLACEHOLDER_CHAR;
  }

  /* 输入 1 个字 = 替换；N>1 = 拆字；空 = 删除该字（等价于删字操作） */
  function editWordText(idx, chars) {
    if (!chars || !chars.length) {
      commitEdit(function () { return opDeleteWord(idx); });
      toast('已删除该字');
      return;
    }
    commitEdit(function () { return opReplaceWord(idx, chars); });
  }

  function applyLineText() {
    var l = curLine();
    if (!l) return;
    var chars = Array.from(String(el.lineText.value || '').replace(/\s+/g, ''));
    if (!chars.length) { toast('行文本为空'); return; }
    if (commitEdit(function () { return opSetLineText(chars.join('')); })) {
      toast('已应用行文本（保留原有时间）');
    } else {
      renderPanel();
    }
  }

  function insertWord() {
    if (S.curWord < 0) { toast('先选中一个字再插字'); return; }
    if (!commitEdit(function () { return opInsertWord(S.curWord); })) toast('无法插字');
  }

  function deleteWord() {
    if (!commitEdit(function () { return opDeleteWord(S.curWord); })) toast('无法删字');
  }

  function splitLine() {
    if (!commitEdit(function () { return opSplitLine(S.curWord); })) {
      toast(S.curWord <= 0 ? '本行首字无法拆行（会把整行拆空）' : '无法拆行');
    }
  }

  function mergeNextLine() {
    if (!commitEdit(opMergeNext)) toast('没有下一行可并入');
  }

  function mergePrevLine() {
    if (!commitEdit(opMergePrev)) toast('没有上一行可并入');
  }

  /* 当前字就地改字（#wEdit / Enter）：值 = 当前字，空值 = 删除 */
  function applyWordEditBox() {
    var w = curWord();
    if (!w) return;
    var chars = Array.from(String(el.wEdit.value || '').replace(/\s+/g, ''));
    editWordText(S.curWord, chars);
  }

  /* ---------------------- 字块条就地改字（双击） ---------------------- */

  function openWordEditor(line, word, rect) {
    var l = S.lines[line];
    if (!l || !l.words || !l.words[word] || !rect) return;
    S.curLine = line;
    S.curWord = word;
    renderPanel();
    if (bar) bar.draw();
    var inp = el.wordEdit;
    inp.value = l.words[word].char === PLACEHOLDER_CHAR ? '' : l.words[word].char;
    inp.style.left = Math.max(0, Math.round(rect.x)) + 'px';
    inp.style.top = Math.round(rect.y) + 'px';
    inp.style.width = Math.max(38, Math.round(rect.w)) + 'px';
    inp.style.height = Math.round(rect.h) + 'px';
    inp.hidden = false;
    editingWord = word;
    requestAnimationFrame(function () {
      inp.focus();
      inp.select();
    });
  }

  function closeWordEditor() {
    editingWord = -1;
    if (el.wordEdit) el.wordEdit.hidden = true;
  }

  function submitWordEditor() {
    if (editingWord < 0) return;
    var idx = editingWord;
    var chars = Array.from(String(el.wordEdit.value || '').replace(/\s+/g, ''));
    closeWordEditor();
    editWordText(idx, chars);
  }

  function cancelWordEditor() {
    closeWordEditor();
    renderPanel();
    if (bar) bar.draw();
  }

  /* ------------------------------ 缩放 ------------------------------ */

  function zoomToLine() {
    var l = curLine();
    if (!l || !view) return;
    view.zoomToRange(l.start_ms - 300, l.end_ms + 300);
  }

  /* ---------------------------- 横向滚动条 ---------------------------- */

  function fmtClock(ms) {
    var v = Math.max(0, Math.round(ms || 0));
    var m = Math.floor(v / 60000);
    var s = (v % 60000) / 1000;
    return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
  }

  /* 滑块几何：left = viewStart / dur，宽 = 可见跨度 / dur；最小 24px 便于深处抓取 */
  function updateScroll() {
    var track = el.waveScroll;
    var thumb = el.waveScrollThumb;
    if (!track || !thumb) return;
    var dur = S.durationMs;
    var trackW = track.clientWidth;
    if (!view || !dur || !trackW || !view.w) {
      track.style.visibility = 'hidden';
      return;
    }
    track.style.visibility = 'visible';
    var span = Math.min(view.w / view.pxPerMs, dur);
    var start = clamp(view.viewStart, 0, dur);
    var w = Math.min(trackW, Math.max(24, span / dur * trackW));
    var left = start / dur * trackW;
    if (left + w > trackW) left = Math.max(0, trackW - w);
    thumb.style.left = left.toFixed(1) + 'px';
    thumb.style.width = w.toFixed(1) + 'px';
    track.title = fmtClock(start) + ' – ' + fmtClock(start + span) + ' / ' + fmtClock(dur);
  }

  function bindScroll() {
    var track = el.waveScroll;
    var thumb = el.waveScrollThumb;
    if (!track || !thumb) return;
    var drag = null;

    function trackW() { return track.clientWidth || 1; }

    /* 拖滑块：跨度不变，只改 viewStart；像素→时间按整条轨道宽换算 */
    thumb.addEventListener('mousedown', function (e) {
      if (e.button !== 0 || !view || !S.durationMs) return;
      e.preventDefault();
      e.stopPropagation();
      drag = { startX: e.clientX, startView: view.viewStart };
      track.classList.add('dragging');
      document.body.style.cursor = 'grabbing';
    });

    /* 点轨道空白：该处居中，夹在 [0, dur-span]（setViewStart 内部已夹） */
    track.addEventListener('mousedown', function (e) {
      if (e.button !== 0 || !view || !S.durationMs) return;
      e.preventDefault();
      var rect = track.getBoundingClientRect();
      var t = (e.clientX - rect.left) / trackW() * S.durationMs;
      var span = view.w / view.pxPerMs;
      view.setViewStart(t - span / 2);
    });

    /* 滑块上滚轮：横向平移（向上/向左 = 左移），方便触控板 */
    track.addEventListener('wheel', function (e) {
      if (!view || !S.durationMs) return;
      e.preventDefault();
      var d = e.deltaY !== 0 ? e.deltaY : e.deltaX;
      view.panBy(-d);
    }, { passive: false });

    window.addEventListener('mousemove', function (e) {
      if (!drag || !view) return;
      var dx = e.clientX - drag.startX;
      view.setViewStart(drag.startView + dx / trackW() * S.durationMs);
    });

    window.addEventListener('mouseup', function () {
      if (!drag) return;
      drag = null;
      track.classList.remove('dragging');
      document.body.style.cursor = '';
    });
  }

  /* ------------------------------ 全局偏移 ------------------------------ */

  function applyOffset() {
    var val = parseInt(el.offsetInput.value, 10);
    if (!isFinite(val)) { el.offsetInput.value = String(S.offsetApplied); return; }
    var delta = val - S.offsetApplied;
    if (!delta) return;
    pushUndo();
    for (var i = 0; i < S.lines.length; i++) {
      var l = S.lines[i];
      for (var k = 0; k < l.words.length; k++) {
        l.words[k].start_ms += delta;
        l.words[k].end_ms += delta;
      }
      recomputeLine(l);
    }
    S.meta.offset_ms = val;
    S.offsetApplied = val;
    refresh(true);
    toast('全局偏移 ' + (delta > 0 ? '+' : '') + delta + 'ms');
  }

  /* ---------------------------- 播放控制 ---------------------------- */

  function seekTo(ms, seekAudio) {
    var v = Math.round(ms);
    if (S.durationMs) v = clamp(v, 0, S.durationMs);
    else if (v < 0) v = 0;
    S.playhead = v;
    if (seekAudio) {
      var a = el.player;
      if (a.getAttribute('src')) {
        try { a.currentTime = v / 1000; } catch (e) { /* 未加载完成时忽略 */ }
      }
    }
    el.timeCur.textContent = fmtTime(v);
    if (view) view.setPlayhead(v);
    if (bar) bar.draw();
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
    if (view) view.setPlayhead(S.playhead);
    if (bar) bar.draw();
    syncVideo(false);
  }

  function togglePlay() {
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

  function playLine() {
    var l = curLine();
    if (!l) return;
    playRange(l.start_ms, l.end_ms);
  }

  function preview(q) {
    var l = curLine();
    var w = curWord();
    if (!l || !w) return;
    if (q === 'Q') playRange(w.start_ms - 500, w.start_ms);
    else if (q === 'W') playRange(w.end_ms, w.end_ms + 500);
    else if (q === 'E') playRange(l.start_ms, l.start_ms + 500);
    else if (q === 'D') playRange(l.end_ms - 500, l.end_ms);
  }

  function setLoopChip() {
    if (S.selection) {
      el.loopChip.textContent = '循环 ' + fmtTime(S.selection.a) + ' – ' + fmtTime(S.selection.b);
      el.loopChip.classList.add('on');
    } else {
      el.loopChip.textContent = '';
      el.loopChip.classList.remove('on');
    }
  }

  function setSelection(a, b) {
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
    if (view) view.draw();
    /* 选区循环：从选区起点开播，到 b 后由 loop() 回绕到 a，不暂停 */
    var p = el.player;
    if (p.getAttribute('src')) {
      try { p.currentTime = lo / 1000; } catch (e) { /* ignore */ }
      var pr = p.play();
      if (pr && pr.catch) pr.catch(function (e) { toast('播放失败：' + e.message); });
      seekTo(lo, false);
    }
  }

  function loop() {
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

  function waitDuration() {
    if (S.durationMs) return Promise.resolve(S.durationMs);
    return new Promise(function (resolve) {
      var started = Date.now();
      var done = false;
      function finish(v) {
        if (done) return;
        done = true;
        resolve(Math.round(v) || 0);
      }
      function check() {
        if (done) return;
        if (S.durationMs) { finish(S.durationMs); return; }
        var a = el.player;
        if (a.duration && isFinite(a.duration)) { finish(a.duration * 1000); return; }
        if (Date.now() - started > 10000) { finish(0); return; }
        setTimeout(check, 200);
      }
      check();
    });
  }

  function buildTracks(tracks) {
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
  }

  function loadPeaks(track) {
    if (!S.project) return Promise.resolve();
    var id = S.project.id;
    return Api.peaks(id, track).then(function (pk) {
      if (!pk || S.track !== track) return;
      S.peaks = { points: pk.points || [], duration_ms: pk.duration_ms || 0 };
      if (!S.durationMs && pk.duration_ms) {
        S.durationMs = pk.duration_ms;
        el.timeTotal.textContent = fmtTime(S.durationMs);
      }
      if (view) view.fit();
    }).catch(function (e) {
      setStatus('波形加载失败：' + e.message, true);
    });
  }

  function ensureSpectrum() {
    if (!S.project) return Promise.resolve();
    if (S.spectrum && S.spectrum.track === S.track) return Promise.resolve();
    var id = S.project.id;
    var track = S.track;
    setStatus('频谱加载中…');
    return Api.spectrum(id, track).then(function (sp) {
      if (S.track !== track) return;
      var img = WaveView.buildSpectrumImage(sp);
      img.track = track;
      S.spectrum = img;
      if (!S.durationMs && sp.duration_ms) {
        S.durationMs = sp.duration_ms;
        el.timeTotal.textContent = fmtTime(S.durationMs);
        if (view) view.fit();
      }
      setStatus('就绪');
      if (view) view.draw();
    }).catch(function (e) {
      setStatus('频谱加载失败：' + e.message, true);
      S.mode = 'wave';
      el.btnMode.textContent = '波形';
      if (view) view.draw();
    });
  }

  function applyLyrics(res) {
    res = res || {};
    closeWordEditor();
    S.meta = Object.assign({ title: '', artist: '', offset_ms: 0 }, res.meta || {});
    S.offsetApplied = Number(S.meta.offset_ms) || 0;
    el.offsetInput.value = String(S.offsetApplied);
    var list = res.lines || [];
    S.lines = [];
    for (var i = 0; i < list.length; i++) S.lines.push(normLine(list[i]));
    S.curLine = S.lines.length ? 0 : -1;
    S.curWord = -1; /* 打开项目默认不选中字：点击波形只移播放轴 */
    S.selection = null;
    S.playRange = null;
    S.undo = [];
    S.redo = [];
    S.dirty = false;
    el.saveState.classList.remove('dirty', 'err');
    setLoopChip();
    refresh(true);
    if (view) view.fit();
    seekTo(S.lines.length ? S.lines[0].start_ms : 0, false);
  }

  function importRawText(text) {
    if (!S.project) return Promise.resolve();
    /* 时长拿不到就传 0，后端会自己读视频头兜底（契约 §2 import） */
    return waitDuration().then(function (dur) {
      setStatus('按音轨时长均分初稿…');
      return Api.importLyrics(S.project.id, text, dur || 0);
    }).then(function (res) {
      if (res && Array.isArray(res.lines) && res.lines.length) {
        applyLyrics(res); /* import 直接回已落盘 doc，省一次 GET */
        setStatus('就绪');
        toast('初稿已按音轨时长均分');
        return null;
      }
      return Api.lyrics(S.project.id).then(function (doc) {
        applyLyrics(doc);
        setStatus('就绪');
        toast('初稿已按音轨时长均分');
      });
    }).catch(function (e) {
      setStatus('导入初稿失败：' + e.message, true);
      toast('导入初稿失败：' + e.message);
    });
  }

  function loadLyrics() {
    if (!S.project) return Promise.resolve();
    var id = S.project.id;
    return Api.lyrics(id).then(function (res) {
      if ((!res.lines || !res.lines.length) && res.raw_text) {
        return importRawText(res.raw_text);
      }
      applyLyrics(res);
      setStatus('就绪');
      return null;
    }).catch(function (e) {
      setStatus('歌词加载失败：' + e.message, true);
    });
  }

  function selectProject(id) {
    var p = null;
    for (var i = 0; i < S.projects.length; i++) {
      if (S.projects[i].id === id) p = S.projects[i];
    }
    if (!p) return Promise.resolve();
    closeWordEditor();
    S.project = p;
    S.track = 0;
    S.durationMs = p.duration_ms || 0;
    S.peaks = null;
    S.spectrum = null;
    S.mode = 'wave';
    S.selection = null;
    S.playRange = null;
    S.lines = [];
    S.curLine = -1;
    S.curWord = -1;
    S.playhead = 0;
    S.undo = [];
    S.redo = [];
    S.dirty = false;
    el.projSel.value = p.id;
    el.btnMode.textContent = '波形';
    buildTracks(p.tracks);
    el.timeTotal.textContent = fmtTime(S.durationMs);
    el.timeCur.textContent = fmtTime(0);
    el.video.src = Api.videoUrl(p.id);
    el.player.src = Api.audioUrl(p.id, 0);
    el.player.load();
    el.saveState.classList.remove('dirty', 'err');
    setLoopChip();
    setStatus('载入…');
    refresh(true);
    updateScroll();
    return Promise.all([loadPeaks(0), loadLyrics()]).then(function () {
      if (view) view.fit();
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
        var b = document.createElement('button');
        b.className = 'start-item';
        b.textContent = (p.name || p.id) + (p.duration_ms ? '  ·  ' + fmtDur(p.duration_ms) : '');
        b.addEventListener('click', function () { enterProject(p.id); });
        el.startList.appendChild(b);
      })(S.projects[i]);
    }
  }

  function enterProject(id) {
    el.startMask.classList.add('hidden');
    return selectProject(id);
  }

  function startUpload() {
    var vf = el.startVideo.files && el.startVideo.files[0];
    var lf = el.startLyric.files && el.startLyric.files[0];
    if (!vf) { el.startStatus.textContent = '先选择视频文件'; return; }
    if (!lf) { el.startStatus.textContent = '先选择歌词 txt'; return; }
    var fd = new FormData();
    fd.append('video', vf);
    fd.append('lyric', lf);
    var name = (el.startName.value || '').trim();
    if (name) fd.append('name', name);
    el.btnStartUpload.disabled = true;
    el.startStatus.textContent = '上传中…';
    Api.uploadWithProgress(fd, function (pct) {
      el.startStatus.textContent = pct == null ? '上传中…' : ('上传中 ' + pct + '%');
    }).then(function (res) {
      return Api.projects().then(function (list) {
        fillProjects(list);
        toast('素材已导入');
        return enterProject(res.id);
      });
    }).catch(function (e) {
      el.startStatus.textContent = '上传失败：' + e.message;
    }).then(function () {
      el.btnStartUpload.disabled = false;
    });
  }

  function fillProjects(list) {
    S.projects = Array.isArray(list) ? list : [];
    el.projSel.replaceChildren();
    if (!S.projects.length) {
      var o = document.createElement('option');
      o.value = '';
      o.textContent = '（无项目）';
      el.projSel.appendChild(o);
      setStatus('还没有项目，先在启动页导入素材', true);
      renderStartList();
      return;
    }
    for (var i = 0; i < S.projects.length; i++) {
      var p = S.projects[i];
      var opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.name || p.id;
      el.projSel.appendChild(opt);
    }
    renderStartList();
  }

  function loadProjects() {
    /* 启动不自动进项目：先停在启动输入页，由用户传素材或点已有项目 */
    return Api.projects().then(function (list) {
      fillProjects(list);
    }).catch(function (e) {
      setStatus('项目列表加载失败：' + e.message, true);
      refresh(true);
    });
  }

  /* ---------------------------- 保存 / 导出 ---------------------------- */

  function commitInputs() {
    var w = curWord();
    if (!w) return;
    var sv = parseInt(el.wStart.value, 10);
    var ev = parseInt(el.wEnd.value, 10);
    if (isFinite(sv) && sv !== w.start_ms) editWordAt(S.curWord, 'start', sv);
    w = curWord();
    if (w && isFinite(ev) && ev !== w.end_ms) editWordAt(S.curWord, 'end', ev);
  }

  function save(advance) {
    if (!S.project) return;
    commitInputs();
    for (var i = 0; i < S.lines.length; i++) recomputeLine(S.lines[i]);
    var now = new Date();
    var stamp = now.getFullYear() + '-' + two(now.getMonth() + 1) + '-' + two(now.getDate()) +
      'T' + two(now.getHours()) + ':' + two(now.getMinutes()) + ':' + two(now.getSeconds());
    var payload = {
      version: 1,
      meta: {
        title: S.meta.title || '',
        artist: S.meta.artist || '',
        offset_ms: S.offsetApplied || 0,
        updated_at: stamp
      },
      lines: S.lines
    };
    setStatus('保存中…');
    return Api.saveLyrics(S.project.id, payload).then(function (res) {
      if (res && Array.isArray(res.lines)) {
        var list = res.lines;
        var next = [];
        for (var k = 0; k < list.length; k++) next.push(normLine(list[k]));
        S.lines = next;
        S.meta = Object.assign({}, S.meta, res.meta || {});
        var l = S.lines[S.curLine];
        if (l && S.curWord >= 0) S.curWord = clamp(S.curWord, 0, Math.max(0, l.words.length - 1));
      }
      S.dirty = false;
      el.saveState.classList.remove('dirty', 'err');
      setStatus('已保存', false,
        '已保存 ' + two(now.getHours()) + ':' + two(now.getMinutes()) + ':' + two(now.getSeconds()));
      scheduleRefresh(true);
      toast('已保存');
      if (advance && S.curLine >= 0 && S.curLine < S.lines.length - 1) {
        setCurrent(S.curLine + 1, 0, { seek: true });
      }
    }).catch(function (e) {
      setStatus('保存失败：' + e.message, true);
      toast('保存失败：' + e.message);
    });
  }

  /* 导出前体检：占位字（·）会原样流进成品，0 字行也不该出现。
   * 返回需要提示的信息，message 为空表示可以静默导出。 */
  function scanExportIssues() {
    var hitLines = [];
    var hitCount = 0;
    var emptyCount = 0;
    for (var i = 0; i < S.lines.length; i++) {
      var words = S.lines[i].words || [];
      if (!words.length) { emptyCount++; continue; }
      var hit = 0;
      for (var k = 0; k < words.length; k++) {
        if (words[k].char === PLACEHOLDER_CHAR) hit++;
      }
      if (hit) {
        hitCount += hit;
        hitLines.push(i + 1);
      }
    }
    var msg = '';
    if (hitCount) {
      msg = '还有 ' + hitCount + ' 个占位字「' + PLACEHOLDER_CHAR + '」没填（第 ' +
        hitLines.join('、') + ' 行），导出的歌词里会带出来。';
    }
    if (emptyCount) {
      msg += (msg ? '另有 ' : '有 ') + emptyCount + ' 个空行（0 字）会在导出时被过滤掉。';
    }
    if (msg) msg += '仍然导出吗？';
    return { placeholder: hitCount, lines: hitLines, empty: emptyCount, message: msg };
  }

  /* commitEdit 已保证不会留下 0 字行；这里是对历史数据的兜底清理 */
  function stripEmptyLines() {
    var kept = [];
    for (var i = 0; i < S.lines.length; i++) {
      var l = S.lines[i];
      if (l.words && l.words.length) kept.push(l);
    }
    if (kept.length === S.lines.length) return false;
    pushUndo();
    S.lines = kept;
    if (!S.lines.length) {
      S.curLine = -1;
      S.curWord = -1;
    } else {
      S.curLine = clamp(S.curLine, 0, S.lines.length - 1);
      if (S.curWord >= 0) S.curWord = clamp(S.curWord, 0, Math.max(0, S.lines[S.curLine].words.length - 1));
    }
    refresh(true);
    return true;
  }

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

  function exportQrc() {
    if (!S.project) return;
    var issues = scanExportIssues();
    if (issues.message && !window.confirm(issues.message)) {
      toast('已取消导出');
      return; /* 先问再下载：取消时一个请求都不发 */
    }
    if (!issues.empty) { triggerExport(); return; }
    /* 有 0 字行：先剔除并落盘，再导出，避免半成品进成品文件 */
    stripEmptyLines();
    save(false).then(triggerExport, triggerExport);
  }

  /* ------------------------------ 键盘 ------------------------------ */

  function onKeyDown(e) {
    var tag = (e.target && e.target.tagName) || '';
    var typing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag);
    var onBtn = tag === 'BUTTON' || tag === 'A';
    var ctrl = e.ctrlKey || e.metaKey;
    var key = e.key || '';
    var code = e.code || '';
    var k = key.length === 1 ? key.toLowerCase() : key;
    var isEnter = key === 'Enter' || code === 'NumpadEnter';

    /* 输入框内也生效的三条 */
    if (ctrl && k === 's') { e.preventDefault(); save(true); return; }
    if (ctrl && k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (ctrl && k === 'y') { e.preventDefault(); redo(); return; }

    /* 焦点在输入框时其余快捷键一律不拦截（Enter 由输入框自己提交，见 #wEdit / #wordEdit） */
    if (typing) return;
    /* Esc = 取消选中字（回到导航态：点击波形只移播放轴） */
    if (code === 'Escape') {
      e.preventDefault();
      if (S.curWord >= 0) { S.curWord = -1; refresh(true); }
      return;
    }
    /* 焦点在按钮上时，空格/回车留给按钮自身的点击 */
    if (onBtn && (isEnter || code === 'Space')) return;
    if (e.altKey) return;

    if (ctrl) {
      if (isEnter) { e.preventDefault(); splitLine(); return; }
      if (k === 'm') { e.preventDefault(); if (e.shiftKey) mergePrevLine(); else mergeNextLine(); return; }
      return;
    }

    if (isEnter) { e.preventDefault(); applyWordEditBox(); return; }
    if (code === 'Insert') { e.preventDefault(); insertWord(); return; }
    if (code === 'Delete') { e.preventDefault(); deleteWord(); return; }

    if (code === 'Space' || key === ' ') { e.preventDefault(); togglePlay(); return; }
    if (code === 'Tab') { e.preventDefault(); stepWord(e.shiftKey ? -1 : 1); return; }
    if (code === 'ArrowLeft') { e.preventDefault(); seekTo(S.playhead - (e.shiftKey ? 5000 : 1000), true); return; }
    if (code === 'ArrowRight') { e.preventDefault(); seekTo(S.playhead + (e.shiftKey ? 5000 : 1000), true); return; }
    if (code === 'ArrowUp') { e.preventDefault(); gotoLine(S.curLine - 1); return; }
    if (code === 'ArrowDown') { e.preventDefault(); gotoLine(S.curLine + 1); return; }
    if (code === 'BracketLeft' || key === '[') { e.preventDefault(); nudgeWord('start', e.shiftKey ? -50 : -10); return; }
    if (code === 'BracketRight' || key === ']') { e.preventDefault(); nudgeWord('start', e.shiftKey ? 50 : 10); return; }
    if (code === 'Semicolon' || key === ';' || key === '；') { e.preventDefault(); nudgeWord('end', e.shiftKey ? -50 : -10); return; }
    if (code === 'Quote' || key === "'" || key === '’') { e.preventDefault(); nudgeWord('end', e.shiftKey ? 50 : 10); return; }
    if (k === 'i') { e.preventDefault(); editWordAt(S.curWord, 'start', S.playhead); return; }
    if (k === 'o') { e.preventDefault(); editWordAt(S.curWord, 'end', S.playhead); return; }
    if (k === 's') { e.preventDefault(); playLine(); return; }
    if (k === 'q') { e.preventDefault(); preview('Q'); return; }
    if (k === 'w') { e.preventDefault(); preview('W'); return; }
    if (k === 'e') { e.preventDefault(); preview('E'); return; }
    if (k === 'd') { e.preventDefault(); preview('D'); return; }
    if (k === 'f') { e.preventDefault(); if (view) view.fit(); return; }
    if (k === 'z') { e.preventDefault(); zoomToLine(); return; }
  }

  /* ------------------------------ 绑定 ------------------------------ */

  function cacheEls() {
    var ids = [
      'projSel', 'btnImport', 'importFile', 'btnSave', 'btnExport', 'saveState',
      'trackSel', 'btnMode', 'zoomIn', 'zoomOut', 'zoomFit', 'video', 'player',
      'stage', 'btnFold', 'waveCanvas', 'wordCanvas', 'lineList', 'lineCount',
      'waveScroll', 'waveScrollThumb',
      'wChar', 'wStart', 'wEnd', 'wDur', 'wsHead', 'weHead', 'wEdit',
      'btnInsertWord', 'btnDeleteWord', 'btnSplitLine', 'btnMergeNext', 'btnMergePrev',
      'wordEdit', 'btnZoomLine',
      'lineText', 'btnApplyText', 'lineTimeInfo', 'offsetInput', 'btnApplyOffset',
      'btnPlay', 'timeCur', 'timeTotal', 'speedSel', 'loopChip', 'btnLoopClear',
      'startMask', 'startVideo', 'startLyric', 'startName', 'btnStartUpload', 'startStatus', 'startList'
    ];
    for (var i = 0; i < ids.length; i++) el[ids[i]] = $(ids[i]);
  }

  var waveHost = {
    getDurationMs: function () { return S.durationMs; },
    getLines: function () { return S.lines; },
    getCurrent: function () { return { line: S.curLine, word: S.curWord }; },
    getSelection: function () { return S.selection; },
    getMode: function () { return S.mode; },
    getPeaks: function () { return S.peaks; },
    getSpectrum: function () { return S.spectrum; },
    beginEdit: function () { pushUndo(); },
    endEdit: function () { /* 拖动结束，快照已在 beginEdit 压栈 */ },
    hasWordSelected: function () { return S.curWord >= 0; },
    onSelectWord: function (word) { setCurrent(S.curLine, word, { seek: false }); },
    onSeek: function (ms, seekAudio) { seekTo(ms, seekAudio !== false); },
    onSetWordBoundary: function (kind, ms, opts) { return editWordAt(S.curWord, kind, ms, opts); },
    onShiftLine: function (delta, opts) { shiftLine(delta, opts); },
    onSelection: function (a, b) { setSelection(a, b); }
  };

  var barHost = {
    getDurationMs: function () { return S.durationMs; },
    getLines: function () { return S.lines; },
    getCurrent: function () { return { line: S.curLine, word: S.curWord }; },
    getPlayhead: function () { return S.playhead; },
    beginEdit: function () { pushUndo(); },
    onEditWord: function (line, word, kind, ms) {
      return editWordAt(word, kind, ms, { noUndo: true, line: line });
    },
    onSelectWord: function (line, word) { setCurrent(line, word, { seek: false }); },
    /* 点击字块 = 选中/再点取消（toggle）；拖动边界另行强制选中 */
    onClickWord: function (line, word) {
      if (S.curLine === line && S.curWord === word) { S.curWord = -1; refresh(true); return; }
      setCurrent(line, word, { seek: false });
    },
    onEditText: function (line, word, rect) { openWordEditor(line, word, rect); }
  };

  function applyRate() {
    var r = parseFloat(el.speedSel.value);
    if (!isFinite(r) || r <= 0) return;
    el.player.defaultPlaybackRate = r;
    el.player.playbackRate = r;
    el.video.playbackRate = r;
  }

  function bindToolbar() {
    el.projSel.addEventListener('change', function () { selectProject(el.projSel.value); });
    el.trackSel.addEventListener('change', function () {
      var t = parseInt(el.trackSel.value, 10);
      if (!isFinite(t)) t = 0;
      S.track = t;
      S.peaks = null;
      S.spectrum = null;
      S.selection = null;
      S.playRange = null;
      setLoopChip();
      if (!S.project) return;
      el.player.src = Api.audioUrl(S.project.id, t);
      el.player.load();
      loadPeaks(t);
      if (S.mode === 'spectrum') ensureSpectrum();
      else if (view) view.draw();
    });
    el.btnImport.addEventListener('click', function () { el.importFile.click(); });
    el.importFile.addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!f) return;
      var reader = new FileReader();
      reader.onload = function () {
        var text = String(reader.result || '');
        if (!text.trim()) { toast('文件为空'); return; }
        if (!window.confirm('导入初稿会按当前音轨时长均分时间轴，覆盖现有歌词。继续？')) return;
        importRawText(text);
      };
      reader.readAsText(f, 'utf-8');
    });
    el.btnSave.addEventListener('click', function () { save(true); });
    el.btnExport.addEventListener('click', exportQrc);
    el.btnMode.addEventListener('click', function () {
      S.mode = S.mode === 'wave' ? 'spectrum' : 'wave';
      el.btnMode.textContent = S.mode === 'wave' ? '波形' : '频谱';
      if (S.mode === 'spectrum') ensureSpectrum();
      else if (view) view.draw();
    });
    el.zoomIn.addEventListener('click', function () { if (view) view.zoomBy(1.6); });
    el.zoomOut.addEventListener('click', function () { if (view) view.zoomBy(1 / 1.6); });
    el.zoomFit.addEventListener('click', function () { if (view) view.fit(); });
    el.btnZoomLine.addEventListener('click', zoomToLine);
    el.btnPlay.addEventListener('click', togglePlay);
    /* 倍速必须同时写 defaultPlaybackRate：切轨/换项目会 load()，
     * 媒体加载算法会把 playbackRate 重置回 defaultPlaybackRate，只改 playbackRate 切轨后就丢 */
    el.speedSel.addEventListener('change', applyRate);
    el.btnLoopClear.addEventListener('click', function () {
      S.selection = null;
      S.playRange = null;
      setLoopChip();
      if (view) view.draw();
    });
    el.btnFold.addEventListener('click', function () {
      el.stage.classList.toggle('folded');
      el.btnFold.textContent = el.stage.classList.contains('folded') ? '›' : '‹';
      setTimeout(function () { if (view) view.resize(); }, 180);
    });
  }

  function bindPanel() {
    el.wStart.addEventListener('change', function () {
      var v = parseInt(el.wStart.value, 10);
      if (isFinite(v)) editWordAt(S.curWord, 'start', v);
      else renderPanel();
    });
    el.wEnd.addEventListener('change', function () {
      var v = parseInt(el.wEnd.value, 10);
      if (isFinite(v)) editWordAt(S.curWord, 'end', v);
      else renderPanel();
    });
    var btns = document.querySelectorAll('.mini[data-kind]');
    for (var i = 0; i < btns.length; i++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          var w = curWord();
          if (!w) return;
          var kind = btn.getAttribute('data-kind');
          var d = Number(btn.getAttribute('data-delta') || 0);
          var base = kind === 'start' ? w.start_ms : w.end_ms;
          editWordAt(S.curWord, kind, base + d);
        });
      })(btns[i]);
    }
    el.wsHead.addEventListener('click', function () { editWordAt(S.curWord, 'start', S.playhead); });
    el.weHead.addEventListener('click', function () { editWordAt(S.curWord, 'end', S.playhead); });
    el.btnApplyText.addEventListener('click', applyLineText);
    /* 行文本框里的回车 = 提交行文本（Shift+回车才换行，避免误插换行符） */
    el.lineText.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        e.stopPropagation();
        applyLineText();
      }
    });
    el.btnApplyOffset.addEventListener('click', applyOffset);
    /* 改字入口 1：右栏 #wEdit，回车提交（故意不挂 change：失焦时若有撤销过的旧值会把旧值重新写回） */
    el.wEdit.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); applyWordEditBox(); }
      else if (e.key === 'Escape') { e.preventDefault(); renderPanel(); el.wEdit.blur(); }
    });
    /* 改字入口 2：字块条双击后的就地输入框 */
    el.wordEdit.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        submitWordEditor();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelWordEditor();
      }
    });
    el.wordEdit.addEventListener('blur', function () { if (editingWord >= 0) submitWordEditor(); });
    el.btnInsertWord.addEventListener('click', insertWord);
    el.btnDeleteWord.addEventListener('click', deleteWord);
    el.btnSplitLine.addEventListener('click', splitLine);
    el.btnMergeNext.addEventListener('click', mergeNextLine);
    el.btnMergePrev.addEventListener('click', mergePrevLine);
    el.lineList.addEventListener('click', function (e) {
      var row = e.target && e.target.closest ? e.target.closest('.line-item') : null;
      if (!row) return;
      var idx = parseInt(row.getAttribute('data-i'), 10);
      if (isFinite(idx)) setCurrent(idx, 0, { seek: true });
    });
    /* 双击行列表某行 → 聚焦行文本框（改整行文本入口） */
    el.lineList.addEventListener('dblclick', function (e) {
      var row = e.target && e.target.closest ? e.target.closest('.line-item') : null;
      if (!row) return;
      var idx = parseInt(row.getAttribute('data-i'), 10);
      if (!isFinite(idx)) return;
      e.preventDefault();
      setCurrent(idx, 0, { seek: false });
      el.lineText.focus();
      el.lineText.select();
    });
  }

  function bindMedia() {
    var a = el.player;
    var v = el.video;

    a.addEventListener('loadedmetadata', function () {
      var d = a.duration;
      if (isFinite(d) && d > 0 && !S.durationMs) {
        S.durationMs = Math.round(d * 1000);
        el.timeTotal.textContent = fmtTime(S.durationMs);
        if (view) view.fit();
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

  /* ---------------------------- 只读调试钩子 ---------------------------- */

  window.__lyricsState = function () { return JSON.parse(JSON.stringify(S.lines)); };
  window.__waveState = function () {
    if (!view) return null;
    return {
      pxPerMs: view.pxPerMs,
      viewStartMs: view.viewStart,
      viewEndMs: view.viewEnd(),
      spanMs: view.w / view.pxPerMs,
      width: view.w
    };
  };
  window.__curState = function () { return { line: S.curLine, word: S.curWord }; };
  /* 字块条上第 k 个字块的矩形（CSS px，相对 #wordCanvas），供测试点选/双击定位 */
  window.__wordBarRect = function (k) { return bar ? bar.wordRect(S.curLine, k) : null; };
  window.__wordBarRectOf = function (line, k) { return bar ? bar.wordRect(line, k) : null; };
  /* 时间轴一致性探针：字块条与波形对同一个 ms 的 x，必须逐像素一致 */
  window.__alignProbe = function (line, word) {
    if (!bar || !view) return null;
    var li = line == null ? S.curLine : line;
    var wi = word == null ? 1 : word;
    var l = S.lines[li];
    if (!l || !l.words || !l.words[wi]) return null;
    var ms = l.words[wi].start_ms;
    var wx = bar.timeToX(ms);
    var vx = view.timeToX(ms);
    return {
      line: li,
      word: wi,
      char: l.words[wi].char,
      ms: ms,
      endMs: l.words[wi].end_ms,
      wordX: wx,
      waveX: vx,
      diff: Math.abs(wx - vx),
      blockW: (l.words[wi].end_ms - ms) * view.pxPerMs,
      pxPerMs: view.pxPerMs,
      viewStartMs: view.viewStart,
      barW: bar.w,
      waveW: view.w
    };
  };
  window.__editState = function () {
    var l = curLine();
    return {
      line: S.curLine,
      word: S.curWord,
      lines: S.lines.length,
      words: l && l.words ? l.words.length : 0,
      undo: S.undo.length,
      redo: S.redo.length
    };
  };

  /* ------------------------------ 启动 ------------------------------ */

  function init() {
    cacheEls();
    view = new WaveView(el.waveCanvas, waveHost);
    bar = new WordBar(el.wordCanvas, barHost, view);
    /* 视图一变（缩放 / 平移 / 滚动条 / resize）滚动条和字块条都要跟着刷 */
    view.onViewChange = function () {
      updateScroll();
      if (bar) bar.draw();
    };
    bindToolbar();
    bindScroll();
    bindPanel();
    bindMedia();
    applyRate(); /* 启动即应用 footer 的默认倍速（0.5） */
    el.btnStartUpload.addEventListener('click', startUpload);
    document.addEventListener('keydown', onKeyDown);
    updateScroll();
    requestAnimationFrame(loop);
    loadProjects();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
