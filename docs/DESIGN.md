# 歌词校对台（LyricsAlignTool）设计契约

> 本文件是两个并行开发的唯一契约。**任何一方不得单方面改字段名、路径、DOM id。**
> 目标：参照 Aegisub 的打轴范式，做"4 音轨片段 + OCR/ASR 对比文件 → 校对后 QRC txt"的独立工具。

## 0. 硬约束

- Python **3.10.11**（`workenv/` 便携环境，已装 flask 3.1.3 + numpy 2.2.6），**不得新增依赖**。
- 框架 **Flask**（不是 FastAPI）。前端**原生 JS + 单个 canvas 自绘**，不引入任何前端库/CDN。
- 只服务本机：`127.0.0.1`，端口 5002。
- 文件归属（禁止越界改别人的文件）：
  - A 负责：`app/server.py` `app/audio.py` `app/common.py` `app/storage.py` `app/lyrics_doc.py`
    `app/lyrics_preprocess.py` `app/lyrics_format.py` `app/tests_*.py`
  - B 负责：`app/static/index.html` `app/static/assets/*`
  - 共用：`scripts/*` `package.json` `docs/*`
  - 不碰：`workenv/` `ffmpeg/` `data/` `run.bat` `launch.py`

## 1. 数据模型

### 1.1 素材目录（data/ 下的一个子目录 = 一个项目）

```
data/<项目名>/
  <任意>.mp4            # 1 视频 + N 音轨（本项目固定 4 轨，顺序=流水线产物：原音/伴奏/人声/左伴右唱）
                        # 也支持 .ts/.mkv/.mov/.webm/.m4v；.ts/.mkv 预览时另存 .cache/preview.mp4
  lyrics_ocr.txt        # 导入时的 [字幕]+[语音] 对比文件（原始字节，只读输入）
  lyrics.json           # 校对中间态（v2，本工具写）
  <输入名去_ocr>_<首字ms>_qrc.txt  # 交付 QRC（由 json 生成、占位行过滤、[ti:未知]）
  .cache/               # 抽轨缓存（m4a/peaks），可随时删
```

项目 id = 目录名（URL 里 `quote` 编码）。**路径穿越必须校验**（realpath 前缀判断）。
**只有含 `lyrics_ocr.txt` 的工程才会出现在项目列表并被打开**；缺少它的旧格式工程
（初稿 txt + v1 json）直接跳过，数据仍保留在磁盘上，需手工处理或删除。
不写 `lyrics.txt`、不建初稿 `.backup`。

### 1.2 lyrics.json（v2）

```json
{"version":2,
 "meta":{"title":"","artist":"","album":"未知专辑","offset_ms":0,
          "source":"ocr+asr","ocr_filename":"ep01_ocr.txt","updated_at":"2026-12-02T20:00:00"},
 "lines":[{"start_ms":12040,"end_ms":15980,"text":"富贵富家住",
           "words":[{"char":"富","start_ms":12040,"end_ms":12400}],
           "ocr_text":"富贵富家住","asr_raw_text":"富贵富家住",
           "ocr_start_ms":12000,"ocr_end_ms":16000,"kind":"ocr",
           "aligned":false,"flags":[]}]}
```

时间一律**毫秒**，一律存 start/end。行 `start_ms` = 行内第一字 `start_ms`、行 `end_ms` =
行内最后一字 `end_ms`（保存时重算），行 `text` 恒由 `words` 拼接。每行扩展字段
`ocr_text/asr_raw_text/ocr_start_ms/ocr_end_ms/
kind/aligned/flags` 口径见 `预处理流程与前端展示方案.md` §3.2。`meta.ocr_filename` 只用于
派生 QRC 交付名，不进入 QRC 内容。旧 v1 文档读入后按 v2 规范化落盘。

## 2. HTTP API

