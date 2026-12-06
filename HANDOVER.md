# 交接文档（HANDOVER）

> 最后更新：2026-12-06 · 状态：**性能/边界专项完成（预处理与合并加速、峰值缓存、并发原子写、导出新鲜度）**
> 12-01 三批改版 + 12-02 波形区重构/编辑器可读性/独立审查修复/布局三改/歌词行号槽/底部布局微调，
> 12-02 晚的 OCR/ASR 预处理 + 两行结构化编辑器，12-03 的前端 ES Modules / 后端
> common/storage/lyrics_doc 拆分与统一测试入口，以及 12-03 下午的「编辑区提交与行时间校验」改版
> （见 §0 开头）。
> 读者：接手的自己人（含"新开一个会话"的 AI）。读完这份 + `docs/DESIGN.md` 就能上手改。

---

## 0. 改版速览（新会话必读）

### 2026-12-06：性能与边界专项（“许愿式编程”五问）

**结果一句话**：算法级热路径做到 50–500 倍；边界问题修了 15 类并补测试；
“删一半代码”没有硬凑——产品有效代码约 6.9k 行，另有 5.2k 行测试和 1.1k 行图文说明，
删测试/删功能不算“保留所有功能”，所以按可验证的等价精简处理（详见文末结论）。

| 愿望 | 落地 | 证据 |
|---|---|---|
| 1. 性能 100 倍 | 预处理 `_classify` 从 O(token×字幕窗) 改为二分索引；LCS 先剥公共前缀/唯一后缀；peaks 落盘缓存；`peak_points` 去补零复制；项目列表行数缓存；`renderList` 逐行增量；`parsePreText`/`preBlockMeta` 同帧缓存；切区提交结果复用 | 5000 字幕 / 50000 token：**12.87s → 0.13s（约 99×）**；5000 行文本只改一行：**123.6ms → 2.3ms（约 54×）**；二次打开波形（3.8MB 音轨）：**412ms → ~1ms（约 400×）** |
| 2. 删一半代码 | 删了手工调试钩子、未用主题色、`fmtClock`/`buildDoc` 重复实现、测试专用 `blocksToLines`、`has_ocr` 包装；`canvas.clamp` 收敛到 `util.clamp`；不删测试、不删功能 | 产品有效代码（去注释/空行，不含测试与图文说明）约 **6.7k → 6.9k**：性能/边界新增抵消了删除，未达到 50%；诚实结论见下文 |
| 3. 边界/漏洞 | 并发 `atomic_write` 临时名冲突、`_new_project` 目录竞态、data 目录缺失、Windows 保留名/尾点、`display_name` 非字符串、`as_int` Infinity、`peak_points` max_points≤0、时间 >2^31、负时间、json 比 QRC 新仍导出旧文件、源视频替换后抽轨缓存不失效、预检空文本不报错、载入期编辑器提前解锁 | 每条都有单测/后端断言；全量 **209/14/25/146/177** |
| 4. 重审技术方案 | 结论：Flask + 原生 ES Module + canvas + ffmpeg CLI 对“单机/局域网、零构建、双击即用”仍是最优解；不引入 React/Vite/WebAudio。可演进点：超大文档的增量解析、预处理 worker、peaks 流式写入、QRC 属性 XML 转义（下游口径未确认，暂不改） | 见文末“技术方案复审” |
| 5. 顶级标准 | 原子写唯一临时名、`_new_project` 用 `FileExistsError` 占位、错误统一中文前缀、time cap、缓存失效策略、注释解释“为什么”而非“做什么” | 全量回归 + 独立复核 |

### 2026-12-03：「编辑区提交与行时间校验」改版完成（分支 `wip/commit-lint` → master）

需求：编辑区加一行歌词保存报「块数 N 与模型行数 M 不一致」。方案 =
`docs/改版方案-编辑区提交与行时间校验.md`（已复核成立；实施时另补 4 点：D16 的
`stopPropagation` 拦不住 `#lineList` click / `#waveScroll` 同元素监听 → 加
`stopImmediatePropagation` + click 捕获；`wave-view.js` 边界拖拽也要过锁；波形路径
`win_*` 重算必须放在 L1 **之前**；`※` 占位只在文本路径 L0 拦、波形路径靠导出体检拦）。

| 项 | 结果 |
|---|---|
| P1 解析按 `[语音]` 行配对（D11/D14）+ L0 收集式 + 结构合并 `text_sync.js`（LCS 锚定/配对/回收站） | ✅ |
| P2 L1/L2 `checks.js` + 提交管线 `commitText → saveAll` + 锁定守卫 + 切区失败作废点击 + 脏期联动门 + `#draftLint` + 行号槽红点 + 草稿暂存 `draft.js` + 还原 + 连带修复（最小 1ms、D17 加载丢弃无字行、导入体检） | ✅ 浏览器冒烟通过 |
| 后端 `_line_ext` 加 `win_start_ms/win_end_ms`、`validate_v2_doc`、save 响应 `warnings`（只报警不阻断） | ✅ |
| 单测 `frontend_unit_tests.mjs` | ✅ 129 项（含 text_sync / checks / §8.2 故障注入） |
| 冒烟 `frontend_smoke.mjs` | ✅ 96 项（改 `[语音]` 块数口径 + 复制块→被拦（磁盘未写）→修对→重载场景） |
| 文档 DESIGN §1.2/§3.1/§4.3/§4.5/§4.9、HANDOVER §3/§8.1 | ✅ |
| 全量 `run_tests.py` + 子智能体独立复核 | ✅ 190/11/18/96/129 全绿 |

**使用反馈补充（12-03 傍晚）**：右上角新增 `#lintSummary` / `#lintPop` / `#lintPopList`，
预检和提交被拦都直接写出「第 N 块 · 问题类型」（语法错误 / 字块重叠 / 行时间重叠·倒挂 /
时长为 0 / 占位符），点开列出全部问题并定位；不再只靠行号红点和悬停 title。

**第二轮复核后的补修（12-03 傍晚）**：全局 `S.winDirty` 会在任意波形编辑后重算所有行、
缩窄未编辑行的宽窗口（真实数据 `tsNvFuMa` 第 7 行可触发），且波形改完切文本改字会被自己
生成的旧括号 L1 拦住。已改为**行级立即同步**（`model.syncLineWindow`，只同步行首末字真的
变了的行，1:1 改字/只拖中间字不动窗口），保存不再整表重算；补了“波形改首字 → 切文本改字
→ 保存”的单测与冒烟。另同步 `使用说明.txt` 的测试计数与模块数。

**独立复核后的补修（12-03 下午）**：多字/英文 ASR token 无法往返（文本编辑整体不可用）、
字里可输入 ASCII 括号破坏 QRC、手写 `？` 占位不被导出过滤、连续 `[字幕]` 静默丢文本、
回收站一条被重复恢复、前后端 L2 零窗口口径不一致、保存失败覆盖在途输入/跨工程生效、
干净再保存缩窄 `win_*`、导入体检被清、提交后撤销栈未清、波形工具条被切区闸门误拦、
`S.savingAll` 跨工程泄漏、失败提交污染回收站、草稿/还原光标跳到末块、`#draftLint` 定位
不同步当前行。均已修复并有单测/冒烟覆盖（多字 token、回收站、`win_*` 干净保存、撤销栈）。

**接手的接口变化**：`parsePreText(text)` 不再收 `expectedLines`、返回
`{blocks, errors, errorTotal}`；块 = 一条 `[语音]` 行（`preBlockMeta` 多了 `voiceStart`）；
`applyPreText` 已删（改 `editor.commitText`）；`lineQuality` 只剩警告（0 时长/字交叉升为
L1 阻断）；模型行多了 `win_start_ms/win_end_ms`（D14，导出不读）。

**本轮抓到的加载级 bug（语法检查查不到）**：`status.js` 的 `syncEditorBadge` 与
`editor.js` 的 `commitText/runPrecheck/resetToSaved` 被其他模块 import 但没 `export`，
整页 `type="module"` 直接加载失败。以后改完前端先跑一遍
`for f in app/static/assets/*.js; do node -e "import('./$f')"; done`
（浏览器专用模块 `main.js`/`debug.js` 会报 `window is not defined`，其余必须无错）。

### 2026-12-04：行内「字幕复制到语音」（master `2b04c6f`）

需求：预处理已对「同字数 + 起点差 ≤600ms」的行做自动替换；剩下的行用户会手改到字数相等，
再逐字纠错。新增一个逐行、可人工判断的一键入口，避免批量覆盖 OCR 本身有问题的行。

