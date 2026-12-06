# -*- coding: utf-8 -*-
"""``lyrics_preprocess`` 单测（stdlib unittest，不依赖 pytest）。

运行::

    workenv/python.exe app/tests_preprocess.py -v

夹具来自 ``对轴方案/样本`` 的三个 ``*_ocr.txt``，原样复制到
``app/tests/fixtures/ocr/``；期望数字见
``docs/预处理流程与前端展示方案.md`` §8.1 与
``docs/预处理-OCR分句与ASR落位.md`` §2.5 / §4。
"""

from __future__ import annotations

import os
import sys
import unittest
from collections import Counter
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import lyrics_preprocess as lp  # noqa: E402

FIXTURES = os.path.join(HERE, "tests", "fixtures", "ocr")

# 方案 §8.1 的期望数字；首键为输出行数。
CASES = {
    "liuhai_kanqiao_seg03_hbjm_ocr.txt": {
        "lines": 39,
        "placeholders": 0,
        "orphan_lines": 0,
        "replaced": 5,
    },
    "MuGuiYingGuaShuaiLiuWenHuiBanDi1Ji_seg01_zbjm_ocr.txt": {
        "lines": 16,
        "placeholders": 0,
        "orphan_lines": 0,
        "replaced": 11,
    },
    "NvFuMa_seg05_gzszzsg_ocr.txt": {
        "lines": 55,
        "placeholders": 1,
        "orphan_lines": 1,
        "replaced": 6,
    },
}

STAT_KEYS = (
    "ocr_lines",
    "asr_tokens",
    "deleted",
    "placeholders",
    "orphan_lines",
    "replaced",
    "aligned",
)

LINE_KEYS = {
    "start_ms",
    "end_ms",
    "text",
    "words",
    "ocr_text",
    "asr_raw_text",
    "ocr_start_ms",
    "ocr_end_ms",
    "kind",
    "aligned",
    "flags",
}

META_KEYS = {"title", "artist", "album", "offset_ms", "updated_at", "source"}


def read_fixture(name: str) -> str:
    path = os.path.join(FIXTURES, name)
    with open(path, "r", encoding="utf-8-sig") as handle:
        return handle.read()


