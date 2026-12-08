# -*- coding: utf-8 -*-
"""项目与路径：目录约定、路径穿越校验、文件查找、项目扫描与删除。

目录约定（docs/DESIGN.md §1.1）：
    data/<项目名>/<video>.mp4 + lyrics_ocr.txt（对比文件）或 lyrics_qrc_in.txt（QRC 原文）
                  + lyrics.json + <输入名>_<首字ms>_qrc.txt + .cache/
项目 id = 目录名；所有路径都做 realpath 前缀校验，防穿越。
"""

from __future__ import annotations

import os
import re
import shutil
import unicodedata

import audio
import common

# 音轨标签固定（索引即 0..3）
TRACK_LABELS = ["原音", "伴奏", "人声", "左伴右唱"]

VIDEO_EXTS = (".mp4", ".mkv", ".mov", ".webm", ".m4v", ".ts")
# 浏览器 <video> 不能直接播的容器：预览时用 ffmpeg 转封装一份 mp4（不重编码）
REMUX_EXTS = (".ts", ".mkv")
JSON_NAME = "lyrics.json"
OCR_NAME = "lyrics_ocr.txt"                           # 对比文件原始输入（只读）
QRC_IN_NAME = "lyrics_qrc_in.txt"                    # QRC 原始输入（只读）
CACHE_DIR = ".cache"

# Windows 设备名（大小写不敏感，且带扩展名也保留：CON.txt 同样打不开）
_WIN_RESERVED = {
    "CON", "PRN", "AUX", "NUL", "CLOCK$", "CONIN$", "CONOUT$",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}


# ---------------------------------------------------------------- 基础工具


def check_name(name: str) -> str:
    """校验单个路径分量（项目 id / 文件名），拒绝穿越与非法字符。"""
    raw = str(name if name is not None else "").strip()
    if not raw or raw in (".", ".."):
        raise ValueError("名称不能为空")
    if "/" in raw or "\\" in raw or ":" in raw:
        raise ValueError("名称不能包含路径分隔符")
    if any(ch in raw for ch in '<>:"|?*'):
        raise ValueError("名称包含非法字符")
    if raw.startswith("."):
        raise ValueError("名称不能以点开头")
    # Windows 会忽略结尾的空格/点，("a", "a.", "a ") 会落到同一个目录/文件
    if raw.endswith((" ", ".")):
        raise ValueError("名称不能以空格或点结尾")
    if raw.split(".", 1)[0].upper() in _WIN_RESERVED:
        raise ValueError("名称是 Windows 保留设备名")
    return raw


def safe_join(base: str, *parts: str) -> str:
    """把 parts 逐个接到 base 下，最后用 realpath 前缀做二次确认。"""
    base_real = os.path.realpath(base)
    cur = base_real
    for part in parts:
        piece = check_name(part) if not os.path.isabs(part) else None
        if piece is None:
            raise ValueError("不允许绝对路径")
        cur = os.path.join(cur, piece)
    real = os.path.realpath(cur)
    if real != base_real and not real.startswith(base_real + os.sep):
        raise ValueError("路径越界")
    return real


def project_dir(data_dir: str, pid: str) -> str:
    """取项目目录，必须已存在且在 data_dir 之内。"""
    path = safe_join(data_dir, pid)
    if not os.path.isdir(path):
        raise FileNotFoundError(f"项目不存在：{pid}")
    return path


def clean_local_path(raw) -> str:
    """规整启动页粘贴的本机路径：去首尾空白与包裹引号（Windows 复制地址会带 ""），
    展开 ~ 后转绝对路径，必须指向已存在的文件。"""
    if not isinstance(raw, str):
        raise ValueError("路径必须是字符串")
    path = raw.strip()
    while len(path) >= 2 and path[0] in "\"'" and path[-1] == path[0]:
        path = path[1:-1].strip()
    if not path:
        raise ValueError("路径为空")
    path = os.path.abspath(os.path.expanduser(path))
    if not os.path.isfile(path):
        raise FileNotFoundError(f"找不到文件：{path}")
    return path


def delete_project(data_dir: str, pid: str) -> None:
    """删除整个项目目录（视频、歌词、缓存一起删，不进回收站）。

    只允许 data_dir 的直接子目录；路径已由 project_dir 做 realpath 越界校验。
    Windows 下文件被占用（例如正在播放）时 rmtree 会失败，翻成 500 交前端提示。
    """
    path = project_dir(data_dir, pid)
    try:
        shutil.rmtree(path)
    except OSError as exc:
        raise RuntimeError(f"删除失败（文件可能正在使用）：{exc}")


