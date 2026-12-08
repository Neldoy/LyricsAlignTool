# -*- coding: utf-8 -*-
"""后端自测：直接 `python app/tests_backend.py` 跑，不依赖 pytest。

覆盖：v2 文档规范化/往返、路径穿越拒绝、track 越界拒绝、项目扫描与删除，
HTTP 层冒烟（ping / projects / Range 206 / save / export），以及预处理工程的
上传/保存/导出、占位过滤、失败与旧格式拒绝路径。真实素材缺失时相关用例自动跳过。
"""

from __future__ import annotations

import io
import json
import os
import re
import shutil
import sys
import tempfile
import threading
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import common  # noqa: E402
import lyrics_doc  # noqa: E402
import lyrics_format  # noqa: E402
import lyrics_text  # noqa: E402
import storage as store  # noqa: E402
import server  # noqa: E402

DATA = os.path.join(ROOT, "data")
E2E = os.path.join(DATA, "e2e")
FIXTURES = os.path.join(HERE, "tests", "fixtures", "ocr")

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


def _write_ocr(proj: str, text: str = "[字幕] [5000,1000]你好\n[语音] [5000,1000]你(5000,400)好(5400,600)\n") -> None:
    os.makedirs(proj, exist_ok=True)
    with open(os.path.join(proj, store.OCR_NAME), "w", encoding="utf-8") as fh:
        fh.write(text)


def _sample_doc(title: str = "样例", first_ms: int = 5000) -> dict:
    return {
        "version": 2,
        "meta": {"title": title, "artist": "", "offset_ms": 0,
                 "source": "ocr+asr", "ocr_filename": f"{title}_ocr.txt"},
        "lines": [{
            "start_ms": first_ms, "end_ms": first_ms + 1200, "text": "你好",
            "words": [{"char": "你", "start_ms": first_ms, "end_ms": first_ms + 400},
                      {"char": "好", "start_ms": first_ms + 400, "end_ms": first_ms + 1200}],
            "ocr_text": "你好", "asr_raw_text": "你好", "ocr_start_ms": 4900,
            "ocr_end_ms": first_ms + 1300, "kind": "ocr", "aligned": False, "flags": [],
        }],
    }


# ---------------------------------------------------------------- 1. 规范化 / 往返


def test_roundtrip(tmp: str) -> None:
    case("1. lyrics.json v2 往返 + 规范化")
    doc = {
        "version": 2,
        "meta": {"title": "测试", "artist": "某人", "offset_ms": 30},
        "lines": [
            {"start_ms": 100, "end_ms": 9999, "text": "你好",
             "words": [{"char": "你", "start_ms": 100, "end_ms": 300},
                       {"char": "好", "start_ms": 300, "end_ms": 600}]},
        ],
    }
    path = os.path.join(tmp, "lyrics.json")
    saved = lyrics_doc.write_json_doc(path, doc)
    check("version = 2", saved["version"] == 2, str(saved["version"]))
    check("行 end 重算成末字 end", saved["lines"][0]["end_ms"] == 600,
          str(saved["lines"][0]["end_ms"]))
    check("text 由 words 重算", saved["lines"][0]["text"] == "你好", saved["lines"][0]["text"])
    check("写入时间戳", bool(saved["meta"]["updated_at"]))
    back = lyrics_doc.read_json_doc(path)
    check("往返行数一致", len(back["lines"]) == 1)
    check("往返文本一致", back["lines"][0]["text"] == "你好")
    check("往返字时间一致", back["lines"][0]["words"] == doc["lines"][0]["words"])
    check("文件是 UTF-8 中文可读", "测试".encode("utf-8") in open(path, "rb").read())
    check("as_int 吞掉 Infinity（不抛 500）", common.as_int(float("inf")) == 0)
    check("as_int 吞掉超长数字串", common.as_int("1e999") == 0)
    huge = lyrics_doc.normalize({"version": 2, "lines": [{
        "words": [{"char": "甲", "start_ms": -1, "end_ms": 10 ** 12}]}]})
    check("normalize 时间夹到 [0, MAX_MS]",
          huge["lines"][0]["words"][0]["start_ms"] == 0 and
          huge["lines"][0]["words"][0]["end_ms"] == common.MAX_MS,
          str(huge["lines"][0]["words"][0]))

    # threaded 服务下同一路径并发保存不能共用 .tmp 名互相截断
    race_path = os.path.join(tmp, "race.txt")
    payloads = [(f"payload-{i}-" * 200).encode("utf-8") for i in range(8)]
    threads = [threading.Thread(target=common.atomic_write, args=(race_path, p)) for p in payloads]
    for th in threads:
        th.start()
    for th in threads:
        th.join()
    check("并发 atomic_write 结果是某个完整写入", open(race_path, "rb").read() in payloads)
    leftovers = [n for n in os.listdir(tmp) if n.startswith("race.txt.") and n.endswith(".tmp")]
    check("并发 atomic_write 无残留临时文件", leftovers == [], str(leftovers))
    check("display_name 接受非字符串 name", store.display_name(123) == "123")
    truncated = store.display_name("a" * 63 + ".b")
    check("display_name 截断后不以点/空格结尾", not truncated.endswith((".", " ")), truncated)

    # 缺 text 时用字拼回；缺 album/source 补默认
    doc2 = {"meta": {"title": ""}, "lines": [{"start_ms": 0, "end_ms": 0, "words":
                                              [{"char": "甲", "start_ms": 0, "end_ms": 5}]}]}
    s2 = lyrics_doc.normalize(doc2)
    check("缺 text 自动拼回", s2["lines"][0]["text"] == "甲", s2["lines"][0]["text"])
    check("缺 album 补未知专辑", s2["meta"]["album"] == "未知专辑", str(s2["meta"]))
    check("缺 source 补 ocr+asr", s2["meta"]["source"] == "ocr+asr", str(s2["meta"]))
    check("行扩展字段补齐", set(s2["lines"][0]) >= {"ocr_text", "asr_raw_text", "kind",
                                                "aligned", "flags"}, str(sorted(s2["lines"][0])))

    # 旧版 v1 输入按 v2 落盘（不再有 v1 口径）
    v1 = lyrics_doc.normalize({"version": 1, "meta": {"title": "x"},
                          "lines": [{"start_ms": 0, "end_ms": 5, "text": "甲", "words": []}]})
    check("v1 输入升级为 v2", v1["version"] == 2, str(v1["version"]))

    # 行 start 恒 = 首字 start（手改文本后括号 start 可能是旧值）
    stale = lyrics_doc.normalize({"version": 2, "lines": [{
        "start_ms": 73280, "end_ms": 73959,
        "words": [{"char": "我", "start_ms": 72720, "end_ms": 73280},
                  {"char": "考", "start_ms": 73280, "end_ms": 73959}]}]})
    check("行 start 重算成首字 start", stale["lines"][0]["start_ms"] == 72720,
          str(stale["lines"][0]["start_ms"]))
    check("QRC 行头用首字 start", "[72720," in lyrics_format.lyrics_to_qrc(stale),
          lyrics_format.lyrics_to_qrc(stale))

    # 导出走 lyrics_format
    qrc = lyrics_doc.qrc_text(back)
    check("导出带 <QrcInfos> 壳", qrc.startswith("<QrcInfos>"))
    check("导出行前缀 [100,500]", "[100,500]" in qrc, qrc[:200])
    check("导出头固定 [ti:未知]", "[ti:未知]" in qrc)
    raw_qrc = lyrics_format.lyrics_to_qrc(back)
    check("lyrics_to_qrc 保留文档标题", "[ti:测试]" in raw_qrc)