| 项 | 结果 |
|---|---|
| 胶囊 `#ocrCopy` | ✅ 光标所在块 OCR 汉字数 == 语音单字 token 数且内容未一致时，块上方空行左端浮出「字幕→语音」 |
| 判定/替换纯函数 | ✅ `pre_text.ocrCopyPlan`；不加时间门，起点差只进 tooltip；内容一致/字数不等/多字 token/语法破损/无字幕均不显示 |
| 文本槽位 | ✅ `buildPreText` 非空前置一个空行，块 1 也有统一槽位；空行不进模型 / `lyrics.json` / QRC |
| 写入 | ✅ `execCommand('insertText')` 保 `Ctrl+Z`，失败降级 `setRangeText` + input；恢复光标/`scrollTop`；只改文本、不自动保存 |
| 测试 | ✅ 单测 145、冒烟 122（真实鼠标点击 + 块 1 槽位 + CRLF/尾随空格）；全量 190/11/18/122/145 |
| 文档 | ✅ 方案 `docs/改版方案-字幕复制到语音.md`、DESIGN §3.1/§4.9、预处理 §2.5 |

独立只读复核：无 P0；已修 CRLF 偏移、全角空格前缀、行尾空格、死状态 `gutterCache.tops`、
双失败 toast，并补块 1 与真实 mousedown 用例。

### 2026-12-04：行首/行尾增删字 → 窗口自动跟随（2026-12-04 提交）

需求：文本框在行首补字时新首字早于原 `[语音]` 窗口起点，保存被 L1 拦，用户必须手算括号。
方案 = `docs/改版方案-行首行尾增删字窗口跟随.md`（实施契约）。

| 项 | 结果 |
|---|---|
| 纯函数 `text_sync.boundaryWindow(oldWords, newWords, typedS, typedE)` | ✅ 只比首/末字的「字 + 时间」；越界才扩、回缩收紧；边界字没动时采信文本框括号 |
| `mergeLines` 接入 | ✅ `buildLine` 的 `src` 改为配对旧行本身（新增/回收站恢复仍传扩展字段或 null），窗口由 `boundaryWindow` 计算；`pickExtras` 仅用于回收站 |
| 切行预检同源 | ✅ `editor.runPrecheck` 改为 `mergeLines(S.lines, parsed.blocks, {})` 后用 `checkLines`，不再用 `blocksToLines`（后者保留给既有单测） |
| 测试 | ✅ 单测 164（新增 19 项：方案 §6.1 的 14 条 + 无配对/空旧字/回收站恢复/行尾 max 等边界）、冒烟 131（新增行首添字扩展/重载一致、删行首收紧 9 项断言）；全量 190/11/18/131/164 |
| 文档 | ✅ DESIGN §1.2/§4.5/§4.9、HANDOVER 本轮 |

取舍（方案 §5，实施后确认）：删边界字**会收紧**到新边界，不保留旧窗口余量；首字时间挪早
也会跟窗（越界才扩）；粘贴/新增块（无配对旧行）**仍严格**按文本框括号走 L1，不放宽。
不改 `checks.js` 判据、`model.syncLineWindow`、`editing.js` 与后端。

### 2026-12-04：字区间统一为左闭右开（取消 1ms 贴合间隙）

需求：用户纠正此前误判——`[语音]`/字块存的是 `(start, dur)`，换算成 `[start, end)` 是左闭右开，
相邻字允许 `prev.end == next.start`，不必再按闭区间预留 1ms。

| 项 | 结果 |
|---|---|
| 拖边界 `editing.editWordAt` | ✅ start 最多贴到 `prev.end`、end 最多贴到 `next.start`；交换分支同步 |
| 前/后添字紧贴分支 | ✅ `cur.start = cut` / `cur.end = cut`，不再 ±1；最小正时长 1ms 约束保留 |
| 预处理一键匹配 | ✅ `end = max(start+1, 下一字 start)`，导入后相邻字首尾相接 |
| 播放头当前行 `model.findPlayingLine` | ✅ 上界改 `ms < e`，边界归后一行；零时长行走“最近行”兜底 |
| 不改 | ✅ L1/L2 校验（`prev.end > cur.start`）与 QRC 序列化（`dur = end - start`）本来就是半开区间；均分/拆字的 `+1` 是最小正时长，保留 |
| 测试 | ✅ 单测 171（新增 7 项：findPlayingLine 相邻边界 1 + editWordAt 贴合/交换 4 + 插字 1ms/2ms 2）、冒烟 131；当时全量 190/11/18/131/171 |
| 文档 | ✅ DESIGN §4.1/§4.5、预处理 §3、使用说明图文版图 5、历史方案注记 |

下游：现有交付 QRC（豆包链路）本来就有大量相邻字（141 份样本 2709 对相邻 / 0 重叠），
预览播放器按 `start+dur` 读，不要求间隙；机顶盒端已由用户确认接受相接。

### 2026-12-03：重构完成（10 个提交，含前置 8c3ea1b）

| Commit | 内容 |
|---|---|
| `2249662` | 前端转 ES Modules，收拢共享视图引用（`main.js` 不再依赖全局函数） |
| `43a081b` | 拆分 `wave.js`：`wave-view.js` + `word-bar.js`，公共层收敛到 `canvas.js` |
| `02cbbd0` | 收敛上传/路径导入的重复尾段（`server._import_project` / `_finish_import`） |
| `dc55526` | 后端按职责拆分 `lyrics_store.py` 为 `common.py` / `storage.py` / `lyrics_doc.py` |
| `50b4c34` | 清理重复逻辑与死参数 |
| `28eae70` | 固化前端冒烟（43 项）与统一测试入口 `scripts/run_tests.py` |
| `9922245` | 提取预处理文本 codec（`pre_text.js`）并补 Node 单测 |
| `cf88e61` | 补强前端单测覆盖（49 项） |
| `fb0a1d0` | 收敛抽轨/预览临时文件逻辑并补音频单测（18 项） |

结果：前端 **19 个 ES 模块**（入口 `main.js`，模块地图见 §3；这是**当时的快照**，当前为 22 个）；
后端收敛为 `common` / `storage` / `lyrics_doc`（`server.py` 只留路由与导入编排）；测试统一入口
`workenv\python.exe scripts\run_tests.py`（当时 5 步 162/11/18/54/49，当前 209/14/25/146/177）。
更早的 `8c3ea1b` 已先把 `main.js` 拆成 14 个职责单一脚本，本节 9 个提交从 ESM 化起算。

### 2026-12-02 晚：OCR/ASR 预处理 + 单文本框编辑器（历史）

- **新导入链路**：启动页 = 视频 + `*_ocr.txt`（`[字幕]` + `[语音]` 对比文件）。上传后后端
  `app/lyrics_preprocess.py` 做 OCR 分句锚点 + ASR token 落位 + `？` 占位/孤儿 + aligned 同字数替换 +
  **行内一键匹配**，落 `lyrics.json` v2 与 `<输入名去_ocr>_<首字ms>_qrc.txt`（头 `[ti:未知]`）。
- **右侧单文本框**：复用 `#draftWrap`/`#draftEditor`，内容就是预处理后的文档原文：
  `[字幕] [ocr_start,dur]OCR` + `[语音] [start,dur]字(start,dur)…`，块间空行；行号槽每块 1..N，
  块间分隔线；没有逐行块/角标/复制/原文/用 OCR 控件。
- **三向联动**：文本框光标跨块 ↔ 左列表 active ↔ 波形自动展开当前句；点列表/点字块/点波形
  都会同步三处。`#btnZoomLine` 在 preprocessed 按当前句工作（不要求选中字）。
- **左列表**：序号 + 歌词 + 时长；无角标、无质量色，只保留 active 蓝 / playing 红。
- **保存**：`#btnSync` / `#btnEditorSync` / `Ctrl+S` 统一 `saveAll()` → `POST /lyrics/save`；
  保存时按文本框解析回模型（坏格式拒存）；导出前若脏先保存。
- **一键匹配按钮删除**：预处理已内置，顶栏「一键匹配时间」按钮与 `fillGaps()` 移除（方案 P11）。
- **legacy 已整体删除（2026-12-02 晚清理）**：初稿 txt 编辑器、文本合并引擎、双区同步、
  2s 外部轮询、`GET /lyrics/draft` / `POST /lyrics/sync` / `PUT /lyrics` / `POST /lyrics/import`
  全部移除；导入非 `[字幕]/[语音]` 文件 400 拒绝；缺少 `lyrics_ocr.txt` 的旧工程不再出现在项目列表
  （数据仍在磁盘上）。当前唯一架构是 v2 单文本框 + `POST /lyrics/save`；旧实现见 git 历史与本文历史章节。
- **新增文件**：`app/lyrics_preprocess.py`、`app/tests_preprocess.py`、`app/tests/fixtures/ocr/*`。
- **测试**：预处理 11 项、后端 162 项；旧版 196 项中含已删除的 legacy 用例。
- **契约文档**：`docs/预处理流程与前端展示方案.md`（P11、`meta.ocr_filename`、§5.2–5.4 修订）、
  `docs/预处理-OCR分句与ASR落位.md`（§7 已落地）、`docs/DESIGN.md`（§2 接口 / §3.1 id / §4.9）。

