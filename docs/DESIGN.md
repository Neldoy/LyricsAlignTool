# 歌词校对台（LyricsAlignTool）设计契约

> 本文件是当前实现的唯一契约：改字段名、路径、DOM id、交互语义前先改这里。
> 目标：把「片段 mp4（1 视频 + 4 音轨）+ OCR/ASR 对比文件」或「片段 mp4 + 已校对 QRC」变成人工校对后的 QRC。

## 0. 硬约束

- Python 3.10.11（`workenv/` 便携环境，flask + numpy），不新增依赖；后端 Flask，前端原生 ES Module + canvas，不引入前端库/CDN。
- 只服务本机 `127.0.0.1:5002`；不联网、不做多用户/鉴权。
- 不碰 `workenv/` `ffmpeg/` `data/`；运行产物不进 git。

## 1. 数据模型

### 1.1 项目目录

```
data/<项目名>/
  <任意>.mp4               # 1 视频 + N 音轨（固定顺序：原音/伴奏/人声/左伴右唱）
                           # 也支持 .ts/.mkv/.mov/.webm/.m4v；.ts/.mkv 预览另存 .cache/preview.mp4
  lyrics_ocr.txt           # 对比文件原始字节（只读输入；与 lyrics_qrc_in.txt 二选一）
  lyrics_qrc_in.txt        # QRC 原始字节（只读输入；qrc 工程用，与 lyrics_ocr.txt 二选一）
  lyrics.json              # 校对中间态（v2，本工具写）
  <输入名去_ocr>_<首字ms>_qrc.txt   # 交付 QRC
  .cache/                  # 抽轨 m4a、peaks、源指纹 sidecar，可随时删
```

项目 id = 目录名（URL `quote` 编码）。路径必须做 realpath 前缀校验；分量拒绝分隔符/控制字符、以点开头、以空格或点结尾、Windows 保留设备名（`CON`/`NUL`/`CONIN$`…）。只有含 `lyrics_ocr.txt` 或 `lyrics_qrc_in.txt` 的工程会出现在列表并被打开；旧格式工程跳过但保留磁盘数据。不写 `lyrics.txt`、不建 `.backup`。

### 1.2 lyrics.json（v2）

```json
{"version":2,
 "meta":{"title":"","artist":"","album":"未知专辑","offset_ms":0,
          "source":"ocr+asr","ocr_filename":"ep01_ocr.txt","updated_at":"..."},
 "lines":[{"start_ms":12040,"end_ms":15980,"text":"富贵富家住",
           "words":[{"char":"富","start_ms":12040,"end_ms":12400}],
           "ocr_text":"富贵富家住","asr_raw_text":"富贵富家住",
           "ocr_start_ms":12000,"ocr_end_ms":16000,"kind":"ocr",
           "aligned":false,"flags":[],
           "win_start_ms":12000,"win_end_ms":15900}]}
```

- 时间一律毫秒、只存 start/end；`MAX_MS = 2^31-1`（前后端一致，超出导入 400 / 规范化夹住）。
- 行 `start_ms` = 首字 start、`end_ms` = 末字 end、`text` 恒由 `words` 拼接；保存时重算。
- `words[].char` 是 ASR token 文本：通常一个汉字，也允许英文词/多字 token（`Feel`、`你好`）；编辑器格式 `token(start,dur)` 由括号定界。
- `ocr_*`/`asr_raw_text`/`kind`/`aligned`/`flags` 是扩展字段，加载→编辑→保存全程保留；`kind` 取值：`ocr` / `placeholder` / `orphan`（预处理链路）、`qrc`（QRC 导入，`ocr_text` 为空、`aligned=true`）。
- `meta.source`：`ocr+asr`（对比文件）或 `qrc`（QRC 导入）；QRC 工程的 `meta.ocr_filename` 存 QRC 输入文件名，交付名靠它推导。
- `win_start_ms/win_end_ms` 是**派生显示字段**（D14 已废，D19）：恒等于首末字，保存时无条件重算；文本框里的 `[语音]` 括号只是展示，**不参与任何判据、导出不读**。
- 文本框里的 `[语音]` 括号是**只读展示**：`preBlockText` 生成时按首末字算，保存时（`repairLines` ③ 与 `buildDoc`）无条件按首末字重写，用户手改的值会被覆盖且**不产生 chip 明细**（窗口不参与任何判据，所以不算"校正"）。
- 占位符：单个 `？` = 无语音占位行（导出过滤）；`※` = 编辑器插字占位符（导出前必须拦）。

