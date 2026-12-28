# -*- coding: utf-8 -*-
"""Grok 渠道开关：默认仅 Web，Build 需用户显式开启后再同步客户端密钥范围。"""
from __future__ import annotations

import os
from typing import Any

from core import config as gm_config
from core import layout
from core.grok_adapter import (
    CHANNEL_PREFIX,
    DEFAULT_CHANNELS,
    PUBLIC_CHANNELS,
    _normalize_channel,
    enabled_channels,
)

_ALLOWED_CHANNELS = frozenset(PUBLIC_CHANNELS)


def _settings_path() -> str:
    return layout.location(gm_config.APP_DIR, "settings.json")


def _read_settings() -> dict[str, Any]:
    path = _settings_path()
    try:
        from core.settings_store import read_settings_file

        data = read_settings_file(path)
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def _public_channels_only(channels: list[str] | tuple[str, ...]) -> list[str]:
    """对外只保留 Web/Build；Console 与未知渠道一律丢弃。"""
    cleaned: list[str] = []
    for item in channels:
        channel = _normalize_channel(str(item))
        if channel in _ALLOWED_CHANNELS and channel not in cleaned:
            cleaned.append(channel)
    ordered = ["web"]
    if "build" in cleaned:
        ordered.append("build")
    return ordered


def current_channels() -> tuple[str, ...]:
    """读取已启用渠道。历史仅 Console 配置与适配器一致回落 Web，不改写磁盘。"""
    raw = enabled_channels(_read_settings())
    public = [ch for ch in raw if ch in _ALLOWED_CHANNELS]
    if "web" not in public:
        public.insert(0, "web")
    return tuple(public) or DEFAULT_CHANNELS


def managed_build_enabled() -> bool:
    data = _read_settings()
    values = data.get("grok_channels")
    if not isinstance(values, (list, tuple)):
        return False
    return "build" in {_normalize_channel(str(part)) for part in values}


def save_channels(channels: list[str] | tuple[str, ...]) -> tuple[str, ...]:
    cleaned = _public_channels_only(channels)
    path = _settings_path()
    from core.settings_store import SettingsCorruptError, SettingsStore, SettingsWriteError

    store = None
    try:
        import app

        candidate = getattr(app, "_SETTINGS_STORE", None)
        if candidate is not None and os.path.abspath(getattr(candidate, "path", "")) == os.path.abspath(path):
            store = candidate
    except Exception:
        store = None
    if store is None:
        store = SettingsStore(path)
        store.load()
    if store.corrupt:
        raise SettingsCorruptError(f"设置文件损坏，已拒绝覆盖: {path}")
    try:
        saved = store.patch({"grok_channels": list(cleaned)})
    except (SettingsCorruptError, SettingsWriteError):
        raise
    try:
        import app

        app._SETTINGS["grok_channels"] = list(saved.get("grok_channels") or cleaned)
        sync = getattr(app, "_sync_settings_memory", None)
        if callable(sync):
            sync(saved)
    except Exception:
        pass
    return tuple(cleaned)


def enable_build() -> dict[str, Any]:
    channels = list(current_channels())
    if "build" not in channels:
        channels.append("build")
    saved = save_channels(channels)
    return {
        "ok": True,
        "channels": [CHANNEL_PREFIX[ch] for ch in saved if ch in _ALLOWED_CHANNELS],
        "build_enabled": "build" in saved,
    }
