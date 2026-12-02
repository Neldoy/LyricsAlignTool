# -*- coding: utf-8 -*-
"""后端自测：直接 `python app/tests_backend.py` 跑，不依赖 pytest。

覆盖：QRC 解析、纯文本均分、lyrics.json 往返、路径穿越拒绝、track 越界拒绝，
外加 HTTP 层冒烟（ping / projects / Range 206 / export 头部），并断言已删的 spectrum 路由确实不在路由表里。
另有预处理 v2 链路（上传/保存/导出、占位过滤、命名与失败路径）用例。
真实素材缺失时相关用例自动跳过。
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import shutil
import sys
import tempfile
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)

import lyrics_format  # noqa: E402
import lyrics_store as store  # noqa: E402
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

    # 频谱已随 12-02 改版整体删除：路由表里不许再有它（不依赖真实素材，永远会跑）
    routes = [str(r) for r in app.url_map.iter_rules()]
    check("频谱路由已删除", not any("spectrum" in r for r in routes),
          str([r for r in routes if "spectrum" in r]))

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


# ---------------------------------------------------------------- 6b. 列表顺序


def test_projects_order() -> None:
    case("6b. 项目列表按时间倒序（最新在最上面）")
    data = tempfile.mkdtemp(prefix="lyrics_order_")
    try:
        for name, ts in [("旧项目", 1000000000), ("新项目", 1700000000)]:
            proj = os.path.join(data, name)
            os.makedirs(proj)
            with open(os.path.join(proj, "lyrics_qrc_0.txt"), "w", encoding="utf-8") as fh:
                fh.write("[0,1000]你好\n")
            os.utime(proj, (ts, ts))          # 固定目录 mtime
        client = server.create_app(data).test_client()
        ids = [it["id"] for it in (client.get("/api/projects").get_json() or [])]
        check("最新的项目在最上面", ids == ["新项目", "旧项目"], str(ids))
    finally:
        shutil.rmtree(data, ignore_errors=True)


# ---------------------------------------------------------------- 6b. 删除项目


def test_delete_project(tmp: str) -> None:
    case("6c. 删除项目（DELETE /api/projects/<id>）")
    proj = os.path.join(tmp, "待删项目")
    os.makedirs(proj, exist_ok=True)
    with open(os.path.join(proj, "lyrics_qrc_5000.txt"), "w", encoding="utf-8") as fh:
        fh.write("[ti:待删]\n[5000,1000]你(5000,400)好(5400,600)\n")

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


# ---------------------------------------------------------------- 8. 初稿读写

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


# ---------------------------------------------------------------- 6c. 按路径导入


def test_path_import(tmp: str) -> None:
    case("6d. 按路径导入（POST /api/projects/import）")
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
    check("路径导入走预处理", body.get("mode") == "preprocessed", str(body.get("mode")))
    check("路径导入生成 QRC", bool(body.get("qrc_name")), str(body.get("qrc_name")))

    # .ts 也能导入；歌词为空 = 只导入视频
    ts = os.path.join(src, "clip.ts")
    with open(ts, "wb") as fh:
        fh.write(_FAKE_MP4)
    resp = client.post("/api/projects/import", json={"video": ts, "name": "TS样例"})
    body = resp.get_json() or {}
    check(".ts 导入 200", resp.status_code == 200, f"{resp.status_code} {body}")
    check(".ts 落盘 video.ts", os.path.isfile(os.path.join(tmp, "TS样例", "video.ts")))
    check("只导入视频 = legacy", body.get("mode") == "legacy", str(body.get("mode")))

    # 失败路径：文件不存在 / 扩展名不支持 → 不建项目目录
    resp = client.post("/api/projects/import", json={"video": os.path.join(src, "nope.mp4")})
    check("路径不存在 404", resp.status_code == 404, str(resp.status_code))
    check("路径不存在有中文错误", isinstance((resp.get_json() or {}).get("error"), str))
    check("路径不存在不建目录", not os.path.isdir(os.path.join(tmp, "nope")))

    avi = os.path.join(src, "clip.avi")
    with open(avi, "wb") as fh:
        fh.write(_FAKE_MP4)
    resp = client.post("/api/projects/import", json={"video": avi, "name": "AVI样例"})
    check("不支持扩展名 400", resp.status_code == 400, str(resp.status_code))
    check("不支持扩展名不建目录", not os.path.isdir(os.path.join(tmp, "AVI样例")))


# ---------------------------------------------------------------- 8. 预处理 v2

_FAKE_MP4 = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 64
_MUGUI = "MuGuiYingGuaShuaiLiuWenHuiBanDi1Ji_seg01_zbjm_ocr.txt"
_NVFU = "NvFuMa_seg05_gzszzsg_ocr.txt"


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
    case("8. 上传预处理工程（模式/统计/目录/文件名/列表）")
    if not os.path.isfile(os.path.join(FIXTURES, _MUGUI)):
        print("  [SKIP] 素材 MuGuiYing..._ocr.txt 不存在")
        return
    raw = _fixture_bytes(_MUGUI)
    app = server.create_app(tmp)
    client = app.test_client()

    resp = _upload(client, lyric=raw, lyric_name=_MUGUI, name="预处理样例")
    body = resp.get_json() or {}
    check("上传 200", resp.status_code == 200, f"{resp.status_code} {body}")
    check("mode = preprocessed", body.get("mode") == "preprocessed", str(body.get("mode")))
    check("id 存在", body.get("id") == "预处理样例", str(body.get("id")))
    pre = body.get("preprocess") or {}
    check("ocr_lines = 16", pre.get("ocr_lines") == 16, str(pre))
    check("aligned = 11", pre.get("aligned") == 11, str(pre))
    check("replaced = 11", pre.get("replaced") == 11, str(pre))

    proj = os.path.join(tmp, "预处理样例")
    check("video.mp4 落盘", os.path.isfile(os.path.join(proj, "video.mp4")))
    with open(os.path.join(proj, "lyrics_ocr.txt"), "rb") as fh:
        check("lyrics_ocr.txt 字节与上传一致", fh.read() == raw)
    doc = store.read_json_doc(os.path.join(proj, "lyrics.json"))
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
    check("预处理工程无初稿可选中", store.find_lyric_draft(proj) is None,
          str(store.find_lyric_draft(proj)))

    items = client.get("/api/projects").get_json() or []
    got = next((it for it in items if it.get("id") == "预处理样例"), None)
    check("列表含预处理工程", got is not None, json.dumps(items, ensure_ascii=False))
    if got:
        check("列表既有字段不丢",
              set(got) >= {"id", "name", "video", "tracks", "lyric_file",
                           "has_json", "line_count", "duration_ms"},
              str(sorted(got)))
        check("列表 mode = preprocessed", got.get("mode") == "preprocessed", str(got.get("mode")))
        check("列表 has_ocr = True", got.get("has_ocr") is True, str(got.get("has_ocr")))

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
    new_name = f"MuGuiYingGuaShuaiLiuWenHuiBanDi1Ji_seg01_zbjm_20000_qrc.txt"
    check("qrc_name 随首字变化", saved.get("qrc_name") == new_name, str(saved.get("qrc_name")))
    check("first_ms = 20000", saved.get("first_ms") == 20000, str(saved.get("first_ms")))
    check("新 QRC 文件存在", os.path.isfile(os.path.join(proj, new_name)))
    check("旧 QRC 已删除", not os.path.isfile(os.path.join(proj, old_name)), old_name)
    disk = store.read_json_doc(os.path.join(proj, "lyrics.json"))
    check("json 落盘首字 = 测/20000",
          (disk["lines"][0]["words"][0]["char"], disk["lines"][0]["words"][0]["start_ms"]) == ("测", 20000),
          str(disk["lines"][0]["words"][0]))
    with open(os.path.join(proj, new_name), "r", encoding="utf-8") as fh:
        qrc = fh.read()
    check("QRC 已重写含新字", "测(20000," in qrc, qrc[:400])
    check("save 后列表 mode 仍 preprocessed",
          next((it for it in (client.get("/api/projects").get_json() or [])
                if it.get("id") == "保存样例"), {}).get("mode") == "preprocessed")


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
    check("占位工程 mode", body.get("mode") == "preprocessed", str(body.get("mode")))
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


def test_upload_failures(tmp: str) -> None:
    case("11. 上传失败路径 / 无语音 warning")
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
    check("无 [语音] mode", body.get("mode") == "preprocessed", str(body.get("mode")))
    check("无 [语音] 带 warning", bool(body.get("warning")), str(body))
    pre = body.get("preprocess") or {}
    check("无 [语音] 全占位", pre.get("placeholders") == 1, str(pre))
    check("无 [语音] qrc_name 首字 0", body.get("qrc_name") == "novoice_0_qrc.txt",
          str(body.get("qrc_name")))
    proj = os.path.join(tmp, "无语音样例")
    disk = store.read_json_doc(os.path.join(proj, "lyrics.json"))
    check("无 [语音] 行 kind = placeholder", disk["lines"][0].get("kind") == "placeholder",
          str(disk["lines"][0].get("kind")))
    with open(os.path.join(proj, "novoice_0_qrc.txt"), "r", encoding="utf-8") as fh:
        qrc = fh.read()
    check("无 [语音] QRC 过滤掉占位行", "？(" not in qrc and len(_qrc_data_rows(qrc)) == 0, qrc[:200])

    resp = _upload(client, name="无歌词样例")
    body = resp.get_json() or {}
    check("无歌词文件 -> 200 legacy", resp.status_code == 200 and body.get("mode") == "legacy",
          f"{resp.status_code} {body}")
    check("无歌词文件仍返回 id", bool(body.get("id")), str(body))


def test_legacy_upload(tmp: str) -> None:
    case("12. legacy 上传回归（<QrcInfos> / 纯文本）")
    legacy_text = (
        "<QrcInfos>\n"
        '<QrcHeadInfo SaveTime="1" Version="100"/>\n'
        '<LyricInfo LyricCount="1">\n'
        '<Lyric_1 LyricType="1" LyricContent="[ti:旧]\n'
        "[5000,1000]你(5000,400)好(5400,600)\n"
        '"/>\n'
        "</LyricInfo>\n"
        "</QrcInfos>"
    )
    app = server.create_app(tmp)
    client = app.test_client()
    resp = _upload(client, lyric=legacy_text, lyric_name="lyrics_qrc_5000.txt",
                   field="lyric", name="旧工程样例")
    body = resp.get_json() or {}
    check("legacy 上传 200", resp.status_code == 200, f"{resp.status_code} {body}")
    check("legacy mode", body.get("mode") == "legacy", str(body.get("mode")))
    proj = os.path.join(tmp, "旧工程样例")
    draft = os.path.join(proj, "lyrics_qrc_5000.txt")
    check("legacy 初稿落盘", os.path.isfile(draft))
    check("legacy 初稿字节一致",
          open(draft, "rb").read() == legacy_text.encode("utf-8"))
    check("legacy 初稿仍可被选中", store.find_lyric_draft(proj) == draft,
          str(store.find_lyric_draft(proj)))
    check("legacy 列表 mode", next((it for it in (client.get("/api/projects").get_json() or [])
                                    if it.get("id") == "旧工程样例"), {}).get("mode") == "legacy")

    snap = client.get("/api/projects/旧工程样例/lyrics/draft").get_json() or {}
    check("legacy GET draft 200", snap.get("name") == "lyrics_qrc_5000.txt", str(snap.get("name")))
    doc = client.get("/api/projects/旧工程样例/lyrics").get_json() or {}
    check("legacy GET lyrics v1", doc.get("version") == 1 and len(doc.get("lines") or []) == 1,
          str(doc.get("version")))
    doc["lines"][0]["words"][0]["end_ms"] = 5200
    resp = client.post("/api/projects/旧工程样例/lyrics/sync", json=doc)
    check("legacy sync 200", resp.status_code == 200, str(resp.status_code))
    check("legacy sync 不升 v2",
          store.read_json_doc(os.path.join(proj, "lyrics.json")).get("version") == 1)
    resp = client.get("/api/projects/旧工程样例/lyrics/export")
    check("legacy export 200", resp.status_code == 200, str(resp.status_code))
    check("legacy export 仍写 lyrics.txt", os.path.isfile(os.path.join(proj, "lyrics.txt")))

    resp = _upload(client, lyric="第一行\n第二行", lyric_name="plain.txt",
                   field="lyric", name="纯文本样例")
    body = resp.get_json() or {}
    check("纯文本上传 200 legacy",
          resp.status_code == 200 and body.get("mode") == "legacy", f"{resp.status_code} {body}")
    check("纯文本初稿落盘", os.path.isfile(os.path.join(tmp, "纯文本样例", "plain.txt")))


def test_normalize_v2() -> None:
    case("13. normalize 保留 version 与 v2 扩展字段")
    doc = {
        "version": 2,
        "meta": {"title": "T", "artist": "A", "album": "AL", "offset_ms": "12.6",
                 "source": "ocr+asr", "ocr_filename": "x_ocr.txt"},
        "lines": [{
            "start_ms": 100, "end_ms": 999, "text": "",
            "words": [{"char": "你", "start_ms": 100, "end_ms": 200}],
            "ocr_text": "泥", "asr_raw_text": "你", "ocr_start_ms": 90,
            "ocr_end_ms": 1000, "kind": "ocr", "aligned": 1, "flags": "replaced",
        }],
    }
    out = store.normalize(doc)
    check("v2 version 保留 2", out["version"] == 2, str(out["version"]))
    check("v2 meta.source 保留", out["meta"].get("source") == "ocr+asr", str(out["meta"]))
    check("v2 meta.ocr_filename 保留", out["meta"].get("ocr_filename") == "x_ocr.txt",
          str(out["meta"]))
    check("offset 取整", out["meta"].get("offset_ms") == 13, str(out["meta"].get("offset_ms")))
    ln = out["lines"][0]
    check("v2 行扩展字段保留",
          (ln.get("ocr_text"), ln.get("asr_raw_text"), ln.get("ocr_start_ms"),
           ln.get("ocr_end_ms"), ln.get("kind")) == ("泥", "你", 90, 1000, "ocr"),
          json.dumps(ln, ensure_ascii=False))
    check("aligned 规范为 bool", ln.get("aligned") is True, str(ln.get("aligned")))
    check("flags 规范为数组", ln.get("flags") == ["replaced"], str(ln.get("flags")))
    check("行 end = 末字 end / text 拼回",
          ln["end_ms"] == 200 and ln["text"] == "你", json.dumps(ln, ensure_ascii=False))

    v1 = store.normalize({"version": 1, "meta": {"title": "x"},
                          "lines": [{"start_ms": 0, "end_ms": 5, "text": "甲", "words": []}]})
    check("v1 不升级", v1["version"] == 1, str(v1["version"]))
    check("v1 行不补扩展字段", "kind" not in v1["lines"][0], str(sorted(v1["lines"][0])))

    # R4：v2 有 words 时 text 恒由 words 重算；album 缺失补默认
    out2 = store.normalize({
        "version": 2,
        "meta": {"title": "T"},
        "lines": [{"start_ms": 0, "end_ms": 10, "text": "错文本",
                   "words": [{"char": "对", "start_ms": 0, "end_ms": 10}]}],
    })
    check("v2 text 由 words 强制重算", out2["lines"][0]["text"] == "对",
          out2["lines"][0]["text"])
    check("v2 缺 album 补未知专辑", out2["meta"].get("album") == "未知专辑", str(out2["meta"]))
    # v1 仍保留调用方给的 text（legacy 字节不变）
    out3 = store.normalize({"version": 1, "meta": {"title": "x"},
                            "lines": [{"start_ms": 0, "end_ms": 10, "text": "保留",
                                       "words": [{"char": "字", "start_ms": 0, "end_ms": 10}]}]})
    check("v1 text 不被重算", out3["lines"][0]["text"] == "保留", out3["lines"][0]["text"])


def test_legacy_generated_name_draft(tmp: str) -> None:
    case("14. legacy 现网初稿 <x>_14560_qrc.txt 仍可选中")
    proj = os.path.join(tmp, "现网legacy")
    os.makedirs(proj, exist_ok=True)
    name = "ep01_NvFuMa_seg01_cfsndxy_14560_qrc.txt"
    draft = os.path.join(proj, name)
    text = "[ti:旧]\n[14560,1000]你(14560,400)好(14960,600)\n"
    with open(draft, "wb") as fh:
        fh.write(text.encode("utf-8"))
    check("legacy 初稿被选中", store.find_lyric_draft(proj) == draft,
          str(store.find_lyric_draft(proj)))

    client = server.create_app(tmp).test_client()
    doc = client.get("/api/projects/现网legacy/lyrics").get_json() or {}
    check("legacy GET lyrics 可解析", len(doc.get("lines") or []) == 1,
          json.dumps(doc, ensure_ascii=False))
    check("legacy GET lyrics 文本正确",
          (doc.get("lines") or [{}])[0].get("text") == "你好",
          json.dumps((doc.get("lines") or [{}])[0], ensure_ascii=False))
    got = next((it for it in (client.get("/api/projects").get_json() or [])
                if it.get("id") == "现网legacy"), None)
    check("legacy 列表 mode = legacy", got is not None and got.get("mode") == "legacy",
          str(got))
    check("legacy 列表 lyric_file 正确", got is not None and got.get("lyric_file") == name,
          str(got.get("lyric_file") if got else None))
    check("legacy 列表行数 = 1", got is not None and got.get("line_count") == 1,
          str(got.get("line_count") if got else None))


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
        test_projects_order()
        test_delete_project(tmp)
        test_path_import(tmp)
        test_draft_sync(tmp)
        test_preprocessed_upload(tmp)
        test_preprocessed_save(tmp)
        test_placeholder_filter(tmp)
        test_upload_failures(tmp)
        test_legacy_upload(tmp)
        test_normalize_v2()
        test_legacy_generated_name_draft(tmp)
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
