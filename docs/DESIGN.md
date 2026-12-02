# 歌词校对台（LyricsAlignTool）设计契约

> 本文件是两个并行开发的唯一契约。**任何一方不得单方面改字段名、路径、DOM id。**
> 目标：参照 Aegisub 的打轴范式，做"4 音轨片段 + 初稿 txt → 校对后 QRC txt"的独立工具。

## 0. 硬约束

- Python **3.10.11**（`workenv/` 便携环境，已装 flask 3.1.3 + numpy 2.2.6），**不得新增依赖**。
- 框架 **Flask**（不是 FastAPI）。前端**原生 JS + 单个 canvas 自绘**，不引入任何前端库/CDN。
- 只服务本机：`127.0.0.1`，端口 5002。
- 文件归属（禁止越界改别人的文件）：
  - A 负责：`app/server.py` `app/audio.py` `app/lyrics_store.py` `app/tests_backend.py`
  - B 负责：`app/static/index.html` `app/static/assets/*`
  - 公共只读：`app/lyrics_format.py`（从 Lab 原样复制）
  - 不碰：`workenv/` `ffmpeg/` `data/` `run.bat` `launch.py` `docs/`

## 1. 数据模型

### 1.1 素材目录（data/ 下的一个子目录 = 一个项目）

```
data/<项目名>/
  <任意>.mp4            # 1 视频 + N 音轨（本项目固定 4 轨，顺序=流水线产物：原音/伴奏/人声/左伴右唱）
                        # 也支持 .ts/.mkv/.mov/.webm/.m4v；.ts/.mkv 预览时另存 .cache/preview.mp4
  lyrics_qrc_<ms>.txt   # 初稿（QRC 兼容变体，带 XML 壳）；校对台编辑器的绑定文件
  lyrics_qrc_<ms>.txt.backup  # 初稿首次写回前的原文备份（只建一次，已存在永不覆盖）
  lyrics.json           # 校对中间态（本工具写）
  lyrics.txt            # 导出产物（本工具写；与初稿同名时先备份 .bak）
  .cache/               # 抽轨缓存（m4a/peaks），可随时删
```

项目 id = 目录名（URL 里 `quote` 编码）。**路径穿越必须校验**（realpath 前缀判断）。
初稿绑定 = `find_lyric_draft()` 结果（`lyrics_qrc_<ms>.txt` 优先），不允许选到
`lyrics.txt` / `lyrics_raw.txt` / `.backup`。

新（预处理）工程目录见 `预处理流程与前端展示方案.md` §3.1：另有 `lyrics_ocr.txt`
（原始对比文件，只读）、`lyrics.json`（version 2）与
`<输入名去 _ocr>_<首字ms>_qrc.txt`（交付 QRC，由 json 生成）；不写 `lyrics.txt`、不建 `.backup`。
`find_lyric_draft()` 只在工程确为 preprocessed 时排除 `*_qrc.txt`（交付文件）；
legacy 工程仍按原规则兜底任意 txt。

### 1.2 lyrics.json（与 docs/05 §1.1 完全一致）

```json
{"version":1,
 "meta":{"title":"","artist":"","offset_ms":0,"updated_at":"2026-11-30T20:00:00"},
 "lines":[{"start_ms":12040,"end_ms":15980,"text":"富贵富家住",
           "words":[{"char":"富","start_ms":12040,"end_ms":12400}]}]}
```

时间一律**毫秒**，一律存 start/end。行 `end_ms` = 行内最后一字 `end_ms`（保存时重算）。

`version: 2`（预处理工程）在 meta 增加 `album/source/ocr_filename`，每行增加
`ocr_text/asr_raw_text/ocr_start_ms/ocr_end_ms/kind/aligned/flags`；字段口径见
`预处理流程与前端展示方案.md` §3.2。`meta.ocr_filename` 保存上传时的原始文件名，
仅用于派生 QRC 交付名，不进入 QRC 内容。v1 文档按 legacy 处理，不自动升级。

### 1.3 初稿解析

- QRC 行：`^\[(\d+),(\d+)\](.*)$`，字：`([^()]+)\((\d+),(\d+)\)`，第二个数按**时长**解释。
- 头部 `[ti:]` `[ar:]` `[al:]` `[offset:]` 取 meta。
- 找不到任何带时间的行 → 视为纯文本：返回 `lines: []` + `raw_text`，由前端按音轨时长均分后 POST import。
- 前端编辑器的 `parseDraftText`（§4.8.1）与这里同语义，但**无时间行保留为"待对齐"行**（`words` 空、文本保留）。

## 2. HTTP API

