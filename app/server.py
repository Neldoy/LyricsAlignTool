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
import common
import lyrics_doc as lyrics
import lyrics_preprocess
import lyrics_text
import storage as store
from version import read_version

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
        except OSError as exc:
            # 权限/磁盘满/文件被占用：给中文前缀，别把裸 OSError 落到兜底 500
            return jsonify({"error": f"文件操作失败：{exc}"}), 500

    return wrapper


def _project(data_dir: str, pid: str) -> str:
    return store.project_dir(data_dir, pid)


def _require_preprocessed(proj: str) -> None:
    """歌词接口只服务当前架构：缺原始输入文件（lyrics_ocr.txt / lyrics_qrc_in.txt）
    的旧格式工程一律拒绝，防止直接调 API 把旧目录就地改写成 v2。"""
    if not store.is_preprocessed(proj):
        raise FileNotFoundError("旧格式工程不再支持（缺少 lyrics_ocr.txt 或 lyrics_qrc_in.txt）")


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
    """文本下载响应（含中文文件名）；ASCII 兜底名固定为 lyrics.txt。"""
    data = text.encode("utf-8")
    quoted = urllib.parse.quote(filename)
    plain = "lyrics.txt"
    resp = Response(data, mimetype="text/plain")
    resp.headers["Content-Disposition"] = (
        f'attachment; filename="{plain}"; ' f"filename*=UTF-8''{quoted}"
    )
    resp.headers["Content-Length"] = str(len(data))
    return resp


def _parse_lyric(raw: bytes):
    """歌词原始字节 → (doc, kind, stats, warning)。

    两路输入（docs/DESIGN.md §2）：
    - 含 `[字幕]`：`[字幕]`+`[语音]` 对比文件，走预处理（缺 `[语音]` 允许，全占位并带 warning）；
    - 否则按 QRC（带/不带 `<QrcInfos>` 壳）直接解析，逐字时间与行窗口原样保留。
    """
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise ValueError("歌词文件不是 UTF-8 编码")
    if not text.strip():
        raise ValueError("歌词文件是空的")
    if "[字幕]" in text:
        doc, stats = lyrics_preprocess.preprocess_text(text, "")
        warning = (
            None if "[语音]" in text
            else "对比文件里没有 [语音] 行，所有字幕行均为无语音占位"
        )
        return doc, "compare", stats, warning
    if "[语音]" in text:
        raise ValueError(
            "只有 [语音] 行的文本暂不支持导入，请用 QRC 或 [字幕]+[语音] 对比文件"
        )
    try:
        doc, stats = lyrics_text.import_qrc(text)
    except ValueError as exc:
        raise ValueError(f"{exc}（歌词文件需要 [字幕]+[语音] 对比文件或 QRC）")
    return doc, "qrc", stats, None


def _new_project(root: str, base_name: str):
    """建项目目录；同名不覆盖，追加 _2/_3 …。

    用 makedirs 的 FileExistsError 占位，不用 isdir 预检：threaded 服务下
    两个同名导入同时预检会都通过，然后一个覆盖另一个。
    """
    pid = store.display_name(base_name) or "project"
    for n in range(1, 100):
        final = pid if n == 1 else f"{pid}_{n}"
        proj = store.safe_join(root, final)
        try:
            os.makedirs(proj)
            return final, proj
        except FileExistsError:
            continue
    raise ValueError("同名项目太多，换个 name 再试")


def _video_ext(filename, *, default=None):
    """取文件名最后一个扩展名（小写）并校验是否受支持。

    不在 `store.VIDEO_EXTS` 时：给了 `default` 就回退（上传链路沿用 .mp4），
    否则抛与导入路径一致的不支持错误。
    """
    ext = os.path.splitext(os.path.basename(filename))[1].lower()
    if ext in store.VIDEO_EXTS:
        return ext
    if default is not None:
        return default
    raise ValueError(
        f"不支持的视频文件类型：{ext or '无扩展名'}"
        f"（支持 {' / '.join(store.VIDEO_EXTS)}）"
    )


def _import_project(root, base_name, raw, lyric_name, save_video, error_prefix="保存视频失败"):
    """导入链路共用尾段：解析歌词 → 建目录 → 落视频 → 写歌词并返回 payload。

    歌词解析失败时不建目录；视频写入失败时回滚已建目录，不留半截项目。
    """
    doc, kind, stats, warning = _parse_lyric(raw)
    final, proj = _new_project(root, base_name)
    try:
        save_video(proj)
    except OSError as exc:
        shutil.rmtree(proj, ignore_errors=True)
        raise RuntimeError(f"{error_prefix}：{exc}")
    return _finish_import(proj, final, raw, lyric_name, doc, kind, stats, warning)


