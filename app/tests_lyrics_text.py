# -*- coding: utf-8 -*-
"""已校对文本导入单测：`python app/tests_lyrics_text.py`，不依赖 pytest。

覆盖：QRC 拆壳/筛行/加 `[语音]` 前缀、语法解析、逐字与行窗口保真、无逐字行均分、
失败路径（无数据行 / 丢前缀 / 残留字符 / 超范围），以及交付名剥离规则。
"""

from __future__ import annotations

import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import lyrics_doc  # noqa: E402
import lyrics_text  # noqa: E402

_ok = 0
_bad = []


def check(name: str, cond: bool, detail: str = "") -> None:
    global _ok
    if cond:
        _ok += 1
        print(f"  [PASS] {name}")
    else:
        _bad.append(name)
        print(f"  [FAIL] {name}  {detail}")


def case(title: str) -> None:
    print(f"\n=== {title} ===")


def _qrc_row(text: str) -> list:
    """取第一行数据行的 (行 start, 行 dur, [(字, start, dur)...])。"""
    body = lyrics_text.unwrap_qrc(text)
    for raw in body.splitlines():
        m = re.match(r"^\[(\d+),(\d+)\](.*)$", raw)
        if m is None:
            continue
        words = [(ch, int(ws), int(wd))
                 for ch, ws, wd in re.findall(r"([^()]*)\((\d+),(-?\d+)\)", m.group(3))]
        return [int(m.group(1)), int(m.group(2)), words]
    return []


def raises(fn, *args) -> str:
    """跑 fn 并返回异常消息；没抛异常返回空串。"""
    try:
        fn(*args)
    except ValueError as exc:
        return str(exc)
    return ""


# 带壳样例：两行，第二行故意留字间间隙（相 40ms → 连 100680）
SHELL_QRC = (
    "<QrcInfos>\n"
    '<QrcHeadInfo SaveTime="95" Version="100"/>\n'
    '<LyricInfo LyricCount="1">\n'
    '<Lyric_1 LyricType="1" LyricContent="[ti:谁料皇榜中状元]\n'
    "[ar:]\n"
    "[al:未知专辑]\n"
    "[by:]\n"
    "[offset:0]\n"
    "[14880,4300]为(14880,640)救(15520,600)李(16120,320)郎(16440,920)\n"
    "[99040,3060]相(99040,40)连(100680,240)思(101120,980)\n"
    '"/>\n'
    "</LyricInfo>\n"
    "</QrcInfos>"
)


def test_adapter() -> None:
    case("1. 适配层：拆壳 / 筛行 / 加 [语音] 前缀")
    body = lyrics_text.unwrap_qrc(SHELL_QRC)
    check("抽到 LyricContent", body.startswith("[ti:谁料皇榜中状元]"), body[:40])
    check("壳外内容不进正文", "</QrcInfos>" not in body)

    voice = lyrics_text.qrc_to_voice_text(SHELL_QRC)
    rows = voice.split("\n")
    check("只输出 2 行数据行", len(rows) == 2, str(rows))
    check("每行前置 [语音]", all(r.startswith("[语音] [") for r in rows), str(rows))
    check("头行被丢弃", "ti:" not in voice and "offset" not in voice, voice[:80])

    bare = "[ti:裸数据]\n[1000,900]甲(1000,400)乙(1400,500)\n"
    voice2 = lyrics_text.qrc_to_voice_text(bare)
    check("无壳裸数据行也能适配", voice2 == "[语音] [1000,900]甲(1000,400)乙(1400,500)",
          voice2)
    check("空文本 -> 没有数据行", "没有可识别的 QRC 数据行" in raises(lyrics_text.qrc_to_voice_text, "\n\n"))
    # 白名单外的行不再静默丢弃（丢了 [s,d] 前缀的歌词行必须报错）
    msg = raises(lyrics_text.qrc_to_voice_text, "副歌部分\n[1000,900]甲(1000,400)\n")
    check("头行以外的裸文本 -> 报错", "不是 QRC 数据行" in msg, msg)
    check("丢 [s,d] 前缀但带字标注 -> 报错",
          "不是 [开始ms,时长ms]" in raises(lyrics_text.qrc_to_voice_text, "[1000,900]甲(1000,400)\n乙(1400,500)"),
          raises(lyrics_text.qrc_to_voice_text, "[1000,900]甲(1000,400)\n乙(1400,500)"))
    check("壳标签与头行仍被忽略",
          lyrics_text.qrc_to_voice_text('<?xml version="1.0"?>\n<Lyric_1 LyricType="1">\n[ti:x]\n[offset:0]\n[1000,500]你(1000,500)\n"/>\n')
          == "[语音] [1000,500]你(1000,500)")
    check("有壳无 LyricContent -> 报错",
          "LyricContent" in raises(lyrics_text.unwrap_qrc, "<QrcInfos>\n</QrcInfos>"))