所有响应 JSON，错误统一 `{"error":"中文说明"}` + 4xx/5xx。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/projects` | 列表：`[{id,name,video,tracks:[{index,label}],lyric_file,has_json,line_count,duration_ms,mode,has_ocr}]`；**按项目目录 mtime 倒序（最新导入/改动的在最上面）**；`mode` = `preprocessed`/`legacy`，`has_ocr` = 工程内有无 `lyrics_ocr.txt`；`duration_ms` 可为 null（未探测，不阻塞列表） |
| POST | `/api/projects/upload` | multipart：`video`(必填) `ocr`(选，旧 `lyric` 兼容) `name`(选)。`ocr` 含 `[字幕]`+`[语音]` → 预处理工程，返回 `{id, mode:"preprocessed", preprocess:{...}, qrc_name, first_ms}`（无 `[语音]` 时附 `warning`）；含 `<QrcInfos>`/纯文本 → legacy，返回 `{id, mode:"legacy"}`。预处理失败 400 且不建目录；落盘视频与 `lyrics_ocr.txt`（原始字节）。legacy 初稿名以 `_qrc.txt` 结尾时落盘加 `draft_` 前缀（历史行为，保留） |
| DELETE | `/api/projects/<id>` | 删除整个项目目录（视频/歌词/`.cache`），不可恢复；只允许 data 根下的直接子目录，目录不存在 → 404。Windows 下文件被占用（正在播放）→ 500 `{error}`。返回 `{ok:true, id}` |
| POST | `/api/projects/import` | 启动页按**本机路径**导入：`{video, lyric, name}`（JSON）。`video` 必填，扩展名须在 `VIDEO_EXTS`（`.mp4/.mkv/.mov/.webm/.m4v/.ts`）；`lyric` 可空（只导入视频）。路径先去掉首尾空白与包裹引号（Windows 复制地址），再转绝对路径；读源文件复制进项目目录，其余落盘/预处理/返回结构与 upload 一致。视频复制失败会删掉半截目录 |
| GET | `/api/projects/<id>/video` | Range 流式返回原视频（小窗播放用）；`.ts/.mkv` 浏览器播不了，先用 ffmpeg 流复制（`-map 0:v:0 -c copy`）成 `.cache/preview.mp4` 再返回 |
| GET | `/api/projects/<id>/audio?track=<n>` | 抽第 n 条音轨，缓存为 `.cache/a<n>.m4a`，Range 流式 |
| GET | `/api/projects/<id>/peaks?track=<n>` | `{duration_ms, points:[0..1 × ≤8000]}`（分桶取峰值） |
| GET | `/api/projects/<id>/lyrics` | 返回 lyrics.json；不存在则从 txt 解析（不落盘）；纯文本时带 `raw_text` |
| PUT | `/api/projects/<id>/lyrics` | body = 1.2 结构；规范化后原子写 lyrics.json，回写规范化结果（legacy/调试用） |
| POST | `/api/projects/<id>/lyrics/save` | body = v2 文档；normalize → 写 lyrics.json → 重写 `<输入名去_ocr>_<首字ms>_qrc.txt`（过滤无语音占位行、`[ti:未知]`）→ 返回 `{doc, qrc_name, first_ms}`。新前端统一走这个 |
| POST | `/api/projects/<id>/lyrics/import` | `{text, duration_ms}` → 按行/字均分重建时间轴，写 lyrics.json + lyrics_raw.txt |
| GET | `/api/projects/<id>/lyrics/export` | legacy：生成 QRC 文本（`lyrics_format.lyrics_to_qrc`），写 `lyrics.txt`（同名先备份 `.bak`）。preprocessed：直接返回当前 `_qrc.txt`（缺失时由 json 现场生成），不写 `lyrics.txt`；`Content-Disposition: attachment`，下载名同文件名 |
| GET | `/api/projects/<id>/lyrics/draft` | 初稿快照 `{name, text, hash(sha1 hex, 原始字节), mtime_ns}`；text 按 utf-8-sig 解码；工程无初稿 → 404 |
| POST | `/api/projects/<id>/lyrics/sync` | body = 1.2 结构 → normalize → 备份（`<初稿名>.backup`，仅首次）→ `lyrics_to_qrc` 序列化写回初稿 txt（**编码/换行跟随源文件**：源带 BOM 保留 BOM，源 CRLF 写 CRLF）→ 写 lyrics.json → 返回 `{name, text, hash, mtime_ns}`；无初稿 → 409 |

`GET/PUT /lyrics` 与 `GET /lyrics/export` 行为不变。`PUT /lyrics` 仍只写 lyrics.json；前端仅在**无初稿工程**时回退使用它保存（见 §4.8）。
写回序列化口径（`lyrics_to_qrc`）：`[al:]` 缺省输出"未知专辑"、`[by:]` 置空、`<QrcHeadInfo SaveTime>` 每次重生成——源初稿的头字段如有特殊值，以同目录 `.backup` 留存的原文为准。

音轨标签固定：`["原音","伴奏","人声","左伴右唱"]`（与流水线产物轨道顺序一致），索引即 `0..3`（不足 4 条按实际数量给）。

**前端取数护栏（12-02 起为硬性约定）**：任何按工程/音轨拉的接口（`peaks` / `lyrics` / `draft`）响应回来时，
必须校验"当前工程 id 与请求时一致、当前音轨与请求时一致"再写状态。只校验音轨是不够的——
两个工程默认音轨都是"人声"时，切工程后上一工程的在途响应会直接画到新工程上。
默认音轨（人声）的 peaks 加载失败要自动退回第 0 轨，不能让人打开工程就空着。

## 3. 页面结构（单页，`/` 直接返回 index.html）

页面加载后先显示**启动输入页**（`#startMask` 覆盖层）：粘贴/输入「视频路径 + 歌词路径」（`[字幕]`+`[语音]` 对比文件，可选项目名）→ 点「导入」→ `POST /api/projects/import` → 直接进入该项目校对界面；或点「已有项目」列表进入（每行右侧「删除」可删掉整个项目目录，弹窗确认）。输入视频路径时，歌词路径按"去掉最后一个后缀 + `_ocr.txt`"自动带出（`ep01.mp4` / `ep01.ts` → `ep01_ocr.txt`）；歌词框被手动改过后不再覆盖。旧 QRC 初稿/纯文本仍可导入，走 legacy。顶栏 `#projSel` 切换项目不受影响。

