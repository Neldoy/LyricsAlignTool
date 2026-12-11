# 交接文档（HANDOVER）

> 最后更新：2026-12-11 · 版本 1.3.1
> 读者：接手的自己人或下一个 AI。先读本文件 + `docs/DESIGN.md`，改功能前看对应模块与测试。

## 1. 这个工具

把流水线产出的**片段 mp4（1 视频 + 4 音轨：原音/伴奏/人声/左伴右唱）**和 **`[字幕]`+`[语音]` 对比文件**，变成人工校对后的 QRC：
导入时自动预处理（OCR 分句 + ASR 落位 + 一键匹配），浏览器里以波形为主编辑区打轴、改字、改文本，保存即提交，导出 `_qrc.txt` 交给流水线。

也支持直接导入**已校对的 QRC**（带/不带 `<QrcInfos>` 壳）：不跑预处理，逐字时间与行窗口原样保留，用于复核别人导出的结果或拿回来继续改。

独立工具，不回流 OperaTool-Lab；只跑本机 `127.0.0.1:5002`，不联网、不鉴权。

## 2. 30 秒跑起来

```powershell
git clone <仓库> && cd LyricsAlignTool
powershell -ExecutionPolicy Bypass -File scripts\setup_env.ps1   # 只需一次
run.bat                                                          # 浏览器自动开 5002
```

启动页粘贴「视频路径 + 歌词路径」（视频路径会自动带出同名 `*_ocr.txt`）→ 导入。
内网 `ffmpeg` 自动下载基本不通，直接从已装好的机器拷 `ffmpeg.exe` 到 `ffmpeg\`；`workenv\` 也可整目录拷贝（embeddable，路径相对）。

## 3. 代码地图

**后端**

| 文件 | 职责 |
|---|---|
| `app/server.py` | Flask 路由：项目列表/删除、上传/路径导入、音轨流、peaks、歌词读/save/export |
| `app/audio.py` | ffmpeg 抽轨（`.cache/aN.m4a`）、容器探测（解析 `ffmpeg -i`，不用 ffprobe）、PCM→peaks、peaks/源指纹缓存 |
| `app/common.py` | `MAX_MS`、整数规整、ISO 时间戳、JSON 原子写（mkstemp + replace） |
| `app/storage.py` | 项目目录约定、路径校验、文件查找、项目扫描/删除 |
| `app/lyrics_doc.py` | v2 normalize、原子写、QRC 生成/命名、`save_preprocessed`、后端 warnings、导出 |
| `app/lyrics_preprocess.py` | OCR 分句 + ASR token 落位 + `？` 占位/孤儿 + aligned 替换 + 行内一键匹配（纯函数） |
| `app/lyrics_text.py` | QRC / 已校对文本导入：拆壳、筛数据行、加 `[语音]` 前缀、直接出 v2（无预处理，不改时间） |
| `app/lyrics_format.py` | QRC 壳与序列化（导出字节口径唯一来源） |

**前端（23 个 ES 模块，入口 `main.js`）**

| 文件 | 职责 |
|---|---|
| `main.js` | 薄入口：缓存 DOM、构造视图、绑定工具栏/区切换/启动路由 |
| `state.js` | 全局 `S`、DOM `el`、共享视图 `rt.view/rt.bar` |
| `util.js` | `$`/`clamp`/时间格式化/编辑即暂停 |
| `status.js` | toast、状态角标、脏位、波形锁定、`#draftLint`、问题摘要 |
| `model.js` | 行规范化/重拼、质量提示、快照、文档构造 |
| `viewport.js` | 横向滚动条 |
| `editor.js` | 单文本框：`commitText`（L0→合并→L1/L2）、预检、行号槽、草稿、胶囊、绑定 |
| `pre_text.js` | 预处理文本 codec：`buildPreText/parsePreText/preBlockMeta/ocrCopyPlan`（无 DOM） |
| `text_sync.js` | 结构合并：LCS 锚定 + 段内配对 + 回收站 + `boundaryWindow`（无 DOM） |
| `checks.js` | L1/L2/导出体检与问题文案（无 DOM；文案统一 `字(开始,持续)` 并给建议值） |
| `repair.js` | **保存前自动校正（D19）**：只改 dur 不动 start；行内/行间交叉、0 时长字、新接缝缝隙；`win_*` 派生（无 DOM、零依赖） |
| `draft.js` | localStorage 草稿 |
| `lines.js` | 行列表增量渲染、当前行、三向联动 |
| `editing.js` | 撤销栈 + 时间/文本编辑 + 字块就地改字 |
| `playback.js` | 播放/切轨/peaks/歌词加载/`saveAll`（唯一保存入口） |
| `project.js` | 工程切换、启动页、`#/p/` 路由、导入/导出 |
| `api.js` | 后端 fetch 封装 |
| `canvas.js` | 两个视图共用的 canvas 工具与主题色 |
| `wave-view.js` | 波形/行区间/选区/播放头渲染与鼠标交互 |
| `word-bar.js` | 字块条渲染与鼠标交互（共用波形时间轴） |
| `hosts.js` | 视图 ↔ 模型适配器 |
| `keyboard.js` | 全局快捷键 |
| `debug.js` | `window.__*` 调试钩子（`__saveAll` 会保存） |

