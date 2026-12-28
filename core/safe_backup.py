# -*- coding: utf-8 -*-
"""非敏感设置的本地可恢复备份。

只导出并恢复可严格校验的运维字段。鉴权、免密、CORS、公开基址、管理员项、
凭据和代理一律排除。完整任务库含隐私列，不得标为安全备份。

集成限制（本模块不改 app.py）：
- 恢复/撤销必须传入目标 settings.json 对应的 SettingsStore 实例，以复用其
  跨进程锁和同实例内存快照。
- 若管家进程已持有另一份 SettingsStore，磁盘锁能避免写坏文件，但该进程的
  `_SETTINGS` 与 `_cache` 不会自动热更新。接入时只能在管家进程内对
  `app._SETTINGS_STORE` 调用，并在成功后用 snapshot() 同步内存。
- 禁止在管家运行时由第二个进程直接恢复。
"""
from __future__ import annotations

import copy
import hashlib
import json
import math
import os
import re
import sqlite3
import tempfile
import time
from pathlib import Path
from typing import Any

from core.diagnostics import redact_text
from core.settings_store import (
    SettingsCorruptError,
    SettingsError,
    SettingsMissingError,
    SettingsStore,
    SettingsWriteError,
    atomic_write_json,
    merge_settings,
    read_settings_file,
)

BACKUP_FORMAT = "prismgate-safe-backup"
BACKUP_VERSION = 2
UNDO_FORMAT = "prismgate-safe-backup-undo"
UNDO_VERSION = 1
MANIFEST_NAME = "manifest.json"
SETTINGS_PAYLOAD = "settings.safe.json"
TASK_INDEX_PAYLOAD = "task-index.safe.json"
UNDO_NAME = "undo.json"
UNDO_TMP_PREFIX = ".undo-"
UNDO_TMP_SUFFIX = ".tmp"
UNDO_TOP_KEYS = ("format", "version", "fields", "applied")
UNDO_FIELD_KEYS = ("existed", "restorable", "value")

RESTORE_KEYS = (
    "watchdog_enabled",
    "notify_enabled",
    "log_max_mb",
    "low_credit_warn",
    "cookie_expire_warn_days",
    "colab_idle_stop_minutes",
    "v1_max_concurrent",
    "v1_disabled_models",
    "v1_pinned_models",
    "grok_channels",
    "user_stopped_services",
)
PROTECTED_KEYS = (
    "require_v1_auth",
    "v1_api_key",
    "v1_cors_allowed_origins",
    "v1_public_base_url",
    "proxy_url",
    "admin_auth",
    "muse_key",
    "api_key",
)
BLOCKED_PAYLOAD_KEYS = PROTECTED_KEYS + (
    "password",
    "auto_update_check_hours",
)

TASK_TABLE = "v1_tasks"
TASK_INDEX_COLUMNS = (
    "id",
    "kind",
    "status",
    "model",
    "requested_model",
    "service",
    "created_at",
    "updated_at",
    "failover",
)
TASK_SENSITIVE_COLUMNS = (
    "prompt",
    "text",
    "error",
    "media_json",
    "request_json",
    "video_media_id",
    "attempts_json",
)
GROK_PUBLIC_CHANNELS = ("web", "build")
_MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$")
_SERVICE_ID_RE = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")


class SafeBackupError(ValueError):
    """安全备份或恢复被拒绝。"""


def _safe_error(message: str) -> SafeBackupError:
    return SafeBackupError(redact_text(message, max_len=220) or "安全备份操作被拒绝")


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _is_reparse(path: Path) -> bool:
    try:
        st = path.lstat()
    except OSError:
        return False
    if path.is_symlink():
        return True
    return bool(getattr(st, "st_file_attributes", 0) & 1024)