**地址栏路由**（2026-12-02）：进入工程时把 id 写进 hash `#/p/<id>`（`history.pushState`，不触发额外 hashchange）；刷新 / 前进后退 / 直接粘贴链接都会按地址恢复工程，工程列表加载完成（`fillProjects`）后由 `applyRoute()` 校验 id 存在再进入。hash 为空（`/`）显示启动页；hash 指向的工程不存在或已删除 → `replaceState` 清 hash、回启动页并 toast「项目不存在或已删除」；删除当前工程先清 hash 再 `location.reload()`。切换工程失败（切换前同步失败）时地址回滚到原工程。下拉 `#projSel` 切换也走 `enterProject`，保证 hash 同步。

```
启动页  覆盖层   视频路径/歌词路径/项目名（文本框）+ 「导入」 + 已有项目列表（含删除）
header  48px   项目下拉 | 导入初稿 | 导出 QRC | 状态
               （「一键匹配时间」按钮 2026-12-02 删除：一键匹配已并入导入预处理）
               （12-02 起音轨/缩放/频谱全部移出顶栏，见下面的波形区工具条）
main    .app-main  纵向两段（12-02 批 7 按需求方参考图定稿）
        上段 .stage  flex:1 1 auto，**通栏**；视频小窗（左）与编辑器（右）stretch 等高
          .video-box  高度撑满舞台行，宽按 16:9 自适应（宽度上限 = 舞台宽 − 280px；原固定 360×203）
          .editor-panel 吃掉剩余宽度 = 编辑器面板 #editorPanel（批 2 可编辑）
                        头部：#editorFileName | #editorState 角标 | #btnEditorSync(保存修改)
                        主体：#draftWrap > #draftGrid(逻辑行分隔线) + #draftHl(光标行高亮层)
                              + #draftGutter(歌词行号槽) + #draftMirror(度量层) + #draftEditor（textarea，等宽可编辑）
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

`#projSel #btnImport #importFile #btnExport #saveState #trackSel #zoomFit
#btnZoomLine #video #stage
#waveWrap #waveCanvas #waveScroll #waveScrollThumb #waveTools #btnSync #btnAddWord #btnDelWord
#wordWrap #wordCanvas #wordEdit #lineList #lineCount
#editorPanel #editorFileName #editorState #btnEditorSync #draftWrap #draftHl
#draftMirror #draftCaret #draftEditor #draftGutter #draftGutterInner #draftGrid #draftGridInner
#btnPlay #player #timeCur #timeTotal #speedSel #loopChip #btnLoopClear #toast(动态创建)
#startMask #startVideo #startLyric #startName #btnStartUpload #startStatus #startList`

预处理工程与原初稿编辑器共用同一套文本框 id：
`#draftWrap` `#draftEditor` `#draftGutter` `#draftGrid` `#draftHl` `#draftMirror`
左列表：`.line-item.active`（选中蓝）/ `.line-item.playing`（播放红）。