**静态与脚本**：`index.html`（单入口）、`app.css`、`scripts/frontend_smoke.mjs`（CDP 冒烟 146 项）、`scripts/frontend_unit_tests.mjs`（纯函数单测 196 项）、`scripts/run_tests.py`（统一入口）、`scripts/setup_env.ps1`、`package.bat`/`scripts/package.py`。

入口只有 `<script type="module" src="/static/assets/main.js">`，无普通 script、无全局业务函数。允许的函数级循环：`editor↔lines`、`lines↔playback`、`playback→editing→lines`；共享视图只经 `rt.view/rt.bar`。

## 4. 一次改动/一次保存的链路

**导入**：`POST /api/projects/import` → `_parse_lyric`：含 `[字幕]` 走 `preprocess_text`，否则按 QRC 解析（`lyrics_text.import_qrc`）→ 建目录/复制视频 → 写 `lyrics_ocr.txt` 或 `lyrics_qrc_in.txt` → `lyrics_doc.save_preprocessed`（json + QRC）。

**编辑**：

```
改 [字幕]/[语音] 行
  → editor.commitText()
      → parsePreText(text)             L0 语法（按 [语音] 行配对）
      → mergeLines(S.lines, blocks, bin) 结构合并（LCS/配对/回收站）
      → repairLines(候选行, S.lines, map) 自动校正（D19，只改 dur）
      → checkLines(候选行)             L1 行内 + L2 行间（只报修不掉的）
  → 不过：reportCommitFailure（#draftLint + 定位，模型/文本不动）
  → 全过：S.lines = 候选行 → saveAll() → POST /lyrics/save
    成功回灌后 S.autoFixes = r.fixes → #autoFixChip 列出本次自动校正的明细
```

纯波形编辑走同一 `saveAll()`；候选行 = 当前模型，`win_*` 已按行同步，仍跑 L1/L2。`saveAll` 按工程去重，响应回来时若期间有新修改则不回灌、保持脏。

**导出**：`GET /lyrics/export` → `read_or_write_qrc`：QRC 缺失或 json 更新时现场重生成，不写 `lyrics.txt`。

## 5. 改代码必须遵守

1. 时间一律毫秒、只存 start/end；行 start/end/text 由首末字和 words 重算。
2. 空字符串字会被 normalize 丢掉，插字用 `※`；导出前必须拦截。
3. QRC 只能走 `lyrics_format.lyrics_to_qrc`，不要就地拼字符串。
4. 时间轴唯一来源是 `WaveView.viewStart/pxPerMs`；字块条/滚动条/命中测试都向它取值。
5. 波形区时间/文本编辑必须走 `editing.commitEdit()`，否则撤销栈会漏。
6. 文本框保存 = 提交：L0 → `mergeLines` → `repairLines` → `checkLines`，全过才改模型；语音行数允许与模型行数不等，禁止恢复“块数必须相等”的硬校验。预检（`runPrecheck`）必须与提交同一条链，否则打字时又会因为 3ms 噪声变红。
7. 唯一脏状态：`S.dirty || preTextDirty()`；两个保存按钮/Ctrl+S/切区/切工程都走 `saveAll()`。
8. 行扩展字段 `ocr_*/asr_raw_text/kind/aligned/flags` 全程保留；不要重建行时丢掉。
9. DOM id 只增不改；前端保持 ESM 单入口，不往 `window` 挂业务函数（调试钩子除外）。
10. 改功能同步 `docs/DESIGN.md`；改算法同步 `docs/预处理.md` 与单测。