### 2026-12-01 改版速览（历史，新会话仍建议读）

与需求方三轮设计拷问定稿，三批实施、每批独立子智能体验收通过后各自提交。
**完整决策记录（D1–D17 共识）、规则、合并引擎、批次验收见 `docs/改版方案-布局与文本同步.md`**；接口/交互契约以 `docs/DESIGN.md` 为准（§4.8 双区同步 / §4.8.1 合并引擎 / §4.8.2 外部监听）。

| Commit | 内容 |
|---|---|
| `c9d46ec` | 批1 布局：波形定高 340px（原约 60%）、删除"当前字/当前行"面板（数字输入/±/I·O/插删拆并按钮/整行偏移全移除）、右侧改为初稿编辑器占位、工具栏新增「一键匹配时间」（句内真空隙 end=后字start−1ms，重叠/末字/句间不动，单步撤销）、波形右端竖条 保存/添字/删字 |
| `2fbc952` | 批2 编辑器：后端 `GET /lyrics/draft` + `POST /lyrics/sync`（整模型重序列化写回初稿 txt，首次写前建 `<源文件名>.backup` 永不覆盖，BOM/CRLF 跟随源，同步写 lyrics.json）；前端可编辑初稿编辑器、文本合并引擎（LCS 锚定+前后缀保留）、双区激活/冻结与双同步按钮、无初稿工程回退 PUT /lyrics（仅 json） |
| `4123f86` | 批3 监听：2s 轮询初稿 txt（hash 自写抑制、代际+基线双重竞态防护）、外部修改自动合并（只改文本→保内存时间；改时间标注→该行以文件为准；行增删按锚定）、"外部已修改"红角标、保存前确认弹窗、监听中断/恢复提示 |

### 12-02 第二轮使用反馈（D13–D17）+ 独立审查修复（共 12 个提交）

| 批次 | 内容 |
|---|---|
| 批 4a | 波形区重构：定高 340→**280px**；音轨/整曲波形/本行波形/添字/删字 + 右端保存，改成**波形区顶部悬浮工具条**（贴标尺下方，空白处点击穿透）；顶部 −/适配/+ 三按钮删除（滚轮是唯一缩放入口，"适配"改名"整曲波形"）；**频谱整体下线**（前端渲染/按钮 + `GET /spectrum` + `audio.spectrum` + 断言 + 文档）；**默认音轨改人声**；切轨保留缩放/选区/循环/播放头与播放状态；"本行波形"必须先选中字（否则置灰，`Z` 无效） |
| 批 4b | 编辑器可读性：字号 12→13.5→**15px**、行高 1.9（28.5px）、文字近黑 `#1d2129`；字体仍用等宽 `Consolas`（12-02 试过系统黑体，实际观感更差已还原——别再来回改）；**光标行淡蓝高亮**（`#draftWrap > #draftHl` 镜像层，随 textarea 滚动同步） |
| 批 5 | 布局三改（12-02 晚）：① 左歌词行从"整列"收进**波形行**，高度 = 波形 + 滚动条 + 字块条三块之和（394px），行多时 `.line-list` 自身滚动；② 播放条收窄成与波形区**同宽、左右边界对齐**的卡片（`.player-bar` 与 `.wave-row` 共用 220px+1fr 栅格）；③ 视频小窗改撑满舞台高度按 16:9 定宽（原固定 360×203；宽度上限 = 舞台宽 − 280px，别用百分比、也别把预留放大），**删除折叠按钮 `#btnFold`**；腾出的横向空间全给视频与编辑器。视频实测 1600×900→672×378、1920×1080→992×558、2560×1440→1632×918、4K→2912×1638（均精确 16:9）。上限的两条历史：52% 在 2K/4K 触发（黑边 87/260px）、560px 预留让 4:3/5:4 窗口触发，都是 12-02 复核查出后改掉的（本条 ①② 的"歌词行收进波形行/播放条栅格"结构已被**批 7** 覆盖，见下） |
| 批 6 | 初稿编辑器**歌词行号槽 + 逻辑行分隔线**：编辑器左侧一列行号（`#draftGutter`），**只给歌词行编 1..N**，口径与左列表 / 字块条"第 N/19 行"一致；QRC 壳行与 `[ti:]/[ar:]/[al:]/[offset:]/[by:]` 留空；行与行之间画 1px 浅色横线（`#draftGrid`，软折行的行中间不断线）。位置由 `#draftMirror` 逐行插零尺寸标记读 `offsetTop`（按视觉行，软折行不错位），滚动只 `translateY(-scrollTop)`；光标所在行的号变主色加粗；编辑框脏时号淡化（号是从编辑框文本算的）；编辑器 <380px 宽时藏号列（分隔线保留）并还原左内边距 |
| 批 7 | 底部布局微调（12-02 第四轮反馈，按需求方参考图定稿）：**上段**舞台行通栏（视频 左 + 编辑器 右，等高）；
**下段** `.wave-row` 两列栅格（左 歌词行 + 右 波形块），播放条 `#player-bar` 挪进波形列当第四块
（波形/滚动条/字块条/播放条竖排），歌词行 stretch 到与四块之和等高（450px，calc 写死）——
**左下角空白被歌词行铺满，列表底边与播放条底边齐平**；播放条控件 `justify-content: center` 居中。
实测（独立复核 v6）：1600×900 side [8,442,220,450] 底 892 = 播放条底 892 = 窗口底 − 8、视频 672×378 精确 16:9；
1920×1080 视频 992×558；1366×768 / 1280×640 底边齐平/边界对齐/控件居中同样全 true，四档无溢出 |

> 决策见 `docs/改版方案-布局与文本同步.md` D13–D17 与「批 4」、布局三改见「批 5」、行号槽见「批 6」、底部布局微调见「批 7」；契约见 `DESIGN.md §3 / §4.6 / §5`。
> 批次号已与改版方案对齐：上面表里的「批 4a / 4b」= 改版方案「批 4」的两个子批（原本文里叫批 1 / 批 2）。
> 上面那张 12-01 表格的 340px / 频谱 / 顶部音轨等描述**已被本节覆盖**，按本节理解现状。

| Commit | 内容 |
|---|---|
| `6797e05` | 批 4a 波形区重构（280px / 顶部悬浮工具条 / 频谱下线 / 默认人声 / 切轨保视图 / 本行波形需选中字） |
| `28afa29` | 批 4b 编辑器可读性（13.5px 近黑 + 光标行淡蓝高亮，镜像层） |
| `1ee73b5` | 修高亮软折行错位：改 `#draftMirror` 度量层按**视觉行**定位（该稿 34 逻辑行 = 39.01 视觉行） |
| `7dc671c` | 按独立审查修：`loadPeaks`/`lyrics` 加工程护栏、默认轨失败回退原音、`switchTrack` 清理旧监听、高亮缓存键改整串文本、rAF 节流 + ResizeObserver；清死代码与过期文档 |
| `592839f` | 收口残留：切工程作废遗留 seek、回退不再误报红、`importRawText` 补工程护栏 |
| `19285d7` | 回退提示等成功再报、`#trackSel.title` 复位、补音频加载失败监听 |
| `18f6c64` | 回退不吞错误、音频 error 只认当前音轨、手切轨复位 title |
| `dba70e2` | 文档：默认轨回退与音频失败监听说明 |
| `df82bc2` | 音频 error 加双重判据（`player.error` 非空 + src 匹配） |
| `311c5b4` | 字体试改系统黑体 + 15px + 高亮底色加深（字体后被撤回） |
| `59c0910` | 行距 1.75→1.9（28.5px） |
| `917ce1f` | 字体还原等宽 `Consolas`（保留 15px / 1.9） |

**独立审查怎么做的（值得复用）**：三个只读子智能体并行——① 代码逻辑审查（逐条风险点给结论）② 行为复现（自起服务 + 自写 CDP 驱动真实鼠标/键盘，并用 `git archive` 导出"修复前/后"两份源码做 A/B：同一断言旧版必须 FAIL、新版必须 PASS）③ 契约文档审计（三方 id 对照 + 全仓残留 grep）。
**查出的真问题**：切工程后 A 的波形/播放头/歌词会串到 B（三个独立缺陷，其中最狠的一条能把 A 的初稿均分导入 B 并覆盖界面）；默认"人声"轨抽不出来时开工程空波形且无补救；音频加载失败完全静默；高亮缓存对"等长替换"失效。
**教训**：修完必须让审查方只审**这一版 diff**——`7dc671c` 的修复自身又带出 3 条残留（切工程遗留 seek / 回退误报红 / 初稿导入没护栏），是第二轮复评才发现的。