批 1/2 已删除的 id（不得再引用）：`#btnSave #wChar #wStart #wEnd #wDur #ws-50 #ws-10 #ws10 #ws50
#we-50 #we-10 #we10 #we50 #wsHead #weHead #wEdit #lineText #btnApplyText #lineTimeInfo
#offsetInput #btnApplyOffset`（起止时间改拖动/快捷键，行文本改右侧编辑器，字改双击/Enter）。

12-02 已删除的 id（不得再引用）：`#btnMode #zoomIn #zoomOut`（频谱整体下线；缩放只剩滚轮。
"适配"改名"整曲波形"沿用 `#zoomFit`，"缩放到本行"改名"本行波形"沿用 `#btnZoomLine`）。
12-02 三改删除的 id：`#btnFold`（视频小窗不再折叠，改按舞台高度自适应宽度）。
12-02 晚删除的 id：`#btnFillGaps`（一键匹配并入导入预处理，界面不再提供）。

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
| Ctrl+S | legacy：**波形区同步**（= 点 `#btnSync`）：写回初稿 txt + lyrics.json，保存后自动跳到下一行开头；无改动时只跳行。文本区的保存用 `#btnEditorSync`。preprocessed：统一调 `saveAll()`（= 点 `#btnSync` 或 `#btnEditorSync`） |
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
| 改整行文本 | **右侧初稿编辑器 `#draftEditor`**：直接改文本 → `#btnEditorSync`（或切到波形区自动同步） | 走 §4.8 文本合并引擎：文件没改时间的行保留内存时间（同字数按位替换 / 字数不同 `realignWords`）；改过时间的行以文件为准 |
| 插字 | 波形区竖条「添字」按钮（`#btnAddWord`）；快捷键 `Insert` | 在当前字**之前**插入一个占位字（`·`）：前字与当前字间隙 **≥50ms** → 新字**填满空隙**；间隙 **<50ms**（含贴合产生的 `前字end+1`）或行首 → 空隙连同当前字前 40% 一起给新字，当前字保留后 60% |
| 删字 | 波形区竖条「删字」按钮（`#btnDelWord`）；快捷键 `Delete` | 删除当前字；若该行只剩这一个字，整行一起删 |
| 拆分行 | 快捷键 `Ctrl+Enter`（按钮已移除） | 把当前行从**当前字**起切成两行：原行保留前段，新行从当前字开始；两行 text 各自重拼，行 end = 末字 end。也可直接在初稿 txt 里换行 |
| 并入下一行 | 快捷键 `Ctrl+M`（按钮已移除） | 当前行 words 与下一行 words 拼接成一行，end 取末字 end。也可直接在初稿 txt 里去掉换行 |
| 并入上一行 | 快捷键 `Ctrl+Shift+M`（按钮已移除） | 同上，方向相反 |
| 增删行 | 初稿编辑器：加行 = 新增一行文本；删行 = 删掉一行 | 新增行没有时间 → 成为"待对齐"行（`words` 空，行文本保留）；在 txt 里给该行补 `[起,长]字(起,长)…` 标注后「保存修改」即完成对齐（该行以文件时间为准）。删除的行其时间一并丢弃 |

拆/并之后必须重算：`line.text = words.map(char).join('')`，`line.start_ms = words[0].start_ms`，`line.end_ms = 最后一个字的 end_ms`。任一端是待对齐行（有文本、无字）时拆/并拒绝执行（文本会被吞），先在 txt 里补时间再操作。

**待对齐行**：`words` 为空且**无有效时长（`end <= start`，如 `[0,0]` / `[2000,0]`）**的歌词行（文本保留）是唯一合法的"待对齐"状态——合并引擎新增的无标注行就是这种；任何字编辑入口都不会清掉它（`commitEdit` 只清理无字且无文本的真空行）。
它们随同步写回 txt（序列化为 `[起,长]行文本`），行列表时长 0、波形不画字块；导出前体检会提示。
行级时间有效（`[start,dur]纯文本`、无逐字标注）的行**不是**待对齐行：加载时按行起止均分展开为可编辑字块（旧行为），保存后即成为逐字时间。

### 4.6 缩放

- 滚轮：以光标为锚点缩放（**向上滚放大**），范围 `[适配全曲, 最小 8 汉字/屏]`；Shift+滚轮横向平移。
  **12-02 起滚轮是唯一的放大/缩小入口**（顶部 −/+ 按钮已删）。