def test_parse() -> None:
    case("2. 解析：行窗口 / 字时间 / 字段")
    doc, stats = lyrics_text.import_qrc(SHELL_QRC, "hmx_test_14880_qrc.txt")
    check("行数 = 2", stats.get("lines") == 2, str(stats))
    check("字数 = 7", stats.get("words") == 7, str(stats))
    check("meta.source = qrc", doc["meta"].get("source") == "qrc", str(doc["meta"]))
    check("meta.ocr_filename = 输入名", doc["meta"].get("ocr_filename") == "hmx_test_14880_qrc.txt",
          str(doc["meta"].get("ocr_filename")))
    check("version = 2", doc.get("version") == 2, str(doc.get("version")))

    first, second = doc["lines"]
    check("行 start = 首字 start", first["start_ms"] == 14880 and second["start_ms"] == 99040)
    check("行 end = 末字 end", first["end_ms"] == 17360 and second["end_ms"] == 102100,
          f"{first['end_ms']} {second['end_ms']}")
    check("win_* = 行前缀", (first["win_start_ms"], first["win_end_ms"]) == (14880, 19180)
          and (second["win_start_ms"], second["win_end_ms"]) == (99040, 102100),
          str((first["win_start_ms"], first["win_end_ms"])))
    check("ocr_text 为空（只出 [语音] 行）", first["ocr_text"] == "", repr(first["ocr_text"]))
    check("kind = qrc", first["kind"] == "qrc", str(first["kind"]))
    check("aligned = True", first["aligned"] is True)
    check("text = 字拼接", first["text"] == "为救李郎", first["text"])
    check("行序 = 文件序（不排序）", [ln["start_ms"] for ln in doc["lines"]] == [14880, 99040])

    # 字间间隙必须原样保留：这是"复核别人产出"的核心，预处理方案会把它拉平
    check("间隙保真：相 40ms", second["words"][0] == {"char": "相", "start_ms": 99040, "end_ms": 99080},
          str(second["words"][0]))
    check("间隙保真：连 start 100680", second["words"][1]["start_ms"] == 100680,
          str(second["words"][1]))

    # 多字 token 原样保留（英文/多字 ASR token 在 QRC 里也合法）
    doc2, _ = lyrics_text.import_qrc("[1000,900]Feel(1000,900)\n")
    check("多字 token 保留", doc2["lines"][0]["words"][0]["char"] == "Feel",
          str(doc2["lines"][0]["words"]))

    # 单字 `？` 原样入库（导出侧才过滤）
    doc3, _ = lyrics_text.import_qrc("[1000,500]？(1000,500)\n")
    check("单字 ？ 入库不过滤", doc3["lines"][0]["text"] == "？", doc3["lines"][0]["text"])


def test_even_split() -> None:
    case("3. 无逐字标注的行：窗口内均分（与前端 splitEvenly 同口径）")
    doc, stats = lyrics_text.import_qrc("[1000,600]甲乙丙\n")
    words = doc["lines"][0]["words"]
    check("均分成 3 字", [w["char"] for w in words] == ["甲", "乙", "丙"], str(words))
    check("边界 1200/1400", [(w["start_ms"], w["end_ms"]) for w in words]
          == [(1000, 1200), (1200, 1400), (1400, 1600)], str(words))
    check("行窗口仍是原括号", (doc["lines"][0]["win_start_ms"], doc["lines"][0]["win_end_ms"])
          == (1000, 1600))
    check("stats.words = 2? 否，= 3", stats.get("words") == 3, str(stats))

    # half-up 取整（JS Math.round 口径）：0..5 两刀 → 3
    doc2, _ = lyrics_text.import_qrc("[0,5]甲乙\n")
    check("half-up 取整 = 3", doc2["lines"][0]["words"][1]["start_ms"] == 3,
          str(doc2["lines"][0]["words"]))
    check("窗口放不下字数 -> 报错",
          "放不下" in raises(lyrics_text.import_qrc, "[1000,2]甲乙丙\n"),
          raises(lyrics_text.import_qrc, "[1000,2]甲乙丙\n"))


