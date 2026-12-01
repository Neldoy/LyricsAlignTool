# 交接文档（HANDOVER）

> 最后更新：2026-11-30 · 状态：**可用**（示例素材可跑通完整链路，已 git 管理）
> 读者：接手的自己人（含"新开一个会话"的 AI）。读完这份 + `docs/DESIGN.md` 就能上手改。

---

## 1. 这个工具是什么

把流水线产出的**片段 mp4（1 视频 + 4 条音轨：原音/伴奏/人声/左伴右唱）**和**初稿 QRC 歌词 txt**
（语音识别产物，有错字、也会把"一句"切错行），变成**校对后的 QRC txt**。

- 独立工具，**不回流** OperaTool-Lab（用户拍板），只在 `OperaTool\LyricsAlignTool\` 里演进。
- 本地服务，`127.0.0.1:5002`，浏览器操作；不联网、不调外部 API。
- 交互范式照 **Aegisub**（左键设 start / 右键设 end / 拖边界 / 逐字导航 / 试听五连）。

## 2. 30 秒跑起来

```powershell
git clone <仓库> && cd LyricsAlignTool
powershell -ExecutionPolicy Bypass -File scripts\setup_env.ps1   # 只需一次
run.bat                                                          # 浏览器自动开 5002
```

素材在启动页直接导入：选视频 + 歌词 txt →「导入并开始校对」（走 `POST /api/projects/upload`）。
也仍可手动放 `data\<任意名>\`：一个 `.mp4` + 一个 `.txt`（QRC 变体）；仓库不带 `data/`，自带示例在 zip 包里。

> **内网注意**：`setup_env.ps1` 能自动装好 Python + 依赖，但 **ffmpeg 自动下载在内网基本不通**
> （gyan.dev 实测 ~10KB/s）。装不出来时，从已装好的机器拷一个 `ffmpeg.exe` 放到 `ffmpeg\` 即可，
> 这是最快的主路径；Python 环境也可以整目录拷 `workenv\`（embeddable 结构，路径全相对，搬过去就能跑）。

## 3. 代码地图

| 文件 | 职责 | 规模 |
|---|---|---|
| `app/server.py` | Flask 路由：项目列表/上传、音轨流、peaks、spectrum、歌词读写、导出 | ~350 行 |
| `app/audio.py` | ffmpeg 抽轨（`.cache/aN.m4a`）、容器探测（解析 `ffmpeg -i` 日志，**不用 ffprobe**）、PCM→peaks、STFT 频谱 | ~250 行 |
| `app/lyrics_store.py` | 项目扫描、QRC 解析、`lyrics.json` 原子写、纯文本均分、路径穿越校验、导出 | ~400 行 |
| `app/lyrics_format.py` | **从 OperaTool-Lab 原样复用**，导出字节口径唯一来源 | 139 行 |
| `app/static/assets/wave.js` | `WaveView`（波形/频谱/选区/缩放/滚动条）+ `WordBar`（字块条） | ~1000 行 |
| `app/static/assets/main.js` | 状态 `S`、行列表、字属性、编辑操作、撤销栈、键盘、保存导出、调试钩子 | ~1600 行 |
| `app/static/index.html` / `app.css` | 单页结构 + 浅色主题 | — |
| `app/tests_backend.py` | 后端自测 52 项断言（`workenv\python.exe app\tests_backend.py`） | — |
| `docs/DESIGN.md` | **接口契约 + 交互规格**。改功能前先读，改完同步更新 | — |
| `docs/环境还原.md` | workenv / ffmpeg 的来源与重建 | — |
| `scripts/setup_env.ps1` | 一条命令还原运行时 | — |

## 4. 一次改动的完整链路

```
点波形/拖边界/改字
  → 改 S.lines[i].words[j]（毫秒、start/end）
  → commitEdit()：pushUndo → 重拼 line.text → 重算 line.start/end → refresh()
  → refresh：renderList + view.draw + bar.draw + updateScroll
  → Ctrl+S：PUT /api/projects/<id>/lyrics（后端 normalize 后原子写 lyrics.json）
  → 导出：GET /api/projects/<id>/lyrics/export（lyrics_format.lyrics_to_qrc，落盘 lyrics.txt）
