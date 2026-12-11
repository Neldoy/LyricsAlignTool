# -*- coding: utf-8 -*-
"""已校对歌词文本导入：QRC / 工具文本 -> v2 文档（不做预处理）。

与 `lyrics_preprocess` 的分工：
- `lyrics_preprocess` 服务 `[字幕]`+`[语音]` 对比文件，做 OCR 分句、ASR 落位、
  一键匹配与 aligned 替换；
- 本模块服务"人已经校对过一轮"的数据（QRC 文件，或只含 `[语音]` 行的工具文本），
  逐字时间与行窗口**原样保留**，只做语法解析，绝不改写时间。

QRC 适配层只有三件事：拆 `<QrcInfos>` 壳、按 `^[开始ms,时长ms]` 筛数据行、
给数据行前置 `[语音] `。头行（`[ti:]` 等）与壳标签一律忽略。

本模块只做纯函数（无 I/O、无网络），语法正则复用 `lyrics_preprocess`，避免两套
正则漂移。数据模型见 docs/DESIGN.md §1.2。
"""

from __future__ import annotations

import math
import os
import re

import common
from lyrics_preprocess import _TOKEN_RE, _VOICE_RE  # noqa: PLC2701 语法唯一来源

# `<Lyric_1 LyricType="1" LyricContent="…\n"/>`：属性值里允许换行，止于 `"` + 可选空白 + `/>`
# 已知上限：属性值里出现未转义的双引号会被截断（本工具导出的 QRC 不会出现）。
_QRC_SHELL_RE = re.compile(r"LyricContent\s*=\s*\"(.*?)\"\s*/>", re.S)
# 数据行：`[开始ms,时长ms]字(开始ms,时长ms)…`
_DATA_ROW_RE = re.compile(r"^\[(\d+),(\d+)\](.*)$")
# 允许被忽略的行：壳标签（`<Lyric_1 …>`）、壳尾（`"/>`）、头行（`[ti:…]` / `[offset:…]`）。
# 其余非空行一律报错：丢掉没带 [s,d] 前缀的歌词行等于静默丢内容。
_SHELL_TAG_RE = re.compile(r"^<")
_SHELL_TAIL_RE = re.compile(r'^"\s*/?>$')
_HEAD_LINE_RE = re.compile(r"^\[[A-Za-z][A-Za-z0-9_]*:.*\]$")


def _lines(text: str) -> list:
    return text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n").split("\n")


def _clamp_end(start: int, dur: int) -> int:
    return start + dur if dur >= 0 else start


def _split_shell(text: str) -> tuple:
    """-> `(正文, 正文首行在文件里的行号)`；没有壳时正文就是全文、行号从 1 开始。

    行号用于报错：带壳 QRC 的 `LyricContent` 可能从文件第 4 行开始，直接数正文行
    会让用户按错误行号去改壳标签。
    """
    if "<QrcInfos" not in text:
        return text, 1
    m = _QRC_SHELL_RE.search(text)
    if m is None:
        raise ValueError("QRC 文件里找不到 LyricContent 内容")
    return m.group(1), text.count("\n", 0, m.start(1)) + 1


def unwrap_qrc(text: str) -> str:
    """剥 `<QrcInfos>` 壳，只留 `LyricContent` 属性值；没有壳时原样返回。"""
    return _split_shell(text)[0]


def qrc_to_voice_lines(text: str) -> tuple:
    """-> `(只含 [语音] 行的工具文本, 每行对应的文件行号)`。

    空行、壳标签、`[xx:…]` 头行忽略；其余非空行必须是 `[开始ms,时长ms]` 数据行，
    否则报错（带真实文件行号）——复核场景不许静默丢歌词。
    """
    rows: list = []
    source_lines: list = []
    body, first = _split_shell(text)
    for idx, raw in enumerate(_lines(body)):
        s = raw.strip()
        if not s:
            continue
        if _DATA_ROW_RE.match(s):
            rows.append("[语音] " + s)
            source_lines.append(first + idx)
        elif _SHELL_TAG_RE.match(s) or _SHELL_TAIL_RE.match(s) or _HEAD_LINE_RE.match(s):
            continue
        else:
            raise ValueError(
                f"第 {first + idx} 行不是 QRC 数据行"
                f"（既不是头行，也不是 [开始ms,时长ms] 开头）：{s[:40]}"
            )
    if not rows:
        raise ValueError("没有可识别的 QRC 数据行")
    return "\n".join(rows), source_lines


def qrc_to_voice_text(text: str) -> str:
    """`(只含 [语音] 行的工具文本)`；行号映射见 `qrc_to_voice_lines`。"""
    return qrc_to_voice_lines(text)[0]


