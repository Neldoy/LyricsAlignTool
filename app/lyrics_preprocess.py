# -*- coding: utf-8 -*-
"""歌词预处理：OCR 分句 + ASR token 落位（纯函数，无 I/O）。

算法口径唯一参照 ``docs/预处理-OCR分句与ASR落位.md``；数据模型见
``docs/预处理流程与前端展示方案.md`` §3.2。

本模块只做内存计算，不读写文件、不访问网络；仅用标准库。空文本 token
通过 ``logging`` 记日志。

时间与区间约定：

- 单位毫秒；OCR 窗按左闭右开 ``[start, end)`` 判定 token.start 是否落窗。
- ``end = start + dur``；若 ``dur < 0`` 则 clamp 为 ``end = start``，
  token 与 OCR 窗都做该保护。
- 成行后执行算法文档 §3 的**行内一键匹配**：前 n-1 个字的
  ``end = max(start+1, 下一字 start)``；每行末字保留 ASR 原 ``end``；
  单字占位行（``？``）自然不变。字区间按左闭右开 ``[start, end)``，
  相邻字允许首尾相接（前字 end == 后字 start）。
- 除 aligned 行（§2.5）的同字数文本替换外，不改写任何 ASR 文本。

公开入口::

    preprocess_text(text, title="") -> (lyrics_doc_v2, stats)
"""

from __future__ import annotations

import bisect
import logging
import re
from dataclasses import dataclass, field
from datetime import datetime

import common

logger = logging.getLogger(__name__)
MAX_MS = common.MAX_MS

LEAD_IN_MS = 1000
NEAR_MS = 1000
ALIGN_MS = 600

PLACEHOLDER = "？"

# 只认这两种行；标记行（如「[字幕] OCR 未识别到有效字幕」）不匹配，自动跳过。
# 允许行首缩进（手工整理/复制来的文件常见），与前端 parsePreText 的 trim 口径一致。
_SUBTITLE_RE = re.compile(r"^\s*\[字幕\]\s*\[(\d+),(\d+)\](.*)$")
_VOICE_RE = re.compile(r"^\s*\[语音\]\s*\[(\d+),(\d+)\](.*)$")
# ASR token：文本(start,dur)。空文本 token 的文本部分为空串。
_TOKEN_RE = re.compile(r"([^()]*)\((\d+),(-?\d+)\)")

# 全 CJK：扩展 A + 基本区 + 兼容表意区。仅用于字数比较与替换，不改变原文本。
_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")


@dataclass(slots=True)
class SubLine:
    """一条有效 [字幕] 行。text 为 OCR 原文（不做 strip 改写）。"""

    text: str
    start: int
    end: int


@dataclass(slots=True)
class Token:
    """一个 ASR 字/token；end 已保证 >= start。"""

    text: str
    start: int
    end: int


@dataclass(slots=True)
class Line:
    """一条输出行（OCR 行 / 无语音占位行 / 无字幕孤儿行）。"""

    start: int
    end: int
    words: list[Token]
    ocr_text: str
    asr_raw_text: str
    ocr_start: int | None
    ocr_end: int | None
    kind: str  # "ocr" / "placeholder" / "orphan"
    aligned: bool = False
    flags: list[str] = field(default_factory=list)


def _clamp_end(start: int, dur: int) -> int:
    return start + dur if dur >= 0 else start