def test_validate_v2() -> None:
    case("1b. win_* 保留 + validate_v2_doc 镜像体检（只报警）")

    win_doc = lyrics_doc.normalize({
        "version": 2,
        "lines": [{
            "start_ms": 0, "end_ms": 600, "text": "甲乙",
            "words": [{"char": "甲", "start_ms": 0, "end_ms": 200},
                      {"char": "乙", "start_ms": 200, "end_ms": 600}],
            "win_start_ms": 50, "win_end_ms": 900,
        }],
    })
    check("normalize 保留 win_start_ms", win_doc["lines"][0]["win_start_ms"] == 50,
          str(win_doc["lines"][0]))
    check("normalize 保留 win_end_ms", win_doc["lines"][0]["win_end_ms"] == 900,
          str(win_doc["lines"][0]))
    qrc = lyrics_doc.qrc_text(win_doc)
    check("QRC 行头仍按首末字（不读 win_*）", "[0,600]" in qrc, qrc[:200])
    old = lyrics_doc.normalize({"version": 2, "lines": [{
        "words": [{"char": "甲", "start_ms": 0, "end_ms": 5}]}]})
    check("旧文档缺 win_*：字段存在且为 None",
          "win_start_ms" in old["lines"][0] and old["lines"][0]["win_start_ms"] is None,
          str(old["lines"][0]))
    half = lyrics_doc.normalize({"version": 2, "lines": [{
        "win_start_ms": 99,
        "words": [{"char": "甲", "start_ms": 0, "end_ms": 5}]}]})
    check("win_* 半字段：整对置 None（两端口径一致）",
          half["lines"][0]["win_start_ms"] is None and half["lines"][0]["win_end_ms"] is None,
          str(half["lines"][0]))

    multi = lyrics_doc.normalize({"version": 2, "lines": [{
        "words": [{"char": "你好", "start_ms": 0, "end_ms": 500},
                  {"char": "Feel", "start_ms": 500, "end_ms": 900}]}]})
    check("多字 / 英文 token 原样保留",
          [w["char"] for w in multi["lines"][0]["words"]] == ["你好", "Feel"],
          str(multi["lines"][0]["words"]))
    check("多字 token 进 QRC 不转义",
          "你好(0,500)Feel(500,400)" in lyrics_doc.qrc_text(multi),
          lyrics_doc.qrc_text(multi)[:300])

    manual_ph = {"version": 2, "meta": {"ocr_filename": "x_ocr.txt"}, "lines": [{
        "start_ms": 0, "end_ms": 500, "text": "？", "kind": "manual", "flags": ["manual"],
        "words": [{"char": "？", "start_ms": 0, "end_ms": 500}]}]}
    check("手写 ？ 占位行按内容识别", lyrics_doc.is_placeholder_line(manual_ph["lines"][0]) is True)
    check("手写 ？ 占位行不进 QRC", "？(" not in lyrics_doc.qrc_text(manual_ph),
          lyrics_doc.qrc_text(manual_ph)[:200])

    def line(words, win=None):
        ws = [{"char": c, "start_ms": s, "end_ms": e} for c, s, e in words]
        out = {"start_ms": ws[0]["start_ms"], "end_ms": ws[-1]["end_ms"],
               "text": "".join(w["char"] for w in ws), "words": ws}
        if win is not None:
            out["win_start_ms"], out["win_end_ms"] = win
        return out

    def warnings(lines):
        return lyrics_doc.validate_v2_doc({"version": 2, "lines": lines})

    check("干净单行 0 警告", warnings([line([("甲", 0, 500), ("乙", 500, 1000)], (0, 1000))]) == [],
          str(warnings([line([("甲", 0, 500), ("乙", 500, 1000)], (0, 1000))])))
    zero = warnings([line([("甲", 50000, 50000)], (50000, 50000))])
    check("行窗口为 0 -> 报警", len(zero) == 1 and "行时长为 0ms" in zero[0], str(zero))
    early = warnings([line([("甲", 100, 200)], (300, 1000))])
    check("首字早于窗口 -> 报警", len(early) == 1 and "早于本行窗口起点" in early[0], str(early))
    late = warnings([line([("甲", 100, 200)], (0, 150))])
    check("末字晚于窗口 -> 报警", len(late) == 1 and "超出本行窗口终点" in late[0], str(late))
    zw = warnings([line([("甲", 100, 100), ("乙", 200, 300)], (0, 1000))])
    check("字时长为 0 -> 报警", len(zw) == 1 and "时长为 0ms" in zw[0], str(zw))
    cross = warnings([line([("甲", 100, 200), ("乙", 150, 250)], (0, 1000))])
    check("同行字交叉 -> 报警", len(cross) == 1 and "交叉" in cross[0], str(cross))
    same = warnings([line([("甲", 100, 200), ("乙", 100, 200)], (0, 1000))])
    check("两字时间相同 -> 报警", len(same) == 1 and "交叉" in same[0], str(same))
    touch = warnings([line([("甲", 0, 1000)]), line([("乙", 1000, 2000)])])
    check("首尾相接 -> 放行", touch == [], str(touch))
    overlap = warnings([line([("甲", 0, 1000)]), line([("乙", 500, 1500)])])
    check("相邻行重叠 -> 报警", len(overlap) == 1 and "第 2 块与第 1 块" in overlap[0], str(overlap))
    inverted = warnings([line([("甲", 0, 1000)]), line([("乙", 2000, 3000)]),
                         line([("丙", 500, 600)])])
    check("行序倒挂 -> 报警第 3 与第 2", len(inverted) == 1 and "第 3 块与第 2 块" in inverted[0],
          str(inverted))
    zero_win = warnings([line([("甲", 0, 100)], (50, 50)), line([("乙", 50, 60)], (50, 60))])
    check("零窗口行仍参与 L2（与前端一致）",
          any("行时长为 0ms" in w for w in zero_win) and any("第 2 块与第 1 块" in w for w in zero_win),
          str(zero_win))
    qmark = warnings([line([("甲", 0, 100), ("※", 100, 200)], (0, 200))])
    check("插字占位符「※」-> 报警",
          len(qmark) == 1 and "插字占位符「※」" in qmark[0], str(qmark))
    real_q = warnings([line([("甲", 0, 100), ("？", 100, 200)], (0, 200))])
    check("真实「？」按普通字，不报警", real_q == [], str(real_q))
    single_q = warnings([line([("？", 0, 200)], (0, 200))])
    check("单个「？」无语音占位行 -> 不报警", single_q == [], str(single_q))
    nowords = warnings([{"start_ms": 0, "end_ms": 1000, "words": []}])
    check("无字行 -> 报警", len(nowords) == 1 and "没有任何字" in nowords[0], str(nowords))
    check("空文档 -> 报警", warnings([]) == ["文档里没有任何歌词行"], str(warnings([])))


# ---------------------------------------------------------------- 2. 路径穿越


