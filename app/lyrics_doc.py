# -*- coding: utf-8 -*-
"""lyrics.json v2 文档：规范化、原子读写、交付 QRC 生成与导出。

文档结构见 docs/DESIGN.md §1.2；`read_json_doc` 从 common 再导出，
保持 `lyrics_doc.read_json_doc` 这一历史入口可用。
"""

from __future__ import annotations

import os
import re
import threading

import common
import lyrics_format
import storage
from common import read_json_doc  # noqa: F401  （再导出）

PLACEHOLDER_CHAR = "？"                                # 无语音占位行（不是插字占位符）
INSERT_PLACEHOLDER = "※"                              # 编辑器插字占位符（导出前必须拦）

# 同一工程的 json + QRC + 旧 QRC 清理必须是一个临界区：threaded 服务下两个保存
# 并发时，A 写完 json、B 写完 json+QRC、A 再写 QRC，就会出现 json/QRC 版本错位。
_save_locks: dict = {}
_save_guard = threading.Lock()


def _project_lock(proj: str) -> threading.Lock:
    key = os.path.realpath(proj)
    with _save_guard:
        lock = _save_locks.get(key)
        if lock is None:
            lock = threading.Lock()
            _save_locks[key] = lock
        return lock


# ---------------------------------------------------------------- 规范化 / 读写


def _ms(value) -> int:
    """毫秒取整并夹到 [0, MAX_MS]；脏数据也保证能再保存一次。"""
    return min(common.MAX_MS, max(0, common.as_int(value)))


def _opt_ms(value):
    """可空毫秒：None 保持 None，其余按 _ms 规整。"""
    if value is None:
        return None
    return _ms(value)


def _norm_flags(value) -> list:
    if isinstance(value, str):
        return [value] if value else []
    if isinstance(value, (list, tuple)):
        return [str(item) for item in value if str(item)]
    return []


def _line_ext(ln: dict) -> dict:
    """行级 v2 扩展字段（normalize 用）。

    win_start_ms / win_end_ms（DESIGN D14）是 `[语音]` 括号的权威窗口，
    只服务编辑器显示与行时间校验，导出仍只用 start_ms / end_ms。
    成对字段同缺同存：只剩一半时整对置 None（前端按首末字兜底，避免两端口径分叉）。
    """
    win_s = _opt_ms(ln.get("win_start_ms"))
    win_e = _opt_ms(ln.get("win_end_ms"))
    if win_s is None or win_e is None:
        win_s = win_e = None
    return {
        "ocr_text": str(ln.get("ocr_text") or ""),
        "asr_raw_text": str(ln.get("asr_raw_text") or ""),
        "ocr_start_ms": _opt_ms(ln.get("ocr_start_ms")),
        "ocr_end_ms": _opt_ms(ln.get("ocr_end_ms")),
        "kind": str(ln.get("kind") or ""),
        "aligned": bool(ln.get("aligned")),
        "flags": _norm_flags(ln.get("flags")),
        "win_start_ms": win_s,
        "win_end_ms": win_e,
    }


def normalize(doc: dict) -> dict:
    """规范化 v2 文档：毫秒取整、行 start/end 重算为首字/末字、text 由 words 重算，
    补齐扩展字段、album/source 与 updated_at。"""
    doc = doc or {}
    meta_in = doc.get("meta") or {}
    meta = {
        "title": str(meta_in.get("title") or ""),
        "artist": str(meta_in.get("artist") or ""),
        "album": str(meta_in.get("album") or "未知专辑"),
        "offset_ms": common.as_int(meta_in.get("offset_ms")),
        "source": str(meta_in.get("source") or "ocr+asr"),
        "updated_at": common.now_iso(),
    }
    ocr_filename = meta_in.get("ocr_filename")
    if ocr_filename not in (None, ""):
        meta["ocr_filename"] = str(ocr_filename)

    out_lines = []
    for ln in doc.get("lines") or []:
        if not isinstance(ln, dict):
            continue
        words = []
        for w in ln.get("words") or []:
            if not isinstance(w, dict):
                continue
            ch = str(w.get("char") or "")
            if not ch:
                continue
            ws = _ms(w.get("start_ms"))
            we = _ms(w.get("end_ms"))
            words.append({"char": ch, "start_ms": ws, "end_ms": we})

        start = _ms(ln.get("start_ms"))
        end = _ms(ln.get("end_ms"))
        text_line = str(ln.get("text") or "")
        if words:
            start = words[0]["start_ms"]        # 行 start = 首字 start（契约）
            end = words[-1]["end_ms"]           # 行 end = 末字 end（契约）
            text_line = "".join(w["char"] for w in words)  # v2：text 恒由 words 重算
        out = {"start_ms": start, "end_ms": end, "text": text_line, "words": words}
        out.update(_line_ext(ln))
        out_lines.append(out)

    return {"version": 2, "meta": meta, "lines": out_lines}