def split_evenly(chars: list, start: int, end: int) -> list:
    """在 `[start,end]` 内把字均分（与前端 model.js 的 splitEvenly 同口径：
    边界四舍五入、相邻至少差 1ms、首尾严格贴边）。"""
    n = len(chars)
    bounds = [start]
    for i in range(1, n):
        # JS `Math.round` 是 half-up，Python 的 round 是 banker's，这里显式取 half-up
        b = math.floor(start + (end - start) * i / n + 0.5)
        bounds.append(max(b, bounds[-1] + 1))
    return [
        {"char": chars[k], "start_ms": bounds[k],
         "end_ms": end if k == n - 1 else bounds[k + 1]}
        for k in range(n)
    ]


def parse_voice_text(text: str, source_lines=None) -> tuple:
    """工具文本 -> `(v2 lines, 字数)`；行序 = 文件顺序。

    `source_lines` 可选：每行的真实文件行号（QRC 适配层传入），只用于报错定位。

    - `win_start_ms/win_end_ms` 取 `[语音]` 括号（派生显示字段，导出不读、不参与判据；前端保存时会按首末字重算）；
    - 没有逐字标注的行在窗口内均分（不放字块的话前端加载会整行丢弃）；
    - 任何语法问题都带行号抛 ValueError，不静默丢字、不改写时间。
    """
    lines = []
    words_total = 0
    row_index = -1
    for no, raw in enumerate(_lines(text), 1):
        s = raw.strip()
        if not s:
            continue
        row_index += 1
        if source_lines is not None and row_index < len(source_lines):
            no = source_lines[row_index]
        m = _VOICE_RE.match(s)
        if m is None:
            raise ValueError(f"第 {no} 行不是 [语音] 行：{s[:40]}")
        start = int(m.group(1))
        dur = int(m.group(2))
        body = m.group(3)
        end = _clamp_end(start, dur)
        if start > common.MAX_MS or end > common.MAX_MS:
            raise ValueError(f"第 {no} 行时间超出上限（{common.MAX_MS}ms）：{s[:40]}")

        words = []
        for raw_ch, ws, wd in _TOKEN_RE.findall(body):
            # 与前端 parsePreWords 同口径：正文两侧空白只是排版（trim 掉），
            # 但"整段都是空白"是合法的空白 token（预处理链路会原样保留），
            # 只有 char 组真的是空串才是笔误。
            ch = raw_ch.strip()
            if not ch:
                if raw_ch == "":
                    raise ValueError(f"第 {no} 行有空标注：({ws},{wd})")
                ch = raw_ch
            ws = int(ws)
            wd = int(wd)
            we = _clamp_end(ws, wd)
            if ws > common.MAX_MS or we > common.MAX_MS:
                raise ValueError(
                    f"第 {no} 行字时间超出上限（{common.MAX_MS}ms）：{ch}({ws},{wd})"
                )
            words.append({"char": ch, "start_ms": ws, "end_ms": we})

        leftover = _TOKEN_RE.sub("", body)
        if words and leftover.strip():
            raise ValueError(
                f"第 {no} 行有非 字(开始ms,时长ms) 的内容：{leftover.strip()[:24]}"
            )
        if leftover.strip() and ("(" in leftover or ")" in leftover):
            raise ValueError(
                f"第 {no} 行有残破的字标注：{leftover.strip()[:24]}"
            )

        if words:
            text_line = "".join(w["char"] for w in words)
            line_start = words[0]["start_ms"]
            line_end = words[-1]["end_ms"]
            words_total += len(words)
        else:
            # 整行只有文本、没有逐字标注（QRC 合法写法）：在行窗口内均分
            chars = [c for c in leftover if not c.isspace()]
            if not chars:
                raise ValueError(f"第 {no} 行 [语音] 行没有任何字")
            if end - start < len(chars):
                raise ValueError(
                    f"第 {no} 行窗口 {start}..{end} 放不下 {len(chars)} 个字"
                    "（每字至少 1ms）"
                )
            words = split_evenly(chars, start, end)
            text_line = "".join(chars)
            line_start, line_end = start, end
            words_total += len(words)

        lines.append({
            "start_ms": line_start,
            "end_ms": line_end,
            "text": text_line,
            "words": words,
            "ocr_text": "",            # 已校对数据没有 OCR 对照，文本区只出 [语音] 行
            "asr_raw_text": text_line,
            "ocr_start_ms": None,
            "ocr_end_ms": None,
            "kind": "qrc",
            "aligned": True,
            "flags": [],
            "win_start_ms": start,
            "win_end_ms": max(start, end),
        })

    if not lines:
        raise ValueError("没有 [语音] 行")
    return lines, words_total


def import_qrc(text: str, filename: str = "") -> tuple:
    """QRC / 裸数据行文本 -> `(v2 文档, 统计)`。meta.source 标记为 `qrc`。"""
    voice, source_lines = qrc_to_voice_lines(text)
    lines, words = parse_voice_text(voice, source_lines)
    doc = {
        "version": 2,
        "meta": {
            "title": "",
            "artist": "",
            "album": "未知专辑",
            "offset_ms": 0,
            "source": "qrc",
            "ocr_filename": os.path.basename(str(filename or "")),
            "updated_at": common.now_iso(),
        },
        "lines": lines,
    }
    return doc, {"lines": len(lines), "words": words}