所有响应 JSON，错误统一 `{"error":"中文说明"}` + 4xx/5xx。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/projects` | 列表：`[{id,name,video,tracks:[{index,label}],has_json,line_count,duration_ms}]`；**按项目目录 mtime 倒序（最新导入/改动的在最上面）**；只返回含 `lyrics_ocr.txt` 的工程（旧格式工程跳过）；`duration_ms` 可为 null（未探测，不阻塞列表） |
| POST | `/api/projects/upload` | multipart：`video`(必填) `ocr`(必填) `name`(选)。`ocr` 必须是 `[字幕]`+`[语音]` 对比文件（无 `[语音]` 允许，附 `warning`）；缺标记 / 纯文本 / 旧 QRC 一律 400 且不建目录。返回 `{id, preprocess:{...}, qrc_name, first_ms}`；落盘视频与 `lyrics_ocr.txt`（原始字节） |
| DELETE | `/api/projects/<id>` | 删除整个项目目录（视频/歌词/`.cache`），不可恢复；只允许 data 根下的直接子目录，目录不存在 → 404。Windows 下文件被占用（正在播放）→ 500 `{error}`。返回 `{ok:true, id}` |
| POST | `/api/projects/import` | 启动页按**本机路径**导入：`{video, lyric, name}`（JSON）。`video` 与 `lyric` 均必填；`video` 扩展名须在 `VIDEO_EXTS`（`.mp4/.mkv/.mov/.webm/.m4v/.ts`）。路径先去掉首尾空白与包裹引号（Windows 复制地址），再转绝对路径；读源文件复制进项目目录，其余落盘/预处理/返回结构与 upload 一致。视频复制失败会删掉半截目录 |
| GET | `/api/projects/<id>/video` | Range 流式返回原视频（小窗播放用）；`.ts/.mkv` 浏览器播不了，先用 ffmpeg 流复制（`-map 0:v:0 -c copy`）成 `.cache/preview.mp4` 再返回 |
| GET | `/api/projects/<id>/audio?track=<n>` | 抽第 n 条音轨，缓存为 `.cache/a<n>.m4a`，Range 流式 |
| GET | `/api/projects/<id>/peaks?track=<n>` | `{duration_ms, points:[0..1 × ≤8000]}`（分桶取峰值） |
| GET | `/api/projects/<id>/lyrics` | 返回 lyrics.json；不存在则返回空 v2 文档（不落盘） |
| POST | `/api/projects/<id>/lyrics/save` | body = v2 文档；normalize → 写 lyrics.json → 重写 `<输入名去_ocr>_<首字ms>_qrc.txt`（过滤无语音占位行、`[ti:未知]`）→ 返回 `{doc, qrc_name, first_ms}`。唯一保存入口 |
| GET | `/api/projects/<id>/lyrics/export` | 直接返回当前 `_qrc.txt`（缺失时由 json 现场生成并写盘），不写 `lyrics.txt`；`Content-Disposition: attachment`，下载名同文件名 |

QRC 序列化口径（`lyrics_to_qrc`）：`[ti:未知]`、`[ar:]` 置空、`[al:未知专辑]`、`[by:]` 置空、
`<QrcHeadInfo SaveTime>` 每次按末行 end 重生成（毫秒转秒**向上取整**，避免截掉末字）；`GET /lyrics/draft`、`POST /lyrics/sync`、
`PUT /lyrics`、`POST /lyrics/import` 已随 legacy 架构删除（返回 404/405）。
歌词读写/导出接口对缺 `lyrics_ocr.txt` 的旧格式工程一律返回 404，防止直接调 API 把旧目录就地改写成 v2。

音轨标签固定：`["原音","伴奏","人声","左伴右唱"]`（与流水线产物轨道顺序一致），索引即 `0..3`（不足 4 条按实际数量给）。

**前端取数护栏（12-02 起为硬性约定）**：任何按工程/音轨拉的接口（`peaks` / `lyrics`）响应回来时，
必须校验"当前工程 id 与请求时一致、当前音轨与请求时一致"再写状态。只校验音轨是不够的——
两个工程默认音轨都是"人声"时，切工程后上一工程的在途响应会直接画到新工程上。
默认音轨（人声）的 peaks 加载失败要自动退回第 0 轨，不能让人打开工程就空着。

## 3. 页面结构（单页，`/` 直接返回 index.html）

页面加载后先显示**启动输入页**（`#startMask` 覆盖层）：粘贴/输入「视频路径 + 歌词路径」（`[字幕]`+`[语音]` 对比文件，可选项目名）→ 点「导入」→ `POST /api/projects/import` → 直接进入该项目校对界面；或点「已有项目」列表进入（每行右侧「删除」可删掉整个项目目录，弹窗确认）。输入视频路径时，歌词路径按"去掉最后一个后缀 + `_ocr.txt`"自动带出（`ep01.mp4` / `ep01.ts` → `ep01_ocr.txt`）；歌词框被手动改过后不再覆盖。歌词文件必须是 `[字幕]`+`[语音]` 对比文件，旧 QRC 初稿/纯文本会被 400 拒绝。顶栏 `#projSel` 切换项目不受影响。

