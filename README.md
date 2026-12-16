# LyricsAlignTool · 歌词校对台

把流水线产出的**片段 mp4（1 视频 + 4 条音轨）**和 **`[字幕]`+`[语音]` 对比文件**，变成校对后的 QRC 歌词；也可以直接导入一份**已校对的 QRC**（不再预处理）复核或继续改。波形是主编辑区，交互照 Aegisub：左键设起、右键设止、拖边界、逐字微调、试听五连。

## 快速开始

第一次用建议看 [使用说明-图文版.html](使用说明-图文版.html)（单文件，双击浏览器打开）。

需要 Windows x64。运行时自带 Python 与 ffmpeg，系统**不需要**预装。

```powershell
# 1. 还原运行时（workenv + ffmpeg，约 150MB，只需一次，见「环境搭建」）
powershell -ExecutionPolicy Bypass -File scripts\setup_env.ps1

# 2. 启动
run.bat        # 或 workenv\python.exe launch.py
```

浏览器自动打开 <http://127.0.0.1:5002/>。启动页粘贴**视频路径 + 歌词路径**（`*_ocr.txt`）：输入视频路径会按“去最后一个后缀 + `_ocr.txt`”自动带出歌词路径。后端按路径读源文件：对比文件自动做 OCR 分句/ASR 落位/一键匹配；**QRC 文件**（带或不带 `<QrcInfos>` 壳）直接解析、不做预处理，逐字时间原样保留。两种输入都进单文本框校对界面；纯文本与只有 `[语音]` 行的文本会被拒绝。

## 目录

```
app\server.py             Flask 路由（项目/音轨/peaks/歌词/导入导出）
app\audio.py              抽轨、时长、峰值与缓存
app\lyrics_preprocess.py  OCR 分句 + ASR 落位 + 一键匹配（纯函数）
app\lyrics_text.py        QRC / 已校对文本导入（拆壳、筛行、直接解析，无预处理）
app\lyrics_doc.py         lyrics.json v2、交付 QRC、保存/导出
app\lyrics_format.py      QRC 序列化（字节口径唯一来源）
app\common.py / storage.py 原子 I/O、路径与项目目录
app\static\               前端 22 个 ES 模块（入口 assets\main.js）
scripts\run_tests.py      统一测试入口（5 步）
scripts\setup_env.ps1     环境还原
scripts\package.py        打包
docs\DESIGN.md            接口契约与交互规格（改功能前先读）
docs\预处理.md            预处理算法与数据口径
docs\环境还原.md          workenv / ffmpeg 的来源与重建
HANDOVER.md               代码地图、坑、验证与发布
data\                     素材（不进 git）
```

## 环境搭建

仓库里**没有** `workenv\` 和 `ffmpeg\`：它们约 150MB，是二进制运行时，被 `.gitignore` 排除，克隆后不存在。用下面的脚本从官方来源重建（只需一次，需要联网和 PowerShell）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup_env.ps1
```

脚本做三件事：

1. **`workenv\`**：下载官方 **CPython 3.10.11 Windows embeddable**（`python-3.10.11-embed-amd64.zip`）解压到 `workenv\`，改 `python310._pth` 让它加载 `Lib\site-packages`。
2. 用 `get-pip.py` 安装 `requirements.txt` 锁定的 8 个包（flask 3.1.3、numpy 2.2.6 及传递依赖）到 `workenv\Lib\site-packages`。
3. **`ffmpeg\`**：下载 gyan.dev **ffmpeg essentials**（文档基准 7.1.1，脚本默认取当前 release；只用基础能力，小版本差异不影响），只取 `ffmpeg.exe` 放进 `ffmpeg\`，不需要 ffprobe。

为什么不用 venv、依赖为什么这样锁版本、二进制从哪来：见 [docs/环境还原.md](docs/环境还原.md)。

**内网 / 下载慢的兜底**：脚本会跳过已存在的 `workenv\` / `ffmpeg\ffmpeg.exe`，所以也可以直接从已装好的机器把这两个目录拷过来。若只缺 ffmpeg，从别处拷一个 `ffmpeg.exe` 到 `ffmpeg\` 即可；被杀软误报时把 `ffmpeg\` 加白名单。

**确认环境可用**：

```powershell
workenv\python.exe -c "import flask, numpy; print(flask.__version__, numpy.__version__)"
# 期望 3.1.3 2.2.6
```

运行程序只需要上述运行时；跑前端测试另需 Node 22+ 和 Chrome（见「自检」）。

## 自检

```powershell
workenv\python.exe scripts\run_tests.py               # 全量测试
workenv\python.exe scripts\run_tests.py --backend-only # 只跑 Python
node scripts\frontend_smoke.mjs [--keep] [--verbose]   # 需 Node 22+ / Chrome / ffmpeg
node --test scripts\frontend_unit_tests.mjs             # 纯函数单测
```

冒烟脚本用 ffmpeg 自造 20s 测试视频，临时素材只写 `%TEMP%`，不碰真实 `data/`。

## 版本与打包

- 版本号唯一来源是根目录 `VERSION`；启动页底部、启动日志、`/api/version` 都读它。
- 双击 `package.bat`（或 `workenv\python.exe scripts\package.py`）生成 `LyricsAlignTool_<版本>.zip`；自动剔除 `.git\`、`data\` 历史项目、缓存、打包脚本自身，并自检 workenv/ffmpeg/文档是否齐全。
- `workenv\`、`ffmpeg\`、`data\`、`*.zip` 都不进 git。