def test_traversal(tmp: str) -> None:
    case("2. 路径穿越 / 非法名被拒")
    for bad in ["../etc", "..\\etc", "a/b", "/abs", ".", "..", "", "x:y", "a\x00b",
                "CON", "con.txt", "NUL", "COM1", "CONIN$", "CONOUT$", "CLOCK$", "a."]:
        try:
            store.safe_join(tmp, bad)
            check(f"safe_join 拒绝 {bad!r}", False)
        except ValueError:
            check(f"safe_join 拒绝 {bad!r}", True)
    try:
        store.project_dir(tmp, "../")
        check("project_dir 拒绝 ../", False)
    except (ValueError, FileNotFoundError):
        check("project_dir 拒绝 ../", True)

    # HTTP 层
    app = server.create_app(tmp)
    client = app.test_client()
    for url in ["/api/projects/..%2F..%2Fwindows/lyrics", "/api/projects/%2E%2E/lyrics"]:
        resp = client.get(url)
        check(f"HTTP 拦截 {url}", resp.status_code in (400, 404, 405, 308),
              f"状态 {resp.status_code}")


# ---------------------------------------------------------------- 3. track 越界


def test_track() -> None:
    case("3. track 越界被拒")
    if not os.path.isfile(os.path.join(E2E, "segment.mp4")):
        print("  [SKIP] 素材 segment.mp4 不存在")
        return
    app = server.create_app(DATA)
    client = app.test_client()
    for q in ["?track=4", "?track=9", "?track=-1", "?track=abc", ""]:
        resp = client.get(f"/api/projects/e2e/peaks{q}")
        check(f"peaks{q or '(缺参)'} -> 400", resp.status_code == 400,
              f"状态 {resp.status_code} {resp.get_json()}")

    resp = client.get("/api/projects/e2e/peaks?track=0")
    body = resp.get_json() or {}
    check("peaks track=0 -> 200", resp.status_code == 200)
    check("peaks 点数 <= 8000 且 > 1000", 1000 < len(body.get("points") or []) <= 8000,
          str(len(body.get("points") or [])))
    check("peaks 值域 0..1", all(0.0 <= v <= 1.0 for v in (body.get("points") or [1.5])))

    # Range 206
    resp = client.get("/api/projects/e2e/audio?track=0", headers={"Range": "bytes=0-1023"})
    check("audio Range -> 206", resp.status_code == 206, f"状态 {resp.status_code}")
    check("Content-Range = bytes 0-1023/…",
          (resp.headers.get("Content-Range") or "").startswith("bytes 0-1023/"),
          resp.headers.get("Content-Range"))
    check("Range 返回 1024 字节", len(resp.data) == 1024, str(len(resp.data)))

    # 未知项目 404
    resp = client.get("/api/projects/不存在的项目/lyrics")
    check("未知项目 -> 404", resp.status_code == 404, str(resp.status_code))
    check("404 是 JSON error", isinstance((resp.get_json() or {}).get("error"), str))


# ---------------------------------------------------------------- 4. HTTP 冒烟


def test_http(tmp: str) -> None:
    case("4. HTTP 冒烟（ping/projects/save/export）")
    proj = os.path.join(tmp, "样例")
    _write_ocr(proj)
    saved = lyrics_doc.save_preprocessed(proj, _sample_doc())
    old_name = saved["qrc_name"]

    app = server.create_app(tmp)
    client = app.test_client()

    check("/api/ping", client.get("/api/ping").get_json() == {"ok": True})

    # 频谱已随 12-02 改版整体删除：路由表里不许再有它（不依赖真实素材，永远会跑）
    routes = [str(r) for r in app.url_map.iter_rules()]
    check("频谱路由已删除", not any("spectrum" in r for r in routes),
          str([r for r in routes if "spectrum" in r]))
    check("legacy 初稿路由已删除", not any("/lyrics/draft" in r or "/lyrics/sync" in r
                                           for r in routes),
          str([r for r in routes if "draft" in r or "sync" in r]))

    items = client.get("/api/projects").get_json() or []
    got = next((i for i in items if i["id"] == "样例"), None)
    check("列表含样例项目", got is not None, json.dumps(items, ensure_ascii=False))
    if got:
        check("列表字段齐全", set(got) >= {"id", "name", "video", "tracks",
                                       "has_json", "line_count", "duration_ms"},
              str(sorted(got)))
        check("列表无 legacy 字段", "mode" not in got and "lyric_file" not in got,
              str(sorted(got)))
        check("行数 = 1", got["line_count"] == 1, str(got["line_count"]))

    doc = client.get("/api/projects/样例/lyrics").get_json() or {}
    check("GET lyrics version = 2", doc.get("version") == 2, str(doc.get("version")))
    check("GET lyrics 1 行", len(doc.get("lines") or []) == 1)

    # 保存：改首字与时间 → QRC 换名、旧文件删除
    doc["lines"][0]["words"][0]["char"] = "测"
    doc["lines"][0]["words"][0]["start_ms"] = 6000
    resp = client.post("/api/projects/样例/lyrics/save", json=doc)
    saved2 = resp.get_json() or {}
    check("save 200", resp.status_code == 200, f"{resp.status_code} {saved2}")
    check("响应键齐全", set(saved2) >= {"doc", "qrc_name", "first_ms"}, str(sorted(saved2)))
    check("响应带 warnings（后端镜像只报警）", isinstance(saved2.get("warnings"), list),
          str(sorted(saved2)))
    new_name = "样例_6000_qrc.txt"
    check("qrc_name 随首字变化", saved2.get("qrc_name") == new_name, str(saved2.get("qrc_name")))
    check("新 QRC 存在", os.path.isfile(os.path.join(proj, new_name)))
    check("旧 QRC 已删除", not os.path.isfile(os.path.join(proj, old_name)), old_name)

    # export
    resp = client.get("/api/projects/样例/lyrics/export")
    text = resp.data.decode("utf-8")
    check("export 200", resp.status_code == 200, str(resp.status_code))
    check("export Content-Disposition attachment",
          (resp.headers.get("Content-Disposition") or "").startswith("attachment"),
          resp.headers.get("Content-Disposition"))
    check("export 带中文文件名 filename*",
          "filename*=UTF-8''" in (resp.headers.get("Content-Disposition") or ""))
    check("export 内容以 <QrcInfos> 开头", text.startswith("<QrcInfos>"))
    check("export 内容 = 磁盘 QRC", text == open(os.path.join(proj, new_name), encoding="utf-8").read())
    check("导出不写 lyrics.txt", not os.path.isfile(os.path.join(proj, "lyrics.txt")))

    # 已删除的 legacy 端点
    resp = client.put("/api/projects/样例/lyrics", json=doc)
    check("PUT /lyrics 已删除", resp.status_code in (404, 405), str(resp.status_code))
    resp = client.post("/api/projects/样例/lyrics/import", json={"text": "x"})
    check("POST /lyrics/import 已删除", resp.status_code == 404, str(resp.status_code))
    resp = client.get("/api/projects/样例/lyrics/draft")
    check("GET /lyrics/draft 已删除", resp.status_code == 404, str(resp.status_code))
    resp = client.post("/api/projects/样例/lyrics/sync", json=doc)
    check("POST /lyrics/sync 已删除", resp.status_code == 404, str(resp.status_code))

    # save body 校验
    resp = client.post("/api/projects/样例/lyrics/save", json=["x"])
    check("save 非对象 -> 400", resp.status_code == 400, str(resp.status_code))
    resp = client.post("/api/projects/样例/lyrics/save", json={"lines": "x"})
    check("save lines 非数组 -> 400", resp.status_code == 400, str(resp.status_code))


