# LyricsAlignTool · 歌词校对台

把流水线产出的**片段 mp4（1 视频 + 4 条音轨）**和 **OCR/ASR 对比文件**，变成校对后的 QRC 歌词。
波形是主编辑区，视频缩成小窗；照 Aegisub 的打轴范式做（左键设起、右键设止、拖边界、逐字微调、试听五连）。

## 快速开始

第一次用建议先看 [使用说明-图文版.html](使用说明-图文版.html)（单文件，双击用浏览器打开）。

```powershell
# 1. 还原运行时（workenv + ffmpeg，约 150MB，只需一次）
powershell -ExecutionPolicy Bypass -File scripts\setup_env.ps1

# 2. 启动
run.bat        # 或 workenv\python.exe launch.py
```

浏览器会自动打开 <http://127.0.0.1:5002/>。启动页粘贴**视频路径 + 歌词路径**（`*_ocr.txt`，`[字幕]`+`[语音]` 对比文件）：
输入视频路径时会按“去后缀 + `_ocr.txt`”自动带出歌词路径（如 `ep01.mp4` / `ep01.ts` → `ep01_ocr.txt`），不用选两次。
后端按路径读取（不经浏览器上传），自动做 OCR 分句/ASR 落位/一键匹配，进入单文本框校对界面。歌词文件必须是 `[字幕]`+`[语音]` 对比文件；旧 QRC 初稿/纯文本会被拒绝。

## 目录

```
app\server.py          Flask 路由（项目/音轨/peaks/歌词读写/导出/导入编排）
app\audio.py           抽轨、时长、峰值（numpy）
app\common.py          通用 I/O（整数/时间戳/JSON 原子读写）
app\storage.py         项目目录约定、路径穿越校验、项目扫描与删除
app\lyrics_doc.py      lyrics.json v2 规范化、交付 QRC 生成、保存与导出
app\lyrics_preprocess.py  OCR 分句 + ASR token 落位 + 一键匹配（纯函数，无 I/O）
app\lyrics_format.py   导出格式（与 OperaTool-Lab 复用，保字节口径）
app\tests_preprocess.py  预处理单测（11 项）
app\tests_backend.py     后端自测（190 项）
app\tests_audio.py       音频纯函数单测（18 项，不调 ffmpeg）
app\static\            前端（22 个 ES 模块，入口 assets\main.js，模块地图见 HANDOVER §3）
scripts\run_tests.py   统一测试入口（5 步：190/11/18/141/171）
scripts\frontend_smoke.mjs       前端无头冒烟（141 项）
scripts\frontend_unit_tests.mjs  前端纯函数单测（171 项）
scripts\setup_env.ps1  环境还原脚本
scripts\package.py     打包脚本（生成 LyricsAlignTool_<版本>.zip）
package.bat            一键打包入口（双击即可）
VERSION                版本号唯一来源（当前 0.9.1）
package.json           {"type":"module"}（让前端 .js 按 ESM 解析）
docs\DESIGN.md         接口契约与交互规格 —— 改功能前先读
docs\预处理-OCR分句与ASR落位.md  歌词预处理算法（OCR 分句锚点 + ASR token 落位 + 一键匹配口径）
docs\预处理流程与前端展示方案.md  预处理导入流程、v2 数据模型、两行编辑器与播放行高亮方案
docs\环境还原.md       workenv / ffmpeg 的来源与重建方法
data\                  素材（不进 git）
```

## 依赖与环境

- Python **3.10.11**（官方 embeddable 发行版）+ `flask 3.1.3` + `numpy 2.2.6`，见 `requirements.txt`
- ffmpeg **7.1.1**（gyan.dev essentials），只要 `ffmpeg.exe`
- 为什么不用 venv、这两个二进制从哪来：见 [docs/环境还原.md](docs/环境还原.md)

## 不进 git 的东西

`workenv\`、`ffmpeg\`、`data\`（见 `.gitignore`）。前两个用脚本还原，`data\` 放你自己的素材。

## 版本与打包

- 版本号的**唯一来源**是仓库根目录的 `VERSION`（当前 `0.9.1`）。启动页底部、启动日志和 `/api/version` 都显示它；升版本只改这一行。
- 分发包：双击 `package.bat`（或 `workenv\python.exe scripts\package.py`），在仓库根目录生成 `LyricsAlignTool_<版本>.zip`，例如 `LyricsAlignTool_0.9.1.zip`。
- 包内是当前工作树，自动剔除：`.git\`、`data\` 下的历史项目（只留空 `data\` 目录）、`__pycache__`/`*.pyc`、打包脚本自身、根目录旧 zip。写完自检 workenv/ffmpeg/文档是否齐全，任何一项不合格退出码非 0。
- 换输出目录：`workenv\python.exe scripts\package.py --out D:\分发`。

## 自检

```powershell
workenv\python.exe scripts\run_tests.py               # 5 步：190/11/18/141/171
workenv\python.exe scripts\run_tests.py --backend-only  # 只跑 Python：190/11/18
node scripts\frontend_smoke.mjs [--keep] [--verbose]    # 前端冒烟（141 项）
node --test scripts\frontend_unit_tests.mjs             # 前端纯函数单测（171 项）
```

- 前端冒烟需要 **Node 22+、Chrome 或 Edge、ffmpeg**；脚本用 ffmpeg 自造测试视频（复用前校验 1 视频 + 4 音轨 / 约 20s），临时素材只写 `%TEMP%`，不碰真实 `data/`。
- Node 纯函数单测不需要浏览器，覆盖 `pre_text.js` / `text_sync.js` / `checks.js` / `model.js` /
  `state.js`，以及 `editor.js` 的 `commitText`（用 `el.draftEditor` 桩）。