## 6. 踩过的坑

| 坑 | 结论 |
|---|---|
| 双击改字打不开 | 行列表每次 `replaceChildren` 重建节点，第二下落在新节点。改成行数不变时原地/增量更新 |
| 切轨后倍速失效 | `load()` 把 `playbackRate` 重置回 `defaultPlaybackRate`；设倍速必须同时写两者 |
| 切轨弹回全曲 | `loadPeaks` 无条件 `fit()` + 清选区。切轨只换数据，保留 `pxPerMs/viewStart/选区/播放头`，靠 `loadedmetadata` 回 seek |
| 音频失败静默 | `#player` 必须监听 error；先确认 `player.error` 非空且 src 是当前音轨，避免旧 src 迟到事件误报 |
| 切工程波形串台 | peaks/lyrics 响应必须同时校验 project id 与 track；旧工程在途响应直接丢弃 |
| 光标高亮错位 | 不能按 `\n` 数行：长行会软折行；用 `#draftMirror` 量 `offsetTop`，`#draftCaret` 用 `inline-block;width:0;height:0;vertical-align:top` |
| 高亮缓存不失效 | 缓存键用整串文本 + 光标位 + 内容宽 + 行高，不能只用长度 |
| 删字后字复活 | 单字行删字必须连行删，不能留“有文本 0 字行” |
| 窗口被缩窄/拦截 | 纯波形路径不在保存时整表重算 `win_*`；只在行首末字真变了时 `syncLineWindow` |
| 文本脏还能改波形 | 文本脏即锁（`preTextDirty`），所有改模型入口查 `waveLocked` |
| 保存一半 | json/QRC 写入按工程加锁；`atomic_write` 用唯一临时名；导出按 mtime 判断 QRC 是否新鲜 |
| 并发同名导入 | `_new_project` 用 `makedirs` 的 `FileExistsError` 占位，不用 `isdir` 预检 |
| QRC 导入被「预处理」拉平 | `lyrics_preprocess._apply_one_key_matching` 会把每个字 end 拉到下一字 start（样例里 22/26 处字间间隙、最大 1600ms）。QRC 导入必须走 `lyrics_text` 直接解析，不能进 `preprocess_text` |
| 空白 token 被判「空标注」 | 预处理会保留 ` (1400,100)` 这类空白 token，本工具导出的 QRC 里就有。解析时只有 char 组是空串才算空标注；纯空白要原样保留（前后端同口径） |
| 载入失败永久锁 | `loadLyrics` 失败要 `applyEditorUI()` 解锁，空模型保存仍会被 L0 拦 |
| 行列表首次空 | 0 行也要渲染“暂无歌词行”，不能只看缓存是否非空 |
| 抽轨旧缓存 | 源视频替换后按 sidecar（size+mtime_ns）重抽；旧缓存退回 mtime 判断 |
| 缝隙吸收跨行会把两句焊成一行 | 行间真实存在 30/40ms 换气（`谁料皇榜-复测` 53530→53560）。吸收必须严格限制在**同一行内 + 本次新形成的相邻对**，行间缝隙一律不碰 |
| 纯波形路径「修了又丢」 | `commitText` 只返回候选数组，`saveAll` 原本只在文本脏时回写 `S.lines`。自动校正对波形路径也必须回写（`r.fixes` 非空才回写），否则磁盘还是旧值、chip 却报「已自动校正」。**`win_*` 的派生不留 fix**，所以另在 `buildDoc()` 里再派生一次——否则「文本干净、只需重算窗口」的工程会把旧窗口原样写盘 |
| `repairLines` 就地改会污染模型 | 纯波形路径传进来的是 `S.lines.slice()`（浅拷贝，words 是同一批对象）。repair 必须先深拷贝 word，单测锁「不改输入对象」 |

