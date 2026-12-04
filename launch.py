# -*- coding: utf-8 -*-
"""启动器：选端口 -> 开浏览器 -> 起 Flask 服务。双击 run.bat 调它。

后端契约（见 docs/DESIGN.md）：app/server.py 必须提供 create_app(data_dir) -> Flask
"""

from __future__ import annotations

import os
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser

BASE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(BASE, "data")


def port_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            sock.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def already_running(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/ping", timeout=0.8) as resp:
            return resp.status == 200
    except (urllib.error.URLError, OSError):
        return False


def main() -> int:
    os.environ.setdefault("PYTHONUTF8", "1")
    os.environ["PATH"] = os.path.join(BASE, "ffmpeg") + os.pathsep + os.environ.get("PATH", "")
    os.makedirs(DATA, exist_ok=True)
    sys.path.insert(0, os.path.join(BASE, "app"))

    from version import read_version  # noqa: E402

    start_port = int(os.environ.get("PORT", "5002"))

    for port in range(start_port, start_port + 10):
        if already_running(port):
            url = f"http://127.0.0.1:{port}/"
            print(f"服务已经在运行：{url}")
            webbrowser.open(url)
            return 0

    port = next((p for p in range(start_port, start_port + 10) if port_free(p)), None)
    if port is None:
        print("5002-5011 端口都被占用，起不来。请关掉占用端口的程序再试。")
        input("按回车关闭...")
        return 1

    url = f"http://127.0.0.1:{port}/"

    def open_later() -> None:
        time.sleep(1.5)
        webbrowser.open(url)

    threading.Thread(target=open_later, daemon=True).start()

    print("=" * 58)
    print(f"  歌词校对台 v{read_version()} 正在启动")
    print(f"  浏览器会自动打开：{url}")
    print("  素材放在 data\\ 下（一个子文件夹一个片段）")
    print("  这个黑窗口不能关，关了服务就停了。用完再关。")
    print("=" * 58)

    from server import create_app  # noqa: E402

    app = create_app(DATA)
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\n已停止。")
        sys.exit(0)