### 1.3 决策索引

| 编号 | 结论 |
|---|---|
| D2 | 文本脏 ⇒ 波形区锁定；所有改模型入口统一查锁 |
| D3 | `[字幕]` 是可选对照，只采信不校验，导出不读 |
| D6 | 文本区 ↔ 波形区双向自动保存；切区失败整次点击作废 |
| D11 | 一条 `[语音]` 行 = 一行歌词；块号 = 第几条 `[语音]` 行 |
| D13 | L1/L2 按文本顺序判，不排序；首尾相接放行 |
| D14 | ~~`[语音]` 括号是权威窗口 `win_*`，行首末字变化才跟随~~ → 被 **D19** 废止：`win_*` 改为首末字的派生显示字段 |
| D16 | 切区闸门通过后才更新 `activeZone`；失败保留原区 |
| D17 | 加载时丢弃「有文本、无字」的行，模型不存在真空行 |
| D18 | 联动拖动「推不拉」：只有把边界推进紧贴邻居的方向才带走邻居（拖 start 向左改前字 end、拖 end 向右改后字 start），反方向＝单侧造缺口；只带紧邻一个、不跨行；可移动范围以邻居缩到 1ms 为界，中间毫秒值原样生效 |
| D19 | 保存前自动校正（`repair.js`）：**start 是准的、dur 是不准的，只改 dur 不动 start**。行内交叉＝缩短前字；行间交叉＝缩短前一末字；0 时长字＝按后字补齐（≤50ms）；**新接缝**（本次提交才变相邻的两字）≤50ms 的缝隙＝拉长前字。既有接缝的缝隙一律不动（真实数据，用户可能有意留），行间缝隙从不吸收。`win_*` 无条件重算成首末字。dur 数学无解的三类（同 start / 倒挂 / 行间压到 ≤0）原样不动，交给 L1/L2 报错并给算好的建议值 |

## 2. HTTP API

