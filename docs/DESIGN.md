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
  lyrics_qrc_<ms>.txt   # 初稿（QRC 兼容变体，带 XML 壳）
  lyrics.json           # 校对中间态（本工具写）
  lyrics.txt            # 导出产物（本工具写；与初稿同名时先备份 .bak）
  .cache/               # 抽轨缓存（m4a/peaks/spectrum），可随时删
```

项目 id = 目录名（URL 里 `quote` 编码）。**路径穿越必须校验**（realpath 前缀判断）。

### 1.2 lyrics.json（与 docs/05 §1.1 完全一致）

```json
{"version":1,
 "meta":{"title":"","artist":"","offset_ms":0,"updated_at":"2026-11-30T20:00:00"},
 "lines":[{"start_ms":12040,"end_ms":15980,"text":"富贵富家住",
           "words":[{"char":"富","start_ms":12040,"end_ms":12400}]}]}
```

时间一律**毫秒**，一律存 start/end。行 `end_ms` = 行内最后一字 `end_ms`（保存时重算）。

### 1.3 初稿解析

- QRC 行：`^\[(\d+),(\d+)\](.*)$`，字：`([^()]+)\((\d+),(\d+)\)`，第二个数按**时长**解释。
- 头部 `[ti:]` `[ar:]` `[al:]` `[offset:]` 取 meta。
- 找不到任何带时间的行 → 视为纯文本：返回 `lines: []` + `raw_text`，由前端按音轨时长均分后 POST import。

## 2. HTTP API

所有响应 JSON，错误统一 `{"error":"中文说明"}` + 4xx/5xx。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/projects` | 列表：`[{id,name,video,tracks:[{index,label}],lyric_file,has_json,line_count,duration_ms}]`，`duration_ms` 可为 null（未探测，不阻塞列表） |
| POST | `/api/projects/upload` | multipart：`video`(必填) `lyric`(选) `name`(选)。落盘 `data/<name>/`，返回 `{id}`；lyric 文件与工具产物同名（`lyrics.txt`/`lyrics_raw.txt`）时自动加 `draft_` 前缀，保持可被初稿扫描 |
| GET | `/api/projects/<id>/video` | Range 流式返回原 mp4（小窗播放用） |
| GET | `/api/projects/<id>/audio?track=<n>` | 抽第 n 条音轨，缓存为 `.cache/a<n>.m4a`，Range 流式 |
| GET | `/api/projects/<id>/peaks?track=<n>` | `{duration_ms, points:[0..1 × ≤8000]}`（分桶取峰值） |
| GET | `/api/projects/<id>/spectrum?track=<n>` | `{duration_ms, cols, rows, hop_ms, data:"<base64 uint8>"}`，**帧优先**：矩阵形状 (cols, rows)，`data[frame*rows + bin]`，bin 0 = 最低频，值 0..255 为归一化能量 |
| GET | `/api/projects/<id>/lyrics` | 返回 lyrics.json；不存在则从 txt 解析（不落盘）；纯文本时带 `raw_text` |
| PUT | `/api/projects/<id>/lyrics` | body = 1.2 结构；规范化后原子写 lyrics.json，回写规范化结果 |
| POST | `/api/projects/<id>/lyrics/import` | `{text, duration_ms}` → 按行/字均分重建时间轴，写 lyrics.json + lyrics_raw.txt |
| GET | `/api/projects/<id>/lyrics/export` | 生成 QRC 文本（`lyrics_format.lyrics_to_qrc`），写 `lyrics.txt`（同名先备份 `.bak`），`Content-Disposition: attachment` |

音轨标签固定：`["原音","伴奏","人声","左伴右唱"]`（与流水线产物轨道顺序一致），索引即 `0..3`（不足 4 条按实际数量给）。

## 3. 页面结构（单页，`/` 直接返回 index.html）

页面加载后先显示**启动输入页**（`#startMask` 覆盖层）：选择「视频 + 歌词 txt（+可选项目名）」→ `POST /api/projects/upload` → 直接进入该项目校对界面；或点「已有项目」列表进入。顶栏 `#projSel` 切换项目不受影响。

```
启动页  覆盖层   视频/歌词/项目名 + 「导入并开始校对」 + 已有项目列表
header  48px   项目下拉 | 音轨下拉 | 波形/频谱 | 缩放 -/适配/+ | 保存 | 导出 QRC | 状态
main    grid: 220px  | 1fr
  左栏 行列表（行号/文本/时长；异常行标红；点击选中并跳到该行起点）
  中列 三行：
      .stage   视频小窗(360×203) + 当前字属性面板（flex:1）
      .wave    canvas（主编辑区，min-height 220px）
      .wordbar canvas（字块条，高度 88px）
footer  56px   播放/暂停 | 时间 00:00.0/00:00.0 | 倍速 | 循环提示 | 清除选区
```

### 3.1 DOM id（B 必须用这些 id，A 不关心）

`#projSel #btnImport #btnSave #btnExport #saveState #trackSel #btnMode #zoomIn #zoomOut #zoomFit
#video #waveWrap #waveCanvas #wordCanvas #lineList #lineCount
#wChar #wStart #wEnd #wDur #ws-50 #ws-10 #ws10 #ws50 #we-50 #we-10 #we10 #we50 #wsHead #weHead
#lineText #btnApplyText #lineTimeInfo #offsetInput #btnApplyOffset
#btnPlay #timeCur #timeTotal #speedSel #loopChip #btnLoopClear
#startMask #startVideo #startLyric #startName #btnStartUpload #startStatus #startList`