- 双击波形 / `F` 键 / 波形工具条「整曲波形」= 适配全曲。
- **`Z` 键 / 波形工具条「本行波形」= 把可见区间设成当前行 ±0.3s**（跳转+放大二合一）。
  legacy 仍**必须先选中一个字**（没选中字按钮置灰、`Z` 无效，12-02 语义）；
  preprocessed 直接按当前句 `S.curLine` 工作，不要求选中字，且当前句变化时自动展开。
- 切轨**不重置视图**（12-02 D14）：`pxPerMs/viewStart`、选区、循环区间、播放头位置与播放状态全部保留，
  只换音轨数据与 peaks；新 peaks 到位前按空态画，避免旧轨波形配新轨声音。

### 4.7 播放与倍速

- 音轨 `<audio #player>` 出声，视频小窗 `<video #video>` 静音跟随；两者 `playbackRate` 保持一致。
- 倍速（播放条 `.player-bar` 内的 `#speedSel`，1.0/0.7/0.5/0.3/0.2 五档，默认 **0.5**）必须同时写 `defaultPlaybackRate`：切轨/换项目会 `load()`，
  媒体加载算法会把 `playbackRate` 重置回 `defaultPlaybackRate`，只改 `playbackRate` 的话切轨后倍速就丢了。

### 4.8 双区同步（初稿编辑器，批 2；legacy 专用）

> 预处理工程（`mode = preprocessed`）不走本节：没有初稿绑定、没有双区 active/freeze、没有 2s 外部轮询，改用 §4.9 的单文本框编辑器。

页面分两个编辑区：**波形区**（波形 canvas + 字块条 + 左侧行列表 + 横向滚动条）与**文本区**（右侧初稿编辑器 `#editorPanel`）。

- **激活区**：默认波形区。文本区 = 面板 `mousedown`/编辑框聚焦；波形区 = 波形 canvas / 字块条 / 行列表 / 滚动条 `mousedown`。
  激活区边框/标题主色高亮；冻结区无高亮。
- **脏判定**：`waveDirty` = 模型自上次落盘有改动（`commitEdit`/拖动）；`editorDirty` = 编辑框内容 ≠ 磁盘快照（按 `\n` 归一后比较，CRLF 不影响）。
- **角标**：`#editorState` 状态为 `未载入 / 无初稿 / 已同步 / 待同步 / 外部已修改`；`待同步` 为黄色角标（文本区有未提交内容），
  `外部已修改` 为红色角标（外部轮询冲突提示，见 §4.8.2）。
  波形区脏时 `#btnSync` 描橙圈；文本区脏时 `#btnEditorSync` 描橙圈。
- **按钮可用性（D8）**：`#btnSync` 只在 `waveDirty` 时启用；`#btnEditorSync` 只在 `editorDirty` 时启用；工程无初稿时编辑器禁用、`#btnEditorSync` 恒禁用。
- **无初稿工程**：波形区保存（按钮 / Ctrl+S / 切区与切工程前的自动同步）回退为 `PUT /lyrics`——仅写 lyrics.json，不改任何 txt；状态栏与 toast 标注"仅 lyrics.json"。
- **落盘动作（两区共用，D7）**：`POST /lyrics/sync`（§2）→ 更新基线（`lastDiskText = resp.text`、`lastKnownHash = resp.hash`）→ 模型按写回文本重建 → 清脏 → 刷新行列表/波形/编辑框。**仅波形区直存路径**在写回前会把磁盘里"无行级时间、无逐字标注（`start==end==0`）且模型缺失"的裸文本行补进模型为待对齐（只增不改，不置脏、不入撤销栈）；行级时间行后端加载不丢、不在此列；文本区保存以编辑框文本为权威，跳过补行（编辑框里删掉的裸行不能被补回）。
- **文本区保存**（`#btnEditorSync`）：先 `mergeDraftText(#draftEditor.value)`（§4.8.1 合并引擎）→ 再同一落盘动作 → 编辑框回显 `resp.text`。
  `externalNotice` 置位时先弹一次确认（保存将以此处内容为准），见 §4.8.2。
- **切换激活区**：离开区脏 → 先自动同步（toast 提示），成功才切换；失败保持原激活区并报错。
  自动同步遇到 `externalNotice` 不弹确认（静默取编辑框为准），见 §4.8.2。
- **切换工程**：同样先把脏区落盘（文本区优先），失败则中止切换并报错。
- **失败语义**：解析失败 / IO 错误 → 明确报错，不更新基线、不清脏、不改选中。

#### 4.8.1 文本合并引擎（文本 → 时间）

