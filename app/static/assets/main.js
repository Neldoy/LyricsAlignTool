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
    navGuard: 0              // 导航同步重入保护（列表/波形 → 编辑器）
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

  /* 状态角标（编辑器头部右上角，原顶栏 #saveState 已合并进来）：
   * 有临时消息就显示消息（保存中 / 保存失败 / 载入…），没有就显示持久脏状态。
   * 临时消息不会自己过期：文本框一改（旧消息已不代表当前内容）或保存成功/载入完成时清掉。 */
  function setStatus(msg, isErr, detail) {
    S.statusMsg = msg ? { text: msg, err: !!isErr, detail: detail || msg } : null;
    syncEditorBadge();
  }

  function clearStatus() {
    if (!S.statusMsg) return;
    S.statusMsg = null;
    syncEditorBadge();
  }

  /* 脏状态：模型或 textarea 较上次落盘有改动。两个保存按钮都走 saveAll，
   * 只在本区脏时启用，脏时描橙圈。 */
  function updateDirtyUI() {
    var pd = !!S.dirty || preTextDirty();
    if (el.btnSync) {
      el.btnSync.disabled = !pd || !S.project;
      el.btnSync.classList.toggle('dirty', pd);
      el.btnSync.title = pd ? '保存 (Ctrl+S) · 有未保存的修改' : '保存 (Ctrl+S)';
    }
    if (el.btnEditorSync) {
      el.btnEditorSync.disabled = !pd || !S.project;
      el.btnEditorSync.classList.toggle('dirty', pd);
      el.btnEditorSync.title = pd ? '保存修改 · 有未保存的修改' : '保存修改';
    }
    syncEditorBadge();
  }

  /* opts.noPause：保存时把文本框改动并入模型的场景不算“动手编辑”，不打断播放 */
  function markDirty(opts) {
    if (!opts || !opts.noPause) {
      pausePlayback(); /* 编辑即暂停：模型一改就停播放，避免当前行被播放推进抢走 */
    }
    S.dirty = true;
    S.rev++;
    updateDirtyUI();
  }

  /* ---------------------------- 模型工具 ---------------------------- */

  /* v2 行扩展字段（方案 §3.2）：加载 / 编辑 / 保存全程保留。 */
  var LINE_EXTRA_KEYS = ['ocr_text', 'asr_raw_text', 'ocr_start_ms', 'ocr_end_ms', 'kind', 'aligned', 'flags'];
  function copyLineExtras(dst, raw) {
    if (!raw) return dst;
    for (var i = 0; i < LINE_EXTRA_KEYS.length; i++) {
      var k = LINE_EXTRA_KEYS[i];
      if (!(k in raw)) continue;
      var v = raw[k];
      if (k === 'flags') dst.flags = Array.isArray(v) ? v.slice() : [];
      else dst[k] = v;
    }
    return dst;
  }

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
    /* v2 行：行 start 以文档的 start_ms 为准（raw 文本框 [语音] 括号 start），
     * 行 end 取末字 end。 */
    var start = words.length ? words[0].start_ms : Math.round(Number(raw && raw.start_ms) || 0);
    var end = words.length ? words[0].end_ms : Math.round(Number(raw && raw.end_ms) || 0);
    if (words.length) {
      if (raw.start_ms != null) start = Math.round(Number(raw.start_ms) || 0);
      end = words[words.length - 1].end_ms;
    }
    /* 只有行文本、没有逐字数据、且行起止有效时，按行起止均分出字块，保证可编辑。
     * 0 时长（start==end==0）的"待对齐"行保持 words 空，不伪造从 0 开始的假字块。 */
    if (!words.length && text && end > start) {
      var chars = Array.from(text.replace(/\s+/g, ''));
      if (chars.length) {
        var s0 = start;
        var e0 = end;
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
    return copyLineExtras({ start_ms: start, end_ms: end, text: text, words: words }, raw);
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
    /* 预处理模式：模型变了（波形拖时间等）且 textarea 未聚焦时重生成内容；
     * 聚焦时不覆盖用户正在编辑的文本（方案：聚焦优先）。 */
    if (S.rev !== S.preGenRev) renderPreText(false);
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
    /* 行数不变时原地更新，不重建节点：避免选中/拖动刷新时整列 DOM 重建（闪烁、滚动位置丢失） */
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
      /* 质量告警只留在 title 里，不再给行加 bad/warn 配色（列表保持黑字灰号） */
      if (elRow.className !== cls) elRow.className = cls;
      if (q.reasons.length) elRow.title = q.reasons.join('；');
      else if (elRow.title) elRow.title = '';
      elRow.children[0].textContent = String(i + 1);
      elRow.children[1].textContent = l.text || '';
      elRow.children[2].textContent = fmtDur(l.end_ms - l.start_ms);
    }
    el.lineCount.textContent = n + ' 行';
    /* 当前行是唯一状态（选中与播放同一行），滚动只跟它 */
    var focusRow = el.lineList.querySelector('.line-item.active');
    if (focusRow && focusRow.scrollIntoView) focusRow.scrollIntoView({ block: 'nearest' });
  }

  /* ==================== 预处理 v2：单文本框 raw 编辑器 ====================
   * 复用 #draftWrap/#draftEditor 的视觉、滚动与光标高亮，但内容不是 QRC 文件，
   * 而是每行"字幕 + 语音"两块（块间空一行）：
   *   [字幕] [ocr_start_ms, ocr_dur_ms]OCR 文本
   *   [语音] [start_ms, dur_ms]穆(39800,120)桂(40080,560)英(41080,620)
   * [语音] 行逐字含时间（与输入对比文件同口径）；时间一律毫秒。
   * 按块显示行号槽与分隔线（每块一个号，见 syncDraftGutter），不做 QRC 行解析。 */

  function preTextDirty() {
    if (S.preBaseline == null) return false;
    return editorValue() !== S.preBaseline;
  }

  function preBlockText(l) {
    var ocrS = l.ocr_start_ms != null ? Math.round(Number(l.ocr_start_ms) || 0) : Math.round(Number(l.start_ms) || 0);
    var ocrE = l.ocr_end_ms != null ? Math.round(Number(l.ocr_end_ms) || 0) : Math.round(Number(l.end_ms) || 0);
    var ocrText = l.ocr_text != null ? String(l.ocr_text) : '';
    if (!ocrText && l.kind === 'placeholder') ocrText = '？';
    var st = Math.round(Number(l.start_ms) || 0);
    var en = Math.round(Number(l.end_ms) || 0);
    var tokens = '';
    var words = l.words || [];
    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      var ws = Math.round(Number(w.start_ms) || 0);
      var we = Math.round(Number(w.end_ms) || 0);
      tokens += String(w.char == null ? '' : w.char) + '(' + ws + ',' + Math.max(0, we - ws) + ')';
    }
    return '[字幕] [' + ocrS + ',' + Math.max(0, ocrE - ocrS) + ']' + ocrText + '\n' +
      '[语音] [' + st + ',' + Math.max(0, en - st) + ']' + tokens;
  }

  function buildPreText() {
    var blocks = [];
    for (var i = 0; i < S.lines.length; i++) blocks.push(preBlockText(S.lines[i]));
    return blocks.join('\n\n');
  }

  /* 重新生成 textarea 内容。force=false 时：文本框有未提交修改或处于聚焦状态，
   * 一律不覆盖用户输入（否则点添字/删字、拖字块后模型 rev 变化会把文本改动静默冲掉）。 */
  function renderPreText(force) {
    if (!el.draftEditor) return;
    if (!force && (preTextDirty() || document.activeElement === el.draftEditor)) return;
    var txt = buildPreText();
    S.preGenRev = S.rev;
    if (force || document.activeElement !== el.draftEditor) {
      if (el.draftEditor.value !== txt) el.draftEditor.value = txt;
      S.preBaseline = txt;
      /* 程序化重写（载入/保存/波形改时间后的重生成）不应被当成"用户移动光标"：
       * 把光标放到当前行块的 [字幕] 行首，并把块号记为已同步，避免导航回环。 */
      var meta = preBlockMeta();
      var bi = (S.curLine >= 0 && S.curLine < meta.length) ? meta[S.curLine] : null;
      var pos0 = bi ? bi.charStart : 0;
      try { el.draftEditor.selectionStart = pos0; el.draftEditor.selectionEnd = pos0; } catch (e) { /* ignore */ }
      S.lastPreBlock = preBlockAtCaret(pos0, meta);
      scheduleDraftHl();
    }
  }

  /* 文本框块元数据：返回每块 {block, charStart, charEnd}。
   * charStart = [字幕] 行首 offset，charEnd = [语音] 行尾 offset（不含换行）。 */
  function preBlockMeta() {
    var val = editorValue();
    var lines = val.split('\n');
    var offsets = [];
    var off = 0;
    for (var i = 0; i < lines.length; i++) {
      offsets.push(off);
      off += lines[i].length + 1;
    }
    var blocks = [];
    var cur = null;
    for (var k = 0; k < lines.length; k++) {
      var s = lines[k].trim();
      var lineStart = offsets[k];
      var lineEnd = lineStart + lines[k].length;
      if (/^\[字幕\]/.test(s)) {
        cur = { block: blocks.length + 1, charStart: lineStart, charEnd: lineEnd };
        blocks.push(cur);
      } else if (/^\[语音\]/.test(s) && cur) {
        cur.charEnd = lineEnd;
        cur = null;
      }
    }
    return blocks;
  }

  /* selectionStart 所属块号（1..N）；块间空行/块外返回 -1。 */
  function preBlockAtCaret(pos, meta) {
    var list = meta || preBlockMeta();
    pos = Math.max(0, Math.round(Number(pos) || 0));
    for (var i = 0; i < list.length; i++) {
      if (pos >= list[i].charStart && pos <= list[i].charEnd) return list[i].block;
    }
    return -1;
  }

  function scrollListToLine(i) {
    if (!el.lineList) return;
    var row = el.lineList.querySelector('.line-item[data-i="' + i + '"]');
    if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
  }

  /* 与 zoomToLine 同口径，但按行索引（不需要先选中字；不 seek、不播放）。 */
  function zoomToLineIndex(i) {
    var l = S.lines[i];
    if (!view || !l) return;
    view.zoomToRange(l.start_ms - 300, l.end_ms + 300);
  }

  /* 列表/波形 → 文本框：把光标放到该块 [字幕] 行首（不 focus），滚入可视，
   * 并刷新 #draftHl；同时记录块号，让下一帧 editor 同步不反过来触发导航。 */
  function highlightPreBlock(i) {
    if (!S.lines[i] || !el.draftEditor) return;
    var meta = preBlockMeta();
    var b = meta[i];
    if (!b) return;
    var ta = el.draftEditor;
    S.navGuard++;
    try {
      S.lastPreBlock = b.block;
      S.curLine = i;
      ta.selectionStart = b.charStart;
      ta.selectionEnd = b.charStart;
      scrollListToLine(i);
      var top = draftRowTop(ta.value.slice(0, b.charStart));
      var cs = window.getComputedStyle(ta);
      var lh = parseFloat(cs.lineHeight);
      if (!isFinite(lh) || lh <= 0) lh = 28.5;
      if (top < ta.scrollTop) ta.scrollTop = Math.max(0, top - 4);
      else if (top + lh > ta.scrollTop + ta.clientHeight) {
        ta.scrollTop = Math.max(0, top + lh - ta.clientHeight + 4);
      }
      scheduleDraftHl();
    } finally {
      S.navGuard--;
    }
  }

  /* 合并后的唯一状态：当前行 = 播放头所在行（选中与播放同一行）。
   * 播放推进/拖动播放头跨行时，左列表、本行波形、文本框高亮、波形展开一起换到新行；
   * 行没变就什么都不做。编辑器聚焦时不抢光标（用户正在输入）。 */
  function followPlayhead(ms) {
    if (!S.lines.length) return false;
    var idx = findPlayingLine(Math.max(0, Math.round(ms || 0)));
    if (idx < 0 || idx === S.curLine) return false;
    S.curLine = idx;
    S.curWord = -1;
    renderList();               /* 只刷左列表 active/滚动，不重建文本框 */
    renderPanel();
    if (bar) bar.draw();        /* 清掉字块条上的旧当前字 */
    zoomToLineIndex(idx);       /* 波形展开到当前句（播放推进只在换行时动一次） */
    scrollListToLine(idx);
    if (document.activeElement !== el.draftEditor) highlightPreBlock(idx);
    return true;
  }

  /* 编辑时把当前行拉回光标所在块：播放跟随可能把当前行带走，
   * 动手编辑（编辑即暂停）后以光标块为准，并把它 seek 到播放头。 */
  function adoptCaretLine() {
    if (!el.draftEditor || !S.lines.length) return;
    var pos = el.draftEditor.selectionStart == null ? 0 : el.draftEditor.selectionStart;
    var b = preBlockAtCaret(pos);
    if (b <= 0 || b > S.lines.length) return;
    S.lastPreBlock = b;
    if (b - 1 !== S.curLine) selectLine(b - 1, { seek: true });
  }

  var PRE_LINE_RE = /^\[(字幕|语音)\]\s*\[(\d+),(\d+)\](.*)$/;
  var PRE_WORD_RE = /([^()]*)\((\d+),(\d+)\)/g;

  /* 解析 [语音] 行尾的逐字标注：char(start,dur)，文本=字拼接。
   * 有任何无时间的字符或括号残留 → 抛错（不静默丢字）。 */
  function parsePreWords(body, blockNo) {
    var words = [];
    var m;
    PRE_WORD_RE.lastIndex = 0;
    while ((m = PRE_WORD_RE.exec(body))) {
      var ch = m[1];
      var cps = Array.from(ch.trim());
      if (cps.length !== 1) {
        throw new Error('第 ' + blockNo + ' 块[语音]行有非单字标注：' + ch.slice(0, 20));
      }
      var ws = parseInt(m[2], 10);
      var dur = parseInt(m[3], 10);
      words.push({ char: cps[0], start_ms: ws, end_ms: ws + Math.max(0, dur) });
    }
    var leftover = body.replace(PRE_WORD_RE, '');
    if (leftover.trim() !== '' || /[()]/.test(leftover)) {
      throw new Error('第 ' + blockNo + ' 块[语音]行存在无时间的字符：' + leftover.trim().slice(0, 20));
    }
    return words;
  }

  /* 解析 textarea：空行分隔块，每块恰好 [字幕] + [语音] 两行。
   * 先整体校验，任何错误都抛错（调用方不改模型、不落盘）。 */
  function parsePreText(text) {
    var src = String(text == null ? '' : text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    var rawBlocks = src.split(/\n[ \t]*\n/);
    var blocks = [];
    for (var bi = 0; bi < rawBlocks.length; bi++) {
      var rows = rawBlocks[bi].split('\n');
      var kept = [];
      for (var ri = 0; ri < rows.length; ri++) {
        if (rows[ri].trim() !== '') kept.push(rows[ri].trim());
      }
      if (!kept.length) continue; /* 连续空行留下的空块 */
      var no = blocks.length + 1;
      if (kept.length !== 2) {
        throw new Error('第 ' + no + ' 块应为 2 行（[字幕] + [语音]），实际 ' + kept.length + ' 行');
      }
      var first = kept[0].match(PRE_LINE_RE);
      var second = kept[1].match(PRE_LINE_RE);
      if (!first) throw new Error('第 ' + no + ' 块第 1 行格式破损：' + kept[0].slice(0, 40));
      if (!second) throw new Error('第 ' + no + ' 块第 2 行格式破损：' + kept[1].slice(0, 40));
      if (first[1] !== '字幕') throw new Error('第 ' + no + ' 块第 1 行必须是 [字幕]');
      if (second[1] !== '语音') throw new Error('第 ' + no + ' 块第 2 行必须是 [语音]');
      var words = parsePreWords(second[4], no);
      var textOut = '';
      for (var wi = 0; wi < words.length; wi++) textOut += words[wi].char;
      blocks.push({
        ocrStart: parseInt(first[2], 10),
        ocrDur: parseInt(first[3], 10),
        ocrText: first[4].trim(),
        start: parseInt(second[2], 10),
        dur: parseInt(second[3], 10),
        words: words,
        text: textOut
      });
    }
    if (blocks.length !== S.lines.length) {
      throw new Error('块数 ' + blocks.length + ' 与模型行数 ' + S.lines.length + ' 不一致');
    }
    return blocks;
  }

  /* textarea → 模型（不落盘）。[字幕] 只改 ocr_text / OCR 窗口；
   * [语音] 的逐字时间完全以文本框为准（words 直接替换），行 start 取括号 start，
   * 行 end 取末字 end；扩展字段（asr_raw_text/kind/flags 等）保留。 */
  function applyPreText(text) {
    var blocks = parsePreText(text); /* 先整体校验，失败不改模型 */
    var model = [];
    for (var i = 0; i < S.lines.length; i++) {
      var l = S.lines[i];
      var b = blocks[i];
      var lineEnd = b.words.length ? b.words[b.words.length - 1].end_ms : b.start + Math.max(0, b.dur);
      var merged = copyLineExtras({
        start_ms: b.start,
        end_ms: lineEnd,
        text: b.text,
        words: copyWords(b.words)
      }, l);
      merged.ocr_text = b.ocrText;
      merged.ocr_start_ms = b.ocrStart;
      merged.ocr_end_ms = b.ocrStart + Math.max(0, b.ocrDur);
      model.push(merged);
    }
    S.lines = model;
    markDirty({ noPause: true }); /* 模型已变；随后 saveAll 会把模型写盘 */
    refresh(true);
  }

  /* 状态角标唯一渲染口：临时消息优先，其次 未载入 / 有修改 / 已保存。 */
  function syncEditorBadge() {
    if (!el.editorState) return;
    var st = S.statusMsg;
    var text, cls = '', title;
    if (st) {
      text = st.text;
      if (st.err) cls = 'err';
      title = st.detail || st.text;
    } else {
      var dirty = !!S.project && (!!S.dirty || preTextDirty());
      text = !S.project ? '未载入' : (dirty ? '有修改' : '已保存');
      if (dirty) cls = 'warn';
      title = text === '有修改'
        ? '有未保存的修改（Ctrl+S 保存）'
        : (text === '已保存' ? '内容与上次保存一致' : '字幕 / 语音文本框');
    }
    if (el.editorState.textContent !== text) el.editorState.textContent = text;
    el.editorState.classList.toggle('warn', cls === 'warn');
    el.editorState.classList.toggle('err', cls === 'err');
    el.editorState.title = title;
  }

  /* 编辑器装配：#draftWrap 加 raw-pre 标记，行号槽/分隔线按块显示（每块一个号）。 */
  function applyEditorUI() {
    if (el.draftWrap) {
      el.draftWrap.hidden = false;
      el.draftWrap.classList.add('raw-pre');
    }
    if (el.draftEditor) {
      el.draftEditor.readOnly = false;
      el.draftEditor.classList.remove('disabled');
      if (el.draftWrap) el.draftWrap.classList.remove('disabled');
    }
    renderPreText(true);
    updateDirtyUI();
  }

  /* --------------------- 播放头 → 当前行（方案 §5.3/§5.4） --------------------- */

  function findPlayingLine(ms) {
    var best = -1;
    var bestD = Infinity;
    for (var i = 0; i < S.lines.length; i++) {
      var l = S.lines[i];
      var s = Number(l.start_ms) || 0;
      var e = Number(l.end_ms) || 0;
      if (e < s) e = s;
      if (ms >= s && ms <= e) return i;
      var d = ms < s ? (s - ms) : (ms - e);
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  /* ------------------------------- 保存（方案 §5.5） ------------------------------- */

  /* 保存响应回灌：doc = v2 文档（normalize 后的权威版本）。 */
  function applySavedDoc(doc) {
    if (!doc) { S.dirty = false; updateDirtyUI(); return; }
    S.meta = Object.assign({ title: '', artist: '', offset_ms: 0 }, doc.meta || {});
    S.offsetApplied = Number(S.meta.offset_ms) || 0;
    var list = doc.lines || [];
    var model = [];
    for (var i = 0; i < list.length; i++) model.push(normLine(list[i]));
    S.lines = model;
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
  function saveAll() {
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

  /* 右侧面板是字幕/语音文本框（#editorPanel / #draftEditor）。
   * 这里只刷新随选中状态联动的东西：竖条"添字/删字"可用性、脏位/角标/按钮。 */
  function renderPanel() {
    var w = curWord();
    var hasWord = !!w;
    if (el.btnAddWord) el.btnAddWord.disabled = !hasWord;
    if (el.btnDelWord) el.btnDelWord.disabled = !hasWord;
    /* 本行波形：按当前句（S.curLine）展开，不要求选中字。 */
    if (el.btnZoomLine) {
      var hasLine = !!(S.lines.length && S.curLine >= 0 && S.curLine < S.lines.length);
      el.btnZoomLine.disabled = !hasLine;
      el.btnZoomLine.title = '本行波形：展开到当前句';
    }
    updateDirtyUI(); /* 含 #editorState 角标 */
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

  /* 显式选择某行：合并后“当前行”同时是编辑对象和播放位置，
   * 选择即把播放头带到该行，让左列表/本行波形/波形展开/文本框高亮一致。
   * opts.word：要选中的字（缺省不选字）；opts.seek=false 只用于同一行内选字。 */
  function selectLine(idx, opts) {
    opts = opts || {};
    if (!S.lines.length) return;
    idx = clamp(idx, 0, S.lines.length - 1);
    var l = S.lines[idx];
    S.curLine = idx;
    if (opts.word != null) {
      var maxW = l.words && l.words.length ? l.words.length - 1 : 0;
      S.curWord = clamp(opts.word, 0, maxW);
    } else {
      S.curWord = -1;
    }
    if (opts.seek) {
      var w = (S.curWord >= 0 && l.words) ? l.words[S.curWord] : null;
      seekTo(w ? w.start_ms : l.start_ms, true, { follow: false });
    }
    renderList();
    renderPanel();
    if (bar) bar.draw();
    zoomToLineIndex(idx);
    scrollListToLine(idx);
  }

  function setCurrent(line, word, opts) {
    selectLine(line, { word: word == null ? 0 : word, seek: !!(opts && opts.seek) });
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
   * 快照 → 变更 → 清理空行 → 重拼行 → 入撤销栈 → 重绘。
   * opts.keepEmpty：保留 0 字行 —— "待对齐"行 words 为空，不能被当垃圾清掉。 */
  function commitEdit(mutate, opts) {
    var keepEmpty = !!(opts && opts.keepEmpty);
    if (!S.lines.length && !keepEmpty) return false;
    var before = snapshot();
    var plan = mutate();
    if (!plan) { refresh(true); return false; }
    var i;
    var removed = 0;
    if (!keepEmpty) {
      for (i = S.lines.length - 1; i >= 0; i--) {
        var ln = S.lines[i];
        if (!ln.words || !ln.words.length) {
          /* 有文本的 0 字行 = "待对齐"行（DESIGN §4.5）——任何编辑入口都不清掉，
           * 否则下一次保存会把该行从模型里永久写没；只清真正无字无文本的空行 */
          if (ln.text) continue;
          S.lines.splice(i, 1);
          if (i < plan.line) removed++;
        }
      }
    }
    for (i = 0; i < S.lines.length; i++) {
      /* 0 字行（待对齐）没有字可拼，text 原样保留 */
      if (S.lines[i].words && S.lines[i].words.length) reflowLine(S.lines[i]);
    }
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

  function copyWords(words) {
    var out = [];
    for (var i = 0; i < (words || []).length; i++) {
      out.push({ char: words[i].char, start_ms: words[i].start_ms, end_ms: words[i].end_ms });
    }
    return out;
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

  /* 删字：删掉当前字；只剩这一个字时整行一起删（DESIGN §4.5） */
  function opDeleteWord(idx) {
    var l = curLine();
    if (!l || !l.words || !l.words[idx]) return null;
    l.words.splice(idx, 1);
    if (!l.words.length) {
      /* 删空整行：连行一起删——若只留"有文本 0 字行"，重载后会被当行级时间行
       * 重新展开，删掉的字会复活 */
      S.lines.splice(S.curLine, 1);
      return { line: S.curLine, word: 0 };
    }
    return { line: S.curLine, word: Math.max(0, Math.min(idx, l.words.length - 1)) };
  }

  var PLACEHOLDER_CHAR = '·';

  /* 输入 1 个字 = 替换；N>1 = 拆字；空 = 删除该字（等价于删字操作） */
  function editWordText(idx, chars) {
    if (!chars || !chars.length) {
      commitEdit(function () { return opDeleteWord(idx); });
      toast('已删除该字');
      return;
    }
    commitEdit(function () { return opReplaceWord(idx, chars); });
  }

  function insertWord() {
    if (S.curWord < 0) { toast('先选中一个字再插字'); return; }
    if (!commitEdit(function () { return opInsertWord(S.curWord); })) toast('无法插字');
  }

  function deleteWord() {
    if (!commitEdit(function () { return opDeleteWord(S.curWord); })) toast('无法删字');
  }

  function splitLine() {
    toast('暂不支持拆行（会丢失 OCR/ASR 对照字段）');
  }

  function mergeNextLine() {
    toast('暂不支持并行（会丢失 OCR/ASR 对照字段）');
  }

  function mergePrevLine() {
    toast('暂不支持并行（会丢失 OCR/ASR 对照字段）');
  }

  /* 改字（Enter）：#wEdit 输入框已随"当前字"面板删除，
   * 改字统一走字块条上的就地输入框（与双击同一入口）；空值提交 = 删除该字。 */
  function openWordEditorAtCurrent() {
    var w = curWord();
    if (!w) { toast('先选中一个字再改字'); return; }
    if (!bar) return;
    var rect = bar.wordRect(S.curLine, S.curWord);
    if (!rect || rect.x + rect.w < 0 || rect.x > bar.w) {
      toast('当前字不在可见范围内');
      return;
    }
    openWordEditor(S.curLine, S.curWord, rect);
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

  /* 按当前句（行）展开，不要求选中字。 */
  function zoomToLine() {
    if (S.curLine >= 0 && S.curLine < S.lines.length) zoomToLineIndex(S.curLine);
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

  /* ---------------------------- 播放控制 ---------------------------- */

  function seekTo(ms, seekAudio, opts) {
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

  /* 编辑即暂停：所有改动（拖边界/增删字/改字/撤销/提交文本框）都不该边播边改，
   * 否则播放推进会把“当前行”从正在编辑的行上带走。 */
  function pausePlayback() {
    var p = el.player;
    if (p && !p.paused) {
      try { p.pause(); } catch (e) { /* ignore */ }
    }
  }

  function onTick(ms) {
    S.playhead = Math.max(0, Math.round(ms));
    el.timeCur.textContent = fmtTime(S.playhead);
    if (view) view.setPlayhead(S.playhead);
    if (bar) bar.draw();
    followPlayhead(S.playhead); /* 播放推进跨行时当前行跟着走 */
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

  /* 音轨下拉：只铺选项，选中值由调用方（载入工程 / 用户切换）决定 */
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
    el.trackSel.title = '音轨';
    return list;
  }

  /* 默认音轨：人声（打歌词最准，12-02 D13）。没有该轨就退回第 0 轨 */
  function pickDefaultTrack(list) {
    for (var i = 0; i < list.length; i++) {
      var lab = String((list[i] && list[i].label) || '');
      if (lab.indexOf('人声') === 0) return list[i].index != null ? +list[i].index : i;
    }
    return 0;
  }

  /* 上一个切轨遗留的 loadedmetadata 监听清理器：连切两次时旧监听必须作废，
   * 否则第二次的 seek 会被第一个 once 抢走（播放头跳到上一次的 resumeAt） */
  var trackPendingSeek = null;

  /* 切轨（12-02 D14）：只换音频与波形数据，保留 pxPerMs/viewStart/选区/循环/播放头/播放状态。
   * #trackSel change 与"默认轨加载失败回退"共用此入口。 */
  function switchTrack(t, onOk) {
    t = parseInt(t, 10);
    if (!isFinite(t)) t = 0;
    if (t === S.track) return;
    if (trackPendingSeek) { trackPendingSeek(); trackPendingSeek = null; }
    var resumeAt = S.playhead;
    var wasPlaying = !el.player.paused && !el.player.ended;
    S.track = t;
    el.trackSel.value = String(t);
    S.peaks = null; /* 新波形到位前按空态画，免得旧轨波形配新轨声音 */
    if (view) view.draw();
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

  function loadPeaks(track, keepView, onOk) {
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
      if (!view) return;
      /* 切轨走 keepView：保住当前缩放和视口，别把人弹回全曲（12-02 D14） */
      if (keepView) view.draw(); else view.fit();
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

  function applyLyrics(res) {
    res = res || {};
    closeWordEditor();
    S.meta = Object.assign({ title: '', artist: '', offset_ms: 0 }, res.meta || {});
    S.offsetApplied = Number(S.meta.offset_ms) || 0;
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
    applyEditorUI(); /* 模型就绪后再生成 textarea，建立本次加载的基线 */
    clearStatus();
    setLoopChip();
    refresh(true);
    if (view) view.fit();
    seekTo(S.lines.length ? S.lines[0].start_ms : 0, false);
  }

  function loadLyrics() {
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

  function editorValue() {
    return el.draftEditor ? String(el.draftEditor.value || '') : '';
  }

  /* 光标行高亮（12-02）：用 #draftMirror 量出光标所在"视觉行"的 y。
   * 绝不能按 "\n" 数行——一行可能较长，软折行会把 1 个逻辑行拆成 2~3 个视觉行，
   * 每折一次高亮就会整体错位上移一行（12-02 实测 34 逻辑行排成 39 视觉行）。 */
  function draftRowTop(text) {
    var m = el.draftMirror;
    var c = el.draftCaret;
    if (!m || !c) return 0;
    m.textContent = text;
    m.appendChild(c); /* 光标位置的小标记，量它的 offsetTop 就是该视觉行的顶 */
    return c.offsetTop;
  }

  /* 量出来的行位置缓存：滚动只改 translateY，不必每次把上万字重新灌进镜像层。
   * 缓存有效性按"整串文本 + 光标位 + 内容宽 + 行高"判：只比长度会漏掉等长替换/粘贴。 */
  var draftHlCache = { val: null, pos: -1, cw: -1, lh: 0, topA: 0, h: 0 };
  var draftHlRaf = 0;

  /* 同一帧内的多次触发（滚动会连发）只量一次 */
  function scheduleDraftHl() {
    if (draftHlRaf) return;
    draftHlRaf = requestAnimationFrame(function () { draftHlRaf = 0; syncDraftHl(); });
  }

  function syncDraftHl() {
    syncDraftGutter(); /* 行号槽与光标行高亮共用同一次调度（同一帧只跑一遍） */
    var ta = el.draftEditor;
    var hl = el.draftHl;
    var wrap = el.draftWrap;
    if (!ta || !hl || !wrap || !el.draftMirror || !el.draftCaret) return;
    if (ta.readOnly || !ta.value) { hl.hidden = true; return; }

    /* 文本框 → 左列表/波形：光标跨块才同步（同一块内移动不重复缩放）。
     * 列表/波形写到编辑器时会先把 lastPreBlock 设成目标块，这里就不会反向触发。 */
    if (!S.navGuard) {
      var navPos = ta.selectionStart == null ? 0 : ta.selectionStart;
      if (navPos > ta.value.length) navPos = ta.value.length;
      var navMeta = preBlockMeta();
      var blkNo = preBlockAtCaret(navPos, navMeta);
      if (blkNo !== S.lastPreBlock) {
        S.lastPreBlock = blkNo;
        if (blkNo > 0 && blkNo <= S.lines.length) {
          /* 光标跨块 = 选择该行：当前行与播放头一起移过去（合并后只有一个状态） */
          selectLine(blkNo - 1, { seek: true });
        }
      }
    }
    var val = ta.value;
    var pos = ta.selectionStart == null ? 0 : ta.selectionStart;
    if (pos > val.length) pos = val.length;
    var cw = ta.clientWidth;

    var cs = window.getComputedStyle(ta);
    var lh = parseFloat(cs.lineHeight);
    if (!isFinite(lh) || lh <= 0) lh = (parseFloat(cs.fontSize) || 13.5) * 1.8;

    var fresh = draftHlCache.val === val && draftHlCache.pos === pos &&
      draftHlCache.cw === cw && draftHlCache.lh === lh;
    if (!fresh) {
      /* 镜像层宽度取 textarea 的内容宽（clientWidth 已扣掉滚动条），折行点才一致 */
      el.draftMirror.style.width = cw + 'px';
      var lineStart = pos > 0 ? val.lastIndexOf('\n', pos - 1) + 1 : 0;
      var nl = val.indexOf('\n', pos);
      var lineEnd = nl < 0 ? val.length : nl;
      var topA = draftRowTop(val.slice(0, lineStart));
      var topB = draftRowTop(val.slice(0, lineEnd));
      /* 逻辑行被折成多行时整段高亮（与编辑器的"当前行"语义一致）。
       * 行数按行高归一化再乘回去，避免 offsetTop 取整误差逐行累积（3 行以上会看出偏）。 */
      var rows = Math.max(1, Math.round((topB - topA) / lh) + 1);
      draftHlCache = { val: val, pos: pos, cw: cw, lh: lh, topA: topA, h: rows * lh };
    }

    var top = draftHlCache.topA - (ta.scrollTop || 0);
    var h = draftHlCache.h;
    if (top + h < 0 || top > wrap.clientHeight) { hl.hidden = true; return; }
    hl.hidden = false;
    hl.style.height = h + 'px';
    hl.style.transform = 'translateY(' + Math.round(top) + 'px)';
  }

  /* ---------------------- 行号槽（按块显示） ----------------------
   * 每块（[字幕]+[语音]）一个号，位置靠 #draftMirror 逐行插零尺寸标记后读
   * offsetTop（写一次 + 读 N 次 = 一次布局），软折行不会让后面的号整体上移。
   * 滚动只改 inner 的 translateY，和 #draftHl 完全同一套机制。 */
  var GUTTER_MIN_W = 380;   /* 编辑区比这窄就整列藏掉（撞视频上限的窗口只剩 272px） */
  var gutterCache = { val: null, cw: -1, spanByLine: null };
  var gutterActive = null;

  /* 全文灌进镜像层、每行行首插一个零尺寸标记，读回每个逻辑行的视觉行顶。
   * 软折行时 tops[i] 仍是该逻辑行首所在视觉行的顶（不按行高乘）。 */
  function measureGutterLines(val) {
    var m = el.draftMirror;
    var parts = val.split('\n');
    var i;
    var frag = document.createDocumentFragment();
    var marks = [];
    for (i = 0; i < parts.length; i++) {
      var mk = document.createElement('span');
      mk.className = 'ln-mark';
      frag.appendChild(mk);
      marks.push(mk);
      if (parts[i]) frag.appendChild(document.createTextNode(parts[i]));
      if (i < parts.length - 1) frag.appendChild(document.createTextNode('\n'));
    }
    m.replaceChildren(frag);
    var tops = [];
    for (i = 0; i < parts.length; i++) tops.push(marks[i].offsetTop);
    return { parts: parts, tops: tops };
  }

  /* preprocessed：每块一个号，只标在该块 [字幕] 行；[语音] 与块间空行留空。
   * 分隔线画在每块 [语音] 行之后（块与块之间），末块下不画。 */
  function buildPreGutterRows(val) {
    var measured = measureGutterLines(val);
    var parts = measured.parts;
    var tops = measured.tops;
    var rows = [];
    var blocks = [];
    var cur = null;
    var no = 0;
    for (var i = 0; i < parts.length; i++) {
      var s = parts[i].trim();
      if (/^\[字幕\]/.test(s)) {
        no++;
        cur = { startLine: i, voiceLine: -1, no: no };
        blocks.push(cur);
        rows.push({ line: i, no: no, top: tops[i] });
      } else if (/^\[语音\]/.test(s) && cur && cur.voiceLine < 0) {
        cur.voiceLine = i;
      }
    }
    var separators = [];
    for (var k = 0; k < blocks.length - 1; k++) {
      var v = blocks[k].voiceLine;
      if (v >= 0 && v + 1 < parts.length) separators.push(tops[v + 1]);
    }
    return { rows: rows, tops: tops, separators: separators, blocks: blocks };
  }

  function syncDraftGutter() {
    var ta = el.draftEditor;
    var g = el.draftGutter;
    var gi = el.draftGutterInner;
    var gr = el.draftGrid;
    var gri = el.draftGridInner;
    var wrap = el.draftWrap;
    if (!ta || !g || !gi || !gr || !gri || !wrap) return;
    /* 窄模式只藏号列（.no-gutter），分隔线保留——它不占宽度 */
    wrap.classList.toggle('no-gutter', wrap.clientWidth > 0 && wrap.clientWidth < GUTTER_MIN_W);
    if (ta.readOnly || !ta.value) { g.hidden = true; gr.hidden = true; return; }
    g.hidden = false;
    gr.hidden = false;

    var cw = ta.clientWidth;
    var cs = window.getComputedStyle(ta);
    var lh = parseFloat(cs.lineHeight);
    if (!isFinite(lh) || lh <= 0) lh = (parseFloat(cs.fontSize) || 15) * 1.9;

    if (gutterCache.val !== ta.value || gutterCache.cw !== cw) {
      /* 与高亮层同一口径：content 宽取 textarea 的 clientWidth（已扣掉自身滚动条） */
      el.draftMirror.style.width = cw + 'px';
      var built = buildPreGutterRows(ta.value);
      var rows = built.rows;
      var box = document.createDocumentFragment();
      var spanByLine = {};
      var i;
      for (i = 0; i < rows.length; i++) {
        var s = document.createElement('span');
        s.className = 'draft-gutter-no';
        s.textContent = String(rows[i].no);
        s.style.top = rows[i].top + 'px';
        s.style.height = lh + 'px';
        s.style.lineHeight = lh + 'px';
        box.appendChild(s);
        spanByLine[rows[i].line] = s;
      }
      /* 光标落在 [语音] 行时也高亮本块号（块内两行同一号） */
      for (i = 0; i < built.blocks.length; i++) {
        var blk = built.blocks[i];
        var sp = spanByLine[blk.startLine];
        if (!sp) continue;
        if (blk.voiceLine >= 0) spanByLine[blk.voiceLine] = sp;
      }
      gi.replaceChildren(box);

      /* 分隔线画在每块 [语音] 之后（末块下不画） */
      var grid = document.createDocumentFragment();
      for (i = 0; i < built.separators.length; i++) {
        var ln = document.createElement('div');
        ln.className = 'draft-grid-line';
        ln.style.top = built.separators[i] + 'px';
        grid.appendChild(ln);
      }
      gri.replaceChildren(grid);

      gutterCache = { val: ta.value, cw: cw, spanByLine: spanByLine };
      gutterActive = null;
    }

    /* 光标所在逻辑行 → 它有没有号（元信息/壳行没有，就不高亮任何号） */
    var pos = ta.selectionStart == null ? 0 : ta.selectionStart;
    if (pos > ta.value.length) pos = ta.value.length;
    var line = 0;
    for (var p = ta.value.indexOf('\n'); p >= 0 && p < pos; p = ta.value.indexOf('\n', p + 1)) line++;
    var cur = gutterCache.spanByLine ? gutterCache.spanByLine[line] : null;
    if (cur !== gutterActive) {
      if (gutterActive) gutterActive.classList.remove('on');
      if (cur) cur.classList.add('on');
      gutterActive = cur;
    }
    var ty = 'translateY(' + Math.round(-(ta.scrollTop || 0)) + 'px)';
    gi.style.transform = ty;
    gri.style.transform = ty;
  }

  /* 切换工程时先清空编辑器（载入完成前不可编辑） */
  function resetEditor() {
    S.preBaseline = null;
    S.preGenRev = -1;
    S.lastPreBlock = -1;
    draftHlCache = { val: null, pos: -1, cw: -1, lh: 0, topA: 0, h: 0 };
    if (el.draftEditor) {
      el.draftEditor.readOnly = true;
      el.draftEditor.classList.add('disabled');
      if (el.draftWrap) el.draftWrap.classList.add('disabled');
      el.draftEditor.value = '载入中…';
      syncDraftHl();
    }
    updateDirtyUI();
  }

  function buildDoc() {
    var i;
    var now = new Date();
    var stamp = now.getFullYear() + '-' + two(now.getMonth() + 1) + '-' + two(now.getDate()) +
      'T' + two(now.getHours()) + ':' + two(now.getMinutes()) + ':' + two(now.getSeconds());
    /* v2 文档。行字段（words/text/start/end + ocr/asr 扩展字段）原样带上；
     * text 由 words 拼接、行 end = 末字 end；行 start 保留模型值
     * （raw 文本框的 [语音] 括号 start 是行起点，不按首字重推）。 */
    for (i = 0; i < S.lines.length; i++) {
      var pl = S.lines[i];
      if (pl.words && pl.words.length) {
        var buf = '';
        for (var wi = 0; wi < pl.words.length; wi++) buf += pl.words[wi].char;
        pl.text = buf;
        pl.end_ms = pl.words[pl.words.length - 1].end_ms;
      }
    }
    var meta = Object.assign({}, S.meta);
    meta.title = S.meta.title || '';
    meta.artist = S.meta.artist || '';
    meta.offset_ms = S.offsetApplied || 0;
    meta.updated_at = stamp;
    return { version: 2, meta: meta, lines: S.lines };
  }

  /* 切工程前把脏区落盘（文本区优先：先合并文本再整模型写盘，避免互相覆盖） */
  function flushZones() {
    return (S.dirty || preTextDirty()) ? saveAll() : Promise.resolve(true);
  }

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
    if (trackPendingSeek) { trackPendingSeek(); trackPendingSeek = null; }
    S.project = p;
    S.track = 0;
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
    S.preBaseline = null;
    S.preGenRev = -1;
    S.lastPreBlock = -1;
    S.navGuard = 0;
    resetEditor();
    applyEditorUI();
    clearStatus();
    updateDirtyUI();
    setLoopChip();
    setStatus('载入…');
    refresh(true);
    updateScroll();
    return Promise.all([loadPeaks(S.track), loadLyrics()]).then(function () {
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
  function applyRoute() {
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
  function goHome() {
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
  function cleanLocalPath(raw) {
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
  function onStartVideoInput() {
    var derived = deriveOcrPath(el.startVideo.value);
    var cur = el.startLyric.value.trim();
    if (derived && (!cur || cur === S.startAutoLyric)) {
      el.startLyric.value = derived;
      S.startAutoLyric = derived;
    }
  }

  function startImport() {
    var vpath = cleanLocalPath(el.startVideo.value);
    var lpath = cleanLocalPath(el.startLyric.value);
    if (!vpath) { el.startStatus.textContent = '先填写视频文件路径'; return; }
    el.startVideo.value = vpath;
    el.startLyric.value = lpath;
    el.btnStartUpload.disabled = true;
    el.startStatus.textContent = '导入中…';
    Api.importProject(vpath, lpath, el.startName.value).then(function (res) {
      return Api.projects().then(function (list) {
        fillProjects(list);
        var pp = res && res.preprocess;
        toast(pp ? ('预处理完成：' + pp.ocr_lines + ' 条字幕 / ' + pp.asr_tokens + ' 个语音 token / ' +
          pp.replaced + ' 处替换') : '素材已导入');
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

  function exportQrc() {
    if (!S.project) return;
    /* /lyrics/export 读磁盘 _qrc.txt。有未保存修改时先保存，
     * 保存成功（且期间没有新修改）才下载，避免导出旧版本；
     * 下载名仍由 Content-Disposition 决定（方案 §3.3）。 */
    if (!S.dirty && !preTextDirty()) { triggerExport(); return; }
    saveAll().then(function (ok) {
      if (ok) triggerExport();
      else toast('保存未完成，已取消导出');
    });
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

    /* Ctrl+S = 保存：两个按钮与快捷键统一走 saveAll（方案 §5.5）。 */
    if (ctrl && k === 's') {
      e.preventDefault();
      saveAll();
      return;
    }
    if (ctrl && k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (ctrl && k === 'y') { e.preventDefault(); redo(); return; }

    /* 焦点在输入框时其余快捷键一律不拦截（Enter 由字块条就地输入框自己提交，见 #wordEdit） */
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

    if (isEnter) { e.preventDefault(); openWordEditorAtCurrent(); return; }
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

  var waveHost = {
    getDurationMs: function () { return S.durationMs; },
    getLines: function () { return S.lines; },
    getCurrent: function () { return { line: S.curLine, word: S.curWord }; },
    getSelection: function () { return S.selection; },
    getPeaks: function () { return S.peaks; },
    beginEdit: function () { pushUndo(); },
    endEdit: function () { /* 拖动结束，快照已在 beginEdit 压栈 */ },
    onSeek: function (ms, seekAudio) {
      seekTo(ms, seekAudio !== false); /* seekTo 内部已把当前行同步到播放头 */
    },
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
    /* 点击字块 = 选中/再点取消（toggle）；边界拖动只对选中字开放 */
    onClickWord: function (line, word) {
      if (S.curLine === line && S.curWord === word) {
        S.curWord = -1;
        refresh(true);
      } else {
        /* 合并后跨行选字也要把播放头带过去，保持“当前行 = 播放头所在行” */
        setCurrent(line, word, { seek: line !== S.curLine });
      }
      /* 波形点字 → 左列表 active/滚动 + 文本框高亮所在块 */
      scrollListToLine(line);
      highlightPreBlock(line);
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

  /* 编辑器 textarea：脏位、光标行高亮、软折行重算。 */
  function bindEditor() {
    if (!el.draftEditor) return;
    /* 编辑框内容变化 → 编辑即暂停、脏位/按钮，并重算高亮（走节流） */
    el.draftEditor.addEventListener('input', function () {
      pausePlayback();   /* 编辑即暂停 */
      adoptCaretLine();  /* 播放跟随可能把当前行带走，动手时以光标所在块为准 */
      clearStatus();     /* 内容一变，旧的保存错误/提示就不再代表当前文本 */
      updateDirtyUI();
      scheduleDraftHl();
    });
    /* 光标行高亮：点、敲、选、滚 都要重算（补 document 级 selectionchange 兜住方向键）。
     * 全部走 rAF 节流：滚动一行会连发几次事件，每帧只量一次就够。 */
    ['keyup', 'mouseup', 'click', 'select', 'scroll'].forEach(function (ev) {
      el.draftEditor.addEventListener(ev, scheduleDraftHl);
    });
    el.draftEditor.addEventListener('focus', scheduleDraftHl);
    document.addEventListener('selectionchange', function () {
      if (document.activeElement === el.draftEditor) scheduleDraftHl();
    });
    /* 宽度一变折行点就全变（窗口缩放）——必须重算 */
    if (typeof ResizeObserver !== 'undefined' && el.draftWrap) {
      new ResizeObserver(function () { scheduleDraftHl(); }).observe(el.draftWrap);
    }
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

  function bindPanel() {
    /* 改字入口：字块条双击后的就地输入框（#wEdit 已随"当前字"面板删除，Enter 走同一入口） */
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
    el.lineList.addEventListener('click', function (e) {
      var row = e.target && e.target.closest ? e.target.closest('.line-item') : null;
      if (!row) return;
      var idx = parseInt(row.getAttribute('data-i'), 10);
      if (!isFinite(idx)) return;
      setCurrent(idx, 0, { seek: true });
      highlightPreBlock(idx);   /* 光标落到该块 [字幕] 行首（不 focus）；波形由 selectLine 展开 */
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
  /* 预处理 raw 编辑器状态（只读调试钩子）：供手工/自动化断言 */
  window.__preEditorState = function () {
    return {
      dirty: !!S.dirty,
      textDirty: preTextDirty(),
      editorState: el.editorState ? el.editorState.textContent : '',
      btnSyncDisabled: el.btnSync ? !!el.btnSync.disabled : null,
      btnEditorSyncDisabled: el.btnEditorSync ? !!el.btnEditorSync.disabled : null,
      draftVisible: !!(el.draftWrap && !el.draftWrap.hidden),
      rawPre: !!(el.draftWrap && el.draftWrap.classList.contains('raw-pre')),
      readOnly: !!(el.draftEditor && el.draftEditor.readOnly),
      curLine: S.curLine,
      curWord: S.curWord,
      activeZone: S.activeZone,
      lastPreBlock: S.lastPreBlock,
      selectionStart: el.draftEditor && el.draftEditor.selectionStart != null ? el.draftEditor.selectionStart : null,
      value: editorValue()
    };
  };
  /* 行号槽状态（只读调试钩子）：供手工/自动化断言号列、分隔线与窄模式 */
  window.__gutterState = function () {
    syncDraftGutter();
    var gi = el.draftGutterInner;
    var gri = el.draftGridInner;
    var wrap = el.draftWrap;
    var nums = gi ? Array.prototype.slice.call(gi.children) : [];
    var seps = gri ? Array.prototype.slice.call(gri.children) : [];
    var active = gi ? gi.querySelector('.draft-gutter-no.on') : null;
    return {
      hidden: el.draftGutter ? !!el.draftGutter.hidden : null,
      noGutter: !!(wrap && wrap.classList.contains('no-gutter')),
      numbers: nums.map(function (n) {
        return { text: n.textContent, top: parseFloat(n.style.top) };
      }),
      separators: seps.map(function (n) { return parseFloat(n.style.top); }),
      active: active ? active.textContent : '',
      markTops: el.draftMirror
        ? Array.prototype.slice.call(el.draftMirror.querySelectorAll('.ln-mark')).map(function (m) { return m.offsetTop; })
        : []
    };
  };
  window.__saveAll = function () { return saveAll(); };
  /* 三方导航调试钩子：手动跑一帧编辑器同步 / 模拟波形时间与字块点击 */
  window.__syncPreNav = function () {
    syncDraftHl();
    return { curLine: S.curLine, curWord: S.curWord, lastPreBlock: S.lastPreBlock };
  };
  window.__preNavFromTime = function (ms) {
    followPlayhead(ms);
    return { curLine: S.curLine, curWord: S.curWord, lastPreBlock: S.lastPreBlock };
  };
  window.__barClickWord = function (line, word) {
    barHost.onClickWord(line, word);
    return { curLine: S.curLine, curWord: S.curWord, lastPreBlock: S.lastPreBlock };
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
})();