def _finish_import(proj, final, raw, lyric_filename, doc, kind, stats, warning):
    """视频已落盘后写歌词/解析结果，返回响应 payload。

    原始字节按来源落盘（含 BOM/CRLF），永不修改：对比文件写 `lyrics_ocr.txt`，
    QRC 写 `lyrics_qrc_in.txt`；两者之一存在即视为当前架构工程。
    """
    input_name = store.OCR_NAME if kind == "compare" else store.QRC_IN_NAME
    common.atomic_write(os.path.join(proj, input_name), raw)
    meta = doc.setdefault("meta", {})
    meta["title"] = final
    meta["ocr_filename"] = os.path.basename(lyric_filename)
    saved = lyrics.save_preprocessed(proj, doc)
    payload = {
        "id": final,
        "qrc_name": saved["qrc_name"],
        "first_ms": saved["first_ms"],
        "preprocess" if kind == "compare" else "qrc": stats,
    }
    if warning:
        payload["warning"] = warning
    return payload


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

    @app.get("/api/version")
    def version():
        """启动页显示的版本号；唯一来源是仓库根目录的 VERSION 文件。"""
        return jsonify({"name": "LyricsAlignTool", "version": read_version() or "unknown"})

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
        lyric = request.files.get("ocr")
        if lyric is None or not lyric.filename:
            raise ValueError("缺少歌词文件（需要 [字幕]/[语音] 对比文件或 QRC）")

        ext = _video_ext(file.filename, default=".mp4")
        raw = lyric.read()

        base_name = request.form.get("name") or os.path.splitext(os.path.basename(file.filename))[0]
        payload = _import_project(
            root,
            base_name,
            raw,
            lyric.filename,
            lambda proj: file.save(os.path.join(proj, f"video{ext}")),
        )

        return jsonify(payload)

    @app.post("/api/projects/import")
    @_api
    def import_from_path():
        """按本机路径导入（启动页文本框）：读源文件复制进项目目录，不经过浏览器上传。"""
        body = request.get_json(silent=True)
        if not isinstance(body, dict):
            raise ValueError("请求体必须是 JSON 对象")

        video_src = store.clean_local_path(body.get("video"))
        ext = _video_ext(video_src)

        if not str(body.get("lyric") or "").strip():
            raise ValueError("缺少歌词文件（需要 [字幕]/[语音] 对比文件或 QRC）")
        lyric_src = store.clean_local_path(body.get("lyric"))
        with open(lyric_src, "rb") as fh:
            raw = fh.read()
        lyric_name = os.path.basename(lyric_src)

        base_name = body.get("name") or os.path.splitext(os.path.basename(video_src))[0]
        payload = _import_project(
            root,
            base_name,
            raw,
            lyric_name,
            lambda proj: shutil.copyfile(video_src, os.path.join(proj, f"video{ext}")),
            error_prefix="复制视频失败",
        )

        return jsonify(payload)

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
        _require_preprocessed(proj)
        return jsonify(lyrics.load_lyrics(proj, pid))

    @app.post("/api/projects/<pid>/lyrics/save")
    @_api
    def save_lyrics(pid):
        """v2 文档落盘：写 lyrics.json + 重写交付 QRC，返回文件名与首字 ms。"""
        proj = _project(root, pid)
        _require_preprocessed(proj)
        doc = request.get_json(silent=True)
        if not isinstance(doc, dict):
            raise ValueError("请求体必须是 JSON 对象")
        if not isinstance(doc.get("lines"), list):
            raise ValueError("lines 必须是数组")
        return jsonify(lyrics.save_preprocessed(proj, doc))

    @app.get("/api/projects/<pid>/lyrics/export")
    @_api
    def export_lyrics(pid):
        proj = _project(root, pid)
        _require_preprocessed(proj)
        doc = lyrics.load_lyrics(proj, pid)
        if not (doc.get("lines") or []):
            raise ValueError("还没有歌词可导出（先导入对比文件或保存一遍）")
        # 直接用当前交付 QRC（缺失时用 json 现场生成），不写 lyrics.txt
        name, text = lyrics.read_or_write_qrc(proj, doc)
        return _attachment(text, name)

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