**地址栏路由**（2026-12-02）：进入工程时把 id 写进 hash `#/p/<id>`（`history.pushState`，不触发额外 hashchange）；刷新 / 前进后退 / 直接粘贴链接都会按地址恢复工程，工程列表加载完成（`fillProjects`）后由 `applyRoute()` 校验 id 存在再进入。hash 为空（`/`）显示启动页；hash 指向的工程不存在或已删除 → `replaceState` 清 hash、回启动页并 toast「项目不存在或已删除」；删除当前工程先清 hash 再 `location.reload()`。切换工程失败（切换前同步失败）时地址回滚到原工程。顶栏「返回」回启动页（先自动保存，失败则留在工程并报错）；启动页项目列表进入工程走 `enterProject`，保证 hash 同步。

```
启动页  覆盖层   视频路径/歌词路径/项目名（文本框）+ 「导入」 + 已有项目列表（含删除）
header  48px   [返回 #btnHome] | 项目名 #topTitle（居中加粗） | [导出歌词 #btnExport]
               （12-02 顶栏改造：取消项目下拉；返回 = 回启动页，自动保存后切换）
               （「一键匹配时间」按钮 2026-12-02 删除：一键匹配已并入导入预处理）
               （12-02 起音轨/缩放/频谱全部移出顶栏，见下面的波形区工具条）
               （状态文字移出顶栏：并入编辑器头部 #editorState 角标，见下）
main    .app-main  纵向两段（12-02 批 7 按需求方参考图定稿）
        上段 .stage  flex:1 1 auto，**通栏**；视频小窗（左）与编辑器（右）stretch 等高
          .video-box  高度撑满舞台行，宽按 16:9 自适应（宽度上限 = 舞台宽 − 280px；原固定 360×203）
          .editor-panel 吃掉剩余宽度 = 编辑器面板 #editorPanel（批 2 可编辑）
                        头部：#editorState 角标（持久脏状态 + 临时状态消息合并） | #btnEditorSync(保存修改)
                              （#editorFileName 已删：项目名只在顶栏居中显示）
                        主体：#draftWrap > #draftGrid(块分隔线) + #draftHl(光标行高亮层)
                              + #draftGutter(块行号槽) + #draftMirror(度量层) + #draftEditor（textarea，等宽可编辑）
        下段 .wave-row  display:grid，列 220px + minmax(0,1fr)，行高写死
                        行高 = --wave-h(280) + 4 + --wave-scroll-h(14) + 8 + --word-h(88) + 8 + --player-h(48) = 450px
          左 .side  220px 歌词行列表（stretch 到行高，与右侧四块**等高**；行多时 .line-list 自身滚动）
          右 .wave-col 纵向四块：
            .wave-wrap flex:0 0 280px（定高，约改版前的 50%；12-02 由 340 降到 280）
                      └ 顶部悬浮工具条 #waveTools（贴标尺下方，空白处点击穿透到画布）：
                          左：[#trackSel 音轨] [#zoomFit 整曲波形] [#btnZoomLine 本行波形]
                              [#btnAddWord 添字] [#btnDelWord 删字]
                          右：[#btnSync 保存]（margin-left:auto 永远贴右端）
            .wave-scroll 14px   波形底部横向滚动条
            .word-wrap  88px    字块条
            .player-bar 48px    播放条（margin-top 8；与字块条同宽=列宽自动对齐波形区），控件居中
               播放/暂停 | 时间 00:00.0/00:00.0 | 倍速 | 循环提示 | 清除选区
```

### 3.1 DOM id（B 必须用这些 id，A 不关心）