# ---------------------------------------------------------------- 4b. 旧格式与 v1


def test_legacy_and_v1(tmp: str) -> None:
    case("4b. 旧格式接口护栏 / v1 读取规范化")
    client = server.create_app(tmp).test_client()

    # 只有 OCR、没有 lyrics.json -> 空 v2 文档
    bare = os.path.join(tmp, "仅有OCR")
    _write_ocr(bare)
    doc = client.get("/api/projects/仅有OCR/lyrics").get_json() or {}
    check("缺 json 返回 v2", doc.get("version") == 2, str(doc.get("version")))
    check("缺 json 行数为 0", doc.get("lines") == [], str(doc.get("lines")))

    # 有 OCR + v1 json -> 读取时按 v2 规范化，但不改磁盘
    v1proj = os.path.join(tmp, "v1工程")
    _write_ocr(v1proj)
    v1doc = {"version": 1, "meta": {"title": "旧标题", "artist": "某人"},
             "lines": [{"start_ms": 5000, "end_ms": 6200, "text": "你好",
                        "words": [{"char": "你", "start_ms": 5000, "end_ms": 5400},
                                  {"char": "好", "start_ms": 5400, "end_ms": 6200}]}]}
    with open(os.path.join(v1proj, "lyrics.json"), "w", encoding="utf-8") as fh:
        json.dump(v1doc, fh, ensure_ascii=False)
    got = client.get("/api/projects/v1工程/lyrics").get_json() or {}
    check("v1 读取版本升到 2", got.get("version") == 2, str(got.get("version")))
    check("v1 读取补扩展字段", "kind" in (got.get("lines") or [{}])[0],
          str((got.get("lines") or [{}])[0]))
    check("v1 读取不改磁盘", lyrics_doc.read_json_doc(os.path.join(v1proj, "lyrics.json")).get("version") == 1)

    # 缺 lyrics_ocr.txt 的旧工程：列表过滤 + 歌词接口 404（防止就地改写成 v2）
    legacy = os.path.join(tmp, "旧格式接口")
    os.makedirs(legacy)
    with open(os.path.join(legacy, "lyrics_qrc_5000.txt"), "w", encoding="utf-8") as fh:
        fh.write("[5000,1200]你(5000,400)好(5400,800)\n")
    ids = [it["id"] for it in (client.get("/api/projects").get_json() or [])]
    check("旧格式不出现列表", "旧格式接口" not in ids, str(ids))
    for method, url, payload in [
        ("get", "/api/projects/旧格式接口/lyrics", None),
        ("post", "/api/projects/旧格式接口/lyrics/save", _sample_doc()),
        ("get", "/api/projects/旧格式接口/lyrics/export", None),
    ]:
        resp = getattr(client, method)(url, json=payload) if payload is not None else getattr(client, method)(url)
        check(f"旧格式 {method.upper()} {url.rsplit('/', 1)[-1]} -> 404",
              resp.status_code == 404, str(resp.status_code))


# ---------------------------------------------------------------- 5. 列表顺序


def test_projects_order() -> None:
    case("5. 项目列表按时间倒序 + 旧格式工程被过滤")
    data = tempfile.mkdtemp(prefix="lyrics_order_")
    try:
        for name, ts in [("旧项目", 1000000000), ("新项目", 1700000000)]:
            proj = os.path.join(data, name)
            _write_ocr(proj)
            os.utime(proj, (ts, ts))          # 固定目录 mtime
        # 无 lyrics_ocr.txt 的旧工程：不应出现在列表里
        legacy = os.path.join(data, "旧格式")
        os.makedirs(legacy)
        with open(os.path.join(legacy, "lyrics_qrc_0.txt"), "w", encoding="utf-8") as fh:
            fh.write("[0,1000]你好\n")
        client = server.create_app(data).test_client()
        ids = [it["id"] for it in (client.get("/api/projects").get_json() or [])]
        check("最新的项目在最上面", ids == ["新项目", "旧项目"], str(ids))
        check("旧格式工程被过滤", "旧格式" not in ids, str(ids))
        check("data 目录不存在 -> 空列表", store.list_projects(os.path.join(data, "no-such")) == [])
    finally:
        shutil.rmtree(data, ignore_errors=True)


# ---------------------------------------------------------------- 6. 删除项目


def test_delete_project(tmp: str) -> None:
    case("6. 删除项目（DELETE /api/projects/<id>）")
    proj = os.path.join(tmp, "待删项目")
    _write_ocr(proj)

    client = server.create_app(tmp).test_client()
    check("删除前目录存在", os.path.isdir(proj))

    resp = client.delete("/api/projects/待删项目")
    check("DELETE 200", resp.status_code == 200, str(resp.status_code))
    check("DELETE 返回 ok", (resp.get_json() or {}).get("ok") is True, resp.get_data(as_text=True))
    check("删除后目录消失", not os.path.isdir(proj))

    items = client.get("/api/projects").get_json() or []
    check("删除后列表不再包含", not any(i.get("id") == "待删项目" for i in items),
          json.dumps(items, ensure_ascii=False))

    resp = client.delete("/api/projects/待删项目")
    check("重复删除 -> 404", resp.status_code == 404, str(resp.status_code))
    resp = client.delete("/api/projects/%2E%2E")
    check("删除 .. -> 404/400", resp.status_code in (400, 404), str(resp.status_code))


# ---------------------------------------------------------------- 7. 按路径导入

_FAKE_MP4 = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 64
_MUGUI = "MuGuiYingGuaShuaiLiuWenHuiBanDi1Ji_seg01_zbjm_ocr.txt"
_NVFU = "NvFuMa_seg05_gzszzsg_ocr.txt"