def assert_plain_path(path: Path, *, label: str) -> Path:
    """拒绝路径自身及任一上级目录上的链接或重解析点。"""
    cursor = Path(path)
    seen: set[str] = set()
    while True:
        key = os.path.normcase(os.path.abspath(str(cursor)))
        if key in seen:
            break
        seen.add(key)
        if cursor.exists() or cursor.is_symlink() or _is_reparse(cursor):
            if _is_reparse(cursor):
                raise _safe_error(f"{label} 含有链接或重解析点")
        parent = cursor.parent
        if parent == cursor:
            break
        cursor = parent
    return Path(path)


def _known_service_ids() -> frozenset[str]:
    try:
        from core.config import load_services

        ids = []
        for item in load_services():
            sid = str((item or {}).get("id") or "").strip()
            if _SERVICE_ID_RE.fullmatch(sid):
                ids.append(sid)
        return frozenset(ids)
    except Exception:
        return frozenset()


def _is_bool(value: Any) -> bool:
    return type(value) is bool


def _is_int(value: Any) -> bool:
    return type(value) is int


def _as_whole_int(value: Any) -> int | None:
    if type(value) is int:
        return value
    if type(value) is float and math.isfinite(value) and value.is_integer():
        return int(value)
    return None


def _is_number(value: Any) -> bool:
    return type(value) in (int, float) and not isinstance(value, bool) and math.isfinite(value)


def _validate_string_list(
    value: Any,
    *,
    item_ok,
    max_items: int = 256,
) -> list[str] | None:
    if not isinstance(value, list) or len(value) > max_items:
        return None
    out: list[str] = []
    seen: set[str] = set()
    for item in value:
        if type(item) is not str:
            return None
        text = item.strip()
        if not item_ok(text) or text in seen:
            if text in seen:
                continue
            return None
        seen.add(text)
        out.append(text)
    return out


def validate_restore_value(key: str, value: Any) -> Any | None:
    """按真实设置 schema 校验单个可恢复字段。失败返回 None。"""
    if key in ("watchdog_enabled", "notify_enabled"):
        return value if _is_bool(value) else None
    if key == "log_max_mb":
        if not _is_number(value):
            return None
        number = float(value)
        return number if 0.5 <= number <= 1024 else None
    if key == "low_credit_warn":
        number = _as_whole_int(value)
        return number if number is not None and 0 <= number <= 1_000_000 else None
    if key == "cookie_expire_warn_days":
        number = _as_whole_int(value)
        return number if number is not None and 0 <= number <= 90 else None
    if key == "colab_idle_stop_minutes":
        number = _as_whole_int(value)
        return number if number is not None and 0 <= number <= 360 else None
    if key == "v1_max_concurrent":
        number = _as_whole_int(value)
        return number if number is not None and 1 <= number <= 32 else None
    if key in ("v1_disabled_models", "v1_pinned_models"):
        return _validate_string_list(value, item_ok=lambda text: bool(_MODEL_ID_RE.fullmatch(text)))
    if key == "grok_channels":
        cleaned = _validate_string_list(
            value,
            item_ok=lambda text: text in GROK_PUBLIC_CHANNELS,
            max_items=8,
        )
        if cleaned is None:
            return None
        ordered = [channel for channel in GROK_PUBLIC_CHANNELS if channel in cleaned]
        return ordered
    if key == "user_stopped_services":
        allowed = _known_service_ids()
        if not allowed:
            return None
        return _validate_string_list(value, item_ok=lambda text: text in allowed, max_items=64)
    return None


def extract_safe_settings(data: dict[str, Any] | None) -> dict[str, Any]:
    """只保留通过 schema 校验的可恢复字段。"""
    src = data if isinstance(data, dict) else {}
    out: dict[str, Any] = {}
    for key in RESTORE_KEYS:
        if key not in src:
            continue
        cleaned = validate_restore_value(key, src[key])
        if cleaned is not None:
            out[key] = copy.deepcopy(cleaned)
    return out