def parse_comparison(text: str) -> tuple[list[SubLine], list[Token]]:
    """解析对比文件，返回 ``(有效字幕行, ASR token)``。

    - 只认 ``[字幕] [start,dur]文本`` 与 ``[语音] [start,dur]字(start,dur)...``。
    - 跳过空行与任何标记行；文本为空（或仅空白）的字幕行不算有效字幕。
    - OCR 行按 start 升序、token 按 start 升序（稳定排序）。
    - token 的 dur 为负时 clamp 为 ``end = start``。
    """
    subs: list[SubLine] = []
    tokens: list[Token] = []

    # 直接调纯函数时也可能带 BOM（服务端上传路径已用 utf-8-sig 剥过）
    for raw in text.lstrip("\ufeff").splitlines():
        if not raw.strip():
            continue
        m = _SUBTITLE_RE.match(raw)
        if m is not None:
            body = m.group(3)
            if not body.strip():
                continue  # 无文本，不是有效字幕
            start = int(m.group(1))
            end = _clamp_end(start, int(m.group(2)))
            if start > MAX_MS or end > MAX_MS:
                raise ValueError(f"[字幕] 时间超出上限（{MAX_MS}ms）：{raw[:60]}")
            subs.append(SubLine(body, start, end))
            continue
        m = _VOICE_RE.match(raw)
        if m is not None:
            # findall 直接给元组，比 finditer 少 5 万次 Match.group 调用（大文件导入可见）
            for text, start_s, dur_s in _TOKEN_RE.findall(m.group(3)):
                start = int(start_s)
                end = _clamp_end(start, int(dur_s))
                if start > MAX_MS or end > MAX_MS:
                    raise ValueError(f"[语音] 时间超出上限（{MAX_MS}ms）：{raw[:60]}")
                tokens.append(Token(text, start, end))

    subs.sort(key=lambda s: s.start)
    tokens.sort(key=lambda t: t.start)
    return subs, tokens


class _WindowIndex:
    """已排序字幕窗的二分索引，供 ``_classify`` 在 O(log S) 内找候选窗。

    原来的实现每个 token 都线性扫全部字幕窗，语料大时是 O(token × 窗)；
    这里预存 starts/ends、前缀最大 end 与按 end 排序的索引，逐 token 只做
    二分 + 少量回溯。语义与原线性实现逐项对齐（重叠最大、并列取更早的窗；
    前窗取结束最晚、同 end 取更早；后窗取开始最早）。

    复杂度：字幕窗基本不重叠时每 token O(log S)；若大量窗互相重叠，回溯可能
    退化为 O(S)（要做“重叠最大”本来就要看所有候选窗），属于数据形态的上限。
    """

    __slots__ = ("subs", "starts", "ends", "prefix_max_end", "end_order", "end_values")

    def __init__(self, subs: list[SubLine]):
        self.subs = subs
        self.starts = [s.start for s in subs]
        self.ends = [s.end for s in subs]
        pref = []
        cur = -1
        for end in self.ends:
            if end > cur:
                cur = end
            pref.append(cur)
        self.prefix_max_end = pref
        order = sorted(range(len(subs)), key=lambda i: (self.ends[i], i))
        self.end_order = order
        self.end_values = [self.ends[i] for i in order]

    def first_at(self, token: Token) -> int:
        """start 落窗 [start, end) 的窗；取重叠最大，并列取更早。"""
        i = bisect.bisect_right(self.starts, token.start) - 1
        best, best_ov = -1, -1
        while i >= 0 and self.prefix_max_end[i] > token.start:
            if self.ends[i] > token.start:
                ov = min(token.end, self.ends[i]) - token.start
                if ov > best_ov or (ov == best_ov and i < best):
                    best, best_ov = i, ov
            i -= 1
        return best

    def crossed(self, token: Token) -> int:
        """跨边界正重叠的窗；取重叠最大，并列取更早。"""
        i = bisect.bisect_left(self.starts, token.end) - 1
        best, best_ov = -1, 0
        while i >= 0 and self.prefix_max_end[i] > token.start:
            ov = min(token.end, self.ends[i]) - max(token.start, self.starts[i])
            if ov > best_ov or (ov == best_ov and ov > 0 and i < best):
                best, best_ov = i, ov
            i -= 1
        return best

    def previous(self, token: Token):
        """结束时间 <= token.start 且结束最晚的窗；同 end 取更早的窗。"""
        pos = bisect.bisect_right(self.end_values, token.start) - 1
        if pos < 0:
            return None
        end = self.end_values[pos]
        while pos > 0 and self.end_values[pos - 1] == end:
            pos -= 1
        return self.end_order[pos]

    def next(self, token: Token):
        """开始时间 >= token.start 的最早窗；同 start 取更早的窗。"""
        i = bisect.bisect_left(self.starts, token.start)
        return i if i < len(self.starts) else None


