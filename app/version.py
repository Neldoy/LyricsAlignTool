# -*- coding: utf-8 -*-
"""项目版本号：唯一来源是仓库根目录的 VERSION 文件。

打包脚本（scripts/package.py）、启动日志和页面（/api/version）都读它，
升级版本只改 VERSION 一处，避免几处数字对不上。
"""

from __future__ import annotations

import os

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VERSION_FILE = os.path.join(REPO_ROOT, "VERSION")


def read_version() -> str:
    """返回 VERSION 里的原文（如 "0.9.1"）；文件缺失或为空时返回空字符串。

    合法性由调用方决定：打包脚本要求 `主.次.修` 三段数字，页面只展示。
    """
    try:
        with open(VERSION_FILE, encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return ""
