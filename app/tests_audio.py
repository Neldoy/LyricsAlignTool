# -*- coding: utf-8 -*-
"""``audio`` 纯函数单测（stdlib unittest，不调用 ffmpeg 子进程）。

运行::

    workenv/python.exe app/tests_audio.py -v

只覆盖解析/分桶/路径小工具，不读媒体文件；需要 numpy（workenv 已带）。
"""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from unittest import mock

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import audio  # noqa: E402


class TestPeakPoints(unittest.TestCase):
    def test_empty(self):
        self.assertEqual(audio.peak_points(np.array([], dtype=np.int16)), [])

    def test_all_zero_keeps_length(self):
        pcm = np.zeros(100, dtype=np.int16)
        points = audio.peak_points(pcm)
        self.assertEqual(len(points), 100)
        self.assertEqual(points, [0.0] * 100)

    def test_known_array_normalized(self):
        # 每个采样点自成桶，全局最大值 200 == 200 归一化为 1.0
        pcm = np.array([0, -100, 50, 200], dtype=np.int16)
        points = audio.peak_points(pcm)
        self.assertEqual(points, [0.0, 0.5, 0.25, 1.0])
        self.assertAlmostEqual(max(points), 1.0)
        for v in points:
            self.assertGreaterEqual(v, 0.0)
            self.assertLessEqual(v, 1.0)

    def test_max_points_cap(self):
        pcm = np.arange(100, dtype=np.int16)
        points = audio.peak_points(pcm, max_points=10)
        self.assertEqual(len(points), 10)
        self.assertAlmostEqual(max(points), 1.0)
        self.assertTrue(all(0.0 <= v <= 1.0 for v in points))

    def test_non_divisible_buckets(self):
        # 7 个采样点按 3 个桶：bucket=3 -> 仍输出 3 个点
        pcm = np.array([0, 0, 0, 0, 0, 0, 300], dtype=np.int16)
        points = audio.peak_points(pcm, max_points=3)
        self.assertEqual(len(points), 3)
        self.assertEqual(points, [0.0, 0.0, 1.0])


class TestPcmDurationMs(unittest.TestCase):
    def test_8000_samples_at_8000hz(self):
        self.assertEqual(audio.pcm_duration_ms(np.zeros(8000, dtype=np.int16), 8000), 1000)

    def test_empty_is_zero(self):
        self.assertEqual(audio.pcm_duration_ms(np.array([], dtype=np.int16), 8000), 0)


class TestHmsToMs(unittest.TestCase):
    def test_seconds_with_fraction(self):
        self.assertEqual(audio._hms_to_ms("00", "01", "02.5"), 62500)

    def test_hours_and_minutes(self):
        self.assertEqual(audio._hms_to_ms("01", "02", "03"), 3723000)


class TestCountStreams(unittest.TestCase):
    SAMPLE = (
        "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'x.mp4':\n"
        "  Stream #0:0(und): Video: h264 (High), yuv420p, 1920x1080, 25 fps\n"
        "  Stream #0:1(eng): Audio: aac (LC), 48000 Hz, stereo, fltp, 192 kb/s\n"
        "  Stream #0:2(jpn): Audio: ac3, 48000 Hz, 5.1, fltp, 448 kb/s\n"
    )

    def test_audio_and_video_counts(self):
        self.assertEqual(audio._count_streams(self.SAMPLE, "Audio"), 2)
        self.assertEqual(audio._count_streams(self.SAMPLE, "Video"), 1)

    def test_absent_kind_is_zero(self):
        self.assertEqual(audio._count_streams("", "Audio"), 0)
        self.assertEqual(audio._count_streams("Duration: 00:00:20.00", "Subtitle"), 0)


class TestFfmpegPath(unittest.TestCase):
    def test_env_hit(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake = os.path.join(tmp, "my ffmpeg.exe")
            with open(fake, "wb") as fh:
                fh.write(b"x")
            with mock.patch.dict(os.environ, {"LYRICS_FFMPEG": fake}):
                self.assertEqual(audio.ffmpeg_path(), fake)

    def test_env_miss_falls_back(self):
        with mock.patch.dict(os.environ, {"LYRICS_FFMPEG": os.path.join(tempfile.gettempdir(), "no-such-ffmpeg")}):
            self.assertNotEqual(audio.ffmpeg_path(), os.environ["LYRICS_FFMPEG"])
            self.assertTrue(audio.ffmpeg_path())


class TestPathHelpers(unittest.TestCase):
    def test_is_usable_threshold(self):
        with tempfile.TemporaryDirectory() as tmp:
            small = os.path.join(tmp, "small.bin")
            with open(small, "wb") as fh:
                fh.write(b"\0" * 1024)
            big = os.path.join(tmp, "big.bin")
            with open(big, "wb") as fh:
                fh.write(b"\0" * 1025)
            self.assertFalse(audio._is_usable(small))
            self.assertTrue(audio._is_usable(big))
            self.assertFalse(audio._is_usable(os.path.join(tmp, "missing.bin")))

    def test_ensure_parent_creates_nested(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "a", "b", "c.m4a")
            audio._ensure_parent(target)
            self.assertTrue(os.path.isdir(os.path.dirname(target)))

    def test_ensure_parent_without_dir(self):
        # 没有目录部分时不应报错，也不应误建目录；相对文件名落在当前目录
        with tempfile.TemporaryDirectory() as tmp:
            old = os.getcwd()
            os.chdir(tmp)
            try:
                audio._ensure_parent("relative.m4a")
                self.assertEqual(os.listdir(tmp), [])
                with open("relative.m4a", "wb") as fh:
                    fh.write(b"x")
                self.assertTrue(os.path.isfile(os.path.join(tmp, "relative.m4a")))
            finally:
                os.chdir(old)

    def test_prepare_part_removes_stale(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "a0.m4a")
            stale = out + ".part"
            with open(stale, "wb") as fh:
                fh.write(b"stale")
            self.assertEqual(audio._prepare_part(out), stale)
            self.assertFalse(os.path.exists(stale))

    def test_remove_quietly_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            audio._remove_quietly(os.path.join(tmp, "nope"))
            target = os.path.join(tmp, "gone")
            with open(target, "wb") as fh:
                fh.write(b"x")
            audio._remove_quietly(target)
            self.assertFalse(os.path.exists(target))


if __name__ == "__main__":
    unittest.main()
