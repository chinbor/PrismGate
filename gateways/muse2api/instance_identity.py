# -*- coding: utf-8 -*-
"""muse2api 实例标识：只用于重启后核对是否仍是原网关，不含凭据。"""
from __future__ import annotations

import os
import re
import threading
import uuid
from pathlib import Path

_LOCK = threading.Lock()
_CACHED = ""
_INSTANCE_RE = re.compile(r"^[a-f0-9]{32}$")


def instance_id_path(data_dir: str) -> str:
    return os.path.join(str(data_dir or ""), "instance_id")


def load_or_create_instance_id(data_dir: str) -> str:
    """读取或创建持久实例 ID。失败时退回进程内 ID，调用方仍可核对当次进程。"""
    global _CACHED
    with _LOCK:
        if _CACHED and _INSTANCE_RE.fullmatch(_CACHED):
            return _CACHED
        path = instance_id_path(data_dir)
        try:
            if data_dir:
                os.makedirs(data_dir, exist_ok=True)
            if os.path.isfile(path):
                raw = Path(path).read_text(encoding="utf-8").strip().lower()
                if _INSTANCE_RE.fullmatch(raw):
                    _CACHED = raw
                    return _CACHED
            value = uuid.uuid4().hex
            Path(path).write_text(value, encoding="utf-8")
            _CACHED = value
            return value
        except Exception:
            _CACHED = uuid.uuid4().hex
            return _CACHED


def reset_instance_id_cache() -> None:
    """测试用：清空进程内缓存，不删除磁盘文件。"""
    global _CACHED
    with _LOCK:
        _CACHED = ""
