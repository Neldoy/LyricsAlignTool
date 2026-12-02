# -*- coding: utf-8 -*-
"""通用 I/O 与数值工具：整数规整、时间戳、JSON 原子读写。

storage（项目扫描）与 lyrics_doc（v2 文档）共用这里的 JSON 读取，
避免两者互相依赖形成循环。
"""

from __future__ import annotations

import json
import os
from datetime import datetime


def as_int(value, default: int = 0) -> int:
    try:
        return int(round(float(value)))
    except (TypeError, ValueError):
        return default


def now_iso() -> str:
    return datetime.now().replace(microsecond=0).isoformat()


def json_bytes(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False, indent=2).encode("utf-8")


def atomic_write(path: str, data: bytes) -> None:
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


def read_json_doc(path: str) -> dict:
    with open(path, "rb") as fh:
        doc = json.loads(fh.read().decode("utf-8-sig"))
    if not isinstance(doc, dict):
        raise ValueError("lyrics.json 结构不对（顶层必须是对象）")
    return doc