def _classify(token: Token, subs: list[SubLine], index: _WindowIndex | None = None) -> tuple[str, object]:
    """按 §2.2 的顺序把 token 落位，命中即停。

    返回 ``("win", 窗索引)`` 或 ``("gap", (前窗索引, 后窗索引))``；
    gap 两端缺失时为 None。
    """
    index = index or _WindowIndex(subs)

    # 1. start 落窗 [start, end)；多个窗命中取重叠最大，并列取更早的窗。
    hit = index.first_at(token)
    if hit >= 0:
        return "win", hit

    # 2. 跨边界正重叠；取重叠最大，并列取更早的窗。
    hit = index.crossed(token)
    if hit >= 0:
        return "win", hit

    # 3. 窗间取更近：完全相等归后窗；片头/片尾按单侧距离。
    prev_i = index.previous(token)
    next_i = index.next(token)

    d_prev = token.start - subs[prev_i].end if prev_i is not None else None
    d_next = subs[next_i].start - token.start if next_i is not None else None

    if d_prev is not None and d_next is not None:
        if min(d_prev, d_next) <= NEAR_MS:
            return "win", (prev_i if d_prev < d_next else next_i)
    elif d_prev is not None:
        if d_prev <= NEAR_MS:
            return "win", prev_i
    elif d_next is not None:
        if d_next <= NEAR_MS:
            return "win", next_i

    # 4. 孤儿：归入 (前窗索引, 后窗索引) 标识的 gap。
    return "gap", (prev_i, next_i)


def _try_replace_aligned(line: Line, ocr_chars: list[str]) -> bool:
    """§2.5：aligned 且每个 token 恰为 1 个 CJK 字符时按位替换。"""
    if len(line.words) != len(ocr_chars):
        return False
    for word in line.words:
        if len(word.text) != 1 or _CJK_RE.fullmatch(word.text) is None:
            return False
    for word, char in zip(line.words, ocr_chars):
        word.text = char
    return True


def _apply_one_key_matching(line: Line) -> None:
    """算法文档 §3：每行内部一键匹配，不跨行、不改 start/文本。

    前 n-1 个字的 end = ``max(start+1, 下一字 start)``；字区间按左闭右开
    ``[start, end)``，相邻字首尾相接合法，不再预留 1ms。末字保留 ASR 原 end；
    单字行（如 ``？`` 占位）无下一字，自然不动。
    """
    words = line.words
    for index in range(len(words) - 1):
        words[index].end = max(words[index].start + 1, words[index + 1].start)


