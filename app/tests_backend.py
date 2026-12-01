# -*- coding: utf-8 -*-
"""后端自测：直接 `python app/tests_backend.py` 跑，不依赖 pytest。

覆盖：QRC 解析、纯文本均分、lyrics.json 往返、路径穿越拒绝、track 越界拒绝，
外加 HTTP 层冒烟（ping / projects / Range 206 / export 头部）。
真实素材缺失时相关用例自动跳过。
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import lyrics_format  # noqa: E402
import lyrics_store as store  # noqa: E402
import server  # noqa: E402

DATA = os.path.join(ROOT, "data")
E2E = os.path.join(DATA, "e2e")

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


# ---------------------------------------------------------------- 1. QRC 解析


def test_parse() -> None:
    case("1. QRC 初稿解析")
    draft = os.path.join(E2E, "lyrics_qrc_15160.txt")
    if not os.path.isfile(draft):
        print("  [SKIP] 素材 data/e2e/lyrics_qrc_15160.txt 不存在")
        return
    doc = store.parse_lyrics_text(open(draft, "rb").read().decode("utf-8-sig"), "e2e")
    check("行数 = 15", len(doc["lines"]) == 15, f"实际 {len(doc['lines'])}")
    first = doc["lines"][0]
    check("首行 start = 15160", first["start_ms"] == 15160, str(first["start_ms"]))
    check("首行 5 个字", len(first["words"]) == 5, str(len(first["words"])))
    check("首行文本 = 富贵富家住", first["text"] == "富贵富家住", first["text"])
    check("首字 end = 15200? 15560", first["words"][0]["end_ms"] == 15560, str(first["words"][0]))
    check("行 end = 末字 end", first["end_ms"] == first["words"][-1]["end_ms"])
    check("ti 头解析 = 自报家门", doc["meta"]["title"] == "自报家门", doc["meta"]["title"])
    check("无 raw_text（是带时间的稿）", "raw_text" not in doc)

    # 纯文本 → lines 空 + raw_text
    plain = store.parse_lyrics_text("第一行\n\n第二行\n")
    check("纯文本 lines 为空", plain["lines"] == [])
    check("纯文本带 raw_text", plain["raw_text"] == "第一行\n第二行", repr(plain.get("raw_text")))


# ---------------------------------------------------------------- 2. 均分导入


def test_import() -> None:
    case("2. 纯文本导入均分")
    doc = store.import_plain_text("一二\n三四五\n六", 3000)
    check("3 行", len(doc["lines"]) == 3)
    check("行1 = 0..1000", (doc["lines"][0]["start_ms"], doc["lines"][0]["end_ms"]) == (0, 1000),
          str(doc["lines"][0]))
    check("行2 = 1000..2000", (doc["lines"][1]["start_ms"], doc["lines"][1]["end_ms"]) == (1000, 2000),
          str(doc["lines"][1]))
    check("行3 = 2000..3000", (doc["lines"][2]["start_ms"], doc["lines"][2]["end_ms"]) == (2000, 3000),
          str(doc["lines"][2]))
    w = doc["lines"][1]["words"]
    check("行2 有 3 个字", len(w) == 3, str(len(w)))
    check("行2 首字 start = 1000", w[0]["start_ms"] == 1000, str(w[0]))
    check("行2 末字 end = 2000", w[-1]["end_ms"] == 2000, str(w[-1]))
    check("行3 单字铺满", (doc["lines"][2]["words"][0]["start_ms"],
                          doc["lines"][2]["words"][0]["end_ms"]) == (2000, 3000))
    # 非法时长
    try:
        store.import_plain_text("x", 0)
        check("duration=0 应报错", False)
    except ValueError:
        check("duration=0 报错", True)
    # 空文本
    try:
        store.import_plain_text(" \n\n ", 1000)
        check("空文本应报错", False)
    except ValueError:
        check("空文本报错", True)


# ---------------------------------------------------------------- 3. json 往返


def test_roundtrip(tmp: str) -> None:
    case("3. lyrics.json 往返 + 规范化")
    doc = {
        "version": 1,
        "meta": {"title": "测试", "artist": "某人", "offset_ms": 30},
        "lines": [
            {"start_ms": 100, "end_ms": 9999, "text": "你好",
             "words": [{"char": "你", "start_ms": 100, "end_ms": 300},
                       {"char": "好", "start_ms": 300, "end_ms": 600}]},
        ],
    }
    path = os.path.join(tmp, "lyrics.json")
    saved = store.write_json_doc(path, doc)
    check("行 end 重算成末字 end", saved["lines"][0]["end_ms"] == 600,
          str(saved["lines"][0]["end_ms"]))
    check("写入时间戳", bool(saved["meta"]["updated_at"]))
    back = store.read_json_doc(path)
    check("往返行数一致", len(back["lines"]) == 1)
    check("往返文本一致", back["lines"][0]["text"] == "你好")
    check("往返字时间一致", back["lines"][0]["words"] == doc["lines"][0]["words"])
    check("文件是 UTF-8 中文可读", "测试".encode("utf-8") in open(path, "rb").read())

    # 缺 text 时用字拼回
    doc2 = {"meta": {"title": ""}, "lines": [{"start_ms": 0, "end_ms": 0, "words":
                                              [{"char": "甲", "start_ms": 0, "end_ms": 5}]}]}
    s2 = store.normalize(doc2)
    check("缺 text 自动拼回", s2["lines"][0]["text"] == "甲", s2["lines"][0]["text"])

    # 导出走 lyrics_format
    qrc = store.export_qrc(back)
    check("导出带 <QrcInfos> 壳", qrc.startswith("<QrcInfos>"))
    check("导出行前缀 [100,500]", "[100,500]" in qrc, qrc[:200])
    check("导出含头 [ti:测试]", "[ti:测试]" in qrc)
    check("导出文件名 lyrics_qrc_100.txt",
          store.export_filename(back) == "lyrics_qrc_100.txt", store.export_filename(back))


# ---------------------------------------------------------------- 4. 路径穿越


def test_traversal(tmp: str) -> None:
    case("4. 路径穿越 / 非法名被拒")
    for bad in ["../etc", "..\\etc", "a/b", "/abs", ".", "..", "", "x:y", "a\x00b"]:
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


# ---------------------------------------------------------------- 5. track 越界


def test_track() -> None:
    case("5. track 越界被拒")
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

    # spectrum 形状
    resp = client.get("/api/projects/e2e/spectrum?track=1")
    sp = resp.get_json() or {}
    raw = base64.b64decode(sp.get("data") or "")
    check("spectrum 200", resp.status_code == 200)
    check("spectrum rows = 64", sp.get("rows") == 64, str(sp.get("rows")))
    check("spectrum hop = 20", sp.get("hop_ms") == 20, str(sp.get("hop_ms")))
    check("spectrum 字节数 = rows*cols",
          len(raw) == (sp.get("rows") or 0) * (sp.get("cols") or 0),
          f"{len(raw)} vs {sp.get('cols')}x{sp.get('rows')}")

    # 未知项目 404
    resp = client.get("/api/projects/不存在的项目/lyrics")
    check("未知项目 -> 404", resp.status_code == 404, str(resp.status_code))
    check("404 是 JSON error", isinstance((resp.get_json() or {}).get("error"), str))


# ---------------------------------------------------------------- 6. HTTP 冒烟


def test_http(tmp: str) -> None:
    case("6. HTTP 冒烟（ping/projects/import/export）")
    proj = os.path.join(tmp, "样例")
    os.makedirs(proj, exist_ok=True)
    with open(os.path.join(proj, "lyrics_qrc_5000.txt"), "w", encoding="utf-8") as fh:
        fh.write("[ti:样例]\n[5000,1000]你(5000,400)好(5400,600)\n")

    app = server.create_app(tmp)
    client = app.test_client()

    check("/api/ping", client.get("/api/ping").get_json() == {"ok": True})

    items = client.get("/api/projects").get_json() or []
    got = next((i for i in items if i["id"] == "样例"), None)
    check("列表含样例项目", got is not None, json.dumps(items, ensure_ascii=False))
    if got:
        check("列表字段齐全", set(got) >= {"id", "name", "video", "tracks", "lyric_file",
                                       "has_json", "line_count", "duration_ms"},
              str(sorted(got)))
        check("初稿行数 = 1", got["line_count"] == 1, str(got["line_count"]))

    doc = client.get("/api/projects/样例/lyrics").get_json()
    check("GET lyrics 从初稿解析出 1 行", len(doc["lines"]) == 1)

    body = {"text": "甲\n乙丙", "duration_ms": 2000}
    resp = client.post("/api/projects/样例/lyrics/import", json=body)
    saved = resp.get_json() or {}
    check("import 200", resp.status_code == 200, str(resp.status_code))
    check("import 落 2 行", len(saved.get("lines") or []) == 2)
    check("import 写 lyrics.json", os.path.isfile(os.path.join(proj, "lyrics.json")))
    check("import 写 lyrics_raw.txt", os.path.isfile(os.path.join(proj, "lyrics_raw.txt")))
    check("import 均分 0..1000 / 1000..2000",
          [(ln["start_ms"], ln["end_ms"]) for ln in saved["lines"]] == [(0, 1000), (1000, 2000)],
          str([(ln["start_ms"], ln["end_ms"]) for ln in saved["lines"]]))

    # PUT 保存
    saved["lines"][0]["end_ms"] = 777
    resp = client.put("/api/projects/样例/lyrics", json=saved)
    check("PUT 200", resp.status_code == 200, str(resp.status_code))
    check("PUT 回写规范化结果", resp.get_json()["lines"][0]["end_ms"] != 9999)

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
    check("export 与 lyrics_to_qrc 一致",
          text == lyrics_format.lyrics_to_qrc(store.read_json_doc(os.path.join(proj, "lyrics.json"))))
    check("export 落盘 lyrics.txt", os.path.isfile(os.path.join(proj, "lyrics.txt")))

    # 二次导出不同内容 → 备份 .bak
    doc2 = store.read_json_doc(os.path.join(proj, "lyrics.json"))
    doc2["lines"][0]["words"][-1]["end_ms"] = 900
    store.write_json_doc(os.path.join(proj, "lyrics.json"), doc2)
    client.get("/api/projects/样例/lyrics/export")
    check("内容变化时生成 .bak", os.path.isfile(os.path.join(proj, "lyrics.txt.bak")))


# ---------------------------------------------------------------- 7. 初稿读写

_BOM = b"\xef\xbb\xbf"


def test_draft_sync(tmp: str) -> None:
    case("7. 初稿读写端点（GET /draft、POST /sync、备份、BOM/CRLF）")
    proj = os.path.join(tmp, "初稿样例")
    os.makedirs(proj, exist_ok=True)
    src = "[ti:歌名]\r\n[5000,1200]你(5000,400)好(5400,800)\r\n"
    raw = _BOM + src.encode("utf-8")               # 源：带 BOM + CRLF
    draft_path = os.path.join(proj, "lyrics_qrc_5000.txt")
    with open(draft_path, "wb") as fh:
        fh.write(raw)

    app = server.create_app(tmp)
    client = app.test_client()

    # GET draft
    resp = client.get("/api/projects/初稿样例/lyrics/draft")
    snap = resp.get_json() or {}
    check("GET draft 200", resp.status_code == 200, str(resp.status_code))
    check("GET draft 字段齐全", set(snap) >= {"name", "text", "hash", "mtime_ns"}, str(sorted(snap)))
    check("GET draft name", snap.get("name") == "lyrics_qrc_5000.txt", str(snap.get("name")))
    check("GET draft hash = sha1(原始字节)", snap.get("hash") == hashlib.sha1(raw).hexdigest())
    check("GET draft mtime_ns", snap.get("mtime_ns") == os.stat(draft_path).st_mtime_ns)
    check("GET draft text 去 BOM 保留 CRLF",
          '\r\n[5000,1200]' in (snap.get("text") or ""), repr((snap.get("text") or "")[:60]))

    # 无初稿工程：GET 404 / POST 409
    os.makedirs(os.path.join(tmp, "没初稿"), exist_ok=True)
    resp = client.get("/api/projects/没初稿/lyrics/draft")
    check("无初稿 GET -> 404", resp.status_code == 404, str(resp.status_code))
    check("无初稿 404 是 JSON error", isinstance((resp.get_json() or {}).get("error"), str))
    resp = client.post("/api/projects/没初稿/lyrics/sync", json={"version": 1, "lines": []})
    check("无初稿 POST -> 409", resp.status_code == 409, str(resp.status_code))
    check("无初稿 409 是 JSON error", isinstance((resp.get_json() or {}).get("error"), str))

    # POST sync：一条带字行 + 一条纯文本待对齐行（words 空）
    doc = {
        "version": 1,
        "meta": {"title": "歌名", "artist": "某人", "offset_ms": 10},
        "lines": [
            {"start_ms": 5000, "end_ms": 9999, "text": "你好",
             "words": [{"char": "你", "start_ms": 5000, "end_ms": 5400},
                       {"char": "好", "start_ms": 5400, "end_ms": 6200}]},
            {"start_ms": 0, "end_ms": 0, "text": "待对齐的一行", "words": []},
        ],
    }
    resp = client.post("/api/projects/初稿样例/lyrics/sync", json=doc)
    snap2 = resp.get_json() or {}
    check("sync 200", resp.status_code == 200, str(resp.status_code))
    norm = store.normalize(doc)
    expect = lyrics_format.lyrics_to_qrc(norm).replace("\n", "\r\n")
    check("sync text 与 lyrics_to_qrc 口径一致（CRLF）", snap2.get("text") == expect,
          repr((snap2.get("text") or "")[:160]))
    with open(draft_path, "rb") as fh:
        disk = fh.read()
    check("写回保留 BOM", disk.startswith(_BOM))
    check("写回保留 CRLF（无裸 LF）", b"\r\n" in disk and b"\n" not in disk.replace(b"\r\n", b""))
    check("写回文本带 <QrcInfos> 壳", disk.decode("utf-8-sig").startswith("<QrcInfos>"))
    check("写回 hash = sha1(磁盘字节)", snap2.get("hash") == hashlib.sha1(disk).hexdigest())
    check("写回 mtime_ns 与磁盘一致", snap2.get("mtime_ns") == os.stat(draft_path).st_mtime_ns)

    # 备份：只建一次，内容 = 写回前原文
    backup = draft_path + ".backup"
    check("首次写回生成 .backup", os.path.isfile(backup))
    with open(backup, "rb") as fh:
        bak = fh.read()
    check(".backup 内容 = 写回前原文", bak == raw)
    check(".backup 不会被 find_lyric_draft 选中", store.find_lyric_draft(proj) == draft_path,
          str(store.find_lyric_draft(proj)))

    # lyrics.json 同步写（规范化后结构与模型一致）
    jp = os.path.join(proj, "lyrics.json")
    check("sync 写 lyrics.json", os.path.isfile(jp))
    back = store.read_json_doc(jp)
    check("lyrics.json 行数 = 2", len(back["lines"]) == 2, str(len(back["lines"])))
    check("lyrics.json 行 end = 末字 end", back["lines"][0]["end_ms"] == 6200,
          str(back["lines"][0]["end_ms"]))
    check("lyrics.json 保留待对齐空字行",
          back["lines"][1]["words"] == [] and back["lines"][1]["text"] == "待对齐的一行",
          json.dumps(back["lines"][1], ensure_ascii=False))

    # 写回文本 parse 回来与模型一致（纯文本行往返）
    reparsed = store.parse_lyrics_text(snap2["text"])
    check("往返行数 = 2", len(reparsed["lines"]) == 2, str(len(reparsed["lines"])))
    check("往返首行字时间一致", reparsed["lines"][0]["words"] == norm["lines"][0]["words"])
    check("往返待对齐行 words 空 + 文本保留",
          reparsed["lines"][1]["words"] == [] and reparsed["lines"][1]["text"] == "待对齐的一行",
          json.dumps(reparsed["lines"][1], ensure_ascii=False))

    # 二次 sync：backup 不覆盖（新内容已写回，backup 保持最初原文）
    doc["lines"][0]["words"][1]["end_ms"] = 6400
    resp = client.post("/api/projects/初稿样例/lyrics/sync", json=doc)
    resp2 = resp.get_json() or {}
    check("二次 sync 200", resp.status_code == 200, str(resp.status_code))
    check("二次写回已更新", "好(5400,1000)" in (resp2.get("text") or ""),
          repr((resp2.get("text") or "")[-80:]))
    with open(backup, "rb") as fh:
        check("二次 sync 后 .backup 内容不变", fh.read() == raw)
    check("二次 sync hash 变化", resp2.get("hash") != snap2.get("hash"))

    # 非法 body -> 400
    resp = client.post("/api/projects/初稿样例/lyrics/sync", json={"lines": "x"})
    check("sync body.lines 非数组 -> 400", resp.status_code == 400, str(resp.status_code))

    # LF 且无 BOM 的源：写回保持 LF / 无 BOM
    proj2 = os.path.join(tmp, "LF样例")
    os.makedirs(proj2, exist_ok=True)
    lf_path = os.path.join(proj2, "lyrics_qrc_900.txt")
    with open(lf_path, "wb") as fh:
        fh.write("[ti:甲]\n[900,700]乙(900,700)\n".encode("utf-8"))
    doc_lf = {"meta": {"title": "甲"}, "lines": [
        {"start_ms": 900, "end_ms": 1600, "text": "乙",
         "words": [{"char": "乙", "start_ms": 900, "end_ms": 1600}]}]}
    resp = client.post("/api/projects/LF样例/lyrics/sync", json=doc_lf)
    snap3 = resp.get_json() or {}
    with open(lf_path, "rb") as fh:
        disk3 = fh.read()
    check("LF 源 sync 200", resp.status_code == 200, str(resp.status_code))
    check("LF 源写回不带 BOM", not disk3.startswith(_BOM))
    check("LF 源写回保持 LF", b"\r\n" not in disk3)
    check("LF 源写回文本与 lyrics_to_qrc 一致",
          snap3.get("text") == lyrics_format.lyrics_to_qrc(store.normalize(doc_lf)))


# ---------------------------------------------------------------- main


def main() -> int:
    print("歌词校对台 后端自测")
    tmp = tempfile.mkdtemp(prefix="lyrics_test_")
    try:
        test_parse()
        test_import()
        test_roundtrip(tmp)
        test_traversal(tmp)
        test_track()
        test_http(tmp)
        test_draft_sync(tmp)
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