def test_path_import(tmp: str) -> None:
    case("7. 按路径导入（POST /api/projects/import）")
    src = os.path.join(tmp, ".src")
    os.makedirs(src, exist_ok=True)
    video = os.path.join(src, "ep01.mp4")
    with open(video, "wb") as fh:
        fh.write(_FAKE_MP4)
    text = "[字幕] [5000,1000]你好\n[语音] [5000,1000]你(5000,400)好(5400,600)\n"
    lyric = os.path.join(src, "ep01_ocr.txt")
    with open(lyric, "w", encoding="utf-8") as fh:
        fh.write(text)

    client = server.create_app(tmp).test_client()

    # 路径带 Windows 复制时自带的包裹引号
    resp = client.post("/api/projects/import", json={
        "video": f'"{video}"', "lyric": lyric, "name": "路径导入样例",
    })
    body = resp.get_json() or {}
    check("路径导入 200", resp.status_code == 200, f"{resp.status_code} {body}")
    check("路径导入回 id", body.get("id") == "路径导入样例", str(body.get("id")))
    proj = os.path.join(tmp, "路径导入样例")
    check("路径导入复制视频", os.path.isfile(os.path.join(proj, "video.mp4")))
    check("路径导入歌词原样落盘", os.path.isfile(os.path.join(proj, "lyrics_ocr.txt")))
    check("路径导入生成 QRC", body.get("qrc_name") == "ep01_5000_qrc.txt",
          str(body.get("qrc_name")))

    # .ts 也能导入
    ts = os.path.join(src, "clip.ts")
    with open(ts, "wb") as fh:
        fh.write(_FAKE_MP4)
    resp = client.post("/api/projects/import", json={"video": ts, "lyric": lyric, "name": "TS样例"})
    body = resp.get_json() or {}
    check(".ts 导入 200", resp.status_code == 200, f"{resp.status_code} {body}")
    check(".ts 落盘 video.ts", os.path.isfile(os.path.join(tmp, "TS样例", "video.ts")))

    # 只导入视频 → 拒绝（不再有 legacy 工程）
    resp = client.post("/api/projects/import", json={"video": ts, "name": "无歌词样例"})
    body = resp.get_json() or {}
    check("只导入视频 -> 400", resp.status_code == 400, f"{resp.status_code} {body}")
    check("只导入视频不建目录", not os.path.isdir(os.path.join(tmp, "无歌词样例")))
    check("缺少歌词有中文原因", "歌词" in (body.get("error") or ""), str(body))

    # 失败路径：文件不存在 / 扩展名不支持 → 不建项目目录
    resp = client.post("/api/projects/import", json={"video": os.path.join(src, "nope.mp4"),
                                                     "lyric": lyric})
    check("路径不存在 404", resp.status_code == 404, str(resp.status_code))
    check("路径不存在不建目录", not os.path.isdir(os.path.join(tmp, "nope")))

    avi = os.path.join(src, "clip.avi")
    with open(avi, "wb") as fh:
        fh.write(_FAKE_MP4)
    resp = client.post("/api/projects/import", json={"video": avi, "lyric": lyric,
                                                     "name": "AVI样例"})
    check("不支持扩展名 400", resp.status_code == 400, str(resp.status_code))
    check("不支持扩展名不建目录", not os.path.isdir(os.path.join(tmp, "AVI样例")))


# ---------------------------------------------------------------- 8. 预处理 v2

def _upload(client, *, video=_FAKE_MP4, video_name="clip.mp4",
            lyric=None, lyric_name=None, field="ocr", name=None):
    data = {"video": (io.BytesIO(video), video_name)}
    if lyric is not None:
        payload = lyric if isinstance(lyric, bytes) else lyric.encode("utf-8")
        data[field] = (io.BytesIO(payload), lyric_name or "lyrics_ocr.txt")
    if name is not None:
        data["name"] = name
    return client.post("/api/projects/upload", data=data,
                       content_type="multipart/form-data")


def _fixture_bytes(filename: str) -> bytes:
    with open(os.path.join(FIXTURES, filename), "rb") as fh:
        return fh.read()


def _qrc_data_rows(text: str) -> list:
    return [ln for ln in text.splitlines() if ln.startswith("[") and "," in ln.split("]", 1)[0]]


def _disposition_name(resp) -> str:
    disp = resp.headers.get("Content-Disposition") or ""
    if "filename*=UTF-8''" not in disp:
        return ""
    return urllib.parse.unquote(disp.split("filename*=UTF-8''", 1)[1])


def test_preprocessed_upload(tmp: str) -> None:
    case("8. 上传预处理工程（统计/目录/文件名/列表）")
    if not os.path.isfile(os.path.join(FIXTURES, _MUGUI)):
        print("  [SKIP] 素材 MuGuiYing..._ocr.txt 不存在")
        return
    raw = _fixture_bytes(_MUGUI)
    app = server.create_app(tmp)
    client = app.test_client()

    resp = _upload(client, lyric=raw, lyric_name=_MUGUI, name="预处理样例")
    body = resp.get_json() or {}
    check("上传 200", resp.status_code == 200, f"{resp.status_code} {body}")
    check("id 存在", body.get("id") == "预处理样例", str(body.get("id")))
    check("响应无 legacy mode 字段", "mode" not in body, str(sorted(body)))
    pre = body.get("preprocess") or {}
    check("ocr_lines = 16", pre.get("ocr_lines") == 16, str(pre))
    check("aligned = 11", pre.get("aligned") == 11, str(pre))
    check("replaced = 11", pre.get("replaced") == 11, str(pre))

    proj = os.path.join(tmp, "预处理样例")
    check("video.mp4 落盘", os.path.isfile(os.path.join(proj, "video.mp4")))
    with open(os.path.join(proj, "lyrics_ocr.txt"), "rb") as fh:
        check("lyrics_ocr.txt 字节与上传一致", fh.read() == raw)
    doc = lyrics_doc.read_json_doc(os.path.join(proj, "lyrics.json"))
    check("lyrics.json version = 2", doc.get("version") == 2, str(doc.get("version")))
    check("meta.title = 项目名", doc["meta"].get("title") == "预处理样例", str(doc["meta"]))
    check("meta.ocr_filename = 上传文件名", doc["meta"].get("ocr_filename") == _MUGUI,
          str(doc["meta"].get("ocr_filename")))
    check("meta.source = ocr+asr", doc["meta"].get("source") == "ocr+asr", str(doc["meta"]))

    base = "MuGuiYingGuaShuaiLiuWenHuiBanDi1Ji_seg01_zbjm"
    expect_name = f"{base}_15160_qrc.txt"
    check("返回 qrc_name 符合命名规则", body.get("qrc_name") == expect_name,
          str(body.get("qrc_name")))
    check("返回 first_ms = 15160", body.get("first_ms") == 15160, str(body.get("first_ms")))
    qrc_path = os.path.join(proj, expect_name)
    check("QRC 文件存在", os.path.isfile(qrc_path))
    with open(qrc_path, "r", encoding="utf-8") as fh:
        qrc = fh.read()
    check("QRC 含 [ti:未知]", "[ti:未知]" in qrc)
    check("QRC 含 [ar:]", "[ar:]" in qrc)
    check("QRC 含 [al:未知专辑]", "[al:未知专辑]" in qrc)
    check("QRC 含 <QrcInfos> 壳", qrc.startswith("<QrcInfos>") and "</QrcInfos>" in qrc)
    check("QRC 不带项目名 ti", "[ti:预处理样例]" not in qrc)
    check("QRC 数据行 16 条", len(_qrc_data_rows(qrc)) == 16,
          str(len(_qrc_data_rows(qrc))))

    items = client.get("/api/projects").get_json() or []
    got = next((it for it in items if it.get("id") == "预处理样例"), None)
    check("列表含预处理工程", got is not None, json.dumps(items, ensure_ascii=False))
    if got:
        check("列表字段齐全",
              set(got) >= {"id", "name", "video", "tracks", "has_json",
                           "line_count", "duration_ms"},
              str(sorted(got)))

    ly = client.get("/api/projects/预处理样例/lyrics").get_json() or {}
    check("GET lyrics version = 2", ly.get("version") == 2, str(ly.get("version")))
    check("GET lyrics 行数 = 16", len(ly.get("lines") or []) == 16, str(len(ly.get("lines") or [])))
    first = (ly.get("lines") or [{}])[0]
    check("行含 v2 扩展字段",
          set(first) >= {"ocr_text", "asr_raw_text", "ocr_start_ms", "ocr_end_ms",
                         "kind", "aligned", "flags"}, str(sorted(first)))
    check("行 aligned 为 bool", isinstance(first.get("aligned"), bool), str(type(first.get("aligned"))))
    check("行 flags 为数组", isinstance(first.get("flags"), list), str(type(first.get("flags"))))
    check("存在 focus 行 aligned+replaced",
          any(ln.get("aligned") and "replaced" in (ln.get("flags") or [])
              for ln in ly.get("lines") or []))
    check("asr_raw_text 全部保留", all("asr_raw_text" in ln for ln in ly.get("lines") or []))