def _line_window(ln: dict) -> tuple:
    """校验用窗口：优先 win_*，缺字段时退回首末字 / 行起止（与前端一致）。"""
    words = [w for w in (ln.get("words") or []) if isinstance(w, dict)]
    ws = ln.get("win_start_ms")
    we = ln.get("win_end_ms")
    if ws is not None and we is not None:
        return _ms(ws), _ms(we)
    if words:
        return _ms(words[0].get("start_ms")), _ms(words[-1].get("end_ms"))
    return _ms(ln.get("start_ms")), _ms(ln.get("end_ms"))


def validate_v2_doc(doc: dict) -> list:
    """后端镜像体检：返回 warnings（只报警、不阻断，方案 §3）。

    判据与前端 checks.js 的 L1/L2 一致：行窗口正时长、首末字在窗口内、
    每字正时长、相邻字不交叉、相邻行不倒挂（文本顺序，不排序）。
    后端不做第二道闸门：前端过了、后端拒会造成双真相，历史脏数据也会永远存不回去。
    """
    warnings: list = []
    lines = [ln for ln in (doc.get("lines") or []) if isinstance(ln, dict)]
    if not lines:
        return ["文档里没有任何歌词行"]

    prev = None
    for idx, ln in enumerate(lines):
        no = idx + 1
        words = [w for w in (ln.get("words") or []) if isinstance(w, dict)]
        if not words:
            warnings.append(f"第 {no} 块没有任何字")
            prev = None
            continue
        for k, w in enumerate(words):
            # 「※」是编辑器插字占位符，任何位置都拦；「？」是无语音占位行/普通字，不在此列
            if str(w.get("char") or "") == INSERT_PLACEHOLDER:
                warnings.append(f"第 {no} 块第 {k + 1} 字还是插字占位符「※」，先改成真正的字")

        win_s, win_e = _line_window(ln)
        first, last = words[0], words[-1]
        start = common.as_int(first.get("start_ms"))
        end = common.as_int(last.get("end_ms"))
        if not (win_e > win_s):
            warnings.append(f"第 {no} 块行时长为 {win_e - win_s}ms（窗口 {win_s}–{win_e}）")
        else:
            if start < win_s:
                warnings.append(
                    f"第 {no} 块首字「{first.get('char') or ''}」{start}"
                    f" 早于本行窗口起点 {win_s}"
                )
            if end > win_e:
                warnings.append(
                    f"第 {no} 块末字「{last.get('char') or ''}」结束于 {end}，"
                    f"超出本行窗口终点 {win_e}"
                )
            for k, w in enumerate(words):
                ws = common.as_int(w.get("start_ms"))
                we = common.as_int(w.get("end_ms"))
                if not (we > ws):
                    warnings.append(f"第 {no} 块第 {k + 1} 字「{w.get('char') or ''}」时长为 {we - ws}ms（{ws}）")
                if k > 0:
                    p = words[k - 1]
                    pe = common.as_int(p.get("end_ms"))
                    if pe > ws:
                        warnings.append(
                            f"第 {no} 块第 {k + 1} 字「{w.get('char') or ''}」{ws}–{we} 与第 {k} 字"
                            f"「{p.get('char') or ''}」{common.as_int(p.get('start_ms'))}–{pe}"
                            f" 交叉（重叠 {pe - ws}ms）"
                        )
        # L2 用行区间（首字 start / 末字 end）判断，与前端 checkBetween 一致；
        # 窗口为 0 的行只跳过它自己的 L1，不阻断与相邻行的 L2。
        if prev is not None:
            p_start, p_end = prev
            if p_end > p_start and end > start and p_end > start:
                warnings.append(
                    f"第 {no} 块与第 {no - 1} 块时间交叉或倒挂（第 {no - 1} 块结束 {p_end}"
                    f" > 第 {no} 块开始 {start}）"
                )
        prev = (start, end)
    return warnings