def test_errors() -> None:
    case("4. 语法失败路径（带行号报错，不静默丢字）")
    check("非 [语音] 行 -> 报错",
          "第 1 行不是 [语音] 行" in raises(lyrics_text.parse_voice_text, "[字幕] [1,2]你好"),
          raises(lyrics_text.parse_voice_text, "[字幕] [1,2]你好"))
    check("[语音] 括号破损 -> 报错",
          "不是 [语音] 行" in raises(lyrics_text.parse_voice_text, "[语音] 1000,500 你(1000,500)"))
    check("残留字符 -> 报错带行号",
          "第 2 行有非" in raises(lyrics_text.parse_voice_text,
                                  "[语音] [1000,500]你(1000,500)\n[语音] [2000,500]好(2000,500)x"),
          raises(lyrics_text.parse_voice_text,
                 "[语音] [1000,500]你(1000,500)\n[语音] [2000,500]好(2000,500)x"))
    check("空标注 -> 报错",
          "空标注" in raises(lyrics_text.parse_voice_text, "[语音] [1000,500](1000,500)"))
    check("[语音] 行没有任何字 -> 报错",
          "没有任何字" in raises(lyrics_text.parse_voice_text, "[语音] [1000,500]"))
    check("空文本 -> 报错", "没有 [语音] 行" in raises(lyrics_text.parse_voice_text, ""))

    big = 0x7FFFFFFF
    check("行时间超上限 -> 报错",
          "超出上限" in raises(lyrics_text.parse_voice_text, f"[语音] [{big + 1},1]你(1,1)"))
    check("字时间超上限 -> 报错",
          "超出上限" in raises(lyrics_text.parse_voice_text, f"[语音] [1,1]你({big + 1},1)"))

    # 空白 token 是合法数据（预处理链路会保留；本工具导出的 QRC 里就是 ` (1400,100)`）
    space_doc, _ = lyrics_text.import_qrc(
        "[1000,1000]Hello(1000,400) (1400,100)world(1500,500)\n")
    space_words = space_doc["lines"][0]["words"]
    check("空白 token 不被判空标注",
          [w["char"] for w in space_words] == ["Hello", " ", "world"], str(space_words))
    check("空白 token 文本 = 原样拼接", space_doc["lines"][0]["text"] == "Hello world",
          repr(space_doc["lines"][0]["text"]))
    # 真正空串的 token 仍然报错
    check("只有 () 才是空标注",
          "空标注" in raises(lyrics_text.parse_voice_text, "[语音] [1000,500](1000,500)"))

    # 报错行号用文件里的真实行号（带壳时正文不是从第 1 行开始）
    shell_bad = SHELL_QRC.replace("[99040,3060]相(99040,40)连(100680,240)思(101120,980)",
                                 "[99040,3060]相(99040,40)连(100680,240)思(101120,980)x")
    bad_msg = raises(lyrics_text.import_qrc, shell_bad)
    check("带壳 QRC 报错行号 = 文件行号", "第 10 行有非" in bad_msg, bad_msg)

    # 负字时长沿用 token 语法 `(-?\d+)`，按现有口径 clamp 成 end = start
    doc, _ = lyrics_text.import_qrc("[1000,50]你(1000,-50)\n")
    word = doc["lines"][0]["words"][0]
    check("负字时长 clamp 为 end=start", (word["start_ms"], word["end_ms"]) == (1000, 1000),
          str(word))
    # 负行时长不是数据行语法（与前端 BRACKET_RE 一致），整行报错而不是静默夹住
    check("负行时长 -> 报错",
          "不是 [开始ms,时长ms]" in raises(lyrics_text.import_qrc, "[1000,-50]你(1000,50)\n"),
          raises(lyrics_text.import_qrc, "[1000,-50]你(1000,50)\n"))