def test_preprocessed_save(tmp: str) -> None:
    case("9. POST /lyrics/save（落盘/QRC 重写/旧文件清理）")
    if not os.path.isfile(os.path.join(FIXTURES, _MUGUI)):
        print("  [SKIP] 素材不存在")
        return
    raw = _fixture_bytes(_MUGUI)
    app = server.create_app(tmp)
    client = app.test_client()
    resp = _upload(client, lyric=raw, lyric_name=_MUGUI, name="保存样例")
    body = resp.get_json() or {}
    old_name = body.get("qrc_name") or ""
    proj = os.path.join(tmp, "保存样例")
    check("准备工程上传 200", resp.status_code == 200, str(resp.status_code))
    check("旧 QRC 存在", os.path.isfile(os.path.join(proj, old_name)), old_name)

    doc = client.get("/api/projects/保存样例/lyrics").get_json() or {}
    doc["lines"][0]["words"][0]["char"] = "测"
    doc["lines"][0]["words"][0]["start_ms"] = 20000
    resp = client.post("/api/projects/保存样例/lyrics/save", json=doc)
    saved = resp.get_json() or {}
    check("save 200", resp.status_code == 200, f"{resp.status_code} {saved}")
    check("响应键齐全", set(saved) >= {"doc", "qrc_name", "first_ms"}, str(sorted(saved)))
    new_name = "MuGuiYingGuaShuaiLiuWenHuiBanDi1Ji_seg01_zbjm_20000_qrc.txt"
    check("qrc_name 随首字变化", saved.get("qrc_name") == new_name, str(saved.get("qrc_name")))
    check("first_ms = 20000", saved.get("first_ms") == 20000, str(saved.get("first_ms")))
    check("新 QRC 文件存在", os.path.isfile(os.path.join(proj, new_name)))
    check("旧 QRC 已删除", not os.path.isfile(os.path.join(proj, old_name)), old_name)
    disk = lyrics_doc.read_json_doc(os.path.join(proj, "lyrics.json"))
    check("json 落盘首字 = 测/20000",
          (disk["lines"][0]["words"][0]["char"], disk["lines"][0]["words"][0]["start_ms"]) == ("测", 20000),
          str(disk["lines"][0]["words"][0]))
    with open(os.path.join(proj, new_name), "r", encoding="utf-8") as fh:
        qrc = fh.read()
    check("QRC 已重写含新字", "测(20000," in qrc, qrc[:400])

    # 并发保存同一工程：json 与 QRC 必须来自同一次保存（按工程串行化）
    base_doc = lyrics_doc.read_json_doc(os.path.join(proj, "lyrics.json"))

    def save_variant(ch):
        d = json.loads(json.dumps(base_doc))
        d["lines"][0]["words"][0]["char"] = ch
        lyrics_doc.save_preprocessed(proj, d)

    threads = [threading.Thread(target=save_variant, args=(ch,)) for ch in ("甲", "乙", "丙", "丁")]
    for th in threads:
        th.start()
    for th in threads:
        th.join()
    final = lyrics_doc.read_json_doc(os.path.join(proj, "lyrics.json"))
    final_name = lyrics_doc.qrc_filename(final)
    with open(os.path.join(proj, final_name), "r", encoding="utf-8") as fh:
        final_qrc = fh.read()
    check("并发保存后 json 与 QRC 同版本", final_qrc == lyrics_doc.qrc_text(final),
          f"{final_name} {final_qrc[:80]}")


def test_placeholder_filter(tmp: str) -> None:
    case("10. 占位行过滤 + 导出（不写 lyrics.txt）")
    if not os.path.isfile(os.path.join(FIXTURES, _NVFU)):
        print("  [SKIP] 素材 NvFuMa_seg05_gzszzsg_ocr.txt 不存在")
        return
    raw = _fixture_bytes(_NVFU)
    app = server.create_app(tmp)
    client = app.test_client()
    resp = _upload(client, lyric=raw, lyric_name=_NVFU, name="占位样例")
    body = resp.get_json() or {}
    check("占位工程上传 200", resp.status_code == 200, str(resp.status_code))
    pre = body.get("preprocess") or {}
    check("placeholders = 1", pre.get("placeholders") == 1, str(pre))
    check("orphan_lines = 1", pre.get("orphan_lines") == 1, str(pre))
    name = body.get("qrc_name") or ""
    check("首字 4160 -> 文件名", name == "NvFuMa_seg05_gzszzsg_4160_qrc.txt", name)
    proj = os.path.join(tmp, "占位样例")
    with open(os.path.join(proj, name), "r", encoding="utf-8") as fh:
        qrc = fh.read()
    check("QRC 不含占位 token", "？(" not in qrc, qrc[:300])
    check("QRC 数据行 = 54（55 行过滤 1 占位）", len(_qrc_data_rows(qrc)) == 54,
          str(len(_qrc_data_rows(qrc))))
    check("orphan 行照常导出", any(ln.endswith(")") and ln.startswith("[") for ln in _qrc_data_rows(qrc)))

    resp = client.get("/api/projects/占位样例/lyrics/export")
    text = resp.data.decode("utf-8")
    check("export 200", resp.status_code == 200, str(resp.status_code))
    check("export 内容 = 磁盘 QRC", text == qrc)
    check("export 文件名一致", _disposition_name(resp) == name, _disposition_name(resp))
    check("export 不含占位 token", "？(" not in text)
    check("预处理导出不写 lyrics.txt", not os.path.isfile(os.path.join(proj, "lyrics.txt")))

    # QRC 缺失时导出用 json 现场生成并写盘
    os.remove(os.path.join(proj, name))
    resp = client.get("/api/projects/占位样例/lyrics/export")
    check("QRC 缺失时导出可现场生成", resp.status_code == 200, str(resp.status_code))
    check("现场生成后写盘", os.path.isfile(os.path.join(proj, name)))
    check("现场生成内容与原先一致", resp.data.decode("utf-8") == qrc)

    # json 比 QRC 新（保存只写了一半 / 手改 json）：导出必须重生成，不能拿旧交付物
    jp = os.path.join(proj, "lyrics.json")
    doc = lyrics_doc.read_json_doc(jp)
    doc["lines"][-1]["words"][-1]["char"] = "替"
    lyrics_doc.write_json_doc(jp, doc)
    qp = os.path.join(proj, name)
    os.utime(qp, (1, 1))
    resp = client.get("/api/projects/占位样例/lyrics/export")
    fresh = resp.data.decode("utf-8")
    check("json 比 QRC 新 -> 导出重生成", resp.status_code == 200 and "替(" in fresh,
          f"{resp.status_code} {fresh[-200:]}")
    with open(qp, "r", encoding="utf-8") as fh:
        check("重生成结果已写回磁盘", "替(" in fh.read())


