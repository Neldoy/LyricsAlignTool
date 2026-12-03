# -*- coding: utf-8 -*-
"""lyrics.json v2 文档：规范化、原子读写、交付 QRC 生成与导出。

文档结构见 docs/DESIGN.md §3；`read_json_doc` 从 common 再导出，
保持 `lyrics_doc.read_json_doc` 这一历史入口可用。
"""

from __future__ import annotations

import os
import re

import common
import lyrics_format
import storage
from common import read_json_doc  # noqa: F401  （再导出）

PLACEHOLDER_CHAR = "？"                                # 预处理合成的占位字（不是 ASR 文本）


# ---------------------------------------------------------------- 规范化 / 读写


def _opt_ms(value):
    """可空毫秒：None 保持 None，其余取整并 clamp 到 >=0。"""
    if value is None:
        return None
    return max(0, common.as_int(value))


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
    """规范化 v2 文档：毫秒取整、行 start/end 重算为首字/末字、text 由 words 重算，
    补齐扩展字段、album/source 与 updated_at。"""
    doc = doc or {}
    meta_in = doc.get("meta") or {}
    meta = {
        "title": str(meta_in.get("title") or ""),
        "artist": str(meta_in.get("artist") or ""),
        "album": str(meta_in.get("album") or "未知专辑"),
        "offset_ms": common.as_int(meta_in.get("offset_ms")),
        "source": str(meta_in.get("source") or "ocr+asr"),
        "updated_at": common.now_iso(),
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
            ws = max(0, common.as_int(w.get("start_ms")))
            we = max(0, common.as_int(w.get("end_ms")))
            words.append({"char": ch, "start_ms": ws, "end_ms": we})

        start = max(0, common.as_int(ln.get("start_ms")))
        end = max(0, common.as_int(ln.get("end_ms")))
        text_line = str(ln.get("text") or "")
        if words:
            start = words[0]["start_ms"]        # 行 start = 首字 start（契约）
            end = words[-1]["end_ms"]           # 行 end = 末字 end（契约）
            text_line = "".join(w["char"] for w in words)  # v2：text 恒由 words 重算
        out = {"start_ms": start, "end_ms": end, "text": text_line, "words": words}
        out.update(_line_ext(ln))
        out_lines.append(out)

    return {"version": 2, "meta": meta, "lines": out_lines}


def write_json_doc(path: str, doc: dict) -> dict:
    """规范化 + 原子写，返回实际落盘的（规范化后的）结构。"""
    norm = normalize(doc)
    common.atomic_write(path, common.json_bytes(norm))
    return norm


def load_lyrics(proj: str, pid: str) -> dict:
    """取项目歌词：有 lyrics.json 用 json（v1 读入后按 v2 规范化，不落盘），
    否则返回空 v2 文档。"""
    jp = os.path.join(proj, storage.JSON_NAME)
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
            "source": "ocr+asr", "updated_at": common.now_iso(),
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
                return max(0, common.as_int(word.get("start_ms")))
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
    for name in storage.list_files(proj):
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
    norm = write_json_doc(os.path.join(proj, storage.JSON_NAME), doc)
    base = _qrc_base((norm.get("meta") or {}).get("ocr_filename"))
    name = qrc_filename(norm)
    path = storage.safe_join(proj, name)
    common.atomic_write(path, qrc_text(norm).encode("utf-8"))
    _remove_old_generated_qrc(proj, base, name)
    return {"doc": norm, "qrc_name": name, "first_ms": first_token_ms(norm)}


def read_or_write_qrc(proj: str, doc: dict) -> tuple:
    """导出用：优先读磁盘当前交付 QRC，不存在则用 json 现场生成并写盘。"""
    name = qrc_filename(doc)
    path = storage.safe_join(proj, name)
    if os.path.isfile(path):
        with open(path, "rb") as fh:
            return name, fh.read().decode("utf-8-sig")
    text = qrc_text(normalize(doc))             # 与 §3.3 一致：始终先 normalize
    common.atomic_write(path, text.encode("utf-8"))
    return name, text