def _require_existing_settings(path: Path) -> dict[str, Any]:
    assert_plain_path(path, label="设置文件")
    if not path.is_file():
        raise _safe_error("目标设置文件缺失，已拒绝恢复")
    try:
        data = read_settings_file(str(path))
    except SettingsCorruptError as exc:
        raise _safe_error("目标设置文件损坏，已拒绝覆盖") from exc
    if not isinstance(data, dict):
        raise _safe_error("目标设置文件损坏，已拒绝覆盖")
    return data


def inspect_task_db(db_path: str) -> dict[str, Any]:
    """核实任务库表结构。完整库含隐私列，不能当作安全备份。"""
    path = Path(db_path)
    report: dict[str, Any] = {
        "path_name": path.name,
        "exists": False,
        "full_db_safe": False,
        "index_restorable": False,
        "tables": [],
        "sensitive_columns": [],
        "reason": "",
    }
    assert_plain_path(path, label="任务库")
    report["exists"] = path.is_file()
    if not report["exists"]:
        report["reason"] = "任务库不存在"
        return report
    conn = sqlite3.connect(f"file:{path.absolute().as_posix()}?mode=ro", uri=True, timeout=3)
    try:
        tables = [
            str(row[0])
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        ]
        report["tables"] = tables
        if TASK_TABLE not in tables:
            report["reason"] = "未找到 v1_tasks 表"
            return report
        columns = [str(row[1]) for row in conn.execute(f"PRAGMA table_info({TASK_TABLE})")]
        sensitive = [name for name in columns if name in TASK_SENSITIVE_COLUMNS]
        report["columns"] = columns
        report["sensitive_columns"] = sensitive
        report["reason"] = (
            "v1_tasks 含 prompt/request_json/media_json 等隐私列，禁止把完整数据库标为安全备份；"
            "脱敏索引缺少还原任务所需正文与幂等表，不能安全恢复。"
        )
        return report
    except sqlite3.Error as exc:
        raise _safe_error("任务库无法只读检查") from exc
    finally:
        conn.close()


def export_task_index(db_path: str) -> dict[str, Any]:
    """导出不含正文的任务索引，仅供核对，不可还原。"""
    inspection = inspect_task_db(db_path)
    payload = {
        "kind": "task-index",
        "restorable": False,
        "inspection": inspection,
        "items": [],
    }
    if not inspection.get("exists") or TASK_TABLE not in inspection.get("tables", []):
        return payload
    columns = [name for name in TASK_INDEX_COLUMNS if name in inspection.get("columns", [])]
    if not columns:
        return payload
    path = Path(db_path)
    conn = sqlite3.connect(f"file:{path.absolute().as_posix()}?mode=ro", uri=True, timeout=3)
    try:
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            f"SELECT {', '.join(columns)} FROM {TASK_TABLE} ORDER BY created_at DESC, id DESC"
        ).fetchall()
        items = []
        for row in rows:
            item = {}
            for col in columns:
                value = row[col]
                if col in ("created_at", "updated_at"):
                    item[col] = float(value or 0)
                elif col == "failover":
                    item[col] = 1 if value else 0
                else:
                    item[col] = str(value or "")
            items.append(item)
        payload["items"] = items
        return payload
    except sqlite3.Error as exc:
        raise _safe_error("任务索引无法只读导出") from exc
    finally:
        conn.close()


def _prepare_backup_dir(backup_dir: Path) -> Path:
    assert_plain_path(backup_dir, label="备份目录")
    try:
        backup_dir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise _safe_error("无法创建备份目录") from exc
    assert_plain_path(backup_dir, label="备份目录")
    if not backup_dir.is_dir():
        raise _safe_error("备份目录无效")
    return backup_dir


def _write_payload(backup_dir: Path, name: str, data: dict[str, Any]) -> dict[str, str]:
    path = backup_dir / name
    assert_plain_path(path, label="备份文件")
    try:
        atomic_write_json(str(path), data)
    except OSError as exc:
        raise _safe_error("备份写入失败") from exc
    return {"name": name, "sha256": _sha256_file(path)}