前端 `parseDraftText(text)` 与后端 `parse_lyrics_text` 同语义（交叉验证过样例）：去 `<QrcInfos>` 壳；
`[ti:][ar:][al:][offset:][by:]` 进 meta；`[start,dur]字(start,dur)...` 进行/字；无时间行 → 纯文本行（`words` 空）。
**壳/行格式破损 → 抛错中止**，不合并不落盘。壳外残留（`LyricContent` 属性与标准壳标签之外的任何非空内容，
如 `</QrcInfos>` 之后追加的行）同样视为壳破损 → 抛错中止，绝不静默丢弃。

合并规则（`mergeDraftText`）：

1. 新解析行与当前模型做**整行文本完全相同的单调锚定**（LCS），锚点之间剩余行按顺序配对。
2. 对每个配对行先与**上次磁盘快照**（`parse(lastDiskText)`）做同样的匹配，判 `timeTouched`：
   该行字时间标注数组 `(start,end) 序列` + 行 start 与快照对应行不同 → true；快照无对应行 → true。
3. `timeTouched == false` → 保留内存时间（含未同步的拖动），只应用文本变化：
   同字数按位替换；字数不同走 `realignWords`（公共前后缀保留，中间在旧区间均分/塞空隙，可产生 0 时长占位字）。
4. `timeTouched == true` → 该行整体以文件为准（文本+时间都采用解析值）。
5. 新文件多出的行：自带逐字时间标注 → 直接采用文件时间（一步完成对齐）；无标注 → 新增"待对齐"行（`words` 空，按位置插入）。模型多出的行 → 丢弃。
6. 整体走 `commitEdit` 单步提交（可撤销），行 end 重算为末字 end；`[ti:][ar:][offset:]` 也以编辑框为准。

外部文件监听（2s 轮询 / `externalNotice`）见 §4.8.2。

#### 4.8.2 外部文件监听与冲突处理（批 3）

> 方案 D10/D11 的实现契约。外部编辑器（VS Code 等）直接改初稿 txt 时，
> 客户端在 ~2s 内感知并按"编辑框是否脏"分流处理。

- **轮询**：初稿载入成功（`applyDraftInfo`）后启动 `setInterval` 2000ms → `GET /lyrics/draft`；
  切工程（`resetEditor`）时清除，新工程初稿载入后重建。以下情况**整轮跳过**（不请求、**不更新** `lastKnownHash`）：
  无工程 / `!draftReady` / 页面隐藏（`document.hidden`） / 同步进行中（`zoneBusy` 非空或 sync 在途） / 上轮 GET 未返回。
  **在途竞态防护**：每轮发起时记录代际 `pollSeq` 与发起时基线 `baseHash`；响应到达时代际已被停表/新一轮取代、
  或 `baseHash ≠ 当前 lastKnownHash`（在途期间手动保存先完成）→ 本轮结果直接丢弃（返回 `'skip'`，不判定、不更新基线）。
- **自写抑制**：每轮 `res.hash === S.lastKnownHash` → 忽略本轮。每次 sync 成功后由 `applySyncResult`
  把基线更新为响应里的 `hash`（`lastDiskText` 同步更新），因此自家保存不会在下一轮被当成外部修改。
- **外部变化（D10，编辑框干净时）**：
  - 先更新 `lastKnownHash = res.hash`（破损版本同样生效，避免每 2s 重复报错）；
  - 用 §4.8.1 合并引擎 `mergeDraftText(res.text)` 合并（快照 = `lastDiskText`）：外部只改文本 → 内存时间保留
    （含未同步的拖动）；外部改了该行时间标注 → 该行以文件为准；行增删按"整行文本锚定 + 顺序配对"；
  - 成功后 `lastDiskText = res.text`、编辑框回显、行列表/波形刷新，toast 一次「检测到外部修改，已合并」；
    合并走 `commitEdit`（单步可撤销，模型置脏，保存时写回"外部文本 + 内存时间"的组合）。
  - 合并结果与现模型逐字节一致（如外部只改了壳空白 / `SaveTime`）→ 不压撤销栈、不置脏，只刷基线与回显，**不 toast**。
    外部改行内容或 meta（`[ti:]` 等）属真实变化：行级合并置脏入撤销栈并 toast；meta-only 变化（磁盘即权威、不置脏）也会 toast。
    已知边界：meta-only 外部合并后 `lyrics.json` 的 meta 暂为旧值（导出接口读 json），导出前请先保存一次。
  - 外部文本解析失败（壳/行破损）→ 不合并；`lastKnownHash` 已更新，同一破损版本只 toast 警告一次
    「外部修改格式破损，未合并」。