def preprocess(ocr: list[SubLine], tokens: list[Token]) -> tuple[list[Line], dict]:
    """执行片头切线、token 落位、占位/孤儿成行、aligned 替换与行内一键匹配。

    返回 ``(lines, stats)``；stats 含 ``ocr_lines / asr_tokens / deleted /
    placeholders / orphan_lines / replaced / aligned`` 七个固定键，另加
    ``empty_tokens`` 诊断键。
    """
    windows = sorted(ocr, key=lambda s: s.start)
    # 拷贝 token，避免 §2.5 替换修改调用方传入的对象（重复调用保持幂等）。
    all_tokens = [Token(t.text, t.start, t.end) for t in sorted(tokens, key=lambda t: t.start)]
    if not windows:
        raise ValueError("没有有效字幕行")

    cut_ms = max(0, windows[0].start - LEAD_IN_MS)

    empty_tokens = [t for t in all_tokens if t.text == ""]
    for token in empty_tokens:
        logger.info("跳过空文本 ASR token（start=%dms），不输出、不计删除", token.start)

    deleted = sum(1 for t in all_tokens if t.text != "" and t.start < cut_ms)
    kept = [t for t in all_tokens if t.text != "" and t.start >= cut_ms]

    per_window: list[list[Token]] = [[] for _ in windows]
    gaps: dict[tuple[int | None, int | None], list[Token]] = {}
    window_index = _WindowIndex(windows)
    for token in kept:
        target, key = _classify(token, windows, window_index)
        if target == "win":
            per_window[key].append(token)  # type: ignore[index]
        else:
            gaps.setdefault(key, []).append(token)  # type: ignore[arg-type]

    lines: list[Line] = []
    placeholders = 0

    for index, sub in enumerate(windows):
        words = per_window[index]
        if words:
            lines.append(
                Line(
                    start=words[0].start,
                    end=words[-1].end,
                    words=list(words),
                    ocr_text=sub.text,
                    asr_raw_text="".join(w.text for w in words),
                    ocr_start=sub.start,
                    ocr_end=sub.end,
                    kind="ocr",
                )
            )
        else:
            placeholders += 1
            lines.append(
                Line(
                    start=sub.start,
                    end=sub.end,
                    words=[Token(PLACEHOLDER, sub.start, sub.end)],
                    ocr_text=sub.text,
                    asr_raw_text=PLACEHOLDER,
                    ocr_start=sub.start,
                    ocr_end=sub.end,
                    kind="placeholder",
                    flags=["no_voice"],
                )
            )

    for gap_tokens in gaps.values():
        lines.append(
            Line(
                start=gap_tokens[0].start,
                end=gap_tokens[-1].end,
                words=list(gap_tokens),
                ocr_text=PLACEHOLDER,
                asr_raw_text="".join(w.text for w in gap_tokens),
                ocr_start=None,
                ocr_end=None,
                kind="orphan",
                flags=["no_ocr"],
            )
        )

    aligned = 0
    replaced = 0
    for line in lines:
        if line.kind != "ocr":
            continue
        ocr_chars = _CJK_RE.findall(line.ocr_text)
        asr_chars = _CJK_RE.findall(line.asr_raw_text)
        line.aligned = (
            len(ocr_chars) == len(asr_chars)
            and abs(line.words[0].start - line.ocr_start) <= ALIGN_MS  # type: ignore[operator]
        )
        if line.aligned:
            aligned += 1
            if _try_replace_aligned(line, ocr_chars):
                line.flags.append("replaced")
                replaced += 1
        if not (set(ocr_chars) & set(asr_chars)):
            line.flags.append("text_diff")

    # §3 行内一键匹配：必须在 aligned 替换之后（纯按 start 推算 end，与文本无关）。
    for line in lines:
        _apply_one_key_matching(line)

    lines.sort(key=lambda item: item.start)

    stats = {
        "ocr_lines": len(windows),
        "asr_tokens": len(all_tokens),
        "deleted": deleted,
        "placeholders": placeholders,
        "orphan_lines": len(gaps),
        "replaced": replaced,
        "aligned": aligned,
        "empty_tokens": len(empty_tokens),
    }
    return lines, stats


def _line_to_dict(line: Line) -> dict:
    return {
        "start_ms": line.start,
        "end_ms": line.end,
        "text": "".join(word.text for word in line.words),
        "words": [
            {"char": word.text, "start_ms": word.start, "end_ms": word.end}
            for word in line.words
        ],
        "ocr_text": line.ocr_text,
        "asr_raw_text": line.asr_raw_text,
        "ocr_start_ms": line.ocr_start,
        "ocr_end_ms": line.ocr_end,
        "kind": line.kind,
        "aligned": line.aligned,
        "flags": list(line.flags),
    }


def to_doc(title: str, lines: list[Line]) -> dict:
    """序列化为 ``lyrics.json`` v2 文档。"""
    return {
        "version": 2,
        "meta": {
            "title": title,
            "artist": "",
            "album": "未知专辑",
            "offset_ms": 0,
            "updated_at": datetime.now().isoformat(timespec="seconds"),
            "source": "ocr+asr",
        },
        "lines": [_line_to_dict(line) for line in lines],
    }


def preprocess_text(text: str, title: str = "") -> tuple[dict, dict]:
    """解析对比文本并返回 ``(lyrics_doc_v2, stats)``。

    无有效 [字幕] 行时抛 ``ValueError("没有有效字幕行")``；无 [语音] 行
    不报错，所有 OCR 行输出为无语音占位行。
    """
    ocr, tokens = parse_comparison(text)
    lines, stats = preprocess(ocr, tokens)
    return to_doc(title, lines), stats