def create_safe_backup(
    settings_path: str,
    backup_dir: str,
    *,
    task_db_path: str = "",
) -> dict[str, Any]:
    """把可校验的非敏感设置写入独立备份目录。不复制任务库或账号库。"""
    settings_file = Path(settings_path)
    raw = _require_existing_settings(settings_file)
    dest = _prepare_backup_dir(Path(backup_dir))
    safe_settings = extract_safe_settings(raw)
    files = [_write_payload(dest, SETTINGS_PAYLOAD, safe_settings)]
    task_report: dict[str, Any] = {
        "exists": False,
        "full_db_safe": False,
        "index_restorable": False,
        "reason": "未提供任务库",
    }
    if task_db_path:
        task_report = inspect_task_db(task_db_path)
        files.append(_write_payload(dest, TASK_INDEX_PAYLOAD, export_task_index(task_db_path)))
    manifest = {
        "format": BACKUP_FORMAT,
        "version": BACKUP_VERSION,
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "safe": True,
        "includes_secrets": False,
        "settings_keys": sorted(safe_settings),
        "task_db": task_report,
        "files": files,
    }
    try:
        atomic_write_json(str(dest / MANIFEST_NAME), manifest)
    except OSError as exc:
        raise _safe_error("备份清单写入失败") from exc
    return manifest


def _load_manifest(backup_dir: Path) -> dict[str, Any]:
    assert_plain_path(backup_dir, label="备份目录")
    if not backup_dir.is_dir():
        raise _safe_error("备份目录无效")
    manifest_path = backup_dir / MANIFEST_NAME
    assert_plain_path(manifest_path, label="备份清单")
    if not manifest_path.is_file():
        raise _safe_error("缺少备份清单")
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeError) as exc:
        raise _safe_error("备份清单损坏") from exc
    if not isinstance(manifest, dict):
        raise _safe_error("备份清单无效")
    if manifest.get("format") != BACKUP_FORMAT:
        raise _safe_error("备份格式不兼容")
    try:
        version = int(manifest.get("version"))
    except (TypeError, ValueError) as exc:
        raise _safe_error("备份版本不兼容") from exc
    if version != BACKUP_VERSION:
        raise _safe_error("备份版本不兼容")
    if manifest.get("includes_secrets"):
        raise _safe_error("拒绝恢复含密钥的备份")
    files = manifest.get("files")
    if not isinstance(files, list) or not files:
        raise _safe_error("备份清单缺少文件")
    for item in files:
        if not isinstance(item, dict):
            raise _safe_error("备份清单文件项无效")
        name = str(item.get("name") or "")
        if not name or Path(name).name != name or name in {MANIFEST_NAME, UNDO_NAME, "previous-settings.json"}:
            raise _safe_error("备份文件名非法")
        payload = backup_dir / name
        assert_plain_path(payload, label="备份文件")
        if not payload.is_file():
            raise _safe_error("备份文件缺失")
        expected = str(item.get("sha256") or "")
        try:
            actual = _sha256_file(payload)
        except OSError as exc:
            raise _safe_error("备份完整性校验失败") from exc
        if not expected or actual != expected:
            raise _safe_error("备份完整性校验失败")
    return manifest


def _read_payload(backup_dir: Path, name: str) -> dict[str, Any]:
    path = backup_dir / name
    assert_plain_path(path, label="备份文件")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeError) as exc:
        raise _safe_error("备份内容损坏") from exc
    if not isinstance(data, dict):
        raise _safe_error("备份内容不是对象")
    return data