- **保存链路（与 11-30 版完全不同，务必按新链路理解）**：
  `Ctrl+S / #btnSync / #btnEditorSync / 切区与切工程自动同步 → POST /api/projects/<id>/lyrics/sync`（初稿 txt + lyrics.json 双写）→ 响应回灌基线；导出仍走 `GET /lyrics/export`（读磁盘 json）。
- **运维提醒：升级到本版必须重启后端**——旧进程没有新端点，前端保存会 404。
- **数据事件**：`data/ep01_NvFuMa_seg01_cfsndxy/` 的 `lyrics.json` 曾被一个未重启的旧实例误覆盖（整份 QRC 文本被当纯文本导入，15KB→211KB）。恢复方式：删除该 `lyrics.json` 让工具从初稿重解析，或参考同目录 `lyrics.txt(.bak)`（12-01 14:22 版）。
**12-02 验收时确认该 json 仍未修复**（第一行是 `<QrcInfos>` 壳文本被均分成 10 个"字"），
用它做验收会看到字块条上是 `[ar:]`/`[by:]` 这类块——换个工程测，或先删它让工具重解析。
- **遗留非阻塞项**见 §8.1。

## 1. 这个工具是什么

把流水线产出的**片段 mp4（1 视频 + 4 条音轨：原音/伴奏/人声/左伴右唱）**和**初稿 QRC 歌词 txt**
（语音识别产物，有错字、也会把"一句"切错行），变成**校对后的 QRC txt**。

- 独立工具，**不回流** OperaTool-Lab（用户拍板），只在 `OperaTool\LyricsAlignTool\` 里演进。
- 本地服务，`127.0.0.1:5002`，浏览器操作；不联网、不调外部 API。
- 交互范式照 **Aegisub**（左键设 start / 右键设 end / 拖边界 / 逐字导航 / 试听五连）。
- 12-01 起，工程内的**初稿 txt 本身**也是编辑对象（右侧编辑器），同事（程序员）可直接改文本文件。

## 2. 30 秒跑起来

```powershell
git clone <仓库> && cd LyricsAlignTool
powershell -ExecutionPolicy Bypass -File scripts\setup_env.ps1   # 只需一次
run.bat                                                          # 浏览器自动开 5002
```

素材在启动页直接导入：粘贴视频路径 + 歌词路径（自动带出同名 `*_ocr.txt`，`[字幕]`+`[语音]`）→「导入」，
后端按路径读源文件复制进项目目录并自动预处理（`POST /api/projects/import`）；旧 QRC 初稿/纯文本会被 400 拒绝。
也仍可手动放 `data\<任意名>\`：一个 `.mp4` + 一个 `lyrics_ocr.txt`；仓库不带 `data/`。

> **内网注意**：`setup_env.ps1` 能自动装好 Python + 依赖，但 **ffmpeg 自动下载在内网基本不通**
> （gyan.dev 实测 ~10KB/s）。装不出来时，从已装好的机器拷一个 `ffmpeg.exe` 放到 `ffmpeg\` 即可，
> 这是最快的主路径；Python 环境也可以整目录拷 `workenv\`（embeddable 结构，路径全相对，搬过去就能跑）。

## 3. 代码地图

行数均为 `wc -l` 实测（2026-12-03）。

**后端**

| 文件 | 职责 | 规模 |
|---|---|---|
| `app/server.py` | Flask 应用与路由：项目列表/删除、上传/路径导入编排（`_import_project` / `_finish_import`）、音轨流、peaks、歌词读/save/export | 382 行 |
| `app/audio.py` | ffmpeg 抽轨（`.cache/aN.m4a`，源视频更新会失效重抽）、容器探测（解析 `ffmpeg -i` 日志，**不用 ffprobe**）、PCM→peaks（`np.maximum.reduceat`，无补零复制）、peaks JSON 缓存（源 size+mtime_ns） | 390 行 |
| `app/common.py` | 通用 I/O：整数规整、ISO 时间戳、JSON 原子读写（`atomic_write` / `read_json_doc`）、`MAX_MS` | 64 行 |
| `app/storage.py` | 项目与路径：目录约定、路径穿越校验（realpath 前缀）、文件查找、项目扫描与删除 | 240 行 |
| `app/lyrics_doc.py` | lyrics.json v2 文档：normalize（含 `win_*` 保留）、原子写、交付 QRC 生成/命名、`save_preprocessed`、`validate_v2_doc`（只报警）、导出 | 368 行 |
| `app/lyrics_preprocess.py` | OCR 分句 + ASR token 落位 + `？` 占位/孤儿 + aligned 替换 + 行内一键匹配（纯函数、无 I/O） | 428 行 |
| `app/lyrics_format.py` | QRC 壳与序列化，导出字节口径唯一来源（已清掉豆包链路残留） | 77 行 |
| `app/tests_backend.py` | 后端自测 209 项断言 | 871 行 |
| `app/tests_preprocess.py` | 预处理单测 14 项（3 个真实夹具 + 合成边界） | 438 行 |
| `app/tests_audio.py` | 音频纯函数单测 25 项（不调 ffmpeg） | 244 行 |

**前端（22 个 ES 模块，入口 `main.js`）**

| 文件 | 职责 | 规模 |
|---|---|---|
| `app/static/assets/main.js` | 薄入口：缓存 DOM、构造 `WaveView`/`WordBar`、绑定工具栏/滚动条/编辑器/区切换、启动与路由 | 198 行 |
| `app/static/assets/state.js` | 全局应用状态 `S`（含 `precheck/commitIssues/lineBin`）、DOM 引用 `el`、共享视图 `rt.view` / `rt.bar` | 40 行 |
| `app/static/assets/util.js` | `$` / `clamp` / `two` / 时间格式化；`pausePlayback`（编辑即暂停） | 42 行 |
| `app/static/assets/status.js` | toast、状态角标、脏位 UI、波形区锁定（`waveLocked`）、`#draftLint` 文案、右上角问题摘要/浮层 | 186 行 |
| `app/static/assets/model.js` | 歌词模型工具：行规范化/重拼、质量检查、快照、文档构造 | 199 行 |
| `app/static/assets/viewport.js` | 横向滚动条：滑块几何、拖动与滚轮交互 | 80 行 |
| `app/static/assets/editor.js` | 单文本框编辑器：raw 文本生成、`commitText`（L0→合并→L1/L2）、切行预检、行号槽、草稿暂存、问题浮层交互、绑定 | 638 行 |
| `app/static/assets/pre_text.js` | 预处理文本纯 codec：`buildPreText` / `parsePreText`（按 `[语音]` 行配对、L0 收集式、多字 token）/ `preBlockMeta`（无 DOM） | 229 行 |
| `app/static/assets/text_sync.js` | 结构合并：逐字签名 LCS 锚定 + 段内配对 + 回收站 + `boundaryWindow` 窗口跟随（无 DOM） | 179 行 |
| `app/static/assets/checks.js` | L1 行内 / L2 行间校验、导出体检（`※` 占位）、问题分类/位置文案（无 DOM） | 146 行 |
| `app/static/assets/draft.js` | 编辑器草稿暂存（localStorage，按工程 id） | 29 行 |
| `app/static/assets/lines.js` | 行列表渲染、当前行/选字状态、三向联动、脏期联动门 | 289 行 |
| `app/static/assets/editing.js` | 撤销栈 + 时间/文本编辑 + 字块条就地改字（`commitEdit`，锁定期全拦；行区间变了就 `syncLineWindow` 立即同步 D14 窗口） | 407 行 |
| `app/static/assets/playback.js` | 播放控制、切轨、波形数据加载、歌词加载与 `saveAll`（唯一提交入口，按工程去重） | 558 行 |
| `app/static/assets/project.js` | 工程切换、启动页列表、`#/p/` 路由、导入与导出（导出前体检） | 345 行 |
| `app/static/assets/api.js` | 后端 HTTP 接口封装（`Api`，原生 fetch） | 80 行 |
| `app/static/assets/canvas.js` | WaveView / WordBar 共用的 canvas 工具与主题色 `C` | 87 行 |
| `app/static/assets/wave-view.js` | `WaveView`：波形/行区间/选区/播放头渲染与鼠标交互（锁定期不拖边界） | 567 行 |
| `app/static/assets/word-bar.js` | `WordBar`：字块条渲染与鼠标交互（共用波形时间轴，锁定期不拖边界） | 305 行 |
| `app/static/assets/hosts.js` | `WaveView` / `WordBar` 的 host 适配器（视图 ↔ 模型桥接，含 `isLocked`） | 58 行 |
| `app/static/assets/keyboard.js` | 全局键盘快捷键（`onKeyDown`；锁定期拦改模型键） | 73 行 |
| `app/static/assets/debug.js` | 调试钩子 `window.__*`（`__saveAll` 会触发保存；`__commitText/__draftLint/__precheck/__lintSummary` 只读） | 165 行 |