`#btnHome #topTitle #btnImport #importFile #btnExport #trackSel #zoomFit
#btnZoomLine #video #stage
#waveWrap #waveCanvas #waveScroll #waveScrollThumb #waveTools #btnSync #btnAddWord #btnDelWord
#wordWrap #wordCanvas #wordEdit #lineList #lineCount
#editorPanel #editorState #btnEditorSync #draftWrap #draftHl
#draftMirror #draftCaret #draftEditor #draftGutter #draftGutterInner #draftGrid #draftGridInner
#btnPlay #player #timeCur #timeTotal #speedSel #loopChip #btnLoopClear #toast(动态创建)
#startMask #startVideo #startLyric #startName #btnStartUpload #startStatus #startList`

编辑器使用同一套文本框 id：
`#draftWrap` `#draftEditor` `#draftGutter` `#draftGrid` `#draftHl` `#draftMirror`
左列表：`.line-item.active`（选中蓝）/ `.line-item.playing`（播放红）。

批 1/2 已删除的 id（不得再引用）：`#btnSave #wChar #wStart #wEnd #wDur #ws-50 #ws-10 #ws10 #ws50
#we-50 #we-10 #we10 #we50 #wsHead #weHead #wEdit #lineText #btnApplyText #lineTimeInfo
#offsetInput #btnApplyOffset`（起止时间改拖动/快捷键，行文本改右侧编辑器，字改双击/Enter）。

12-02 已删除的 id（不得再引用）：`#btnMode #zoomIn #zoomOut`（频谱整体下线；缩放只剩滚轮。
"适配"改名"整曲波形"沿用 `#zoomFit`，"缩放到本行"改名"本行波形"沿用 `#btnZoomLine`）。
12-02 三改删除的 id：`#btnFold`（视频小窗不再折叠，改按舞台高度自适应宽度）。
12-02 晚删除的 id：`#btnFillGaps`（一键匹配并入导入预处理，界面不再提供）。

### 3.2 前端模块与加载（2026-12-03）

`app/static/index.html` 只加载一个模块入口：
`<script type="module" src="/static/assets/main.js">`，没有其他 `<script>`；除 `debug.js` 的 `window.__*` 调试钩子外，没有全局业务函数（其中 `__saveAll` 会触发保存）。

19 个 ES 模块按职责拆分（完整职责与行数见 `HANDOVER.md §3`）：`main.js` 是薄入口；
`state.js` 持有全局状态 `S`、DOM 引用 `el` 与唯一共享视图引用 `rt.view / rt.bar`；
`pre_text.js`、`canvas.js`、`api.js` 是无依赖叶子模块。

允许的函数级循环：`editor.js ↔ lines.js`、`lines.js ↔ playback.js`、
`playback.js → editing.js → lines.js`。这些循环只在函数体内互调，模块顶层不做调用或初始化。
共享可变视图只能通过 `state.js` 的 `rt.view / rt.bar` 读取：`main.js` 构造 `WaveView` / `WordBar`
后写入，其他模块不得缓存副本或另算缩放。

## 4. 交互规格（照 Aegisub）

### 4.1 波形区鼠标

**选中开关**：字块条点字块 = 选中该字；再点同一个字块（或按 `Esc`）= 取消选中。
**点击波形（左右键）永不改字，任何选中状态都只移动播放头**；字的起止时间只通过：拖边界、键盘 `[ ] ; '`、`I/O` 键（=播放头）。
**只有当前选中字的边界线可拖**；其他字要先选中才能编辑。

| 操作 | 行为 |
|---|---|
| 左键单击 | **只移动播放头**，不改任何字 |
| 右键单击 | 不操作 |
| 在**选中字**边界线 ±5px 内按下并拖动 | 拖动超过 3px 才激活编辑、拖动其 start/end（单击不拖=只移播放头）；Shift=吸附到相邻字边界，Alt=整行平移 |
| 在**其他字**边界线附近按下 | 按普通点击处理：只移播放头（拖动=拉选区），不会激活该字 |
| 在空白处拖动 | 拖出选区 → 循环播放该选区（不改变时间） |
| 滚轮 | 以光标为锚点横向缩放；Shift+滚轮=横向平移 |
| 双击 | 适配视图（fit） |

