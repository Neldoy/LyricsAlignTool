# -*- coding: utf-8 -*-
"""歌词校对台后端：Flask 应用与路由（契约见 docs/DESIGN.md §2）。

入口：`create_app(data_dir) -> Flask`，由 launch.py 调用。
"""

from __future__ import annotations

import functools
import os
import urllib.parse

from flask import Flask, Response, jsonify, request, send_file

import audio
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


def _attachment(text: str, filename: str) -> Response:
    """文本下载响应（含中文文件名）。"""
    data = text.encode("utf-8")
    quoted = urllib.parse.quote(filename)
    resp = Response(data, mimetype="text/plain")
    resp.headers["Content-Disposition"] = (
        'attachment; filename="lyrics.txt"; ' f"filename*=UTF-8''{quoted}"
    )
    resp.headers["Content-Length"] = str(len(data))
    return resp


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

    @app.post("/api/projects/upload")
    @_api
    def upload():
        file = request.files.get("video")
        if file is None or not file.filename:
            raise ValueError("缺少 video 文件")

        base_name = request.form.get("name") or os.path.splitext(os.path.basename(file.filename))[0]
        pid = store.display_name(base_name) or "project"
        # 同名项目不覆盖，追加 _2/_3 ...
        final, n = pid, 1
        while os.path.isdir(os.path.join(root, final)):
            n += 1
            final = f"{pid}_{n}"
            if n > 99:
                raise ValueError("同名项目太多，换个 name 再传")
        proj = store.safe_join(root, final)
        os.makedirs(proj, exist_ok=True)

        ext = os.path.splitext(file.filename)[1].lower()
        if ext not in store.VIDEO_EXTS:
            ext = ".mp4"
        file.save(os.path.join(proj, f"video{ext}"))

        lyric = request.files.get("lyric")
        if lyric is not None and lyric.filename:
            lname = store.display_name(os.path.basename(lyric.filename)) or "lyrics_qrc_0.txt"
            if not lname.lower().endswith(".txt"):
                lname += ".txt"
            if lname in (store.EXPORT_NAME, store.RAW_NAME):
                # 与工具产物同名的初稿会被 find_lyric_draft 排除，改名保留
                lname = "draft_" + lname
            lyric.save(os.path.join(proj, lname))

        return jsonify({"id": final})

    @app.get("/api/projects/<pid>/video")
    @_api
    def video(pid):
        proj = _project(root, pid)
        path = _video(proj, pid)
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

    @app.get("/api/projects/<pid>/spectrum")
    @_api
    def spectrum(pid):
        proj = _project(root, pid)
        vpath = _video(proj, pid)
        idx = _track(request.args.get("track"), _track_count(vpath))
        path = _audio_path(proj, vpath, idx)
        return jsonify(audio.spectrum(path))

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