```

## 5. 已完成功能

**视图**：波形/频谱双模式、滚轮锚点缩放、`Z` 缩放到本行、双击适配全曲、底部横向滚动条（拖/点/滚轮）、视频小窗（360px，可折叠）、4 音轨下拉。

**启动导入**：启动页先选视频 + 歌词 txt（可命名项目）→ 上传进度 → 进入校对；已有项目在启动页列表直接进入（不再要求手动摆 `data/`）。

**打轴**：开关式选中——字块条点字块选中（再点/`Esc` 取消）；波形点击（左右键）只移播放头、**永不改字**，起止用拖边界（自动选中，Shift 吸附相邻、Alt 整行平移）/右栏/I·O 键；拖选循环、字块条与波形**共用同一根时间轴**。

**编辑**：改字（多字拆字均分）、改整行（字数相同则时间全保留）、插字、删字、从当前字拆行、并入上/下一行、撤销/重做（≥50 步）、30 秒自动存草稿。

**质量检查**（只标红不阻止）：字时长 ≤0、相邻字重叠、越界、行时长 <500ms。

**导出护栏**：占位字「·」未填 / 0 字行 → **下载前**弹窗列行号，取消则一个请求都不发。

**快捷键**：空格播放、`Tab`/`Shift+Tab` 走字、`←→`（Shift ×5）、`[ ]` 字头 ±10、`; '` 字尾 ±10、`I`/`O` 取播放头、`S` 播行、`Q/W/E/D` 试听五连、`Ctrl+S` 保存跳下一行、`Ctrl+Z/Y`、`F` 适配、`↑↓` 换行、`Z` 缩放到本行、`Enter` 改字、`Insert`/`Delete`、`Ctrl+Enter` 拆行、`Ctrl+M` / `Ctrl+Shift+M` 并行。

## 6. 改代码必须遵守的约定

1. **时间一律毫秒，一律 start/end**（不存 duration）；行 `end_ms` = 末字 `end_ms`，保存时重算。
2. **空字符串字会被后端 `normalize()` 丢掉**，所以插字用占位符 `·`，导出前必须拦截。
3. **导出只能走 `lyrics_format.lyrics_to_qrc`**，别就地拼字符串——字节口径要和流水线一致（有测试断言）。
4. **视图映射只有一份**：`WaveView.viewStartMs / pxPerMs`。字块条、滚动条、命中测试都必须向它取值，**任何地方不得自己再算一遍 scale**（历史上就是因为各算一套才对不上）。
5. **所有文本/时间编辑走 `commitEdit()`**，否则撤销栈会漏。
6. **DOM id 只增不改**（`DESIGN.md §3.1` 有清单），`launch.py`/后端靠 `/api/ping` 判重。
7. 改完功能要同步 `docs/DESIGN.md`，那是给下一次改的人看的唯一契约。

## 7. 踩过的坑（别重踩）

| 坑 | 现象 | 根因 / 结论 |
|---|---|---|
| 双击改字打不开 | 单击选中行后双击无反应 | `renderList` 每次 `replaceChildren` 重建节点，第二下落在新节点上。改成行数不变时原地更新 |
| 撤销被"撤销掉" | Ctrl+Z 后值又变回去 | `#wEdit` 挂了 change（失焦提交），撤销后失焦把旧值写回。只保留 Enter 提交 |
| 视频小窗"黑屏" | 独立 `chrome --screenshot` 截出来全黑 | 冷启动抓帧时首帧未解码上屏，**不是 bug**。用已开的调试实例按元素 clip 截图是 99.6% 非黑 |
| 波形被盖成栅栏 | 当前行 7 个字=7 条全高半透明竖带 | 标注应当只留 1px 边界线 + 当前字窄底纹，字标签放字块条里 |
| 字块条和波形对不上 | 缩放后字块不动 | 字块条原来自算 `scale=(w-pad*2)/span`（把当前行撑满）。改为转发 `view.timeToX` |
| 上传同秒撞名（QrcTool） | `Permission denied` | 文件名用 `int(time.time())`，同秒两次上传同名。加 `uuid4().hex[:6]` |
| 切轨后倍速失效 | 选了 0.5 倍，切人声轨又变回 1 倍 | `player.load()` 触发媒体加载算法，`playbackRate` 被重置回 `defaultPlaybackRate`。设倍速必须同时写两者 |
| 频谱错位 | 颜色带上下颠倒 | 后端是**帧优先** `data[frame*rows+bin]`，bin0=低频；绘制时翻转 |
| 我自己的测试脚本 | 点击总是打空 | 用了 **canvas 内坐标当视口坐标**，必须 `canvasRect.left/top + 内坐标` |