## 7. 已知限制

- 撤销不含 meta；拆行/并行没有命令（做法是在文本框里把 token 剪切到相邻行，接缝由 `repair.js` 兜住，`[字幕]`/`ocr_*` 原样留在原行）。
- 自动校正只改 dur：同 start / 倒挂 / 行间压到 ≤0 这三类数学上无解，仍然阻断并给建议值；「新接缝」判定用字符对签名，行内重复字（`的的`）可能误判成既有 → 只少修、不会错修。
- 删行首/行尾字会收紧窗口余量；想保留宽窗口先改字保存、再改括号保存。
- 合法重叠（对唱/合唱）会被 L2 判错；当前数据 0 重叠，真遇到再按 `kind/flags` 开豁免。
- 预处理不把 token clamp 到窗口；跨窗 token 可能触发下一行 L2，导入体检会提示。
- 草稿在 localStorage，清站点数据/换浏览器会丢。
- 手动切轨失败不自动回退（只有默认人声轨会退回原音）；波形工具条覆盖的顶部约 26px 滚轮不缩放。
- 窄窗口工具条可能裁切；舞台高度不足时波形行固定 450px 优先；视频在“高而窄”窗口会补黑边。
- 各音轨时长不一致时标尺仍按工程时长；无鉴权，只绑 127.0.0.1。
- QRC 导入不追求字节幂等：导出固定 `[ti:未知]`、`SaveTime` 按末行 end 重算、行前缀按首末字重拼（上游行窗口更宽时被收紧，字级时间不变）；头行 `[ar:]/[al:]/[by:]/[offset:]` 不保留。
- QRC 里恰好是单字 `？` 的行导入保留、导出按占位过滤（与预处理链路同一条规则，无法区分占位与真问号）。
- 空白 token（` (1400,100)`）是合法数据：前后端解析同口径保留，不做均摊或丢弃。
- `saveAll` 的两条回写分支（文本路径整体回写 / 波形路径仅在 `r.fixes` 非空时回写）**没有自动化覆盖**（需要 mock Api），回归靠 `frontend_smoke.mjs` 的「已自动校正」用例 + 人工；`runPrecheck` 与 `commitText` 的 fixes 一致性也没有对拍用例。
- 边界联动拖动（D18）的语义在 `frontend_unit_tests.mjs` 按四象限锁住，但**视图层（hover 虚线 / `syncDragLink` / `linkWord` 失效校验）无自动化覆盖**，回归靠人工：改动 `wave-view.js`/`word-bar.js` 的预告逻辑后手动验证「紧贴时悬停出虚线 → 拖动带走邻居 → 造缺口时虚线消失」。

**长期暂缓**：打点录制、自动粗对、批处理、srt/ass、多选平移、独立音频文件。

## 8. 想加功能改哪里