class FixturePreprocessTest(unittest.TestCase):
    """三个真实样本的端到端断言。"""

    def test_fixtures(self) -> None:
        for name, expected in CASES.items():
            with self.subTest(fixture=name):
                self._check_fixture(name, expected)

    def _check_fixture(self, name: str, expected: dict) -> None:
        text = read_fixture(name)
        ocr, tokens = lp.parse_comparison(text)
        doc, stats = lp.preprocess_text(text, title=name)
        lines = doc["lines"]

        # ---- 七个固定 stats 键与总体数字
        for key in STAT_KEYS:
            self.assertIn(key, stats)
        self.assertEqual(len(lines), expected["lines"], "输出行数")
        self.assertEqual(stats["placeholders"], expected["placeholders"], "无语音占位数")
        self.assertEqual(stats["orphan_lines"], expected["orphan_lines"], "孤儿行数")
        self.assertEqual(stats["replaced"], expected["replaced"], "实际替换行数")
        self.assertEqual(stats["ocr_lines"], len(ocr))
        self.assertEqual(stats["asr_tokens"], len(tokens))
        self.assertEqual(stats["aligned"], sum(1 for line in lines if line["aligned"]))
        self.assertGreaterEqual(stats["aligned"], stats["replaced"])

        # ---- 片头删除数 = 原始 parse + cut_ms 推导
        cut_ms = max(0, ocr[0].start - lp.LEAD_IN_MS)
        expected_deleted = sum(1 for token in tokens if token.text != "" and token.start < cut_ms)
        self.assertEqual(stats["deleted"], expected_deleted, "片头删除数")

        # ---- v2 文档结构
        self.assertEqual(doc["version"], 2)
        self.assertEqual(set(doc["meta"]), META_KEYS)
        self.assertEqual(doc["meta"]["title"], name)
        self.assertEqual(doc["meta"]["artist"], "")
        self.assertEqual(doc["meta"]["album"], "未知专辑")
        self.assertEqual(doc["meta"]["offset_ms"], 0)
        self.assertEqual(doc["meta"]["source"], "ocr+asr")
        self.assertRegex(doc["meta"]["updated_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$")

        for line in lines:
            self.assertEqual(set(line), LINE_KEYS)
            self.assertIn(line["kind"], ("ocr", "placeholder", "orphan"))
            self.assertIsInstance(line["aligned"], bool)
            # text = words 字符拼接
            self.assertEqual(line["text"], "".join(word["char"] for word in line["words"]))
            # 不变量：行与字 end >= start
            self.assertGreaterEqual(line["end_ms"], line["start_ms"])
            for word in line["words"]:
                self.assertEqual(set(word), {"char", "start_ms", "end_ms"})
                self.assertGreaterEqual(word["end_ms"], word["start_ms"])
            self._check_kind_invariants(line)

        # ---- 行 start 单调不降
        starts = [line["start_ms"] for line in lines]
        self.assertEqual(starts, sorted(starts), "输出行 start 应单调不降")

        # ---- token 守恒：cut 之后每个非空 token 恰好出现一次（start 不变，end 由一键匹配重算）
        kept = [token for token in tokens if token.text != "" and token.start >= cut_ms]
        real_words = [
            word
            for line in lines
            if line["kind"] != "placeholder"
            for word in line["words"]
        ]
        self.assertEqual(len(real_words), len(kept), "保留 token 数")
        self.assertEqual(
            Counter(word["start_ms"] for word in real_words),
            Counter(token.start for token in kept),
            "token start 不重不漏",
        )
        # 防止一键匹配空转：至少有一个字的 end 与原始 ASR end 不同。
        self.assertNotEqual(
            Counter((word["start_ms"], word["end_ms"]) for word in real_words),
            Counter((token.start, token.end) for token in kept),
            "行内一键匹配应至少改动一个字的 end",
        )

        # ---- 对比「未替换 + 未匹配」跑法：取到替换前文本与原始 ASR end
        raw_ocr, raw_tokens = lp.parse_comparison(text)
        with mock.patch.object(lp, "_try_replace_aligned", return_value=False), mock.patch.object(
            lp, "_apply_one_key_matching", side_effect=lambda line: None
        ):
            raw_lines, _ = lp.preprocess(raw_ocr, raw_tokens)
        raw_doc = lp.to_doc("raw", raw_lines)
        self.assertEqual(len(raw_doc["lines"]), len(lines))
        changed_ends = 0
        for line, raw in zip(lines, raw_doc["lines"]):
            self.assertEqual(line["start_ms"], raw["start_ms"])
            self.assertEqual(line["end_ms"], raw["end_ms"])  # 末字 end 未动，行 end 不变
            self.assertEqual(line["kind"], raw["kind"])
            self.assertEqual(line["aligned"], raw["aligned"])
            self.assertEqual(line["asr_raw_text"], raw["asr_raw_text"])
            self.assertEqual(
                [word["start_ms"] for word in line["words"]],
                [word["start_ms"] for word in raw["words"]],
                "一键匹配只改 end，不改 start",
            )
            # 末字 end == 该行原始 ASR 末 token end（raw 未执行匹配，保留原始 end）
            self.assertEqual(line["words"][-1]["end_ms"], raw["words"][-1]["end_ms"], "末字 end 应保持原值")
            if line["kind"] != "placeholder":
                self.assertIn(
                    (raw["words"][-1]["start_ms"], raw["words"][-1]["end_ms"]),
                    {(token.start, token.end) for token in kept},
                    "末字 end 应等于原始 ASR token end",
                )
            # 前 n-1 个字：end = max(start+1, 下一字 start)（左闭右开，首尾相接合法）
            for index in range(len(line["words"]) - 1):
                expected_end = max(
                    line["words"][index]["start_ms"] + 1,
                    line["words"][index + 1]["start_ms"],
                )
                self.assertEqual(
                    line["words"][index]["end_ms"],
                    expected_end,
                    f"第 {index} 字一键匹配 end",
                )
                if line["words"][index]["end_ms"] != raw["words"][index]["end_ms"]:
                    changed_ends += 1
            if line["kind"] == "ocr":
                # asr_raw_text = 替换前整行 ASR 拼接
                self.assertEqual(
                    line["asr_raw_text"],
                    "".join(word["char"] for word in raw["words"]),
                )
            if "replaced" in line["flags"]:
                self.assertTrue(line["aligned"])
                ocr_chars = lp._CJK_RE.findall(line["ocr_text"])
                self.assertEqual(line["text"], "".join(ocr_chars))
                # 替换只改 text；start 不变，end 已按行内公式断言。
                self.assertEqual(
                    [word["start_ms"] for word in line["words"]],
                    [word["start_ms"] for word in raw["words"]],
                )
                for word in line["words"]:
                    self.assertEqual(lp._CJK_RE.fullmatch(word["char"]).group(0), word["char"])
        self.assertGreater(changed_ends, 0, "一键匹配应实际改动 end")

    def _check_kind_invariants(self, line: dict) -> None:
        if line["kind"] == "placeholder":
            self.assertIn("no_voice", line["flags"])
            self.assertEqual(line["asr_raw_text"], "？")
            self.assertFalse(line["aligned"])
            self.assertEqual(len(line["words"]), 1)
            self.assertEqual(line["words"][0]["char"], "？")
            self.assertEqual(line["words"][0]["start_ms"], line["ocr_start_ms"])
            self.assertEqual(line["words"][0]["end_ms"], line["ocr_end_ms"])
            self.assertEqual(line["start_ms"], line["ocr_start_ms"])
            self.assertEqual(line["end_ms"], line["ocr_end_ms"])
        elif line["kind"] == "orphan":
            self.assertIn("no_ocr", line["flags"])
            self.assertEqual(line["ocr_text"], "？")
            self.assertIsNone(line["ocr_start_ms"])
            self.assertIsNone(line["ocr_end_ms"])
            self.assertFalse(line["aligned"])
            self.assertEqual(
                line["asr_raw_text"],
                "".join(word["char"] for word in line["words"]),
            )
            self.assertEqual(line["start_ms"], line["words"][0]["start_ms"])
            self.assertEqual(line["end_ms"], line["words"][-1]["end_ms"])
        else:
            self.assertIsNotNone(line["ocr_start_ms"])
            self.assertIsNotNone(line["ocr_end_ms"])
            self.assertEqual(line["start_ms"], line["words"][0]["start_ms"])
            self.assertEqual(line["end_ms"], line["words"][-1]["end_ms"])
            if "replaced" in line["flags"]:
                self.assertTrue(line["aligned"])


class SyntheticTest(unittest.TestCase):
    """合成输入覆盖边界路径。"""

    def test_no_subtitle_raises(self) -> None:
        with self.assertRaises(ValueError) as ctx:
            lp.preprocess_text("[语音] [1000,500]你(1000,500)\n")
        self.assertEqual(str(ctx.exception), "没有有效字幕行")
        with self.assertRaises(ValueError):
            lp.preprocess_text("")

    def test_time_over_max_ms_rejected(self) -> None:
        with self.assertRaises(ValueError):
            lp.preprocess_text("[字幕] [0,3000000000]啊\n")
        with self.assertRaises(ValueError):
            lp.preprocess_text("[字幕] [0,1000]啊\n[语音] [0,1000]甲(3000000000,10)\n")

    def test_window_index_matches_linear_classify(self) -> None:
        """二分索引与旧线性实现逐项一致（重叠/并列/零时长/片头片尾）。"""

        def naive(token, subs):
            def ov(s):
                return min(token.end, s.end) - max(token.start, s.start)

            hits = [i for i, s in enumerate(subs) if s.start <= token.start < s.end]
            if hits:
                return "win", max(hits, key=lambda i: (ov(subs[i]), -i))
            hits = [i for i, s in enumerate(subs) if ov(s) > 0]
            if hits:
                return "win", max(hits, key=lambda i: (ov(subs[i]), -i))
            prev_i = None
            for i, s in enumerate(subs):
                if s.end <= token.start and (prev_i is None or s.end > subs[prev_i].end):
                    prev_i = i
            next_i = None
            for i, s in enumerate(subs):
                if s.start >= token.start and (next_i is None or s.start < subs[next_i].start):
                    next_i = i
            d_prev = token.start - subs[prev_i].end if prev_i is not None else None
            d_next = subs[next_i].start - token.start if next_i is not None else None
            if d_prev is not None and d_next is not None:
                if min(d_prev, d_next) <= lp.NEAR_MS:
                    return "win", (prev_i if d_prev < d_next else next_i)
            elif d_prev is not None:
                if d_prev <= lp.NEAR_MS:
                    return "win", prev_i
            elif d_next is not None:
                if d_next <= lp.NEAR_MS:
                    return "win", next_i
            return "gap", (prev_i, next_i)

        subs = [lp.SubLine("a", 0, 100), lp.SubLine("b", 50, 150),
                lp.SubLine("c", 200, 300), lp.SubLine("z", 500, 500)]
        tokens = [lp.Token("x", 75, 80), lp.Token("x", 90, 160), lp.Token("x", 100, 120),
                  lp.Token("x", 150, 160), lp.Token("x", 175, 190),
                  lp.Token("x", 400, 410), lp.Token("x", 500, 500)]
        index = lp._WindowIndex(subs)
        for token in tokens:
            with self.subTest(token=(token.start, token.end)):
                self.assertEqual(lp._classify(token, subs, index), naive(token, subs))

    def test_no_voice_all_placeholder(self) -> None:
        text = "[字幕] [5000,1000]啊\n[字幕] [8000,700]哦\n"
        doc, stats = lp.preprocess_text(text, title="t")
        self.assertEqual(stats["ocr_lines"], 2)
        self.assertEqual(stats["asr_tokens"], 0)
        self.assertEqual(stats["deleted"], 0)
        self.assertEqual(stats["placeholders"], 2)
        self.assertEqual(stats["orphan_lines"], 0)
        self.assertEqual(len(doc["lines"]), 2)
        for line in doc["lines"]:
            self.assertEqual(line["kind"], "placeholder")
            self.assertEqual(line["text"], "？")
            self.assertEqual(line["asr_raw_text"], "？")
            self.assertEqual(line["flags"], ["no_voice"])

    def test_marker_and_blank_lines_skipped(self) -> None:
        text = "\n".join(
            [
                "",
                "   ",
                "[字幕] OCR 未识别到有效字幕",
                "[语音] 语音未识别到有效歌词",
                "[字幕] [2000,600]你好",
                "[语音] [1950,700]你(1950,200)好(2200,300)",
                "",
            ]
        )
        doc, stats = lp.preprocess_text(text, title="t")
        self.assertEqual(stats["ocr_lines"], 1)
        self.assertEqual(stats["asr_tokens"], 2)
        self.assertEqual(stats["deleted"], 0)
        self.assertEqual(len(doc["lines"]), 1)
        self.assertEqual(doc["lines"][0]["kind"], "ocr")
        self.assertEqual(doc["lines"][0]["text"], "你好")

    def test_indented_markers_and_bom(self) -> None:
        text = "\ufeff  [字幕] [5000,1000]你好\n\t[语音] [5000,1000]你(5000,400)好(5400,600)\n"
        doc, stats = lp.preprocess_text(text, title="t")
        self.assertEqual(stats["ocr_lines"], 1)
        self.assertEqual(stats["asr_tokens"], 2)
        self.assertEqual(len(doc["lines"]), 1)
        self.assertEqual(doc["lines"][0]["text"], "你好")

    def test_empty_text_token_not_output_not_deleted(self) -> None:
        # 最后一个真 token 与 OCR 起点差 800ms（> ALIGN_MS），确保本用例只验空文本 token，
        # 不涉及 §2.5 替换。
        text = "[字幕] [5000,2000]啊\n[语音] [3000,0](3000,0)哦(4200,200)\n"
        doc, stats = lp.preprocess_text(text, title="t")
        self.assertEqual(stats["asr_tokens"], 2)
        self.assertEqual(stats["empty_tokens"], 1)
        self.assertEqual(stats["deleted"], 0)  # 空文本 token 不计删除
        self.assertEqual([word["char"] for word in doc["lines"][0]["words"]], ["哦"])

    def test_header_cut_deletes_tokens(self) -> None:
        text = "[字幕] [5000,1000]啊\n[语音] [3000,100]早(3000,100)啊(5000,200)\n"
        doc, stats = lp.preprocess_text(text, title="t")
        self.assertEqual(stats["deleted"], 1)
        self.assertEqual([word["char"] for word in doc["lines"][0]["words"]], ["啊"])

    def test_negative_duration_clamped(self) -> None:
        # OCR 窗 dur 按规范只认非负数字；ASR token 的负 dur 需 clamp 为 end = start。
        text = "[字幕] [5000,1000]啊\n[语音] [5100,100]啊(5100,-50)\n"
        doc, _ = lp.preprocess_text(text, title="t")
        line = doc["lines"][0]
        self.assertEqual(line["start_ms"], 5100)
        self.assertEqual(line["end_ms"], 5100)
        self.assertGreaterEqual(line["words"][0]["end_ms"], line["words"][0]["start_ms"])

        doc, _ = lp.preprocess_text("[字幕] [5000,0]啊\n", title="t")
        line = doc["lines"][0]
        self.assertEqual(line["start_ms"], 5000)
        self.assertEqual(line["end_ms"], 5000)

    def test_aligned_structure_mismatch_not_replaced(self) -> None:
        # 字数相等、起点对齐，但 ASR 是 1 个双字 token：只标 aligned，不替换。
        text = "[字幕] [5000,1000]你好\n[语音] [5000,800]你们(5000,800)\n"
        doc, stats = lp.preprocess_text(text, title="t")
        line = doc["lines"][0]
        self.assertTrue(line["aligned"])
        self.assertEqual(stats["aligned"], 1)
        self.assertEqual(stats["replaced"], 0)
        self.assertNotIn("replaced", line["flags"])
        self.assertEqual(line["text"], "你们")

    def test_text_diff_flag(self) -> None:
        text = "[字幕] [5000,1000]你好\n[语音] [5000,800]他们(5000,800)\n"
        doc, _ = lp.preprocess_text(text, title="t")
        self.assertIn("text_diff", doc["lines"][0]["flags"])

    def test_one_key_matching(self) -> None:
        text = "[字幕] [5000,3000]你好啊\n[语音] [5000,2300]你(5000,100)好(6000,100)啊(7000,100)\n"
        doc, _ = lp.preprocess_text(text, title="t")
        line = doc["lines"][0]
        words = line["words"]
        self.assertEqual(words[0]["end_ms"], 6000)  # 下一字 start（左闭右开，首尾相接）
        self.assertEqual(words[1]["end_ms"], 7000)
        self.assertEqual(words[2]["end_ms"], 7100)  # 末字保留 ASR 原 end
        self.assertEqual(line["end_ms"], 7100)
        self.assertEqual([word["start_ms"] for word in words], [5000, 6000, 7000])

        # 单 token 的占位行没有下一字，end 不动。
        doc, _ = lp.preprocess_text("[字幕] [5000,1000]啊\n", title="t")
        self.assertEqual(doc["lines"][0]["words"][0]["end_ms"], 6000)

    def test_preprocess_is_repeatable(self) -> None:
        ocr, tokens = lp.parse_comparison(
            "[字幕] [5000,1000]你好\n[语音] [5000,800]你(5000,400)好(5400,400)\n"
        )
        before = [(token.text, token.start, token.end) for token in tokens]
        lines1, stats1 = lp.preprocess(ocr, tokens)
        lines2, stats2 = lp.preprocess(ocr, tokens)
        # 替换不得改写调用方传入的 token，重复调用结果一致。
        self.assertEqual([(token.text, token.start, token.end) for token in tokens], before)
        self.assertEqual(stats1, stats2)
        self.assertEqual(
            lp.to_doc("x", lines1)["lines"],
            lp.to_doc("x", lines2)["lines"],
        )
        self.assertEqual(stats1["replaced"], 1)


if __name__ == "__main__":
    unittest.main()