# ---------------------------------------------------------------- 文件查找


_line_count_cache: dict = {}
_LINE_COUNT_CACHE_MAX = 256


def _json_line_count(path: str) -> int:
    """项目列表只关心行数：按 size/mtime_ns 缓存，避免每次刷新都重读整份 json。"""
    try:
        st = os.stat(path)
    except OSError:
        return 0
    key = (os.path.realpath(path), st.st_size, st.st_mtime_ns)
    hit = _line_count_cache.get(key)
    if hit is not None:
        return hit
    try:
        count = len(common.read_json_doc(path).get("lines") or [])
    except (OSError, ValueError, TypeError):
        count = 0
    if len(_line_count_cache) >= _LINE_COUNT_CACHE_MAX:
        _line_count_cache.clear()
    _line_count_cache[key] = count
    return count


def list_files(root: str) -> list:
    try:
        return sorted(os.listdir(root))
    except OSError:
        return []


def find_video(proj: str) -> str | None:
    """项目里的主视频：优先 .mp4，其次其他容器，同类按文件名排。"""
    cands = []
    for name in list_files(proj):
        full = os.path.join(proj, name)
        if not os.path.isfile(full):
            continue
        low = name.lower()
        if low.endswith(VIDEO_EXTS):
            cands.append((0 if low.endswith(".mp4") else 1, name, full))
    if not cands:
        return None
    cands.sort()
    return cands[0][2]


def is_preprocessed(proj: str) -> bool:
    """当前架构只支持带原始输入的工程：`lyrics_ocr.txt`（对比文件）或
    `lyrics_qrc_in.txt`（QRC）存在其一即可，缺两者的旧格式目录不进列表。"""
    return (os.path.isfile(os.path.join(proj, OCR_NAME))
            or os.path.isfile(os.path.join(proj, QRC_IN_NAME)))


# ---------------------------------------------------------------- 项目扫描


def list_projects(data_dir: str) -> list:
    """扫描 data_dir 下的当前架构工程，按目录 mtime 倒序（最新在最上面）。

    缺少原始输入文件（lyrics_ocr.txt / lyrics_qrc_in.txt）的旧格式工程直接跳过
    （数据仍保留在磁盘上）。duration_ms 探测失败给 None，不阻塞列表。
    """
    root = os.path.realpath(data_dir)
    out = []
    # 按项目目录的最近修改时间倒序：最新导入/改动的排最上面
    entries = []
    try:
        with os.scandir(root) as it:
            for ent in it:
                if ent.name.startswith("."):
                    continue
                try:
                    is_dir = ent.is_dir()
                except OSError:
                    continue  # 损坏的 junction/符号链接：跳过这一项，别让整个列表消失
                if not is_dir:
                    continue
                try:
                    mtime = ent.stat().st_mtime
                except OSError:
                    mtime = 0.0
                entries.append((mtime, ent.name, ent))
    except OSError:
        # data 目录被移走/无权限：列表接口返回空，不要让整个启动页 500
        return []
    entries.sort(key=lambda x: (x[0], x[1]), reverse=True)
    for _mtime, _name, ent in entries:
        proj = ent.path
        if not is_preprocessed(proj):
            continue
        video = find_video(proj)
        info = {"duration_ms": None, "audio": 0, "video": 0}
        if video:
            try:
                info = audio.probe_info(video)
            except (OSError, RuntimeError):
                pass

        jp = os.path.join(proj, JSON_NAME)
        has_json = os.path.isfile(jp)
        line_count = _json_line_count(jp) if has_json else 0

        n_tracks = min(int(info.get("audio") or 0), len(TRACK_LABELS))
        out.append(
            {
                "id": ent.name,
                "name": ent.name,
                "video": os.path.basename(video) if video else None,
                "tracks": [{"index": i, "label": TRACK_LABELS[i]} for i in range(n_tracks)],
                "has_json": has_json,
                "line_count": line_count,
                "duration_ms": info.get("duration_ms"),
            }
        )
    return out


def display_name(name: str) -> str:
    """把上传时的 name 规整成安全目录名（保留中文，空格换下划线）。

    JSON 里的 name 可能是数字/布尔；先 str() 再规整，别让 .strip() 抛 AttributeError。
    """
    raw = unicodedata.normalize("NFKC", str(name if name is not None else "")).strip()
    raw = re.sub(r"\s+", "_", raw)
    raw = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", raw).strip("._")
    # 截断后可能又落回点/空格结尾（Windows 会忽略），再收一次
    return raw[:64].rstrip(" .")