| 需求 | 改哪 |
|---|---|
| 快捷键 | `keyboard.js` 的 `onKeyDown`（INPUT/TEXTAREA/SELECT 不拦截） |
| 编辑操作 | `editing.js` 的 `opXxx()` + `commitEdit()`，同步 DESIGN §4.4 |
| 预处理/落位/一键匹配 | `lyrics_preprocess.py`，契约见 `docs/预处理.md`，先跑 `tests_preprocess.py` |
| QRC / 已校对文本导入 | `lyrics_text.py`（拆壳/筛行/解析）+ `server._parse_lyric` 分流，先跑 `tests_lyrics_text.py` |
| 保存/QRC 命名/占位过滤 | `lyrics_doc.py` 的 `save_preprocessed/qrc_text/qrc_filename/first_token_ms/validate_v2_doc` |
| 提交语义/锁定/草稿 | `editor.commitText/runPrecheck/resetToSaved`、`status.waveLocked`、`playback.saveAll/tryCommitForZone`、`draft.js` |
| 行时间校验 | `checks.js` 的 `checkLine/checkBetween/checkModel` + `lyrics_doc.validate_v2_doc`，两边一起改 |
| 自动校正（改哪些、改多少） | `repair.js` 的 `repairLines`（`SEAM_GAP_MS` 阈值在这里）+ `scripts/frontend_unit_tests.mjs` 的 `repair：*` 用例；改完同步 DESIGN D19 |
| 结构合并（增删行） | `text_sync.mergeLines/lcsPairs/mapCurrent`、`pre_text.parsePreText` |
| 三向联动/本行波形 | `editor.syncDraftHl`、`lines.highlightPreBlock/zoomToLineIndex/followPlayhead/selectLine` |
| 波形/字块画法 | `wave-view.js`/`word-bar.js` 的 `draw()`，颜色在 `canvas.js C` 与 `word-bar.js WB` |
| 边界联动拖动 | `editing.editWordAt` 的 `opts.link`（方向判定 + 邻居 1ms 地板）+ `canvas.linkNeighbor`（紧贴判定，同时服务 hover 预告）+ 两视图的 `linkHover` 虚线，契约见 DESIGN §4.1 / D18 |
| 行号槽/分隔线 | `app.css --gutter-w`（两处 padding 一起改）+ `editor.syncDraftGutter` |
| 布局高度/上下比例 | `.stage`/`.wave-row` 的 `--stage-flex`/`--wave-flex`（`.app-main` 内联变量）+ `splitter.js`（拖动、双击复位、localStorage）；波形行内部高度靠 `app.css :root` 的 `--wave-scroll-h/--word-h/--player-h`，波形区是弹性块。工具条/播放条/视频上限别改回百分比 |
| 新接口 | `server.py` + DESIGN §2 |

## 9. 验证与发布

```powershell
workenv\python.exe scripts\run_tests.py        # 6 步：248/14/62/25/166/207
workenv\python.exe scripts\run_tests.py --backend-only
node scripts\frontend_smoke.mjs [--keep] [--verbose]
node --test scripts\frontend_unit_tests.mjs
```

- 冒烟需要 Node 22+、Chrome/Edge、ffmpeg；临时 data/Chrome profile 只写 `%TEMP%`，不碰真实 `data/`。
- 单测覆盖 `pre_text/text_sync/checks/repair/model/state` 与 `editor.commitText/runPrecheck`（`el.draftEditor` 桩）。
- QRC 导入单测（`app/tests_lyrics_text.py`）锁两条最容易回归的点：字间间隙不被均摊、导出逐句逐字与输入一致。
- 调试钩子：`__lyricsState/__waveState/__curState/__preEditorState/__gutterState/__saveAll/__syncPreNav/__preNavFromTime/__draftLint/__precheck/__commitText/__runPrecheck/__lintSummary/__resetToSaved/__ocrCopyState`。
- 发布：改 `VERSION`（唯一来源）→ 双击 `package.bat`（或 `python scripts\package.py`）→ 根目录生成 `LyricsAlignTool_<版本>.zip`，自检 workenv/ffmpeg/文档齐全；`*.zip` 不提交。
- 环境：`workenv` 是官方 CPython 3.10.11 embeddable + flask/numpy，不用 venv（`home=` 绝对路径换机器就废）；ffmpeg 7.1.1 essentials 只需 exe，不需要 ffprobe。

## 10. 技术方案结论

不换栈：Flask + 原生 ES Module + canvas + ffmpeg CLI 对“单机/局域网、零构建、双击即用”仍最合适。React/Vite/CodeMirror/WebAudio/数据库都会增加构建链或运行时不确定性，换不到用户价值。

剩余风险：QRC 属性里的 `"`/`&` 未做 XML 转义（下游口径未确认；`LyricContent` 内出现未转义 `"` 会截断解析）；超大文档（2000+ 块）仍是逐次全文解析；抽轨 sidecar 未做内容哈希；多用户/权限明确不做。性能基线：预处理 5000 字幕/50000 token 约 0.12s（旧 12.9s），peaks 二次打开约 1ms（旧 400ms+）。