def test_upload_failures(tmp: str) -> None:
    case("11. 上传失败路径 / 无语音 warning / 旧格式拒绝")
    app = server.create_app(tmp)
    client = app.test_client()

    resp = _upload(client, lyric="[语音] [1000,500]啊(1000,500)\n",
                   lyric_name="bad_ocr.txt", name="无字幕样例")
    body = resp.get_json() or {}
    check("无 [字幕] -> 400", resp.status_code == 400, f"{resp.status_code} {body}")
    check("无 [字幕] 中文原因", "字幕" in (body.get("error") or ""), str(body))
    check("失败不留工程目录", not os.path.isdir(os.path.join(tmp, "无字幕样例")))

    resp = _upload(client, lyric=b"", lyric_name="empty_ocr.txt", name="空文件样例")
    check("空文件 -> 400", resp.status_code == 400, str(resp.status_code))
    check("空文件不留工程目录", not os.path.isdir(os.path.join(tmp, "空文件样例")))

    resp = _upload(client, lyric="[字幕] [1000,500]你好\n",
                   lyric_name="novoice_ocr.txt", name="无语音样例")
    body = resp.get_json() or {}
    check("无 [语音] -> 200", resp.status_code == 200, f"{resp.status_code} {body}")
    check("无 [语音] 带 warning", bool(body.get("warning")), str(body))
    pre = body.get("preprocess") or {}
    check("无 [语音] 全占位", pre.get("placeholders") == 1, str(pre))
    check("无 [语音] qrc_name 首字 0", body.get("qrc_name") == "novoice_0_qrc.txt",
          str(body.get("qrc_name")))
    proj = os.path.join(tmp, "无语音样例")
    disk = lyrics_doc.read_json_doc(os.path.join(proj, "lyrics.json"))
    check("无 [语音] 行 kind = placeholder", disk["lines"][0].get("kind") == "placeholder",
          str(disk["lines"][0].get("kind")))
    with open(os.path.join(proj, "novoice_0_qrc.txt"), "r", encoding="utf-8") as fh:
        qrc = fh.read()
    check("无 [语音] QRC 过滤掉占位行", "？(" not in qrc and len(_qrc_data_rows(qrc)) == 0, qrc[:200])

    resp = _upload(client, name="无歌词样例")
    body = resp.get_json() or {}
    check("无歌词文件 -> 400", resp.status_code == 400, f"{resp.status_code} {body}")
    check("无歌词文件不建目录", not os.path.isdir(os.path.join(tmp, "无歌词样例")))

    # QRC 自 v1.2 起是合法输入（正例见 12），这里只测结构性失败
    resp = _upload(client, lyric="<QrcInfos>\n</QrcInfos>\n",
                   lyric_name="noshell_qrc.txt", name="无正文样例")
    body = resp.get_json() or {}
    check("有壳无正文 -> 400", resp.status_code == 400, f"{resp.status_code} {body}")
    check("有壳无正文提示 LyricContent", "LyricContent" in (body.get("error") or ""), str(body))
    check("有壳无正文不建目录", not os.path.isdir(os.path.join(tmp, "无正文样例")))

    resp = _upload(client, lyric="[1000,900]甲(1000,400)\n".encode("gbk"),
                   lyric_name="gbk_qrc.txt", name="GBK样例")
    body = resp.get_json() or {}
    check("非 UTF-8 QRC -> 400", resp.status_code == 400, f"{resp.status_code} {body}")
    check("非 UTF-8 提示编码", "UTF-8" in (body.get("error") or ""), str(body))

    resp = _upload(client, lyric="第一行\n第二行", lyric_name="plain.txt", name="纯文本样例")
    body = resp.get_json() or {}
    check("纯文本上传 -> 400", resp.status_code == 400, str(resp.status_code))
    check("纯文本提示两种输入", "对比文件" in (body.get("error") or "")
          and "QRC" in (body.get("error") or ""), str(body))
    check("纯文本不建目录", not os.path.isdir(os.path.join(tmp, "纯文本样例")))

    # 旧 lyric 字段别名已移除：只传 lyric 视为缺歌词
    resp = _upload(client, lyric="[字幕] [5000,1000]你好\n[语音] [5000,1000]你(5000,1000)\n",
                   lyric_name="old_field_ocr.txt", field="lyric", name="旧字段样例")
    body = resp.get_json() or {}
    check("旧 lyric 字段 -> 400", resp.status_code == 400, f"{resp.status_code} {body}")
    check("旧 lyric 字段不建目录", not os.path.isdir(os.path.join(tmp, "旧字段样例")))


# ---------------------------------------------------------------- 12. QRC 导入

# 带壳 QRC：第二行故意留字间间隙（相 40ms → 连 100680），锁死"导入不许改写时间"
_QRC_SHELL = (
    "<QrcInfos>\n"
    '<QrcHeadInfo SaveTime="95" Version="100"/>\n'
    '<LyricInfo LyricCount="1">\n'
    '<Lyric_1 LyricType="1" LyricContent="[ti:谁料皇榜中状元]\n'
    "[ar:]\n"
    "[al:未知专辑]\n"
    "[by:]\n"
    "[offset:0]\n"
    "[14880,2480]为(14880,640)救(15520,600)李(16120,320)郎(16440,920)\n"
    "[99040,3060]相(99040,40)连(100680,240)思(101120,980)\n"
    '"/>\n'
    "</LyricInfo>\n"
    "</QrcInfos>"
)
_QRC_NAME = "hmx_test_14880_qrc.txt"


def _qrc_rows(text: str) -> list:
    """QRC 文本 -> [(行 start, 行 dur, [(字, start, dur), ...]), ...]（含壳也行）。"""
    body = lyrics_text.unwrap_qrc(text)
    rows = []
    for raw in body.splitlines():
        m = re.match(r"^\[(\d+),(\d+)\](.*)$", raw)
        if m is None:
            continue
        words = [(ch.strip(), int(ws), int(wd))
                 for ch, ws, wd in re.findall(r"([^()]*)\((\d+),(-?\d+)\)", m.group(3))]
        rows.append((int(m.group(1)), int(m.group(2)), words))
    return rows


