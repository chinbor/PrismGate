# -*- coding: utf-8 -*-
"""管家同进程非敏感设置备份目录、预览令牌与恢复编排。

客户端只能提交服务端生成的不透明 ID，不能提交路径。
备份只含可校验的非敏感设置，不导出任务库。
"""
from __future__ import annotations

import hashlib
import json
import re
import secrets
import threading
import time
from pathlib import Path
from typing import Any

from core.diagnostics import redact_text
from core.safe_backup import (
    MANIFEST_NAME,
    SETTINGS_PAYLOAD,
    SafeBackupError,
    assert_plain_path,
    create_safe_backup,
    extract_safe_settings,
    preview_restore,
    restore_safe_settings,
    rollback_safe_settings,
)
from core.settings_store import SettingsStore

BACKUP_ID_RE = re.compile(r"^[a-f0-9]{32}$")
PREVIEW_TTL_SEC = 300.0
UNDO_DIR_NAME = "undo"
FORBIDDEN_CLIENT_KEYS = frozenset({
    "path",
    "dir",
    "file",
    "backup_dir",
    "undo_dir",
    "settings_path",
    "root",
})

_PREVIEW_LOCK = threading.Lock()
_PREVIEWS: dict[str, dict[str, Any]] = {}


class SettingsBackupApiError(ValueError):
    """备份接口拒绝或失败。"""

    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = int(status)


def _error(message: str, status: int = 400) -> SettingsBackupApiError:
    return SettingsBackupApiError(redact_text(message, max_len=220) or "设置备份操作被拒绝", status)


def backup_root_for(settings_path: str) -> Path:
    """固定落在设置文件同级的应用私有目录。"""
    settings = Path(settings_path)
    root = settings.parent / "backups" / "settings-safe"
    assert_plain_path(root, label="备份根目录")
    return root


def undo_dir_for(settings_path: str) -> Path:
    return backup_root_for(settings_path) / UNDO_DIR_NAME


def _require_id(raw: Any) -> str:
    backup_id = str(raw or "").strip()
    if not BACKUP_ID_RE.fullmatch(backup_id):
        raise _error("备份编号无效")
    return backup_id


def _reject_client_paths(payload: dict[str, Any] | None) -> dict[str, Any]:
    data = payload if isinstance(payload, dict) else {}
    leaked = [key for key in data if key in FORBIDDEN_CLIENT_KEYS]
    if leaked:
        raise _error("禁止提交路径")
    return data


def _backup_dir(settings_path: str, backup_id: str) -> Path:
    root = backup_root_for(settings_path)
    folder = root / backup_id
    assert_plain_path(folder, label="备份目录")
    try:
        folder.resolve().relative_to(root.resolve())
    except ValueError as exc:
        raise _error("备份编号无效") from exc
    if folder.parent != root:
        raise _error("备份编号无效")
    return folder


