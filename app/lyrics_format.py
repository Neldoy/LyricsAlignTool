# -*- coding: utf-8 -*-
"""歌词文本格式：QRC 兼容变体拼装。

校对台的 v2 `lyrics.json` -> QRC 文本（带 `<QrcInfos>` 壳，供 QRC 消费端按
行正则 `\\[(\\d+),(\\d+)\\](.*)` 取数据行，标签行与 `[ti:]` 等头行天然跳过）。

本模块只做纯函数（无 I/O、无网络），便于单测与 CLI 复用。
"""

from __future__ import annotations

# QRC 头（[by:] 空、[offset] 由文档 meta 决定）
_BY = ""


def _as_int(value: object) -> int:
    try:
        return int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError, OverflowError):
        return 0


def qrc_wrap(content: str, duration_ms: int) -> str:
    """加 XML 壳；`SaveTime` 为总时长秒数（毫秒转秒向上取整，绝不短于内容）。"""
    save_time = max(0, int(duration_ms + 999) // 1000)
    return (
        "<QrcInfos>\n"
        f'<QrcHeadInfo SaveTime="{save_time}" Version="100"/>\n'
        '<LyricInfo LyricCount="1">\n'
        f'<Lyric_1 LyricType="1" LyricContent="{content}\n'
        '"/>\n'
        "</LyricInfo>\n"
        "</QrcInfos>"
    )


def _head(title: str, artist: str, album: str, offset: int = 0) -> list[str]:
    return [
        f"[ti:{title}]",
        f"[ar:{artist}]",
        f"[al:{album}]",
        f"[by:{_BY}]",
        f"[offset:{int(offset)}]",
    ]


def lyrics_to_qrc(ly: dict) -> str:
    """校对台 `lyrics.json` -> QRC 文本（同一格式与壳）。

    没有逐字数据的行退化为 `[start,dur]行文本`。
    """
    meta = ly.get("meta") or {}
    rows: list[str] = []
    end_max = 0
    for line in ly.get("lines") or []:
        start = _as_int(line.get("start_ms"))
        end = _as_int(line.get("end_ms"))
        dur = max(0, end - start)
        end_max = max(end_max, end)
        parts = [
            f"{w.get('char', '')}({_as_int(w.get('start_ms'))},"
            f"{max(0, _as_int(w.get('end_ms')) - _as_int(w.get('start_ms')))})"
            for w in (line.get("words") or [])
        ]
        if not parts:
            parts = [str(line.get("text", ""))]
        rows.append(f"[{start},{dur}]" + "".join(parts))
    content = "\n".join(
        _head(
            str(meta.get("title", "")),
            str(meta.get("artist", "")),
            str(meta.get("album") or "未知专辑"),
            offset=_as_int(meta.get("offset_ms")),
        )
        + rows
    )
    return qrc_wrap(content, end_max)