**静态页与脚本**

| 文件 | 职责 | 规模 |
|---|---|---|
| `app/static/index.html` | 单页结构，只加载一个模块入口 | 136 行 |
| `app/static/assets/app.css` | 浅色主题与布局（含 `#draftLint`、行号槽红点、右上角问题摘要/浮层、字幕→语音胶囊） | 902 行 |
| `scripts/frontend_smoke.mjs` | 前端无头冒烟（CDP，146 项；需要 Node 22+/Chrome/ffmpeg） | 1588 行 |
| `scripts/frontend_unit_tests.mjs` | 前端纯函数单测（177 项，无需浏览器） | 2188 行 |
| `scripts/run_tests.py` | 统一测试入口（5 步：209/14/25/146/177；`--backend-only` 只跑 Python） | 158 行 |
| `scripts/setup_env.ps1` | 一条命令还原运行时 | 98 行 |
| `package.json` | `{"private":true,"type":"module"}`，让 `.js` 按 ESM 解析 | — |
| `docs/DESIGN.md` | **接口契约 + 交互规格**。改功能前先读，改完同步更新 | — |
| `docs/改版方案-布局与文本同步.md` | **12-01 改版决策全记录**（历史；文件已拆分，见本节） | — |
| `docs/环境还原.md` | workenv / ffmpeg 的来源与重建 | — |

### 前端模块与加载

`app/static/index.html` 只有一行模块入口：

```html
<script type="module" src="/static/assets/main.js"></script>
```

没有其他 `<script>`、没有全局函数暴露（调试钩子由 `debug.js` 显式挂到 `window.__*`）。
依赖方向（箭头 = import）：

```
index.html → main.js
main.js → state / util / status / lines / editing / editor / playback / project /
          viewport / hosts / keyboard / debug / api / wave-view / word-bar
state.js、pre_text.js、draft.js、canvas.js、api.js：叶子（无 import）
wave-view.js / word-bar.js → canvas.js
checks.js → pre_text.js
text_sync.js → model.js
hosts.js → state / status / editing / lines / playback
project.js → state / api / util / status / playback / editor / lines / editing / viewport / checks / draft
playback.js → state / api / util / model / status / editor / lines / editing / checks / text_sync / draft
editor.js → state / util / status / lines / pre_text / text_sync / checks / draft
lines.js → state / util / model / status / editor / pre_text / playback
editing.js → state / util / model / status / lines
```

允许存在的模块级循环（全部是**函数级**引用，模块顶层不调用对方、不做初始化）：

- `editor.js ↔ lines.js`：编辑器高亮/行号槽需要行列表的 `refresh/selectLine`，行列表渲染需要编辑器的 `renderPreText/editorValue`；
- `lines.js ↔ playback.js`：联动要 `seekTo`，播放推进要 `followPlayhead/refresh`；
- `playback.js → editing.js → lines.js`：保存/切工程要 `pushUndo/markDirty`，编辑提交后要刷新行列表。

共享可变视图只有 `state.js` 的 `rt.view` / `rt.bar`：`main.js` 在 `init()` 里构造 `WaveView`/`WordBar`
后写入，其他模块只读这两个引用，不得各自缓存视图对象或另算缩放。

## 4. 一次改动的完整链路

**导入（启动页路径）**：

```
POST /api/projects/import
  → server._import_project
      → server._parse_lyric（lyrics_preprocess.preprocess_text：片头切线 / 落位 / ？占位 / aligned 替换 / 行内一键匹配）
      → server._new_project / save_video
      → server._finish_import
            → common.atomic_write 落 lyrics_ocr.txt（原始字节）
            → lyrics_doc.save_preprocessed（normalize → lyrics.json + <输入名去_ocr>_<首字ms>_qrc.txt）
```

**编辑（右侧单文本框，保存 = 提交，2026-12-03）**：

```
改 [字幕]/[语音] 行
  → editor.commitText()
      → pre_text.parsePreText(text)            L0：按 [语音] 行配对，收集式语法错误
      → text_sync.mergeLines(S.lines, blocks, S.lineBin)
                                               结构合并（LCS 锚定 / 段内配对 / 回收站）
      → checks.checkLines(候选行)              L1 行内 + L2 行间（不排序）
  → 任一不过：reportCommitFailure（#draftLint + 定位；内存模型与文本都不动）
  → 全过：S.lines = 候选行，playback.saveAll()
  → POST /api/projects/<id>/lyrics/save
  → lyrics_doc.save_preprocessed（normalize + validate_v2_doc warnings；
     首字 ms 变化则换名删旧文件；warnings 只显示不阻断）
```

纯波形编辑（文本框不脏）走同一条 `saveAll()`：候选行 = 当前模型，`win_*` 按首末字重算后
再跑 L1/L2（复核 B1/B2），并重生成文本让 `[语音]` 括号跟上。`Ctrl+S` 不跳下一行。

**导出**：`GET /api/projects/<id>/lyrics/export` → `lyrics_doc.read_or_write_qrc`
（直接返回当前 `_qrc.txt`，缺失时由 json 现场生成，不写 `lyrics.txt`）。

**波形区编辑**：改字/拖边界/添删字走 `editing.commitEdit()`（pushUndo → 重拼 line.text →
重算 start/end → 刷新/置脏），再与文本框共用 `playback.saveAll()` 落盘。

## 5. 已完成功能

**视图**：只有波形（频谱 12-02 下线）；滚轮锚点缩放（唯一缩放入口）；「整曲波形」按钮 / 双击 / `F` = 适配全曲；「本行波形」/`Z` = 缩放到当前句（按当前句工作，不要求选中字；当前句变化时才自动展开，同一句内选字不重置视口，显式定位/按钮/Z 仍强制缩放）；底部横向滚动条（拖/点/滚轮）；视频小窗按舞台高度撑满、宽 16:9（12-02 三改，不再折叠；撞宽度上限的窗口会补黑边，实测口径见 DESIGN §5）；左歌词行收在波形行里、与波形区等高（超出自身滚动）；底部播放条与波形区同宽同边界；音轨下拉已移到**波形工具条**，默认人声（人声轨 peaks 拉不出来会自动退回原音，原因写在 `#trackSel.title` 上），
切轨不重置视图/选区/播放头；音频加载失败会在状态条报"音频加载失败（音轨 N）"，不再静默。波形区定高 280px（12-01 曾是 340），右侧整列为字幕/语音文本框（15px 等宽 Consolas / 行距 1.9 + 光标行高亮；字体在 `.draft-editor, .draft-mirror` 同一条规则里声明，改字号别只改一处）。

**启动导入**：启动页粘贴视频路径 + 歌词路径（自动带出，可命名项目）→ 本地复制 → 进入校对；已有项目在启动页列表直接进入，每行右侧「删除」弹窗确认后删掉整个项目目录（`DELETE /api/projects/<id>`）。进入工程后地址栏为 `#/p/<id>`，刷新 / 前进后退 / 粘贴链接都能回到同一工程；工程不存在时清 hash 回启动页并提示。

**打轴**：开关式选中——字块条点字块选中（再点/`Esc` 取消）；波形点击（左右键）只移播放头、**永不改字**；**只有选中字的边界可拖**；起止用拖动/键盘（数字输入面板已随"当前字"面板删除）。

**编辑**：改字（字块双击/`Enter`）、前添字/后添字/删字（竖条按钮 + `Insert`（前添字）/`Delete`；新插入的占位字默认 `※`）、**`[字幕]/[语音]` 单文本框编辑**（含增删行、三向联动、切行预检、草稿暂存）、撤销/重做（≥60 步，仅波形区）。拆行/并行已不支持（只提示），一键匹配并入预处理。

**持久化**：`lyrics.json` + 交付 QRC 双写。保存 = 提交：L0 语法 → 结构合并 → L1 行内 →
L2 行间全过才落盘；文本语音行数**可与模型行数不等**（一条 `[语音]` 行 = 一行歌词）。空模型
拒绝提交。提交前波形区锁定；失败时 `#draftLint` 常驻第一条问题并可定位。不再有初稿 txt 绑定、
`.backup` 或外部文件轮询。

**质量检查**：**阻断保存**的是 L0（语法/`※` 占位）、L1（行窗口正时长、首末字在窗口内、
每字正时长、相邻字不交叉）、L2（相邻行 `a.end > b.start`，文本顺序不排序）；只提示不阻断的
是行时长 <500ms 与时间越出整片 `[0, duration_ms]`（左列表 `title`）。纯波形路径的 `※` 占位
保存时会成功、由后端 warnings 与导出前体检兜住（文本路径由 L0 直接拦）。