def _validated_incoming(raw_incoming: dict[str, Any]) -> dict[str, Any]:
    leaked = [key for key in BLOCKED_PAYLOAD_KEYS if key in raw_incoming]
    if leaked:
        raise _safe_error("备份含有禁止恢复的敏感或越权字段")
    unknown = [key for key in raw_incoming if key not in RESTORE_KEYS]
    if unknown:
        raise _safe_error("备份含有未允许的设置字段")
    incoming: dict[str, Any] = {}
    for key, value in raw_incoming.items():
        cleaned = validate_restore_value(key, value)
        if cleaned is None:
            raise _safe_error("备份字段类型或取值无效")
        incoming[key] = cleaned
    return incoming


def _canonical(path: Path) -> str:
    return os.path.normcase(os.path.abspath(str(path)))


def _same_path(left: Path, right: Path) -> bool:
    if _canonical(left) == _canonical(right):
        return True
    try:
        return left.exists() and right.exists() and os.path.samefile(left, right)
    except OSError:
        return False


def _is_within(child: Path, parent: Path) -> bool:
    child_key = _canonical(child)
    parent_key = _canonical(parent)
    if child_key == parent_key:
        return True
    prefix = parent_key.rstrip("\\/") + os.sep
    return child_key.startswith(prefix)


def _require_store(store: SettingsStore) -> tuple[SettingsStore, Path]:
    if not isinstance(store, SettingsStore):
        raise _safe_error("恢复必须使用 SettingsStore")
    path = Path(store.path)
    assert_plain_path(path, label="设置文件")
    return store, path


def _read_locked_settings(store: SettingsStore) -> dict[str, Any]:
    try:
        return store.read_existing()
    except SettingsMissingError as exc:
        raise _safe_error("目标设置文件缺失，已拒绝恢复") from exc
    except SettingsCorruptError as exc:
        raise _safe_error("目标设置文件损坏，已拒绝覆盖") from exc
    except SettingsWriteError as exc:
        raise _safe_error("无法锁定设置文件") from exc


def preview_restore(backup_dir: str, store: SettingsStore) -> dict[str, Any]:
    """预览将写入的可恢复字段。不改备份包，也不改目标设置。"""
    folder = Path(backup_dir)
    manifest = _load_manifest(folder)
    incoming = _validated_incoming(_read_payload(folder, SETTINGS_PAYLOAD))
    store, _path = _require_store(store)
    current = _read_locked_settings(store)
    current_safe = extract_safe_settings(current)
    changes = []
    for key, value in incoming.items():
        if current_safe.get(key) != value:
            changes.append({"field": key, "from": current_safe.get(key), "to": value})
    preserved = [key for key in PROTECTED_KEYS if key in current]
    task_index = None
    if any(item.get("name") == TASK_INDEX_PAYLOAD for item in manifest.get("files", [])):
        task_index = _read_payload(folder, TASK_INDEX_PAYLOAD)
    return {
        "ok": True,
        "version": manifest["version"],
        "changes": changes,
        "preserved_keys": preserved,
        "task_index_restorable": False,
        "task_index_items": len((task_index or {}).get("items") or []),
        "incoming": incoming,
    }


def _undo_paths(undo_dir: str, backup_dir: str, settings_path: Path) -> Path:
    undo_root = Path(undo_dir)
    backup_root = Path(backup_dir)
    assert_plain_path(undo_root, label="撤销目录")
    assert_plain_path(backup_root, label="备份目录")
    if _is_within(undo_root, backup_root):
        raise _safe_error("撤销信息不能写入备份包")
    undo_file = undo_root / UNDO_NAME
    if _same_path(undo_file, settings_path):
        raise _safe_error("撤销路径与设置文件冲突")
    if _same_path(undo_root, settings_path):
        raise _safe_error("撤销路径与设置文件冲突")
    try:
        undo_root.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise _safe_error("无法创建撤销目录") from exc
    assert_plain_path(undo_root, label="撤销目录")
    assert_plain_path(undo_file, label="撤销文件")
    if _is_within(undo_file, backup_root) or _same_path(undo_file, settings_path):
        raise _safe_error("撤销路径冲突")
    return undo_file


