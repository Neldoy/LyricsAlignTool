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
    /* ---- 预处理 v2：模式与 raw 文本框（方案 §5） ---- */
    mode: 'legacy',          // 'preprocessed' | 'legacy'（默认 legacy，老工程行为不变）
    modeResolved: false,     // 模式是否已由项目列表 / 上传响应确定（缺省时回退看 /lyrics version）
    docVersion: 1,           // 当前歌词文档 version（v2 = 预处理工程）
    pendingMode: null,       // 导入响应带回来的 mode（列表还没刷新时先记住）
    startAutoLyric: '',      // 启动页上次自动带出的歌词路径（判断用户是否手动改过）
    playingLine: -1,         // 当前播放行下标（-1 = 无）；只在变化时更新 DOM
    rev: 0,                  // 模型修订号：每次置脏自增（保存在途期间的新编辑据此避免被回灌覆盖）
    savingAll: null,         // saveAll 在途 promise（防重入）
    preBaseline: null,       // 预处理模式 textarea 基线（上次生成/保存的内容）
    preGenRev: -1,           // 上次把 textarea 内容从模型生成时的 S.rev
    lastPreBlock: -1,        // 编辑器上次所在块号（1..N，-1 无）；三方导航防回环
    navGuard: 0,             // 导航同步重入保护（列表/波形 → 编辑器）
    /* ---- 批 2：双区同步模型（方案 §4） ---- */
    activeZone: 'wave',      // 'wave' | 'editor'
    lastDiskText: null,      // 打开 / 上次同步时的磁盘初稿文本（基线，可能含 CRLF）
    lastKnownHash: '',       // 上次磁盘快照 sha1（外部轮询的自写抑制用）
    draftReady: false,       // 是否绑定到工程内的初稿 txt
    draftName: '',
    zoneBusy: null,          // 正在自动同步的区切换 promise（防重入）
    /* ---- 批 3：外部文件监听（DESIGN §4.8.2） ---- */
    externalNotice: false,   // 编辑框有未保存内容 + 外部已改 → 提示态（D11）
    externalNoticeHash: '',  // 已提示过的外部版本 hash（同一版本只提示/警告一次）
    syncing: 0,              // 在途同步计数（轮询跳过：同步期间不判外部变化，防自写误报）
    pollTimer: 0,            // 外部监听轮询 timer id
    pollInFlight: false,     // 上一轮轮询 GET 未返回时跳过本轮（慢网络防重叠）
    pollEnabled: true,       // 测试开关（window.__draftPollSetEnabled）
    pollFails: 0,            // 连续失败轮数（网络抖动静默，连续 3 轮提示一次）
    pollWarned: false,       // 是否已就"监听中断"提示过
    pollSeq: 0               // 轮询代际：停表/新一轮使旧响应失效（防在途响应与新状态重叠）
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
  }

  /* 双区脏状态（D8）：波形区脏 = 模型自上次落盘有改动（S.dirty）；
   * 文本区脏 = 编辑框内容 ≠ 磁盘快照（editorIsDirty）。
   * 两个同步按钮都只在本区脏时启用，脏时描橙圈；激活区区边框高亮，
   * 冻结区有未提交内容时 #editorState 显示黄色"待同步"角标。 */
  function updateDirtyUI() {
    /* 新模式（预处理 v2）：只有一个脏状态，两个保存按钮都走 saveAll；
     * 不做双区 active/freeze，不碰初稿编辑器角标（方案 §5.5）。 */
    if (S.mode === 'preprocessed') {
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
      if (el.draftWrap) el.draftWrap.classList.remove('dirty-gutter');
      if (el.editorPanel) el.editorPanel.classList.remove('active-zone');
      if (el.waveWrap) el.waveWrap.classList.remove('active-zone');
      syncPreState();
      return;
    }
    var waveDirty = !!S.dirty;
    var edDirty = editorIsDirty();
    if (el.btnSync) {
      el.btnSync.disabled = !waveDirty || !S.project;
      el.btnSync.classList.toggle('dirty', waveDirty);
      el.btnSync.title = waveDirty ? '保存 (Ctrl+S) · 波形区有未保存的修改' : '保存 (Ctrl+S)';
    }
    if (el.btnEditorSync) {
      el.btnEditorSync.disabled = !edDirty || !S.draftReady;
      el.btnEditorSync.classList.toggle('dirty', edDirty);
      el.btnEditorSync.title = edDirty ? '保存修改 · 文本区有未保存的修改' : '保存修改（文本区）';
    }
    if (el.draftWrap) el.draftWrap.classList.toggle('dirty-gutter', edDirty);
    if (el.editorPanel) el.editorPanel.classList.toggle('active-zone', S.activeZone === 'editor');
    if (el.waveWrap) el.waveWrap.classList.toggle('active-zone', S.activeZone === 'wave');
    syncEditorState();
  }

  function markDirty() {
    S.dirty = true;
    S.rev++;
    updateDirtyUI();
  }

  /* ---------------------------- 模型工具 ---------------------------- */

  /* v2 行扩展字段（方案 §3.2）：加载 / 编辑 / 保存全程保留。
   * 只在源对象确实带该字段时复制——v1/legacy 行没有这些键，序列化结果与旧版逐字节一致。 */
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
     * 行 end 取末字 end；v1/legacy 仍按全行最小/最大算，口径不变。 */
    var isV2 = !!(raw && (('kind' in raw) || ('ocr_text' in raw) || ('asr_raw_text' in raw) || ('aligned' in raw)));
    var start = words.length ? words[0].start_ms : Math.round(Number(raw && raw.start_ms) || 0);
    var end = words.length ? words[0].end_ms : Math.round(Number(raw && raw.end_ms) || 0);
    if (isV2 && words.length) {
      if (raw.start_ms != null) start = Math.round(Number(raw.start_ms) || 0);
      end = words[words.length - 1].end_ms;
    } else {
      for (var k = 0; k < words.length; k++) {
        if (words[k].start_ms < start) start = words[k].start_ms;
        if (words[k].end_ms > end) end = words[k].end_ms;
      }
    }
    /* 只有行文本、没有逐字数据、且行起止有效时，按行起止均分出字块，保证可编辑。
     * 0 时长（start==end==0）的"待对齐"行保持 words 空：合并引擎新增的行就是这种，
     * 不能被伪造成从 0 开始的假字块。 */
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
    if (S.mode === 'preprocessed' && S.rev !== S.preGenRev) renderPreText(false);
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
      if (S.mode === 'preprocessed' && i === S.playingLine) cls += ' playing';
      /* 质量告警只留在 title 里，不再给行加 bad/warn 配色（列表保持黑字灰号） */
      if (elRow.className !== cls) elRow.className = cls;
      if (q.reasons.length) elRow.title = q.reasons.join('；');
      else if (elRow.title) elRow.title = '';
      elRow.children[0].textContent = String(i + 1);
      elRow.children[1].textContent = l.text || '';
      elRow.children[2].textContent = fmtDur(l.end_ms - l.start_ms);
    }
    el.lineCount.textContent = n + ' 行';
    /* 新模式跟随播放行；legacy 保持原行为（跟随选中行） */
    var focusRow = null;
    if (S.mode === 'preprocessed' && S.playingLine >= 0) {
      focusRow = el.lineList.querySelector('.line-item[data-i="' + S.playingLine + '"]');
    }
    if (!focusRow) focusRow = el.lineList.querySelector('.line-item.active');
    if (focusRow && focusRow.scrollIntoView) focusRow.scrollIntoView({ block: 'nearest' });
  }

  /* ==================== 预处理 v2：单文本框 raw 编辑器 ====================
   * 复用 #draftWrap/#draftEditor 的视觉、滚动与光标高亮，但内容不是 QRC 初稿，
   * 而是每行"字幕 + 语音"两块（块间空一行）：
   *   [字幕] [ocr_start_ms, ocr_dur_ms]OCR 文本
   *   [语音] [start_ms, dur_ms]穆(39800,120)桂(40080,560)英(41080,620)
   * [语音] 行逐字含时间（与输入对比文件同口径）；时间一律毫秒。
   * 此模式按块显示行号槽与分隔线（每块一个号，见 syncDraftGutter），不做 QRC 行解析。
   * legacy 工程仍走原来的初稿 txt 逻辑，不受影响。 */

  function preTextDirty() {
    if (S.mode !== 'preprocessed' || S.preBaseline == null) return false;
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

  /* 重新生成 textarea 内容。force=false 且 textarea 聚焦时不覆盖用户输入。 */
  function renderPreText(force) {
    if (S.mode !== 'preprocessed' || !el.draftEditor) return;
    var txt = buildPreText();
    S.preGenRev = S.rev;
    var focused = document.activeElement === el.draftEditor;
    if (force || !focused) {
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
    if (S.mode !== 'preprocessed' || !S.lines[i] || !el.draftEditor) return;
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

  /* 波形点击 → 列表/文本框：取包含 ms 的行，空隙取最近行；
   * 行变了才更新选中并刷左列表，随后高亮文本框并展开波形（同行不缩放）。 */
  function syncPreNavFromTime(ms) {
    if (S.mode !== 'preprocessed' || !S.lines.length) return;
    var idx = findPlayingLine(Math.max(0, Math.round(ms || 0)));
    if (idx < 0) return;
    if (idx !== S.curLine) {
      S.curLine = idx;
      S.curWord = -1;
      renderList();
      renderPanel();
      if (bar) bar.draw();
      zoomToLineIndex(idx); /* 波形换行也自动展开当前句（同行不缩放） */
    }
    scrollListToLine(idx);
    highlightPreBlock(idx);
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
    markDirty(); /* 模型已变；随后 saveAll 会把模型写盘 */
    refresh(true);
  }

  /* 新模式的 #editorState：只有 已保存 / 有修改 */
  function syncPreState() {
    if (!el.editorState) return;
    var dirty = !!S.project && (!!S.dirty || preTextDirty());
    var text = !S.project ? '未载入' : (dirty ? '有修改' : '已保存');
    if (el.editorState.textContent !== text) el.editorState.textContent = text;
    el.editorState.classList.toggle('warn', text === '有修改');
    el.editorState.classList.remove('notice');
    el.editorState.title = text === '有修改'
      ? '有未保存的修改（Ctrl+S 保存）'
      : (text === '已保存' ? '内容与上次保存一致' : '字幕 / 语音文本框');
  }

  /* 模式切换：两种模式都用 #draftWrap；preprocessed 加 raw-pre 标记，
   * 行号槽/分隔线按块显示（每块一个号），不启初稿轮询。 */
  function applyModeUI() {
    var pre = S.mode === 'preprocessed';
    if (el.draftWrap) {
      el.draftWrap.hidden = false;
      el.draftWrap.classList.toggle('raw-pre', pre);
    }
    if (el.btnImport) {
      el.btnImport.disabled = pre;
      el.btnImport.title = pre
        ? '新工程以 OCR 对比文件为准，不支持均分导入初稿'
        : '导入初稿 txt（按音轨时长均分）';
    }
    if (pre) {
      stopDraftPolling();
      S.draftReady = false;
      S.draftName = '';
      S.lastDiskText = null;
      S.lastKnownHash = '';
      S.externalNotice = false;
      S.externalNoticeHash = '';
      if (el.draftEditor) {
        el.draftEditor.readOnly = false;
        el.draftEditor.classList.remove('disabled');
        if (el.draftWrap) el.draftWrap.classList.remove('disabled');
      }
      if (el.editorPanel) el.editorPanel.classList.remove('active-zone');
      if (el.waveWrap) el.waveWrap.classList.remove('active-zone');
      if (el.editorFileName) {
        var pn = S.project ? (S.project.name || S.project.id) : '';
        el.editorFileName.textContent = pn || '—';
        el.editorFileName.title = '工程：' + (pn || '—') + ' · 字幕 / 语音文本框';
      }
      renderPreText(true);
    } else {
      S.preBaseline = null;
      S.preGenRev = -1;
      S.lastPreBlock = -1;
    }
    updateDirtyUI();
  }

  /* ------------------------- 播放行（方案 §5.3/§5.4） ------------------------- */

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

  function setPlayingClassOn(container, sel, prev, next) {
    if (!container) return;
    if (prev >= 0) {
      var old = container.querySelector(sel + '[data-i="' + prev + '"]');
      if (old) old.classList.remove('playing');
    }
    if (next >= 0) {
      var now = container.querySelector(sel + '[data-i="' + next + '"]');
      if (now) now.classList.add('playing');
    }
  }

  /* 播放行只在变化时更新 class/滚动；textarea 聚焦时只更新 class，不滚动不覆盖。 */
  function updatePlayingLine(ms) {
    if (S.mode !== 'preprocessed') return;
    var idx = S.lines.length ? findPlayingLine(Math.max(0, Math.round(ms || 0))) : -1;
    if (idx === S.playingLine) return;
    var prev = S.playingLine;
    S.playingLine = idx;
    setPlayingClassOn(el.lineList, '.line-item', prev, idx);
    if (idx < 0) return;
    if (document.activeElement === el.draftEditor) return;
    var row = el.lineList ? el.lineList.querySelector('.line-item[data-i="' + idx + '"]') : null;
    if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
  }

  /* ------------------------------- 保存（方案 §5.5） ------------------------------- */

  /* 保存响应回灌：doc = v2 文档（normalize 后的权威版本）。 */
  function applySavedDoc(doc) {
    if (!doc) { S.dirty = false; updateDirtyUI(); return; }
    if (doc.version != null) S.docVersion = Number(doc.version) || S.docVersion;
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
      S.playingLine = -1;
    } else {
      S.curLine = clamp(S.curLine, 0, S.lines.length - 1);
      var l = S.lines[S.curLine];
      var maxW = l.words && l.words.length ? l.words.length - 1 : 0;
      S.curWord = S.curWord < 0 ? -1 : clamp(S.curWord, 0, maxW);
    }
    S.playingLine = -1;
    if (S.mode === 'preprocessed') renderPreText(true); /* 基线随响应 doc 重置 */
    refresh(true);
    updatePlayingLine(S.playhead);
    updateDirtyUI();
  }

  /* 新工程唯一保存入口：#btnSync / #btnEditorSync / Ctrl+S / 导出前都走这里。
   * 1) textarea 脏就先解析并更新模型（解析失败直接中止，不改模型）；
   * 2) 记下修订号（S.rev）后 POST /lyrics/save；
   * 3) 响应回来时若期间模型或文本又变了，不回灌、不清脏。 */
  function saveAll() {
    if (!S.project) return Promise.resolve(false);
    if (S.mode !== 'preprocessed') return syncWave(true);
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
      var extra = res && res.qrc_name ? ('QRC：' + res.qrc_name) : 'lyrics.json 与 QRC 已保存';
      setStatus('已保存', false, extra);
      toast('已保存');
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

  /* 右侧面板改为歌词文件编辑器（#editorPanel / #draftEditor，批 2 可编辑）。
   * 这里只刷新随选中状态联动的东西：竖条"添字/删字"可用性、双区脏位/角标/按钮。
   * 行文本/偏移输入框已随"当前字/当前行"面板删除。 */
  function renderPanel() {
    var w = curWord();
    var hasWord = !!w;
    if (el.btnAddWord) el.btnAddWord.disabled = !hasWord;
    if (el.btnDelWord) el.btnDelWord.disabled = !hasWord;
    /* 本行波形：legacy 语义是"缩放到选中字所在行"，没选中字就灰着（Q6）；
     * preprocessed 只按行导航（curWord=-1），改为按当前句（S.curLine）工作。 */
    if (el.btnZoomLine) {
      if (S.mode === 'preprocessed') {
        var hasLine = !!(S.lines.length && S.curLine >= 0 && S.curLine < S.lines.length);
        el.btnZoomLine.disabled = !hasLine;
        el.btnZoomLine.title = '本行波形：展开到当前句';
      } else {
        el.btnZoomLine.disabled = !hasWord;
        el.btnZoomLine.title = '本行波形：缩放到选中字所在行（先选中一个字 / Z）';
      }
    }
    updateDirtyUI(); /* 含 #editorState 角标与双区高亮 */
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
   * 快照 → 变更 → 清理空行 → 重拼行 → 入撤销栈 → 重绘。
   * opts.keepEmpty：保留 0 字行 —— 合并引擎产生的"待对齐"行 words 为空，
   * 不能被当垃圾清掉（行文本仍要写回 txt）。 */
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
           * 否则下一次保存会把该行从初稿 txt 里永久写没；只清真正无字无文本的空行 */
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

  /* 改整行文本入口（#lineText / #btnApplyText）已随"当前行"面板移除；
   * 改整行统一走右侧初稿编辑器的文本合并引擎（下方 §5 引擎）。 */

  /* ------------- 初稿文本解析 / 文本→时间合并引擎（方案 §5，批 2） ------------- */

  function asInt(v) {
    var n = Math.round(Number(v));
    return isFinite(n) ? n : 0;
  }

  /* 与后端 parse_lyrics_text 同语义（app/lyrics_store.py）：
   * 去 <QrcInfos> 壳；[ti:][ar:][al:][offset:][by:] 进 meta；
   * `[start,dur]字(start,dur)...` → 行/字；无时间行 → 纯文本行（words 空）。
   * 壳 / 行格式破损 → 抛错：调用方必须中止（不合并、不落盘）。 */
  function parseDraftText(text) {
    var src = String(text == null ? '' : text);
    var content = src;
    if (/<QrcInfos/i.test(src) || src.indexOf('LyricContent="') >= 0) {
      var shell = src.match(/LyricContent="([\s\S]*?)"\s*\/>/);
      if (!shell) throw new Error('QRC 壳破损：找不到完整的 LyricContent="…"/>');
      content = shell[1];
      /* 壳外残留检测：除标准壳结构外，LyricContent 前后不得有其他内容，
       * 否则按"壳破损"中止（避免静默丢弃用户写在壳外的行） */
      var before = src.slice(0, shell.index)
        .replace(/<\/?(?:QrcInfos|QrcHeadInfo|LyricInfo)\b[^>]*>/gi, '')
        .replace(/<Lyric_\d+\b[^>]*$/gi, '')
        .trim();
      var after = src.slice(shell.index + shell[0].length)
        .replace(/<\/?(?:QrcInfos|LyricInfo)\b[^>]*>/gi, '')
        .trim();
      if (before || after) {
        throw new Error('QRC 壳外存在无法识别的内容：' + (before + ' ' + after).trim().slice(0, 40));
      }
    }
    var meta = { title: '', artist: '', offset_ms: 0 };
    var lines = [];
    var rows = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    var headRe = /^\[(ti|ar|al|offset|by):(.*)\]$/;
    var lineRe = /^\[(\d+),(\d+)\](.*)$/;
    for (var li = 0; li < rows.length; li++) {
      var s = rows[li].trim();
      if (!s) continue;
      var hm = s.match(headRe);
      if (hm) {
        var key = hm[1];
        var val = hm[2];
        if (key === 'ti') meta.title = val;
        else if (key === 'ar') meta.artist = val;
        else if (key === 'al') meta.album = val;
        else if (key === 'offset') meta.offset_ms = asInt(val);
        /* by 只写不读（lyrics_to_qrc 固定 [by:]），与后端一致 */
        continue;
      }
      var lm = s.match(lineRe);
      if (lm) {
        var start = parseInt(lm[1], 10);
        var dur = parseInt(lm[2], 10);
        var body = lm[3];
        var words = [];
        var rest = body.replace(/([^()]+?)\((\d+),(\d+)\)/g, function (all, ch, ws, wd) {
          ch = ch.trim();
          if (ch) {
            words.push({
              char: ch,
              start_ms: parseInt(ws, 10),
              end_ms: parseInt(ws, 10) + parseInt(wd, 10)
            });
          }
          return '';
        });
        if (/[()]/.test(rest)) {
          throw new Error('第 ' + (li + 1) + ' 行字标注破损：' + s.slice(0, 40));
        }
        var lineText = '';
        var end;
        if (words.length) {
          for (var wi = 0; wi < words.length; wi++) lineText += words[wi].char;
          end = words[words.length - 1].end_ms;
        } else {
          lineText = body.trim();
          end = start + dur;
        }
        lines.push({ start_ms: start, end_ms: end, text: lineText, words: words });
        continue;
      }
      if (s.charAt(0) === '<') continue; /* 壳残留行，与后端一致跳过 */
      if (s.charAt(0) === '[') {
        throw new Error('第 ' + (li + 1) + ' 行格式破损：' + s.slice(0, 40));
      }
      lines.push({ start_ms: 0, end_ms: 0, text: s, words: [] }); /* 纯文本行 = 待对齐 */
    }
    return { meta: meta, lines: lines };
  }

  function copyWords(words) {
    var out = [];
    for (var i = 0; i < (words || []).length; i++) {
      out.push({ char: words[i].char, start_ms: words[i].start_ms, end_ms: words[i].end_ms });
    }
    return out;
  }

  /* timeTouched 判定：字时间标注（(start,end) 序列）+ 行 start 与快照完全一致 → false */
  function lineTimesEqual(a, b) {
    if (!a || !b) return false;
    if (a.start_ms !== b.start_ms) return false;
    var wa = a.words || [];
    var wb = b.words || [];
    if (wa.length !== wb.length) return false;
    for (var i = 0; i < wa.length; i++) {
      if (wa[i].start_ms !== wb[i].start_ms || wa[i].end_ms !== wb[i].end_ms) return false;
    }
    return true;
  }

  /* 整行文本完全相同的单调锚定（LCS）+ 锚点间剩余行按顺序配对。
   * 返回 newRows 每行对应的 base 行下标（-1 = 无对应）。
   * 行数 ≤ 数百，O(n·m) 可接受；重复文本行也能靠单调性配对。 */
  function matchRows(newRows, baseRows) {
    var n = newRows.length;
    var m = baseRows.length;
    var map = [];
    var i;
    var j;
    for (i = 0; i < n; i++) map.push(-1);
    if (!n || !m) return map;
    var dp = [];
    for (i = 0; i <= n; i++) {
      var row = [];
      for (j = 0; j <= m; j++) row.push(0);
      dp.push(row);
    }
    for (i = n - 1; i >= 0; i--) {
      for (j = m - 1; j >= 0; j--) {
        dp[i][j] = newRows[i].text === baseRows[j].text
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    var anchors = [];
    i = 0;
    j = 0;
    while (i < n && j < m) {
      if (newRows[i].text === baseRows[j].text && dp[i][j] === dp[i + 1][j + 1] + 1) {
        anchors.push([i, j]);
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        i++;
      } else {
        j++;
      }
    }
    var prevN = -1;
    var prevB = -1;
    for (var k = 0; k <= anchors.length; k++) {
      var aN = k < anchors.length ? anchors[k][0] : n;
      var aB = k < anchors.length ? anchors[k][1] : m;
      var pairs = Math.min(aN - prevN - 1, aB - prevB - 1);
      for (var t = 0; t < pairs; t++) map[prevN + 1 + t] = prevB + 1 + t;
      if (k < anchors.length) map[aN] = aB;
      prevN = aN;
      prevB = aB;
    }
    return map;
  }

  /* 配对行 timeTouched == false：保留内存时间（含未同步的拖动），只按规则换文本。
   * 同字数 → 按位替换字、时间全保留；字数不同 → realignWords（公共前后缀保留）。 */
  function keepModelTiming(old, newText) {
    var out = copyLineExtras({
      start_ms: old.start_ms,
      end_ms: old.end_ms,
      text: old.text,
      words: copyWords(old.words)
    }, old);
    if (!out.words.length) { /* 本就是"待对齐"行：文本换掉，仍无字 */
      out.text = newText;
      return out;
    }
    if (out.text === newText) return out;
    var chars = Array.from(newText.replace(/\s+/g, ''));
    if (!chars.length) { out.words = []; out.text = newText; return out; }
    if (chars.length === out.words.length) {
      for (var i = 0; i < chars.length; i++) out.words[i].char = chars[i];
    } else {
      out.words = realignWords(out.words, chars);
    }
    reflowLine(out); /* 行 end = 末字 end */
    return out;
  }

  /* 合并引擎核心（纯函数）：模型行 × 新解析行 × 上次磁盘快照行 → 新模型行。
   * - 整行文本锚定（LCS）+ 锚点间顺序配对；
   * - timeTouched=false（文件没改这行的时间标注）→ 保留内存时间，只应用文本变化；
   * - timeTouched=true → 整行以文件为准（文本+时间都采用解析值）；
   * - 新文件多出的行 → 新增"待对齐"行（words 空）；模型多出的行 → 丢弃。 */
  function mergeModel(modelLines, parsedLines, snapshotLines) {
    modelLines = modelLines || [];
    snapshotLines = snapshotLines || [];
    var mapModel = matchRows(parsedLines, modelLines);
    var mapSnap = matchRows(parsedLines, snapshotLines);
    var merged = [];
    for (var i = 0; i < parsedLines.length; i++) {
      var p = parsedLines[i];
      var mi = mapModel[i];
      var si = mapSnap[i];
      if (mi < 0) {
        /* 新行：自带逐字时间标注 → 直接采用文件时间（一步完成对齐）；
         * 无标注（纯文本）→ 待对齐 */
        if (p.words && p.words.length) {
          merged.push({ start_ms: p.start_ms, end_ms: p.end_ms, text: p.text, words: copyWords(p.words) });
        } else {
          merged.push({ start_ms: 0, end_ms: 0, text: p.text, words: [] });
        }
        continue;
      }
      var touched = si < 0 || !lineTimesEqual(p, snapshotLines[si]);
      if (touched) {
        merged.push({
          start_ms: p.start_ms,
          end_ms: p.end_ms,
          text: p.text,
          words: copyWords(p.words)
        });
      } else {
        merged.push(keepModelTiming(modelLines[mi], p.text));
      }
    }
    return merged;
  }

  /* 文本 → 模型合并（编辑框保存 / 外部修改共用同一引擎）。
   * 解析失败抛错：调用方必须中止，不合并不落盘。返回是否提交了模型。
   * 合并结果与现模型逐字节一致（如外部只改了壳/头字段）→ 不压撤销栈、不置脏，
   * 避免 2s 轮询把"只动了 SaveTime 的外部保存"误标成待同步。 */
  function mergeDraftText(newText) {
    var parsed = parseDraftText(newText); /* ← 破损时在这里抛 */
    var snapshotLines = [];
    if (S.lastDiskText != null) {
      try {
        snapshotLines = parseDraftText(S.lastDiskText).lines;
      } catch (e) {
        snapshotLines = []; /* 快照坏了：全部按"文件改了时间"处理（以文件为准） */
      }
    }
    var merged = mergeModel(S.lines, parsed.lines, snapshotLines);
    var sameLines = JSON.stringify(merged) === JSON.stringify(S.lines);
    var keepLine = S.curLine;
    var keepWord = S.curWord;
    if (!sameLines) {
      var ok = commitEdit(function () {
        S.lines = merged;
        return { line: Math.max(0, keepLine), word: Math.max(0, keepWord) };
      }, { keepEmpty: true });
      if (!ok) return { ok: false, same: false };
    }
    /* meta 一并以编辑框/文件为准（[ti:][ar:][offset:] 改了要能写回） */
    var metaChanged = S.meta.title !== parsed.meta.title ||
      S.meta.artist !== parsed.meta.artist ||
      (S.offsetApplied || 0) !== (parsed.meta.offset_ms || 0);
    S.meta.title = parsed.meta.title;
    S.meta.artist = parsed.meta.artist;
    S.offsetApplied = parsed.meta.offset_ms || 0;
    if (sameLines && !metaChanged) return { ok: true, same: true }; /* 全同：选中态/撤销栈/脏位原样 */
    if (!sameLines) {
      /* 恢复提交前选中（commitEdit 会把"未选中"-1 夹成 0；行可能被清理，clamp 兜底） */
      S.curLine = S.lines.length ? clamp(keepLine, 0, S.lines.length - 1) : -1;
      var l = S.curLine >= 0 ? S.lines[S.curLine] : null;
      var maxW = l && l.words && l.words.length ? l.words.length - 1 : 0;
      S.curWord = keepWord < 0 ? -1 : clamp(keepWord, 0, maxW);
    }
    refresh(true);
    return { ok: true, same: false };
  }

  /* 落盘前的"裸文本行补缺"：磁盘初稿里**无行级时间、无逐字标注**的行（`start==end==0`）
   * 在后端加载时会被丢弃，模型里不存在；整模型重序列化会把它们从 txt 里抹掉。
   * 这里按磁盘顺序把它们补进模型为待对齐行。
   * 只增不改：带行时间/带字的行、模型的增删改一律以模型为准；
   * 且仅用于波形区直存路径（文本区保存以编辑框文本为权威，跳过）。 */
  function adoptDiskBareRows() {
    if (S.lastDiskText == null) return;
    var parsed;
    try { parsed = parseDraftText(S.lastDiskText); } catch (e) { return; }
    var insertAt = 0;
    for (var i = 0; i < parsed.lines.length; i++) {
      var p = parsed.lines[i];
      if (!p.text) continue;
      var found = -1;
      for (var j = insertAt; j < S.lines.length; j++) {
        if (S.lines[j].text === p.text) { found = j; break; }
      }
      if (found >= 0) { insertAt = found + 1; continue; }
      /* 只补真裸行（无行级时间、无逐字标注）；行级时间行后端不会丢，不在此列 */
      if (p.start_ms !== 0 || p.end_ms !== 0) continue;
      if (p.words && p.words.length) continue;
      S.lines.splice(insertAt, 0, { start_ms: 0, end_ms: 0, text: p.text, words: [] });
      insertAt++;
    }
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
    /* 待对齐行（有文本、无字）不能并入：字块拼接会让它的文本被重拼吞掉 */
    if (nx && (!nx.words || !nx.words.length) && nx.text) return null;
    var at = l.words.length;
    l.words = l.words.concat((nx && nx.words) || []);
    S.lines.splice(S.curLine + 1, 1);
    return { line: S.curLine, word: at };
  }

  function opMergePrev() {
    var l = curLine();
    if (!l || S.curLine <= 0) return null;
    /* 任一端是待对齐行（有文本、无字）→ 拒绝，避免文本被吞（与 opMergeNext 对称） */
    if ((!l.words || !l.words.length) && l.text) return null;
    var pv = S.lines[S.curLine - 1];
    if (!pv) return null;
    if ((!pv.words || !pv.words.length) && pv.text) return null;
    var at = pv.words ? pv.words.length : 0;
    pv.words = (pv.words || []).concat(l.words || []);
    S.lines.splice(S.curLine, 1);
    return { line: S.curLine - 1, word: at };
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
    if (S.mode === 'preprocessed') {
      toast('新工程暂不支持拆行（会丢失 OCR/ASR 对照字段）');
      return;
    }
    if (!commitEdit(function () { return opSplitLine(S.curWord); })) {
      toast(S.curWord <= 0 ? '本行首字无法拆行（会把整行拆空）' : '无法拆行');
    }
  }

  function mergeNextLine() {
    if (S.mode === 'preprocessed') {
      toast('新工程暂不支持并（会丢失 OCR/ASR 对照字段）');
      return;
    }
    if (!commitEdit(opMergeNext)) {
      var nx = S.lines[S.curLine + 1];
      toast(nx && (!nx.words || !nx.words.length) && nx.text
        ? '下一行是待对齐行（无字），不能并入'
        : '没有下一行可并入');
    }
  }

  function mergePrevLine() {
    if (S.mode === 'preprocessed') {
      toast('新工程暂不支持并（会丢失 OCR/ASR 对照字段）');
      return;
    }
    if (!commitEdit(opMergePrev)) {
      var pv = S.curLine > 0 ? S.lines[S.curLine - 1] : null;
      var isPending = function (ln) { return ln && (!ln.words || !ln.words.length) && ln.text; };
      toast(isPending(pv) || isPending(S.lines[S.curLine])
        ? '待对齐行（无字）不能并入'
        : '没有上一行可并入');
    }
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

  /* 缩放到"选中字所在行"：没有选中字就什么也不做（按钮此时是禁用的，Z 键同理） */
  function zoomToLine() {
    /* preprocessed：按当前句（行）展开，不要求选中字 */
    if (S.mode === 'preprocessed') {
      if (S.curLine >= 0 && S.curLine < S.lines.length) zoomToLineIndex(S.curLine);
      return;
    }
    if (!curWord() || !view) return;
    var l = curLine();
    if (!l) return;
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
    updatePlayingLine(v);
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
    updatePlayingLine(S.playhead);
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
    /* 模式回退判定（方案 §5.6）：优先用项目列表 / 上传响应给的 mode；
     * 缺失时看文档 version：>= 2 → 预处理，否则 legacy。 */
    S.docVersion = Number(res.version) || 1;
    if (!S.modeResolved) {
      S.mode = S.docVersion >= 2 ? 'preprocessed' : 'legacy';
      S.modeResolved = true;
    }
    applyModeUI();
    S.meta = Object.assign({ title: '', artist: '', offset_ms: 0 }, res.meta || {});
    S.offsetApplied = Number(S.meta.offset_ms) || 0;
    var list = res.lines || [];
    S.lines = [];
    for (var i = 0; i < list.length; i++) S.lines.push(normLine(list[i]));
    S.curLine = S.lines.length ? 0 : -1;
    S.curWord = -1; /* 打开项目默认不选中字：点击波形只移播放轴 */
    S.selection = null;
    S.playRange = null;
    S.playingLine = -1;
    S.undo = [];
    S.redo = [];
    S.dirty = false;
    if (S.mode === 'preprocessed') renderPreText(true); /* 建立本次加载的 textarea 基线 */
    el.saveState.classList.remove('err');
    updateDirtyUI();
    setLoopChip();
    refresh(true);
    if (view) view.fit();
    seekTo(S.lines.length ? S.lines[0].start_ms : 0, false);
  }

  function importRawText(text) {
    if (!S.project) return Promise.resolve();
    /* 新工程以 lyrics_ocr.txt + v2 为准，不支持"均分导入初稿"（会丢 OCR/ASR 对照） */
    if (S.mode === 'preprocessed') {
      toast('新工程不支持导入初稿；请重新导入 OCR 对比文件');
      return Promise.resolve(false);
    }
    var id = S.project.id;
    /* 这条链要等 waitDuration（时长未知最长 10s），期间完全可能切工程：
     * 每一步都要拿请求时的工程 id 复核，否则 A 的初稿会被均分导入到 B */
    var stale = function () { return !S.project || S.project.id !== id; };
    /* 时长拿不到就传 0，后端会自己读视频头兜底（契约 §2 import） */
    return waitDuration().then(function (dur) {
      if (stale()) return null;
      setStatus('按音轨时长均分初稿…');
      return Api.importLyrics(id, text, dur || 0);
    }).then(function (res) {
      if (stale() || !res) return null;
      if (Array.isArray(res.lines) && res.lines.length) {
        applyLyrics(res); /* import 直接回已落盘 doc，省一次 GET */
        setStatus('就绪');
        toast('初稿已按音轨时长均分');
        return null;
      }
      return Api.lyrics(id).then(function (doc) {
        if (stale()) return null;
        applyLyrics(doc);
        setStatus('就绪');
        toast('初稿已按音轨时长均分');
      });
    }).catch(function (e) {
      if (stale()) return;
      setStatus('导入初稿失败：' + e.message, true);
      toast('导入初稿失败：' + e.message);
    });
  }

  function loadLyrics() {
    if (!S.project) return Promise.resolve();
    var id = S.project.id;
    return Api.lyrics(id).then(function (res) {
      if (!S.project || S.project.id !== id) return null; /* 切工程丢旧响应 */
      if ((!res.lines || !res.lines.length) && res.raw_text) {
        return importRawText(res.raw_text);
      }
      applyLyrics(res);
      setStatus('就绪');
      return null;
    }).catch(function (e) {
      if (!S.project || S.project.id !== id) return;
      setStatus('歌词加载失败：' + e.message, true);
    });
  }

  /* --------------- 初稿编辑器 + 双区同步（方案 §4，批 2） --------------- */

  var NO_DRAFT_HINT = '工程内无初稿 txt（lyrics_qrc_*.txt），编辑器不可用。';

  /* textarea 的 value 会把 \r\n 归一成 \n，基线比较前先同样归一 */
  function editorNorm(text) {
    return String(text == null ? '' : text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  }

  function editorValue() {
    return el.draftEditor ? String(el.draftEditor.value || '') : '';
  }

  function editorIsDirty() {
    return !!(S.draftReady && S.lastDiskText != null &&
      editorValue() !== editorNorm(S.lastDiskText));
  }

  /* 编辑器状态角标：#editorState 文案 / 颜色。
   * 优先级（DESIGN §4.8.2）：未载入 > 无初稿 > 外部已修改(notice，红) > 待同步(warn，黄) > 已同步。
   * 「外部已修改」必须优先于「待同步」：D11 场景恰恰是"编辑框脏 + 外部又改"，
   * 若"待同步"优先，该提示在冲突现场永远不可见。 */
  function syncEditorState() {
    if (!el.editorState) return;
    var text;
    if (!S.project) text = '未载入';
    else if (!S.draftReady) text = '无初稿';
    else if (S.externalNotice) text = '外部已修改';
    else if (editorIsDirty()) text = '待同步';
    else text = '已同步';
    el.editorState.textContent = text;
    el.editorState.classList.toggle('warn', text === '待同步');
    el.editorState.classList.toggle('notice', text === '外部已修改');
    if (text === '待同步') {
      el.editorState.title = '编辑框内容未写回初稿（点「保存修改」或切到波形区会自动同步）';
    } else if (text === '外部已修改') {
      el.editorState.title = '磁盘初稿被外部修改；编辑框内容未被覆盖。点「保存修改」将以编辑框为准（会先确认）';
    } else {
      el.editorState.title = '初稿编辑器';
    }
  }

  function setEditorFileLabel(name) {
    if (!el.editorFileName) return;
    el.editorFileName.textContent = name || '—';
    el.editorFileName.title = name ? ('初稿文件：' + name) : '工程内未找到初稿 txt';
  }

  /* 编辑器载入磁盘初稿（GET /lyrics/draft 响应）：建立双区基线 */
  function applyDraftInfo(res) {
    res = res || {};
    S.draftReady = true;
    S.draftName = String(res.name || '');
    S.lastDiskText = String(res.text == null ? '' : res.text);
    S.lastKnownHash = String(res.hash || '');
    setEditorFileLabel(S.draftName);
    if (el.draftEditor) {
      el.draftEditor.readOnly = false;
      el.draftEditor.classList.remove('disabled');
      if (el.draftWrap) el.draftWrap.classList.remove('disabled');
      el.draftEditor.value = S.lastDiskText;
      syncDraftHl();
    }
    updateDirtyUI();
    startDraftPolling(); /* 工程载入成功 → 启动外部修改监听（DESIGN §4.8.2） */
  }

  function applyDraftMissing(msg) {
    S.draftReady = false;
    S.draftName = '';
    S.lastDiskText = null;
    S.lastKnownHash = '';
    setEditorFileLabel('');
    if (el.draftEditor) {
      el.draftEditor.readOnly = true;
      el.draftEditor.classList.add('disabled');
      if (el.draftWrap) el.draftWrap.classList.add('disabled');
      el.draftEditor.value = msg || NO_DRAFT_HINT;
      syncDraftHl();
    }
    stopDraftPolling();
    updateDirtyUI();
  }

  /* 光标行高亮（12-02）：用 #draftMirror 量出光标所在"视觉行"的 y。
   * 绝不能按 "\n" 数行——初稿一行可能上百字，软折行会把 1 个逻辑行拆成 2~3 个视觉行，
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
    if (S.mode === 'preprocessed' && !S.navGuard) {
      var navPos = ta.selectionStart == null ? 0 : ta.selectionStart;
      if (navPos > ta.value.length) navPos = ta.value.length;
      var navMeta = preBlockMeta();
      var blkNo = preBlockAtCaret(navPos, navMeta);
      if (blkNo !== S.lastPreBlock) {
        S.lastPreBlock = blkNo;
        if (blkNo > 0 && blkNo <= S.lines.length) {
          S.curLine = blkNo - 1;
          S.curWord = -1;
          renderList();               /* 只刷左列表 active/滚动，不重建文本框 */
          renderPanel();
          if (bar) bar.draw();        /* 清掉字块条上的旧当前字 */
          scrollListToLine(S.curLine);
          zoomToLineIndex(S.curLine);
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

  /* ---------------------- 歌词行号槽（12-02 批 6） ----------------------
   * 只给"歌词行"编号 1..N，口径与左侧歌词行列表、字块条的"第 N/19 行"一致。
   * 哪行算歌词行严格照 parseDraftText 的建行规则：非空、不是 [ti:]/[ar:]/[al:]/[offset:]/[by:]、
   * 不是 '<' 开头的 QRC 壳行、不是半截的 '[' 破损行——其余都算（含纯文本的"待对齐行"）。
   * 位置靠 #draftMirror 逐行插零尺寸标记后读 offsetTop（写一次 + 读 N 次 = 一次布局），
   * 所以软折行（1 个逻辑行排成 2~3 个视觉行）不会让后面的号整体上移。
   * 滚动只改 inner 的 translateY，和 #draftHl 完全同一套机制。 */
  var GUTTER_MIN_W = 380;   /* 编辑区比这窄就整列藏掉（撞视频上限的窗口只剩 272px） */
  var gutterCache = { mode: null, val: null, cw: -1, spanByLine: null };
  var gutterActive = null;

  function isLyricRow(row) {
    var s = row.trim();
    if (!s) return false;
    if (s.charAt(0) === '<') return false;                            /* QRC 壳行 */
    if (/^\[(?:ti|ar|al|offset|by):/.test(s)) return false;           /* 元信息 */
    if (s.charAt(0) === '[' && !/^\[\d+,\d+\]/.test(s)) return false; /* 半截/破损行（解析会报错，这里不编号） */
    return true;
  }

  /* QRC 壳里的歌词正文区间：解析器只解析 LyricContent="…" 中间那一段，
   * 行号必须同口径，否则壳的收尾行 `"/>` 会被当成"纯文本待对齐行"多编一个号
   * （12-02 实测：女驸马示例多出第 20 号，正好落在 `"/>` 上）。 */
  function shellContentRange(val) {
    if (!/<QrcInfos/i.test(val) && val.indexOf('LyricContent="') < 0) return null;
    var m = val.match(/LyricContent="/);
    if (!m) return null;
    var start = m.index + m[0].length;
    var end = val.indexOf('"', start);
    if (end < 0) end = val.length;
    return { start: start, end: end };
  }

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

  /* legacy：按 QRC 初稿的歌词行编号（口径见 isLyricRow / shellContentRange）。 */
  function buildGutterRows(val) {
    var parts = val.split('\n');
    var starts = [];
    var off = 0;
    var i;
    for (i = 0; i < parts.length; i++) {
      starts.push(off);
      off += parts[i].length + 1;
    }
    var shell = shellContentRange(val);
    var measured = measureGutterLines(val);
    parts = measured.parts;
    var tops = measured.tops;

    var rows = [];
    var no = 0;
    for (i = 0; i < parts.length; i++) {
      /* 行首落在壳内才算：闭合引号那一行（`"/>`）行首正好 == end，必须排除 */
      if (shell && (starts[i] < shell.start || starts[i] >= shell.end)) continue;
      if (!isLyricRow(parts[i])) continue;
      rows.push({ line: i, no: ++no, top: tops[i] });
    }
    return { rows: rows, tops: tops };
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

    var isPre = S.mode === 'preprocessed';
    var cw = ta.clientWidth;
    var cs = window.getComputedStyle(ta);
    var lh = parseFloat(cs.lineHeight);
    if (!isFinite(lh) || lh <= 0) lh = (parseFloat(cs.fontSize) || 15) * 1.9;

    if (gutterCache.mode !== (isPre ? 'pre' : 'legacy') ||
      gutterCache.val !== ta.value || gutterCache.cw !== cw) {
      /* 与高亮层同一口径：content 宽取 textarea 的 clientWidth（已扣掉自身滚动条） */
      el.draftMirror.style.width = cw + 'px';
      var built = isPre ? buildPreGutterRows(ta.value) : buildGutterRows(ta.value);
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
      if (isPre) {
        /* 光标落在 [语音] 行时也高亮本块号（块内两行同一号） */
        for (i = 0; i < built.blocks.length; i++) {
          var blk = built.blocks[i];
          var sp = spanByLine[blk.startLine];
          if (!sp) continue;
          if (blk.voiceLine >= 0) spanByLine[blk.voiceLine] = sp;
        }
      }
      gi.replaceChildren(box);

      /* 分隔线：legacy = 相邻歌词行之间；preprocessed = 每块 [语音] 之后（末块下不画） */
      var grid = document.createDocumentFragment();
      var lineTops = isPre ? built.separators : built.tops.slice(1);
      for (i = 0; i < lineTops.length; i++) {
        var ln = document.createElement('div');
        ln.className = 'draft-grid-line';
        ln.style.top = lineTops[i] + 'px';
        grid.appendChild(ln);
      }
      gri.replaceChildren(grid);

      gutterCache = {
        mode: isPre ? 'pre' : 'legacy',
        val: ta.value,
        cw: cw,
        spanByLine: spanByLine
      };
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
    S.draftReady = false;
    S.draftName = '';
    S.lastDiskText = null;
    S.lastKnownHash = '';
    S.externalNotice = false;
    S.externalNoticeHash = '';
    draftHlCache = { val: null, pos: -1, cw: -1, lh: 0, topA: 0, h: 0 };
    setEditorFileLabel('');
    if (el.draftEditor) {
      el.draftEditor.readOnly = true;
      el.draftEditor.classList.add('disabled');
      if (el.draftWrap) el.draftWrap.classList.add('disabled');
      el.draftEditor.value = '载入中…';
      syncDraftHl();
    }
    stopDraftPolling();
    updateDirtyUI();
  }

  function loadDraft() {
    if (!S.project) return Promise.resolve();
    var id = S.project.id;
    return Api.draft(id).then(function (res) {
      if (!S.project || S.project.id !== id) return;
      applyDraftInfo(res);
    }).catch(function (e) {
      if (!S.project || S.project.id !== id) return;
      applyDraftMissing();
      if (e && e.status === 404) return; /* 正常边界：工程没有初稿 */
      setStatus('初稿加载失败：' + e.message, true);
    });
  }

  /* ------------------ 外部修改监听（2s 轮询，方案 D10，DESIGN §4.8.2） ------------------ */

  var DRAFT_POLL_MS = 2000;

  function startDraftPolling() {
    stopDraftPolling();
    S.pollFails = 0;
    S.pollWarned = false;
    S.pollInFlight = false;
    if (!S.pollEnabled) return;
    S.pollTimer = setInterval(pollDraftOnce, DRAFT_POLL_MS);
  }

  function stopDraftPolling() {
    if (S.pollTimer) {
      clearInterval(S.pollTimer);
      S.pollTimer = 0;
    }
    S.pollInFlight = false;
    S.pollSeq++; /* 使在途响应失效（切工程/停表后旧响应不得参与判定） */
  }

  /* 一轮轮询。返回结果串（调试钩子 __draftPollNow 直接返回它）：
   * 'skip' 无工程·无初稿·页面隐藏·同步在途·上轮未回
   * 'same' 自写抑制（hash 相同）/ 'notice' 编辑框脏只提示 / 'merged' 已合并
   * 'parse-error' 外部文本破损未合并 / 'error' 网络或服务错误（静默）
   * 注：pollEnabled 只控制自动定时器（__draftPollSetEnabled），手动调用始终执行。 */
  function pollDraftOnce() {
    if (!S.project || !S.draftReady || document.hidden) return Promise.resolve('skip');
    if (S.zoneBusy || S.syncing || S.pollInFlight) return Promise.resolve('skip');
    var id = S.project.id;
    var seq = ++S.pollSeq;          /* 本轮代际：被停表/新轮取代的旧响应直接丢弃 */
    var baseHash = S.lastKnownHash; /* 发起时基线：在途期间若发生保存，本轮判定过时 */
    S.pollInFlight = true;
    return Api.draft(id).then(function (res) {
      if (seq !== S.pollSeq) return 'skip'; /* 已被停表/新一轮取代（in-flight 由最新一轮管理） */
      S.pollInFlight = false;
      if (!S.project || S.project.id !== id) return 'skip'; /* 请求期间切了工程 */
      /* 请求在途期间开始了同步 / 进入了自动同步：本轮的磁盘快照已过时，
       * 不参与判定也不更新基线（下一轮 hash 仍不同，会再触发） */
      if (S.zoneBusy || S.syncing) return 'skip';
      /* 在途期间基线已变（手动保存先完成）：本响应不再是"外部修改"，
       * 丢弃本轮（下一轮会用新基线重新比对） */
      if (baseHash !== S.lastKnownHash) return 'skip';
      S.pollFails = 0;
      if (S.pollWarned) {
        S.pollWarned = false;
        setStatus('初稿文件监听已恢复');
      }
      var hash = String((res && res.hash) || '');
      if (!hash || hash === S.lastKnownHash) {
        /* 自写抑制命中；若之前有外部提示而磁盘又回到基线，提示随之解除 */
        if (S.externalNotice) {
          S.externalNotice = false;
          S.externalNoticeHash = '';
          updateDirtyUI();
          toast('初稿文件已恢复为上次同步的版本');
        }
        return 'same';
      }
      return handleExternalDraftChange(res, hash);
    }).catch(function (e) {
      if (seq !== S.pollSeq) return 'skip'; /* 已被停表/新一轮取代 */
      S.pollInFlight = false;
      if (!S.project || S.project.id !== id) return 'skip';
      /* 网络抖动 / 服务不稳定：静默重试；连续 3 轮失败只在状态栏提示一次 */
      S.pollFails++;
      if (S.pollFails >= 3 && !S.pollWarned) {
        S.pollWarned = true;
        setStatus('初稿文件监听中断，正在自动重试', true,
          '外部修改轮询连续失败：' + (e && e.message ? e.message : '未知错误'));
      }
      return 'error';
    });
  }

  /* 外部变化落地（D10/D11）：
   * - 编辑框脏 → 只置 externalNotice（同一外部版本只 toast 一次），绝不覆盖输入；
   * - 干净 → 走 §4.8.1 合并引擎（快照 = lastDiskText），成功后回写基线并刷新；
   * - 解析失败 → 不合并，仍更新 lastKnownHash（同一破损版本只警告一次）。 */
  function handleExternalDraftChange(res, hash) {
    var text = String(res.text == null ? '' : res.text);
    if (editorIsDirty()) {
      /* D11：编辑框有未保存输入 → 只提示，不动内容 */
      if (!S.externalNotice || S.externalNoticeHash !== hash) {
        S.externalNotice = true;
        S.externalNoticeHash = hash;
        updateDirtyUI();
        toast('初稿文件被外部修改；编辑框有未保存内容，已保留（保存时会先确认）');
      }
      return 'notice';
    }
    S.lastKnownHash = hash; /* 先更新基线：破损时同样生效，避免每 2s 重复报错 */
    var mergeRes;
    try {
      mergeRes = mergeDraftText(text); /* ← 破损时在这里抛（不合并） */
    } catch (e) {
      toast('外部修改格式破损，未合并：' + e.message);
      return 'parse-error';
    }
    if (!mergeRes || !mergeRes.ok) {
      toast('外部修改未能合并（合并引擎无结果），请检查初稿文件');
      return 'parse-error';
    }
    S.lastDiskText = text;
    if (S.externalNotice) { /* 编辑框已回到干净的边界态：提示解除 */
      S.externalNotice = false;
      S.externalNoticeHash = '';
    }
    if (el.draftEditor) {
      el.draftEditor.value = editorNorm(text); /* 编辑框此时是干净的，直接回显 */
      scheduleDraftHl(); /* 文本换了，折行点跟着变，缓存必须作废重算 */
    }
    updateDirtyUI(); /* 行列表/波形已由合并提交的 refresh 刷过；这里刷新角标/按钮 */
    if (!mergeRes.same) toast('检测到外部修改，已合并');
    return 'merged';
  }

  function buildDoc() {
    var i;
    var now = new Date();
    var stamp = now.getFullYear() + '-' + two(now.getMonth() + 1) + '-' + two(now.getDate()) +
      'T' + two(now.getHours()) + ':' + two(now.getMinutes()) + ':' + two(now.getSeconds());
    /* 新工程：v2 文档。行字段（words/text/start/end + ocr/asr 扩展字段）原样带上；
     * text 由 words 拼接、行 end = 末字 end；行 start 保留模型值
     * （raw 文本框的 [语音] 括号 start 是行起点，不按首字重推）。 */
    if (S.mode === 'preprocessed') {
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
    /* legacy：口径与旧版完全一致（version 1、recomputeLine、固定 meta 字段） */
    for (i = 0; i < S.lines.length; i++) recomputeLine(S.lines[i]);
    return {
      version: 1,
      meta: {
        title: S.meta.title || '',
        artist: S.meta.artist || '',
        offset_ms: S.offsetApplied || 0,
        updated_at: stamp
      },
      lines: S.lines
    };
  }

  /* 同步响应落地：模型按写回文本重建（与磁盘字节口径一致），刷新编辑框/基线/脏位。
   * takeEditor=false（请求期间编辑框另有未同步输入）时不动编辑框，保持"待同步"。 */
  function applySyncResult(res, editorAtRequest, takeEditor) {
    res = res || {};
    S.lastDiskText = String(res.text == null ? '' : res.text);
    S.lastKnownHash = String(res.hash || '');
    /* 本次同步已把磁盘刷成自家版本：外部修改提示随之解除（D11） */
    S.externalNotice = false;
    S.externalNoticeHash = '';
    if (res.name) {
      S.draftName = String(res.name);
      setEditorFileLabel(S.draftName);
    }
    var parsed = null;
    try {
      parsed = parseDraftText(S.lastDiskText);
    } catch (e) {
      parsed = null;
    }
    if (parsed) {
      var model = [];
      for (var i = 0; i < parsed.lines.length; i++) {
        var p = parsed.lines[i];
        model.push({ start_ms: p.start_ms, end_ms: p.end_ms, text: p.text, words: copyWords(p.words) });
      }
      S.lines = model;
      S.meta = { title: parsed.meta.title, artist: parsed.meta.artist, offset_ms: parsed.meta.offset_ms };
      S.offsetApplied = parsed.meta.offset_ms || 0;
    }
    if (el.draftEditor && takeEditor &&
      (editorAtRequest == null || editorValue() === editorAtRequest)) {
      el.draftEditor.value = S.lastDiskText; /* 回显写回文本（含规范化结果） */
      scheduleDraftHl();
    }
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
    setLoopChip();
    refresh(true);
    updateDirtyUI();
  }

  function advanceLine() {
    if (S.curLine >= 0 && S.curLine < S.lines.length - 1) {
      setCurrent(S.curLine + 1, 0, { seek: true });
    }
  }

  /* 落盘动作（两区共用，D7）：POST /lyrics/sync → 返回 Promise<boolean>。
   * opts.textSynced：本次同步已消费文本区内容（编辑框回显 resp.text）。 */
  function syncWave(advance, auto, opts) {
    if (!S.project) return Promise.resolve(false);
    /* 新模式不写初稿 txt：任何旧入口都收敛到 saveAll */
    if (S.mode === 'preprocessed') return saveAll();
    if (!S.draftReady) {
      /* 无初稿工程（如纯文本导入）：回退旧 PUT /lyrics 保存（仅写 lyrics.json），
       * 保住"改完能存盘"；编辑器保持禁用，无 txt 可写回 */
      if (!S.dirty) {
        if (advance) advanceLine();
        return Promise.resolve(true);
      }
      setStatus('保存中…');
      S.syncing++; /* 在途同步：轮询跳过，防"自家写盘"被当成外部修改 */
      return Api.saveLyrics(S.project.id, buildDoc()).then(function (norm) {
        if (norm && norm.lines) {
          var model = [];
          for (var i = 0; i < norm.lines.length; i++) {
            var p = norm.lines[i];
            model.push({ start_ms: p.start_ms, end_ms: p.end_ms, text: p.text, words: copyWords(p.words) });
          }
          S.lines = model;
          var m = norm.meta || {};
          S.meta = { title: m.title || '', artist: m.artist || '', offset_ms: m.offset_ms || 0 };
          S.offsetApplied = m.offset_ms || 0;
        }
        S.dirty = false;
        if (!S.lines.length) {
          S.curLine = -1;
          S.curWord = -1;
        } else {
          S.curLine = clamp(S.curLine, 0, S.lines.length - 1);
          var l = S.lines[S.curLine];
          S.curWord = S.curWord < 0 ? -1 :
            clamp(S.curWord, 0, Math.max(0, (l.words || []).length - 1));
        }
        setLoopChip();
        refresh(true);
        updateDirtyUI();
        setStatus(auto ? '已自动保存（仅 lyrics.json）' : '已保存（仅 lyrics.json）', false, '工程内无初稿 txt');
        toast(auto ? '波形区已自动保存（仅 lyrics.json）' : '已保存（仅 lyrics.json）');
        if (advance) advanceLine();
        return true;
      }).catch(function (e) {
        setStatus('保存失败：' + e.message, true);
        toast('保存失败：' + e.message);
        return false;
      }).finally(function () {
        S.syncing--; /* finally 兜底：回调抛异常也不会漏减 */
      });
    }
    if (!S.dirty && !(opts && opts.textSynced)) {
      /* 干净时 Ctrl+S / 按钮仍保留"跳到下一行开头"手感。
       * textSynced（文本区保存）不短路：行级可能无变化但 meta（[ti:]/[ar:]/[offset:]）
       * 改动也必须落盘，不能因模型不脏而静默跳过。 */
      if (advance) advanceLine();
      if (editorIsDirty()) toast('文本区有未保存修改，请用「保存修改」');
      return Promise.resolve(true);
    }
    /* 落盘前把磁盘里"模型缺的裸文本行"补进模型为待对齐（仅波形区直存路径；
     * 文本区保存以编辑框文本为权威——编辑框里删掉的裸行不能被补回）。 */
    if (!(opts && opts.textSynced)) adoptDiskBareRows();
    var payload = buildDoc();
    var editorAtRequest = editorValue();
    var takeEditor = !!(opts && opts.textSynced) || !editorIsDirty();
    setStatus('保存中…');
    S.syncing++; /* 在途同步：轮询跳过，防"自家写盘"被当成外部修改 */
    return Api.syncLyrics(S.project.id, payload).then(function (res) {
      applySyncResult(res, editorAtRequest, takeEditor);
      setStatus(auto ? '已自动保存' : '已保存', false, '初稿与 lyrics.json 已同步');
      toast(auto ? '波形区已自动保存' : '已保存');
      if (advance) advanceLine();
      return true;
    }).catch(function (e) {
      /* 失败：明确报错，不更新任何基线/脏位 */
      setStatus('保存失败：' + e.message, true);
      toast('保存失败：' + e.message);
      return false;
    }).finally(function () {
      S.syncing--; /* finally 兜底：回调抛异常也不会漏减 */
    });
  }

  /* 文本区同步：先跑 §5 合并引擎把编辑框文本并进模型，再走同一落盘动作。
   * 解析失败 / 落盘失败 → 明确报错、不更新基线。 */
  function syncEditor(auto) {
    if (!S.project) return Promise.resolve(false);
    if (S.mode === 'preprocessed') return saveAll();
    if (!S.draftReady) {
      toast('工程内无初稿 txt，无法保存修改');
      return Promise.resolve(false);
    }
    if (!editorIsDirty()) {
      return syncWave(false, auto); /* 无文本改动时退化为普通保存 */
    }
    var mergeRes;
    try {
      mergeRes = mergeDraftText(editorValue()); /* 解析失败在这里抛 */
    } catch (e) {
      setStatus('文本解析失败：' + e.message, true);
      toast('文本解析失败，未保存：' + e.message);
      return Promise.resolve(false);
    }
    if (!mergeRes || !mergeRes.ok) {
      setStatus('文本里没有可合并的歌词行', true);
      toast('文本里没有可合并的歌词行');
      return Promise.resolve(false);
    }
    return syncWave(false, auto, { textSynced: true }).then(function (ok) {
      if (ok && auto) toast('文本区已自动同步');
      return ok;
    });
  }

  /* 双区激活（D5/D6）：离开区脏 → 先自动同步（toast），成功才切换；
   * 失败保持原激活区并报错。 */
  function activateZone(zone) {
    /* 新模式没有双区概念：不切 active/freeze、不自动同步（方案 §5.5） */
    if (S.mode === 'preprocessed') return Promise.resolve(true);
    if (zone !== 'wave' && zone !== 'editor') return Promise.resolve(false);
    if (zone === S.activeZone) {
      updateDirtyUI();
      return Promise.resolve(true);
    }
    if (S.zoneBusy) return S.zoneBusy; /* 一次只跑一个自动同步 */
    var leaving = S.activeZone;
    var work = Promise.resolve(true);
    if (leaving === 'wave' && S.dirty) {
      work = syncWave(false, true);
    } else if (leaving === 'editor' && editorIsDirty()) {
      work = syncEditor(true);
    }
    S.zoneBusy = work.then(function (ok) {
      S.zoneBusy = null;
      if (!ok) return false;
      S.activeZone = zone;
      updateDirtyUI();
      return true;
    }, function () {
      S.zoneBusy = null;
      return false;
    });
    return S.zoneBusy;
  }

  /* 切工程前把脏区落盘（文本区优先：先合并文本再整模型写盘，避免互相覆盖） */
  function flushZones() {
    if (S.mode === 'preprocessed') {
      return (S.dirty || preTextDirty()) ? saveAll() : Promise.resolve(true);
    }
    if (editorIsDirty()) return syncEditor(false);
    if (S.dirty) return syncWave(false);
    return Promise.resolve(true);
  }

  function selectProject(id) {
    var p = null;
    for (var i = 0; i < S.projects.length; i++) {
      if (S.projects[i].id === id) p = S.projects[i];
    }
    if (!p) return Promise.resolve();
    if (S.zoneBusy) {
      /* 上一次自动同步还没完：先别切，下拉还原到当前工程 */
      if (S.project) el.projSel.value = S.project.id;
      return S.zoneBusy;
    }
    if (S.project && (S.dirty || editorIsDirty() || preTextDirty())) {
      /* 切换工程前先自动同步当前脏区；失败则中止切换并报错（§4.2） */
      return flushZones().then(function (ok) {
        if (!ok) {
          if (S.project) el.projSel.value = S.project.id;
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
    S.activeZone = 'wave'; /* 新工程默认激活波形区 */
    el.projSel.value = p.id;
    S.track = pickDefaultTrack(buildTracks(p.tracks));
    el.trackSel.value = String(S.track);
    el.timeTotal.textContent = fmtTime(S.durationMs);
    el.timeCur.textContent = fmtTime(0);
    el.video.src = Api.videoUrl(p.id);
    el.player.src = Api.audioUrl(p.id, S.track);
    el.player.load();
    /* 模式：项目列表 / 上传响应优先；都没有则先按 legacy 打开，
     * /lyrics 回来时若 version >= 2 再切到 preprocessed（方案 §5.6）。 */
    var mode = p.mode || S.pendingMode || null;
    S.pendingMode = null;
    S.modeResolved = !!mode;
    S.mode = mode === 'preprocessed' ? 'preprocessed' : 'legacy';
    S.docVersion = S.mode === 'preprocessed' ? 2 : 1;
    S.playingLine = -1;
    S.rev = 0;
    S.preBaseline = null;
    S.preGenRev = -1;
    S.lastPreBlock = -1;
    S.navGuard = 0;
    resetEditor();
    applyModeUI();
    el.saveState.classList.remove('err');
    updateDirtyUI();
    setLoopChip();
    setStatus('载入…');
    refresh(true);
    updateScroll();
    var peakP = loadPeaks(S.track);
    if (S.modeResolved) {
      /* 模式已知：legacy 保持原来的并行加载（peaks / lyrics / draft 同时发），
       * 新工程不碰 draft（方案 §5.6）。 */
      var jobs = [peakP, loadLyrics()];
      if (S.mode !== 'preprocessed') jobs.push(loadDraft());
      return Promise.all(jobs).then(function () {
        if (view) view.fit();
      });
    }
    /* 模式未知：先看 /lyrics（version >= 2 会切到 preprocessed），再决定是否拉 draft */
    return peakP.then(function () {
      return loadLyrics();
    }).then(function () {
      if (S.mode !== 'preprocessed') return loadDraft();
    }).then(function () {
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
      /* 导入响应带了 mode：列表尚未刷新时也按它进入对应模式 */
      S.pendingMode = res && res.mode ? res.mode : null;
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

  /* 保存统一走 syncWave / syncEditor（POST /lyrics/sync，写回初稿 txt + lyrics.json）。
   * 旧的 PUT /lyrics 入口已随批 2 移除；导出前的兜底保存也走同一动作。 */

  /* 导出前体检：占位字（·）会原样流进成品；纯空行不该出现；
   * "待对齐"行（words 空但有文本）会以 [起,长]文本 的形式导出——提示但不阻止。
   * 返回需要提示的信息，message 为空表示可以静默导出。 */
  function scanExportIssues() {
    var hitLines = [];
    var hitCount = 0;
    var pendingLines = [];
    var emptyCount = 0;
    for (var i = 0; i < S.lines.length; i++) {
      var words = S.lines[i].words || [];
      if (!words.length) {
        if (S.lines[i].text) pendingLines.push(i + 1);
        else emptyCount++;
        continue;
      }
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
    if (pendingLines.length) {
      msg += (msg ? '另有 ' : '有 ') + pendingLines.length + ' 个待对齐行（第 ' +
        pendingLines.join('、') + ' 行，没有逐字时间），导出的 QRC 里只有行文本。';
    }
    if (emptyCount) {
      msg += (msg ? '另有 ' : '有 ') + emptyCount + ' 个空行（0 字）会在导出时被过滤掉。';
    }
    if (msg) msg += '仍然导出吗？';
    return {
      placeholder: hitCount, lines: hitLines,
      pending: pendingLines.length, empty: emptyCount, message: msg
    };
  }

  /* commitEdit 已保证不会留下空行；这里是对历史数据的兜底清理。
   * 只删"0 字且无文本"的行：待对齐行（有文本、无字）要保留。 */
  function stripEmptyLines() {
    var kept = [];
    for (var i = 0; i < S.lines.length; i++) {
      var l = S.lines[i];
      if ((l.words && l.words.length) || l.text) kept.push(l);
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
    /* 新工程：/lyrics/export 读磁盘 _qrc.txt。有未保存修改时先保存，
     * 保存成功（且期间没有新修改）才下载，避免导出旧版本；
     * 下载名仍由 Content-Disposition 决定（方案 §3.3）。 */
    if (S.mode === 'preprocessed') {
      if (!S.dirty && !preTextDirty()) { triggerExport(); return; }
      saveAll().then(function (ok) {
        if (ok) triggerExport();
        else toast('保存未完成，已取消导出');
      });
      return;
    }
    var issues = scanExportIssues();
    if (issues.message && !window.confirm(issues.message)) {
      toast('已取消导出');
      return; /* 先问再下载：取消时一个请求都不发 */
    }
    if (!issues.empty) { triggerExport(); return; }
    /* 有空行：先剔除并落盘（同步写回初稿 txt + lyrics.json），再导出，避免半成品进成品文件 */
    stripEmptyLines();
    syncWave(false).then(triggerExport, triggerExport);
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

    /* Ctrl+S = 保存。新模式两个按钮与快捷键统一走 saveAll（方案 §5.5）；
     * legacy 仍是波形区同步（干净时只跳下一行开头）。 */
    if (ctrl && k === 's') {
      e.preventDefault();
      if (S.mode === 'preprocessed') saveAll(); else syncWave(true);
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
      'projSel', 'btnImport', 'importFile', 'btnExport', 'saveState',
      'trackSel', 'zoomFit', 'video', 'player',
      'waveWrap', 'waveCanvas', 'wordWrap', 'wordCanvas',
      'lineList', 'lineCount',
      'waveScroll', 'waveScrollThumb',
      'btnSync', 'btnAddWord', 'btnDelWord',
      'editorPanel', 'editorFileName', 'editorState', 'btnEditorSync', 'draftEditor',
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
      seekTo(ms, seekAudio !== false);
      if (S.mode === 'preprocessed') syncPreNavFromTime(ms); /* 波形点击 → 列表/文本框/换行展开 */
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
      var prevLine = S.curLine;
      if (S.curLine === line && S.curWord === word) {
        S.curWord = -1;
        refresh(true);
      } else {
        setCurrent(line, word, { seek: false });
      }
      /* 波形点字 → 左列表 active/滚动 + 文本框高亮所在块；跨行才展开波形（同行不重复缩放） */
      if (S.mode === 'preprocessed') {
        scrollListToLine(line);
        highlightPreBlock(line);
        if (line !== prevLine) zoomToLineIndex(line);
      }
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
    el.projSel.addEventListener('change', function () { enterProject(el.projSel.value); });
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
    el.btnImport.addEventListener('click', function () {
      if (S.mode === 'preprocessed') {
        toast('新工程不支持导入初稿；请重新导入 OCR 对比文件');
        return;
      }
      el.importFile.click();
    });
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

  /* 波形区右端竖排按钮条（方案 D12）：#btnSync=波形区同步（保存，Ctrl+S 等价）；
   * #btnAddWord/#btnDelWord = 现有 opInsertWord/opDeleteWord，作用于当前选中字，无选中时禁用。
   * 编辑器面板的 #btnEditorSync = 文本区同步（先合并编辑框文本再落盘）。 */
  function bindWaveTools() {
    el.btnSync.addEventListener('click', function () {
      if (S.mode === 'preprocessed') saveAll(); else syncWave(true);
    });
    if (el.btnEditorSync) {
      el.btnEditorSync.addEventListener('click', function () {
        if (S.mode === 'preprocessed') { saveAll(); return; }
        /* D11：外部已修改提示态下手工保存先确认（保存将以此处内容为准）。
         * 切区/切工程的自动同步不弹确认（DESIGN §4.8.2「静默取舍」）。 */
        if (S.externalNotice &&
          !window.confirm('磁盘文件已被外部修改，保存将以此处内容为准，继续？')) {
          toast('已取消「保存修改」');
          return;
        }
        syncEditor(false);
      });
    }
    el.btnAddWord.addEventListener('click', insertWord);
    el.btnDelWord.addEventListener('click', deleteWord);
  }

  /* 双区激活（§4）：文本区 = 编辑器面板 mousedown/聚焦；
   * 波形区 = 波形 canvas / 字块条 / 左侧行列表 / 横向滚动条 mousedown。 */
  function bindZoneSwitch() {
    var toEditor = function () { activateZone('editor'); };
    var toWave = function () { activateZone('wave'); };
    if (el.editorPanel) el.editorPanel.addEventListener('mousedown', toEditor, true);
    if (el.draftEditor) {
      el.draftEditor.addEventListener('focus', toEditor);
      /* 编辑框内容变化 → 文本区脏位/角标/按钮，并重算高亮（走节流） */
      el.draftEditor.addEventListener('input', function () { updateDirtyUI(); scheduleDraftHl(); });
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
      if (S.mode === 'preprocessed') {
        highlightPreBlock(idx);   /* 光标落到该块 [字幕] 行首（不 focus） */
        zoomToLineIndex(idx);     /* 波形展开到该行 */
      }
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
  /* 双区 / 外部监听状态（批 2/3）：供手工/自动化断言 */
  window.__zoneState = function () {
    return {
      activeZone: S.activeZone,
      waveDirty: !!S.dirty,
      editorDirty: editorIsDirty(),
      draftReady: S.draftReady,
      draftName: S.draftName,
      lastKnownHash: S.lastKnownHash,
      externalNotice: !!S.externalNotice,
      externalNoticeHash: S.externalNoticeHash,
      syncing: S.syncing,
      pollTimer: !!S.pollTimer,
      pollEnabled: !!S.pollEnabled,
      pollFails: S.pollFails,
      pollWarned: !!S.pollWarned
    };
  };
  /* 外部监听调试钩子（批 3）：手动跑一轮 / 开关轮询（DESIGN §4.8.2「测试开关」） */
  window.__draftPollNow = function () { return pollDraftOnce(); };
  window.__draftPollSetEnabled = function (flag) {
    S.pollEnabled = !!flag;
    if (!S.pollEnabled) stopDraftPolling();
    else if (S.draftReady) startDraftPolling();
    return S.pollEnabled;
  };
  /* 预处理 raw 编辑器状态（只读调试钩子）：供手工/自动化断言 */
  window.__preEditorState = function () {
    return {
      mode: S.mode,
      docVersion: S.docVersion,
      modeResolved: !!S.modeResolved,
      dirty: !!S.dirty,
      textDirty: preTextDirty(),
      playingLine: S.playingLine,
      editorState: el.editorState ? el.editorState.textContent : '',
      btnSyncDisabled: el.btnSync ? !!el.btnSync.disabled : null,
      btnEditorSyncDisabled: el.btnEditorSync ? !!el.btnEditorSync.disabled : null,
      draftVisible: !!(el.draftWrap && !el.draftWrap.hidden),
      rawPre: !!(el.draftWrap && el.draftWrap.classList.contains('raw-pre')),
      readOnly: !!(el.draftEditor && el.draftEditor.readOnly),
      curLine: S.curLine,
      curWord: S.curWord,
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
      mode: S.mode,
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
    syncPreNavFromTime(ms);
    return { curLine: S.curLine, curWord: S.curWord, lastPreBlock: S.lastPreBlock };
  };
  window.__barClickWord = function (line, word) {
    barHost.onClickWord(line, word);
    return { curLine: S.curLine, curWord: S.curWord, lastPreBlock: S.lastPreBlock };
  };

  /* 合并引擎纯函数出口（批 2）：用 Node 沙箱可直接断言 §5 全边界。 */
  window.__mergeTest = {
    parseDraftText: parseDraftText,
    mergeModel: mergeModel,
    matchRows: matchRows,
    lineTimesEqual: lineTimesEqual,
    keepModelTiming: keepModelTiming,
    realignWords: realignWords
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
    bindZoneSwitch();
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
