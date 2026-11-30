"""歌词文本格式：QRC 兼容变体拼装（文档 05 §1.2，D34）。

两个生产者共用同一套实现，避免"同一格式两个生产者"漂移：
- `providers/doubao_lyrics.py`：豆包 ASR 原始响应 -> QRC 文本（照搬
  AI_QRC_Generator `convert_to_qrc.__convert_to_qrc_format` 的取舍口径）；
- `api/lyrics.py`：校对台 `lyrics.json`（文档 05 §1.1）-> QRC 文本。

与原仓库保持字节口径一致：**带 `<QrcInfos>` 壳**（D34），供后续照搬其歌词
解析模块直接消费；消费端按行正则 `\\[(\\d+),(\\d+)\\](.*)` 取数据行，标签行
与 `[ti:]` 等头行天然被跳过。

本模块只做纯函数（无 I/O、无网络），便于单测与 CLI 复用。
"""

from __future__ import annotations

import re
from dataclasses import dataclass

# 歌词交付物文件名：lyrics_qrc_<首字ms>.txt（D34）
LYRICS_PREFIX = "lyrics_qrc_"
LYRICS_SUFFIX = ".txt"
LYRICS_GLOB = f"{LYRICS_PREFIX}*{LYRICS_SUFFIX}"
_RESPONSE_NAME = "response.json"

# QRC 头（照搬原仓库：[by:] 空、[offset:0] 固定）
_BY = ""
_OFFSET = 0


def lyrics_filename(ms: int) -> str:
    """交付物文件名：`lyrics_qrc_<首字ms>.txt`。"""
    return f"{LYRICS_PREFIX}{int(ms)}{LYRICS_SUFFIX}"


def parse_lyrics_ms(name: str) -> int | None:
    """从文件名解析首字毫秒；不符合命名规则返回 None。"""
    m = re.fullmatch(
        re.escape(LYRICS_PREFIX) + r"(\d+)" + re.escape(LYRICS_SUFFIX), name
    )
    return int(m.group(1)) if m else None


def response_name() -> str:
    """豆包原始响应文件名（固定名，排查用，不打包）。"""
    return _RESPONSE_NAME


def _as_int(value: object) -> int:
    try:
        return int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return 0


@dataclass(frozen=True)
class QrcLine:
    """一行歌词：行起始/时长 + 逐字 (字, 起, 时长)。"""

    start_ms: int
    dur_ms: int
    words: tuple[tuple[str, int, int], ...]


def caption_lines(result: dict) -> list[QrcLine]:
    """豆包响应 -> QRC 数据行（照搬原仓库的取舍与清洗规则）。

    沿用原仓库口径：句子时长 <= 0 跳过；空字/负时长字跳过；句首英文小写转大写；
    清洗后没有可用字的句子整行丢弃。
    """
    lines: list[QrcLine] = []
    for utt in result.get("utterances") or []:
        if not isinstance(utt, dict):
            continue
        start = _as_int(utt.get("start_time"))
        dur = _as_int(utt.get("end_time")) - start
        if dur <= 0:
            continue
        words: list[tuple[str, int, int]] = []
        for idx, word in enumerate(utt.get("words") or []):
            if not isinstance(word, dict):
                continue
            text = str(word.get("text") or "")
            ws = _as_int(word.get("start_time"))
            wd = _as_int(word.get("end_time")) - ws
            if not text or wd < 0:
                continue
            if idx == 0 and text[0].isalpha() and text[0].islower():
                text = text[0].upper() + text[1:]
            words.append((text, ws, wd))
        if words:
            lines.append(QrcLine(start, dur, tuple(words)))
    return lines


def qrc_wrap(content: str, duration_ms: int) -> str:
    """加 XML 壳；`SaveTime` 为总时长秒数（向下取整），与原仓库逐字节一致。"""
    save_time = max(0, int(duration_ms) // 1000)
    return (
        "<QrcInfos>\n"
        f'<QrcHeadInfo SaveTime="{save_time}" Version="100"/>\n'
        '<LyricInfo LyricCount="1">\n'
        f'<Lyric_1 LyricType="1" LyricContent="{content}\n'
        '"/>\n'
        "</LyricInfo>\n"
        "</QrcInfos>"
    )


def _head(title: str, artist: str, album: str, offset: int = _OFFSET) -> list[str]:
    return [
        f"[ti:{title}]",
        f"[ar:{artist}]",
        f"[al:{album}]",
        f"[by:{_BY}]",
        f"[offset:{int(offset)}]",
    ]


def _body(lines: list[QrcLine]) -> list[str]:
    return [
        f"[{line.start_ms},{line.dur_ms}]"
        + "".join(f"{text}({start},{dur})" for text, start, dur in line.words)
        for line in lines
    ]


def caption_to_qrc(result: dict, title: str, artist: str, album: str) -> str:
    """豆包响应 -> 完整 QRC 文本（带壳，交付物内容）。"""
    duration_ms = int(float(result.get("duration") or 0) * 1000)
    content = "\n".join(_head(title, artist, album) + _body(caption_lines(result)))
    return qrc_wrap(content, duration_ms)


def first_char_ms(result: dict) -> int:
    """歌词首个字的起始毫秒（= 文件名后缀）；无可用行时回退首个句子起点。"""
    lines = caption_lines(result)
    if lines and lines[0].words:
        return int(lines[0].words[0][1])
    for utt in result.get("utterances") or []:
        if isinstance(utt, dict):
            return _as_int(utt.get("start_time"))
    return 0


def lyrics_to_qrc(ly: dict) -> str:
    """校对台 `lyrics.json`（文档 05 §1.1）-> QRC 文本（同一格式与壳）。

    没有逐字数据的行退化为 `[start,dur]行文本`（与校对台旧导出口径一致）。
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