**贴合/交换规则**（对所有起止时间编辑入口生效）：start 最小只能贴到前字 `end_ms + 1`，end 最大只能贴到后字 `start_ms − 1`（填满空隙但不重叠）；拖动中 start 滑过自己的 end（或 end 滑过 start）时两根光标交换身份、被拖的光标继续拖，永远保证 `start ≤ end`；后字/前字已紧贴放不下时宁可拖不动，绝不与邻字重叠。入口：拖边界、键盘 `[ ] ; '`、`I/O` 取播放头。

### 4.2 键盘

| 键 | 行为 |
|---|---|
| 空格 | 播放/暂停 |
| Tab / Shift+Tab | 下一字 / 上一字（跨行） |
| ← → | 播放头 ∓1s（Shift 为 ∓5s） |
| `[` `]` | 当前字 start −10 / +10ms（Shift 为 50ms） |
| `;` `'` | 当前字 end −10 / +10ms（Shift 为 50ms） |
| I / O | start / end = 播放头 |
| S | 播放当前行；Q/W/E/D = 起点前500 / 止点后500 / 行首500 / 行尾500 |
| Ctrl+S | 统一调 `saveAll()`（与 `#btnSync` / `#btnEditorSync` 等价）：写 lyrics.json + 交付 QRC |
| Ctrl+Z / Ctrl+Y | 撤销 / 重做（快照栈，≥50 步） |
| F | 适配缩放 |
| Esc | 取消选中当前字（回到导航态：波形点击只移播放轴） |
| ↑ ↓ | 上一行 / 下一行 |

焦点在输入框（INPUT/TEXTAREA/SELECT）时，除 Ctrl+S / Ctrl+Z 外全部不拦截。

### 4.3 质量提示（前端计算，只标红不阻止）

- 行/字 `end <= start`（错误）
- 相邻字重叠 > 0ms（警告）
- 时间越出 `[0, duration_ms]`（警告）
- 行时长 < 500ms（警告）

行列表用左侧 3px 色条 + 文字变红提示；点击行 → 播放头跳行首并选中该行首字。

### 4.4 字块条

一行字的比例条：块宽 = 该字时长，块内显示字；当前字高亮；**只有选中字的块边界可拖**（改时长，拖动超过 3px 激活）。空白（字间 gap）画成浅灰。
**点击字块 = 选中该字（再点同一个 = 取消选中）；未选中字的边界不可拖，先点选再拖。**

### 4.5 文本编辑（ASR 会错字、也会把"一句"拆错行）

**原则**：改字不能顺手把时间丢掉。所有编辑都走同一个提交通道，进撤销栈。

| 操作 | 入口 | 语义 |
|---|---|---|
| 改字 | 双击字块条上的字块；或快捷键 `Enter`（选中字后就地输入） | 输入 1 个字 = 替换；输入 N>1 个字 = 把该字拆成 N 个字，时间在 `[start, end]` 内均分（不改动后续字） |
| 改整行文本 | **右侧文本框 `#draftEditor`**：直接改 `[字幕]` / `[语音]` 行 → `#btnEditorSync` / `Ctrl+S` | 保存时按文本重建模型：`[字幕]` 只更新 OCR 文本与窗口；`[语音]` 的逐字时间以文本为准，text=字拼接、行 end=末字 end |
| 插字 | 波形区竖条「添字」按钮（`#btnAddWord`）；快捷键 `Insert` | 在当前字**之前**插入一个占位字（`·`）：前字与当前字间隙 **≥50ms** → 新字**填满空隙**；间隙 **<50ms**（含贴合产生的 `前字end+1`）或行首 → 空隙连同当前字前 40% 一起给新字，当前字保留后 60% |
| 删字 | 波形区竖条「删字」按钮（`#btnDelWord`）；快捷键 `Delete` | 删除当前字；若该行只剩这一个字，整行一起删 |
| 拆分行 / 并入 | `Ctrl+Enter` / `Ctrl+M` / `Ctrl+Shift+M` | 暂不支持（会丢失 OCR/ASR 对照字段），按键只提示；需要改块结构请重新生成对比文件并导入 |
| 增删块 | 文本框里加/删 `[字幕]`+`[语音]` 块 | 暂不支持：保存要求块数等于模型行数，块数不一致会报错且不落盘 |

行级 `start_ms` 恒为首字 `start_ms`、`end_ms` 恒为末字 `end_ms`，`text` 恒由 `words`
拼接（保存时由前端重建 + 后端 normalize 统一重算）。

