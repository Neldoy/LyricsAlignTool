# -*- coding: utf-8 -*-
"""歌词校对台后端：Flask 应用与路由（契约见 docs/DESIGN.md §2）。

入口：`create_app(data_dir) -> Flask`，由 launch.py 调用。
"""

from __future__ import annotations

import functools
import os
import shutil
import urllib.parse

from flask import Flask, Response, jsonify, request, send_file

import audio
import lyrics_preprocess
import lyrics_store as store

MAX_UPLOAD = 4 * 1024 ** 3  # 4GB，单段视频足够
STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")


def _api(fn):
    """统一把异常翻成 {"error": "中文"} + 4xx/5xx。"""

    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except FileNotFoundError as exc:
            return jsonify({"error": str(exc) or "资源不存在"}), 404
        except ValueError as exc:
            return jsonify({"error": str(exc) or "参数不合法"}), 400
        except RuntimeError as exc:
            return jsonify({"error": str(exc) or "处理失败"}), 500

    return wrapper


def _project(data_dir: str, pid: str) -> str:
    return store.project_dir(data_dir, pid)


def _video(proj: str, pid: str) -> str:
    path = store.find_video(proj)
    if not path:
        raise FileNotFoundError(f"项目 {pid} 里没有视频文件")
    return path


def _track_count(video_path: str) -> int:
    try:
        return int(audio.probe_info(video_path).get("audio") or 0)
    except (OSError, RuntimeError):
        return 0


def _track(raw, count: int) -> int:
    if raw is None or str(raw).strip() == "":
        raise ValueError("缺少 track 参数")
    try:
        idx = int(str(raw).strip())
    except ValueError:
        raise ValueError("track 必须是整数")
    if idx < 0 or idx >= len(store.TRACK_LABELS):
        raise ValueError(f"track 超出范围（0..{len(store.TRACK_LABELS) - 1}）")
    if idx >= count:
        raise ValueError(f"该视频只有 {count} 条音轨")
    return idx


def _audio_path(proj: str, video_path: str, idx: int) -> str:
    """抽轨并缓存到 .cache/aN.m4a。"""
    cache = os.path.join(proj, store.CACHE_DIR)
    out = os.path.join(cache, f"a{idx}.m4a")
    return audio.extract_track(video_path, out, idx)


def _attachment(text: str, filename: str, fallback: str = "lyrics.txt") -> Response:
    """文本下载响应（含中文文件名）；fallback 用 ASCII 兜底名。"""
    data = text.encode("utf-8")
    quoted = urllib.parse.quote(filename)
    plain = fallback if fallback.isascii() else "lyrics.txt"
    resp = Response(data, mimetype="text/plain")
    resp.headers["Content-Disposition"] = (
        f'attachment; filename="{plain}"; ' f"filename*=UTF-8''{quoted}"
    )
    resp.headers["Content-Length"] = str(len(data))
    return resp


def _parse_lyric(raw: bytes):
    """歌词原始字节 → (mode, pre_doc, stats, warning)；legacy 时后三项为 None。"""
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise ValueError("歌词文件不是 UTF-8 编码")
    if not text.strip():
        raise ValueError("歌词文件是空的")
    # 有 [字幕]/[语音] 标记即按对比文件预处理；缺 [语音] 允许（全占位）
    if "[字幕]" in text or "[语音]" in text:
        doc, stats = lyrics_preprocess.preprocess_text(text, "")
        warning = None if "[语音]" in text else "对比文件里没有 [语音] 行，所有字幕行均为无语音占位"
        return "preprocessed", doc, stats, warning
    return "legacy", None, None, None


def _new_project(root: str, base_name: str):
    """建项目目录；同名不覆盖，追加 _2/_3 …"""
    pid = store.display_name(base_name) or "project"
    final, n = pid, 1
    while os.path.isdir(os.path.join(root, final)):
        n += 1
        final = f"{pid}_{n}"
        if n > 99:
            raise ValueError("同名项目太多，换个 name 再试")
    proj = store.safe_join(root, final)
    os.makedirs(proj, exist_ok=True)
    return final, proj


