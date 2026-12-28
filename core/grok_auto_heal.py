# -*- coding: utf-8 -*-
"""Grok 同账号自动续登：Web SSO 失效时用该账号自己的独立环境静默重登，并同步 Build。"""
from __future__ import annotations

import json
import os
import threading
import time
from typing import Any, Callable

from core.diagnostics import redact_secrets
from core.grok_accounts import GrokAccounts
from core.grok_web_login import manager, profiles_root

_LOCK = threading.Lock()
_COOLDOWN_SEC = 1800.0
_BACKOFF_SECS = (1800.0, 7200.0, 21600.0)
_POLL_TRIES = 8
_POLL_WAIT = 1.5


def _state_path() -> str:
    return os.path.join(profiles_root(), "heal.json")


def read_heal_records() -> dict[str, dict[str, Any]]:
    """只读读取各 Grok Web 账号的上次自动续登动作记录（绝不代表当前健康态）。"""
    state = _read_state()
    raw = state.get("accounts")
    if not isinstance(raw, dict):
        return {}
    cleaned: dict[str, dict[str, Any]] = {}
    for key, value in raw.items():
        if not isinstance(value, dict):
            continue
        rec = dict(value)
        if "last_heal_message" in rec:
            rec["last_heal_message"] = redact_secrets(str(rec.get("last_heal_message") or ""), max_len=220)
        cleaned[str(key)] = rec
    return cleaned


def _read_state() -> dict[str, Any]:
    path = _state_path()
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, json.JSONDecodeError, UnicodeError):
        return {}
    return data if isinstance(data, dict) else {}


def _write_state(data: dict[str, Any]) -> None:
    os.makedirs(profiles_root(), exist_ok=True)
    path = _state_path()
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(data, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    os.replace(tmp, path)


def heal_if_needed(credentials: Callable[[bool], dict[str, str]] | None) -> dict[str, Any]:
    if not credentials:
        return {"ok": False, "healed": 0}
    login = credentials(True)
    if not login:
        return {"ok": False, "healed": 0}
    if not _LOCK.acquire(blocking=False):
        return {"ok": True, "healed": 0, "busy": True}
    try:
        return _heal(login)
    finally:
        _LOCK.release()


def _heal(login: dict[str, str]) -> dict[str, Any]:
    client = GrokAccounts()
    if not client.dispatch("login", login).get("ok"):
        return {"ok": False, "healed": 0}
    if manager().login_in_progress():
        client.dispatch("logout", {})
        return {"ok": True, "healed": 0, "busy": True}
    listed = client.dispatch("list", {})
    accounts = listed.get("raw_accounts") if listed.get("ok") else []
    healed = 0
    now = time.time()
    state = _read_state()
    stamps = state.get("last_attempt") if isinstance(state.get("last_attempt"), dict) else {}
    records = state.get("accounts") if isinstance(state.get("accounts"), dict) else {}
    changed = False
    for item in accounts or []:
        if not isinstance(item, dict) or item.get("provider") != "web":
            continue
        web_id = str(item.get("id") or "")
        if not web_id:
            continue
        rec = dict(records.get(web_id) or {}) if isinstance(records.get(web_id), dict) else {}
        # 人工停用的账号不触发后台自动续登
        if not bool(item.get("enabled", True)):
            continue
        if not item.get("needs_reauth"):
            # 账号已恢复健康时清零连续失败计数，保留上次动作记录供区分展示
            if str(item.get("status") or "").lower() == "ok" and int(rec.get("consecutive_failures") or 0) > 0:
                rec["consecutive_failures"] = 0
                rec["cooldown_until"] = 0
                records[web_id] = rec
                changed = True
            continue
        if not manager().has_profile(web_id) or manager().browser_open(web_id):
            continue
        cooldown_until = float(rec.get("cooldown_until") or 0)
        last = float(stamps.get(web_id) or 0)
        if (cooldown_until > now) or (cooldown_until <= 0 and now - last < _COOLDOWN_SEC):
            continue
        stamps[web_id] = now
        ok_web, build_ok, msg = _heal_one_detailed(client, web_id)
        if ok_web:
            healed += 1
            rec.update({
                "last_heal_at": int(now),
                "last_heal_status": "ok" if build_ok else "warn",
                "last_heal_outcome": "healed" if build_ok else "web_healed_build_pending",
                "last_heal_message": redact_secrets(msg, max_len=220),
                "last_success_at": int(now),
                "consecutive_failures": 0,
                "cooldown_until": int(now + _COOLDOWN_SEC),
            })
        else:
            fails = int(rec.get("consecutive_failures") or 0) + 1
            backoff = _BACKOFF_SECS[min(fails - 1, len(_BACKOFF_SECS) - 1)]
            rec.update({
                "last_heal_at": int(now),
                "last_heal_status": "err",
                "last_heal_outcome": "failed",
                "last_heal_message": redact_secrets(msg, max_len=220),
                "consecutive_failures": fails,
                "cooldown_until": int(now + backoff),
            })
        records[web_id] = rec
        changed = True
    if changed or stamps != (state.get("last_attempt") or {}):
        state["last_attempt"] = stamps
        state["accounts"] = records
        _write_state(state)
    if healed > 0:
        try:
            from core import account_probe
            from core.model_catalog import invalidate_models_cache

            invalidate_models_cache("grok2api")
            account_probe.invalidate_tier_capabilities_cache()
        except Exception:
            pass
    client.dispatch("logout", {})
    return {"ok": True, "healed": healed}


def _heal_one_detailed(client: GrokAccounts, web_id: str) -> tuple[bool, bool, str]:
    started = manager().start(web_id, headless=True)
    session_id = str(started.get("session_id") or "")
    if not started.get("ok") or not session_id:
        return False, False, str(started.get("error") or "无法启动静默登录浏览器")
    token = ""
    try:
        for _ in range(_POLL_TRIES):
            time.sleep(_POLL_WAIT)
            polled = manager().poll(session_id)
            if polled.get("status") == "captured":
                token = str(polled.get("sso") or "").strip()
                break
            if polled.get("status") == "expired" or not polled.get("ok"):
                break
        if not token:
            return False, False, "静默采集 SSO 超时或会话已失效，需人工重新登录"
        imported = client.dispatch("import", {"provider": "web", "sso": token})
        if not imported.get("ok"):
            return False, False, str(imported.get("error") or "重新导入 Web SSO 失败")
        conv = client._convert_web_to_build(web_id)
        build_ok = bool(isinstance(conv, dict) and conv.get("ok"))
        manager().bind(session_id, web_id)
        if build_ok:
            return True, True, "自动续登 Web 并同步 Build 成功"
        return True, False, str((conv or {}).get("error") or "Web 已续登，但 Build 需人工重新授权")
    finally:
        manager().cancel(session_id)
        token = ""


def _heal_one(client: GrokAccounts, web_id: str) -> bool:
    ok_web, _build_ok, _msg = _heal_one_detailed(client, web_id)
    return ok_web