**导出**：无语音占位行（`？`）在生成 QRC 时由后端过滤；有未保存修改先 `saveAll()`，然后
**无条件**跑一次只读体检（含干净工程，拦 `※` 插字占位符/L1/L2），有问题阻止下载。

**快捷键**：空格播放、`Tab`/`Shift+Tab` 走字、`←→`（Shift ×5）、`[ ]` 字头 ±10、`; '` 字尾 ±10、`I`/`O` 取播放头、`S` 播行、`Q/W/E/D` 试听五连、`Ctrl+S` 提交保存（不跳行）、`Ctrl+Z/Y`（文本框内为原生撤销）、`F` 适配、`↑↓` 换行、`Z` 缩放到当前行（不要求选中字）、`Enter` 改字、`Insert`/`Delete`、`Ctrl+Enter` 拆行、`Ctrl+M` / `Ctrl+Shift+M` 并行。文本未提交时改模型的键全部失效（波形区锁定）。

## 6. 改代码必须遵守的约定

1. **时间一律毫秒，一律 start/end**（不存 duration）；行 `end_ms` = 末字 `end_ms`，保存时重算。
2. **空字符串字会被后端 `normalize()` 丢掉**，所以插字用占位符 `※`，导出前必须拦截。
3. **导出与写回都只能走 `lyrics_format.lyrics_to_qrc`**，别就地拼字符串——字节口径要和流水线一致（有测试断言）。
4. **视图映射只有一份**：`wave-view.js` 的 `WaveView.viewStartMs / pxPerMs`。字块条、滚动条、命中测试都必须向它取值，**任何地方不得自己再算一遍 scale**。
5. **所有波形区文本/时间编辑走 `editing.js` 的 `commitEdit()`**，否则撤销栈会漏。D17 后模型里不存在"有文本、无字"的行，`commitEdit` 清理所有 `words` 为空的残留行。
6. **文本框保存 = 提交**：`editor.commitText()` 做 L0 → `text_sync.mergeLines` → `checks.checkLines`，全过才 `S.lines = 候选行`；语音行数可以不等，**禁止**恢复"块数必须等于模型行数"的硬校验。`applyPreText` 已删除；唯一落盘入口仍是 `saveAll()` → `POST /lyrics/save`。
7. **唯一脏状态**：`S.dirty || preTextDirty()`；`#btnSync` / `#btnEditorSync` / Ctrl+S 都走 `saveAll()`，不再区分双区。
8. **模型行扩展字段**（`ocr_text/asr_raw_text/ocr_*/kind/aligned/flags`）在加载、编辑、保存全程保留，别在重建行时丢掉。
9. **DOM id 只增不改**（`DESIGN.md §3.1` 有清单与已删 id 列表），`launch.py`/后端靠 `/api/ping` 判重。
10. 改完功能要同步 `docs/DESIGN.md`，那是给下一次改的人看的唯一契约。
11. **前端保持 ESM + 单一入口**：`index.html` 只加载 `<script type="module" src="/static/assets/main.js">`，不新增普通 `<script>`、不往 `window` 挂业务函数（调试钩子只在 `debug.js` 里显式挂 `window.__*`）。模块图见 §3。
12. **预处理文本是纯 codec**：`pre_text.js` 无 DOM、无全局状态；块定位用 `preBlockMeta(text)` / `preBlockAtCaret(pos, meta)`，不要在 `editor.js`/`lines.js` 里另写一套解析。
13. **共享可变视图只在 `state.js` 的 `rt.view` / `rt.bar`**：`main.js` 构造后写入，其他模块只读引用，不得缓存副本或另建视图实例。

## 7. 踩过的坑（别重踩）

| 坑 | 现象 | 根因 / 结论 |
|---|---|---|
| 双击改字打不开 | 单击选中行后双击无反应 | `lines.js` 的 `renderList` 每次 `replaceChildren` 重建节点，第二下落在新节点上。改成行数不变时原地更新 |
| 撤销被"撤销掉" | Ctrl+Z 后值又变回去 | 旧 `#wEdit` 挂了 change（失焦提交），撤销后失焦把旧值写回。只保留 Enter 提交（面板已删，入口在字块双击） |
| 视频小窗"黑屏" | 独立 `chrome --screenshot` 截出来全黑 | 冷启动抓帧时首帧未解码上屏，**不是 bug**。用已开的调试实例按元素 clip 截图是 99.6% 非黑 |
| 波形被盖成栅栏 | 当前行 7 个字=7 条全高半透明竖带 | 标注应当只留 1px 边界线 + 当前字窄底纹，字标签放字块条里 |
| 字块条和波形对不上 | 缩放后字块不动 | 字块条原来自算 `scale=(w-pad*2)/span`。改为转发 `view.timeToX` |
| 上传同秒撞名（QrcTool） | `Permission denied` | 文件名用 `int(time.time())`，同秒两次上传同名。加 `uuid4().hex[:6]` |
| 切轨后倍速失效 | 选了 0.5 倍，切人声轨又变回 1 倍 | `player.load()` 触发媒体加载算法，`playbackRate` 被重置回 `defaultPlaybackRate`。设倍速必须同时写两者 |
| 频谱错位（该功能 12-02 已删除，留作历史） | 颜色带上下颠倒 | 后端是**帧优先** `data[frame*rows+bin]`，bin0=低频；绘制时翻转 |
| **切轨把人弹回全曲**（12-02 前） | 校到一半切人声/伴奏，缩放丢失、选区被清、音频回 0 秒 | `playback.js` 的 `loadPeaks()` 原先无条件 `view.fit()` + 切轨时清 `selection/playRange`。现改 `loadPeaks(track, keepView)`，切轨只换数据，播放头靠 `loadedmetadata` 回 seek |
| **音频加载失败完全静默**（12-02 审查发现） | 波形画出来了却没声音，用户以为这轨是空的 | `#player` 原先没有任何 error 监听。现补监听，且报错前要过两道：`player.error` 非空（换 src 走 abort，error 为空）+ `getAttribute('src')` 等于当前工程/音轨的 URL（旧 src 的迟到 error 否则会报错误号） |
| **切工程后波形串台**（12-02 审查发现，潜伏已久） | 从 A 工程切到 B，波形却像 A 的 | `playback.js` 的 `loadPeaks` 只校验 `S.track`、没校验 project id；两个工程都默认"人声"时 track 相同，A 的在途响应就写进了 B。现加 `stale()` 护栏（peaks / lyrics 同款），切工程先让旧响应作废 |
| **高亮缓存等长替换不失效**（12-02 审查发现） | 外部改稿后文本被等长替换，高亮还停在旧位置 | 缓存键原本只有"长度+光标位+宽度"，改成**整串文本 + 光标位 + 内容宽 + 行高**；程序化回显文本处也补了重算 |
| **高亮行错位**（12-02 实测报障） | 光标下移 2 行，高亮还停在上方正 2 行 | 两个坑叠加：① 只按 `\n` 数行——初稿一行上百字会**软折行**（实测 34 逻辑行排成 39.01 视觉行），折一次高亮就整行上移；② 用普通 inline span 量 `offsetTop` 会被基线推下 4px（24.3px 行高里）。解法：`editor.js` 的 `#draftMirror` 同字同宽同步折行量视觉行，标记 `#draftCaret` 用 `inline-block;width:0;height:0;vertical-align:top`，高度按 `行数×行高` 归一化（别用 topB−topA+lh，offsetTop 取整会累积） |
| **磁盘回灌吞编辑**（12-01）| 加"保存前补行"后，添字/拆行/改字保存即被磁盘旧文本倒回 | 绝不能拿整份磁盘文本做"全量合并"；只能补"真裸行"（`start==end==0` 且无字且模型缺失），带字行以模型为准，且仅波形区直存路径执行 |
| **legacy 初稿被当成交付文件**（12-02 复核发现） | 现网 5 个工程初稿叫 `..._14560_qrc.txt`，被新工程的 `*_qrc.txt` 排除规则误伤，歌词变空/编辑器禁用 | `find_lyric_draft`（已随 legacy 链路删除，见 DESIGN §4.8）只在 `is_preprocessed(proj)` 时排除 `*_qrc.txt`；legacy 仍兜底任意 txt。已加回归测试 |
| **待对齐行被连带删除**（12-01） | 编辑器加行后随便删个别的字，保存后该行从 txt 永久消失 | `editing.js` 的 `commitEdit` 清理只准删"无字无文本"的真空行；拆/并在任一端是待对齐行时拒绝 |
| **删字整行删除回归**（12-01） | 单字行删字后行还留着，重载后字复活 | 删空整行必须连行一起删；否则残留"有文本 0 字行"会被加载路径按行级时间重新展开 |
| **编辑框只改 [ti:] 不落盘**（12-01） | 元数据改动点保存静默无效 | `syncWave` 的"干净短路"必须对 `textSynced` 豁免（meta 变化也要走落盘） |
| **轮询旧响应误判外部修改**（12-01） | 慢网络下保存后被假 toast、基线被旧 hash 覆盖 | 轮询发起时记录代际 `pollSeq` + 基线 `baseHash`，响应时任一失配即丢弃 |
| **壳外内容静默丢失**（12-01） | 在 `</QrcInfos>` 后加行保存后消失 | `parseDraftText` 检测壳外残留 → 抛错中止（不合并、不落盘） |