def _finish_import(proj, final, raw, lyric_filename, mode, pre_doc, stats, warning):
    """视频已落盘后写歌词/预处理结果，返回响应 payload。raw 为空 = 只导入视频。"""
    if raw is None:
        return {"id": final, "mode": "legacy"}
    if mode == "preprocessed":
        # 原始字节原样落盘（含 BOM/CRLF），永不修改
        store._atomic_write(os.path.join(proj, store.OCR_NAME), raw)
        meta = pre_doc.setdefault("meta", {})
        meta["title"] = final
        meta["ocr_filename"] = os.path.basename(lyric_filename)
        saved = store.save_preprocessed(proj, pre_doc)
        payload = {
            "id": final,
            "mode": "preprocessed",
            "preprocess": stats,
            "qrc_name": saved["qrc_name"],
            "first_ms": saved["first_ms"],
        }
        if warning:
            payload["warning"] = warning
        return payload

    lname = store.display_name(os.path.basename(lyric_filename)) or "lyrics_qrc_0.txt"
    if not lname.lower().endswith(".txt"):
        lname += ".txt"
    # 与工具产物同名（或新工程交付名）会被初稿扫描排除，改名保留
    if lname in (store.EXPORT_NAME, store.RAW_NAME, store.OCR_NAME):
        lname = "draft_" + lname
    elif lname.endswith("_qrc.txt"):
        lname = "draft_" + lname[:-len("_qrc.txt")] + ".txt"
    store._atomic_write(os.path.join(proj, lname), raw)
    return {"id": final, "mode": "legacy"}