### 4.6 缩放

- 滚轮：以光标为锚点缩放（**向上滚放大**），范围 `[适配全曲, 最小 8 汉字/屏]`；Shift+滚轮横向平移。
  **12-02 起滚轮是唯一的放大/缩小入口**（顶部 −/+ 按钮已删）。
- 双击波形 / `F` 键 / 波形工具条「整曲波形」= 适配全曲。
- **`Z` 键 / 波形工具条「本行波形」= 把可见区间设成当前行 ±0.3s**（跳转+放大二合一）。
  按当前句 `S.curLine` 工作，不要求选中字；当前句变化时自动展开。
- 切轨**不重置视图**（12-02 D14）：`pxPerMs/viewStart`、选区、循环区间、播放头位置与播放状态全部保留，
  只换音轨数据与 peaks；新 peaks 到位前按空态画，避免旧轨波形配新轨声音。

### 4.7 播放与倍速

- 音轨 `<audio #player>` 出声，视频小窗 `<video #video>` 静音跟随；两者 `playbackRate` 保持一致。
- 倍速（播放条 `.player-bar` 内的 `#speedSel`，1.0/0.7/0.5/0.3/0.2 五档，默认 **0.5**）必须同时写 `defaultPlaybackRate`：切轨/换项目会 `load()`，
  媒体加载算法会把 `playbackRate` 重置回 `defaultPlaybackRate`，只改 `playbackRate` 的话切轨后倍速就丢了。

### 4.8 双区同步 / 外部轮询（已删除）

legacy 架构（初稿 txt + 文本合并引擎 + 双区 active/freeze + 2s 外部文件轮询 +
`GET /lyrics/draft` / `POST /lyrics/sync`）已于 2026-12-02 整体删除，相关实现与
验收记录见 git 历史与 `改版方案-布局与文本同步.md`。当前只有 §4.9 的单文本框一种编辑模型。

### 4.9 预处理工程的单文本框编辑器（v2，2026-12-02 修订）

唯一编辑模型。复用 `#draftWrap` / `#draftEditor` 的视觉、滚动与光标高亮。

- **内容**：一个 textarea，按预处理后的文档原文逐块显示（块间空一行）：
  ```
  [字幕] [15100,5500]穆桂英我家住
  [语音] [15160,3900]富(15160,479)贵(15640,1959)富(17600,39)家(17640,519)住(18160,900)
  ```
  时间为毫秒；`[语音]` 的逐字 `(start,dur)` 与输入对比文件同格式，文本是当前最终歌词
  （aligned 替换后的字）。替换前的 ASR 原文只保留在模型 `asr_raw_text`，编辑器不显示。
- **行号槽 / 分隔线**：`#draftGutter` 每块一个号 1..N，只标在 `[字幕]` 行；`[语音]` 与空行
  不编号。`#draftGrid` 每块后一条分隔线。位置用 `#draftMirror` 逐逻辑行量 `offsetTop`
  （软折行不错位）；编辑器窄于 380px 时隐藏号列并还原内边距。
- **保存**：保存时解析 textarea：空行分块，每块必须两行且匹配
  `^\[(字幕|语音)\]\s*\[(\d+),(\d+)\](.*)$`，块数必须等于模型行数；`[字幕]` 只更新
  `ocr_text/ocr_start_ms/ocr_end_ms`；`[语音]` 用 `字(start,dur)` 重建 words（时间以文本
  为准），text=字拼接、**行 start=首字 start、end=末字 end**（`[语音]` 括号只是展示值，
  手改文本后不参与；前后端保存链路都按此不变量重算）；`[语音]` 行没有任何字视为格式
  错误。格式错误报错、不落盘。
- **保存链路**：`#btnSync` / `#btnEditorSync` / `Ctrl+S` 统一 `saveAll()` →
  `POST /api/projects/<id>/lyrics/save` → 响应 `doc` 回灌并重建 textarea 基线；只有一个脏
  状态（`#editorState` = 已保存/有修改）；导出前若脏先保存。
- **状态角标**（12-02 合并）：编辑器头部 `#editorState` 同时承担持久状态（未载入/有修改/
  已保存）与临时消息（保存中 / 保存失败 / 载入…），原顶栏 `#saveState` 已删除。临时消息
  在文本框改动、保存成功、载入完成时清除——否则“保存失败”会一直留着，哪怕之后文本已改回
  合法/已保存。
