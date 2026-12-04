# -*- coding: utf-8 -*-
"""一键打包：把仓库当前工作树打成可直接分发的 zip。

用法（cwd 任意，脚本自己定位仓库根）:
    package.bat                                     # 双击最省事
    workenv\\python.exe scripts\\package.py          # 等价命令行
    workenv\\python.exe scripts\\package.py --out D:\\分发   # 指定输出目录

产物: <仓库根>\\LyricsAlignTool_<VERSION>.zip（VERSION 是版本号唯一来源）

包内 = 当前工作树，但排除：
    .git/                       版本库历史
    data/ 下的历史项目          只保留一个空的 data/ 目录
    __pycache__/、*.pyc         Python 缓存
    package.bat、scripts/package.py   打包脚本自身
    仓库根目录的 *.zip          上一次的打包产物

写完会自检：workenv/python.exe、ffmpeg/ffmpeg.exe、VERSION、文档是否齐全，
以及 .git、历史项目、缓存、打包脚本有没有混进去。自检不通过直接退出码 1。
"""

from __future__ import annotations

import argparse
import os
import re
import sys
import time
import zipfile

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
APP_NAME = "LyricsAlignTool"

# 打包时要剔除的东西
SKIP_ROOT_DIRS = {".git", "data"}        # data 只保留空目录条目
SKIP_DIR_NAMES = {"__pycache__"}
SKIP_SUFFIXES = (".pyc", ".pyo")
SKIP_FILES = {"package.bat", "scripts/package.py"}
SKIP_ANYWHERE_NAMES = {".git", "Thumbs.db", "desktop.ini"}

# 分发必备文件（自检用）
REQUIRED = (
    "VERSION",
    "run.bat",
    "launch.py",
    "app/server.py",
    "app/static/index.html",
    "workenv/python.exe",
    "ffmpeg/ffmpeg.exe",
    "使用说明.txt",
    "使用说明-图文版.html",
)

VERSION_RE = re.compile(r"^\d+\.\d+\.\d+$")
CHUNK = 1 << 20  # 1MB


def read_version() -> str:
    path = os.path.join(BASE, "VERSION")
    try:
        with open(path, encoding="utf-8") as fh:
            value = fh.read().strip()
    except OSError:
        sys.exit(f"[错误] 读不到版本文件：{path}")
    if not VERSION_RE.match(value):
        sys.exit(f"[错误] VERSION 内容不合法：{value!r}，要求形如 1.0.0")
    return value


def collect(out_abs: str) -> tuple[list[str], list[str]]:
    """递归收集要打的目录/文件，返回相对仓库根的 posix 路径列表。"""
    dirs: list[str] = []
    files: list[str] = []

    def walk(rel_dir: str) -> None:
        abs_dir = os.path.join(BASE, *rel_dir.split("/")) if rel_dir else BASE
        for name in sorted(os.listdir(abs_dir)):
            rel = f"{rel_dir}/{name}" if rel_dir else name
            abs_path = os.path.join(abs_dir, name)
            if name in SKIP_ANYWHERE_NAMES:
                continue
            if os.path.isdir(abs_path):
                if name in SKIP_DIR_NAMES:
                    continue
                if not rel_dir and name in SKIP_ROOT_DIRS:
                    if name == "data":
                        dirs.append(rel)  # 只留空目录
                    continue
                if os.path.abspath(abs_path) == out_abs:
                    continue  # 输出目录就在仓库里时跳过
                dirs.append(rel)
                walk(rel)
            elif os.path.isfile(abs_path):
                if name.endswith(SKIP_SUFFIXES):
                    continue
                if rel in SKIP_FILES:
                    continue
                if not rel_dir and name.lower().endswith(".zip"):
                    continue  # 根目录旧打包产物
                files.append(rel)

    walk("")
    return dirs, files


def write_zip(out_path: str, dirs: list[str], files: list[str]) -> None:
    total = len(files)
    started = time.time()
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        zf.writestr(f"{APP_NAME}/", "")
        for rel in dirs:
            zf.writestr(f"{APP_NAME}/{rel}/", "")
        for done, rel in enumerate(files, 1):
            zf.write(os.path.join(BASE, *rel.split("/")), f"{APP_NAME}/{rel}")
            if done % 200 == 0 or done == total:
                print(f"\r  已写入 {done}/{total} 个文件", end="", flush=True)
    print()
    print(f"  用时 {time.time() - started:.1f} 秒")


def verify(out_path: str, version: str) -> list[str]:
    """检查产物是否符合分发口径，返回问题列表（空 = 通过）。"""
    prefix = f"{APP_NAME}/"
    problems: list[str] = []
    with zipfile.ZipFile(out_path) as zf:
        names = zf.namelist()
        if any(n == f"{prefix}.git" or n.startswith(f"{prefix}.git/") for n in names):
            problems.append("混进了 .git/")
        if any(n.startswith(f"{prefix}data/") and n != f"{prefix}data/" for n in names):
            problems.append("混进了 data/ 下的历史项目")
        if any("/__pycache__/" in n or n.endswith((".pyc", ".pyo")) for n in names):
            problems.append("混进了 __pycache__ 或 .pyc")
        for rel in SKIP_FILES:
            if f"{prefix}{rel}" in names:
                problems.append(f"混进了打包脚本自身：{rel}")
        for rel in REQUIRED:
            if f"{prefix}{rel}" not in names:
                problems.append(f"缺少必需文件：{rel}")
        if f"{prefix}VERSION" in names:
            got = zf.read(f"{prefix}VERSION").decode("utf-8").strip()
            if got != version:
                problems.append(f"包内 VERSION={got!r} 与打包版本 {version!r} 不一致")
        if f"{prefix}data/" not in names:
            problems.append("缺少空的 data/ 目录")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="把 LyricsAlignTool 打成 LyricsAlignTool_<版本>.zip",
    )
    parser.add_argument(
        "--out",
        default=BASE,
        help="输出目录（默认仓库根目录）；文件名固定为 LyricsAlignTool_<版本>.zip",
    )
    args = parser.parse_args(argv)

    version = read_version()
    out_dir = os.path.abspath(args.out)
    out_path = os.path.join(out_dir, f"{APP_NAME}_{version}.zip")

    print(f"仓库：{BASE}")
    print(f"版本：{version}")
    print(f"输出：{out_path}")

    dirs, files = collect(out_dir)
    if not files:
        print("[错误] 没收集到任何文件，检查是否在正确的仓库里运行。")
        return 1

    os.makedirs(out_dir, exist_ok=True)
    try:
        write_zip(out_path, dirs, files)
    except OSError as exc:
        print(f"[错误] 写 zip 失败：{exc}")
        print("       常见原因：同名 zip 正被别的程序打开（资源管理器预览、压缩软件）。")
        return 1

    problems = verify(out_path, version)
    size_mb = os.path.getsize(out_path) / 1024 / 1024
    print()
    print(f"完成：{os.path.basename(out_path)}  {size_mb:.1f} MB  {len(files)} 个文件")
    if problems:
        print("[自检未通过]")
        for item in problems:
            print(f"  - {item}")
        return 1
    print("自检通过：无 .git / 历史项目 / 缓存 / 打包脚本，workenv 与 ffmpeg 齐全，data/ 为空目录。")
    print(f"分发路径：{out_path}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\n已取消。")
        sys.exit(1)
