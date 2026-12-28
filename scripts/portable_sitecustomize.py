# -*- coding: utf-8 -*-
"""Portable embeddable Python path helper.

Trust cwd only when it is one of the three in-package gateway roots derived
from the running embeddable interpreter. Directory names alone are not enough.
"""
from __future__ import annotations

import os
import stat
import sys
from pathlib import Path

_GATEWAY_MARKERS = {
    "Flow2API": "main.py",
    "Vids2API": "main.py",
    "muse2api": "app.py",
}
_REPARSE = 0x400


def _fs(path: Path) -> str:
    text = os.path.abspath(str(path))
    if os.name == "nt" and not text.startswith("\\\\?\\"):
        return "\\\\?\\" + text
    return text


def _is_reparse(path: Path) -> bool:
    try:
        info = os.lstat(_fs(path))
    except OSError:
        return True
    if stat.S_ISLNK(info.st_mode):
        return True
    return bool(getattr(info, "st_file_attributes", 0) & _REPARSE)


def _under(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except (OSError, ValueError):
        return False


def _walk_has_reparse(path: Path, root: Path) -> bool:
    try:
        current = path
        root_resolved = root.resolve()
        seen: set[str] = set()
        while True:
            key = os.path.normcase(str(current))
            if key in seen:
                return True
            seen.add(key)
            if _is_reparse(current):
                return True
            if current.resolve() == root_resolved:
                return False
            parent = current.parent
            if parent == current:
                return True
            current = parent
    except OSError:
        return True


def package_root(executable: str | None = None) -> Path | None:
    try:
        exe = Path(executable or sys.executable).resolve()
    except OSError:
        return None
    runtime = exe.parent
    if runtime.name.lower() != "python" or runtime.parent.name.lower() != "runtime":
        return None
    root = runtime.parent.parent
    expected = root / "runtime" / "python" / "python.exe"
    try:
        if exe != expected.resolve():
            return None
    except OSError:
        return None
    if not (runtime / "python312.dll").is_file():
        return None
    for item in (exe, runtime, runtime.parent, root, root / "gateways"):
        if item.exists() and _is_reparse(item):
            return None
    if not _under(runtime, root):
        return None
    return root


def gateway_cwd(
    cwd: Path | None = None,
    executable: str | None = None,
) -> str | None:
    root = package_root(executable)
    if root is None:
        return None
    try:
        current = (cwd or Path.cwd())
        current_resolved = current.resolve()
        root_resolved = root.resolve()
    except OSError:
        return None
    gateways = root / "gateways"
    for name, marker in _GATEWAY_MARKERS.items():
        expected = gateways / name
        try:
            expected_resolved = expected.resolve()
        except OSError:
            continue
        if current_resolved != expected_resolved:
            continue
        if expected_resolved.parent != (root_resolved / "gateways"):
            return None
        if not _under(expected_resolved, root_resolved):
            return None
        if _walk_has_reparse(expected, root) or _walk_has_reparse(current, root):
            return None
        if not (expected / marker).is_file():
            return None
        return str(expected_resolved)
    return None


def apply(
    path: list[str] | None = None,
    cwd: Path | None = None,
    executable: str | None = None,
) -> list[str]:
    target = sys.path if path is None else path
    allowed = gateway_cwd(cwd, executable)
    if allowed and allowed not in target:
        target.insert(0, allowed)
    return target


apply()