## 8. 已知限制 / 未做（按用户决定暂缓）

### 8.1 当前遗留（非阻塞）

- 撤销不含 meta（`snapshot()` 不含 `[ti:]/[ar:]/[offset:]`，撤销后再保存会用新 meta 落盘）。
- 文本框**支持增删块**（D6/D11，2026-12-03）；但新增行必须手写完整时间，不做顺延/均分辅助（D15）。
  块内同时改字又删了前一行时，扩展字段可能配到相邻行——不影响导出字节，只影响对照信息。
- **删行首/行尾字会收紧窗口余量**（2026-12-04，方案 §5.2）：文本框删边界字后窗口跟到新首/末字，
  旧窗口比字宽出的余量不保留；想保留宽窗口要先改字保存、再单独改括号保存。粘贴/新增块（无配对
  旧行）不跟随，仍严格按文本框括号走 L1。
- **合法重叠（对唱/合唱、两条人声线交叠）会被 L2 判成错误**：现有数据 0 重叠，真遇到时按
  `kind/flags` 开豁免（文档先记下，未预先实现）。
- **历史数据本身带重叠/越界**时，改任何一行都会被那两行挡住，必须先修数据（设计取舍：
  不加"变更集/基线"机制）。
- **预处理不把 token clamp 到窗口**：跨窗 token 可能让行区间越过 OCR 窗，理论上撞下一行触发 L2。
  导入体检会提示；真撞了先外科修那一行。
- 草稿暂存在浏览器 `localStorage`：清站点数据/换浏览器就没了（提交成功即清除）。
- 编辑器高亮行与波形"当前行"通过三向联动同步；同一块内移动光标不重复缩放。
- 旧格式工程（无 `lyrics_ocr.txt`）不会出现在列表，需要重新导入对比文件或手工删除目录。
- **手动切轨失败不自动回退/重试**（只有默认初始轨会回退原音）：状态条报"波形加载失败"，再点一次该轨或换轨即可（12-02）。
- **波形工具条覆盖的顶部约 26px 带内滚轮不缩放**（滚轮监听在 canvas 上）：在波形其他位置滚，或双击/「整曲波形」适配（12-02）。
- **窄窗口（<~900px）工具条不换行会裁切**，触摸屏没有滚轮只能靠两个缩放按钮（12-02，属设计取舍）。
- **撞宽度上限时编辑器只剩 272px**（内容宽 242，约 15 个汉字/行，QRC 的 20 个 ASCII 字符一行放得下）：
  只在上面那些"高而窄"窗口出现，正常 16:9 窗口编辑器 ≥ 904px（12-02 批 5）。
- **窗口高度不足时舞台行被压缩**：波形行当前固定 **450px**（`--wave-h 280 + --wave-scroll-h 14 +
  --word-h 88 + --player-h 48 + 20`，`app.css:272`）优先级更高，`800×600` 一类的窗口舞台会很小。
  12-02 批 5 的 394px / 78px 实测已被批 7 的 450px 覆盖，未重新实测；要支持下限就加最小窗口高度提示。
- **视频在"高而窄"的窗口会被宽度上限截断、上下补黑边**：1100×1300 → 804×778（各 163px）、900×1400 → 各 269px、
  600×1300 → 各 304px；大的 4:3/5:4 也会（1600×1280 → 各 12px、2560×1920 → 各 62px）；1920×1440 只差 2.25px/边。
  16:9/16:10 各档 + 4:3/5:4 的常见档（1024×768 / 1280×1024 / 1440×1080 / 1600×1200）实测精确 16:9、黑边 0。
  触发条件近似 `H > 0.5625 × (W − 296) + 522`（12-02 批 5 复核 v3）。
- **各音轨时长不一致时标尺仍按工程时长算**（`S.durationMs` 切轨不更新）：4 轨通常等长，暂不处理（12-02）。

### 8.2 长期暂缓

- **打点录制**（跟着唱按键记字头）——用户明确"先只要手动"。
- **自动粗对**（能量包络把行起点吸附到发声点）——用户"再想想"。若要加：`features/lyrics-align` 分支的 `audio_align.py` 只有 141 行，服务端已装 numpy，可直接搬。
- OCR 对照、批处理、导出 srt/ass、多选批量平移。
- 只支持视频容器（mp4/mkv/mov/webm/m4v/ts）内的音轨，不接受独立音频文件。
- 无鉴权，只靠绑定 `127.0.0.1`。

## 9. 想加功能时改哪里

| 需求 | 改哪 |
|---|---|
| 新增快捷键 | `keyboard.js` 的 `onKeyDown`（注意：焦点在 INPUT/TEXTAREA/SELECT 时不拦截） |
| 新增编辑操作 | `editing.js` 的 `opXxx()` + `commitEdit()`，然后 `DESIGN.md §4.5` 补一行 |
| 改预处理/落位/一键匹配规则 | `app/lyrics_preprocess.py`（契约见算法文档 §2/§3；先跑 `app/tests_preprocess.py`） |
| 改 v2 保存/QRC 命名/占位过滤 | `app/lyrics_doc.py` 的 `save_preprocessed / qrc_text / qrc_filename / first_token_ms / validate_v2_doc`（项目扫描在 `app/storage.py`） |
| 改提交语义 / 锁定 / 草稿 | `editor.js` 的 `commitText / runPrecheck / resetToSaved`、`status.js` 的 `waveLocked`、`playback.js` 的 `saveAll / tryCommitForZone`、`draft.js`；判据见 `docs/改版方案-编辑区提交与行时间校验.md` |
| 改行时间校验判据 | `checks.js` 的 `checkLine / checkBetween / checkModel`（前端阻断）+ `lyrics_doc.validate_v2_doc`（后端只报警，两边判据要一起改） |
| 改结构合并（增删行） | `text_sync.js` 的 `mergeLines / lcsPairs / mapCurrent`；`pre_text.js` 的 `parsePreText`（按 `[语音]` 行配对） |
| 改三向联动 / 本行波形 | `editor.js` 的 `syncDraftHl` 导航分支 / `lines.js` 的 `highlightPreBlock` / `zoomToLineIndex` / `followPlayhead` / `selectLine` / `zoomToLine`（选中与播放已合并成单一 `S.curLine`；编辑即暂停见 `status.js` 的 `markDirty` / `util.js` 的 `pausePlayback`） |
| 改波形/字块画法 | `wave-view.js` 的 `WaveView.draw()` / `word-bar.js` 的 `WordBar.draw()`，颜色常量在 `canvas.js` 的 `C` 与 `word-bar.js` 的 `WB` |
| 改编辑器行号槽/分隔线 | `app.css` 的 `--gutter-w`（进 `.draft-editor` 与 `.draft-mirror` 两处 padding-left，必须一起改）+ `editor.js` 的 `syncDraftGutter/buildPreGutterRows/measureGutterLines`；分隔线颜色在 `.draft-grid-line` |
| 改波形区高度/布局 | `app.css` 的 `:root` 四个变量 `--wave-h / --wave-scroll-h / --word-h / --player-h`（`.wave-row` 的 height 是它们的 calc 和 + 三处 margin-top 20px，歌词行跟着 stretch 等高，改高度别只改一处）；工具条 `.wave-tools` 绝对定位 `top:22px`（让开 18px 标尺）；视频小窗宽度由 `.video-box` 的 `aspect-ratio: 16/9` + `max-width: calc(100% - 280px)` 决定（别改回百分比上限，2K/4K 会破比例；也别把 280 放大，4:3/5:4 会破比例）；播放条控件居中在 `.player-bar` 的 `justify-content` |
| 新增接口 | `server.py` 加路由 + `DESIGN.md §2` 补表 |
| 改导出/写回格式 | `lyrics_format.py`（**会同时影响流水线**，改前先问） |

## 10. 怎么验证（这套流程是踩坑换来的）

**统一入口（优先用这个）**：

```powershell
workenv\python.exe scripts\run_tests.py        # 5 步：209/14/25/146/177
workenv\python.exe scripts\run_tests.py --backend-only
node scripts\frontend_smoke.mjs [--keep] [--verbose]
node --test scripts\frontend_unit_tests.mjs
```