def write_json_doc(path: str, doc: dict) -> dict:
    """规范化 + 原子写，返回实际落盘的（规范化后的）结构。"""
    norm = normalize(doc)
    common.atomic_write(path, common.json_bytes(norm))
    return norm


def load_lyrics(proj: str, pid: str) -> dict:
    """取项目歌词：有 lyrics.json 用 json（v1 读入后按 v2 规范化，不落盘），
    否则返回空 v2 文档。"""
    jp = os.path.join(proj, storage.JSON_NAME)
    if os.path.isfile(jp):
        doc = read_json_doc(jp)
        try:
            version = int(doc.get("version") or 1)
        except (TypeError, ValueError):
            version = 1
        return normalize(doc) if version < 2 else doc
    return {
        "version": 2,
        "meta": {
            "title": pid, "artist": "", "album": "未知专辑", "offset_ms": 0,
            "source": "ocr+asr", "updated_at": common.now_iso(),
        },
        "lines": [],
    }


# ---------------------------------------------------------------- 预处理工程（v2）

def is_placeholder_line(line: dict) -> bool:
    """无语音占位行：words 仍是单个 `？`（不按 kind 判断）。

    用户按 D17 的省力路径手写的 `？(s,d)` 新增行 `kind='manual'`，与预处理产出的
    `kind='placeholder'` 是同一种占位语义，导出时必须一起过滤；否则 QRC 里会留下
    唱不出来的 `？` token。真实歌词里不会有单个 `？` 作为字。
    """
    if not isinstance(line, dict):
        return False
    words = line.get("words") or []
    return (
        len(words) == 1
        and isinstance(words[0], dict)
        and str(words[0].get("char") or "") == PLACEHOLDER_CHAR
    )


def first_token_ms(doc: dict) -> int:
    """最终模型里第一个非 `？` token 的 start_ms；没有真实 token 时 0。"""
    for line in doc.get("lines") or []:
        for word in line.get("words") or []:
            if isinstance(word, dict) and str(word.get("char") or "") != PLACEHOLDER_CHAR:
                return max(0, common.as_int(word.get("start_ms")))
    return 0


def _qrc_base(ocr_filename, source="") -> str:
    """输入名 -> 交付文件名 base。

    对比文件：去扩展名，再去掉最后一个 `_ocr`；QRC（source="qrc"）再去掉尾部
    的 `(_<数字>)?_qrc`，让交付名回到上游原名（否则 `lyrics_qrc_15000.txt` 会
    变成 `lyrics_qrc_15000_15000_qrc.txt`）。
    """
    name = os.path.basename(str(ocr_filename or ""))
    stem = os.path.splitext(name)[0]
    if stem.endswith("_ocr"):
        stem = stem[:-4]
    elif "_ocr" in stem:
        idx = stem.rfind("_ocr")
        stem = stem[:idx] + stem[idx + 4:]
    if source == "qrc":
        # 尾部可能是 `_qrc` / `_15000_qrc` / `_qrc_15000`（旧初稿命名），反复剥到一个不剩
        while True:
            m = re.search(r"(_\d+)?_qrc(_\d+)?$", stem)
            if m is None:
                break
            stem = stem[:m.start()]
    stem = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", stem).strip(" .")
    return stem[:120] or "lyrics"


