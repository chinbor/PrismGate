# -*- coding: utf-8 -*-
"""
2Api 网关与服务管家 (GatewayManager)
专注管理本地 7 个 2API 网关服务：
- AIStudio2API (:2048)
- Gemini2API (:8007)
- FlowMusic2API (:8008)
- Flow2API (:8009)
- Vids2API (:8687)
- Muse2API (:18610)
- Grok2API (:8010)
"""
from __future__ import annotations

import base64
import ctypes
import glob
import json
import os
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from core.config import APP_DIR
from core.grok_admin_http import GrokAdminSessions
from core.muse_accounts import MuseAccounts, MuseKeepaliveTracker
from core.muse_admin_http import MuseAdminSessions
from core import layout

if __name__ == "__main__":
    layout.prepare(APP_DIR)

from core import account_probe, account_sync, admin_auth, admin_http_security, analytics, api_keys, asset_store, colab_client, colab_studio, colab_voice_clone, config as gm_config, desktop_shell, diagnostics, health_check_runner, log_manager, model_catalog, model_health, model_tester, openapi, preflight, settings_backup, v1_gateway, v1_http_security
from core.config import BUNDLE_DIR, gateway_path, load_services
from core.plugin_registry import Registry
from core.manager_exit import ManagerExitController
from core.service_lifecycle import (
    SHUTDOWN_EXIT,
    SHUTDOWN_HIDE,
    SOURCE_LAUNCH,
    SOURCE_WATCHDOG,
    ServiceLifecycle,
    managed_ids_from_catalog,
    process_belongs_to_install,
)
from core.settings_store import (
    USER_STOPPED_KEY,
    SettingsCorruptError,
    SettingsStore,
    SettingsWriteError,
    manager_settings_defaults,
    merge_settings,
)

MANAGER_DIR = APP_DIR
PLUGIN_REGISTRY = Registry(os.path.join(MANAGER_DIR, "data", "plugins"))
WORKSPACE_DIR = MANAGER_DIR
UI_DIR = os.path.join(BUNDLE_DIR, "ui") if os.path.isdir(os.path.join(BUNDLE_DIR, "ui")) else os.path.join(MANAGER_DIR, "ui")
LOGO_ICO_PATH = os.path.join(BUNDLE_DIR, "assets", "logo.ico")
LOGO_PNG_PATH = os.path.join(BUNDLE_DIR, "assets", "logo.png")
STARTUP_DIR = os.path.join(
    os.environ.get("APPDATA", ""),
    r"Microsoft\Windows\Start Menu\Programs\Startup",
)
POWERSHELL_EXE = os.path.join(
    os.environ.get("SystemRoot", r"C:\Windows"),
    r"System32\WindowsPowerShell\v1.0\powershell.exe",
)
PROXY_URL = os.environ.get("GM_PROXY_URL", "http://127.0.0.1:7897").strip()
APP_TITLE = "PrismGate · 棱镜网关"
SERVER_PORT = 18999
MANAGER_SHORTCUT_NAME = "GatewayManager.lnk"

SERVICES: list[dict[str, Any]] = load_services()
_SWEEP_RUNNER = health_check_runner.HealthSweepRunner(interval_sec=6.0)

_STATE_LOCK = threading.Lock()
_STATE_SEQ = 1
_RUNTIME_CACHE: dict[str, dict[str, Any]] = {}
_ACCOUNT_CACHE: dict[str, dict[str, Any]] = {}
_PENDING_ACTION: dict[str, str] = {}

_USER_STOPPED: set[str] = set()
_DOWN_TICKS: dict[str, int] = {}
_WATCHDOG_RESTARTS: dict[str, int] = {}
_LAST_WATCHDOG_EVENT: str = ""
_LAST_ALERT_STATE: dict[str, str] = {}
_TOTAL_LOG_MB: float = 0.0
_MODEL_SUMMARY_CACHE: dict[str, Any] = {"total": 0, "by_category": {}, "updated_at": 0.0}

SETTINGS_PATH = layout.location(MANAGER_DIR, "settings.json")
_SETTINGS: dict[str, Any] = {
    "watchdog_enabled": True,
    "notify_enabled": True,
    "log_max_mb": 20.0,
    # 阈值预警与定时检查配置
    "low_credit_warn": 200,
    "cookie_expire_warn_days": 7,
    "colab_idle_stop_minutes": 30,
    "proxy_url": PROXY_URL,
    # 聚合网关（/v1）鉴权：require_v1_auth 为 False 时保持旧行为（不校验）
    "require_v1_auth": True,
    "v1_api_key": "",
    # 聚合网关（/v1 与受保护媒体读取）明确来源 CORS 白名单（默认空，拒绝所有跨域）
    "v1_cors_allowed_origins": [],
    # 对外返回受保护媒体绝对地址时的可信基址（留空时仅使用本机监听回环地址，绝不信任任意 Host）
    "v1_public_base_url": "",
    # 异步任务并发上限（运行时可通过面板修改）
    "v1_max_concurrent": 4,
    # 网关后台统一凭据与免登录设置
    "admin_auth": {
        "username": "admin",
        "password": "",
        "local_no_auth": True,
        "auto_login_enabled": True,
    },
    USER_STOPPED_KEY: [],
}

_SETTINGS_STORE = SettingsStore(SETTINGS_PATH, manager_settings_defaults(PROXY_URL))
_LIFECYCLE: ServiceLifecycle | None = None

def _get_v1_cors_allowed_origins() -> tuple[str, ...]:
    return v1_http_security.get_allowed_origins(_SETTINGS)


def _get_trusted_public_base_url(port: int = SERVER_PORT) -> str:
    return v1_http_security.resolve_public_base_url(_SETTINGS, default_port=port)


def _resolve_assets_dir(db_path: str) -> str:
    db_dir = os.path.dirname(os.path.abspath(db_path))
    return os.path.join(db_dir, "..", "assets") if os.path.basename(db_dir) == "databases" else os.path.join(db_dir, "assets")


class DesktopAssetBridge:
    """仅供 pywebview 桌面窗口进程内调用的受信任资产预览与受控保存桥。

    安全边界：
    - 仅通过 pywebview js_api 注入桌面原生窗口，不通过任何 HTTP 端点或 Cookie 暴露；
    - 绝不接触、返回或记录 v1 主 API Key；
    - 保存走原生文件保存对话框并由 Python 受控落盘，无需开启全局 ALLOW_DOWNLOADS。
    """

    MAX_INLINE_PREVIEW_BYTES = 16 * 1024 * 1024

    def __init__(self, db_path_getter, window_getter):
        self._db_path_getter = db_path_getter
        self._window_getter = window_getter

    def _resolve_asset(self, asset_id: str) -> tuple[Path, str] | None:
        aid = str(asset_id or "").strip()
        if not v1_http_security.is_valid_asset_id(aid):
            return None
        db_path = str(self._db_path_getter() or "")
        if not db_path:
            return None
        assets_dir = _resolve_assets_dir(db_path)
        return asset_store.resolve_asset_path(assets_dir, db_path, aid)

    def preview_asset(self, asset_id: str) -> dict[str, Any]:
        resolved = self._resolve_asset(asset_id)
        if resolved is None:
            return {"ok": False, "error": "资产不存在或标识无效"}
        file_path, mime_type = resolved
        try:
            size = file_path.stat().st_size
        except OSError:
            return {"ok": False, "error": "无法读取本地资产文件"}
        if size > self.MAX_INLINE_PREVIEW_BYTES:
            return {
                "ok": False,
                "too_large": True,
                "file_name": file_path.name,
                "mime_type": mime_type,
                "size_bytes": size,
                "error": f"文件较大（{round(size / (1024 * 1024), 1)} MB），不支持页内直接预览，请点击「保存到本地」查看",
            }
        try:
            raw = file_path.read_bytes()
        except OSError:
            return {"ok": False, "error": "读取本地资产文件失败"}
        return {
            "ok": True,
            "id": str(asset_id).strip(),
            "file_name": file_path.name,
            "mime_type": mime_type,
            "size_bytes": len(raw),
            "base64": base64.b64encode(raw).decode("ascii"),
        }

    def save_asset(self, asset_id: str) -> dict[str, Any]:
        resolved = self._resolve_asset(asset_id)
        if resolved is None:
            return {"ok": False, "error": "资产不存在或标识无效"}
        file_path, mime_type = resolved
        win = self._window_getter()
        if win is None or not hasattr(win, "create_file_dialog"):
            return {"ok": False, "error": "桌面保存对话框当前不可用"}
        dialog_type: Any = None
        try:
            import webview as _webview

            dialog_type = getattr(getattr(_webview, "FileDialog", None), "SAVE", None)
            if dialog_type is None:
                dialog_type = getattr(_webview, "SAVE_DIALOG", None)
        except Exception:
            dialog_type = None
        if dialog_type is None:
            dialog_type = 30
        try:
            selected = win.create_file_dialog(dialog_type, save_filename=file_path.name)
        except Exception:
            return {"ok": False, "error": "打开保存对话框失败"}
        if isinstance(selected, (list, tuple)):
            target_str = str(selected[0]).strip() if selected else ""
        else:
            target_str = str(selected or "").strip()
        if not target_str:
            return {"ok": False, "cancelled": True, "message": "已取消保存"}
        dest = Path(target_str)
        if dest.is_dir():
            return {"ok": False, "error": "保存目标不能是目录"}
        try:
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(file_path, dest)
            size = dest.stat().st_size
        except OSError:
            return {"ok": False, "error": "写入保存文件失败，请检查目标目录权限"}
        return {
            "ok": True,
            "file_name": dest.name,
            "mime_type": mime_type,
            "size_bytes": size,
            "saved_path": str(dest),
        }


_DESKTOP_BRIDGE = DesktopAssetBridge(
    lambda: v1_gateway._TASK_DB_PATH,
    lambda: _WEBVIEW_WINDOW,
)

v1_gateway.set_event_hook(lambda msg: log_manager.append_event(msg, "V1"))
v1_gateway.set_public_base_url_getter(lambda: _get_trusted_public_base_url(SERVER_PORT))

_ADMIN_PROXY = admin_auth.AdminProxyManager(WORKSPACE_DIR, lambda: _SETTINGS)
_MANAGER_EXIT = ManagerExitController()
_MANAGER_EXIT.add_cleanup(_ADMIN_PROXY.stop)


def track_settings_writes(store: SettingsStore) -> None:
    """把设置落盘登记为活跃写入，避免退出把慢写当成 GUI 卡死。"""
    if getattr(store, "_manager_write_tracked", False):
        return
    for name in ("update", "save", "patch", "ensure_secret", "replace_secret", "update_existing", "transact_existing"):
        original = getattr(store, name)

        def _wrapped(*args: Any, _original: Any = original, **kwargs: Any) -> Any:
            if not _MANAGER_EXIT.begin_write():
                raise SettingsWriteError("管家正在退出，拒绝新的设置写入")
            try:
                return _original(*args, **kwargs)
            finally:
                _MANAGER_EXIT.end_write()

        setattr(store, name, _wrapped)
    store._manager_write_tracked = True


track_settings_writes(_SETTINGS_STORE)


def _get_gateway_admin_token(sid: str) -> str:
    return _ADMIN_PROXY._ensure_session(sid).get("token", "")


def _on_after_account_sync() -> None:
    try:
        _refresh_accounts_once()
    except Exception:
        pass


def track_account_sync_writes(manager: account_sync.AccountSyncManager) -> None:
    """把账号档案落盘登记为活跃写入，避免退出截断或与封印检查竞态。"""
    manager.set_persist_guard(_MANAGER_EXIT.begin_write, _MANAGER_EXIT.end_write)


_ACCOUNT_SYNC = account_sync.AccountSyncManager(
    manager_dir=os.path.dirname(layout.location(MANAGER_DIR, "account-profiles.json")),
    workspace_dir=WORKSPACE_DIR,
    default_proxy_url=PROXY_URL,
    admin_token_getter=_get_gateway_admin_token,
    on_after_sync=_on_after_account_sync,
    on_event=lambda msg, lvl="INFO": log_manager.append_event(msg, lvl),
    account_cache_getter=lambda: _ACCOUNT_CACHE,
)
track_account_sync_writes(_ACCOUNT_SYNC)

_COLAB_CLIENT = colab_client.ColabClient(
    manager_dir=MANAGER_DIR,
    workspace_dir=WORKSPACE_DIR,
    proxy_url=PROXY_URL,
    emails_getter=lambda: _ACCOUNT_SYNC.list_emails(),
)
colab_voice_clone.set_colab_client(_COLAB_CLIENT)
colab_studio.set_colab_client(_COLAB_CLIENT)

_WEBVIEW_WINDOW: Any = None
_TRAY_ICON: Any = None
_FORCE_EXIT = False


def _sync_settings_memory(data: dict[str, Any] | None) -> None:
    if not isinstance(data, dict):
        return
    _SETTINGS.clear()
    _SETTINGS.update(manager_settings_defaults(PROXY_URL))
    _SETTINGS.update(data)


def _settings_corrupt() -> bool:
    return bool(_SETTINGS_STORE.corrupt)


def _load_settings() -> None:
    """启动加载设置。损坏文件只保留内存默认快照，绝不回写或重置密钥。"""
    loaded = _SETTINGS_STORE.load()
    _sync_settings_memory(loaded)


def _save_settings() -> bool:
    """整表落盘走原子读改写；损坏文件拒绝覆盖。"""
    if _settings_corrupt():
        return False
    try:
        saved = _SETTINGS_STORE.update(lambda current: merge_settings(current, dict(_SETTINGS)))
    except (SettingsCorruptError, SettingsWriteError):
        return False
    _sync_settings_memory(saved)
    return True