def _build_undo(disk: dict[str, Any], incoming: dict[str, Any]) -> dict[str, Any]:
    fields: dict[str, Any] = {}
    for key in incoming:
        if key in disk:
            previous = validate_restore_value(key, disk[key])
            fields[key] = {
                "existed": True,
                "restorable": previous is not None,
                "value": previous if previous is not None else None,
            }
        else:
            fields[key] = {"existed": False, "restorable": True}
    return {
        "format": UNDO_FORMAT,
        "version": UNDO_VERSION,
        "fields": fields,
        "applied": copy.deepcopy(incoming),
    }


def _validated_undo(payload: dict[str, Any]) -> dict[str, Any]:
    extra = [key for key in payload if key not in UNDO_TOP_KEYS]
    if extra:
        raise _safe_error("撤销信息含有未允许的字段")
    if payload.get("format") != UNDO_FORMAT:
        raise _safe_error("撤销信息无效")
    try:
        version = int(payload.get("version"))
    except (TypeError, ValueError) as exc:
        raise _safe_error("撤销信息版本不兼容") from exc
    if version != UNDO_VERSION:
        raise _safe_error("撤销信息版本不兼容")
    applied_raw = payload.get("applied")
    fields = payload.get("fields")
    if not isinstance(applied_raw, dict) or not isinstance(fields, dict):
        raise _safe_error("撤销信息无效")
    applied = _validated_incoming(applied_raw)
    if set(fields) != set(applied):
        raise _safe_error("撤销字段与恢复值不一致")
    cleaned_fields: dict[str, Any] = {}
    for key, meta in fields.items():
        if not isinstance(meta, dict):
            raise _safe_error("撤销字段无效")
        extra_meta = [name for name in meta if name not in UNDO_FIELD_KEYS]
        if extra_meta:
            raise _safe_error("撤销字段含有未允许的项")
        existed = meta.get("existed")
        restorable = meta.get("restorable")
        if type(existed) is not bool or type(restorable) is not bool:
            raise _safe_error("撤销字段无效")
        item = {"existed": existed, "restorable": restorable}
        if existed:
            if "value" not in meta:
                raise _safe_error("撤销字段缺少恢复前值")
            if restorable:
                previous = validate_restore_value(key, meta.get("value"))
                if previous is None:
                    raise _safe_error("撤销恢复前值无效")
                item["value"] = previous
            elif meta.get("value") is not None:
                raise _safe_error("撤销恢复前值无效")
            else:
                item["value"] = None
        elif "value" in meta:
            raise _safe_error("撤销字段无效")
        cleaned_fields[key] = item
    cleaned = {
        "format": UNDO_FORMAT,
        "version": UNDO_VERSION,
        "fields": cleaned_fields,
        "applied": applied,
    }
    dumped = json.dumps(cleaned, ensure_ascii=False)
    for secret_marker in ("v1_api_key", "password", "proxy_url", "admin_auth"):
        if secret_marker in dumped:
            raise _safe_error("撤销信息含有禁止落盘的字段")
    return cleaned


def _exclusive_undo_tmp(undo_dir: Path, settings_path: Path) -> Path:
    try:
        fd, tmp_name = tempfile.mkstemp(prefix=UNDO_TMP_PREFIX, suffix=UNDO_TMP_SUFFIX, dir=str(undo_dir))
    except OSError as exc:
        raise _safe_error("无法创建撤销临时文件") from exc
    os.close(fd)
    tmp_path = Path(tmp_name)
    if _same_path(tmp_path, settings_path) or _is_reparse(tmp_path):
        _delete_quietly(tmp_path, forbidden=settings_path)
        raise _safe_error("撤销路径与设置文件冲突")
    return tmp_path