def create_app(data_dir: str) -> Flask:
    app = Flask(__name__, static_folder=STATIC_DIR, static_url_path="/static")
    app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD
    app.json.ensure_ascii = False
    root = os.path.realpath(data_dir)
    os.makedirs(root, exist_ok=True)

    # ------------------------------------------------------------ 页面

    @app.get("/")
    def index():
        page = os.path.join(STATIC_DIR, "index.html")
        if os.path.isfile(page):
            return send_file(page, mimetype="text/html")
        return Response(
            "<meta charset='utf-8'><h3>歌词校对台后端已就绪</h3>"
            "<p>前端页面（app/static/index.html）还没放进来。</p>",
            mimetype="text/html",
        )

    @app.get("/favicon.ico")
    def favicon():
        return Response(status=204)

    # ------------------------------------------------------------ 项目

    @app.get("/api/ping")
    def ping():
        return jsonify({"ok": True})

    @app.get("/api/projects")
    @_api
    def projects():
        return jsonify(store.list_projects(root))

    @app.delete("/api/projects/<pid>")
    @_api
    def delete_project(pid):
        """删除整个项目目录（视频/歌词/缓存），不可恢复。"""
        store.delete_project(root, pid)
        return jsonify({"ok": True, "id": pid})

    @app.post("/api/projects/upload")
    @_api
    def upload():
        file = request.files.get("video")
        if file is None or not file.filename:
            raise ValueError("缺少 video 文件")

        # ocr 为预处理对比文件字段；旧 lyric 字段保留兼容（ocr 优先）
        lyric = request.files.get("ocr")
        if lyric is None or not lyric.filename:
            lyric = request.files.get("lyric")

        raw = lyric.read() if lyric is not None and lyric.filename else None
        if raw is not None:
            mode, pre_doc, stats, warning = _parse_lyric(raw)
        else:
            mode, pre_doc, stats, warning = "legacy", None, None, None

        base_name = request.form.get("name") or os.path.splitext(os.path.basename(file.filename))[0]
        final, proj = _new_project(root, base_name)

        ext = os.path.splitext(file.filename)[1].lower()
        if ext not in store.VIDEO_EXTS:
            ext = ".mp4"
        file.save(os.path.join(proj, f"video{ext}"))

        lyric_name = lyric.filename if lyric is not None and lyric.filename else None
        return jsonify(_finish_import(proj, final, raw, lyric_name, mode, pre_doc, stats, warning))

    @app.post("/api/projects/import")
    @_api
    def import_from_path():
        """按本机路径导入（启动页文本框）：读源文件复制进项目目录，不经过浏览器上传。"""
        body = request.get_json(silent=True)
        if not isinstance(body, dict):
            raise ValueError("请求体必须是 JSON 对象")

        video_src = store.clean_local_path(body.get("video"))
        ext = os.path.splitext(video_src)[1].lower()
        if ext not in store.VIDEO_EXTS:
            raise ValueError(
                f"不支持的视频文件类型：{ext or '无扩展名'}"
                f"（支持 {' / '.join(store.VIDEO_EXTS)}）"
            )

        raw = None
        lyric_name = None
        if str(body.get("lyric") or "").strip():
            lyric_src = store.clean_local_path(body.get("lyric"))
            with open(lyric_src, "rb") as fh:
                raw = fh.read()
            lyric_name = os.path.basename(lyric_src)
        if raw is not None:
            mode, pre_doc, stats, warning = _parse_lyric(raw)
        else:
            mode, pre_doc, stats, warning = "legacy", None, None, None

        base_name = body.get("name") or os.path.splitext(os.path.basename(video_src))[0]
        final, proj = _new_project(root, base_name)

        try:
            shutil.copyfile(video_src, os.path.join(proj, f"video{ext}"))
        except OSError as exc:
            shutil.rmtree(proj, ignore_errors=True)   # 不留半截项目
            raise RuntimeError(f"复制视频失败：{exc}")

        return jsonify(_finish_import(proj, final, raw, lyric_name, mode, pre_doc, stats, warning))

    @app.get("/api/projects/<pid>/video")
    @_api
    def video(pid):
        proj = _project(root, pid)
        path = _video(proj, pid)
        # .ts/.mkv 浏览器 <video> 播不了：流复制成 mp4 放 .cache 再给页面
        if os.path.splitext(path)[1].lower() in store.REMUX_EXTS:
            path = audio.remux_preview(
                path, os.path.join(proj, store.CACHE_DIR, "preview.mp4")
            )
        return send_file(path, mimetype="video/mp4", conditional=True)

    @app.get("/api/projects/<pid>/audio")
    @_api
    def audio_track(pid):
        proj = _project(root, pid)
        vpath = _video(proj, pid)
        idx = _track(request.args.get("track"), _track_count(vpath))
        path = _audio_path(proj, vpath, idx)
        return send_file(path, mimetype="audio/mp4", conditional=True)

    @app.get("/api/projects/<pid>/peaks")
    @_api
    def peaks(pid):
        proj = _project(root, pid)
        vpath = _video(proj, pid)
        idx = _track(request.args.get("track"), _track_count(vpath))
        path = _audio_path(proj, vpath, idx)
        return jsonify(audio.peaks(path))

    # ------------------------------------------------------------ 歌词

    @app.get("/api/projects/<pid>/lyrics")
    @_api
    def get_lyrics(pid):
        proj = _project(root, pid)
        return jsonify(store.load_lyrics(proj, pid))

    @app.put("/api/projects/<pid>/lyrics")
    @_api
    def put_lyrics(pid):
        proj = _project(root, pid)
        doc = request.get_json(silent=True)
        if not isinstance(doc, dict):
            raise ValueError("请求体必须是 JSON 对象")
        if not isinstance(doc.get("lines"), list):
            raise ValueError("lines 必须是数组")
        saved = store.write_json_doc(os.path.join(proj, store.JSON_NAME), doc)
        return jsonify(saved)

    @app.post("/api/projects/<pid>/lyrics/save")
    @_api
    def save_lyrics(pid):
        """v2 文档落盘：写 lyrics.json + 重写交付 QRC，返回文件名与首字 ms。"""
        proj = _project(root, pid)
        doc = request.get_json(silent=True)
        if not isinstance(doc, dict):
            raise ValueError("请求体必须是 JSON 对象")
        if not isinstance(doc.get("lines"), list):
            raise ValueError("lines 必须是数组")
        return jsonify(store.save_preprocessed(proj, doc))

    @app.post("/api/projects/<pid>/lyrics/import")
    @_api
    def import_lyrics(pid):
        proj = _project(root, pid)
        body = request.get_json(silent=True)
        if not isinstance(body, dict):
            raise ValueError("请求体必须是 JSON 对象")
        text = body.get("text")
        if not isinstance(text, str):
            raise ValueError("text 必须是字符串")
        duration = store._as_int(body.get("duration_ms"))
        if duration <= 0:
            vpath = store.find_video(proj)
            if vpath:
                duration = int(audio.probe_info(vpath).get("duration_ms") or 0)
        doc = store.import_plain_text(text, duration)
        store._atomic_write(
            os.path.join(proj, store.RAW_NAME), text.encode("utf-8")
        )
        saved = store.write_json_doc(os.path.join(proj, store.JSON_NAME), doc)
        return jsonify(saved)

    @app.get("/api/projects/<pid>/lyrics/export")
    @_api
    def export_lyrics(pid):
        proj = _project(root, pid)
        doc = store.load_lyrics(proj, pid)
        if not (doc.get("lines") or []):
            raise ValueError("还没有歌词可导出（先导入初稿或保存一遍）")
        if store.is_preprocessed(proj):
            # 新工程：直接用当前交付 QRC（缺失时用 json 现场生成），不写 lyrics.txt
            name, text = store.read_or_write_qrc(proj, doc)
            return _attachment(text, name)
        text = store.export_qrc(doc)
        store.write_export(proj, text)
        return _attachment(text, store.export_filename(doc))

    # ------------------------------------------------------ 初稿读写（批 2）

    @app.get("/api/projects/<pid>/lyrics/draft")
    @_api
    def get_draft(pid):
        """初稿快照：{name, text, hash, mtime_ns}；无初稿 404。"""
        proj = _project(root, pid)
        draft = store.find_lyric_draft(proj)
        if not draft:
            raise FileNotFoundError("工程内无初稿 txt")
        return jsonify(store.draft_snapshot(draft))

    @app.post("/api/projects/<pid>/lyrics/sync")
    @_api
    def sync_draft(pid):
        """body = lyrics 文档 → normalize → 备份(仅一次) → 写回初稿 txt + lyrics.json。"""
        proj = _project(root, pid)
        doc = request.get_json(silent=True)
        if not isinstance(doc, dict):
            raise ValueError("请求体必须是 JSON 对象")
        if not isinstance(doc.get("lines"), list):
            raise ValueError("lines 必须是数组")
        if not store.find_lyric_draft(proj):
            return jsonify({"error": "工程内无初稿 txt，无法写回"}), 409
        return jsonify(store.sync_draft(proj, doc))

    # ------------------------------------------------------------ 兜底错误

    @app.errorhandler(404)
    def not_found(_exc):
        if request.path.startswith("/api/"):
            return jsonify({"error": "接口不存在"}), 404
        return Response("404 Not Found", status=404, mimetype="text/plain")

    @app.errorhandler(405)
    def bad_method(_exc):
        return jsonify({"error": "方法不允许"}), 405

    @app.errorhandler(413)
    def too_large(_exc):
        return jsonify({"error": "上传文件太大（上限 4GB）"}), 413

    @app.errorhandler(Exception)
    def any_error(exc):
        """API 下统一给 JSON；页面请求给纯文本 500（避免再抛导致递归）。"""
        if request.path.startswith("/api/"):
            app.logger.exception("未处理异常")
            return jsonify({"error": f"服务内部错误：{exc}"}), 500
        return Response(f"500 Internal Server Error: {exc}", status=500, mimetype="text/plain")

    return app
