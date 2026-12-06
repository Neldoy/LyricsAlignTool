# -*- coding: utf-8 -*-
"""音频处理：抽轨、时长探测、波形峰值。

只依赖 ffmpeg + numpy（**没有 ffprobe**），所有探测都靠解析 ffmpeg 的 stderr。
对外接口：
- `probe_info(path)`       -> {"duration_ms", "audio", "video"}（读容器头，不解码，快）
- `extract_track(...)`     -> 抽第 N 条音轨到 .cache/aN.m4a（copy 失败退化为 aac 重编码）
- `peaks(path)`            -> {"duration_ms", "points": [0..1] × ≤8000}
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import threading

import numpy as np

# 项目根目录（app/ 的上一级），用来找 ffmpeg/ffmpeg.exe
BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0

# 抽轨并发保护：同一个输出文件只允许一个线程写
_extract_locks: dict = {}
_extract_guard = threading.Lock()


def ffmpeg_path() -> str:
    """定位 ffmpeg：环境变量 > 随包的 ffmpeg/ > PATH。"""
    env = os.environ.get("LYRICS_FFMPEG")
    if env and os.path.isfile(env):
        return env
    name = "ffmpeg.exe" if os.name == "nt" else "ffmpeg"
    local = os.path.join(BASE, "ffmpeg", name)
    if os.path.isfile(local):
        return local
    return "ffmpeg"


def _run(args: list, timeout: int = 120) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(
            [ffmpeg_path()] + args,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            creationflags=_CREATE_NO_WINDOW,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"ffmpeg 处理超时（{timeout}s）") from exc
    except OSError as exc:
        raise RuntimeError(f"无法启动 ffmpeg：{exc}") from exc


# ---------------------------------------------------------------- 容器探测

_DUR_RE = re.compile(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")
_TIME_RE = re.compile(r"time=(\d+):(\d+):(\d+(?:\.\d+)?)")

_info_cache: dict = {}
_INFO_CACHE_MAX = 64


def _hms_to_ms(h: str, m: str, s: str) -> int:
    return int(round((int(h) * 3600 + int(m) * 60 + float(s)) * 1000))


def _count_streams(stderr_text: str, kind: str) -> int:
    """数 `Stream #0:x...: Audio/Video: ` 行。"""
    needle = f": {kind}: "
    n = 0
    for line in stderr_text.splitlines():
        s = line.strip()
        if s.startswith("Stream #") and needle in s:
            n += 1
    return n


def probe_info(path: str) -> dict:
    """读容器头：时长 + 视频/音频流条数。只读头部，不解码，可放心在列表里调。"""
    st = os.stat(path)
    key = (os.path.realpath(path), st.st_size, st.st_mtime_ns)
    hit = _info_cache.get(key)
    if hit is not None:
        return hit

    res = _run(["-hide_banner", "-nostdin", "-i", path], timeout=60)
    err = res.stderr.decode("utf-8", "replace")

    duration = None
    m = _DUR_RE.search(err)
    if m:
        duration = _hms_to_ms(m.group(1), m.group(2), m.group(3))
    else:
        duration = _duration_by_decode(path)

    info = {
        "duration_ms": duration,
        "audio": _count_streams(err, "Audio"),
        "video": _count_streams(err, "Video"),
    }
    if len(_info_cache) >= _INFO_CACHE_MAX:
        _info_cache.clear()
    _info_cache[key] = info
    return info


def _duration_by_decode(path: str) -> int:
    """兜底：完整解码一遍取最后一个 time=（慢，仅在头信息缺失时用）。"""
    res = _run(
        ["-v", "info", "-nostdin", "-i", path, "-vn", "-f", "null", "-"],
        timeout=600,
    )
    err = res.stderr.decode("utf-8", "replace")
    matches = _TIME_RE.findall(err)
    if not matches:
        return 0
    h, m, s = matches[-1]
    return _hms_to_ms(h, m, s)


# ---------------------------------------------------------------- 抽轨


def _lock_for(path: str) -> threading.Lock:
    key = os.path.realpath(path)
    with _extract_guard:
        lock = _extract_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _extract_locks[key] = lock
        return lock


def _ensure_parent(path: str) -> None:
    """确保文件的父目录存在（path 没有目录部分时什么都不做）。"""
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)


def _is_usable(path: str) -> bool:
    """已落盘且非空壳文件：大小 > 1024 视为可用（同时作为缓存判定）。"""
    return os.path.isfile(path) and os.path.getsize(path) > 1024


def _source_newer(source: str, cached: str) -> bool:
    """缓存是否比源文件旧。源视频被替换/重下后，.cache 里的旧抽轨必须重做。"""
    try:
        src_mtime = os.path.getmtime(source)
    except OSError:
        return False  # 源没了但缓存还在：继续用缓存，别把已有音频也弄没
    try:
        cache_mtime = os.path.getmtime(cached)
    except OSError:
        return True   # 缓存刚好被删：必须重做
    return src_mtime > cache_mtime


def _source_meta_path(cached: str) -> str:
    return cached + ".src.json"


def _cache_matches_source(source: str, cached: str) -> bool:
    """缓存是否由当前源文件产出。

    优先读 sidecar（源 size + mtime_ns）——只靠 mtime 时，源文件时间戳在未来
    （跨机器拷贝/时钟偏差）会导致每次请求都判定“源更新了”而反复重抽。
    sidecar 缺失（旧缓存）时退回 mtime 启发式。
    """
    try:
        st = os.stat(source)
        with open(_source_meta_path(cached), "rb") as fh:
            meta = json.loads(fh.read().decode("utf-8"))
        return meta.get("size") == st.st_size and meta.get("mtime_ns") == st.st_mtime_ns
    except (OSError, ValueError):
        return not _source_newer(source, cached)


def _write_source_meta(source: str, cached: str) -> None:
    """记录产出缓存的源指纹；失败不影响主流程（下次退回 mtime 判断）。"""
    tmp = None
    try:
        st = os.stat(source)
        tmp = f"{_source_meta_path(cached)}.{os.getpid()}.{threading.get_ident()}.tmp"
        with open(tmp, "wb") as fh:
            fh.write(json.dumps({"size": st.st_size, "mtime_ns": st.st_mtime_ns}).encode("utf-8"))
        os.replace(tmp, _source_meta_path(cached))
    except OSError:
        if tmp:
            _remove_quietly(tmp)


def _remove_quietly(path: str) -> None:
    """删除失败（不存在/被占用）不抛。"""
    try:
        os.remove(path)
    except OSError:
        pass


def _prepare_part(out_path: str) -> str:
    """返回 out_path 的 .part 临时路径，并清掉上一次残留。"""
    tmp = out_path + ".part"
    if os.path.isfile(tmp):
        _remove_quietly(tmp)
    return tmp


def _extract_once(video: str, out: str, index: int, copy: bool) -> tuple:
    codec = ["-c:a", "copy"] if copy else ["-c:a", "aac", "-b:a", "192k"]
    args = [
        "-y", "-v", "error", "-nostdin",
        "-i", video,
        "-map", f"0:a:{index}",
        "-vn",
    ] + codec + ["-movflags", "+faststart", "-f", "ipod", out]
    res = _run(args, timeout=900)
    err = res.stderr.decode("utf-8", "replace").strip()
    ok = res.returncode == 0 and _is_usable(out)
    return ok, err


def extract_track(video: str, out_path: str, index: int) -> str:
    """抽第 index 条音轨到 out_path；已存在且非空直接复用（缓存）。"""
    _ensure_parent(out_path)
    with _lock_for(out_path):
        if _is_usable(out_path) and _cache_matches_source(video, out_path):
            return out_path

        tmp = _prepare_part(out_path)

        ok, err = _extract_once(video, tmp, index, copy=True)
        if not ok:
            # 容器不兼容（例如 ac3/dts 塞不进 m4a）时退化为 AAC 重编码
            _remove_quietly(tmp)
            ok, err2 = _extract_once(video, tmp, index, copy=False)
            if not ok:
                raise RuntimeError(f"抽轨失败：{err2 or err or '未知错误'}")

        os.replace(tmp, out_path)
        _write_source_meta(video, out_path)
    return out_path


def remux_preview(video: str, out_path: str) -> str:
    """把浏览器不能直接播的容器（.ts/.mkv）流复制成 mp4，供 <video> 小窗预览。

    只取第一条视频轨、不重编码；已存在则复用缓存。源视频没有视频轨或编码
    塞不进 mp4 时抛 RuntimeError（波形/校对不受影响）。
    """
    _ensure_parent(out_path)
    with _lock_for(out_path):
        if _is_usable(out_path) and _cache_matches_source(video, out_path):
            return out_path

        tmp = _prepare_part(out_path)

        res = _run(
            [
                "-y", "-v", "error", "-nostdin",
                "-i", video,
                "-map", "0:v:0", "-c", "copy", "-an",
                "-movflags", "+faststart", "-f", "mp4", tmp,
            ],
            timeout=900,
        )
        ok = res.returncode == 0 and _is_usable(tmp)
        if not ok:
            _remove_quietly(tmp)
            msg = res.stderr.decode("utf-8", "replace").strip()
            raise RuntimeError(f"预览转封装失败：{msg or '未知错误'}")
        os.replace(tmp, out_path)
        _write_source_meta(video, out_path)
    return out_path


# ---------------------------------------------------------------- PCM / 波形


def read_pcm(path: str, sample_rate: int = 8000, timeout: int = 600) -> np.ndarray:
    """解码成单声道 s16le PCM（默认 8kHz，画波形足够且体积小）。"""
    res = _run(
        [
            "-v", "error", "-nostdin",
            "-i", path,
            "-vn", "-ac", "1", "-ar", str(sample_rate),
            "-f", "s16le", "-",
        ],
        timeout=timeout,
    )
    if res.returncode != 0 and not res.stdout:
        msg = res.stderr.decode("utf-8", "replace").strip()
        raise RuntimeError(f"解码失败：{msg or '无输出'}")
    return np.frombuffer(res.stdout, dtype=np.int16)


def pcm_duration_ms(pcm: np.ndarray, sample_rate: int) -> int:
    return int(round(len(pcm) * 1000.0 / sample_rate))


def peak_points(pcm: np.ndarray, max_points: int = 8000) -> list:
    """按桶取绝对值峰值，归一化到 0..1。

    ``np.maximum.reduceat`` 直接按桶起点归约，不需要把 PCM 补零到整桶再
    reshape（旧实现会额外复制一整份数组）。
    """
    n = int(pcm.size)
    if n <= 0:
        return []
    max_points = max(1, int(max_points))
    points = min(max_points, n)
    bucket = int(np.ceil(n / float(points)))
    points = int(np.ceil(n / float(bucket)))

    # 统一转 float32 再取绝对值：int16 全部精确可表示，浮点入参也不会被 int32 截断；
    # int32 最小值的 abs 溢出也一并避开（旧实现就是 float32，口径不变）
    arr = np.abs(pcm.astype(np.float32))
    starts = np.arange(0, n, bucket, dtype=np.int64)
    vals = np.maximum.reduceat(arr, starts)  # 长度恒为 points = ceil(n / bucket)
    top = float(vals.max()) if vals.size else 0.0
    if top <= 0:
        return [0.0] * points
    vals = vals / top
    return [round(float(v), 4) for v in vals]


# ---------------------------------------------------------------- 峰值缓存
# .cache/aN.m4a 是抽轨缓存，每次打开工程/切轨都会重新解码一遍画波形（几百 MB 的
# 长片段要几百毫秒到几秒）。把峰值按源文件 size + mtime_ns 缓存在同一个 .cache 下，
# 重复打开直接读 JSON。只认 .cache 目录，避免往用户素材目录里写文件。


def _peaks_cache_path(path: str, sample_rate: int, max_points: int) -> str | None:
    if os.path.basename(os.path.dirname(os.path.abspath(path))) != ".cache":
        return None
    return f"{path}.peaks{sample_rate}_{max_points}.json"


def _read_peaks_cache(cache_path: str, st: os.stat_result):
    try:
        with open(cache_path, "rb") as fh:
            doc = json.loads(fh.read().decode("utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(doc, dict):
        return None
    if doc.get("size") != st.st_size or doc.get("mtime_ns") != st.st_mtime_ns:
        return None
    points = doc.get("points")
    duration = doc.get("duration_ms")
    if not isinstance(points, list) or not isinstance(duration, int):
        return None
    return {"duration_ms": duration, "points": points}


def _write_peaks_cache(cache_path: str, st: os.stat_result, result: dict) -> None:
    """原子写；缓存失败不影响波形结果。"""
    doc = dict(result)
    doc["size"] = st.st_size
    doc["mtime_ns"] = st.st_mtime_ns
    # 同一轨道可能被并发请求 peaks；临时名带上进程/线程，别互相截断
    tmp = f"{cache_path}.{os.getpid()}.{threading.get_ident()}.tmp"
    try:
        with open(tmp, "wb") as fh:
            fh.write(json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, cache_path)
    except OSError:
        _remove_quietly(tmp)


def peaks(path: str, sample_rate: int = 8000, max_points: int = 8000) -> dict:
    st = os.stat(path)
    cache_path = _peaks_cache_path(path, sample_rate, max_points)
    if cache_path:
        hit = _read_peaks_cache(cache_path, st)
        if hit is not None:
            return hit
    pcm = read_pcm(path, sample_rate)
    result = {
        "duration_ms": pcm_duration_ms(pcm, sample_rate),
        "points": peak_points(pcm, max_points),
    }
    if cache_path:
        _write_peaks_cache(cache_path, st, result)
    return result
