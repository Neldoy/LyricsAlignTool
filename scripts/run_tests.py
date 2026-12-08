# -*- coding: utf-8 -*-
"""LyricsAlignTool 统一测试入口（Python 标准库，无第三方依赖）。

用法:
    workenv\\python.exe scripts\\run_tests.py               # 后端 + 预处理 + 音频 + 前端冒烟 + 前端单测
    workenv\\python.exe scripts\\run_tests.py --backend-only # 只跑 Python 测试（跳过前端）

依次运行（cwd = 仓库根目录，输出直通）:
    1. app/tests_backend.py       后端自测（245 项）
    2. app/tests_preprocess.py    预处理单测（14 项）
    3. app/tests_lyrics_text.py   已校对文本（QRC）导入单测（54 项）
    4. app/tests_audio.py         音频纯函数单测（25 项，不调 ffmpeg）
    5. node scripts/frontend_smoke.mjs  前端无头冒烟（146 项，需要 Node 22+ / Chrome / ffmpeg）
    6. node --test scripts/frontend_unit_tests.mjs  前端纯函数单测（177 项，无需浏览器）

Python 解释器优先使用仓库内 workenv，缺失时回退到当前解释器。
前端冒烟必需 node；缺失且未加 --backend-only 时直接报错。
任一步失败则整体退出码为 1。
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent


def _utf8_console() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure:
            reconfigure(encoding="utf-8", errors="replace")


def _python() -> str:
    if os.name == "nt":
        bundled = REPO / "workenv" / "python.exe"
    else:
        bundled = REPO / "workenv" / "bin" / "python"
    if bundled.exists():
        return str(bundled)
    return sys.executable


def _node_major(version_text: str) -> int | None:
    """从 ``node --version`` 输出（如 v24.1.0）取主版本号；无法解析返回 None。"""
    match = re.match(r"\s*v?(\d+)", version_text or "")
    return int(match.group(1)) if match else None


def _run(label: str, cmd: list[str], env: dict[str, str]) -> tuple[bool, float]:
    print()
    print("=" * 68)
    print(f"[RUN] {label}")
    print(f"      {' '.join(cmd)}")
    print("=" * 68, flush=True)
    started = time.monotonic()
    try:
        proc = subprocess.run(cmd, cwd=str(REPO), env=env)
        code = proc.returncode
    except OSError as exc:
        print(f"[ERROR] 无法启动: {exc}", flush=True)
        code = 127
    elapsed = time.monotonic() - started
    ok = code == 0
    print(f"[{'PASS' if ok else 'FAIL'}] {label}  ({elapsed:.1f}s, exit {code})", flush=True)
    return ok, elapsed


def main(argv: list[str]) -> int:
    _utf8_console()
    backend_only = "--backend-only" in argv
    unknown = [a for a in argv if a != "--backend-only"]
    if unknown:
        print(f"未知参数: {' '.join(unknown)}")
        print("用法: python scripts/run_tests.py [--backend-only]")
        return 2

    python = _python()
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"

    print(f"仓库: {REPO}")
    print(f"Python: {python}")

    missing = [p for p in ("app/tests_backend.py", "app/tests_preprocess.py",
                           "app/tests_lyrics_text.py", "app/tests_audio.py")
               if not (REPO / p).exists()]
    if missing:
        print(f"[ERROR] 缺少测试文件: {', '.join(missing)}")
        return 1

    node = None
    if not backend_only:
        node = shutil.which("node")
        if not node:
            print("[ERROR] 找不到 node。前端冒烟需要 Node 22+；")
            print("        安装 Node 后重试，或加 --backend-only 只跑 Python 测试。")
            return 1
        if not (REPO / "scripts" / "frontend_smoke.mjs").exists():
            print("[ERROR] 缺少 scripts/frontend_smoke.mjs")
            return 1
        if not (REPO / "scripts" / "frontend_unit_tests.mjs").exists():
            print("[ERROR] 缺少 scripts/frontend_unit_tests.mjs")
            return 1
        try:
            ver = subprocess.run([node, "--version"], capture_output=True, text=True, timeout=15)
        except OSError as exc:
            print(f"[ERROR] 无法运行 node: {exc}")
            return 1
        version_text = (ver.stdout or "").strip() or (ver.stderr or "").strip()
        major = _node_major(version_text)
        if major is None or major < 22:
            print(f"[ERROR] 需要 Node 22+，当前: {version_text or '无法识别版本'}")
            print("        安装/升级 Node 后重试，或加 --backend-only 只跑 Python 测试。")
            return 1
        print(f"Node: {node} ({version_text})")

    steps: list[tuple[str, list[str]]] = [
        ("后端自测 (app/tests_backend.py)", [python, str(REPO / "app" / "tests_backend.py")]),
        ("预处理单测 (app/tests_preprocess.py)", [python, str(REPO / "app" / "tests_preprocess.py")]),
        ("已校对文本导入单测 (app/tests_lyrics_text.py)", [python, str(REPO / "app" / "tests_lyrics_text.py")]),
        ("音频单测 (app/tests_audio.py)", [python, str(REPO / "app" / "tests_audio.py")]),
    ]
    if not backend_only:
        steps.append(("前端冒烟 (scripts/frontend_smoke.mjs)", [node, str(REPO / "scripts" / "frontend_smoke.mjs")]))
        steps.append(("前端单测 (scripts/frontend_unit_tests.mjs)", [node, "--test", str(REPO / "scripts" / "frontend_unit_tests.mjs")]))

    results: list[tuple[str, bool, float]] = []
    for label, cmd in steps:
        ok, elapsed = _run(label, cmd, env)
        results.append((label, ok, elapsed))
        if not ok:
            print(f"\n[STOP] {label} 失败，后续步骤跳过。", flush=True)
            break

    print()
    print("=" * 68)
    print("测试汇总")
    for label, ok, elapsed in results:
        print(f"  [{'PASS' if ok else 'FAIL'}] {label}  {elapsed:.1f}s")
    skipped = steps[len(results):]
    for label, _ in skipped:
        print(f"  [SKIP] {label}")
    failed = [label for label, ok, _ in results if not ok]
    print("=" * 68)
    if failed:
        print(f"结果：{len(results) - len(failed)} 步通过，{len(failed)} 步失败")
        return 1
    print(f"结果：{len(results)} 步全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