def test_qrc_import(tmp: str) -> None:
    case("12. QRC 导入（无预处理 / 原文落盘 / 时间保真 / 交付命名）")
    raw = _QRC_SHELL.encode("utf-8")
    client = server.create_app(tmp).test_client()

    resp = _upload(client, lyric=raw, lyric_name=_QRC_NAME, name="QRC样例")
    body = resp.get_json() or {}
    check("QRC 上传 200", resp.status_code == 200, f"{resp.status_code} {body}")
    check("QRC 响应无 preprocess", "preprocess" not in body, str(sorted(body)))
    stats = body.get("qrc") or {}
    check("QRC 统计行数 = 2", stats.get("lines") == 2, str(stats))
    check("QRC 统计字数 = 7", stats.get("words") == 7, str(stats))
    check("QRC first_ms = 14880", body.get("first_ms") == 14880, str(body.get("first_ms")))
    check("交付名 = 上游原名", body.get("qrc_name") == _QRC_NAME, str(body.get("qrc_name")))

    proj = os.path.join(tmp, "QRC样例")
    with open(os.path.join(proj, store.QRC_IN_NAME), "rb") as fh:
        check("原文落 lyrics_qrc_in.txt 且字节一致", fh.read() == raw)
    check("不写 lyrics_ocr.txt", not os.path.isfile(os.path.join(proj, store.OCR_NAME)))
    check("交付 QRC 落盘", os.path.isfile(os.path.join(proj, _QRC_NAME)))

    items = client.get("/api/projects").get_json() or []
    got = next((it for it in items if it.get("id") == "QRC样例"), None)
    check("QRC 工程出现在列表", got is not None, json.dumps(items, ensure_ascii=False))
    if got:
        check("QRC 工程行数 = 2", got.get("line_count") == 2, str(got.get("line_count")))

    ly = client.get("/api/projects/QRC样例/lyrics").get_json() or {}
    lines = ly.get("lines") or []
    check("GET lyrics 200 且 2 行", len(lines) == 2, str(len(lines)))
    if len(lines) == 2:
        check("kind = qrc", lines[0].get("kind") == "qrc", str(lines[0].get("kind")))
        check("ocr_text 为空", lines[0].get("ocr_text") == "", repr(lines[0].get("ocr_text")))
        check("win_* = QRC 行前缀",
              (lines[0].get("win_start_ms"), lines[0].get("win_end_ms")) == (14880, 17360),
              str((lines[0].get("win_start_ms"), lines[0].get("win_end_ms"))))
        check("字间间隙原样保留",
              lines[1]["words"][0] == {"char": "相", "start_ms": 99040, "end_ms": 99080},
              str(lines[1]["words"][0]))
    check("meta.source = qrc", (ly.get("meta") or {}).get("source") == "qrc",
          str((ly.get("meta") or {}).get("source")))

    # 导出：逐句逐字时间与字文本必须与输入一致（头行不追求幂等）
    resp = client.get("/api/projects/QRC样例/lyrics/export")
    out = resp.data.decode("utf-8")
    check("export 200", resp.status_code == 200, str(resp.status_code))
    check("导出文件名 = 上游原名", _disposition_name(resp) == _QRC_NAME,
          _disposition_name(resp))
    check("导出逐句逐字与输入一致", _qrc_rows(out) == _qrc_rows(_QRC_SHELL),
          str(_qrc_rows(out)))
    check("导出仍固定 [ti:未知]", "[ti:未知]" in out, out[:120])

    # 改首字时间 -> 交付名跟着首字变，旧交付删除，原始输入保留
    doc = ly
    doc["lines"][0]["words"][0]["start_ms"] = 20000
    resp = client.post("/api/projects/QRC样例/lyrics/save", json=doc)
    saved = resp.get_json() or {}
    new_name = "hmx_test_20000_qrc.txt"
    check("save 200", resp.status_code == 200, f"{resp.status_code} {saved}")
    check("交付名随首字变化", saved.get("qrc_name") == new_name, str(saved.get("qrc_name")))
    check("新交付存在", os.path.isfile(os.path.join(proj, new_name)))
    check("旧交付已删除", not os.path.isfile(os.path.join(proj, _QRC_NAME)))
    check("原始输入不被清理", os.path.isfile(os.path.join(proj, store.QRC_IN_NAME)))

    # 只有 lyrics_qrc_in.txt、没有 lyrics.json：仍算当前架构工程（读取给空 v2）
    bare = os.path.join(tmp, "QRC无json")
    os.makedirs(bare)
    with open(os.path.join(bare, store.QRC_IN_NAME), "w", encoding="utf-8") as fh:
        fh.write(_QRC_SHELL)
    doc2 = client.get("/api/projects/QRC无json/lyrics").get_json() or {}
    check("QRC 工程缺 json 给空 v2", doc2.get("version") == 2 and doc2.get("lines") == [],
          str(doc2.get("version")))
    ids = [it["id"] for it in (client.get("/api/projects").get_json() or [])]
    check("QRC 工程（无 json）进列表", "QRC无json" in ids, str(ids))

    # 按路径导入同一份 QRC
    src = os.path.join(tmp, ".qrcsrc")
    os.makedirs(src, exist_ok=True)
    video = os.path.join(src, "ep02.mp4")
    with open(video, "wb") as fh:
        fh.write(_FAKE_MP4)
    qrc_path = os.path.join(src, _QRC_NAME)
    with open(qrc_path, "wb") as fh:
        fh.write(raw)
    resp = client.post("/api/projects/import",
                       json={"video": video, "lyric": qrc_path, "name": "路径QRC"})
    body = resp.get_json() or {}
    check("路径导入 QRC 200", resp.status_code == 200, f"{resp.status_code} {body}")
    check("路径导入落 lyrics_qrc_in.txt",
          os.path.isfile(os.path.join(tmp, "路径QRC", store.QRC_IN_NAME)))
    check("路径导入交付名 = 上游原名", body.get("qrc_name") == _QRC_NAME, str(body.get("qrc_name")))

    # 空白 token（本工具导出的 QRC 里就是 ` (1400,100)` 形态）：不能整份 400
    space_qrc = (
        "<QrcInfos>\n"
        '<QrcHeadInfo SaveTime="1" Version="100"/>\n'
        '<LyricInfo LyricCount="1">\n'
        '<Lyric_1 LyricType="1" LyricContent="[ti:x]\n'
        "[1000,1000]Hello(1000,400) (1400,100)world(1500,500)\n"
        '"/>\n'
        "</LyricInfo>\n"
        "</QrcInfos>"
    )
    resp = _upload(client, lyric=space_qrc, lyric_name="space_1000_qrc.txt", name="空白token样例")
    body = resp.get_json() or {}
    check("空白 token QRC 上传 200", resp.status_code == 200, f"{resp.status_code} {body}")
    space_doc = client.get("/api/projects/空白token样例/lyrics").get_json() or {}
    space_words = (space_doc.get("lines") or [{}])[0].get("words") or []
    check("空白 token 落盘为单词字",
          [w.get("char") for w in space_words] == ["Hello", " ", "world"], str(space_words))
    space_out = client.get("/api/projects/空白token样例/lyrics/export").data.decode("utf-8")
    check("空白 token 导出与输入逐字一致",
          _qrc_rows(space_out) == _qrc_rows(space_qrc), str(_qrc_rows(space_out)))

    # 只有 [语音] 行的文本：门口不收（走 QRC 适配也筛不出数据行）
    resp = _upload(client, lyric="[语音] [1000,500]啊(1000,500)\n",
                   lyric_name="voice_only.txt", name="只有语音样例")
    body = resp.get_json() or {}
    check("[语音]-only 文本 -> 400", resp.status_code == 400, f"{resp.status_code} {body}")
    check("[语音]-only 提示字幕/QRC",
          "字幕" in (body.get("error") or "") and "QRC" in (body.get("error") or ""),
          str(body))


# ---------------------------------------------------------------- main


def main() -> int:
    print("歌词校对台 后端自测")
    tmp = tempfile.mkdtemp(prefix="lyrics_test_")
    try:
        test_roundtrip(tmp)
        test_validate_v2()
        test_traversal(tmp)
        test_track()
        test_http(tmp)
        test_legacy_and_v1(tmp)
        test_projects_order()
        test_delete_project(tmp)
        test_path_import(tmp)
        test_preprocessed_upload(tmp)
        test_preprocessed_save(tmp)
        test_placeholder_filter(tmp)
        test_upload_failures(tmp)
        test_qrc_import(tmp)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)

    print(f"\n结果：{_ok} 项通过，{len(_bad)} 项失败")
    if _bad:
        for name in _bad:
            print(f"  失败：{name}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