def test_roundtrip() -> None:
    case("5. 往返：导入 -> normalize -> 导出，逐句逐字不变")
    doc, _ = lyrics_text.import_qrc(SHELL_QRC, "hmx_test_14880_qrc.txt")
    norm = lyrics_doc.normalize(doc)
    out = lyrics_doc.qrc_text(norm)
    again, _ = lyrics_text.import_qrc(out, "hmx_test_14880_qrc.txt")
    check("行数不变", len(again["lines"]) == len(doc["lines"]), str(len(again["lines"])))
    check("每句时间不变",
          [(ln["start_ms"], ln["end_ms"]) for ln in again["lines"]]
          == [(ln["start_ms"], ln["end_ms"]) for ln in doc["lines"]])
    check("每字时间与文本不变",
          [[(w["char"], w["start_ms"], w["end_ms"]) for w in ln["words"]] for ln in again["lines"]]
          == [[(w["char"], w["start_ms"], w["end_ms"]) for w in ln["words"]] for ln in doc["lines"]])
    check("导出仍用首末字拼行前缀", "[99040,3060]相(99040,40)" in out, out[:200])
    check("导出过滤单字 ？ 行", "？(" not in lyrics_doc.qrc_text(
        lyrics_doc.normalize(lyrics_text.import_qrc("[1000,500]？(1000,500)\n")[0])))

    # 空白 token 也要能"导入 -> 导出 -> 再导入"（P1 回归：曾整份 400）
    space_raw = "[1000,1000]Hello(1000,400) (1400,100)world(1500,500)\n"
    space_out = lyrics_doc.qrc_text(lyrics_doc.normalize(
        lyrics_text.import_qrc(space_raw, "x_qrc.txt")[0]))
    check("空白 token 导出不变", _qrc_row(space_out) == _qrc_row(space_raw),
          f"{_qrc_row(space_out)!r} != {_qrc_row(space_raw)!r}")
    again_space, _ = lyrics_text.import_qrc(space_out, "x_qrc.txt")
    check("空白 token 可再导入",
          [w["char"] for w in again_space["lines"][0]["words"]] == ["Hello", " ", "world"],
          str(again_space["lines"][0]["words"]))

    # 已确认的边界（Q5a）：上游行前缀宽于字跨度时，导出按首末字收紧行前缀，
    # 字级时间一律不动；win_* 仍保留原行窗口（显示与 L1 校验用）。
    wide, _ = lyrics_text.import_qrc("[1000,5000]甲(1000,100)\n")
    wide_norm = lyrics_doc.normalize(wide)
    check("win_* 保留原行窗口",
          (wide_norm["lines"][0]["win_start_ms"], wide_norm["lines"][0]["win_end_ms"])
          == (1000, 6000),
          str((wide_norm["lines"][0]["win_start_ms"], wide_norm["lines"][0]["win_end_ms"])))
    wide_out = lyrics_doc.qrc_text(wide_norm)
    check("导出按首末字收紧行前缀", "[1000,100]甲(1000,100)" in wide_out, wide_out[:160])


def test_filename_rule() -> None:
    case("6. 交付名：QRC 输入只保留一个 `_<数字>_qrc`")
    def name(stem: str) -> str:
        meta = {"ocr_filename": stem + ".txt", "source": "qrc"}
        return lyrics_doc.qrc_filename({"meta": meta, "lines": [
            {"words": [{"char": "甲", "start_ms": 14880, "end_ms": 15000}]}]})

    check("x_14880_qrc -> x_14880_qrc", name("hmx_test_14880_qrc") == "hmx_test_14880_qrc.txt",
          name("hmx_test_14880_qrc"))
    check("双重后缀被剥掉一层",
          name("hmx_test_14880_qrc_14880_qrc") == "hmx_test_14880_qrc.txt",
          name("hmx_test_14880_qrc_14880_qrc"))
    check("裸 _qrc 也剥掉", name("lyrics_qrc") == "lyrics_14880_qrc.txt", name("lyrics_qrc"))
    check("旧初稿 lyrics_qrc_15000 也剥掉",
          name("lyrics_qrc_15000") == "lyrics_14880_qrc.txt", name("lyrics_qrc_15000"))
    check("对比文件规则不变",
          lyrics_doc.qrc_filename({"meta": {"ocr_filename": "ep01_ocr.txt"},
                                   "lines": [{"words": [{"char": "甲", "start_ms": 1,
                                                         "end_ms": 2}]}]}) == "ep01_1_qrc.txt")


def main() -> int:
    print("已校对文本导入（QRC）单测")
    test_adapter()
    test_parse()
    test_even_split()
    test_errors()
    test_roundtrip()
    test_filename_rule()

    print(f"\n结果：{_ok} 项通过，{len(_bad)} 项失败")
    if _bad:
        for name in _bad:
            print(f"  失败：{name}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
