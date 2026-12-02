# LyricsAlignTool · 歌词校对台

把流水线产出的**片段 mp4（1 视频 + 4 条音轨）**和 **OCR/ASR 对比文件**，变成校对后的 QRC 歌词。
波形是主编辑区，视频缩成小窗；照 Aegisub 的打轴范式做（左键设起、右键设止、拖边界、逐字微调、试听五连）。

## 快速开始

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
app\server.py          Flask 路由（项目/音轨/peaks/歌词读写/导出/预处理上传）
app\audio.py           抽轨、时长、峰值（numpy）
app\lyrics_store.py    项目扫描、lyrics.json v2 读写、交付 QRC 生成、导出
app\lyrics_preprocess.py  OCR 分句 + ASR token 落位 + 一键匹配（纯函数，无 I/O）
app\lyrics_format.py   导出格式（与 OperaTool-Lab 复用，保字节口径）
app\tests_preprocess.py  预处理单测（11 项）
app\tests_backend.py     后端自测（162 项）
app\static\            前端（原生 JS + canvas 自绘，无第三方库）
docs\DESIGN.md         接口契约与交互规格 —— 改功能前先读
docs\预处理-OCR分句与ASR落位.md  歌词预处理算法（OCR 分句锚点 + ASR token 落位 + 一键匹配口径）
docs\预处理流程与前端展示方案.md  预处理导入流程、v2 数据模型、两行编辑器与播放行高亮方案
docs\环境还原.md       workenv / ffmpeg 的来源与重建方法
scripts\setup_env.ps1  环境还原脚本
data\                  素材（不进 git）
```

## 依赖与环境

- Python **3.10.11**（官方 embeddable 发行版）+ `flask 3.1.3` + `numpy 2.2.6`，见 `requirements.txt`
- ffmpeg **7.1.1**（gyan.dev essentials），只要 `ffmpeg.exe`
- 为什么不用 venv、这两个二进制从哪来：见 [docs/环境还原.md](docs/环境还原.md)

## 不进 git 的东西

`workenv\`、`ffmpeg\`、`data\`（见 `.gitignore`）。前两个用脚本还原，`data\` 放你自己的素材。

## 自检

```powershell
workenv\python.exe app\tests_preprocess.py  # 11 项断言
workenv\python.exe app\tests_backend.py     # 162 项断言
```
