# -*- coding: utf-8 -*-
"""项目与歌词存储：扫描目录、lyrics.json v2 原子读写、交付 QRC 生成。

目录约定（docs/DESIGN.md §1.1）：
    data/<项目名>/<video>.mp4 + lyrics_ocr.txt + lyrics.json
                  + <输入名>_<首字ms>_qrc.txt + .cache/
项目 id = 目录名；所有路径都做 realpath 前缀校验，防穿越。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import unicodedata
from datetime import datetime

import audio
import lyrics_format

# 音轨标签固定（索引即 0..3）
TRACK_LABELS = ["原音", "伴奏", "人声", "左伴右唱"]

VIDEO_EXTS = (".mp4", ".mkv", ".mov", ".webm", ".m4v", ".ts")
# 浏览器 <video> 不能直接播的容器：预览时用 ffmpeg 转封装一份 mp4（不重编码）
REMUX_EXTS = (".ts", ".mkv")
JSON_NAME = "lyrics.json"
OCR_NAME = "lyrics_ocr.txt"                           # 预处理工程原始对比文件（只读输入）
CACHE_DIR = ".cache"
PLACEHOLDER_CHAR = "？"                                # 预处理合成的占位字（不是 ASR 文本）


# ---------------------------------------------------------------- 基础工具


def _as_int(value, default: int = 0) -> int:
    try:
        return int(round(float(value)))
    except (TypeError, ValueError):
        return default


def now_iso() -> str:
    return datetime.now().replace(microsecond=0).isoformat()


def json_bytes(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False, indent=2).encode("utf-8")


def _atomic_write(path: str, data: bytes) -> None:
    """先写同目录临时文件再 os.replace，避免写一半断电留下坏 json。"""
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "wb") as fh:
        fh.write(data)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)


def check_name(name: str) -> str:
    """校验单个路径分量（项目 id / 文件名），拒绝穿越与非法字符。"""
    raw = (name or "").strip()
    if not raw or raw in (".", ".."):
        raise ValueError("名称不能为空")
    if "/" in raw or "\\" in raw or ":" in raw:
        raise ValueError("名称不能包含路径分隔符")
    if any(ch in raw for ch in '<>:"|?*'):
        raise ValueError("名称包含非法字符")
    if raw.startswith("."):
        raise ValueError("名称不能以点开头")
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


def _list_files(root: str) -> list:
    try:
        return sorted(os.listdir(root))
    except OSError:
        return []


def find_video(proj: str) -> str | None:
    """项目里的主视频：优先 .mp4，其次其他容器，同类按文件名排。"""
    cands = []
    for name in _list_files(proj):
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


# ---------------------------------------------------------------- 规范化 / 读写


def _opt_ms(value):
    """可空毫秒：None 保持 None，其余取整并 clamp 到 >=0。"""
    if value is None:
        return None
    return max(0, _as_int(value))


def _norm_flags(value) -> list:
    if isinstance(value, str):
        return [value] if value else []
    if isinstance(value, (list, tuple)):
        return [str(item) for item in value if str(item)]
    return []


def _line_ext(ln: dict) -> dict:
    """行级 v2 扩展字段（normalize 用）。"""
    return {
        "ocr_text": str(ln.get("ocr_text") or ""),
        "asr_raw_text": str(ln.get("asr_raw_text") or ""),
        "ocr_start_ms": _opt_ms(ln.get("ocr_start_ms")),
        "ocr_end_ms": _opt_ms(ln.get("ocr_end_ms")),
        "kind": str(ln.get("kind") or ""),
        "aligned": bool(ln.get("aligned")),
        "flags": _norm_flags(ln.get("flags")),
    }


def normalize(doc: dict) -> dict:
    """规范化 v2 文档：毫秒取整、行 end 重算为末字 end、text 由 words 重算，
    补齐扩展字段、album/source 与 updated_at。"""
    doc = doc or {}
    meta_in = doc.get("meta") or {}
    meta = {
        "title": str(meta_in.get("title") or ""),
        "artist": str(meta_in.get("artist") or ""),
        "album": str(meta_in.get("album") or "未知专辑"),
        "offset_ms": _as_int(meta_in.get("offset_ms")),
        "source": str(meta_in.get("source") or "ocr+asr"),
        "updated_at": now_iso(),
    }
    ocr_filename = meta_in.get("ocr_filename")
    if ocr_filename not in (None, ""):
        meta["ocr_filename"] = str(ocr_filename)

    out_lines = []
    for ln in doc.get("lines") or []:
        if not isinstance(ln, dict):
            continue
        words = []
        for w in ln.get("words") or []:
            if not isinstance(w, dict):
                continue
            ch = str(w.get("char") or "")
            if not ch:
                continue
            ws = max(0, _as_int(w.get("start_ms")))
            we = max(0, _as_int(w.get("end_ms")))
            words.append({"char": ch, "start_ms": ws, "end_ms": we})

        start = max(0, _as_int(ln.get("start_ms")))
        end = max(0, _as_int(ln.get("end_ms")))
        text_line = str(ln.get("text") or "")
        if words:
            end = words[-1]["end_ms"]           # 行 end = 末字 end（契约）
            text_line = "".join(w["char"] for w in words)  # v2：text 恒由 words 重算
        out = {"start_ms": start, "end_ms": end, "text": text_line, "words": words}
        out.update(_line_ext(ln))
        out_lines.append(out)

    return {"version": 2, "meta": meta, "lines": out_lines}


def read_json_doc(path: str) -> dict:
    with open(path, "rb") as fh:
        doc = json.loads(fh.read().decode("utf-8-sig"))
    if not isinstance(doc, dict):
        raise ValueError("lyrics.json 结构不对（顶层必须是对象）")
    return doc


def write_json_doc(path: str, doc: dict) -> dict:
    """规范化 + 原子写，返回实际落盘的（规范化后的）结构。"""
    norm = normalize(doc)
    _atomic_write(path, json_bytes(norm))
    return norm


def load_lyrics(proj: str, pid: str) -> dict:
    """取项目歌词：有 lyrics.json 用 json（v1 读入后按 v2 规范化，不落盘），
    否则返回空 v2 文档。"""
    jp = os.path.join(proj, JSON_NAME)
    if os.path.isfile(jp):
        doc = read_json_doc(jp)
        try:
            version = int(doc.get("version") or 1)
        except (TypeError, ValueError):
            version = 1
        return normalize(doc) if version < 2 else doc
    return {
        "version": 2,
        "meta": {
            "title": pid, "artist": "", "album": "未知专辑", "offset_ms": 0,
            "source": "ocr+asr", "updated_at": now_iso(),
        },
        "lines": [],
    }


# ---------------------------------------------------------------- 预处理工程（v2）


def is_placeholder_line(line: dict) -> bool:
    """无语音占位行：kind=placeholder 且 words 仍是单个合成 `？`。"""
    if not isinstance(line, dict) or line.get("kind") != "placeholder":
        return False
    words = line.get("words") or []
    return (
        len(words) == 1
        and isinstance(words[0], dict)
        and str(words[0].get("char") or "") == PLACEHOLDER_CHAR
    )


def first_token_ms(doc: dict) -> int:
    """最终模型里第一个非 `？` token 的 start_ms；没有真实 token 时 0。"""
    for line in doc.get("lines") or []:
        for word in line.get("words") or []:
            if isinstance(word, dict) and str(word.get("char") or "") != PLACEHOLDER_CHAR:
                return max(0, _as_int(word.get("start_ms")))
    return 0


def _qrc_base(ocr_filename) -> str:
    """输入名 -> 交付文件名 base：去扩展名，再去掉最后一个 `_ocr`。"""
    name = os.path.basename(str(ocr_filename or ""))
    stem = os.path.splitext(name)[0]
    if stem.endswith("_ocr"):
        stem = stem[:-4]
    elif "_ocr" in stem:
        idx = stem.rfind("_ocr")
        stem = stem[:idx] + stem[idx + 4:]
    stem = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", stem).strip(" .")
    return stem[:120] or "lyrics"


def qrc_filename(doc: dict) -> str:
    """预处理工程交付文件名：`<base>_<首字ms>_qrc.txt`。"""
    meta = doc.get("meta") or {}
    return f"{_qrc_base(meta.get('ocr_filename'))}_{first_token_ms(doc)}_qrc.txt"


def _qrc_copy(doc: dict) -> dict:
    """导出用副本：过滤占位行，标题固定“未知”，不改动入参。"""
    meta = dict(doc.get("meta") or {})
    meta["title"] = "未知"
    meta["artist"] = ""
    if not meta.get("album"):
        meta["album"] = "未知专辑"
    lines = [ln for ln in (doc.get("lines") or []) if not is_placeholder_line(ln)]
    return {"version": doc.get("version", 2), "meta": meta, "lines": lines}


def qrc_text(doc: dict) -> str:
    """生成/导出共用的 QRC 序列化入口（过滤占位行 + `[ti:未知]`）。"""
    return lyrics_format.lyrics_to_qrc(_qrc_copy(doc))


def _remove_old_generated_qrc(proj: str, base: str, keep: str) -> None:
    """只删本工具生成的 `^<base>_\\d+_qrc\\.txt$`。"""
    pattern = re.compile("^" + re.escape(base) + r"_\d+_qrc\.txt$")
    for name in _list_files(proj):
        if name == keep or not pattern.match(name):
            continue
        full = os.path.join(proj, name)
        if not os.path.isfile(full):
            continue
        try:
            os.remove(full)
        except OSError:
            pass


def save_preprocessed(proj: str, doc: dict) -> dict:
    """v2 文档落盘：写 lyrics.json -> 重写交付 QRC -> 清理旧交付文件。"""
    norm = write_json_doc(os.path.join(proj, JSON_NAME), doc)
    base = _qrc_base((norm.get("meta") or {}).get("ocr_filename"))
    name = qrc_filename(norm)
    path = safe_join(proj, name)
    _atomic_write(path, qrc_text(norm).encode("utf-8"))
    _remove_old_generated_qrc(proj, base, name)
    return {"doc": norm, "qrc_name": name, "first_ms": first_token_ms(norm)}


def read_or_write_qrc(proj: str, doc: dict) -> tuple:
    """导出用：优先读磁盘当前交付 QRC，不存在则用 json 现场生成并写盘。"""
    name = qrc_filename(doc)
    path = safe_join(proj, name)
    if os.path.isfile(path):
        with open(path, "rb") as fh:
            return name, fh.read().decode("utf-8-sig")
    text = qrc_text(normalize(doc))             # 与 §3.3 一致：始终先 normalize
    _atomic_write(path, text.encode("utf-8"))
    return name, text


def has_ocr(proj: str) -> bool:
    return os.path.isfile(os.path.join(proj, OCR_NAME))


def is_preprocessed(proj: str) -> bool:
    """当前架构只支持预处理工程：判定依据是工程内有 lyrics_ocr.txt。"""
    return has_ocr(proj)


# ---------------------------------------------------------------- 项目扫描


def list_projects(data_dir: str) -> list:
    """扫描 data_dir 下的预处理工程，按目录 mtime 倒序（最新在最上面）。

    缺少 lyrics_ocr.txt 的旧格式工程直接跳过（数据仍保留在磁盘上）。
    duration_ms 探测失败给 None，不阻塞列表。
    """
    root = os.path.realpath(data_dir)
    out = []
    # 按项目目录的最近修改时间倒序：最新导入/改动的排最上面
    entries = []
    for ent in os.scandir(root):
        if not ent.is_dir() or ent.name.startswith("."):
            continue
        try:
            mtime = ent.stat().st_mtime
        except OSError:
            mtime = 0.0
        entries.append((mtime, ent.name, ent))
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
        line_count = 0
        if has_json:
            try:
                line_count = len(read_json_doc(jp).get("lines") or [])
            except (OSError, ValueError):
                line_count = 0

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
    """把上传时的 name 规整成安全目录名（保留中文，空格换下划线）。"""
    raw = unicodedata.normalize("NFKC", (name or "")).strip()
    raw = re.sub(r"\s+", "_", raw)
    raw = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", raw).strip("._")
    return raw[:64]