def _write_undo(path: Path, payload: dict[str, Any]) -> None:
    cleaned = _validated_undo(payload)
    try:
        atomic_write_json(str(path), cleaned)
    except OSError as exc:
        raise _safe_error("撤销信息写入失败") from exc


def _publish_undo(tmp_path: Path, undo_path: Path) -> None:
    try:
        os.replace(tmp_path, undo_path)
    except OSError as exc:
        raise _safe_error("撤销信息发布失败") from exc


def _delete_quietly(path: Path, *, forbidden: Path | None = None) -> None:
    if forbidden is not None and _same_path(path, forbidden):
        return
    try:
        if path.is_file() and not _is_reparse(path):
            path.unlink()
    except OSError:
        pass


def _disk_matches_applied(disk: dict[str, Any], key: str, expected: Any) -> bool:
    if key not in disk:
        return False
    return validate_restore_value(key, disk[key]) == expected


def restore_safe_settings(
    backup_dir: str,
    store: SettingsStore,
    *,
    undo_dir: str,
    before_write: Any = None,
) -> dict[str, Any]:
    """恢复可校验字段。备份包只读；撤销信息写到包外；走 SettingsStore 锁。"""
    folder = Path(backup_dir)
    manifest = _load_manifest(folder)
    incoming = _validated_incoming(_read_payload(folder, SETTINGS_PAYLOAD))
    store, settings_path = _require_store(store)
    undo_file = _undo_paths(undo_dir, backup_dir, settings_path)
    undo_root = Path(undo_dir)

    def _work(txn: Any) -> dict[str, Any]:
        locked_manifest = _load_manifest(folder)
        locked_incoming = _validated_incoming(_read_payload(folder, SETTINGS_PAYLOAD))
        if locked_incoming != incoming or locked_manifest.get("files") != manifest.get("files"):
            raise _safe_error("备份包已变化，请重新预览")
        if callable(before_write):
            before_write(copy.deepcopy(txn.disk), copy.deepcopy(locked_incoming))
        previous_disk = copy.deepcopy(txn.disk)
        tmp_path = _exclusive_undo_tmp(undo_root, settings_path)
        try:
            built = _validated_undo(_build_undo(previous_disk, incoming))
            _write_undo(tmp_path, built)
            new_disk = copy.deepcopy(previous_disk)
            for key, value in incoming.items():
                new_disk[key] = copy.deepcopy(value)
            for key in PROTECTED_KEYS:
                if key in previous_disk:
                    new_disk[key] = copy.deepcopy(previous_disk[key])
                else:
                    new_disk.pop(key, None)
            txn.write_raw(new_disk)
            try:
                _publish_undo(tmp_path, undo_file)
            except SafeBackupError:
                try:
                    txn.compensate_original()
                except (SettingsError, OSError) as exc:
                    try:
                        txn.refresh_from_disk()
                    except (SettingsError, OSError):
                        pass
                    raise _safe_error("撤销信息发布失败，且设置未能撤回") from exc
                raise _safe_error("撤销信息发布失败，已撤回本次恢复")
            snapshot = store.snapshot()
            current_safe = extract_safe_settings(merge_settings(store.defaults, txn.disk))
            changes = [
                {"field": key, "from": extract_safe_settings(previous_disk).get(key), "to": value}
                for key, value in incoming.items()
                if extract_safe_settings(previous_disk).get(key) != value
            ]
            return {
                "ok": True,
                "undo_path": str(undo_file),
                "preserved_keys": [key for key in PROTECTED_KEYS if key in previous_disk],
                "changed": [item["field"] for item in changes],
                "task_index_restored": False,
                "task_index_items": (
                    len((_read_payload(folder, TASK_INDEX_PAYLOAD).get("items") or []))
                    if any(item.get("name") == TASK_INDEX_PAYLOAD for item in manifest.get("files", []))
                    else 0
                ),
                "snapshot_matches_disk": extract_safe_settings(snapshot) == current_safe,
                "settings_name": settings_path.name,
            }
        finally:
            _delete_quietly(tmp_path, forbidden=settings_path)

    try:
        return store.transact_existing(_work)
    except SafeBackupError:
        raise
    except (SettingsMissingError, SettingsCorruptError) as exc:
        raise _safe_error("目标设置文件缺失或损坏，已拒绝覆盖") from exc
    except (SettingsWriteError, SettingsError, OSError) as exc:
        raise _safe_error("设置恢复写入失败") from exc