## 4. 交互规格（照 Aegisub）

### 4.1 波形区鼠标

**选中开关**：字块条点字块 = 选中该字（右栏显示该字）；再点同一个字块（或按 `Esc`）= 取消选中。
**点击波形（左右键）永不改字，任何选中状态都只移动播放头**；字的起止时间只通过：拖边界、右栏 `#wStart/#wEnd` 输入框、±按钮、`I/O` 键（=播放头）。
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

**贴合/交换规则**（对所有起止时间编辑入口生效）：start 最小只能贴到前字 `end_ms + 1`，end 最大只能贴到后字 `start_ms − 1`（填满空隙但不重叠）；拖动中 start 滑过自己的 end（或 end 滑过 start）时两根光标交换身份、被拖的光标继续拖，永远保证 `start ≤ end`；后字/前字已紧贴放不下时宁可拖不动，绝不与邻字重叠。入口：拖边界、`#wStart/#wEnd` 输入框、±按钮、键盘 `[ ] ; '`、`I/O` 取播放头。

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
| Ctrl+S | 保存（保存后自动跳到下一行开头） |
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
| 改字 | 双击字块条上的字块；或右栏 `#wEdit` 输入后回车；或快捷键 `Enter` | 输入 1 个字 = 替换；输入 N>1 个字 = 把该字拆成 N 个字，时间在 `[start, end]` 内均分（不改动后续字） |
| 改整行文本 | 双击行列表某行 → 聚焦 `#lineText`；或 `#btnApplyText` | **字数相同**时按位替换、**时间全部保留**；字数不同时保留公共前缀的时间，新增字插入原间隙、多余字按相邻间距分配（不再一律均分整行） |
| 插字 | 右栏「插字」按钮；快捷键 `Insert` | 在当前字**之前**插入一个占位字：前字与当前字间隙 **≥50ms** → 新字**填满空隙**（`[前字end, 当前字start]`）；间隙 **<50ms**（含贴合拖拽产生的 `前字end+1` 状态）或行首 → **空隙连同当前字前 40%** 一起给新字（`[前字end, 当前字start + 时长×40%]`），当前字保留后 60%。50ms 以下单独成字无意义，视为紧贴 |
| 删字 | 右栏「删字」按钮；快捷键 `Delete` | 删除当前字；若该行只剩这一个字，整行一起删 |
| 拆分行 | 右栏「从本字拆行」；快捷键 `Ctrl+Enter` | 把当前行从**当前字**起切成两行：原行保留前段，新行从当前字开始；两行 text 各自重拼，行 end = 末字 end |
| 并入下一行 | 右栏「并入下一行」；快捷键 `Ctrl+M` | 当前行 words 与下一行 words 拼接成一行，end 取两者末字的较大者 |
| 并入上一行 | 右栏「并入上一行」；快捷键 `Ctrl+Shift+M` | 同上，方向相反 |

拆/并之后必须重算：`line.text = words.map(char).join('')`，`line.start_ms = words[0].start_ms`，`line.end_ms = 最后一个字的 end_ms`。

### 4.6 缩放

- 滚轮：以光标为锚点缩放（**向上滚放大**），范围 `[适配全曲, 最小 8 汉字/屏]`；Shift+滚轮横向平移。
- 双击波形 = 适配全曲。
- **`Z` 键 / 工具栏「缩放到本行」= 把可见区间设成当前行 ±0.3s**（校对长素材时最常用的跳转+放大二合一）。

### 4.7 播放与倍速

- 音轨 `<audio #player>` 出声，视频小窗 `<video #video>` 静音跟随；两者 `playbackRate` 保持一致。
- 倍速（footer `#speedSel`，1.0/0.7/0.5/0.3/0.2 五档，默认 **0.5**）必须同时写 `defaultPlaybackRate`：切轨/换项目会 `load()`，
  媒体加载算法会把 `playbackRate` 重置回 `defaultPlaybackRate`，只改 `playbackRate` 的话切轨后倍速就丢了。

## 5. 视觉规格

浅色主题（与现有工具一致）：背景 `#f7f8fa`，面板 `#fff`，边框 `#e5e6eb`，主色 `#185fa5`，
强调（当前字）`#e24b4a`，警告 `#d4380d`，成功 `#3b6d11`。
字体 `-apple-system, "Microsoft YaHei", sans-serif`，基准 13px。波形色 `#3d4553`，进度 `#185fa5`。
视频小窗固定宽 360px（16:9），可折叠为 0（按钮 `#btnFold`）。

## 6. 验收（集成时我按这个测）

1. 放入真实 4 音轨片段 + QRC 初稿 → 列表出现、时长正确、4 轨可切、波形与频谱都能画。
2. 拖边界改字时长 → 保存 → 重开页面值一致；导出 txt 与 Lab 的 `lyrics_to_qrc` 字节口径一致。
3. 键盘 12 条全生效；撤销/重做正确。
4. 纯文本初稿 → 自动均分 → 可编辑 → 导出。