所有响应 JSON，错误统一 `{"error":"中文"}` + 4xx/5xx。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/projects` | `{id,name,video,tracks,has_json,line_count,duration_ms}`，按目录 mtime 倒序；只含 `lyrics_ocr.txt` 或 `lyrics_qrc_in.txt` 的工程；探测失败不阻塞 |
| POST | `/api/projects/upload` | multipart `video`/`ocr`/`name`；歌词按内容分流（见下）；解析失败不建目录；返回 `{id,preprocess\|qrc,qrc_name,first_ms}` |
| POST | `/api/projects/import` | JSON `{video,lyric,name}` 按本机路径复制导入；扩展名限 `mp4/mkv/mov/webm/m4v/ts`；复制失败回滚目录 |
| DELETE | `/api/projects/<id>` | 删整个项目目录；只允许 data 直接子目录；文件占用 → 500 |
| GET | `/api/projects/<id>/video` | Range 流式；`.ts/.mkv` 先流复制 `.cache/preview.mp4` |
| GET | `/api/projects/<id>/audio?track=n` | 抽第 n 轨到 `.cache/aN.m4a`；源 size+mtime_ns 变了才重抽（sidecar） |
| GET | `/api/projects/<id>/peaks?track=n` | `{duration_ms,points≤8000}`；按源 size+mtime_ns 缓存 `.cache/*.peaks*.json` |
| GET | `/api/projects/<id>/lyrics` | 返回 lyrics.json；无文件返回空 v2 文档（不落盘） |
| POST | `/api/projects/<id>/lyrics/save` | 唯一保存入口：normalize → 写 json → 重写 QRC；返回 `{doc,qrc_name,first_ms,warnings}`；warnings 只报警（窗口类判据已随 D19 删除） |
| GET | `/api/projects/<id>/lyrics/export` | 返回当前 QRC；缺失或 json 更新时现场重生成；下载名同文件名 |

QRC 口径：`[ti:未知]`、`[ar:]` 空、`[al:未知专辑]`、`[by:]` 空；`SaveTime` 按末行 end 向上取整；无语音占位行过滤；文件由 `lyrics_format.lyrics_to_qrc` 统一序列化。

**歌词输入分流**（`_parse_lyric`，顺序判定）：

1. 含 `[字幕]` → `[字幕]`+`[语音]` 对比文件，走 `lyrics_preprocess.preprocess_text`（原行为，缺 `[语音]` 时全占位 + warning）；
2. 含 `[语音]` 但没有 `[字幕]` → 400（只有 `[语音]` 行的文本不收）；
3. 否则按 QRC 解析：有 `<QrcInfos>` 壳则抽 `LyricContent="…"`；空行、壳标签、壳尾 `"/>`、`[xx:…]` 头行忽略，其余非空行必须是 `^\[开始ms,时长ms\]` 数据行（否则 400 并给文件行号），命中行前置 `[语音] ` 后由 `lyrics_text.parse_voice_text` 出 v2；**不跑预处理**，逐字时间与行窗口原样保留；
4. 都不像 → 400。

QRC 输入的已知口径：交付名回剥到上游原名（尾部 `(_<数字>)?_qrc(_<数字>)?` 全部剥掉再拼 `_<首字ms>_qrc.txt`）；不追求字节幂等——头行固定 `[ti:未知]`、`SaveTime` 重算、行前缀按首末字重拼（上游行窗口更宽时会被收紧，字级时间不变）；单字 `？` 行沿用占位过滤（QRC 无法区分占位与真问号）；空白 token（` (1400,100)`）是合法数据，前后端同口径保留；编码只支持 UTF-8(-BOM)。

**前端取数护栏**：`peaks`/`lyrics` 响应必须同时校验 project id 与 track 未变；默认人声轨失败自动退回第 0 轨。

## 3. 页面与模块

启动页（`#startMask`）：视频路径 + 歌词路径（自动带出同名 `_ocr.txt`）+ 项目名 → 导入；已有项目列表可进入/删除。进入工程写 hash `#/p/<id>`（pushState），刷新/前进后退/粘贴链接可恢复；工程不存在清 hash 回启动页。顶栏只有「返回 / 项目名 / 导出」，返回前自动保存。

```
header 48px  #btnHome | #topTitle | #btnExport
main.stage   视频 #video（16:9，宽上限=舞台宽-280）| 编辑器 #editorPanel
  #editorState | #btnEditorSync | #draftWrap(#draftGrid/#draftHl/#draftGutter/#draftMirror/#draftEditor)
main.wave-row  grid 220px + 1fr
  左 .line-list（行列表） | 右 #waveWrap/#waveCanvas + #waveScroll + #wordCanvas + .player-bar
```

**DOM id**（B 端固定）：`#btnHome #topTitle #btnExport #trackSel #zoomFit #btnZoomLine #video #stage #waveWrap #waveCanvas #waveScroll #waveScrollThumb #waveTools #btnSync #btnAddWordPrev #btnAddWordNext #btnDelWord #wordWrap #wordCanvas #wordEdit #lineList #lineCount #editorPanel #editorState #btnEditorSync #lintSummary #lintPop #lintPopList #draftLint #draftWrap #draftHl #draftMirror #draftCaret #draftEditor #draftGutter #draftGutterInner #draftGrid #draftGridInner #autoFixChip #autoFixPop #autoFixList #ocrCopy #btnPlay #player #timeCur #timeTotal #speedSel #loopChip #btnLoopClear #toast #startMask #startVideo #startLyric #startName #btnStartUpload #startStatus #startList`

入口只有 `index.html → assets/main.js`（`type="module"`）；无普通 script、无全局业务函数。23 个模块：`state/util/status/model/viewport/editor/pre_text/text_sync/checks/repair/draft/lines/editing/playback/project/api/canvas/wave-view/word-bar/hosts/keyboard/debug/main`。允许的函数级循环：`editor↔lines`、`lines↔playback`、`playback→editing→lines`；共享视图只经 `state.js` 的 `rt.view/rt.bar`。

## 4. 交互规格

### 4.1 波形区鼠标

- 字块条点字块 = 选中该字；再点同一字块或 `Esc` = 取消。**点击波形（左右键）永不改字，只移动播放头。**
- 只有当前选中字的边界可拖：±5px 命中，拖动 >3px 才激活；Shift 吸附邻字边界，Alt 整行平移；空白拖动拉选区并循环播放。
- 滚轮以光标为锚点缩放，Shift+滚轮平移；双击 = 适配全曲。
- 时间编辑统一左闭右开 `[start,end)`：start 只能贴前字 end，end 只能贴后字 start；滑过自己的另一端时光标交换身份；邻字放不下时宁可拖不动。
- **联动拖动（D18）**：边界与紧贴邻居严格共线（`prev.end === cur.start`，不含 1~2ms 微缺口）时，「推得动邻居」的方向连带邻居——拖 start 向左同时改 `prev.end`、拖 end 向右同时改 `next.start`，两者同位同值；反方向（造缺口）仍单侧。可移动范围以被推邻居缩到只剩 1ms 为界（`prev.start+1` / `next.end-1`），中间毫秒值原样生效、不吸附，撞界即停且不交换身份（交换只留在造缺口方向）。只带紧邻一个字、不级联，不跨行；重叠/倒挂的坏数据退化为单侧。联动只对鼠标拖动生效（`editing.editWordAt` 的 `opts.link`），键盘 `[ ] ; '` 与 `I/O` 保持单侧；带动期间给被牵动的邻居字块画强调虚线，选中不变。

### 4.2 键盘

空格播放/暂停；`Tab/Shift+Tab` 走字；`←/→` ∓1s（Shift ∓5s）；`[ ]` 字头 ∓10ms；`; '` 字尾 ∓10ms（Shift 50ms）；`I/O` 取播放头；`S` 播当前行，`Q/W/E/D` 试听五连；`Ctrl+S` 保存；`Ctrl+Z/Y` 撤销/重做（文本框内交给原生）；`F` 适配；`Z` 本行波形；`↑↓` 换行；`Enter` 改字；`Insert/Delete` 添/删字；`Esc` 取消选中。焦点在 INPUT/TEXTAREA/SELECT 时除 Ctrl+S 外不拦截。

### 4.3 校验分级

**顺序**：L0 语法 → `mergeLines` 结构合并 → **`repair.js` 自动校正（D19）** → L1/L2 → 全过才改模型。

- **先自动校正，再判**：能修的一律不报、不留痕地修好，只在 `#autoFixChip` 里列明细（`第 7 块 第 5 字 罩(66720,283) → (66720,280) ｜ 吸收 3ms 行内重叠`）。预检与提交共用同一个 `repairLines()`，所以打字时不会因为 3ms 噪声变红。
- **L0 语法**：按 `[语音]` 行配对解析，一次收集（最多显示 5 条 + 还有 N 条）；空文本/无 `[语音]` 行 / `[语音]` 行没有任何字 拒绝提交。
- **L1 行内**（窗口判据已删，D19）：每字正时长；相邻字 `prev.end ≤ cur.start`。交叉会被自动修掉，能走到 L1 的只剩 dur 数学无解的两类：**同 start / 倒挂**。
- **L2 行间**：文本顺序相邻行 `a.end > b.start`；交叉会被自动修掉（缩短前一末字），走不到的只剩压到 ≤0 的一类。
- **文案规格**：统一用 QRC token 语法 `字(开始,持续)`，不再出现 `66720–67003` 这种区间（用户不必自己做减法），并尽量给出**算好的建议值**：`…甲(100,100) 与 乙(150,100) → 建议 甲(100,50)`；无解三类给后字让位的建议 `→ 建议 乙(200,100)`。
- **导出前体检**（`checkModel`）：干净工程里若存在能自动校正的历史脏值，导出会先走一次保存把修正落盘，再体检下载。
- **只警告不阻断**：行时长 <500ms、时间越出 `[0,duration_ms]`（左列表 title）。
- `※` 在文本路径由 L0 拦；纯波形路径保存时后端 warnings 提示，导出前无条件体检拦截。
- 问题展示：`#draftLint` 常驻第一条 + 还有 N 条；`#lintSummary` 显示「第 N 块 · 类型」，点开 `#lintPop` 定位；行号槽红点；已自动校正的在 `#autoFixChip`（绿标签，点开 `#autoFixPop`），下一次编辑即消失。
- **已知盲区**：① 一行 8 个字全挤在行首 100ms 内，只要各自正时长/有序，L1/L2 都会放行（只提示行时长 <500ms）；判据只约束单调性，不约束密度。② `[字幕]` 括号读不出时 `ocr_*` 置空、不猜不报错（D3 装饰行）。③ 不引入“变更集”：**既有接缝**上的缝隙永远不吸收（可能是用户有意留的），只有本次提交才变相邻的两字（搬字/插字/删中间字造出的接缝）≤50ms 的缝隙才会补上。

### 4.4 文本/字编辑

- 跨行搬字（拆行/并行）：**不提供命令**，做法就是在文本框里把 `字(start,dur)` 从一个 `[语音]` 行剪切到相邻行——被搬的字 `start/dur` 原样保留，接缝上的交叉/小缝隙由 `repair.js` 兜住；`[字幕]`/`ocr_*` 原样挂在原行上（D3 装饰行，不影响导出）。
- 改字：双击字块或 `Enter`；1 字替换，N>1 字在 `[start,end)` 内均分拆字；字里禁止英文括号。
- 前/后添字：`※` 占位；空隙 ≥50ms 填满空隙，<50ms 或行首/行末分走当前字 40%；每字至少 1ms，放不下不动。
- 删字：只剩一个字时连行一起删。
- 拆行/并行：暂不支持（会丢 OCR/ASR 对照字段），只提示。
- 增删块：文本框加/删 `[语音]` 行即可；提交时 LCS 锚定合并，保留配对旧行的扩展字段，多出的旧行进本次会话回收站；新增行必须手写完整时间。
- 撤销栈 ≥60 步；文本框提交成功后清空模型撤销/重做栈。

### 4.5 缩放与播放

- 滚轮是唯一缩放入口；范围 `[整曲适配, 可见区间≥200ms]`；`F`/双击/「整曲波形」适配；`Z`/「本行波形」= 当前行 ±0.3s。
- 视口只在当前句变化时自动跟随；同一行内选字/`Tab`/光标移动不重置；显式跳转（左列表/问题/按钮）强制缩放。
- 切轨保留 `pxPerMs/viewStart`、选区、循环、播放头与播放状态；新 peaks 到位前画空态。
- 音轨 `<audio>` 出声，视频小窗静音跟随；`playbackRate` 与 `defaultPlaybackRate` 同时写（切轨 `load()` 会重置）。

## 5. 单文本框编辑器（唯一编辑模型）

内容示例：

```
[字幕] [15100,5500]穆桂英我家住          ← 可选，纯对照
[语音] [15160,3900]富(15160,479)贵(15640,1959)富(17600,39)家(17640,519)住(18160,900)
```

- 块号 = 第几条 `[语音]` 行，与左列表序号一致；`[字幕]` 标在语音行上方；空行只排版。
- 行号槽/分隔线用 `#draftMirror` 逐逻辑行量 `offsetTop`（软折行不能按 `\n` 数）；编辑器 <380px 隐藏号列；`buildPreText` 前置一个空行给块 1 胶囊槽位。
- 保存 = 提交：`commitText()` 依次 L0 → `mergeLines` → **`repairLines` 自动校正（D19）** → L1/L2，全过才改 `S.lines` 并 `saveAll()`；任一步失败模型与文本都不动（自动校正的结果也一并丢弃）。
- 波形路径（文本不脏）候选行 = 当前模型，同样过 `repairLines` + L1/L2；波形编辑在改动当下按行 `syncLineWindow`，保存不整表重算。
- `[语音]` 括号永远由首末字生成（`preBlockText` / `repairLines` / `buildDoc` 三处派生），用户在框里改括号保存后会被重算回真实值——不提示、不进 chip（窗口对导出与判据都无影响）。
- 没有配对旧行的**新块**（粘贴/新增）：行内相邻字一律视为「新接缝」，≤50ms 的缝隙会被补上（它没有"既有接缝"可言）。
- 文本脏 ⇒ 波形区锁定（D2）：拖边界/添删字/改字/改时间快捷键/模型撤销全部无效；播放、切轨、缩放、走字、换行、点列表/波形仍可用。切区先跑提交检测，失败则整次点击作废（D16）；通过后 `flushZones()`，闸门结果复用给 `saveAll`。
- 切行预检：光标跨块时只读跑 L0+L1+L2，更新红点/角标/摘要，不阻断不落盘；只有 `[字幕]`/空行时与提交同口径报 L0。
- 草稿：`localStorage` 按工程 id、输入防抖 1s；进入工程时询问恢复；提交/放弃/删工程清除；`#draftLint` 可「还原到已保存版本」。
- 状态角标 `#editorState`：未载入 / 未提交·波形区已锁定 / N 个问题 / 有修改 / 已保存 / 保存中 / 保存失败；同一行右侧的 `#autoFixChip` 只报「本次保存自动校正了哪几处」。载入失败要解锁编辑器（空模型保存仍会被 L0 拦）。
- 三向联动：唯一 `S.curLine`；光标跨块/点列表/点字块/方向键都选择该行并 seek；播放推进跨行时列表/波形/高亮一起换；编辑即暂停；文本框聚焦时不抢光标。
- 脏期块数 ≠ 模型行数时禁用索引型联动，只滚列表/给波形展开。
- 字幕→语音胶囊 `#ocrCopy`：当前块 OCR 汉字数 = 单字 token 数且内容不同时浮出；只改当前块文本、时间不动、不自动保存；`execCommand('insertText')` 保原生撤销。
- 左列表：序号 + 最终歌词 + 时长；只保留当前行蓝色，不作质量配色。

## 6. 视觉与布局

浅色主题：背景 `#f7f8fa`，面板 `#fff`，边框 `#e5e6eb`，主色 `#185fa5`，当前字 `#e24b4a`，警告 `#d4380d`，成功 `#3b6d11`；字体 `-apple-system, "Microsoft YaHei", sans-serif`，基准 13px；波形 `#3d4553`。

- 舞台行通栏：视频按高度 16:9，宽度上限 = 舞台宽 − 280px（给编辑器保底）；撞上限时补黑边。
- 波形行 `220px + 1fr` 两列；右列四块由 `--wave-scroll-h/--word-h/--player-h` 定高，波形区（`.wave-wrap`）是弹性块（多出的高度全归它，字块条/播放条不跟着变高）；歌词行 stretch 等高，底边与播放条齐平。
- 上下两段高度（12-05 改）：不再写死 px，也不再按 vh 算。两行都是 `flex-basis: 0`，按 `.app-main` 上的 `--stage-flex` / `--wave-flex` 份数分剩余空间（默认 1:1）。
  - 分隔条 `#splitter`（`splitter.js`）：占住原来 8px 段间距，拖动只改这两个变量，所以窗口再缩放比例也保持；双击回 5:5；比例存 `localStorage` 键 `lyricsAlign.splitRatio`（全局，不按工程）。
  - 最小高度：舞台行 180px（`.stage`）、波形行 280px（`.wave-row` min-height + `splitter.js` 的 `MIN_WAVE`，两处必须同步）。
  - 缺点与兜底（12-05 复核）：① 两行最小高相加 460 + 顶栏/内边距/分隔条 72 = 532，视口矮于 532 时内容溢出 —— `@media (max-height: 560px)` 把 `body` 改成 `overflow-y: auto`，否则播放条会被裁在视口外且滚不出来；② 份额与最小高冲突时（如存 0.85 + 矮窗口）min-height 优先，实际比例会被架空，拖动也不再生效（但**不会**把存的比例覆盖）；③ 分隔条上的 ↑↓ 必须 `stopPropagation`，否则会顺带触发 `keyboard.js` 的切行/seek。
  - 两块 canvas 由 `ResizeObserver` + `fitCanvas` 按容器实测尺寸重画，所以拖分隔条/改 CSS 高度后 JS 无需感知。
  - 历史：`--wave-h: 280px` 死值时代，1080p@125%~150% 的笔记本上下半区占到窗口 60%~72%，把舞台行挤到两百来像素；`clamp(...,30vh,...)` 的过渡方案已废。
- 视频 `object-fit: contain`，不再折叠。
- 编辑器等宽 `Consolas` 15px/行高 1.9；字体声明必须在 `.draft-editor, .draft-mirror` 同一条规则；光标行高亮用 `#draftHl` + `translateY(-scrollTop)`。
- 行号槽宽 `--gutter-w: 38px`，同时改 `.draft-editor` 与 `.draft-mirror` 的 padding；宽度 <380px 隐藏号列保留分隔线。
- 未保存时 `#editorState` 显示「有修改」，脏按钮描边橙色。

## 7. 验收

1. 真实 4 音轨片段 + 对比文件：列表出现、时长正确、4 轨可切、波形可画。
2. 拖边界/改字/添删字 → 保存 → 重开一致；导出 QRC 与 `lyrics_to_qrc` 字节口径一致。
3. 键盘、撤销/重做、切区自动保存、只读锁定生效。
4. QRC / 纯文本 / `[语音]`-only 三类输入的拒绝与接受口径见 §2；缺 `lyrics_ocr.txt` 与 `lyrics_qrc_in.txt` 的工程不进列表。
5. `workenv\python.exe scripts\run_tests.py` 全绿（当前 248/14/62/25/166/207）。