- **冲突提示（D11，编辑框有未保存输入时）**：只置 `externalNotice = true` 并更新角标，**绝不覆盖编辑框内容**；
  同一外部版本（按 hash）只 toast 提示一次。编辑框若被改回与基线一致（回到干净态），下一轮轮询会走上面的合并路径
  并自动解除提示；磁盘若被改回基线 hash，也直接解除提示。
- **保存确认（D11）**：`externalNotice` 置位时点 `#btnEditorSync` → 先
  `confirm("磁盘文件已被外部修改，保存将以此处内容为准，继续？")`，取消则中止（保留编辑框与提示）；
  确认后照常 `syncEditor` 合并落盘，成功即清 `externalNotice`（失败不清）。
  **切区 / 切工程的自动同步（D6）遇到 `externalNotice` 不弹确认，静默取编辑框内容为准执行。**
  取舍：自动同步是"离开前的保命动作"，弹窗会打断切区手势；此时放弃编辑框内容更容易丢数据，
  故选择"保编辑框、静默覆盖磁盘"，用户仍可在角标/toast 提示后主动决定（不切区即可保留现场）。
- **角标优先级**：`#editorState` = 未载入 > 无初稿 > **外部已修改（红 `notice` 态）** > 待同步（黄 `warn` 态） > 已同步。
  注：与任务书建议的"待同步 > 外部已修改"相反——D11 的现场恰恰是"编辑框脏 + 外部又改"，
  若待同步优先，"外部已修改"在最需要它的时刻永远不可见。
- **失败静默（打磨）**：轮询的网络/服务异常不弹 toast、不改角标；连续 3 轮失败在状态栏
  （`#saveState`）提示一次「初稿文件监听中断，正在自动重试」，恢复后提示一次「初稿文件监听已恢复」。
  已知边界：初稿文件被外部**删除**时轮询 404 按网络失败处理（不会自动切"无初稿"态），保存会 409 报错；
  恢复方式为重新放置初稿或重新导入。
- **测试开关**：`window.__draftPollNow()` 手动执行一轮（返回 `'skip'|'same'|'notice'|'merged'|'parse-error'|'error'`）；
  `window.__draftPollSetEnabled(false/true)` 只停/启自动定时器（手动 `__draftPollNow()` 始终执行）；`window.__zoneState()` 额外暴露
  `externalNotice / externalNoticeHash / syncing / pollTimer / pollEnabled / pollFails / pollWarned`。

### 4.9 预处理工程的单文本框编辑器（v2，2026-12-02 修订）

仅 `mode = preprocessed` 的工程使用；legacy 继续用 §4.8 的初稿编辑器。两者共用
`#draftWrap` / `#draftEditor`，按模式切换内容，不维护两套编辑器。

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
  为准），text=字拼接、行 start 取括号 start、end=末字 end；扩展字段保留。格式错误报错、
  不落盘。
- **保存链路**：`#btnSync` / `#btnEditorSync` / `Ctrl+S` 统一 `saveAll()` →
  `POST /api/projects/<id>/lyrics/save` → 响应 `doc` 回灌并重建 textarea 基线；只有一个脏
  状态（`#editorState` = 已保存/有修改）；导出前若脏先保存。
- **三向联动**：文本框光标跨块 → 左列表 `.active` 跳到该行 + 波形展开到该句 ±300ms；
  点左列表行 → 文本框光标落该块 `[字幕]` 行首（不抢焦点）并展开波形；点字块/波形画布换行
  → 列表与文本框同步并展开到该句。同一块内移动不重复缩放，块间空行不动作。
- **本行波形**：preprocessed 按当前句 `S.curLine` 工作，不要求选中字；legacy 仍要求选中字。
- **左列表**：序号 + 最终歌词 + 时长；不显示状态角标/质量色，只保留选中蓝与播放红。
- **一键匹配**：已在导入预处理时执行（算法文档 §3），界面不再提供按钮。
- **隔离**：新模式不启用初稿双区同步、2s 外部轮询、`/lyrics/draft`、`/lyrics/sync`；
  切工程时清空编辑状态，不得串工程/串脏。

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