def _payload_fingerprint(folder: Path) -> str:
    digest = hashlib.sha256()
    for name in (MANIFEST_NAME, SETTINGS_PAYLOAD):
        path = folder / name
        assert_plain_path(path, label="备份文件")
        digest.update(name.encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
    return digest.hexdigest()


def settings_fingerprint(disk: dict[str, Any]) -> str:
    safe = extract_safe_settings(disk)
    blob = json.dumps(safe, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(blob.encode("utf-8")).hexdigest()


def _purge_previews_locked(now: float) -> None:
    expired = [token for token, item in _PREVIEWS.items() if float(item.get("expires_at") or 0) <= now]
    for token in expired:
        _PREVIEWS.pop(token, None)


def list_backups(settings_path: str) -> dict[str, Any]:
    root = backup_root_for(settings_path)
    items: list[dict[str, str]] = []
    if root.is_dir():
        for child in sorted(root.iterdir(), key=lambda path: path.name):
            if not BACKUP_ID_RE.fullmatch(child.name) or not child.is_dir():
                continue
            try:
                assert_plain_path(child, label="备份目录")
                manifest = json.loads((child / MANIFEST_NAME).read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError, UnicodeError, SafeBackupError):
                continue
            created = str((manifest or {}).get("created_at") or "")
            items.append({"id": child.name, "created_at": created})
    can_undo = False
    undo_file = undo_dir_for(settings_path) / "undo.json"
    try:
        assert_plain_path(undo_file, label="撤销文件")
        can_undo = undo_file.is_file()
    except SafeBackupError:
        can_undo = False
    return {"backups": items, "can_undo": can_undo}


def create_backup(settings_path: str, store: SettingsStore, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    _reject_client_paths(payload)
    if not isinstance(store, SettingsStore) or Path(store.path) != Path(settings_path):
        raise _error("设置存储实例不匹配", 500)
    backup_id = secrets.token_hex(16)
    folder = _backup_dir(settings_path, backup_id)
    try:
        create_safe_backup(settings_path, str(folder))
    except SafeBackupError as exc:
        raise _error(str(exc)) from exc
    return {"ok": True}


def preview_backup(
    settings_path: str,
    store: SettingsStore,
    payload: dict[str, Any] | None,
) -> dict[str, Any]:
    data = _reject_client_paths(payload)
    backup_id = _require_id(data.get("id"))
    folder = _backup_dir(settings_path, backup_id)
    if not folder.is_dir():
        raise _error("备份不存在", 404)
    try:
        preview = preview_restore(str(folder), store)
        fingerprint = _payload_fingerprint(folder)
        current = store.read_existing()
    except SafeBackupError as exc:
        raise _error(str(exc)) from exc
    except Exception as exc:
        raise _error("无法预览备份") from exc
    token = secrets.token_urlsafe(24)
    now = time.monotonic()
    with _PREVIEW_LOCK:
        _purge_previews_locked(now)
        _PREVIEWS[token] = {
            "id": backup_id,
            "payload_fp": fingerprint,
            "settings_fp": settings_fingerprint(current),
            "expires_at": now + PREVIEW_TTL_SEC,
        }
    changes = [
        {"key": item["field"], "before": item.get("from"), "after": item.get("to")}
        for item in preview.get("changes") or []
    ]
    return {"changes": changes, "token": token}


def restore_backup(
    settings_path: str,
    store: SettingsStore,
    payload: dict[str, Any] | None,
) -> dict[str, Any]:
    data = _reject_client_paths(payload)
    if data.get("confirm") is not True:
        raise _error("恢复前需要确认")
    backup_id = _require_id(data.get("id"))
    token = str(data.get("token") or "").strip()
    if not token:
        raise _error("预览已过期，请重新预览")
    folder = _backup_dir(settings_path, backup_id)
    now = time.monotonic()
    with _PREVIEW_LOCK:
        _purge_previews_locked(now)
        record = dict(_PREVIEWS.get(token) or {})
    if not record or record.get("id") != backup_id:
        raise _error("预览已过期，请重新预览")

    def _verify(disk: dict[str, Any], _incoming: dict[str, Any]) -> None:
        if time.monotonic() >= float(record.get("expires_at") or 0):
            raise SafeBackupError("预览已过期，请重新预览")
        if settings_fingerprint(disk) != record.get("settings_fp"):
            raise SafeBackupError("当前设置已变化，请重新预览")
        if _payload_fingerprint(folder) != record.get("payload_fp"):
            raise SafeBackupError("备份包已变化，请重新预览")

    try:
        restore_safe_settings(
            str(folder),
            store,
            undo_dir=str(undo_dir_for(settings_path)),
            before_write=_verify,
        )
    except SafeBackupError as exc:
        raise _error(str(exc)) from exc
    with _PREVIEW_LOCK:
        _PREVIEWS.pop(token, None)
    return {"ok": True}


def undo_backup(
    settings_path: str,
    store: SettingsStore,
    payload: dict[str, Any] | None,
) -> dict[str, Any]:
    data = _reject_client_paths(payload)
    if data.get("confirm") is not True:
        raise _error("撤销前需要确认")
    try:
        result = rollback_safe_settings(str(undo_dir_for(settings_path)), store)
    except SafeBackupError as exc:
        raise _error(str(exc)) from exc
    skipped = [str(key) for key in (result.get("skipped") or [])]
    return {"ok": True, "skipped": skipped}


def reset_preview_tokens() -> None:
    with _PREVIEW_LOCK:
        _PREVIEWS.clear()
