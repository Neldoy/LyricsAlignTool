# -*- coding: utf-8 -*-
"""通用 I/O 与数值工具：整数规整、时间戳、JSON 原子读写。

storage（项目扫描）与 lyrics_doc（v2 文档）共用这里的 JSON 读取，
避免两者互相依赖形成循环。
"""

from __future__ import annotations

import json
import os
import tempfile
from datetime import datetime

# 时间上限（约 24.8 天）：与前端 pre_text.js 的 MAX_MS 一致。超过就是脏数据，
# 导入/规范化直接拒绝或夹住，避免落盘一个之后永远存不回去的工程。
MAX_MS = 0x7FFFFFFF


def as_int(value, default: int = 0) -> int:
    try:
        return int(round(float(value)))
    except (TypeError, ValueError, OverflowError):
        # 超长整数/Infinity 转 float 会溢出；不能让脏 JSON 把整个接口打成 500
        return default


def now_iso() -> str:
    return datetime.now().replace(microsecond=0).isoformat()


def json_bytes(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False, indent=2).encode("utf-8")


def atomic_write(path: str, data: bytes) -> None:
    """先写同目录临时文件再 os.replace，避免写一半断电留下坏 json。

    临时名用 mkstemp 唯一化：服务是 threaded，同一路径的并发保存若共用
    `path + ".tmp"` 会互相截断。任何异常都清掉临时文件再抛出。
    """
    parent = os.path.dirname(path) or "."
    os.makedirs(parent, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=os.path.basename(path) + ".", suffix=".tmp", dir=parent)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_json_doc(path: str) -> dict:
    with open(path, "rb") as fh:
        doc = json.loads(fh.read().decode("utf-8-sig"))
    if not isinstance(doc, dict):
        raise ValueError("lyrics.json 结构不对（顶层必须是对象）")
    return doc
