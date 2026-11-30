# -*- coding: utf-8 -*-
"""音频处理：抽轨、时长探测、波形峰值、频谱。

只依赖 ffmpeg + numpy（**没有 ffprobe**），所有探测都靠解析 ffmpeg 的 stderr。
对外接口：
- `probe_info(path)`       -> {"duration_ms", "audio", "video"}（读容器头，不解码，快）
- `extract_track(...)`     -> 抽第 N 条音轨到 .cache/aN.m4a（copy 失败退化为 aac 重编码）
- `peaks(path)`            -> {"duration_ms", "points": [0..1] × ≤8000}
- `spectrum(path)`         -> {"duration_ms", "cols", "rows", "hop_ms", "data": base64}
"""

from __future__ import annotations

import base64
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
    return subprocess.run(
        [ffmpeg_path()] + args,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        creationflags=_CREATE_NO_WINDOW,
        timeout=timeout,
    )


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
    key = (os.path.realpath(path), st.st_size, int(st.st_mtime))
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
    ok = res.returncode == 0 and os.path.isfile(out) and os.path.getsize(out) > 1024
    return ok, err


def extract_track(video: str, out_path: str, index: int) -> str:
    """抽第 index 条音轨到 out_path；已存在且非空直接复用（缓存）。"""
    parent = os.path.dirname(out_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    with _lock_for(out_path):
        if os.path.isfile(out_path) and os.path.getsize(out_path) > 1024:
            return out_path

        tmp = out_path + ".part"
        if os.path.isfile(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass

        ok, err = _extract_once(video, tmp, index, copy=True)
        if not ok:
            # 容器不兼容（例如 ac3/dts 塞不进 m4a）时退化为 AAC 重编码
            if os.path.isfile(tmp):
                try:
                    os.remove(tmp)
                except OSError:
                    pass
            ok, err2 = _extract_once(video, tmp, index, copy=False)
            if not ok:
                raise RuntimeError(f"抽轨失败：{err2 or err or '未知错误'}")

        os.replace(tmp, out_path)
    return out_path


# ---------------------------------------------------------------- PCM / 波形


def read_pcm(path: str, sample_rate: int = 8000, timeout: int = 600) -> np.ndarray:
    """解码成单声道 s16le PCM（默认 8kHz，够画波形/频谱且体积小）。"""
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
    """按桶取绝对值峰值，归一化到 0..1。"""
    n = int(pcm.size)
    if n <= 0:
        return []
    points = min(max_points, n)
    bucket = int(np.ceil(n / float(points)))
    points = int(np.ceil(n / float(bucket)))

    arr = np.abs(pcm.astype(np.float32))
    pad = points * bucket - n
    if pad:
        arr = np.concatenate([arr, np.zeros(pad, dtype=np.float32)])
    # 每个桶取最大值，再按全局最大值归一化
    vals = arr.reshape(points, bucket).max(axis=1)
    top = float(vals.max()) if vals.size else 0.0
    if top <= 0:
        return [0.0] * points
    vals = vals / top
    return [round(float(v), 4) for v in vals]


def peaks(path: str, sample_rate: int = 8000, max_points: int = 8000) -> dict:
    pcm = read_pcm(path, sample_rate)
    return {
        "duration_ms": pcm_duration_ms(pcm, sample_rate),
        "points": peak_points(pcm, max_points),
    }


# ---------------------------------------------------------------- 频谱

SPEC_ROWS = 64          # 取前 64 个频点（8kHz 采样 → 25Hz 一格，覆盖 ~1.6kHz 人声区）
SPEC_WIN_MS = 40        # 窗长
SPEC_HOP_MS = 20        # 步长


def spectrum_matrix(
    pcm: np.ndarray,
    sample_rate: int = 8000,
    win_ms: int = SPEC_WIN_MS,
    hop_ms: int = SPEC_HOP_MS,
    rows: int = SPEC_ROWS,
) -> np.ndarray:
    """STFT → uint8 矩阵，形状 (cols, rows)，每列一帧。"""
    n = int(pcm.size)
    win = max(8, int(round(sample_rate * win_ms / 1000.0)))
    hop = max(1, int(round(sample_rate * hop_ms / 1000.0)))
    if n < win:
        return np.zeros((0, rows), dtype=np.uint8)

    cols = 1 + (n - win) // hop
    window = np.hanning(win).astype(np.float32)
    # 频点上限：rfft 只有 win/2+1 个频点
    bins = min(rows, win // 2 + 1)

    spec = np.zeros((cols, rows), dtype=np.float32)
    mono = pcm.astype(np.float32) / 32768.0
    for f in range(cols):
        seg = mono[f * hop: f * hop + win] * window
        mag = np.abs(np.fft.rfft(seg))[:bins]
        spec[f, :bins] = mag

    # 对数压缩：相对全局峰值的 dB，截到 -60dB，再映射到 0..255
    peak = float(spec.max())
    if peak <= 0:
        return np.zeros((cols, rows), dtype=np.uint8)
    db = 20.0 * np.log10(np.maximum(spec, 1e-9) / peak)
    db = np.clip(db, -60.0, 0.0)
    data = ((db + 60.0) / 60.0 * 255.0).round().astype(np.uint8)
    return data


def spectrum(path: str, sample_rate: int = 8000) -> dict:
    pcm = read_pcm(path, sample_rate)
    mat = spectrum_matrix(pcm)
    cols = int(mat.shape[0])
    rows = int(mat.shape[1])
    # 行优先：data[frame*rows + bin]
    blob = mat.tobytes(order="C")
    return {
        "duration_ms": pcm_duration_ms(pcm, sample_rate),
        "cols": cols,
        "rows": rows,
        "hop_ms": SPEC_HOP_MS,
        "data": base64.b64encode(blob).decode("ascii"),
    }