## 8. 已知限制 / 未做（按用户决定暂缓）

- **打点录制**（跟着唱按键记字头）——用户明确"先只要手动"。
- **自动粗对**（能量包络把行起点吸附到发声点）——用户"再想想"。若要加：`features/lyrics-align` 分支的 `audio_align.py` 只有 141 行，服务端已装 numpy，可直接搬。
- OCR 对照、批处理、导出 srt/ass、多选批量平移。
- 只支持 mp4 内 4 条音轨，不接受独立音频文件。
- 无鉴权，只靠绑定 `127.0.0.1`。

## 9. 想加功能时改哪里

| 需求 | 改哪 |
|---|---|
| 新增快捷键 | `main.js` 的 `onKeyDown`（注意：焦点在 INPUT/TEXTAREA/SELECT 时不拦截） |
| 新增编辑操作 | `main.js` 的 `opXxx()` + `commitEdit()`，然后 `DESIGN.md §4.5` 补一行 |
| 改波形/字块画法 | `wave.js` 的 `draw()` / `WordBar.draw()`，颜色常量在文件顶部 `C` / `WB` |
| 新增接口 | `server.py` 加路由 + `DESIGN.md §2` 补表 |
| 改导出格式 | `lyrics_format.py`（**会同时影响流水线**，改前先问） |
| 改布局 | `index.html` + `app.css`；video 小窗固定 360px，波形区是 flex:1 |

## 10. 怎么验证（这套流程是踩坑换来的）

**后端**：`workenv\python.exe app\tests_backend.py` → 期望 `52 项通过，0 项失败`。
接口手测清单见 `DESIGN.md §2`，重点看 `audio?track=N` 是否 **206 + Content-Range**、`spectrum` 的 base64 解码长度是否 `= cols*rows`。

**前端**：无头 Chrome + CDP（Node 22 自带 WebSocket，无需 puppeteer）：

```
chrome --headless=new --remote-debugging-port=9222 --user-data-dir=<temp> http://127.0.0.1:5002/
```

- 塞文件：`DOM.setFileInputFiles`（**不要再手动 dispatch change**，会双触发）
- 点击：程序化 `element.click()` **没有 user activation**，`window.open` 会被拦；要测真实点击用 `Input.dispatchMouseEvent`
- 坐标：`canvasRect.left + 内坐标`，别再踩第 7 节最后那条
- 现成调试钩子：`__lyricsState()` `__waveState()` `__curState()` `__alignProbe(line,word)` `__wordBarRect(k)` `__wordBarRectOf(line,k)`

## 11. 发布流程

```powershell
rm data\示例\.cache, data\示例\lyrics.json, data\示例\lyrics.txt*   # 还原样例
find . -name __pycache__ -exec rm -rf {} +
git add -A && git commit
# 打 zip（必须排除 .git，shutil.make_archive 会把整个仓库历史打进去）
workenv\python.exe -c "import os,zipfile;SKIP={'.git','__pycache__','.cache'};f={'lyrics.json','lyrics.txt','lyrics.txt.bak'};z=zipfile.ZipFile('..\LyricsAlignTool.zip','w',zipfile.ZIP_DEFLATED);[z.write(os.path.join(dp,fn),os.path.join(dp,fn)) for dp,dns,fns in os.walk('LyricsAlignTool') for fn in fns if not (set(dp.split(os.sep))&SKIP or fn in f)]"
```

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
  ffmpeg.exe → `tests_backend.py` 52 项全过 → `launch.py` 起服务 ping/projects 正常。