- **切换编辑区自动保存**（D6）：文本区 ↔ 波形区（文本框/编辑器面板 vs 波形/字块条/左列表/
  横向滚动条）切换时，离开区若脏（`S.dirty || preTextDirty()`）先走同一个 `saveAll()`；
  失败由 `saveAll` 报错，不阻塞切换。
- **三向联动**：只有一个"当前行" `S.curLine`（12-02 起选中与播放合并，`S.playingLine` 已删除）。
  文本框光标跨块 / 点左列表行 / 点字块 / 方向键都是"选择该行"：当前行移动到该行并 seek 到
  行首（点字块则到该字），左列表滚入可视、波形展开到该句 ±300ms、文本框光标落到该块
  `[字幕]` 行首（不抢焦点）。播放推进跨行时当前行跟着播放头走（列表/本行波形/文本框高亮
  一起换行），编辑器聚焦时不抢光标。**编辑即暂停**：文本框输入或任何模型修改（拖边界/增删字/
  改字/撤销）都会先停播放；保存时把文本框改动并入模型不算动手编辑，不打断播放。动手编辑时
  以光标所在块为准把当前行拉回来。
- **本行波形**：按当前行 `S.curLine` 工作，不要求选中字。
- **左列表**：序号 + 最终歌词 + 时长；不显示状态角标/质量色，只保留一个当前行蓝（背景 +
  左边框 + 蓝字）。播放位置由波形播放头和播放按钮表达，不再有独立的播放红行。
- **一键匹配**：已在导入预处理时执行（算法文档 §3），界面不再提供按钮。
- **隔离**：不启用初稿双区同步与外部轮询；切工程时清空编辑状态，不得串工程/串脏。

## 5. 视觉规格

浅色主题（与现有工具一致）：背景 `#f7f8fa`，面板 `#fff`，边框 `#e5e6eb`，主色 `#185fa5`，
强调（当前字）`#e24b4a`，警告 `#d4380d`，成功 `#3b6d11`。
字体 `-apple-system, "Microsoft YaHei", sans-serif`，基准 13px。波形色 `#3d4553`，进度 `#185fa5`。
视频小窗按舞台行高度撑满，**未撞宽度上限时**宽 = 高 × 16/9（12-02 三改；原固定 360×203）。
宽度上限 = 舞台宽 − 280px（给编辑器留"能改字"的最小宽度，实测 272px）。两条踩过的线别踩回去：
  · 别用百分比上限（试过 52%）：2K/4K 上它先于高度撞顶，把 16:9 压成 1.44，上下各吞 87px 黑边（4K 260px）；
    3440×1440 带鱼屏反而不触发——"超宽屏才封顶"这个说法本身就是错的；
  · 预留别贪大（试过 560px）：4:3/5:4 窗口（1280×1024、1600×1200、1100×900）舞台"宽不够高"，天天触发。
触发条件（近似，实测拟合）：`H > 0.5625 × (W − 296) + 522` 时宽度上限才会生效——**又宽又矮永不触发，高而窄才触发**。
12-02 复核 v3 实测（20 档，脚本在 `%TEMP%/review3/`）：
  · 精确 16:9、黑边 0：1024×768、1280×720、1280×800、1280×1024、1366×768、1440×900、1440×1080、1600×900、
    1600×1200、1920×1080、2560×1440、3440×1440、3840×2160、800×600；
  · 轻微截断：1920×1440 → 1624×918（上下各 2.25px，肉眼看不出）；
  · 明显黑边（都是"高而窄"或大 4:3/5:4）：1600×1280 → 各 12.25px、2560×1920 → 各 62px、1100×1300 → 804×778 各 163px、
    900×1400 → 各 269px、600×1300 → 各 304px。
撞上限时编辑器固定剩 272px（内容宽 242，约 15 个汉字/行）——这是"视频优先、编辑器保底"的取舍。