def _patch_settings(updates: dict[str, Any], *, allow_secret_reset: bool = False) -> bool:
    if _settings_corrupt():
        return False
    try:
        saved = _SETTINGS_STORE.patch(updates, allow_secret_reset=allow_secret_reset)
    except (SettingsCorruptError, SettingsWriteError):
        return False
    _sync_settings_memory(saved)
    return True


def _lifecycle() -> ServiceLifecycle:
    global _LIFECYCLE
    if _LIFECYCLE is None:
        _LIFECYCLE = ServiceLifecycle(
            _SETTINGS_STORE,
            managed_ids_from_catalog(SERVICES),
            process_inspector=_inspect_managed_process,
        )
        _LIFECYCLE.load_intent()
        _sync_user_stopped_memory()
    return _LIFECYCLE


def _sync_user_stopped_memory() -> None:
    stopped = set(_lifecycle().user_stopped_ids()) if _LIFECYCLE is not None else set()
    _USER_STOPPED.clear()
    _USER_STOPPED.update(stopped)


def _pid_command_line(pid: Any) -> str:
    try:
        pid_i = int(pid)
    except (TypeError, ValueError):
        return ""
    if pid_i <= 0:
        return ""
    try:
        out = subprocess.check_output(
            [
                POWERSHELL_EXE,
                "-NoProfile",
                "-Command",
                f"(Get-CimInstance Win32_Process -Filter \"ProcessId={pid_i}\").CommandLine",
            ],
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="ignore",
            timeout=3,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        return str(out or "").strip()
    except Exception:
        return ""


def _inspect_managed_process(service_id: str, runtime: dict[str, Any] | Any) -> bool:
    info = dict(runtime or {})
    if not info.get("running"):
        return True
    if "managed" in info:
        return bool(info.get("managed"))
    cmdline = str(info.get("cmdline") or "").strip() or _pid_command_line(info.get("pid"))
    svc = next((item for item in SERVICES if item.get("id") == service_id), None)
    if not svc or not cmdline:
        return False
    return process_belongs_to_install(cmdline, str(svc.get("folder") or ""), WORKSPACE_DIR)


def _account_heal_email_list(account_state: dict[str, Any] | None) -> list[str]:
    """自动续期优先 heal_emails；仅缺字段时回退 bad_emails；空名单不全量。"""
    acc = account_state if isinstance(account_state, dict) else {}
    if "heal_emails" in acc:
        raw = acc.get("heal_emails")
    elif "bad_emails" in acc:
        raw = acc.get("bad_emails")
    else:
        return []
    if not isinstance(raw, (list, tuple, set)):
        return []
    return [str(item).strip() for item in raw if str(item).strip()]


def _apply_proxy_url(new_proxy: str) -> None:
    """同步更新内存与各子模块的本地代理地址（留空表示直连）。"""
    global PROXY_URL
    cleaned = str(new_proxy or "").strip()
    PROXY_URL = cleaned
    gm_config.PROXY_URL = cleaned
    _SETTINGS["proxy_url"] = cleaned
    _ACCOUNT_SYNC.default_proxy_url = cleaned
    _COLAB_CLIENT.proxy_url = cleaned


_load_settings()
_apply_proxy_url(str(_SETTINGS.get("proxy_url") if "proxy_url" in _SETTINGS else PROXY_URL))
_lifecycle()


def _ensure_v1_api_key() -> str:
    """保证聚合网关有一个 API Key；首次启动自动生成。损坏配置拒绝生成。"""
    if _settings_corrupt():
        return ""
    key = str(_SETTINGS.get("v1_api_key") or "").strip()
    if key:
        return key
    try:
        key = _SETTINGS_STORE.ensure_secret("v1_api_key", lambda: "gm_" + secrets.token_hex(24))
    except (SettingsCorruptError, SettingsWriteError):
        return ""
    _sync_settings_memory(_SETTINGS_STORE.snapshot())
    return key


def _regenerate_v1_api_key() -> str:
    if _settings_corrupt():
        return str(_SETTINGS.get("v1_api_key") or "")
    key = "gm_" + secrets.token_hex(24)
    try:
        key = _SETTINGS_STORE.replace_secret("v1_api_key", key)
    except (SettingsCorruptError, SettingsWriteError):
        return str(_SETTINGS.get("v1_api_key") or "")
    _sync_settings_memory(_SETTINGS_STORE.snapshot())
    return key


def _v1_auth_required() -> bool:
    """鉴权失败安全关闭：配置损坏或显式开启鉴权时必须校验，不再因空密钥放行。"""
    if _settings_corrupt():
        return True
    return bool(_SETTINGS.get("require_v1_auth", True))


def _v1_gateway_info() -> dict[str, Any]:
    """面板展示用：聚合网关地址、密钥、端点与模型统计。"""
    key = _ensure_v1_api_key()
    base = _get_trusted_public_base_url(SERVER_PORT)
    try:
        all_models = v1_gateway.aggregate_models(SERVICES, _get_service_api_key).get("data") or []
        models = [m for m in all_models if not m.get("is_alias")]
    except Exception:
        models = []
    by_cat: dict[str, int] = {}
    by_gateway: dict[str, int] = {}
    for m in models:
        cat = str(m.get("category") or "unknown")
        by_cat[cat] = by_cat.get(cat, 0) + 1
        gw = str(m.get("gateway") or "unknown")
        by_gateway[gw] = by_gateway.get(gw, 0) + 1
    return {
        "base_url": base,
        "openai_base_url": f"{base}/v1",
        "api_key": key,
        "auth_required": _v1_auth_required(),
        "cors_allowed_origins": list(_get_v1_cors_allowed_origins()),
        "max_concurrent": v1_gateway.max_concurrent_tasks(),
        "model_total": len(models),
        "models_by_category": by_cat,
        "models_by_gateway": by_gateway,
        "endpoints": [
            {"method": "GET", "path": "/v1/models", "desc": "聚合模型列表（OpenAI 格式）"},
            {"method": "POST", "path": "/v1/chat/completions", "desc": "文本对话，支持 stream"},
            {"method": "POST", "path": "/v1/images/generations", "desc": "同步生图（OpenAI images 格式）"},
            {"method": "POST", "path": "/v1/images/tasks", "desc": "异步生图，返回任务 id"},
            {"method": "GET", "path": "/v1/images/tasks/{id}", "desc": "轮询生图任务"},
            {"method": "POST", "path": "/v1/videos", "desc": "异步生视频，返回任务 id"},
            {"method": "GET", "path": "/v1/videos/{id}", "desc": "轮询视频任务"},
            {"method": "POST", "path": "/v1/audio/tasks", "desc": "异步音频/音乐任务（Lyria 等）"},
            {"method": "GET", "path": "/v1/audio/tasks/{id}", "desc": "轮询音频任务"},
            {"method": "POST", "path": "/v1/audio/speech", "desc": "OpenAI 标准语音合成（TTS，返回音频流）"},
            {"method": "POST", "path": "/v1/audio/transcriptions", "desc": "OpenAI 标准语音转写（ASR，返回文本）"},
            {"method": "GET", "path": "/v1/assets/{id}", "desc": "受保护媒体资产读取（Bearer 鉴权）"},
        ],
    }


def _notify_tray(title: str, message: str) -> None:
    log_manager.append_event(f"{title}：{message}", "WARN" if "⚠" in title else "INFO")
    desktop_shell.send_tray_notification(
        _TRAY_ICON,
        title,
        message,
        enabled=bool(_SETTINGS.get("notify_enabled", True)),
    )


def _refresh_model_summary_once(force: bool = False) -> dict[str, Any]:
    now = time.time()
    if not force and _MODEL_SUMMARY_CACHE.get("total", 0) > 0 and (now - float(_MODEL_SUMMARY_CACHE.get("updated_at") or 0.0)) < 30.0:
        return _MODEL_SUMMARY_CACHE
    try:
        all_models = v1_gateway.aggregate_models(SERVICES, _get_service_api_key).get("data") or []
        models = [m for m in all_models if not m.get("is_alias")]
        by_cat: dict[str, int] = {}
        for m in models:
            cat = str(m.get("category") or "text")
            by_cat[cat] = by_cat.get(cat, 0) + 1
        _MODEL_SUMMARY_CACHE["total"] = len(models)
        _MODEL_SUMMARY_CACHE["alias_count"] = len(all_models) - len(models)
        _MODEL_SUMMARY_CACHE["by_category"] = by_cat
        _MODEL_SUMMARY_CACHE["updated_at"] = now
    except Exception:
        pass
    return _MODEL_SUMMARY_CACHE


def _bump_seq() -> int:
    global _STATE_SEQ
    with _STATE_LOCK:
        _STATE_SEQ += 1
        return _STATE_SEQ


# ======================== 配置读取 ========================

def _read_kv_env(folder_rel: str) -> dict[str, str]:
    env_map: dict[str, str] = {}
    env_path = os.path.join(WORKSPACE_DIR, folder_rel, ".env")
    if os.path.isfile(env_path):
        try:
            with open(env_path, "r", encoding="utf-8", errors="ignore") as f:
                for line in f:
                    s = line.strip()
                    if not s or s.startswith("#") or "=" not in s:
                        continue
                    k, v = s.split("=", 1)
                    env_map[k.strip()] = v.strip().strip("'\"")
        except Exception:
            pass
    return env_map


def _read_toml_simple(path: str) -> dict[str, str]:
    res: dict[str, str] = {}
    if not os.path.isfile(path):
        return res
    section = ""
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                s = line.strip()
                if not s or s.startswith("#"):
                    continue
                if s.startswith("[") and s.endswith("]"):
                    section = s[1:-1].strip()
                    continue
                if "=" in s:
                    k, v = s.split("=", 1)
                    k = k.strip()
                    v = v.split("#", 1)[0].strip().strip("'\"")
                    res[k] = v
                    if section:
                        res[f"{section}.{k}"] = v
    except Exception:
        pass
    return res


def _get_service_api_key(svc_id: str) -> str:
    if svc_id == "flow2api":
        t = _read_toml_simple(gateway_path(WORKSPACE_DIR, "Flow2API", "config", "setting.toml"))
        return t.get("global.api_key") or t.get("api_key", "")
    if svc_id == "vids2api":
        db_p = gateway_path(WORKSPACE_DIR, "Vids2API", "data", "vids2api.db")
        if os.path.exists(db_p):
            try:
                conn = sqlite3.connect(db_p)
                try:
                    row = conn.execute("SELECT api_key FROM admin_config LIMIT 1").fetchone()
                finally:
                    conn.close()
                if row and row[0]:
                    return str(row[0]).strip()
            except Exception:
                pass
        t = _read_toml_simple(gateway_path(WORKSPACE_DIR, "Vids2API", "config", "setting.toml"))
        return t.get("global.api_key") or t.get("api_key", "han1234")
    if svc_id == "flowmusic2api":
        db_p = gateway_path(WORKSPACE_DIR, "FlowMusic2API", "data", "flowmusic2api.db")
        if os.path.exists(db_p):
            try:
                conn = sqlite3.connect(db_p)
                try:
                    row = conn.execute("SELECT api_key FROM admin_config LIMIT 1").fetchone()
                finally:
                    conn.close()
                if row and row[0]:
                    return str(row[0]).strip()
            except Exception:
                pass
        t = _read_toml_simple(gateway_path(WORKSPACE_DIR, "FlowMusic2API", "config.toml"))
        return t.get("auth.api_key") or t.get("api_key", "flowmusic2api")
    if svc_id == "muse2api":
        return _read_kv_env(r"gateways\muse2api").get("MUSE2API_KEY", "")
    if svc_id == "grok2api":
        from core.grok_adapter import api_key as grok_api_key

        return grok_api_key()
    if svc_id in ("aistudio2api", "gemini2api"):
        folder = r"gateways\AIStudio2API" if svc_id == "aistudio2api" else r"gateways\Gemini2API"
        kv = _read_kv_env(folder)
        for k in ("API_KEY", "AISTUDIO_API_KEY", "GEMINI_API_KEY", "AUTH_API_KEY", "KEY"):
            if kv.get(k):
                return kv[k]
        for k, v in kv.items():
            if "KEY" in k.upper() and v:
                return v
    return ""


v1_gateway.set_recovery_context(lambda: SERVICES, _get_service_api_key)


# ======================== 开机自启 ========================

def _is_autostart_enabled(shortcut_name: str) -> bool:
    return os.path.isfile(os.path.join(STARTUP_DIR, shortcut_name))


def _set_autostart_lnk(
    shortcut_name: str,
    target_path: str,
    arguments: str,
    working_dir: str,
    enable: bool,
    icon_location: str = "",
) -> tuple[bool, str]:
    lnk_path = os.path.join(STARTUP_DIR, shortcut_name)
    if not enable:
        try:
            if os.path.isfile(lnk_path):
                os.remove(lnk_path)
            _bump_seq()
            return True, f"已关闭开机自启 ({shortcut_name})"
        except Exception as e:
            return False, f"移除自启失败: {e}"

    os.makedirs(STARTUP_DIR, exist_ok=True)
    icon_line = f"$s.IconLocation = '{icon_location.replace("'", "''")}'" if icon_location else ""
    ps_code = f"""
$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut('{lnk_path.replace("'", "''")}')
$s.TargetPath = '{target_path.replace("'", "''")}'
$s.Arguments = '{arguments.replace("'", "''")}'
$s.WorkingDirectory = '{working_dir.replace("'", "''")}'
$s.WindowStyle = 7
{icon_line}
$s.Save()
"""
    try:
        subprocess.run(
            [POWERSHELL_EXE, "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_code],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        _bump_seq()
        return True, f"已开启开机自启 ({shortcut_name})"
    except Exception as e:
        return False, f"创建自启失败: {e}"


def set_service_autostart(service_id: str, enable: bool) -> tuple[bool, str]:
    if service_id == "gateway_manager":
        if getattr(sys, "frozen", False):
            target, arguments = sys.executable, "--no-window"
        else:
            target = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), r"System32\wscript.exe")
            launcher = os.path.join(MANAGER_DIR, "scripts", "启动管理器.vbs")
            arguments = f'"{launcher}"'
        return _set_autostart_lnk(
            MANAGER_SHORTCUT_NAME,
            target,
            arguments,
            MANAGER_DIR,
            enable,
            icon_location=LOGO_ICO_PATH if os.path.isfile(LOGO_ICO_PATH) else "",
        )

    svc = next((s for s in SERVICES if s["id"] == service_id), None)
    if not svc:
        return False, f"未知服务: {service_id}"

    target_abs = os.path.join(WORKSPACE_DIR, svc["start_target"])
    work_dir = os.path.join(WORKSPACE_DIR, svc["folder"])
    return _set_autostart_lnk(
        svc["shortcut_name"],
        POWERSHELL_EXE,
        f'-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{target_abs}"',
        work_dir,
        enable,
    )


def set_all_autostart(enable: bool) -> tuple[bool, str]:
    os.makedirs(STARTUP_DIR, exist_ok=True)
    if not enable:
        for svc in SERVICES:
            p = os.path.join(STARTUP_DIR, svc["shortcut_name"])
            if os.path.isfile(p):
                try:
                    os.remove(p)
                except Exception:
                    pass
        _bump_seq()
        return True, f"已关闭全部 {len(SERVICES)} 个网关的开机自启"

    lines = ["$ws = New-Object -ComObject WScript.Shell"]
    for svc in SERVICES:
        lnk_path = os.path.join(STARTUP_DIR, svc["shortcut_name"]).replace("'", "''")
        target_abs = os.path.join(WORKSPACE_DIR, svc["start_target"]).replace("'", "''")
        work_dir = os.path.join(WORKSPACE_DIR, svc["folder"]).replace("'", "''")
        pwsh = POWERSHELL_EXE.replace("'", "''")
        args = f'-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{target_abs}"'
        lines.append(
            f"$s = $ws.CreateShortcut('{lnk_path}'); "
            f"$s.TargetPath = '{pwsh}'; "
            f"$s.Arguments = '{args}'; "
            f"$s.WorkingDirectory = '{work_dir}'; "
            f"$s.WindowStyle = 7; $s.Save()"
        )
    try:
        subprocess.run(
            [POWERSHELL_EXE, "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "\n".join(lines)],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        _bump_seq()
        return True, f"已开启全部 {len(SERVICES)} 个网关的开机自启"
    except Exception as e:
        return False, f"批量设置自启失败: {e}"


# ======================== 后台监控线程 ========================

def _refresh_runtime_once() -> None:
    port_map: dict[int, int] = {}
    try:
        out = subprocess.check_output(
            ["netstat", "-ano", "-p", "tcp"],
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="ignore",
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        for line in out.splitlines():
            parts = line.split()
            if len(parts) >= 5 and parts[3].upper() == "LISTENING":
                addr = parts[1]
                if ":" in addr:
                    try:
                        port = int(addr.rsplit(":", 1)[1])
                        pid = int(parts[4])
                        if pid > 0:
                            port_map[port] = pid
                    except ValueError:
                        pass
    except Exception:
        pass

    procs: dict[int, float] = {}
    try:
        out = subprocess.check_output(
            ["tasklist", "/FO", "CSV", "/NH"],
            stderr=subprocess.DEVNULL,
            text=True,
            encoding="utf-8",
            errors="ignore",
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        for line in out.splitlines():
            cols = [c.strip('"') for c in line.strip().split('","')]
            if len(cols) >= 5:
                try:
                    pid = int(cols[1])
                    digits = "".join(ch for ch in cols[4] if ch.isdigit())
                    procs[pid] = round(int(digits) / 1024.0, 1) if digits else 0.0
                except ValueError:
                    pass
    except Exception:
        pass

    changed = False
    for svc in SERVICES:
        sid = svc["id"]
        pid = port_map.get(svc["port"])
        running = bool(pid)
        mem_mb = procs.get(pid, 0.0) if pid else 0.0
        new_item = {"running": running, "pid": pid, "mem_mb": mem_mb}
        if _RUNTIME_CACHE.get(sid) != new_item:
            _RUNTIME_CACHE[sid] = new_item
            changed = True
        pend = _PENDING_ACTION.get(sid)
        if (pend in ("启动中...", "自愈拉起...", "重启中...") and running) or (pend == "停止中..." and not running):
            _PENDING_ACTION.pop(sid, None)
            changed = True

    if changed:
        _bump_seq()


def _refresh_accounts_once() -> None:
    account_probe.refresh_accounts_once(
        SERVICES,
        WORKSPACE_DIR,
        _RUNTIME_CACHE,
        _ACCOUNT_CACHE,
        _LAST_ALERT_STATE,
        _get_service_api_key,
        _notify_tray,
        low_credit_warn=int(_SETTINGS.get("low_credit_warn") or 0),
        cookie_expire_warn_days=float(_SETTINGS.get("cookie_expire_warn_days") or 0),
    )
    idle_min = int(_SETTINGS.get("colab_idle_stop_minutes") or 0)
    if idle_min > 0:
        for em in _COLAB_CLIENT.check_idle_auto_stop(idle_min):
            log_manager.append_event(f"[Colab] {em} 会话空闲超过 {idle_min} 分钟，已自动释放防烧 CU")
            _notify_tray("⚡ Colab 空闲自动释放", f"{em} 已空闲超过 {idle_min} 分钟，已自动停止 GPU 会话。")


def _suppress_wails_tray_icons() -> None:
    """移除 AIStudio2API / Gemini2API (Wails 打包版) 在系统托盘注册的多余图标，仅保留后台服务运行。"""
    try:
        from ctypes import wintypes

        class _NOTIFYICONDATAW(ctypes.Structure):
            _fields_ = [
                ("cbSize", wintypes.DWORD),
                ("hWnd", wintypes.HWND),
                ("uID", wintypes.UINT),
                ("uFlags", wintypes.UINT),
                ("uCallbackMessage", wintypes.UINT),
                ("hIcon", wintypes.HICON),
                ("szTip", wintypes.WCHAR * 128),
            ]

        target_pids = {
            int(_RUNTIME_CACHE.get(sid, {}).get("pid") or 0)
            for sid in ("aistudio2api", "gemini2api")
        } - {0}
        if not target_pids:
            return

        user32 = ctypes.windll.user32
        shell32 = ctypes.windll.shell32
        HWND_MESSAGE = wintypes.HWND(-3)
        NIM_DELETE = 0x00000002
        SW_HIDE = 0

        # 1. 删除 Wails 在 HWND_MESSAGE 下注册的系统托盘图标
        child = 0
        while True:
            child = user32.FindWindowExW(HWND_MESSAGE, child, None, None)
            if not child:
                break
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(child, ctypes.byref(pid))
            if pid.value in target_pids:
                buf_cls = ctypes.create_unicode_buffer(128)
                user32.GetClassNameW(child, buf_cls, 128)
                if buf_cls.value == "WailsWebviewWindow":
                    for uid in (1, 0, 2):
                        nid = _NOTIFYICONDATAW()
                        nid.cbSize = ctypes.sizeof(_NOTIFYICONDATAW)
                        nid.hWnd = child
                        nid.uID = uid
                        shell32.Shell_NotifyIconW(NIM_DELETE, ctypes.byref(nid))

        # 2. 彻底隐藏 Wails 及其 msedgewebview2 子进程创建的桌面透明/最小化占位窗口
        wails_titles = {"Gemini-Web2API", "AIStudio2API", "__wails_hidden_mainthread"}
        WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        def _hide_cb(hwnd: int, _lp: int) -> bool:
            if not user32.IsWindowVisible(hwnd):
                return True
            buf_title = ctypes.create_unicode_buffer(256)
            user32.GetWindowTextW(hwnd, buf_title, 256)
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if buf_title.value in wails_titles or pid.value in target_pids:
                user32.ShowWindow(hwnd, SW_HIDE)
            return True

        user32.EnumWindows(WNDENUMPROC(_hide_cb), 0)
    except Exception:
        pass


def _all_service_log_paths() -> list[str]:
    return log_manager.all_service_log_paths(SERVICES, WORKSPACE_DIR)


def _rotate_logs_if_needed(force_trim: bool = False) -> tuple[int, float]:
    """扫描所有网关日志文件，自动截断超限日志，返回 (裁剪文件数, 释放MB)。"""
    global _TOTAL_LOG_MB
    trimmed_files, saved_mb, new_total_mb = log_manager.rotate_logs(
        SERVICES,
        WORKSPACE_DIR,
        max_mb=float(_SETTINGS.get("log_max_mb") or 20.0),
        force_trim=force_trim,
    )
    if new_total_mb != _TOTAL_LOG_MB:
        _TOTAL_LOG_MB = new_total_mb
        _bump_seq()
    return trimmed_files, saved_mb


def _check_watchdog() -> None:
    """进程守护（Watchdog）：非用户手动停止的网关意外断开连续 2 次（4 秒）时自动拉起。"""
    global _LAST_WATCHDOG_EVENT
    if not _SETTINGS.get("watchdog_enabled", True):
        return
    for svc in SERVICES:
        sid = svc["id"]
        rt = _RUNTIME_CACHE.get(sid) or {}
        if rt.get("running"):
            _DOWN_TICKS[sid] = 0
            continue
        if sid in _USER_STOPPED or _lifecycle().is_user_stopped(sid) or _PENDING_ACTION.get(sid):
            _DOWN_TICKS[sid] = 0
            continue
        decision = _lifecycle().decide_watchdog(
            sid,
            rt,
            watchdog_enabled=bool(_SETTINGS.get("watchdog_enabled", True)),
            pending=_PENDING_ACTION.get(sid),
        )
        if not decision.allow:
            _DOWN_TICKS[sid] = 0
            continue
        ticks = _DOWN_TICKS.get(sid, 0) + 1
        _DOWN_TICKS[sid] = ticks
        if ticks >= 2:
            recheck = _lifecycle().recheck_before_start(
                sid,
                source=SOURCE_WATCHDOG,
                runtime=_RUNTIME_CACHE.get(sid) or {},
            )
            if not recheck.allow:
                _DOWN_TICKS[sid] = 0
                continue
            _DOWN_TICKS[sid] = -4  # 冷却 8 秒等待启动完成
            _WATCHDOG_RESTARTS[sid] = _WATCHDOG_RESTARTS.get(sid, 0) + 1
            _LAST_WATCHDOG_EVENT = f"{time.strftime('%H:%M:%S')} 自动拉起 {svc['name']}"
            control_service(sid, "start", by_watchdog=True)
            _notify_tray("🛡 进程守护自动自愈", f"检测到 {svc['name']} 意外退出，已自动重新拉起。")


def _is_proxy_reachable(proxy_url: str, timeout: float = 0.6) -> bool:
    """开机或代理重启初期检测本地代理端口是否已监听，避免无意义触发续登失败与长冷却。"""
    raw = str(proxy_url or "").strip()
    if not raw:
        return True
    try:
        parsed = urllib.parse.urlparse(raw if "://" in raw else f"http://{raw}")
        host = parsed.hostname
        port = parsed.port
        if not host or not port:
            return True
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except Exception:
        return False


def _sync_started_grok(last_pid):
    pid = (_RUNTIME_CACHE.get("grok2api") or {}).get("pid")
    if not pid or pid == last_pid:
        return pid
    # 启动脚本先使用初始凭据创建 Web 客户端密钥，再同步统一凭据。
    if not os.path.isfile(gateway_path(WORKSPACE_DIR, "Grok2API", "data", "prismgate.key")):
        return None
    try:
        if admin_auth.sync_grok_admin(WORKSPACE_DIR, _SETTINGS.get("admin_auth") or {}):
            _GROK_SESSIONS.invalidate_all()
    except (ValueError, sqlite3.Error, OSError):
        log_manager.append_event("Grok2API 后台凭据未同步，请检查管理后台密码设置", "Grok2API")
    return pid


def _background_monitor_loop() -> None:
    log_manager.append_event("PrismGate 后台监控线程启动")
    _refresh_runtime_once()
    _restore_managed_services_on_launch()
    threading.Thread(
        target=lambda: v1_gateway.reconcile_interrupted_video_receipts(SERVICES, _get_service_api_key),
        daemon=True,
        name="muse-receipt-recovery",
    ).start()
    last_grok_pid = _sync_started_grok(None)
    _suppress_wails_tray_icons()
    last_wails_pids = tuple((_RUNTIME_CACHE.get(sid) or {}).get("pid") for sid in ("aistudio2api", "gemini2api"))
    _refresh_accounts_once()
    threading.Thread(target=lambda: _refresh_model_summary_once(force=True), daemon=True).start()
    threading.Thread(target=lambda: _COLAB_CLIENT.refresh_all_accounts(force=False), daemon=True).start()
    _rotate_logs_if_needed(force_trim=False)
    tick = 0
    proxy_wait_logged = False
    while not _FORCE_EXIT:
        time.sleep(2.0)
        _refresh_runtime_once()
        last_grok_pid = _sync_started_grok(last_grok_pid)
        cur_wails_pids = tuple((_RUNTIME_CACHE.get(sid) or {}).get("pid") for sid in ("aistudio2api", "gemini2api"))
        if cur_wails_pids != last_wails_pids and any(cur_wails_pids):
            _suppress_wails_tray_icons()
        last_wails_pids = cur_wails_pids
        _check_watchdog()
        tick += 1
        if tick % 3 == 0:
            _refresh_accounts_once()
        if tick % 20 == 0:
            threading.Thread(target=_refresh_model_summary_once, daemon=True).start()
        if tick % 1800 == 0:
            v1_gateway.maintain_task_backup()
        if tick % 15 == 0:
            threading.Thread(
                target=lambda: v1_gateway.reconcile_interrupted_video_receipts(SERVICES, _get_service_api_key),
                daemon=True,
                name="muse-receipt-recovery",
            ).start()
        if tick % 30 == 0:
            eff_proxy = str(_SETTINGS.get("proxy_url") or "").strip()
            if not _is_proxy_reachable(eff_proxy):
                if not proxy_wait_logged:
                    log_manager.append_event(f"代理 {eff_proxy} 尚未就绪，暂缓自动续登以防误触发退避冷却", "WARN")
                    proxy_wait_logged = True
                # 代理未就绪时只允许 GET 续询原导入任务，不传入失效账号，避免未经授权发起续期。
                _ACCOUNT_SYNC.trigger_auto_heal_if_needed()
            else:
                if proxy_wait_logged:
                    log_manager.append_event(f"代理 {eff_proxy} 已就绪，恢复自动续登检查", "INFO")
                    proxy_wait_logged = False
                f2_acc = _ACCOUNT_CACHE.get("flow2api") or {}
                fm_acc = _ACCOUNT_CACHE.get("flowmusic2api") or {}
                ai_acc = _ACCOUNT_CACHE.get("aistudio2api") or {}
                gm_acc = _ACCOUNT_CACHE.get("gemini2api") or {}
                vids_acc = _ACCOUNT_CACHE.get("vids2api") or {}
                f2_running = bool((_RUNTIME_CACHE.get("flow2api") or {}).get("running"))
                fm_running = bool((_RUNTIME_CACHE.get("flowmusic2api") or {}).get("running"))
                ai_running = bool((_RUNTIME_CACHE.get("aistudio2api") or {}).get("running"))
                gm_running = bool((_RUNTIME_CACHE.get("gemini2api") or {}).get("running"))
                vids_running = bool((_RUNTIME_CACHE.get("vids2api") or {}).get("running"))
                bad_emails_by_service: dict[str, list[str]] = {}
                heal_sources = (
                    ("flow2api", f2_running, f2_acc),
                    ("flowmusic2api", fm_running, fm_acc),
                    ("aistudio2api", ai_running, ai_acc),
                    ("gemini2api", gm_running, gm_acc),
                    ("vids2api", vids_running, vids_acc),
                )
                for sid, running, acc in heal_sources:
                    emails = _account_heal_email_list(acc)
                    if running and emails:
                        bad_emails_by_service[sid] = emails
                _ACCOUNT_SYNC.trigger_auto_heal_if_needed(
                    flow2api_bad=f2_running and f2_acc.get("state") in ("warn", "err"),
                    flowmusic_bad=fm_running and fm_acc.get("state") in ("warn", "err"),
                    bad_emails_by_service=bad_emails_by_service,
                )
        if tick % 30 == 0:
            grok_running = bool((_RUNTIME_CACHE.get("grok2api") or {}).get("running"))
            if grok_running:
                try:
                    from core.grok_auto_heal import heal_if_needed

                    heal_if_needed(_grok_credentials)
                except Exception:
                    pass
        if tick % 15 == 0:
            _rotate_logs_if_needed(force_trim=False)


# ======================== 启停与版本更新 ========================

def _is_port_open(port: int, timeout: float = 0.25) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except Exception:
        return False


def _run_ps1_sync(path: str, work_dir: str, timeout: float = 20.0) -> bool:
    """同步执行一个启停脚本，返回是否无异常完成。"""
    if not os.path.exists(path):
        return False
    try:
        subprocess.run(
            [
                POWERSHELL_EXE,
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
                path,
            ],
            cwd=work_dir,
            timeout=timeout,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        return True
    except Exception:
        return False


def _restore_managed_services_on_launch() -> None:
    runtime_map = {svc["id"]: dict(_RUNTIME_CACHE.get(svc["id"]) or {}) for svc in SERVICES}
    for decision in _lifecycle().plan_launch_restore(runtime_map):
        if decision.allow:
            control_service(decision.service_id, "start", automatic=True)


def _start_all_managed_services() -> None:
    try:
        _lifecycle().record_start_all()
        _sync_user_stopped_memory()
    except SettingsCorruptError:
        log_manager.append_event("设置文件损坏，已拒绝改写手动停止意图", "WARN")
        return
    for svc in SERVICES:
        control_service(svc["id"], "start")


def _stop_all_managed_services() -> None:
    try:
        _lifecycle().record_stop_all()
        _sync_user_stopped_memory()
    except SettingsCorruptError:
        log_manager.append_event("设置文件损坏，已拒绝改写手动停止意图", "WARN")
        return
    for svc in SERVICES:
        control_service(svc["id"], "stop")


def _restart_service_sync(svc: dict[str, Any], wait_ready: float = 60.0) -> tuple[bool, str]:
    """同步重启一个网关，并等它重新监听端口。

    用于更新流程：更新完成后必须确保新代码真的跑起来。
    """
    sid = svc["id"]
    work_dir = os.path.join(WORKSPACE_DIR, svc["folder"])
    stop_abs = os.path.join(WORKSPACE_DIR, svc["stop_target"])
    start_abs = os.path.join(WORKSPACE_DIR, svc["start_target"])

    try:
        _lifecycle().record_restart(sid)
        _sync_user_stopped_memory()
    except SettingsCorruptError:
        return False, "设置文件损坏，已拒绝改写启停意图"
    _PENDING_ACTION[sid] = "重启中..."
    _bump_seq()

    _run_ps1_sync(stop_abs, work_dir, timeout=20.0)
    for _ in range(40):
        if not _is_port_open(svc["port"], timeout=0.2):
            break
        time.sleep(0.25)

    if not _run_ps1_sync(start_abs, work_dir, timeout=25.0):
        _PENDING_ACTION.pop(sid, None)
        _refresh_runtime_once()
        return False, "启动脚本执行失败"

    deadline = time.time() + wait_ready
    while time.time() < deadline:
        if _is_port_open(svc["port"], timeout=0.3):
            _PENDING_ACTION.pop(sid, None)
            _refresh_runtime_once()
            model_catalog.invalidate_models_cache(sid)
            v1_gateway.invalidate_model_index()
            _bump_seq()
            return True, "已重启"
        time.sleep(0.5)

    _PENDING_ACTION.pop(sid, None)
    _refresh_runtime_once()
    return False, f"重启后 {int(wait_ready)} 秒内端口 {svc['port']} 未就绪"


def control_service(service_id: str, action: str, by_watchdog: bool = False, automatic: bool = False) -> tuple[bool, str]:
    svc = next((s for s in SERVICES if s["id"] == service_id), None)
    if not svc:
        return False, f"未知服务: {service_id}"

    work_dir = os.path.join(WORKSPACE_DIR, svc["folder"])
    if action == "restart":
        try:
            recorded = _lifecycle().record_restart(service_id)
        except SettingsCorruptError:
            return False, "设置文件损坏，已拒绝改写启停意图"
        if not recorded.allow:
            return False, recorded.reason
        _sync_user_stopped_memory()
        _PENDING_ACTION[service_id] = "重启中..."
        _bump_seq()

        def _do_restart() -> None:
            stop_abs = os.path.join(WORKSPACE_DIR, svc["stop_target"])
            try:
                subprocess.run(
                    [
                        POWERSHELL_EXE,
                        "-NoProfile",
                        "-ExecutionPolicy",
                        "Bypass",
                        "-WindowStyle",
                        "Hidden",
                        "-File",
                        stop_abs,
                    ],
                    cwd=work_dir,
                    timeout=15,
                    creationflags=subprocess.CREATE_NO_WINDOW,
                )
            except Exception:
                pass
            for _ in range(12):
                if not _is_port_open(svc["port"], timeout=0.2):
                    break
                time.sleep(0.25)
            control_service(service_id, "start", by_watchdog=False)

        threading.Thread(target=_do_restart, daemon=True).start()
        return True, f"{svc['name']} 正在重启..."

    if action == "start":
        runtime = dict(_RUNTIME_CACHE.get(service_id) or {})
        if by_watchdog or automatic:
            source = SOURCE_WATCHDOG if by_watchdog else SOURCE_LAUNCH
            decision = _lifecycle().decide_start(
                service_id,
                source=source,
                runtime=runtime,
                watchdog_enabled=bool(_SETTINGS.get("watchdog_enabled", True)),
                pending=_PENDING_ACTION.get(service_id),
                recheck=True,
            )
            if not decision.allow:
                return False, decision.reason
        else:
            try:
                recorded = _lifecycle().record_manual_start(service_id)
            except SettingsCorruptError:
                return False, "设置文件损坏，已拒绝改写启停意图"
            if not recorded.allow:
                return False, recorded.reason
            _sync_user_stopped_memory()
        target_abs = os.path.join(WORKSPACE_DIR, svc["start_target"])
        if not os.path.exists(target_abs):
            return False, f"找不到启动脚本: {target_abs}"
        _PENDING_ACTION[service_id] = "自愈拉起..." if (by_watchdog or automatic) else "启动中..."
        _bump_seq()
        subprocess.Popen(
            [
                POWERSHELL_EXE,
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
                target_abs,
            ],
            cwd=work_dir,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        return True, f"{svc['name']} 启动中..."

    if action == "stop":
        if not by_watchdog:
            try:
                recorded = _lifecycle().record_manual_stop(service_id)
            except SettingsCorruptError:
                return False, "设置文件损坏，已拒绝改写启停意图"
            if not recorded.allow:
                return False, recorded.reason
            _sync_user_stopped_memory()
        target_abs = os.path.join(WORKSPACE_DIR, svc["stop_target"])
        _PENDING_ACTION[service_id] = "停止中..."
        _bump_seq()

        def _do_stop() -> None:
            try:
                subprocess.run(
                    [
                        POWERSHELL_EXE,
                        "-NoProfile",
                        "-ExecutionPolicy",
                        "Bypass",
                        "-WindowStyle",
                        "Hidden",
                        "-File",
                        target_abs,
                    ],
                    cwd=work_dir,
                    timeout=12,
                    creationflags=subprocess.CREATE_NO_WINDOW,
                )
            except Exception:
                pass
            _refresh_runtime_once()

        threading.Thread(target=_do_stop, daemon=True).start()
        return True, f"{svc['name']} 停止中..."

    return False, f"未知操作: {action}"


# ======================== 状态快照与深度过期巡检 ========================

def deep_inspect_accounts() -> tuple[bool, str]:
    """主动对 5 个网关发起在线探活 + 过期深度扫描。"""
    ok, msg = account_probe.deep_inspect_accounts(
        SERVICES,
        WORKSPACE_DIR,
        _RUNTIME_CACHE,
        _ACCOUNT_CACHE,
        _LAST_ALERT_STATE,
        _get_service_api_key,
        _notify_tray,
        _bump_seq,
        low_credit_warn=int(_SETTINGS.get("low_credit_warn") or 0),
        cookie_expire_warn_days=float(_SETTINGS.get("cookie_expire_warn_days") or 0),
    )
    idle_min = int(_SETTINGS.get("colab_idle_stop_minutes") or 0)
    if idle_min > 0:
        for em in _COLAB_CLIENT.check_idle_auto_stop(idle_min):
            log_manager.append_event(f"[Colab] {em} 会话空闲超过 {idle_min} 分钟，已自动释放防烧 CU")
            _notify_tray("⚡ Colab 空闲自动释放", f"{em} 已空闲超过 {idle_min} 分钟，已自动停止 GPU 会话。")
    log_manager.append_event(msg, "INFO" if ok else "WARN")
    return ok, msg


def _account_cache_view(sid: str, running: bool, user_stopped: bool, pending: Any) -> dict[str, Any]:
    """热路径只读账号缓存，并按内存运行标志重投影 product_status。"""
    cached = _ACCOUNT_CACHE.get(sid)
    if not isinstance(cached, dict):
        return {"state": "unknown", "summary": "检测中...", "detail": ""}
    view = dict(cached)
    status = view.get("product_status")
    if isinstance(status, dict):
        try:
            from core.product_status import overlay_runtime_status

            view["product_status"] = overlay_runtime_status(
                status,
                running=running,
                user_stopped=user_stopped,
                pending=pending,
            )
        except Exception:
            view["product_status"] = status
    return view


def get_fast_status() -> dict[str, Any]:
    items: list[dict[str, Any]] = []
    running_count = 0
    autostart_count = 0

    for svc in SERVICES:
        sid = svc["id"]
        rt = _RUNTIME_CACHE.get(sid) or {"running": False, "pid": None, "mem_mb": 0.0}
        running = bool(rt.get("running"))
        if running:
            running_count += 1

        autostart = _is_autostart_enabled(svc["shortcut_name"])
        if autostart:
            autostart_count += 1

        items.append({
            "id": sid,
            "name": svc["name"],
            "desc": svc["desc"],
            "port": svc["port"],
            "admin_url": _ADMIN_PROXY.get_effective_admin_url(sid, svc["admin_url"]),
            "raw_admin_url": svc["admin_url"],
            "running": running,
            "user_stopped": sid in _USER_STOPPED or _lifecycle().is_user_stopped(sid),
            "pending": _PENDING_ACTION.get(sid),
            "pid": rt.get("pid"),
            "mem_mb": rt.get("mem_mb", 0.0),
            "autostart": autostart,
            "watchdog_restarts": _WATCHDOG_RESTARTS.get(sid, 0),
            "account": _account_cache_view(sid, running, sid in _USER_STOPPED or _lifecycle().is_user_stopped(sid), _PENDING_ACTION.get(sid)),
        })

    return {
        "seq": _STATE_SEQ,
        "running_count": running_count,
        "total_count": len(SERVICES),
        "autostart_count": autostart_count,
        "all_autostart": autostart_count == len(SERVICES),
        "manager_autostart": _is_autostart_enabled(MANAGER_SHORTCUT_NAME),
        "watchdog_enabled": bool(_SETTINGS.get("watchdog_enabled", True)),
        "notify_enabled": bool(_SETTINGS.get("notify_enabled", True)),
        "low_credit_warn": int(_SETTINGS.get("low_credit_warn") or 0),
        "cookie_expire_warn_days": int(_SETTINGS.get("cookie_expire_warn_days") or 0),
        "colab_idle_stop_minutes": int(_SETTINGS.get("colab_idle_stop_minutes") or 0),
        "proxy_url": PROXY_URL,
        "total_log_mb": _TOTAL_LOG_MB,
        "model_total": int(_MODEL_SUMMARY_CACHE.get("total") or 0),
        "model_alias_count": int(_MODEL_SUMMARY_CACHE.get("alias_count") or 0),
        "models_by_category": dict(_MODEL_SUMMARY_CACHE.get("by_category") or {}),
        "total_watchdog_restarts": sum(_WATCHDOG_RESTARTS.values()),
        "last_watchdog_event": _LAST_WATCHDOG_EVENT,
        "services": items,
        "colab": _COLAB_CLIENT.get_fast_state(),
        "timestamp": time.strftime("%H:%M:%S"),
    }


def read_service_logs(service_id: str, max_lines: int = 120) -> dict[str, Any]:
    return log_manager.read_service_logs(service_id, SERVICES, WORKSPACE_DIR, max_lines=max_lines)


# ======================== 模型分类与能力元数据 / 测试执行器 ========================

def classify_model_meta(service_id: str, model_id: str, desc: str = "") -> dict[str, Any]:
    return model_catalog.classify_model_meta(service_id, model_id, desc)


def list_service_models(service_id: str) -> dict[str, Any]:
    return model_catalog.list_service_models(service_id, SERVICES, _get_service_api_key)


def run_model_test(payload: dict[str, Any]) -> dict[str, Any]:
    return model_tester.run_model_test(payload, SERVICES, _get_service_api_key)


# ======================== HTTP Handler ========================

def _grok_credentials(automatic: bool) -> dict[str, str]:
    cfg = _SETTINGS.get("admin_auth") or {}
    if automatic and (not cfg.get("auto_login_enabled", True) or not cfg.get("password")):
        return {}
    state = admin_auth.grok_admin_state(WORKSPACE_DIR, cfg)
    if not automatic:
        return {"username": state["username"]}
    if not state["synced"]:
        return {}
    # 仅向本机随包启动的 Grok2API 提供统一密码。
    expected = gateway_path(WORKSPACE_DIR, "Grok2API", "grok2api.exe")
    try:
        actual = subprocess.check_output(
            [POWERSHELL_EXE, "-NoProfile", "-NonInteractive", "-Command",
             "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; "
             "$c=Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 8010 -State Listen; "
             "(Get-Process -Id $c.OwningProcess).Path"],
            creationflags=subprocess.CREATE_NO_WINDOW, stderr=subprocess.DEVNULL, timeout=7,
        ).decode("utf-8-sig").strip()
        if not os.path.samefile(actual, expected):
            return {}
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return {}
    return {"username": state["username"], "password": cfg["password"]}


_GROK_SESSIONS = GrokAdminSessions(credentials=_grok_credentials)
_MUSE_KEEPALIVE_TRACKER = MuseKeepaliveTracker(
    persist_path=os.path.join(WORKSPACE_DIR, "data", "cache", "muse-keepalive.json"),
)


def _on_muse_accounts_sync(
    raw_accounts: list[dict[str, Any]] | None,
    *,
    changed: bool = False,
    offline: bool = False,
    now: float | None = None,
) -> None:
    """Muse 账号变更、保活或原生插件导入后同步更新首页账号缓存与前端状态序号。"""
    cur = float(now if now is not None else time.time())
    prev = _ACCOUNT_CACHE.get("muse2api") or {}
    if raw_accounts is not None:
        summary = account_probe.summarize_muse_accounts(
            raw_accounts,
            workspace_dir=WORKSPACE_DIR,
            now=cur,
            cookie_expire_warn_days=float(_SETTINGS.get("cookie_expire_warn_days") or 0),
        )
        prev_sig = (
            prev.get("state"),
            prev.get("reason"),
            prev.get("summary"),
            prev.get("total"),
            prev.get("active"),
            prev.get("video_active"),
            prev.get("per_account"),
        )
        new_sig = (
            summary.get("state"),
            summary.get("reason"),
            summary.get("summary"),
            summary.get("total"),
            summary.get("active"),
            summary.get("video_active"),
            summary.get("per_account"),
        )
        _ACCOUNT_CACHE["muse2api"] = summary
        if changed or prev_sig != new_sig:
            if not changed:
                model_catalog.invalidate_models_cache("muse2api")
                account_probe.invalidate_tier_capabilities_cache()
                v1_gateway.invalidate_model_index()
            _bump_seq()
    elif offline:
        if prev.get("state") != "offline":
            _ACCOUNT_CACHE["muse2api"] = account_probe._attach_product_status(
                {"state": "offline", "summary": "未运行", "detail": "", "checked_at": cur},
                "muse2api",
                [],
                now=cur,
                service={"running": False},
            )
            if not changed:
                model_catalog.invalidate_models_cache("muse2api")
                account_probe.invalidate_tier_capabilities_cache()
                v1_gateway.invalidate_model_index()
            _bump_seq()


def _new_muse_accounts_client() -> MuseAccounts:
    return MuseAccounts(
        api_key_getter=lambda: _get_service_api_key("muse2api"),
        workspace_dir=WORKSPACE_DIR,
        expire_warn_days_getter=lambda: float(_SETTINGS.get("cookie_expire_warn_days") or 0),
        keepalive_tracker=_MUSE_KEEPALIVE_TRACKER,
    )


_MUSE_SESSIONS = MuseAdminSessions(
    factory=_new_muse_accounts_client,
    on_sync=_on_muse_accounts_sync,
)


def _strict_optional_bool(payload: dict[str, Any], key: str) -> tuple[bool | None, str]:
    if key not in payload:
        return None, ""
    value = payload.get(key)
    if value is True or value is False:
        return value, ""
    return None, f"{key} 必须是布尔值 true 或 false"


def _account_sync_flag_error(payload: dict[str, Any]) -> str:
    only_failed, err = _strict_optional_bool(payload, "only_failed")
    if err:
        return err
    verify_only, err = _strict_optional_bool(payload, "verify_only")
    if err:
        return err
    retry_confirmed, err = _strict_optional_bool(payload, "retry_confirmed")
    if err:
        return err
    if verify_only is True and retry_confirmed is True:
        return "verify_only 与 retry_confirmed 不能同时为 true"
    if verify_only is True and only_failed is not True:
        return "核实请求需要设置 only_failed 为 true"
    if retry_confirmed is True and only_failed is not True:
        return "局部重试需要设置 only_failed 为 true"
    return ""


class ManagerRequestHandler(BaseHTTPRequestHandler):
    def log_message(self, format: str, *args: Any) -> None:
        return

    def handle(self) -> None:
        if not _MANAGER_EXIT.begin_request():
            self.close_connection = True
            try:
                body = b'{"ok":false,"error":"manager shutting down"}'
                self.send_response(503)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)
            except Exception:
                pass
            return
        try:
            super().handle()
        finally:
            _MANAGER_EXIT.end_request()

    def _request_path(self) -> str:
        return urllib.parse.urlparse(getattr(self, "path", "") or "").path

    def _trusted_public_base_url(self) -> str:
        return _get_trusted_public_base_url(self.server.server_port)

    def _drain_request_body(self) -> None:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return
        if length <= 0:
            return
        remaining = min(length, 1024 * 1024)
        try:
            while remaining > 0:
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            return

    def _deny_management(self, status: int, error: str, *, drain_body: bool = False) -> None:
        if drain_body:
            self._drain_request_body()
        self._send_json({"ok": False, "error": error}, status=status)

    def _issue_console_session_cookie(self) -> str:
        existing = admin_http_security.parse_cookie_header(self.headers.get("Cookie"))
        store = admin_http_security.session_store()
        if existing and store.touch(existing):
            token = existing
        else:
            token = store.issue(existing)
        return admin_http_security.format_session_cookie(token)

    def _guard_console_document(self) -> bool:
        decision = admin_http_security.authorize_console_document(
            self.headers, self.server.server_port
        )
        if decision.get("allowed"):
            return True
        self._deny_management(int(decision.get("status") or 403), str(decision.get("error") or "仅允许本机控制台访问"))
        return False

    def _guard_management_api(self, path: str, method: str, *, drain_body: bool = False) -> bool:
        self._admin_reveal_secrets = True
        if not admin_http_security.is_management_api_path(path):
            return True
        decision = admin_http_security.authorize_management_request(
            method,
            path,
            self.headers,
            self.server.server_port,
        )
        self._admin_reveal_secrets = bool(decision.get("reveal_secrets"))
        if decision.get("allowed"):
            return True
        self._deny_management(
            int(decision.get("status") or 403),
            str(decision.get("error") or "仅允许本机控制台访问"),
            drain_body=drain_body,
        )
        return False

    def _handle_settings_backup(
        self,
        path: str,
        payload: dict[str, Any],
        raw_bytes: bytes,
        length: int,
    ) -> None:
        if length > 4096:
            self._send_json({"error": "请求过大"}, status=413)
            return
        if raw_bytes:
            try:
                parsed = json.loads(raw_bytes.decode("utf-8"))
            except Exception:
                self._send_json({"error": "请求内容无效"}, status=400)
                return
            if not isinstance(parsed, dict):
                self._send_json({"error": "请求内容无效"}, status=400)
                return
            payload = parsed
        elif not isinstance(payload, dict):
            payload = {}

        def _sync_after_write() -> None:
            _sync_settings_memory(_SETTINGS_STORE.snapshot())
            _sync_user_stopped_memory()

        try:
            if path == "/api/settings/backups/create":
                result = settings_backup.create_backup(SETTINGS_PATH, _SETTINGS_STORE, payload)
                self._send_json(result)
                return
            if path == "/api/settings/backups/preview":
                self._send_json(settings_backup.preview_backup(SETTINGS_PATH, _SETTINGS_STORE, payload))
                return
            if path == "/api/settings/backups/restore":
                try:
                    result = settings_backup.restore_backup(SETTINGS_PATH, _SETTINGS_STORE, payload)
                finally:
                    _sync_after_write()
                self._send_json(result)
                return
            try:
                result = settings_backup.undo_backup(SETTINGS_PATH, _SETTINGS_STORE, payload)
            finally:
                _sync_after_write()
            self._send_json(result)
        except settings_backup.SettingsBackupApiError as exc:
            self._send_json({"error": str(exc)}, status=exc.status)
        except Exception:
            self._send_json({"error": "设置备份操作失败"}, status=500)

    def _gateway_info_payload(self) -> dict[str, Any]:
        return admin_http_security.redact_gateway_info(
            _v1_gateway_info(),
            reveal_secrets=bool(getattr(self, "_admin_reveal_secrets", True)),
        )

    def _send_v1_cors_headers(
        self,
        path: str,
        *,
        is_preflight: bool = False,
        allowed_methods: tuple[str, ...] | None = None,
        allow_origin_override: str | None = None,
    ) -> None:
        """仅面向 /v1/* 数据接口及受保护媒体读取写入白名单 CORS 与 Vary 头。"""
        if not v1_http_security.is_v1_cors_path(path):
            return
        if is_preflight:
            self.send_header("Vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers")
        else:
            self.send_header("Vary", "Origin")

        if allow_origin_override is not None:
            matched = allow_origin_override
        else:
            matched = v1_http_security.match_allowed_origin(
                self.headers.get("Origin"),
                _get_v1_cors_allowed_origins(),
            ) or ""

        if matched:
            self.send_header("Access-Control-Allow-Origin", matched)
            if is_preflight:
                if allowed_methods:
                    self.send_header("Access-Control-Allow-Methods", ", ".join(allowed_methods))
                self.send_header("Access-Control-Allow-Headers", v1_http_security.V1_CORS_ALLOW_HEADERS)
                self.send_header("Access-Control-Max-Age", v1_http_security.V1_CORS_MAX_AGE)
            else:
                self.send_header("Access-Control-Expose-Headers", v1_http_security.V1_CORS_EXPOSE_HEADERS)

    def _send_json(
        self,
        data: Any,
        status: int = 200,
        *,
        cors_path: str | None = None,
        is_preflight: bool = False,
        suppress_cors_allow: bool = False,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        path = self._request_path() if cors_path is None else cors_path
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        if extra_headers:
            for hk, hv in extra_headers.items():
                self.send_header(hk, hv)
        self._send_v1_cors_headers(
            path,
            is_preflight=is_preflight,
            allow_origin_override="" if suppress_cors_allow else None,
        )
        self.end_headers()
        self.wfile.write(body)

    def _has_valid_v1_token(self) -> bool:
        """仅从标准鉴权请求头校验主 Key 或子 Key，绝不接受 URL 查询参数中的密钥。"""
        expected = str(_SETTINGS.get("v1_api_key") or "").strip()
        raw = self.headers.get("Authorization") or ""
        token = raw[7:].strip() if raw.lower().startswith("bearer ") else ""
        if not token:
            # 兼容 OpenAI 风格的 x-api-key 与 Gemini 风格 header
            token = (self.headers.get("x-api-key") or self.headers.get("x-goog-api-key") or "").strip()
        if expected and token and secrets.compare_digest(token, expected):
            self._authed_principal = api_keys.principal_for_master()
            return True
        if token:
            sub = api_keys.verify_key(v1_gateway._TASK_DB_PATH, token)
            if sub is not None:
                self._authed_client_id = str(sub.get("client_id") or "").strip()
                self._authed_principal = api_keys.principal_for_subkey(str(sub.get("id") or ""))
                return True
        return False

    def _check_v1_auth(self) -> bool:
        """校验聚合网关 Bearer Key；未开启鉴权时直接放行。失败时已写回响应。"""
        self._authed_client_id = ""
        self._authed_principal = ""
        if not _v1_auth_required():
            return True
        if self._has_valid_v1_token():
            return True
        self._send_json(
            v1_gateway._error_body("缺少或错误的 API Key；请在管家面板的「聚合网关」区块查看", "invalid_api_key"),
            status=401,
        )
        return False

    def _serve_protected_asset(self, asset_id: str, *, head_only: bool = False) -> None:
        """受保护媒体统一读取（覆盖 /v1/assets/{id} 与兼容旧入口 /api/v1-gateway/assets/{id}）。"""
        if not self._check_v1_auth():
            return
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        assets_dir = _resolve_assets_dir(v1_gateway._TASK_DB_PATH)
        resolved = asset_store.resolve_asset_path(assets_dir, v1_gateway._TASK_DB_PATH, asset_id)
        if resolved is None:
            if path.startswith("/v1/"):
                self._send_json(v1_gateway._error_body("资产不存在", "not_found"), status=404)
            else:
                self._send_json({"ok": False, "error": "资产不存在"}, status=404)
            return
        file_path, mime_type = resolved
        data = file_path.read_bytes()
        qs = urllib.parse.parse_qs(parsed.query)
        download = (qs.get("download") or [""])[0] in ("1", "true")
        disp_type = "attachment" if download else "inline"
        self.send_response(200)
        self.send_header("Content-Type", mime_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Disposition", f'{disp_type}; filename="{file_path.name}"')
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", "private, no-store")
        self._send_v1_cors_headers(path)
        self.end_headers()
        if not head_only:
            self.wfile.write(data)

    def do_OPTIONS(self) -> None:
        path = self._request_path()
        if not v1_http_security.is_v1_cors_path(path):
            # 管理接口与控制台页面绝不开放 CORS 预检
            self._send_json({"ok": False, "error": "Method Not Allowed"}, status=405, cors_path="")
            return

        allowed_methods = v1_http_security.cors_allowed_methods(path)
        if allowed_methods is None:
            self._send_json(
                v1_gateway._error_body("not found", "not_found"),
                status=404,
                is_preflight=True,
                suppress_cors_allow=True,
            )
            return

        allow_hdr = ", ".join(allowed_methods)
        origin = self.headers.get("Origin")
        req_method = (self.headers.get("Access-Control-Request-Method") or "").strip().upper()

        if origin is not None:
            matched = v1_http_security.match_allowed_origin(origin, _get_v1_cors_allowed_origins())
            if not matched:
                self._send_json(
                    v1_gateway._error_body("CORS origin not allowed", "cors_origin_denied"),
                    status=403,
                    is_preflight=True,
                    suppress_cors_allow=True,
                )
                return
            if req_method and req_method not in allowed_methods:
                self._send_json(
                    v1_gateway._error_body("CORS method not allowed", "method_not_allowed"),
                    status=405,
                    is_preflight=True,
                    suppress_cors_allow=True,
                    extra_headers={"Allow": allow_hdr},
                )
                return
            self.send_response(204)
            self.send_header("Allow", allow_hdr)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", "0")
            self._send_v1_cors_headers(
                path,
                is_preflight=True,
                allowed_methods=allowed_methods,
                allow_origin_override=matched,
            )
            self.end_headers()
            return

        if req_method and req_method not in allowed_methods:
            self._send_json(
                v1_gateway._error_body("method not allowed", "method_not_allowed"),
                status=405,
                is_preflight=True,
                suppress_cors_allow=True,
                extra_headers={"Allow": allow_hdr},
            )
            return
        self.send_response(204)
        self.send_header("Allow", allow_hdr)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", "0")
        self._send_v1_cors_headers(path, is_preflight=False, allow_origin_override="")
        self.end_headers()

    def do_HEAD(self) -> None:
        path = self._request_path()
        if path.startswith("/v1/assets/"):
            asset_id = path[len("/v1/assets/"):].strip()
            self._serve_protected_asset(asset_id, head_only=True)
            return
        if path.startswith("/api/v1-gateway/assets/"):
            asset_id = path[len("/api/v1-gateway/assets/"):].strip()
            self._serve_protected_asset(asset_id, head_only=True)
            return
        if path == "/v1/models":
            if not self._check_v1_auth():
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self._send_v1_cors_headers(path)
            self.end_headers()
            return
        self.send_response(405)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/desktop/session":
            if not self._guard_console_document():
                return
            self.send_response(204)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Set-Cookie", self._issue_console_session_cookie())
            self.end_headers()
            return

        if path in ("/", "/index.html"):
            if not self._guard_console_document():
                return
            with open(os.path.join(UI_DIR, "index.html"), "rb") as f:
                content = f.read()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)
            return

        if path in (
            "/style.css", "/app.js", "/nav.js",
            "/plugins.css", "/plugins.js",
            "/access.css", "/access.js",
            "/history.css", "/history.js",
            "/model_details.css", "/model_details.js", "/ops.js",
        ):
            fpath = os.path.join(UI_DIR, path.lstrip("/"))
            ctype = "text/css; charset=utf-8" if path.endswith(".css") else "application/javascript; charset=utf-8"
            if os.path.isfile(fpath):
                if not self._guard_console_document():
                    return
                with open(fpath, "rb") as f:
                    content = f.read()
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Cache-Control", "no-store")
                self.send_header("Set-Cookie", self._issue_console_session_cookie())
                self.send_header("Content-Length", str(len(content)))
                self.end_headers()
                self.wfile.write(content)
                return

        if path in ("/logo.png", "/favicon.ico"):
            fpath = LOGO_PNG_PATH if path == "/logo.png" else LOGO_ICO_PATH
            ctype = "image/png" if path == "/logo.png" else "image/x-icon"
            if os.path.isfile(fpath):
                with open(fpath, "rb") as f:
                    data = f.read()
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return

        if path.startswith("/api/") and not self._guard_management_api(path, "GET"):
            return

        if path == "/api/plugins":
            try:
                self._send_json(PLUGIN_REGISTRY.catalog(SERVICES))
            except (ValueError, OSError):
                self._send_json({"error": "插件目录读取失败，请检查本地注册文件"}, status=500)
            return

        if path == "/api/status":
            self._send_json(get_fast_status())
            return

        if path == "/api/settings/backups":
            try:
                self._send_json(settings_backup.list_backups(SETTINGS_PATH))
            except settings_backup.SettingsBackupApiError as exc:
                self._send_json({"error": str(exc)}, status=exc.status)
            except Exception:
                self._send_json({"error": "无法列出设置备份"}, status=500)
            return

        if path == "/api/preflight":
            with _STATE_LOCK:
                rt_snap = dict(_RUNTIME_CACHE)
                acc_snap = dict(_ACCOUNT_CACHE)
            self._send_json(preflight.run_preflight_checks(
                app_dir=MANAGER_DIR,
                services=SERVICES,
                proxy_url=PROXY_URL,
                runtime_cache=rt_snap,
                account_cache=acc_snap,
            ))
            return

        if path == "/api/proxy/detect":
            self._send_json({
                "ok": True,
                "current": PROXY_URL,
                "detected": preflight.detect_local_proxies(),
            })
            return

        if path == "/api/v1-gateway":
            self._send_json({"ok": True, "gateway": self._gateway_info_payload()})
            return

        if path == "/api/v1-gateway/stats":
            self._send_json({"ok": True, "stats": v1_gateway.get_stats()})
            return

        if path == "/api/v1-gateway/history" or path.startswith("/api/v1-gateway/history/"):
            handled = v1_gateway.handle_history_get(path, parsed.query)
            if handled is not None:
                self._send_json(handled[1], status=handled[0])
                return

        if path == "/api/v1-gateway/tasks":
            summary = urllib.parse.parse_qs(parsed.query).get("summary") == ["1"]
            self._send_json({
                "ok": True,
                "queue": v1_gateway.queue_state(),
                "tasks": v1_gateway.list_tasks(summary=summary, public_base_url=self._trusted_public_base_url()),
            })
            return

        if path == "/api/v1-gateway/lifecycle":
            self._send_json({
                "ok": True,
                "lifecycle": model_health.get_lifecycle_snapshot(),
                "tier_capabilities": account_probe.get_gateway_tier_capabilities(
                    WORKSPACE_DIR,
                    get_api_key=_get_service_api_key,
                ),
            })
            return

        if path == "/api/v1-gateway/capabilities":
            self._send_json({"ok": True, **v1_gateway.get_capabilities_catalog(SERVICES, _get_service_api_key)})
            return

        if path == "/api/v1-gateway/route-preview":
            qs = urllib.parse.parse_qs(parsed.query)
            model_ref = (qs.get("model") or [""])[0].strip()
            strategy = (qs.get("strategy") or [""])[0].strip()
            try:
                decision = v1_gateway.explain_model_route(
                    model_ref, SERVICES, _get_service_api_key, strategy=strategy, runtime_cache=_RUNTIME_CACHE
                )
            except v1_gateway.V1Error as exc:
                self._send_json({"ok": False, "error": exc.message}, status=exc.status)
                return
            self._send_json({"ok": True, "route": decision})
            return

        if path == "/api/v1-gateway/analytics":
            qs = urllib.parse.parse_qs(parsed.query)
            raw_days = (qs.get("days") or ["30"])[0]
            try:
                days = int(raw_days)
            except ValueError:
                days = 30
            self._send_json({"ok": True, "analytics": analytics.get_task_analytics(v1_gateway._TASK_DB_PATH, days=days)})
            return

        if path == "/api/v1-gateway/assets":
            qs = urllib.parse.parse_qs(parsed.query)
            raw_limit = (qs.get("limit") or ["50"])[0]
            kind = (qs.get("kind") or [""])[0].strip()
            try:
                lim = int(raw_limit)
            except ValueError:
                lim = 50
            self._send_json({"ok": True, "assets": asset_store.list_assets(v1_gateway._TASK_DB_PATH, limit=lim, kind=kind)})
            return

        if path.startswith("/api/v1-gateway/assets/"):
            asset_id = path[len("/api/v1-gateway/assets/"):].strip()
            self._serve_protected_asset(asset_id)
            return

        if path == "/api/v1-gateway/diagnostics":
            stats = v1_gateway.get_stats()
            bundle = diagnostics.build_diagnostic_bundle(
                services=SERVICES,
                runtime_cache=_RUNTIME_CACHE,
                queue_state=v1_gateway.queue_state(),
                lifecycle_snapshot=model_health.get_lifecycle_snapshot(),
                recent_calls=stats.get("recent") or [],
            )
            self._send_json({"ok": True, "diagnostics": bundle})
            return

        if path == "/openapi.json":
            self._send_json(openapi.build_openapi_spec(port=18999))
            return

        if path == "/api/v1-gateway/keys":
            self._send_json({"ok": True, "keys": api_keys.list_keys(v1_gateway._TASK_DB_PATH)})
            return

        if path == "/api/admin-auth":
            self._send_json({"ok": True, "state": admin_auth.get_admin_auth_state(WORKSPACE_DIR, _SETTINGS)})
            return

        if path == "/api/account-sync":
            self._send_json({"ok": True, "state": _ACCOUNT_SYNC.list_state()})
            return

        if path == "/api/colab/status":
            qs = urllib.parse.parse_qs(parsed.query)
            force = (qs.get("refresh") or [""])[0] in ("1", "true")
            em = (qs.get("email") or [""])[0]
            if force:
                st = _COLAB_CLIENT.refresh_status(force=True, email=em) if em else _COLAB_CLIENT.refresh_all_accounts(force=True)
            else:
                st = _COLAB_CLIENT.get_fast_state(email=em)
            self._send_json({"ok": True, "colab": st})
            return

        if path == "/api/logs":
            qs = urllib.parse.parse_qs(parsed.query)
            sid = (qs.get("id") or [""])[0]
            self._send_json(read_service_logs(sid))
            return

        if path == "/api/models":
            qs = urllib.parse.parse_qs(parsed.query)
            sid = (qs.get("id") or [""])[0]
            force = (qs.get("refresh") or [""])[0] in ("1", "true")
            self._send_json(model_catalog.list_service_models(sid, SERVICES, _get_service_api_key, force_refresh=force))
            return

        if path.startswith("/v1/assets/"):
            asset_id = path[len("/v1/assets/"):].strip()
            self._serve_protected_asset(asset_id)
            return

        if path == "/v1/models":
            if not self._check_v1_auth():
                return
            try:
                self._send_json(v1_gateway.aggregate_models(SERVICES, _get_service_api_key))
            except Exception as exc:
                self._send_json(v1_gateway._error_body(f"aggregate models failed: {exc}"), status=500)
            return

        if path.startswith("/v1/"):
            if not self._check_v1_auth():
                return

        if path.startswith("/v1/images/tasks/") or path.startswith("/v1/videos/") or path.startswith("/v1/audio/tasks/"):
            self._handle_v1_get(path)
            return

        if path.startswith("/v1/"):
            self._send_json(v1_gateway._error_body("not found", "not_found"), status=404)
            return

        if path == "/api/health-sweep":
            self._send_json({"ok": True, "sweep": _SWEEP_RUNNER.status()})
            return

        self.send_error(404)

    def _handle_v1_get(self, path: str) -> None:
        base_url = self._trusted_public_base_url()
        m = re.match(r"^/v1/images/tasks/([^/]+)$", path)
        if m:
            try:
                self._send_json(v1_gateway.get_task(m.group(1), "image", public_base_url=base_url))
            except v1_gateway.V1Error as e:
                self._send_json(v1_gateway._error_body(e.message), status=e.status)
            return

        m = re.match(r"^/v1/audio/tasks/([^/]+)$", path)
        if m:
            try:
                self._send_json(v1_gateway.get_task(m.group(1), "audio", public_base_url=base_url))
            except v1_gateway.V1Error as e:
                self._send_json(v1_gateway._error_body(e.message), status=e.status)
            return
        m = re.match(r"^/v1/videos/([^/]+)$", path)
        if m:
            try:
                self._send_json(v1_gateway.get_task(m.group(1), "video", public_base_url=base_url))
            except v1_gateway.V1Error as e:
                self._send_json(v1_gateway._error_body(e.message), status=e.status)
            return
        self._send_json(v1_gateway._error_body("not found", "not_found"), status=404)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        if path.startswith("/api/") and not self._guard_management_api(path, "POST", drain_body=True):
            return
        if path.startswith("/api/grok-accounts/"):
            _GROK_SESSIONS.handle(self, path.removeprefix("/api/grok-accounts/"))
            return
        if path.startswith("/api/muse-accounts/"):
            _MUSE_SESSIONS.handle(self, path.removeprefix("/api/muse-accounts/"))
            return
        length = int(self.headers.get("Content-Length") or 0)
        raw_bytes = self.rfile.read(length) if length > 0 else b""
        content_type_hdr = str(self.headers.get("Content-Type") or "")
        if "multipart/form-data" in content_type_hdr.lower():
            payload = {}
        else:
            raw = raw_bytes.decode("utf-8", errors="replace") if raw_bytes else "{}"
            try:
                payload = json.loads(raw)
            except Exception:
                payload = {}

        if path == "/api/plugins":
            try:
                if not isinstance(payload, dict) or length > 2 * 1024 * 1024:
                    raise ValueError("无效的插件请求")
                result = PLUGIN_REGISTRY.handle(payload)
            except ValueError as exc:
                self._send_json({"error": str(exc)[:160]}, status=400)
            except Exception:
                self._send_json({"error": "无法读取插件来源，请检查网络、文件和版本。已安装版本不受影响。"}, status=400)
            else:
                self._send_json(result)
            return

        if path == "/api/window/show":
            show_main_window()
            self._send_json({"ok": True})
            return

        if path == "/api/action":
            sid = payload.get("id", "")
            act = payload.get("action", "")
            ok, msg = control_service(sid, act)
            self._send_json({"ok": ok, "message": msg, "status": get_fast_status()})
            return

        if path == "/api/batch":
            act = payload.get("action", "")
            if act in ("start_all", "stop_all"):
                if act == "start_all":
                    _start_all_managed_services()
                else:
                    _stop_all_managed_services()
                msg = "已发送全部启动指令" if act == "start_all" else "已发送全部停止指令"
                self._send_json({"ok": True, "message": msg, "status": get_fast_status()})
                return
            if act in ("enable_all_autostart", "disable_all_autostart"):
                ok, msg = set_all_autostart(act == "enable_all_autostart")
                self._send_json({"ok": ok, "message": msg, "status": get_fast_status()})
                return

        if path == "/api/autostart":
            sid = payload.get("id", "")
            enable = bool(payload.get("enable", False))
            ok, msg = set_service_autostart(sid, enable)
            self._send_json({"ok": ok, "message": msg, "status": get_fast_status()})
            return

        if path in (
            "/api/settings/backups/create",
            "/api/settings/backups/preview",
            "/api/settings/backups/restore",
            "/api/settings/backups/undo",
        ):
            self._handle_settings_backup(path, payload, raw_bytes, length)
            return

        if path == "/api/settings":
            if _settings_corrupt():
                self._send_json({"ok": False, "message": "设置文件损坏或写入失败，已拒绝覆盖", "status": get_fast_status()}, status=409)
                return
            updates: dict[str, Any] = {}
            for k in (
                "watchdog_enabled",
                "notify_enabled",
                "log_max_mb",
                "require_v1_auth",
                "v1_max_concurrent",
                "low_credit_warn",
                "cookie_expire_warn_days",
                "colab_idle_stop_minutes",
            ):
                if k in payload:
                    updates[k] = payload[k]
                    _SETTINGS[k] = payload[k]
            if "proxy_url" in payload:
                cleaned_proxy = str(payload.get("proxy_url") or "").strip()
                updates["proxy_url"] = cleaned_proxy
                _apply_proxy_url(cleaned_proxy)
            if not _patch_settings(updates):
                self._send_json({"ok": False, "message": "设置文件损坏或写入失败，已拒绝覆盖", "status": get_fast_status()}, status=409)
                return
            _bump_seq()
            log_manager.append_event("已更新系统与预警设置")
            self._send_json({"ok": True, "message": "设置已保存", "status": get_fast_status()})
            return

        if path == "/api/v1-gateway/keys":
            name = str(payload.get("name") or "").strip() if isinstance(payload, dict) else ""
            client_id = str(payload.get("client_id") or "").strip() if isinstance(payload, dict) else ""
            try:
                created = api_keys.create_key(v1_gateway._TASK_DB_PATH, name=name, client_id=client_id)
            except ValueError as exc:
                self._send_json({"ok": False, "error": str(exc)}, status=400)
                return
            self._send_json(admin_http_security.redact_created_key(
                {"ok": True, "key": created},
                reveal_secrets=bool(getattr(self, "_admin_reveal_secrets", True)),
            ))
            return

        if path == "/api/v1-gateway/keys/revoke":
            key_id = str(payload.get("id") or "").strip() if isinstance(payload, dict) else ""
            revoked = api_keys.revoke_key(v1_gateway._TASK_DB_PATH, key_id)
            self._send_json({"ok": revoked}, status=200 if revoked else 404)
            return

        if path == "/api/v1-gateway/queue":
            if not isinstance(payload, dict) or not content_type_hdr.lower().startswith("application/json"):
                self._send_json({"ok": False}, status=400)
                return
            try:
                results = v1_gateway.control_queue(payload.get("action"), payload.get("ids"))
            except ValueError as exc:
                self._send_json({"ok": False, "message": str(exc)}, status=400)
                return
            self._send_json({"ok": True, "results": results, "queue": v1_gateway.queue_state()})
            return

        if path == "/api/v1-gateway/tasks/cancel":
            tid = str(payload.get("id") or "").strip()
            ok, msg = v1_gateway.cancel_task(tid)
            self._send_json({"ok": ok, "message": msg, "tasks": v1_gateway.list_tasks()})
            return

        if path == "/api/v1-gateway/stats/reset":
            v1_gateway.reset_stats()
            self._send_json({"ok": True, "message": "统计已清零", "stats": v1_gateway.get_stats()})
            return

        if path == "/api/v1-gateway":
            self._send_json({"ok": True, "gateway": self._gateway_info_payload()})
            return

        if path == "/api/v1-gateway/stats":
            self._send_json({"ok": True, "stats": v1_gateway.get_stats()})
            return

        if path == "/api/v1-gateway/tasks":
            self._send_json({"ok": True, "tasks": v1_gateway.list_tasks(public_base_url=self._trusted_public_base_url())})
            return

        if path == "/api/v1-gateway/lifecycle":
            self._send_json({
                "ok": True,
                "lifecycle": model_health.get_lifecycle_snapshot(),
                "tier_capabilities": account_probe.get_gateway_tier_capabilities(
                    WORKSPACE_DIR,
                    get_api_key=_get_service_api_key,
                ),
            })
            return

        if path == "/api/admin-auth":
            host = self.headers.get("Host", "")
            port = self.server.server_port
            if (host not in {f"127.0.0.1:{port}", f"localhost:{port}"}
                    or self.headers.get("Origin") != f"http://{host}"
                    or self.headers.get_content_type() != "application/json"):
                self._send_json({"ok": False, "message": "仅允许本机控制台修改后台凭据"}, status=403)
                return
            if _settings_corrupt():
                self._send_json({"ok": False, "message": "设置文件损坏或写入失败，已拒绝覆盖"}, status=409)
                return
            def _restart_if_running(sid: str) -> tuple[bool, str]:
                svc = next((s for s in SERVICES if s["id"] == sid), None)
                if not svc:
                    return False, "未知服务"
                if not bool((_RUNTIME_CACHE.get(sid) or {}).get("running")):
                    return True, "未运行，下次启动生效"
                return _restart_service_sync(svc)

            previous_auth = dict(_SETTINGS.get("admin_auth") or {})
            ok, msg, _ = admin_auth.apply_admin_auth_settings(
                WORKSPACE_DIR,
                _SETTINGS,
                payload,
                restart_fn=_restart_if_running,
                proxy_manager=_ADMIN_PROXY,
            )
            if not ok and (_SETTINGS.get("admin_auth") or {}) == previous_auth:
                self._send_json({"ok": False, "message": msg})
                return
            _GROK_SESSIONS.invalidate_all()
            _MUSE_SESSIONS.invalidate_all()
            if not _patch_settings({"admin_auth": dict(_SETTINGS.get("admin_auth") or {})}):
                self._send_json({"ok": False, "message": "设置文件损坏或写入失败，已拒绝覆盖"}, status=409)
                return
            _bump_seq()
            self._send_json({
                "ok": ok,
                "message": msg,
                "state": admin_auth.get_admin_auth_state(WORKSPACE_DIR, _SETTINGS),
                "status": get_fast_status(),
            })
            return

        if path == "/api/account-sync/save":
            ok, msg = _ACCOUNT_SYNC.upsert_account(payload)
            self._send_json({"ok": ok, "message": msg, "state": _ACCOUNT_SYNC.list_state()})
            return

        if path == "/api/account-sync/delete":
            ok, msg = _ACCOUNT_SYNC.delete_account(
                str(payload.get("email") or ""),
                remove_profile=bool(payload.get("remove_profile", False)),
            )
            self._send_json({"ok": ok, "message": msg, "state": _ACCOUNT_SYNC.list_state()})
            return

        if path == "/api/account-sync/login":
            ok, msg = _ACCOUNT_SYNC.open_login_browser(str(payload.get("email") or ""))
            self._send_json({"ok": ok, "message": msg, "state": _ACCOUNT_SYNC.list_state()})
            return

        if path == "/api/account-sync/sync":
            email = str(payload.get("email") or "")
            flag_error = _account_sync_flag_error(payload)
            if flag_error:
                self._send_json({"ok": False, "error": flag_error, "message": flag_error}, status=400)
                return
            only_failed = payload.get("only_failed") is True
            verify_only = payload.get("verify_only") is True
            retry_confirmed = payload.get("retry_confirmed") is True
            http_status = 200
            error = ""
            if only_failed and retry_confirmed and not verify_only:
                ok, msg = _ACCOUNT_SYNC.retry_failed_targets(email, targets=payload.get("targets"))
            elif only_failed:
                # 旧版 only_failed 或显式 verify_only：只核实，绝不隐式导入。
                ok, msg, state_changed = _ACCOUNT_SYNC.verify_only_targets(email, targets=payload.get("targets"))
                if state_changed:
                    http_status = 409
                    error = account_sync.GO_IMPORT_VERIFY_STATE_CHANGED
                    msg = error
                    ok = False
            elif "targets" in payload or payload.get("only_failed") not in (None, False):
                ok, msg = False, "局部重试需要设置 only_failed 为 true"
            else:
                ok, msg = _ACCOUNT_SYNC.sync_account(email, is_auto_heal=False)
            body = {
                "ok": ok,
                "message": msg,
                "state": _ACCOUNT_SYNC.list_state(),
                "status": get_fast_status(),
            }
            if error:
                body["error"] = error
            self._send_json(body, status=http_status)
            return

        if path == "/api/account-sync/sync-all":
            ok, msg = _ACCOUNT_SYNC.sync_all_accounts()
            self._send_json({
                "ok": ok,
                "message": msg,
                "state": _ACCOUNT_SYNC.list_state(),
            })
            return

        if path == "/api/colab/install":
            ok, msg = _COLAB_CLIENT.install_cli()
            if ok:
                _bump_seq()
            self._send_json({"ok": ok, "message": msg, "colab": _COLAB_CLIENT.get_fast_state()})
            return

        if path == "/api/colab/login":
            em = str(payload.get("email") or "")
            ok, msg, auth_url = _COLAB_CLIENT.start_login(email=em)
            self._send_json({"ok": ok, "message": msg, "auth_url": auth_url, "colab": _COLAB_CLIENT.get_fast_state(email=em)})
            return

        if path == "/api/colab/auth-code":
            em = str(payload.get("email") or "")
            ok, msg = _COLAB_CLIENT.submit_auth_code(str(payload.get("code") or ""), email=em)
            self._send_json({"ok": ok, "message": msg, "colab": _COLAB_CLIENT.get_fast_state(email=em)})
            return

        if path == "/api/colab/logout":
            em = str(payload.get("email") or "")
            ok, msg = _COLAB_CLIENT.logout(email=em)
            self._send_json({"ok": ok, "message": msg, "colab": _COLAB_CLIENT.get_fast_state(email=em)})
            return

        if path == "/api/colab/stop-all":
            em = str(payload.get("email") or "")
            ok, msg = _COLAB_CLIENT.stop_all_sessions(email=em)
            self._send_json({"ok": ok, "message": msg, "colab": _COLAB_CLIENT.get_fast_state(email=em)})
            return

        if path == "/api/colab/run":
            res = _COLAB_CLIENT.run_script(
                script_code=str(payload.get("code") or ""),
                gpu=str(payload.get("gpu") or ""),
                timeout=float(payload.get("timeout") or 180.0),
                email=str(payload.get("email") or ""),
            )
            self._send_json(res)
            return

        if path == "/api/v1-gateway/key":
            # action=regenerate 重新生成；默认只返回当前 Key
            if (payload.get("action") or "") == "regenerate":
                _regenerate_v1_api_key()
                msg = "已重新生成聚合网关 API Key，旧 Key 立即失效"
            else:
                _ensure_v1_api_key()
                msg = "已获取当前 API Key"
            self._send_json({"ok": True, "message": msg, "gateway": self._gateway_info_payload()})
            return

        if path == "/api/accounts/inspect":
            ok, msg = deep_inspect_accounts()
            self._send_json({"ok": ok, "message": msg, "status": get_fast_status()})
            return

        if path == "/api/logs/trim":
            cnt, saved = _rotate_logs_if_needed(force_trim=True)
            msg = f"已裁剪 {cnt} 个大日志文件，释放 {saved} MB" if cnt else f"当前日志共 {_TOTAL_LOG_MB} MB，无需裁剪"
            self._send_json({"ok": True, "message": msg, "status": get_fast_status()})
            return

        if path == "/api/test-model":
            self._send_json(run_model_test(payload))
            return

        if path == "/api/health-sweep":
            interval = payload.get("interval_sec")
            ok, msg = _SWEEP_RUNNER.start(
                run_model_test,
                _RUNTIME_CACHE,
                interval_sec=float(interval) if interval is not None else None,
                on_progress=_bump_seq,
            )
            self._send_json({"ok": ok, "message": msg, "sweep": _SWEEP_RUNNER.status()})
            return

        if path == "/api/health-sweep/stop":
            ok, msg = _SWEEP_RUNNER.stop()
            self._send_json({"ok": ok, "message": msg, "sweep": _SWEEP_RUNNER.status()})
            return

        if path == "/api/open":
            target = payload.get("target", "")
            kind = payload.get("kind", "url")
            try:
                if kind == "url" and target:
                    webbrowser.open(target)
                elif kind == "startup_folder":
                    os.startfile(STARTUP_DIR)
                self._send_json({"ok": True})
            except Exception as e:
                self._send_json({"ok": False, "message": str(e)}, status=500)
            return

        if path == "/v1/chat/completions":
            if not self._check_v1_auth():
                return
            self._v1_call(
                lambda: v1_gateway.proxy_chat_completions(
                    payload, SERVICES, _get_service_api_key, runtime_cache=_RUNTIME_CACHE
                ),
                sse=True,
            )
            return

        if path == "/v1/images/generations":
            if not self._check_v1_auth():
                return
            self._v1_call(
                lambda: v1_gateway.images_generations(
                    payload, SERVICES, _get_service_api_key, runtime_cache=_RUNTIME_CACHE
                )
            )
            return

        task_kinds = {"/v1/images/tasks": "image", "/v1/videos": "video", "/v1/audio/tasks": "audio"}
        if path in task_kinds:
            if not self._check_v1_auth():
                return
            priority = self.headers.get("X-Task-Priority", "0")
            request_principal = getattr(self, "_authed_principal", "")
            if not _v1_auth_required():
                request_principal = api_keys.principal_for_anonymous()
            self._v1_call(lambda: v1_gateway.create_task(
                task_kinds[path], payload, SERVICES, _get_service_api_key, runtime_cache=_RUNTIME_CACHE,
                idempotency_key=self.headers.get("Idempotency-Key", "").strip(),
                client=(getattr(self, "_authed_client_id", "") or self.headers.get("X-Client-Id", "").strip()),
                principal=request_principal,
                priority=int(priority) if priority in ("0", "1", "2") else -1,
                routing_strategy=self.headers.get("X-Routing-Strategy", "").strip(),
            ))
            return

        if path == "/v1/audio/speech":
            if not self._check_v1_auth():
                return
            request_principal = getattr(self, "_authed_principal", "")
            if not _v1_auth_required():
                request_principal = api_keys.principal_for_anonymous()
            res = v1_gateway.audio_speech(
                payload,
                SERVICES,
                _get_service_api_key,
                runtime_cache=_RUNTIME_CACHE,
                principal=request_principal,
            )
            if res.get("raw_bytes"):
                raw_b = res["raw_bytes"]
                self.send_response(int(res.get("status", 200)))
                self.send_header("Content-Type", str(res.get("content_type") or "audio/mpeg"))
                self.send_header("Content-Length", str(len(raw_b)))
                self._send_v1_cors_headers(path)
                self.end_headers()
                self.wfile.write(raw_b)
            else:
                self._send_json(res.get("body") or {"error": {"message": "TTS 失败"}}, status=int(res.get("status", 502)))
            return

        if path == "/v1/audio/transcriptions":
            if not self._check_v1_auth():
                return
            audio_bytes = b""
            ctype = str(payload.get("content_type") or "audio/mpeg")
            model_name = str(payload.get("model") or "gemini-transcribe-1")
            prompt_text = str(payload.get("prompt") or "")

            if "multipart/form-data" in content_type_hdr.lower() and raw_bytes:
                try:
                    from email import policy as _email_policy
                    from email.parser import BytesParser as _BytesParser

                    header_blob = f"Content-Type: {content_type_hdr}\r\nMIME-Version: 1.0\r\n\r\n".encode("utf-8")
                    msg = _BytesParser(policy=_email_policy.default).parsebytes(header_blob + raw_bytes)
                    if msg.is_multipart():
                        for part in msg.iter_parts():
                            disp_name = part.get_param("name", header="content-disposition") or ""
                            if disp_name == "file":
                                p_bytes = part.get_payload(decode=True)
                                if isinstance(p_bytes, bytes) and p_bytes:
                                    audio_bytes = p_bytes
                                p_ct = part.get_content_type()
                                if p_ct and p_ct != "application/octet-stream":
                                    ctype = p_ct
                                else:
                                    fn = (part.get_filename() or "").lower()
                                    if fn.endswith(".wav"):
                                        ctype = "audio/wav"
                                    elif fn.endswith(".mp3"):
                                        ctype = "audio/mpeg"
                                    elif fn.endswith(".ogg"):
                                        ctype = "audio/ogg"
                                    elif fn.endswith(".m4a"):
                                        ctype = "audio/mp4"
                                    elif fn.endswith(".webm"):
                                        ctype = "audio/webm"
                            elif disp_name == "model":
                                raw_v = part.get_payload(decode=True)
                                val = (raw_v.decode("utf-8", errors="replace") if isinstance(raw_v, bytes) else str(part.get_content() or "")).strip()
                                if val:
                                    model_name = val
                            elif disp_name == "prompt":
                                raw_v = part.get_payload(decode=True)
                                prompt_text = (raw_v.decode("utf-8", errors="replace") if isinstance(raw_v, bytes) else str(part.get_content() or "")).strip()
                except Exception:
                    audio_bytes = b""
            else:
                raw_b64 = str(payload.get("audio_base64") or payload.get("file") or "").strip()
                if raw_b64:
                    if raw_b64.startswith("data:") and ";base64," in raw_b64:
                        hdr, raw_b64 = raw_b64.split(";base64,", 1)
                        ctype = hdr[5:].split(";", 1)[0].strip() or ctype
                    try:
                        import base64 as _b64
                        audio_bytes = _b64.b64decode(raw_b64)
                    except Exception:
                        audio_bytes = b""
            self._v1_call(
                lambda: v1_gateway.audio_transcriptions(
                    audio_bytes,
                    ctype,
                    model_name,
                    prompt_text,
                    SERVICES,
                    _get_service_api_key,
                    runtime_cache=_RUNTIME_CACHE,
                )
            )
            return

        if path.startswith("/v1/tasks/") and path.endswith("/cancel"):
            if not self._check_v1_auth():
                return
            tid = path[len("/v1/tasks/"):-len("/cancel")].strip("/")
            ok, msg = v1_gateway.cancel_task(tid)
            self._send_json({"ok": ok, "message": msg}, status=200 if ok else 404)
            return

        if path.startswith("/v1/"):
            if not self._check_v1_auth():
                return
            self._send_json(v1_gateway._error_body("not found", "not_found"), status=404)
            return

        self.send_error(404)

    def _v1_call(self, fn, sse: bool = False) -> None:
        try:
            res = fn()
        except v1_gateway.V1Error as e:
            self._send_json(v1_gateway._error_body(e.message), status=e.status)
            return
        if sse and res.get("stream_iter"):
            self._send_sse_stream(res["stream_iter"], res.get("content_type") or "text/event-stream; charset=utf-8")
        elif sse and res.get("sse"):
            self._send_sse(res["sse"])
        else:
            self._send_json(res.get("body"), status=int(res.get("status", 200)))

    def _send_sse_stream(self, stream_iter, content_type: str) -> None:
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self._send_v1_cors_headers(self._request_path())
        self.end_headers()
        try:
            for chunk in stream_iter():
                if chunk:
                    self.wfile.write(chunk)
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_sse(self, sse_lines: list[str]) -> None:
        body = ("\n\n".join(sse_lines) + "\n\n").encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self._send_v1_cors_headers(self._request_path())
        self.end_headers()
        self.wfile.write(body)


# ======================== 窗口图标绑定与托盘常驻 ========================

def _load_tray_image():
    return desktop_shell.load_tray_image(LOGO_PNG_PATH)


def show_main_window(*_args: Any) -> None:
    desktop_shell.show_or_open_window(
        _WEBVIEW_WINDOW,
        f"http://127.0.0.1:{SERVER_PORT}/",
        browser_open=webbrowser.open,
    )


def quit_application(*_args: Any) -> None:
    """彻底退出管家。托盘回调只投递退出，不在本线程同步等待 GUI 销毁。"""
    global _FORCE_EXIT
    _FORCE_EXIT = True
    desktop_shell.prepare_desktop_quit(
        exit_controller=_MANAGER_EXIT,
        lifecycle=_lifecycle(),
        tray_icon=_TRAY_ICON,
        window=_WEBVIEW_WINDOW,
    )
    _MANAGER_EXIT.request_exit(wait=False)


def _start_system_tray() -> None:
    global _TRAY_ICON
    _TRAY_ICON, _ = desktop_shell.start_system_tray(
        app_title=APP_TITLE,
        logo_png_path=LOGO_PNG_PATH,
        on_show=show_main_window,
        on_start_all=_start_all_managed_services,
        on_stop_all=_stop_all_managed_services,
        on_quit=quit_application,
        exit_controller=_MANAGER_EXIT,
        icon_loader=_load_tray_image,
    )


def main() -> None:
    global _WEBVIEW_WINDOW

    worker_only = "--service-only" in sys.argv
    if worker_only:
        with socket.socket() as probe:
            probe.settimeout(1)
            if probe.connect_ex(("127.0.0.1", SERVER_PORT)) == 0:
                return
    else:
        desktop_shell.set_windows_app_user_model_id("prismgate.ai.desktop")
        if desktop_shell.activate_existing_instance(SERVER_PORT):
            return

    v1_gateway.maintain_task_backup()
    v1_gateway.queue_state()
    threading.Thread(target=_background_monitor_loop, daemon=True).start()

    _ADMIN_PROXY.start()

    server = ThreadingHTTPServer(("127.0.0.1", SERVER_PORT), ManagerRequestHandler)
    serve_thread = threading.Thread(
        target=server.serve_forever,
        kwargs={"poll_interval": 0.1},
        daemon=True,
        name="prismgate-http-serve",
    )
    _MANAGER_EXIT.bind_http(server, serve_thread)
    serve_thread.start()

    try:
        if worker_only:
            serve_thread.join()
            return
        _start_system_tray()

        url = f"http://127.0.0.1:{SERVER_PORT}/#plugins"
        start_hidden = "--no-window" in sys.argv

        def _set_window(win: Any) -> None:
            global _WEBVIEW_WINDOW
            _WEBVIEW_WINDOW = win

        def _on_closing():
            return desktop_shell.handle_window_closing(
                window=_WEBVIEW_WINDOW,
                force_exit=_FORCE_EXIT,
                exit_controller=_MANAGER_EXIT,
                lifecycle=_lifecycle(),
                hide_kind=SHUTDOWN_HIDE,
            )

        desktop_shell.run_desktop_window(
            app_title=APP_TITLE,
            url=url,
            js_api=_DESKTOP_BRIDGE,
            logo_ico_path=LOGO_ICO_PATH,
            start_hidden=start_hidden,
            on_closing=_on_closing,
            exit_controller=_MANAGER_EXIT,
            on_window_created=_set_window,
        )
    finally:
        _MANAGER_EXIT.request_exit(wait=True)


if __name__ == "__main__":
    main()