def qrc_filename(doc: dict) -> str:
    """预处理工程交付文件名：`<base>_<首字ms>_qrc.txt`。"""
    meta = doc.get("meta") or {}
    base = _qrc_base(meta.get("ocr_filename"), meta.get("source"))
    return f"{base}_{first_token_ms(doc)}_qrc.txt"


def _qrc_copy(doc: dict) -> dict:
    """导出用副本：过滤占位行，标题固定“未知”，不改动入参。"""
    meta = dict(doc.get("meta") or {})
    meta["title"] = "未知"
    meta["artist"] = ""
    if not meta.get("album"):
        meta["album"] = "未知专辑"
    lines = [ln for ln in (doc.get("lines") or []) if not is_placeholder_line(ln)]
    return {"version": doc.get("version", 2), "meta": meta, "lines": lines}


def qrc_text(doc: dict) -> str:
    """生成/导出共用的 QRC 序列化入口（过滤占位行 + `[ti:未知]`）。"""
    return lyrics_format.lyrics_to_qrc(_qrc_copy(doc))


def _remove_old_generated_qrc(proj: str, base: str, keep: str) -> None:
    """只删本工具生成的 `^<base>_\\d+_qrc\\.txt$`。"""
    pattern = re.compile("^" + re.escape(base) + r"_\d+_qrc\.txt$")
    for name in storage.list_files(proj):
        if name == keep or not pattern.match(name):
            continue
        full = os.path.join(proj, name)
        if not os.path.isfile(full):
            continue
        try:
            os.remove(full)
        except OSError:
            pass


def save_preprocessed(proj: str, doc: dict) -> dict:
    """v2 文档落盘：写 lyrics.json -> 重写交付 QRC -> 清理旧交付文件。

    warnings 是后端镜像体检结果（只报警、不阻断，方案 §3）：前端收到后显示在
    #draftLint，但不影响落盘。
    """
    # 先把 QRC 文本算出来再落盘：序列化失败时不要留下“新 json + 旧 QRC”的半截结果
    norm = normalize(doc)
    qrc = qrc_text(norm)
    meta = norm.get("meta") or {}
    base = _qrc_base(meta.get("ocr_filename"), meta.get("source"))
    name = qrc_filename(norm)
    path = storage.safe_join(proj, name)
    with _project_lock(proj):
        common.atomic_write(os.path.join(proj, storage.JSON_NAME), common.json_bytes(norm))
        common.atomic_write(path, qrc.encode("utf-8"))
        _remove_old_generated_qrc(proj, base, name)
    return {
        "doc": norm,
        "qrc_name": name,
        "first_ms": first_token_ms(norm),
        "warnings": validate_v2_doc(norm),
    }


def _qrc_newer_than_json(proj: str, qrc_path: str) -> bool:
    """交付 QRC 是否仍是 json 的派生结果。

    lyrics.json 比 QRC 新说明上次保存只写了一半，或有人手改了 json；此时必须
    重新生成，不能把旧 QRC 当交付物导出去。json 不存在时按旧行为直接信 QRC。
    """
    jp = os.path.join(proj, storage.JSON_NAME)
    try:
        qst = os.stat(qrc_path)
        jst = os.stat(jp)
    except OSError:
        return True
    return qst.st_mtime_ns >= jst.st_mtime_ns


def read_or_write_qrc(proj: str, doc: dict) -> tuple:
    """导出用：磁盘 QRC 仍是当前 json 的派生结果就直接读，否则现场重生成并写盘。"""
    name = qrc_filename(doc)
    path = storage.safe_join(proj, name)
    with _project_lock(proj):
        if os.path.isfile(path) and _qrc_newer_than_json(proj, path):
            with open(path, "rb") as fh:
                return name, fh.read().decode("utf-8-sig")
        text = qrc_text(normalize(doc))         # 与 §3.3 一致：始终先 normalize
        common.atomic_write(path, text.encode("utf-8"))
        return name, text