编辑器左侧有**块行号槽**（`#draftGutter`，宽 `--gutter-w: 38px`）：
每块（`[字幕]` + `[语音]`）编号 1..N，只标在 `[字幕]` 行；`[语音]` 与块间空行留空。
位置不许按 `行号 × 行高` 算：一行有软折行（1 个逻辑行排成 2~3 个视觉行），一律由 `#draftMirror` 逐行插
零尺寸标记（`.ln-mark`，和 `#draftCaret` 同款）读 `offsetTop`；滚动只 `translateY(-scrollTop)`，与 `#draftHl` 同步。
配套两条：光标所在块的号变主色加粗（`#draftHl` 的底纹铺满整行、号也落在底纹上）；
编辑器 <380px 宽时整列隐藏并把左内边距还原成 10px
（撞视频上限的窗口只剩 272px）。**改 `--gutter-w` 会同时改 `.draft-editor` 与 `.draft-mirror` 的左内边距**，
两处必须逐项一致，否则光标行高亮与行号一起错位。

同一趟测量还画**块分隔线**（`#draftGrid`，12-02 批 6）：每块 `[语音]` 之后一条 `1px #eef0f4` 横线（类似网格线，
贯穿行号列与正文），末块下不画。
与行号、`#draftHl` 共用同一套 tops 缓存与 `translateY(-scrollTop)`，窄模式（<380px）下号列隐藏但分隔线保留。
video 的 `object-fit: contain` 兜住比例不合的情况。
**不再提供折叠**（`#btnFold` 已删，video 用 `object-fit: contain` 兜底比例不合的情况）。
布局尺寸口径（12-02 批 7 定稿）：`.app-main` 纵向两段——舞台行通栏（视频左 + 编辑器右，等高）；
下段 `.wave-row` 是 `220px + 1fr` 两列栅格，左列歌词行与右列波形块（波形/滚动条/字块条/播放条四块竖排）
**等高**：行高 = `--wave-h` + 4 + `--wave-scroll-h` + 8 + `--word-h` + 8 + `--player-h` = 450px，必须写成
`calc()`（栅格 auto 行会被歌词行的 max-content 撑高，批 5 踩过）；歌词行底边因此与播放条底边齐平，
左下角刚好铺满。播放条 `.player-bar` 在波形列内，与字块条同宽；控件 `justify-content: center` 居中
（循环提示 chip 出现/消失时居中组会左右微移，属预期）。改四块高度只改 `:root` 四个变量 + calc 里的间距。
有未保存修改时 `#editorState` 显示"有修改"（`#fff4e5` 底、`#c76a00` 字）；脏按钮描边 `#f0a020`。
编辑器（12-02 三轮调整）：字体保持**等宽 `Consolas`**（中途试过系统黑体，实际使用观感更差，已还原）、
**15px / 行高 1.9（28.5px）**、文字近黑 `#1d2129`（原 12px `#4e5969` 对比不足；字号与行距是这轮真正的收益）；
字体声明必须写在 `.draft-editor, .draft-mirror` 的同一条规则里——分两处写、改字号漏一处，高亮就整行错位；
光标行高亮 = 容器底层 `#draftHl` 铺淡蓝 `#e2eefa`（初版 `#eef4fb` 实测几乎看不出，已加深一档），随 textarea 自身滚动同步。
定位**不能按 `\n` 数行**：一行可能较长，textarea 软折行会把 1 个逻辑行拆成多行（实测 34 逻辑行 → 39 视觉行）。
做法：`#draftMirror`（同字/同宽/同折行规则的不可见度量层）里插 `#draftCaret`（`inline-block;width:0;height:0;vertical-align:top`，
否则基线会把 offsetTop 推下 4px），量出逻辑行首/行尾所在视觉行，整段高亮；高度按 `行数×行高` 归一化。
滚动只改 translateY（用缓存，别每次把上万字重灌镜像层）。

## 6. 验收（集成时我按这个测）

1. 放入真实 4 音轨片段 + `[字幕]`/`[语音]` 对比文件 → 列表出现、时长正确、4 轨可切、波形能画（频谱已于 12-02 下线）。
2. 拖边界改字时长 → 保存 → 重开页面值一致；导出 txt 与 `lyrics_to_qrc` 字节口径一致。
3. 键盘全生效；撤销/重做正确。
4. 旧 QRC 初稿/纯文本导入 → 400 拒绝；缺 `lyrics_ocr.txt` 的旧工程不出现在列表。