- 5 步依次是：后端 209、预处理 14、音频 25、前端冒烟 146、Node 单测 177；任一步失败整体退出码为 1。
- `--backend-only` 只跑前 3 步 Python 测试（跳过前端，不需要 Node/Chrome/ffmpeg）。
- 前端冒烟需要 **Node 22+、Chrome 或 Edge、ffmpeg**；脚本用 ffmpeg 现造 20s 测试视频（复用缓存前
  校验 1 视频 + 4 音轨 / 20±1s，不合规自动重建），临时 data / Chrome profile **只写 `%TEMP%`，不碰真实 `data/`**；
  `--keep` 保留临时目录便于排查。
- Node 单测只覆盖无 DOM 的纯函数模块（`pre_text.js` / `text_sync.js` / `checks.js` / `model.js` /
  `state.js`）与 `editor.js` 的 `commitText` / `runPrecheck`（用 `el.draftEditor` 桩），不需要浏览器。

**后端（单独跑）**：`workenv\python.exe app\tests_preprocess.py` → 期望 `14 tests OK`；
`workenv\python.exe app\tests_backend.py` → 期望 `209 项通过，0 项失败`（个别用例需 `data/e2e` 素材，缺失时 SKIP）；
`workenv\python.exe app\tests_audio.py` → 期望 `25 tests OK`（不调 ffmpeg）。
接口手测清单见 `DESIGN.md §2`，重点看 `audio?track=N` 是否 **206 + Content-Range**、`peaks` 点数是否 ≤8000、以及 `spectrum` **应当 404**（该端点 12-02 已删，有断言守着）。

**前端手工调试**：无头 Chrome + CDP（Node 22 自带 WebSocket，无需 puppeteer）：

```
chrome --headless=new --remote-debugging-port=9222 --user-data-dir=<temp> http://127.0.0.1:5002/
```

- 塞文件：`DOM.setFileInputFiles`（**不要再手动 dispatch change**，会双触发）
- 点击：程序化 `element.click()` **没有 user activation**；要测真实点击用 `Input.dispatchMouseEvent`
- 坐标：`canvasRect.left + 内坐标`，别再踩第 7 节最后那条
- 测试要改磁盘数据时，**用 `%TEMP%` 的 data 副本 + 非 5002 端口**，别碰真实 `data/`
- 现成调试钩子：`__lyricsState()` `__waveState()` `__curState()` `__preEditorState()` `__gutterState()` `__saveAll()` `__syncPreNav()` `__preNavFromTime(ms)`
  - 12-03 提交语义新增：`__draftLint()` `__precheck()` `__commitText()` `__runPrecheck()` `__lintSummary()` `__resetToSaved()`（前五个只读；`__commitText` 不落盘）
  - 12-06 删掉三个无人使用的纯手工钩子（`__alignProbe` / `__wordBarRect` / `__wordBarRectOf`），减少调试面

## 11. 发布流程

1. 改 `VERSION`（唯一来源，形如 `1.0.0`）：启动页底部、启动日志、`/api/version` 都读它。
2. 想还原样例数据就先清 `data\示例\.cache`、`lyrics.json`、`lyrics.txt*`（打包本来就会剔除整个 `data\` 下的历史项目）。
3. 双击 `package.bat`（或 `workenv\python.exe scripts\package.py [--out 目录]`），在仓库根目录生成
   `LyricsAlignTool_<VERSION>.zip`（如 `LyricsAlignTool_1.0.0.zip`）。
   脚本基于当前工作树（未提交的改动也会打进去），自动排除 `.git\`、`data\` 历史项目（只留空目录）、
   `__pycache__`/`*.pyc`、`package.bat`/`scripts\package.py`、根目录旧 zip；
   写完自检 workenv/python.exe、ffmpeg/ffmpeg.exe、VERSION、说明文档，以及有没有混进上面这些东西，失败即退出码 1。
4. zip 根目录是 `LyricsAlignTool\`，解压即用；`*.zip` 已在 `.gitignore` 里，不提交。

## 12. 环境真相（为什么仓库里没有 workenv）

- `workenv` = **官方 CPython 3.10.11 embeddable** 解压 + pip 装依赖，不是第三方整合包。
  本机这份是从 `MSST_WebUI_1.7.0_v2_cu128\workenv` 复制的同一结构（都有 `python310._pth`+`python310.zip`），
  已剔除 tkinter/torch/librosa，`site-packages` 只留 flask+numpy（见 `requirements.txt`，8 个包版本全锁）。
- **不能用 venv**：`pyvenv.cfg` 的 `home=` 是绝对路径，换机器就废。
- `ffmpeg` = gyan.dev 的 `7.1.1-essentials_build`，只取 `ffmpeg.exe`，**不需要 ffprobe**。
  **内网自动下载不可行**（实测 ~10KB/s，脚本已加超时+失败提示）；脚本装出来的版本是 release
  essentials（可能比 7.1.1 新），只用到基础能力，小版本差异不影响。
- 还原脚本装完会多出 pip/setuptools（无害）；脚本自己已把 site-packages 里的 `.whl` 清掉。
- **已实测**：`git clone` 到干净目录 → 跑脚本（Python 侧装齐，ffmpeg 卡在内网）→ 手动拷
  ffmpeg.exe → `tests_backend.py` 全过 → `launch.py` 起服务 ping/projects 正常。

## 13. 技术方案复审（2026-12-06）

**结论：不换栈。** Flask + 原生 ES Module + canvas + ffmpeg CLI 对“单机/局域网、零构建、
双击即用、同事能自己还原环境”这个真实约束仍然是最优解；引入 React/Vite/WebAudio/数据库
都会增加构建链、依赖体积或运行时不确定性，换不到用户价值。

逐层判断：

| 层 | 现状 | 判断 |
|---|---|---|
| 后端 | Flask 同步路由 + threaded；ffmpeg 子进程 + numpy | 合适。项目是“一个用户改一份歌词”，并发量极低；`threaded=True` 只需保证同一路径写入原子（已用 mkstemp 唯一临时名 + `os.replace`） |
| 数据 | `lyrics.json` v2 为唯一模型，QRC 是派生交付物 | 正确。QRC 由 `save_preprocessed` 重写、导出前按 mtime 判断是否新鲜；不把 QRC 反向当模型 |
| 前端 | 22 个 ES 模块、单 textarea、canvas 波形/字块条 | 合适。textarea 保住原生撤销/输入法；canvas 比 DOM 字块更能扛长片段。CodeMirror 会重新引入撤销栈与 IME 适配问题，收益只在超大文档 |
| 预处理 | 纯函数、无 I/O；二分索引，常规非重叠窗 O((T+S) log S)，极端重叠窗最坏 O(T×S) | 合适。正常单集 40–100 行远未到瓶颈；真遇到大量重叠窗再考虑区间树/worker |
| 音频 | 抽轨 m4a 缓存 + peaks JSON 缓存 + 8kHz PCM | 合适。浏览器 `<audio>` 直接播 m4a；WebAudio 解码要处理 ac3/dts 兼容且内存更大 |
| 测试 | 纯函数 Node 单测 + CDP 无头冒烟 + Flask test client | 强。571 项断言覆盖了这次性能改造的语义等价（含 LCS/落位 20 万随机对拍） |

**剩余风险（按优先级）**：

1. **QRC 属性转义**：`LyricContent="…"` 里若出现 `"`/`&` 会破壳。下游消费端是否按 XML
   解析未确认，贸然转义可能让消费端看到 `&quot;`；本次只记录，不改字节口径。
2. **超大文档**：`parsePreText`/`preBlockMeta` 每次按键仍是 O(全文)。单集 100 行内无感；
   若将来出现 2000+ 块的电影级文本，再做增量解析或 worker。
3. **缓存失效**：抽轨用“源 mtime 更新则重抽”的启发式；若源文件被替换但 mtime 更旧
   （手工 `copy /b` 保留时间戳），仍会复用旧轨。要彻底解决需 sidecar 记录源 size+mtime_ns。
4. **多用户/权限**：明确不做；服务只绑 127.0.0.1，局域网共享靠反代/防火墙，没有账号体系。

**这次为什么没删掉一半代码**：产品有效代码约 6.9k 行（去注释/空行，不含测试与图文说明），
其中测试 5.2k 行、用户图文说明 1.1k 行。要“删一半且保留所有功能”，只能删测试或删功能；
前者会把回归网拆掉，后者违背“保留所有功能”。实际做的是等价精简（删手工调试钩子、重复的
`fmtClock`/`buildDoc`/`clamp`/`blocksToLines`/`has_ocr`），并用性能与边界修复补回了更多行。
三者合计约 13.2k 行，删一半 = 6.6k，等于要把测试和图文说明全删掉再删产品功能——那不是“保留所有功能”。这是这个项目的真实极限：**它的体量已经不是“代码太多”，而是“测试和文档占了近一半”。**