def _load_undo(undo_dir: str) -> tuple[Path, dict[str, Any]]:
    undo_file = Path(undo_dir) / UNDO_NAME
    assert_plain_path(Path(undo_dir), label="撤销目录")
    assert_plain_path(undo_file, label="撤销文件")
    if not undo_file.is_file():
        raise _safe_error("缺少撤销信息")
    try:
        payload = json.loads(undo_file.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeError) as exc:
        raise _safe_error("撤销信息损坏") from exc
    if not isinstance(payload, dict):
        raise _safe_error("撤销信息无效")
    return undo_file, _validated_undo(payload)


def _undo_digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _consume_undo_record(undo_file: Path, expected_digest: str, settings_path: Path) -> None:
    """只清除本次已应用的撤销记录，保留并发生成的新记录。"""
    assert_plain_path(undo_file, label="撤销文件")
    if _same_path(undo_file, settings_path):
        raise _safe_error("撤销路径与设置文件冲突")
    if not undo_file.is_file():
        return
    try:
        current = _undo_digest(undo_file)
    except OSError as exc:
        raise _safe_error("撤销记录未能结束") from exc
    if current != expected_digest:
        return
    try:
        undo_file.unlink()
    except OSError as exc:
        raise _safe_error("撤销记录未能结束") from exc


def rollback_safe_settings(undo_dir: str, store: SettingsStore) -> dict[str, Any]:
    """按撤销信息还原可恢复字段。后续已改动的字段保持现状。成功后结束本次撤销。"""
    store, settings_path = _require_store(store)
    undo_file = Path(undo_dir) / UNDO_NAME
    if _same_path(undo_file, settings_path):
        raise _safe_error("撤销路径与设置文件冲突")

    def _work(txn: Any) -> dict[str, Any]:
        loaded_file, payload = _load_undo(undo_dir)
        try:
            digest = _undo_digest(loaded_file)
        except OSError as exc:
            raise _safe_error("撤销信息损坏") from exc
        fields = payload["fields"]
        applied = payload["applied"]
        skipped: list[str] = []
        restored: list[str] = []
        out = copy.deepcopy(txn.disk)
        for key, meta in fields.items():
            expected = applied.get(key)
            if not _disk_matches_applied(txn.disk, key, expected):
                skipped.append(key)
                continue
            if not meta.get("restorable", True):
                skipped.append(key)
                continue
            if meta.get("existed"):
                previous = validate_restore_value(key, meta.get("value"))
                if previous is None:
                    skipped.append(key)
                    continue
                out[key] = copy.deepcopy(previous)
            else:
                out.pop(key, None)
            restored.append(key)
        for key in PROTECTED_KEYS:
            if key in txn.disk:
                out[key] = copy.deepcopy(txn.disk[key])
        txn.write_raw(out)
        _consume_undo_record(loaded_file, digest, settings_path)
        return {
            "ok": True,
            "restored": restored,
            "skipped": skipped,
            "undo_path": str(loaded_file),
        }

    try:
        return store.transact_existing(_work)
    except SafeBackupError:
        raise
    except (SettingsMissingError, SettingsCorruptError) as exc:
        raise _safe_error("目标设置文件缺失或损坏，已拒绝覆盖") from exc
    except (SettingsWriteError, SettingsError, OSError) as exc:
        raise _safe_error("设置撤销写入失败") from exc