初稿编辑器左侧有**歌词行号槽**（`#draftGutter`，宽 `--gutter-w: 38px`，12-02 批 6）：
只给**歌词行**编号 1..N（口径与左列表、字块条的"第 N/19 行"一致），QRC 壳行与元信息行留空。
"哪行算歌词行"必须与 `parseDraftText` 同口径——非空、不是 `<` 开头的壳行、不是 `[ti:/ar:/al:/offset:/by:]`、
不是半截的 `[` 破损行（其余都算，含纯文本"待对齐行"），并且行首必须落在 `LyricContent="…"` 区间内，
否则壳的收尾行 `"/>` 会被当成待对齐行多编一个号（实测多出第 20 号）。
位置不许按 `行号 × 行高` 算：初稿有软折行（1 个逻辑行排成 2~3 个视觉行），一律由 `#draftMirror` 逐行插
零尺寸标记（`.ln-mark`，和 `#draftCaret` 同款）读 `offsetTop`；滚动只 `translateY(-scrollTop)`，与 `#draftHl` 同步。
配套三条：光标所在行的号变主色加粗（`#draftHl` 的底纹铺满整行、号也落在底纹上）；编辑框有未保存内容时号淡化
（这套号是从编辑框文本算的，还没跟模型同步）；编辑器 <380px 宽时整列隐藏并把左内边距还原成 10px
（撞视频上限的窗口只剩 272px）。**改 `--gutter-w` 会同时改 `.draft-editor` 与 `.draft-mirror` 的左内边距**，
两处必须逐项一致，否则光标行高亮与行号一起错位。

同一趟测量还画**逻辑行分隔线**（`#draftGrid`，12-02 批 6）：每个逻辑行之间一条 `1px #eef0f4` 横线（类似网格线，
贯穿行号列与正文），画在"本行最后一个视觉行"的下边界——软折行的行中间不断线；末行下不画。
与行号、`#draftHl` 共用同一套 tops 缓存与 `translateY(-scrollTop)`，窄模式（<380px）下号列隐藏但分隔线保留。
video 的 `object-fit: contain` 兜住比例不合的情况。
**不再提供折叠**（`#btnFold` 已删，video 用 `object-fit: contain` 兜底比例不合的情况）。
布局尺寸口径（12-02 批 7 定稿）：`.app-main` 纵向两段——舞台行通栏（视频左 + 编辑器右，等高）；
下段 `.wave-row` 是 `220px + 1fr` 两列栅格，左列歌词行与右列波形块（波形/滚动条/字块条/播放条四块竖排）
**等高**：行高 = `--wave-h` + 4 + `--wave-scroll-h` + 8 + `--word-h` + 8 + `--player-h` = 450px，必须写成
`calc()`（栅格 auto 行会被歌词行的 max-content 撑高，批 5 踩过）；歌词行底边因此与播放条底边齐平，
左下角刚好铺满。播放条 `.player-bar` 在波形列内，与字块条同宽；控件 `justify-content: center` 居中
（循环提示 chip 出现/消失时居中组会左右微移，属预期）。改四块高度只改 `:root` 四个变量 + calc 里的间距。
激活区高亮 = 边框主色 + 2px 淡色光圈；"待同步"角标底色 `#fff4e5`、文字 `#c76a00`；脏按钮描边 `#f0a020`。
初稿编辑器（12-02 三轮调整）：字体保持**等宽 `Consolas`**（中途试过系统黑体，实际使用观感更差，已还原）、
**15px / 行高 1.9（28.5px）**、文字近黑 `#1d2129`（原 12px `#4e5969` 对比不足；字号与行距是这轮真正的收益）；
字体声明必须写在 `.draft-editor, .draft-mirror` 的同一条规则里——分两处写、改字号漏一处，高亮就整行错位；
光标行高亮 = 容器底层 `#draftHl` 铺淡蓝 `#e2eefa`（初版 `#eef4fb` 实测几乎看不出，已加深一档），随 textarea 自身滚动同步。
定位**不能按 `\n` 数行**：初稿一行常见上百字，textarea 软折行会把 1 个逻辑行拆成多行（实测 34 逻辑行 → 39 视觉行）。
做法：`#draftMirror`（同字/同宽/同折行规则的不可见度量层）里插 `#draftCaret`（`inline-block;width:0;height:0;vertical-align:top`，
否则基线会把 offsetTop 推下 4px），量出逻辑行首/行尾所在视觉行，整段高亮；高度按 `行数×行高` 归一化。
滚动只改 translateY（用缓存，别每次把上万字重灌镜像层）。
"外部已修改"角标底色 `#fdecea`、文字 `#d4380d`（红，与"待同步"黄明确区分）。

## 6. 验收（集成时我按这个测）

1. 放入真实 4 音轨片段 + QRC 初稿 → 列表出现、时长正确、4 轨可切、波形能画（频谱已于 12-02 下线）。
2. 拖边界改字时长 → 保存 → 重开页面值一致；导出 txt 与 Lab 的 `lyrics_to_qrc` 字节口径一致。
3. 键盘 12 条全生效；撤销/重做正确。
4. 纯文本初稿 → 自动均分 → 可编辑 → 导出。
