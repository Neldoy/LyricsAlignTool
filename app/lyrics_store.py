# -*- coding: utf-8 -*-
"""项目与歌词存储：扫描目录、解析初稿、lyrics.json 原子读写、均分导入、QRC 导出。

目录约定（docs/DESIGN.md §1.1）：
    data/<项目名>/<video>.mp4  +  lyrics_qrc_<ms>.txt  +  lyrics.json  +  .cache/
项目 id = 目录名；所有路径都做 realpath 前缀校验，防穿越。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import unicodedata
from datetime import datetime

import audio
import lyrics_format

# 音轨标签固定（索引即 0..3）
TRACK_LABELS = ["原音", "伴奏", "人声", "左伴右唱"]

VIDEO_EXTS = (".mp4", ".mkv", ".mov", ".webm", ".m4v")
DRAFT_PREFIX = lyrics_format.LYRICS_PREFIX          # "lyrics_qrc_"
JSON_NAME = "lyrics.json"
EXPORT_NAME = "lyrics.txt"
RAW_NAME = "lyrics_raw.txt"
CACHE_DIR = ".cache"
BACKUP_SUFFIX = ".backup"                             # 初稿写回前的备份后缀（只建一次）

# 行：[起,长]...   字：文本(起,长) —— 与 lyrics_format 口径一致
_LINE_RE = re.compile(r"^\[(\d+),(\d+)\](.*)$")
_WORD_RE = re.compile(r"([^()]+?)\((\d+),(\d+)\)")
_HEAD_RE = re.compile(r"^\[(ti|ar|al|offset|by):(.*)\]$")
_CONTENT_RE = re.compile(r'LyricContent="(.*?)"\s*/>', re.S)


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


def project_id(data_dir: str, pid: str) -> str:
    """只校验 id 合法性（不要求存在），用于上传等场景。"""
    return check_name(pid)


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


def find_lyric_draft(proj: str) -> str | None:
    """初稿：优先 lyrics_qrc_<ms>.txt，其次任意 txt（排除本工具产物）。"""
    qrc = []
    other = []
    for name in _list_files(proj):
        full = os.path.join(proj, name)
        if not os.path.isfile(full) or not name.lower().endswith(".txt"):
            continue
        if name in (EXPORT_NAME, RAW_NAME):
            continue
        if name.startswith(DRAFT_PREFIX) and lyrics_format.parse_lyrics_ms(name) is not None:
            qrc.append(name)
        else:
            other.append(name)
    if qrc:
        # 名字里带首字毫秒，按毫秒排序更接近时间顺序
        qrc.sort(key=lambda n: lyrics_format.parse_lyrics_ms(n) or 0)
        return os.path.join(proj, qrc[0])
    if other:
        return os.path.join(proj, other[0])
    return None


# ---------------------------------------------------------------- 初稿解析


def _split_content(text: str) -> str:
    """去掉 <QrcInfos> 壳，只留 LyricContent 里面那段。"""
    m = _CONTENT_RE.search(text or "")
    return m.group(1) if m else (text or "")


def parse_lyrics_text(text: str, title_fallback: str = "") -> dict:
    """解析 QRC 兼容 txt。没有带时间的行 → 视为纯文本（lines 空 + raw_text）。"""
    content = _split_content(text)
    meta = {"title": title_fallback, "artist": "", "offset_ms": 0}
    lines = []
    plain_rows = []

    for raw in content.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        s = raw.strip()
        if not s:
            continue
        hm = _HEAD_RE.match(s)
        if hm:
            key, val = hm.group(1), hm.group(2)
            if key == "ti":
                meta["title"] = val
            elif key == "ar":
                meta["artist"] = val
            elif key == "al":
                meta["album"] = val
            elif key == "offset":
                meta["offset_ms"] = _as_int(val)
            continue
        lm = _LINE_RE.match(s)
        if lm:
            start = int(lm.group(1))
            body = lm.group(3)
            words = []
            for wm in _WORD_RE.finditer(body):
                ch = wm.group(1).strip()
                if not ch:
                    continue
                ws = int(wm.group(2))
                wd = int(wm.group(3))
                words.append({"char": ch, "start_ms": ws, "end_ms": ws + wd})
            if words:
                end = words[-1]["end_ms"]
            else:
                end = start + int(lm.group(2))
            text_line = "".join(w["char"] for w in words) or body.strip()
            lines.append(
                {"start_ms": start, "end_ms": end, "text": text_line, "words": words}
            )
            continue
        if s.startswith("<"):
            continue
        plain_rows.append(s)

    if not lines:
        return {
            "version": 1,
            "meta": {
                "title": meta["title"],
                "artist": meta["artist"],
                "offset_ms": meta["offset_ms"],
                "updated_at": now_iso(),
            },
            "lines": [],
            "raw_text": "\n".join(plain_rows),
        }

    meta["updated_at"] = now_iso()
    return {"version": 1, "meta": meta, "lines": lines}


# ---------------------------------------------------------------- 规范化 / 读写


def normalize(doc: dict) -> dict:
    """规范化：毫秒取整、行 end 重算为末字 end、补齐 text，写 updated_at。"""
    meta_in = (doc or {}).get("meta") or {}
    meta = {
        "title": str(meta_in.get("title") or ""),
        "artist": str(meta_in.get("artist") or ""),
        "offset_ms": _as_int(meta_in.get("offset_ms")),
        "updated_at": now_iso(),
    }
    album = meta_in.get("album")
    if album not in (None, ""):
        meta["album"] = str(album)

    out_lines = []
    for ln in (doc or {}).get("lines") or []:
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
            if not text_line:
                text_line = "".join(w["char"] for w in words)
        out_lines.append(
            {"start_ms": start, "end_ms": end, "text": text_line, "words": words}
        )

    return {"version": 1, "meta": meta, "lines": out_lines}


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
    """取项目歌词：有 lyrics.json 用 json，否则从初稿解析（不落盘）。"""
    jp = os.path.join(proj, JSON_NAME)
    if os.path.isfile(jp):
        return read_json_doc(jp)
    draft = find_lyric_draft(proj)
    if draft:
        with open(draft, "rb") as fh:
            text = fh.read().decode("utf-8-sig")
        return parse_lyrics_text(text, title_fallback=pid)
    return {"version": 1,
            "meta": {"title": pid, "artist": "", "offset_ms": 0, "updated_at": now_iso()},
            "lines": [],
            "raw_text": ""}


# ---------------------------------------------------------------- 初稿读写（批 2）

_BOM = b"\xef\xbb\xbf"


def draft_snapshot(path: str) -> dict:
    """初稿文件快照：`{name, text, hash(sha1 hex), mtime_ns}`（方案 §6）。

    hash 取**原始字节**（含 BOM）的 sha1；text 按 utf-8-sig 解码（去 BOM）。
    """
    with open(path, "rb") as fh:
        raw = fh.read()
    st = os.stat(path)
    return {
        "name": os.path.basename(path),
        "text": raw.decode("utf-8-sig"),
        "hash": hashlib.sha1(raw).hexdigest(),
        "mtime_ns": st.st_mtime_ns,
    }


def sync_draft(proj: str, doc: dict) -> dict:
    """把歌词模型写回初稿 txt（同时同步 lyrics.json），返回写盘后的快照。

    - 写回文本 = `lyrics_format.lyrics_to_qrc(normalize(doc))`，**编码/换行跟随源文件**
      （源带 BOM 则保留 BOM；源为 CRLF 则写 CRLF）；
    - 首次写回前把原文拷贝为 `<初稿文件名>.backup`，已存在永不覆盖；
    - 无初稿 -> FileNotFoundError（路由翻成 409）。
    """
    draft = find_lyric_draft(proj)
    if not draft:
        raise FileNotFoundError("工程内无初稿 txt，无法写回")
    with open(draft, "rb") as fh:
        raw = fh.read()
    has_bom = raw.startswith(_BOM)
    has_crlf = b"\r\n" in raw

    norm = normalize(doc)                       # 序列化失败要在动磁盘前抛出来
    text = lyrics_format.lyrics_to_qrc(norm)
    if has_crlf:
        text = text.replace("\n", "\r\n")
    data = (_BOM if has_bom else b"") + text.encode("utf-8")

    backup = draft + BACKUP_SUFFIX
    if not os.path.exists(backup):
        _atomic_write(backup, raw)              # 只建一次：已存在永不覆盖
    _atomic_write(draft, data)
    write_json_doc(os.path.join(proj, JSON_NAME), doc)
    return draft_snapshot(draft)


# ---------------------------------------------------------------- 导入均分


def import_plain_text(text: str, duration_ms: int) -> dict:
    """纯文本按非空行均分到 duration_ms，行内再按字数均分。

    口径与 Lab 的 build_timeline 一致：`start=round(i*span)`、`end=round((i+1)*span)`。
    """
    dur = int(duration_ms)
    if dur <= 0:
        raise ValueError("duration_ms 必须大于 0（先探测音频时长）")

    rows = [r.strip() for r in (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")]
    rows = [r for r in rows if r]
    if not rows:
        raise ValueError("没有可用的歌词行")

    span = dur / float(len(rows))
    lines = []
    for i, row in enumerate(rows):
        start = int(round(i * span))
        end = int(round((i + 1) * span))
        chars = [c for c in row if not c.isspace()]
        words = []
        if chars:
            wspan = (end - start) / float(len(chars))
            for k, ch in enumerate(chars):
                ws = start + int(round(k * wspan))
                we = start + int(round((k + 1) * wspan))
                words.append({"char": ch, "start_ms": ws, "end_ms": we})
            end = words[-1]["end_ms"]
        lines.append({"start_ms": start, "end_ms": end, "text": row, "words": words})

    return {
        "version": 1,
        "meta": {"title": "", "artist": "", "offset_ms": 0, "updated_at": now_iso()},
        "lines": lines,
    }


# ---------------------------------------------------------------- 导出


def export_qrc(doc: dict) -> str:
    """lyrics.json -> QRC 文本（统一走 lyrics_format，别自己拼）。"""
    return lyrics_format.lyrics_to_qrc(doc)


def export_filename(doc: dict) -> str:
    """下载文件名：`lyrics_qrc_<首字ms>.txt`（与 Lab 交付物口径一致）。"""
    first = None
    for ln in doc.get("lines") or []:
        words = ln.get("words") or []
        if words:
            first = _as_int(words[0].get("start_ms"))
            break
        if ln.get("start_ms") is not None:
            first = _as_int(ln.get("start_ms"))
            break
    return lyrics_format.lyrics_filename(first or 0)


def write_export(proj: str, text: str) -> tuple:
    """写 lyrics.txt；若已有内容且与新内容不同，先备份为 lyrics.txt.bak。"""
    target = os.path.join(proj, EXPORT_NAME)
    data = text.encode("utf-8")
    backup = None
    if os.path.isfile(target):
        with open(target, "rb") as fh:
            old = fh.read()
        if old != data:
            backup = target + ".bak"
            with open(backup, "wb") as fh:
                fh.write(old)
    _atomic_write(target, data)
    return target, backup


# ---------------------------------------------------------------- 项目扫描


def list_projects(data_dir: str) -> list:
    """扫描 data_dir 下每个子目录。duration_ms 探测失败给 None，不阻塞列表。"""
    root = os.path.realpath(data_dir)
    out = []
    for ent in sorted(os.scandir(root), key=lambda e: e.name):
        if not ent.is_dir() or ent.name.startswith("."):
            continue
        proj = ent.path
        video = find_video(proj)
        info = {"duration_ms": None, "audio": 0, "video": 0}
        if video:
            try:
                info = audio.probe_info(video)
            except (OSError, RuntimeError):
                pass

        draft = find_lyric_draft(proj)
        jp = os.path.join(proj, JSON_NAME)
        has_json = os.path.isfile(jp)
        line_count = 0
        if has_json:
            try:
                line_count = len(read_json_doc(jp).get("lines") or [])
            except (OSError, ValueError):
                line_count = 0
        elif draft:
            try:
                with open(draft, "rb") as fh:
                    line_count = len(parse_lyrics_text(fh.read().decode("utf-8-sig")).get("lines") or [])
            except (OSError, ValueError):
                line_count = 0

        n_tracks = min(int(info.get("audio") or 0), len(TRACK_LABELS))
        out.append(
            {
                "id": ent.name,
                "name": ent.name,
                "video": os.path.basename(video) if video else None,
                "tracks": [{"index": i, "label": TRACK_LABELS[i]} for i in range(n_tracks)],
                "lyric_file": os.path.basename(draft) if draft else None,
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
