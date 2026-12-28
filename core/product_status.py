# -*- coding: utf-8 -*-
"""统一产品状态判定：纯函数、无 IO、无凭证。

按产品独立给出服务在线、手动停用、授权、能力额度、冷却、待确认与是否可调用。
未知不判为健康或可调用。部分能力耗尽或冷却只影响该能力，不影响同产品其他能力，
也不影响其他产品。可调用与告警可以并存。Console 不纳入可调用产品。

本模块只消费调用方提供的合成或已脱敏快照，不探测服务、不读账号库、不触发登录或授权。
现有首页探针、账号托管与路由尚未接入，接入点见 INTEGRATION_POINTS。
"""
from __future__ import annotations

import copy
import hashlib
import time
from typing import Any

from core import account_probe
from core.grok_accounts import _is_channel_ready, _normalize_provider, _public_account
from core.grok_adapter import PAID_CHANNELS, PUBLIC_CHANNELS, _account_evidence, _parse_ts

GOOGLE_PRODUCTS: tuple[str, ...] = (
    "aistudio2api",
    "gemini2api",
    "flow2api",
    "flowmusic2api",
    "vids2api",
)
GROK_PRODUCTS: tuple[str, ...] = ("grok_web", "grok_build")
MUSE_PRODUCTS: tuple[str, ...] = ("muse2api",)
PRODUCTS: tuple[str, ...] = GOOGLE_PRODUCTS + GROK_PRODUCTS + MUSE_PRODUCTS

PRODUCT_FAMILY: dict[str, str] = {
    **{pid: "google" for pid in GOOGLE_PRODUCTS},
    **{pid: "grok" for pid in GROK_PRODUCTS},
    **{pid: "muse" for pid in MUSE_PRODUCTS},
}

PRODUCT_CAPABILITIES: dict[str, tuple[str, ...]] = {
    "aistudio2api": ("chat",),
    "gemini2api": ("chat",),
    "flow2api": ("image", "video"),
    "flowmusic2api": ("music",),
    "vids2api": ("image", "video", "speech"),
    "grok_web": ("chat", "image", "video"),
    "grok_build": ("chat",),
    "muse2api": ("chat", "image", "video"),
}

PRODUCT_SERVICE: dict[str, str] = {
    **{pid: pid for pid in GOOGLE_PRODUCTS},
    "grok_web": "grok2api",
    "grok_build": "grok2api",
    "muse2api": "muse2api",
}

GROK_CHANNEL_PRODUCT = {"web": "grok_web", "build": "grok_build"}

CREDENTIAL_KEYS = frozenset({
    "cookie",
    "cookies",
    "cookie_header",
    "cookies_exp",
    "token",
    "access_token",
    "refresh_token",
    "accesstoken",
    "refreshtoken",
    "password",
    "passwd",
    "secret",
    "authorization",
    "api_key",
    "apikey",
    "sso",
    "storage_state",
    "credential",
    "credentials",
    "proxy",
    "proxy_url",
    "at",
    "st",
    "session",
    "session_token",
    "muse2api_key",
    "email",
})

_VIDS_QUOTA_FIELDS = {
    "image": "quota_image_available",
    "video": "quota_video_available",
    "speech": "quota_speech_available",
}
_AUTH_FAIL_STATES = frozenset({
    "reauth",
    "expired",
    "error",
    "invalid",
    "unauth",
    "failed",
    "session_error",
})
_AUTH_OK_STATES = frozenset({"ready", "ok", "active"})

KNOWN_SURFACE_GAPS: tuple[dict[str, str], ...] = (
    {
        "id": "flow_inactive_as_err",
        "surface": "homepage",
        "detail": "Flow2API/FlowMusic2API 的 is_active=0 现记为 state=err「离线/停用」；统一判定拆成 manually_disabled。",
    },
    {
        "id": "routing_keeps_unknown",
        "surface": "routing",
        "detail": "自动路由对 available_accounts is None 仍保留未知网关；统一判定未知不可调用、不健康。",
    },
    {
        "id": "muse_video_cooldown_homepage_ok",
        "surface": "homepage",
        "detail": "Muse 仅视频冷却时首页 state=ok；统一判定产品仍可调用，但 video 能力不可调用并带告警。",
    },
    {
        "id": "aistudio_model_cooldown_homepage_ok",
        "surface": "homepage",
        "detail": "AIStudio 部分模型 429 冷却时首页仍为 ok；统一判定对应能力冷却并带告警。",
    },
    {
        "id": "vids_partial_quota_account_usable",
        "surface": "routing",
        "detail": "Vids 单模态配额为 0 时账号 usable=True，路由按 category 扣减；统一判定按能力独立。",
    },
    {
        "id": "grok_homepage_channel_aggregate",
        "surface": "homepage",
        "detail": "Grok 首页按启用渠道汇总；统一判定把 Web 与 Build 拆成独立产品。",
    },
    {
        "id": "console_excluded",
        "surface": "all",
        "detail": "Console 现网已拒绝；统一判定继续排除，不进入可调用产品。",
    },
)

INTEGRATION_POINTS: tuple[dict[str, str], ...] = (
    {
        "id": "homepage_account_cache",
        "target": "account_probe.refresh_accounts_once / app._ACCOUNT_CACHE",
        "detail": "首页账号缓存写入统一判定字段，保留现有 state/summary 直至 UI 切换。B2 已写入白名单 product_status。",
    },
    {
        "id": "hosting_live_gateways",
        "target": "account_sync._build_live_gateways / grok_accounts._group_accounts / muse_accounts 列表",
        "detail": "托管页按产品读取 authorized、manually_disabled、pending_confirmation 与 callable。B2 已接入 Google/Grok/Muse 托管列表。",
    },
    {
        "id": "routing_tier_caps",
        "target": "account_probe.get_gateway_tier_capabilities / count_model_accounts",
        "detail": "路由按产品与能力读取 callable；未知保持 None，明确不可调用记 0。B2 已接入 get_gateway_tier_capabilities / count_model_accounts。",
    },
)


def _now(now: float | None) -> float:
    return float(now if now is not None else time.time())


def _as_dict(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if hasattr(raw, "keys"):
        try:
            return {str(k): raw[k] for k in raw.keys()}
        except Exception:
            return {}
    return {}


def _tri_bool(raw: Any) -> bool | None:
    if isinstance(raw, bool):
        return raw
    if raw in (0, 1) and not isinstance(raw, bool):
        return bool(raw)
    return None


def _quota_int(raw: Any) -> int | None:
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, int):
        return raw
    if isinstance(raw, float) and raw.is_integer():
        return int(raw)
    return None


def _text(raw: Any) -> str:
    return str(raw or "").strip()


def _lower(raw: Any) -> str:
    return _text(raw).lower()


def identity_token(row: Any) -> str:
    """生成不可逆账号键。优先 id；邮箱只保留哈希，避免把真实邮箱写入新判定字段。"""
    data = _as_dict(row)
    for key in ("id", "account_id"):
        val = _text(data.get(key))
        if val and "@" not in val:
            return val
    for key in ("email", "label", "name"):
        val = _text(data.get(key)).lower()
        if val and "@" in val:
            return "h:" + hashlib.sha256(val.encode("utf-8")).hexdigest()[:20]
    for key in ("label", "name"):
        val = _text(data.get(key))
        if val and "@" not in val:
            return val
    return ""


def _account_key(row: dict[str, Any]) -> str:
    return identity_token(row)


def _prepare_account_row(account: dict[str, Any] | None) -> dict[str, Any]:
    """脱敏后保留判定所需的非秘密证据，例如 Flow AT 列是否有值。"""
    raw = _as_dict(account)
    at_present: bool | None = None
    if "at" in raw:
        at_present = bool(_text(raw.get("at")))
    row = strip_credentials(raw)
    if at_present is not None:
        row["_at_present"] = at_present
    return row


def _contains_credential_key(payload: Any) -> bool:
    if isinstance(payload, dict):
        for key, value in payload.items():
            if str(key).strip().lower() in CREDENTIAL_KEYS:
                return True
            if _contains_credential_key(value):
                return True
        return False
    if isinstance(payload, (list, tuple)):
        return any(_contains_credential_key(item) for item in payload)
    return False


def strip_credentials(payload: Any) -> Any:
    """递归去掉凭证字段，返回新对象。"""
    if isinstance(payload, dict):
        out: dict[str, Any] = {}
        for key, value in payload.items():
            if str(key).strip().lower() in CREDENTIAL_KEYS:
                continue
            out[str(key)] = strip_credentials(value)
        return out
    if isinstance(payload, list):
        return [strip_credentials(item) for item in payload]
    if isinstance(payload, tuple):
        return tuple(strip_credentials(item) for item in payload)
    return payload


def _empty_capability(name: str) -> dict[str, Any]:
    return {
        "name": name,
        "callable": False,
        "quota": "unknown",
        "quota_remaining": None,
        "cooldown": False,
        "alert": None,
    }


def _capability(
    name: str,
    *,
    callable_: bool,
    quota: str = "ok",
    quota_remaining: int | None = None,
    cooldown: bool = False,
    alert: str | None = None,
) -> dict[str, Any]:
    return {
        "name": name,
        "callable": bool(callable_),
        "quota": quota if quota in ("ok", "exhausted", "unknown") else "unknown",
        "quota_remaining": quota_remaining,
        "cooldown": bool(cooldown),
        "alert": alert,
    }


def _service_view(service: dict[str, Any] | None) -> dict[str, Any]:
    src = _as_dict(service)
    running = src.get("running")
    if running is None and "online" in src:
        running = src.get("online")
    online = _tri_bool(running)
    user_stopped = bool(src.get("user_stopped"))
    pending_raw = src.get("pending")
    pending = bool(pending_raw) if not isinstance(pending_raw, str) else bool(_text(pending_raw))
    if user_stopped:
        online = False
    return {
        "service_online": online,
        "service_manually_stopped": user_stopped,
        "pending_confirmation": pending,
        "pending_action": _text(pending_raw) or None,
    }


def _base_result(product_id: str, account_key: str = "") -> dict[str, Any]:
    caps = {name: _empty_capability(name) for name in PRODUCT_CAPABILITIES.get(product_id, ())}
    return {
        "product_id": product_id,
        "family": PRODUCT_FAMILY.get(product_id, "unknown"),
        "account_key": account_key,
        "service_online": None,
        "service_manually_stopped": False,
        "manually_disabled": False,
        "authorized": None,
        "pending_confirmation": False,
        "callable": False,
        "healthy": False,
        "state": "",
        "reason": "unknown",
        "alerts": [],
        "capabilities": caps,
    }


def _finalize(result: dict[str, Any]) -> dict[str, Any]:
    alerts = [str(item) for item in (result.get("alerts") or []) if str(item).strip()]
    seen: set[str] = set()
    ordered: list[str] = []
    for item in alerts:
        if item not in seen:
            seen.add(item)
            ordered.append(item)
    result["alerts"] = ordered

    caps = result.get("capabilities") or {}
    disabled = bool(result.get("service_manually_stopped") or result.get("manually_disabled"))
    pending = bool(result.get("pending_confirmation"))
    unknown = (
        result.get("service_online") is None
        or (result.get("authorized") is None and not disabled and not pending)
        or (
            result.get("reason") in ("unknown", "unreachable", "unknown_expiry")
            and not disabled
            and not pending
        )
    )
    any_callable = any(bool((caps.get(name) or {}).get("callable")) for name in caps)
    gate_ok = (
        result.get("service_online") is True
        and not result.get("service_manually_stopped")
        and not result.get("manually_disabled")
        and result.get("authorized") is True
        and not result.get("pending_confirmation")
        and not unknown
    )
    result["callable"] = bool(gate_ok and any_callable)
    if not result["callable"]:
        for cap in caps.values():
            if isinstance(cap, dict) and "callable_count" not in cap:
                cap["callable"] = False

    if unknown:
        result["healthy"] = False
        result["callable"] = False
        result["state"] = "unknown"
        for cap in caps.values():
            if isinstance(cap, dict) and "callable_count" not in cap:
                cap["callable"] = False
    elif disabled:
        result["healthy"] = False
        result["callable"] = False
        result["state"] = "disabled"
    elif result.get("service_online") is False:
        result["healthy"] = False
        result["callable"] = False
        result["state"] = "offline"
    elif result.get("pending_confirmation"):
        result["healthy"] = False
        result["callable"] = False
        result["state"] = "pending"
    elif result.get("authorized") is False:
        result["healthy"] = False
        result["callable"] = False
        result["state"] = "err"
    elif result["callable"] and not ordered:
        result["healthy"] = True
        result["state"] = "ok"
        if result.get("reason") in ("", "unknown"):
            result["reason"] = "ok"
    elif result["callable"] and ordered:
        result["healthy"] = False
        result["state"] = "warn"
    else:
        result["healthy"] = False
        result["state"] = "err"

    cleaned = strip_credentials(result)
    if _contains_credential_key(cleaned):
        raise RuntimeError("status result leaked credential fields")
    return cleaned


def _apply_service(result: dict[str, Any], service: dict[str, Any] | None) -> None:
    view = _service_view(service)
    result["service_online"] = view["service_online"]
    result["service_manually_stopped"] = view["service_manually_stopped"]
    if view["pending_confirmation"]:
        result["pending_confirmation"] = True
        result["alerts"].append("service_pending")
        if result.get("reason") in ("", "unknown", "ok"):
            result["reason"] = "pending_confirmation"
    if view["service_online"] is False:
        result["alerts"].append("service_offline" if not view["service_manually_stopped"] else "service_stopped")
        if result.get("reason") in ("", "unknown", "ok"):
            result["reason"] = "service_stopped" if view["service_manually_stopped"] else "service_offline"
    elif view["service_online"] is None:
        result["alerts"].append("service_unknown")
        result["reason"] = "unknown"


def _mark_all_caps(result: dict[str, Any], *, callable_: bool, quota: str = "unknown", alert: str | None = None) -> None:
    for name in list(result["capabilities"]):
        result["capabilities"][name] = _capability(
            name,
            callable_=callable_,
            quota=quota,
            alert=alert,
        )


def _google_ready_auth(enabled: bool | None, state: str, cookie_days: float | None) -> tuple[bool | None, str]:
    if enabled is False:
        return False, "disabled"
    if cookie_days is not None and cookie_days <= 0:
        return False, "cookie_expired"
    if state in _AUTH_FAIL_STATES or (state and state not in _AUTH_OK_STATES):
        return False, "not_ready" if state != "expired" else "expired"
    if enabled is True and state in _AUTH_OK_STATES:
        return True, "ok"
    if enabled is None and not state:
        return None, "unknown"
    if enabled is True and not state:
        return None, "unknown"
    return None, "unknown"


def _judge_aistudio_or_gemini(
    product_id: str,
    row: dict[str, Any],
    *,
    now: float,
    cookie_warn_days: float,
) -> dict[str, Any]:
    result = _base_result(product_id, _account_key(row))
    enabled = _tri_bool(row.get("enabled")) if "enabled" in row else True if row else None
    if "enabled" not in row and row:
        enabled = True
    state = _lower(row.get("state") or row.get("status"))
    cookie_days = row.get("cookie_days")
    try:
        cookie_days_f = float(cookie_days) if cookie_days is not None else None
    except (TypeError, ValueError):
        cookie_days_f = None

    if row.get("unreachable") is True or _lower(row.get("reason")) == "unreachable":
        result["authorized"] = None
        result["reason"] = "unreachable"
        result["state"] = "unknown"
        result["alerts"].append("unreachable")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="unreachable")
        return result

    if enabled is False:
        result["manually_disabled"] = True
        authorized, auth_reason = _google_ready_auth(True, state, cookie_days_f)
        result["authorized"] = authorized
        result["reason"] = "disabled"
        result["state"] = "disabled"
        result["alerts"].append("manually_disabled")
        if authorized is False:
            result["alerts"].append(auth_reason)
        _mark_all_caps(result, callable_=False, quota="unknown", alert="manually_disabled")
        return result

    authorized, auth_reason = _google_ready_auth(enabled, state, cookie_days_f)
    result["authorized"] = authorized
    result["reason"] = auth_reason
    if authorized is not True:
        if authorized is False:
            result["alerts"].append(auth_reason)
            result["state"] = "err"
        else:
            result["alerts"].append("unknown")
            result["state"] = "unknown"
        _mark_all_caps(result, callable_=False, quota="unknown", alert=auth_reason)
        return result

    cooling_models: list[str] = []
    raw_cds = row.get("cooldowns")
    if isinstance(raw_cds, dict):
        for model_name, info in raw_cds.items():
            until = None
            if isinstance(info, dict):
                until = account_probe.parse_iso_ts(info.get("until"))
                if until is None:
                    try:
                        until = float(info.get("until") or 0) or None
                    except (TypeError, ValueError):
                        until = None
            else:
                until = account_probe.parse_iso_ts(info)
            if until is not None and until > now:
                cooling_models.append(str(model_name))

    models_raw = row.get("callable_models")
    if models_raw is None:
        models_raw = row.get("models")
    model_limited = isinstance(models_raw, list)
    models = {str(x).strip().lower() for x in (models_raw or []) if x} if model_limited else set()

    warn_days = max(1.0, float(cookie_warn_days or 0.0))
    expiring = cookie_days_f is not None and cookie_days_f <= warn_days
    if expiring:
        result["alerts"].append("expiring")
        result["reason"] = "expiring"

    chat_callable = True
    chat_alert = "expiring" if expiring else None
    chat_cooldown = False
    if cooling_models:
        result["alerts"].append("model_cooldown")
        if model_limited and models and models.issubset({m.lower() for m in cooling_models}):
            chat_callable = False
            chat_cooldown = True
            chat_alert = "cooldown"
            result["reason"] = "cooldown"
        else:
            chat_alert = chat_alert or "cooldown"
            if result["reason"] == "ok":
                result["reason"] = "cooldown"
    if model_limited and not models:
        chat_callable = False
        result["alerts"].append("no_callable_models")
        result["reason"] = "quota_exhausted"

    result["capabilities"]["chat"] = _capability(
        "chat",
        callable_=chat_callable,
        quota="ok" if chat_callable or cooling_models else "exhausted",
        cooldown=chat_cooldown,
        alert=chat_alert,
    )
    result["cooling_models"] = [str(name).strip().lower() for name in cooling_models if str(name).strip()]
    result["callable_models"] = sorted(models) if model_limited else None
    return result


def _flow_eval_row(row: dict[str, Any]) -> tuple[dict[str, Any], bool]:
    eval_row = dict(row)
    has_at_col = "_at_present" in row
    if has_at_col:
        eval_row["at"] = "present" if row.get("_at_present") else ""
    return eval_row, has_at_col


def _apply_flow_auth(result: dict[str, Any], reason: str) -> None:
    if reason == "unknown_expiry":
        result["authorized"] = None
        result["alerts"].append("unknown_expiry")
    elif reason in ("expired", "missing_at", "banned"):
        result["authorized"] = False
        result["alerts"].append(reason)
    elif reason in ("unknown", "unreachable"):
        result["authorized"] = None
        result["alerts"].append(reason)
    else:
        result["authorized"] = True


def _judge_flow(product_id: str, row: dict[str, Any], *, now: float) -> dict[str, Any]:
    result = _base_result(product_id, _account_key(row))
    if "is_active" not in row:
        result["authorized"] = None
        result["reason"] = "unknown"
        result["state"] = "unknown"
        result["alerts"].append("unknown")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="unknown")
        return result

    eval_row, has_at_col = _flow_eval_row(row)
    inactive = _tri_bool(row.get("is_active")) is False or row.get("is_active") in (0, False)
    auth_row = dict(eval_row)
    if inactive:
        auth_row["is_active"] = 1
    if product_id == "flow2api":
        ev = account_probe.evaluate_flow2api_account(auth_row, now, has_at_col=has_at_col)
    else:
        ev = account_probe.evaluate_flowmusic_account(auth_row, now)
    reason = str(ev.get("reason") or "unknown")
    result["reason"] = reason
    usable = bool(ev.get("usable"))
    healthy = bool(ev.get("healthy"))

    if inactive:
        result["manually_disabled"] = True
        result["reason"] = "inactive"
        _apply_flow_auth(result, reason)
        result["alerts"].append("manually_disabled")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="manually_disabled")
        return result
    if reason == "unknown_expiry":
        result["authorized"] = None
        result["alerts"].append("unknown_expiry")
        result["state"] = "unknown"
        _mark_all_caps(result, callable_=False, quota="unknown", alert="unknown_expiry")
        return result
    if reason in ("expired", "missing_at", "banned"):
        result["authorized"] = False
        result["alerts"].append(reason)
        _mark_all_caps(result, callable_=False, quota="unknown", alert=reason)
        return result

    result["authorized"] = True
    credits = _quota_int(row.get("credits"))
    quota_state = "unknown" if credits is None else ("exhausted" if credits <= 0 else "ok")
    if credits is not None and credits <= 0:
        result["alerts"].append("low_quota")
    if not healthy:
        result["alerts"].append(reason)
    for name in result["capabilities"]:
        result["capabilities"][name] = _capability(
            name,
            callable_=usable,
            quota=quota_state if quota_state != "unknown" else "ok",
            quota_remaining=credits,
            alert=None if healthy else reason,
        )
    if usable and not healthy:
        result["reason"] = reason
    return result


def _judge_vids(row: dict[str, Any]) -> dict[str, Any]:
    result = _base_result("vids2api", _account_key(row))
    is_active = row.get("is_active")
    status = _text(row.get("status"))
    status_low = status.lower()
    pending_flag = bool(row.get("pending_confirmation")) or status_low == "starting"
    if pending_flag:
        result["pending_confirmation"] = True
        result["alerts"].append("pending_confirmation")

    if "is_active" not in row:
        result["authorized"] = None
        result["reason"] = "unknown"
        result["state"] = "unknown"
        result["alerts"].append("unknown")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="unknown")
        return result

    if is_active in (0, False) or _tri_bool(is_active) is False:
        result["manually_disabled"] = True
        result["reason"] = "disabled"
        result["alerts"].append("manually_disabled")
        if not status:
            result["authorized"] = None
        elif account_probe._is_vids_account_healthy(1, status):
            result["authorized"] = True
        elif status_low == "starting":
            result["authorized"] = None
            result["pending_confirmation"] = True
        else:
            result["authorized"] = False
            result["alerts"].append("session_error" if status_low in ("session_error", "error", "expired") else "not_ready")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="manually_disabled")
        return result

    if not status:
        result["authorized"] = None
        result["reason"] = "unknown"
        result["state"] = "unknown"
        result["alerts"].append("unknown")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="unknown")
        return result

    healthy_session = account_probe._is_vids_account_healthy(is_active, status)
    if not healthy_session:
        if status_low == "starting":
            result["authorized"] = None
            result["reason"] = "starting"
            result["pending_confirmation"] = True
            result["state"] = "pending"
            _mark_all_caps(result, callable_=False, quota="unknown", alert="starting")
            return result
        result["authorized"] = False
        result["reason"] = "session_error" if status_low in ("session_error", "error", "expired") else "not_ready"
        result["alerts"].append(result["reason"])
        _mark_all_caps(result, callable_=False, quota="unknown", alert=result["reason"])
        return result

    result["authorized"] = True
    result["reason"] = "ok"
    any_known_quota = False
    all_exhausted = True
    for name, field in _VIDS_QUOTA_FIELDS.items():
        remaining = _quota_int(row.get(field))
        if remaining is None and field.replace("_available", "") in row:
            remaining = _quota_int(row.get(field.replace("_available", "")))
        if remaining is None:
            quota_state = "unknown"
            cap_callable = True
            all_exhausted = False
        else:
            any_known_quota = True
            if remaining > 0:
                quota_state = "ok"
                cap_callable = True
                all_exhausted = False
            else:
                quota_state = "exhausted"
                cap_callable = False
                result["alerts"].append(f"{name}_quota_exhausted")
        result["capabilities"][name] = _capability(
            name,
            callable_=cap_callable,
            quota=quota_state,
            quota_remaining=remaining,
            alert="quota_exhausted" if quota_state == "exhausted" else None,
        )
    if any_known_quota and all_exhausted:
        result["reason"] = "quota_exhausted"
        result["alerts"].append("quota_exhausted")
    return result


def _grok_quota_exhausted(row: dict[str, Any]) -> bool:
    if row.get("quota_exhausted") is True:
        return True
    quota = row.get("quota") if isinstance(row.get("quota"), dict) else {}
    status = _lower(row.get("quota_status") or quota.get("status") or row.get("quota_recovery"))
    return status in {"waitingreset", "waiting_reset", "exhausted", "quota_exhausted"}


def _grok_probing(row: dict[str, Any]) -> bool:
    quota = row.get("quota") if isinstance(row.get("quota"), dict) else {}
    status = _lower(row.get("quota_status") or quota.get("status") or row.get("quota_recovery"))
    return status in {"probing"} or _lower(row.get("status")) == "probing"


def _grok_cooling(row: dict[str, Any], now: float, channel: str = "") -> bool:
    raw = row.get("cooldownUntil") or row.get("cooldown_until")
    if raw in (None, "") and channel:
        raw = row.get(f"{channel}_cooldown_until")
    ts = _parse_ts(raw)
    if ts is not None and ts > now:
        return True
    try:
        until = float(raw or 0)
    except (TypeError, ValueError):
        until = 0.0
    return until > now


def _judge_grok_channel(product_id: str, row: dict[str, Any], *, now: float) -> dict[str, Any]:
    result = _base_result(product_id, _account_key(row))
    provider = _normalize_provider(row.get("provider") or row.get("channel") or product_id.replace("grok_", ""))
    if provider in PAID_CHANNELS or provider == "console" or product_id == "grok_console":
        result["manually_disabled"] = True
        result["authorized"] = False
        result["reason"] = "console_disabled"
        result["state"] = "disabled"
        result["alerts"].append("console_disabled")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="console_disabled")
        return result

    expected = "web" if product_id == "grok_web" else "build"
    if provider and provider != expected:
        result["authorized"] = None
        result["reason"] = "unknown"
        result["alerts"].append("channel_mismatch")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="channel_mismatch")
        return result

    public = None
    raw_for_public = dict(row)
    if "authStatus" not in raw_for_public and "auth_status" in raw_for_public:
        raw_for_public["authStatus"] = raw_for_public.get("auth_status")
    if "cooldownUntil" not in raw_for_public and "cooldown_until" in raw_for_public:
        raw_for_public["cooldownUntil"] = raw_for_public.get("cooldown_until")
    if "id" not in raw_for_public:
        raw_for_public["id"] = _account_key(row) or "anon"
    if "provider" not in raw_for_public:
        raw_for_public["provider"] = expected
    public = _public_account(raw_for_public)

    if "enabled" in row:
        enabled = _tri_bool(row.get("enabled"))
        if enabled is None and row.get("enabled") in (0, 1):
            enabled = bool(row.get("enabled"))
    else:
        enabled = None
    auth_status = _text(row.get("authStatus") or row.get("auth_status") or (public or {}).get("status"))
    needs_reauth = bool(row.get("needs_reauth")) or bool((public or {}).get("needs_reauth"))
    cooling = _grok_cooling(row, now, expected)
    exhausted = _grok_quota_exhausted(row) or bool((public or {}).get("quota_exhausted"))
    probing = _grok_probing(row) or _lower(row.get("quota_status")) == "probing"
    if enabled is False:
        result["manually_disabled"] = True
        result["reason"] = "disabled"
        result["alerts"].append("manually_disabled")
        if needs_reauth or _lower(auth_status) in {
            "reauthrequired", "reauth_required", "expired", "invalid", "revoked", "unauthorized",
        }:
            result["authorized"] = False
            result["alerts"].append("reauth_required")
        elif _lower(auth_status) in ("active", "ok", "ready") or _lower(row.get("status")) in ("ok", "active", "ready"):
            result["authorized"] = True
        else:
            result["authorized"] = None
        _mark_all_caps(result, callable_=False, quota="unknown", alert="manually_disabled")
        return result
    if enabled is None:
        result["authorized"] = None
        result["reason"] = "unknown"
        result["alerts"].append("unknown")
        _mark_all_caps(result, callable_=False, quota="unknown")
        return result
    evidence = _account_evidence(
        enabled=True,
        auth_status=auth_status if auth_status not in ("ok", "cooling", "quota_exhausted", "probing", "unknown") else (
            "active" if _lower(auth_status) in ("ok", "active", "ready") else auth_status
        ),
        cooling=cooling,
        recovery="exhausted" if exhausted else ("probing" if probing else ""),
    )

    if needs_reauth or evidence == "expired" or _lower(auth_status) in {
        "reauthrequired", "reauth_required", "expired", "invalid", "revoked", "unauthorized",
    }:
        result["authorized"] = False
        result["reason"] = "expired"
        result["alerts"].append("reauth_required")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="reauth_required")
        return result

    if probing or bool(row.get("pending_confirmation")):
        result["authorized"] = True if _lower(auth_status) in ("active", "ok", "ready") or (public and public.get("status") == "ok") else None
        result["pending_confirmation"] = True
        result["reason"] = "pending_confirmation"
        result["alerts"].append("quota_probing")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="quota_probing")
        return result

    auth_low = _lower(auth_status)
    status_low = _lower(row.get("status"))
    public_status = _lower((public or {}).get("status"))
    if status_low in ("ok", "active", "ready") or auth_low in ("active", "ok", "ready") or public_status in ("ok", "cooling", "quota_exhausted"):
        result["authorized"] = True
    elif public is not None and public_status == "unknown" and not auth_low and not status_low:
        result["authorized"] = None
        result["reason"] = "unknown"
        result["alerts"].append("unknown")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="unknown")
        return result
    elif not auth_low and public_status not in ("ok", "cooling", "quota_exhausted"):
        # 托管列表可能只给 status=ok
        if public and _is_channel_ready(public):
            result["authorized"] = True
        else:
            result["authorized"] = None
            result["reason"] = "unknown"
            result["alerts"].append("unknown")
            _mark_all_caps(result, callable_=False, quota="unknown", alert="unknown")
            return result
    else:
        result["authorized"] = None
        result["reason"] = "unknown"
        result["alerts"].append("unknown")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="unknown")
        return result

    if cooling:
        result["reason"] = "cooldown"
        result["alerts"].append("cooldown")
        _mark_all_caps(result, callable_=False, quota="ok", alert="cooldown")
        for cap in result["capabilities"].values():
            cap["cooldown"] = True
        return result
    if exhausted:
        result["reason"] = "quota_exhausted"
        result["alerts"].append("quota_exhausted")
        _mark_all_caps(result, callable_=False, quota="exhausted", alert="quota_exhausted")
        return result

    result["reason"] = "ok"
    _mark_all_caps(result, callable_=True, quota="ok")
    return result


def _judge_muse(row: dict[str, Any], *, now: float, expire_warn_days: float) -> dict[str, Any]:
    result = _base_result("muse2api", _account_key(row))
    ev = account_probe.evaluate_muse_account(row, now, expire_warn_days=expire_warn_days)
    reason = str(ev.get("reason") or "unknown")
    result["reason"] = reason
    if reason == "disabled":
        result["manually_disabled"] = True
        auth_row = dict(row)
        auth_row["enabled"] = True
        auth_row["disabled"] = False
        auth_ev = account_probe.evaluate_muse_account(auth_row, now, expire_warn_days=expire_warn_days)
        auth_reason = str(auth_ev.get("reason") or "unknown")
        if auth_reason == "unknown":
            result["authorized"] = None
        elif auth_ev.get("usable"):
            result["authorized"] = True
        else:
            result["authorized"] = False
            result["alerts"].append(auth_reason)
        result["reason"] = "disabled"
        result["alerts"].append("manually_disabled")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="manually_disabled")
        return result
    ka = account_probe.classify_muse_keepalive(
        row,
        health_reason=reason,
        health_usable=bool(ev.get("usable")),
    )
    if reason == "unknown":
        result["authorized"] = None
        result["state"] = "unknown"
        result["alerts"].append("unknown")
        if ka.get("transient_failure"):
            result["alerts"].append("keepalive_unconfirmed")
        _mark_all_caps(result, callable_=False, quota="unknown", alert="unknown")
        return result
    if not ev.get("usable"):
        result["authorized"] = False
        result["alerts"].append(reason)
        if ka.get("needs_reauth"):
            result["alerts"].append("needs_reauth")
        if ka.get("transient_failure"):
            result["alerts"].append("keepalive_unconfirmed")
        _mark_all_caps(result, callable_=False, quota="unknown", alert=reason)
        return result

    result["authorized"] = True
    if reason in ("expiring", "renewal_due"):
        result["alerts"].append(reason)
    if ka.get("transient_failure"):
        result["alerts"].append("keepalive_unconfirmed")
        if result["reason"] == "ok":
            result["reason"] = "keepalive_unconfirmed"
    if ka.get("needs_reauth"):
        result["alerts"].append("needs_reauth")
    video_cooling = bool(ev.get("video_cooling")) or reason == "video_cooldown"
    if video_cooling:
        result["alerts"].append("video_cooldown")
        if result["reason"] == "ok":
            result["reason"] = "video_cooldown"

    for name in ("chat", "image"):
        result["capabilities"][name] = _capability(
            name,
            callable_=True,
            quota="ok",
            alert=reason if reason in ("expiring", "renewal_due") else None,
        )
    result["capabilities"]["video"] = _capability(
        "video",
        callable_=bool(ev.get("video_usable")) and not video_cooling,
        quota="ok",
        cooldown=video_cooling,
        alert="video_cooldown" if video_cooling else (reason if reason in ("expiring", "renewal_due") else None),
    )
    return result


def judge_console(_row: dict[str, Any] | None = None) -> dict[str, Any]:
    """Console 当前禁用：永不判为可调用或健康。"""
    result = _base_result("grok_console", _account_key(_as_dict(_row)))
    result["family"] = "grok"
    result["service_online"] = False
    result["manually_disabled"] = True
    result["authorized"] = False
    result["reason"] = "console_disabled"
    result["state"] = "disabled"
    result["alerts"] = ["console_disabled"]
    result["capabilities"] = {"chat": _capability("chat", callable_=False, quota="unknown", alert="console_disabled")}
    return _finalize(result)


def judge_account(
    product_id: str,
    account: dict[str, Any] | None,
    *,
    service: dict[str, Any] | None = None,
    now: float | None = None,
    cookie_warn_days: float = 0.0,
) -> dict[str, Any]:
    """判定单个产品下的单个账号。输入可为现网原始字段或已脱敏快照。"""
    pid = _text(product_id).lower()
    raw_account = _as_dict(account)
    token = identity_token(raw_account)
    row = _prepare_account_row(account)
    cur = _now(now)
    if pid in ("console", "grok_console") or _normalize_provider(row.get("provider")) == "console":
        judged = judge_console(row)
        if token:
            judged["account_key"] = token
        _apply_service(judged, service if service is not None else {"running": None})
        finalized = _finalize(judged)
        if token:
            finalized["account_key"] = token
        return finalized
    if pid not in PRODUCTS:
        result = _base_result(pid or "unknown", _account_key(row))
        result["reason"] = "unknown"
        result["alerts"].append("unknown_product")
        _apply_service(result, service if service is not None else {"running": None})
        return _finalize(result)

    if pid in ("aistudio2api", "gemini2api"):
        result = _judge_aistudio_or_gemini(pid, row, now=cur, cookie_warn_days=cookie_warn_days)
    elif pid in ("flow2api", "flowmusic2api"):
        result = _judge_flow(pid, row, now=cur)
    elif pid == "vids2api":
        result = _judge_vids(row)
    elif pid in GROK_PRODUCTS:
        result = _judge_grok_channel(pid, row, now=cur)
    elif pid == "muse2api":
        result = _judge_muse(row, now=cur, expire_warn_days=cookie_warn_days or 1.0)
    else:
        result = _base_result(pid, _account_key(row))

    if bool(row.get("pending_confirmation")):
        result["pending_confirmation"] = True
        result["alerts"].append("pending_confirmation")
        if result.get("reason") in ("", "ok", "unknown"):
            result["reason"] = "pending_confirmation"

    if token:
        result["account_key"] = token
    _apply_service(result, service if service is not None else {"running": None})
    finalized = _finalize(result)
    if token:
        finalized["account_key"] = token
    return finalized


def _unprobed_product(product_id: str, service: dict[str, Any] | None) -> dict[str, Any]:
    result = _base_result(product_id)
    _apply_service(result, service if service is not None else {"running": None})
    result["authorized"] = None
    result["reason"] = "unknown"
    result["alerts"].append("accounts_unprobed")
    result["accounts"] = []
    result["account_count"] = 0
    result["callable_count"] = 0
    result["unknown_count"] = 0
    finalized = _finalize(result)
    finalized["accounts"] = []
    finalized["account_count"] = 0
    finalized["callable_count"] = 0
    finalized["unknown_count"] = 0
    return strip_credentials(finalized)


def _aggregate_product(product_id: str, accounts: list[dict[str, Any]], service: dict[str, Any] | None) -> dict[str, Any]:
    judged = list(accounts)
    result = _base_result(product_id)
    _apply_service(result, service if service is not None else {"running": None})
    result["accounts"] = judged
    result["account_count"] = len(judged)
    result["callable_count"] = sum(1 for item in judged if item.get("callable") is True)
    result["unknown_count"] = sum(
        1
        for item in judged
        if not item.get("manually_disabled")
        and not item.get("pending_confirmation")
        and (item.get("state") == "unknown" or item.get("authorized") is None)
    )
    alerts: list[str] = list(result.get("alerts") or [])
    cap_names = PRODUCT_CAPABILITIES.get(product_id, ())
    caps: dict[str, dict[str, Any]] = {}
    for name in cap_names:
        callable_n = 0
        cooldown_n = 0
        exhausted_n = 0
        unknown_n = 0
        for item in judged:
            cap = (item.get("capabilities") or {}).get(name) or {}
            if item.get("callable") and cap.get("callable"):
                callable_n += 1
            if cap.get("cooldown"):
                cooldown_n += 1
            if cap.get("quota") == "exhausted":
                exhausted_n += 1
            if cap.get("quota") == "unknown" and not cap.get("callable"):
                unknown_n += 1
        alert = None
        if cooldown_n:
            alert = "cooldown"
            alerts.append(f"{name}_cooldown")
        if exhausted_n:
            alert = alert or "quota_exhausted"
            alerts.append(f"{name}_quota_exhausted")
        caps[name] = {
            "name": name,
            "callable": callable_n > 0 and result.get("service_online") is True,
            "callable_count": callable_n,
            "cooldown_count": cooldown_n,
            "exhausted_count": exhausted_n,
            "unknown_count": unknown_n,
            "quota": "exhausted" if judged and exhausted_n == len(judged) else ("ok" if callable_n else "unknown"),
            "quota_remaining": None,
            "cooldown": cooldown_n > 0 and callable_n == 0,
            "alert": alert,
        }
    result["capabilities"] = caps
    all_disabled = bool(judged) and all(item.get("manually_disabled") for item in judged)
    for item in judged:
        for item_alert in item.get("alerts") or ():
            alert_text = str(item_alert).strip()
            if not alert_text:
                continue
            if alert_text == "manually_disabled" and not all_disabled:
                continue
            alerts.append(alert_text)
    result["alerts"] = alerts
    result["manually_disabled"] = all_disabled
    result["pending_confirmation"] = bool(result.get("pending_confirmation")) or any(
        item.get("pending_confirmation") for item in judged
    )
    if any(item.get("authorized") is True for item in judged):
        result["authorized"] = True
    elif judged and all(item.get("authorized") is False for item in judged):
        result["authorized"] = False
    elif not judged:
        result["authorized"] = False
        result["reason"] = "empty"
        result["alerts"].append("empty")
    else:
        result["authorized"] = None

    if result["callable_count"] > 0 and result.get("service_online") is True and not result.get("pending_confirmation"):
        result["callable"] = True
        result["reason"] = "ok" if not alerts else (judged[0].get("reason") if judged else "ok")
        # 产品级 reason：有可调用账号时，部分失败只作为告警
        if any(item.get("alerts") for item in judged) or result["callable_count"] < len(judged):
            result["reason"] = "partial" if result["callable_count"] < len(judged) else (
                next((a for a in alerts if a not in ("service_unknown",)), "ok")
            )
    elif not judged:
        result["callable"] = False
        result["reason"] = "empty"
    elif result["unknown_count"] and result["callable_count"] == 0:
        result["callable"] = False
        result["authorized"] = None if result["unknown_count"] == len(judged) else result.get("authorized")
        result["reason"] = "unknown"
        result["state"] = "unknown"
    else:
        result["callable"] = False
        result["reason"] = next((item.get("reason") for item in judged if item.get("reason") not in ("ok", "")), "unavailable")

    # 产品聚合后再走统一收口，但保留 accounts / counts
    accounts_out = result.pop("accounts")
    counts = {
        "account_count": result.pop("account_count"),
        "callable_count": result.pop("callable_count"),
        "unknown_count": result.pop("unknown_count"),
    }
    finalized = _finalize(result)
    finalized.update(counts)
    finalized["accounts"] = accounts_out
    # 聚合后若仍有可调用账号，允许 callable 与 alerts 并存
    if counts["callable_count"] > 0 and finalized.get("service_online") is True and not finalized.get("manually_disabled"):
        if finalized.get("pending_confirmation") and all(item.get("pending_confirmation") for item in accounts_out):
            finalized["callable"] = False
            finalized["healthy"] = False
            finalized["state"] = "pending"
        else:
            finalized["callable"] = True
            if finalized.get("alerts") or counts["callable_count"] < counts["account_count"] or any(
                not item.get("healthy") for item in accounts_out
            ):
                finalized["healthy"] = False
                finalized["state"] = "warn"
            else:
                finalized["healthy"] = True
                finalized["state"] = "ok"
    if finalized.get("authorized") is None or finalized.get("service_online") is None:
        finalized["healthy"] = False
        finalized["callable"] = False if finalized.get("authorized") is None and counts["callable_count"] == 0 else finalized["callable"]
        if counts["unknown_count"] == counts["account_count"] and counts["account_count"] > 0:
            finalized["state"] = "unknown"
            finalized["callable"] = False
            finalized["healthy"] = False
    cleaned = strip_credentials(finalized)
    return cleaned


def judge_product(
    product_id: str,
    snapshot: dict[str, Any] | None,
    *,
    now: float | None = None,
    cookie_warn_days: float = 0.0,
) -> dict[str, Any]:
    """判定单个产品。snapshot 含 service 与 accounts，互不影响其他产品。"""
    snap = _as_dict(snapshot)
    service = snap.get("service") if isinstance(snap.get("service"), dict) else {
        "running": snap.get("running") if "running" in snap else None,
        "user_stopped": snap.get("user_stopped", False),
        "pending": snap.get("pending"),
    }
    if "accounts" not in snap or not isinstance(snap.get("accounts"), list):
        return _unprobed_product(product_id, service)
    rows = snap.get("accounts")
    judged = [
        judge_account(
            product_id,
            row if isinstance(row, dict) else {},
            service=service,
            now=now,
            cookie_warn_days=cookie_warn_days,
        )
        for row in rows
    ]
    return _aggregate_product(product_id, judged, service)


def _grok_rows_for_channel(rows: list[Any], channel: str) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for raw in rows:
        row = _as_dict(raw)
        provider = _normalize_provider(row.get("provider") or row.get("channel"))
        if provider == "console":
            continue
        grouped = any(
            row.get(f"{name}_id") or f"{name}_status" in row or f"{name}_enabled" in row
            for name in ("web", "build")
        )
        if grouped:
            if not (row.get(f"{channel}_id") or f"{channel}_status" in row or f"{channel}_enabled" in row):
                continue
            item = {
                "id": row.get(f"{channel}_id") or row.get("id"),
                "label": row.get("label"),
                "provider": channel,
                "enabled": row.get(f"{channel}_enabled"),
                "status": row.get(f"{channel}_status"),
                "needs_reauth": row.get(f"{channel}_needs_reauth"),
                "cooldown_until": row.get(f"{channel}_cooldown_until"),
                "quota_status": row.get(f"{channel}_quota_status"),
                "quota_exhausted": row.get(f"{channel}_quota_exhausted"),
                "quota_recovery": row.get(f"{channel}_quota_recovery"),
            }
            if item.get("enabled") is None and f"{channel}_enabled" not in row and "enabled" in row:
                item["enabled"] = row.get("enabled")
            out.append(item)
            continue
        if provider == channel:
            item = dict(row)
            item["provider"] = channel
            out.append(item)
    return out


def judge_snapshot(
    snapshot: dict[str, Any] | None,
    *,
    now: float | None = None,
    cookie_warn_days: float = 0.0,
) -> dict[str, Any]:
    """一次判定全部产品。任一产品的输入变化不影响其他产品结果。"""
    snap = copy.deepcopy(_as_dict(snapshot))
    services = snap.get("services") if isinstance(snap.get("services"), dict) else {}
    accounts = snap.get("accounts") if isinstance(snap.get("accounts"), dict) else {}
    products: dict[str, dict[str, Any]] = {}
    for pid in PRODUCTS:
        sid = PRODUCT_SERVICE[pid]
        service = services.get(sid) if isinstance(services.get(sid), dict) else services.get(pid)
        product_snap: dict[str, Any] = {
            "service": service if isinstance(service, dict) else {"running": None},
        }
        if pid in GROK_PRODUCTS:
            raw_rows = None
            if isinstance(accounts.get("grok2api"), list):
                raw_rows = accounts.get("grok2api")
            elif isinstance(accounts.get(pid), list):
                raw_rows = accounts.get(pid)
            if isinstance(raw_rows, list):
                channel = "web" if pid == "grok_web" else "build"
                product_snap["accounts"] = _grok_rows_for_channel(raw_rows, channel)
        elif isinstance(accounts.get(pid), list):
            product_snap["accounts"] = accounts.get(pid)
        products[pid] = judge_product(
            pid,
            product_snap,
            now=now,
            cookie_warn_days=cookie_warn_days,
        )
    payload = {
        "products": products,
        "gaps": [dict(item) for item in KNOWN_SURFACE_GAPS],
        "integration_points": [dict(item) for item in INTEGRATION_POINTS],
    }
    return strip_credentials(payload)


def _public_tri_state(raw: Any) -> bool | None:
    """白名单只保留明确布尔值；缺失或未知保持 None，避免收成 False。"""
    if isinstance(raw, bool):
        return raw
    return None


def project_homepage(product: dict[str, Any]) -> dict[str, Any]:
    """把统一判定投影为首页关心的字段。"""
    src = _as_dict(product)
    return {
        "product_id": src.get("product_id"),
        "state": src.get("state"),
        "reason": src.get("reason"),
        "healthy": _public_tri_state(src.get("healthy")),
        "callable": _public_tri_state(src.get("callable")),
        "alerts": list(src.get("alerts") or []),
        "service_online": src.get("service_online"),
        "callable_count": src.get("callable_count"),
        "account_count": src.get("account_count"),
    }


def project_hosting(product: dict[str, Any]) -> dict[str, Any]:
    """把统一判定投影为托管页关心的字段。"""
    src = _as_dict(product)
    accounts = []
    for item in src.get("accounts") or []:
        if not isinstance(item, dict):
            continue
        accounts.append({
            "account_key": item.get("account_key"),
            "manually_disabled": bool(item.get("manually_disabled")),
            "authorized": item.get("authorized"),
            "pending_confirmation": bool(item.get("pending_confirmation")),
            "callable": _public_tri_state(item.get("callable")),
            "healthy": _public_tri_state(item.get("healthy")),
            "state": item.get("state"),
            "reason": item.get("reason"),
            "alerts": list(item.get("alerts") or []),
        })
    return {
        "product_id": src.get("product_id"),
        "manually_disabled": bool(src.get("manually_disabled")),
        "authorized": src.get("authorized"),
        "pending_confirmation": bool(src.get("pending_confirmation")),
        "callable": _public_tri_state(src.get("callable")),
        "accounts": accounts,
    }


def project_routing(product: dict[str, Any]) -> dict[str, Any]:
    """把统一判定投影为路由关心的可用数。未知返回 None，明确不可用返回 0。"""
    src = _as_dict(product)
    unknown_count = int(src.get("unknown_count") or 0)
    callable_count = int(src.get("callable_count") or 0)
    if src.get("service_online") is False:
        available: int | None = 0
    elif src.get("service_online") is None or (
        callable_count == 0
        and (
            unknown_count > 0
            or src.get("reason") in ("unknown", "unreachable", "unknown_expiry")
        )
    ):
        available = None
    elif src.get("callable") is not True:
        available = 0
    else:
        available = callable_count
    caps = {}
    for name, cap in (src.get("capabilities") or {}).items():
        if not isinstance(cap, dict):
            continue
        if available is None:
            caps[name] = None
        elif src.get("service_online") is False:
            caps[name] = 0
        else:
            caps[name] = int(cap.get("callable_count") or 0)
    return {
        "product_id": src.get("product_id"),
        "available_accounts": available,
        "capability_accounts": caps,
        "unknown": available is None,
    }


_RAW_MARKERS: dict[str, tuple[str, ...]] = {
    "aistudio2api": ("enabled", "callable_models", "models", "cookie_days", "cooldowns", "unreachable"),
    "gemini2api": ("enabled", "models", "cookie_days", "unreachable"),
    "flow2api": ("is_active", "at_expires", "last_st_refresh_result", "ban_reason", "credits", "_at_present"),
    "flowmusic2api": ("is_active", "at_expires", "last_refresh_result", "consecutive_error_count", "credits"),
    "vids2api": ("is_active", "status", "quota_image_available", "quota_video_available", "quota_speech_available"),
    "muse2api": (
        "enabled",
        "disabled",
        "ok",
        "essential_ok",
        "cookie_count",
        "expires_at",
        "has_storage_state",
        "video_cooldown_until",
        "video_cooldown_left",
    ),
    "grok_web": ("provider", "channel", "authStatus", "auth_status", "enabled", "web_status", "web_enabled"),
    "grok_build": ("provider", "channel", "authStatus", "auth_status", "enabled", "build_status", "build_enabled"),
    "grok2api": ("provider", "channel", "authStatus", "auth_status", "enabled", "web_status", "build_status"),
}
_SUMMARY_MARKERS = frozenset({"usable", "healthy", "video_usable", "status_label", "mins_left"})


def is_raw_account_record(product_id: str, row: Any) -> bool:
    """原始网关记录才可用于路由投影；首页 per_account 摘要不能冒充。"""
    data = _as_dict(row)
    if not data:
        return False
    pid = _text(product_id).lower()
    markers = _RAW_MARKERS.get(pid) or ()
    has_raw = any(key in data for key in markers)
    if not has_raw:
        return False
    if _SUMMARY_MARKERS.intersection(data) and "is_active" not in data and "enabled" not in data and "auth_status" not in data and "authStatus" not in data and "ok" not in data:
        return False
    return True


def normalize_vids_category(category: str) -> str:
    cat = _text(category).lower()
    if cat in {"audio", "speech", "tts"}:
        return "speech"
    return cat


def grok_product_for_model(model_id: str) -> str:
    mid = _text(model_id).lower()
    if mid.startswith("console/") or mid == "console" or mid.startswith("grok_console"):
        return "console"
    if mid.startswith("build/") or mid.startswith("grok_build"):
        return "grok_build"
    if mid.startswith("web/") or mid.startswith("grok_web"):
        return "grok_web"
    return ""


def unknown_routing(product_id: str) -> dict[str, Any]:
    caps = {name: None for name in PRODUCT_CAPABILITIES.get(product_id, ())}
    if product_id == "vids2api":
        caps["audio"] = None
    return {
        "product_id": product_id,
        "available_accounts": None,
        "capability_accounts": caps,
        "unknown": True,
        "raw_records": False,
    }


def project_model_account_counts(
    product_id: str,
    raw_rows: list[dict[str, Any]],
    judged_product: dict[str, Any],
    *,
    now: float | None = None,
) -> dict[str, int] | None:
    """按原始记录统计逐模型可用数。冷却模型不计入，未给出模型列表时返回 None。"""
    pid = _text(product_id).lower()
    if pid not in {"aistudio2api", "gemini2api"}:
        return None
    accounts = judged_product.get("accounts") if isinstance(judged_product, dict) else None
    if not isinstance(accounts, list) or len(accounts) != len(raw_rows):
        return None
    counts: dict[str, int] = {}
    saw_model_list = False
    cur = _now(now)
    for raw, judged in zip(raw_rows, accounts):
        if not isinstance(judged, dict) or not judged.get("callable"):
            continue
        models_raw = raw.get("callable_models")
        if models_raw is None:
            models_raw = raw.get("models")
        if not isinstance(models_raw, list):
            continue
        saw_model_list = True
        cooling = {str(name).strip().lower() for name in (judged.get("cooling_models") or []) if str(name).strip()}
        if not cooling and isinstance(raw.get("cooldowns"), dict):
            for model_name, info in raw.get("cooldowns").items():
                until = None
                if isinstance(info, dict):
                    until = account_probe.parse_iso_ts(info.get("until"))
                    if until is None:
                        try:
                            until = float(info.get("until") or 0) or None
                        except (TypeError, ValueError):
                            until = None
                else:
                    until = account_probe.parse_iso_ts(info)
                if until is not None and until > cur:
                    cooling.add(str(model_name).strip().lower())
        for mid in {str(x).strip().lower() for x in models_raw if x}:
            if mid in cooling:
                continue
            counts[mid] = counts.get(mid, 0) + 1
    return counts if saw_model_list else None


def project_routing_from_raw(
    product_id: str,
    raw_accounts: list[Any] | None,
    *,
    service: dict[str, Any] | None = None,
    now: float | None = None,
    cookie_warn_days: float = 0.0,
) -> dict[str, Any]:
    """只接受原始记录生成路由投影。摘要或缺记录时保持未知。"""
    pid = _text(product_id).lower()
    if raw_accounts is None:
        return unknown_routing(pid)
    rows: list[dict[str, Any]] = []
    for raw in raw_accounts:
        data = _as_dict(raw)
        if not is_raw_account_record(pid if pid != "grok2api" else "grok_web", data) and not is_raw_account_record(pid, data):
            return unknown_routing(pid)
        rows.append(data)
    judged = judge_product(
        pid,
        {"service": service if isinstance(service, dict) else {"running": True}, "accounts": rows},
        now=now,
        cookie_warn_days=cookie_warn_days,
    )
    route = project_routing(judged)
    route["raw_records"] = True
    model_counts = project_model_account_counts(pid, rows, judged, now=now)
    if model_counts is not None:
        route["model_account_counts"] = model_counts
        route["model_limited"] = True
    if pid == "vids2api":
        caps = dict(route.get("capability_accounts") or {})
        if "speech" in caps:
            caps["audio"] = caps.get("speech")
        route["capability_accounts"] = caps
        route["quota_account_counts"] = {
            "image": caps.get("image"),
            "video": caps.get("video"),
            "audio": caps.get("speech"),
            "speech": caps.get("speech"),
        }
    if pid == "muse2api":
        caps = route.get("capability_accounts") or {}
        route["video_account_count"] = caps.get("video")
        route["image_account_count"] = caps.get("image")
    return route


_PUBLIC_ACCOUNT_FIELDS = (
    "account_key",
    "manually_disabled",
    "authorized",
    "pending_confirmation",
    "callable",
    "healthy",
    "state",
    "reason",
    "alerts",
    "capabilities",
    "service_online",
    "service_manually_stopped",
)
_PUBLIC_PRODUCT_FIELDS = (
    "product_id",
    "family",
    "state",
    "reason",
    "healthy",
    "callable",
    "callable_count",
    "account_count",
    "unknown_count",
    "authorized",
    "manually_disabled",
    "pending_confirmation",
    "service_online",
    "service_manually_stopped",
    "alerts",
    "capabilities",
)


def whitelist_account_status(item: dict[str, Any] | None) -> dict[str, Any]:
    src = _as_dict(item)
    out = {key: src.get(key) for key in _PUBLIC_ACCOUNT_FIELDS}
    out["alerts"] = list(src.get("alerts") or [])
    out["capabilities"] = copy.deepcopy(src.get("capabilities") or {})
    out["manually_disabled"] = bool(src.get("manually_disabled"))
    out["pending_confirmation"] = bool(src.get("pending_confirmation"))
    out["callable"] = _public_tri_state(src.get("callable"))
    out["healthy"] = _public_tri_state(src.get("healthy"))
    return strip_credentials(out)


def public_product_status(judged: dict[str, Any] | None) -> dict[str, Any]:
    """首页/托管/路由共用的白名单结构化判定。"""
    src = _as_dict(judged)
    accounts = [
        whitelist_account_status(item)
        for item in (src.get("accounts") or [])
        if isinstance(item, dict)
    ]
    out = {key: src.get(key) for key in _PUBLIC_PRODUCT_FIELDS}
    out["alerts"] = list(src.get("alerts") or [])
    out["capabilities"] = copy.deepcopy(src.get("capabilities") or {})
    out["accounts"] = accounts
    out["homepage"] = project_homepage(src)
    out["hosting"] = project_hosting(src)
    route = project_routing(src)
    if src.get("product_id") == "vids2api":
        caps = dict(route.get("capability_accounts") or {})
        if "speech" in caps:
            caps["audio"] = caps.get("speech")
        route["capability_accounts"] = caps
        route["quota_account_counts"] = {
            "image": caps.get("image"),
            "video": caps.get("video"),
            "audio": caps.get("speech"),
            "speech": caps.get("speech"),
        }
    out["routing"] = route
    out["raw_records"] = True
    return strip_credentials(out)


def judge_from_raw_records(
    product_id: str,
    raw_accounts: list[Any] | None,
    *,
    service: dict[str, Any] | None = None,
    now: float | None = None,
    cookie_warn_days: float = 0.0,
) -> dict[str, Any]:
    """只接受同轮原始记录。摘要或缺记录时返回未知白名单判定。"""
    pid = _text(product_id).lower()
    svc = service if isinstance(service, dict) else {"running": None}
    if raw_accounts is None:
        judged = _unprobed_product(pid, svc)
        out = public_product_status(judged)
        out["raw_records"] = False
        return out
    rows: list[dict[str, Any]] = []
    marker_id = pid if pid != "grok2api" else "grok_web"
    for raw in raw_accounts:
        data = _as_dict(raw)
        if not is_raw_account_record(marker_id, data) and not is_raw_account_record(pid, data):
            judged = _unprobed_product(pid, svc)
            out = public_product_status(judged)
            out["raw_records"] = False
            out["reason"] = "unknown"
            return out
        rows.append(data)
    judged = judge_product(
        pid,
        {"service": svc, "accounts": rows},
        now=now,
        cookie_warn_days=cookie_warn_days,
    )
    return public_product_status(judged)


def judge_grok_channels_from_raw(
    raw_accounts: list[Any] | None,
    *,
    service: dict[str, Any] | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Grok 首页缓存：Web/Build 分开判定，Console 排除。"""
    svc = service if isinstance(service, dict) else {"running": None}
    if raw_accounts is None:
        web = judge_from_raw_records("grok_web", None, service=svc, now=now)
        build = judge_from_raw_records("grok_build", None, service=svc, now=now)
    else:
        rows = [_as_dict(item) for item in raw_accounts]
        if rows and not all(
            is_raw_account_record("grok2api", row) or is_raw_account_record("grok_web", row) or is_raw_account_record("grok_build", row)
            for row in rows
        ):
            web = judge_from_raw_records("grok_web", None, service=svc, now=now)
            build = judge_from_raw_records("grok_build", None, service=svc, now=now)
        else:
            web = judge_from_raw_records("grok_web", _grok_rows_for_channel(rows, "web"), service=svc, now=now)
            build = judge_from_raw_records("grok_build", _grok_rows_for_channel(rows, "build"), service=svc, now=now)
    callable_n = 0
    unknown = False
    for item in (web, build):
        routing = item.get("routing") or {}
        avail = routing.get("available_accounts")
        if avail is None:
            unknown = True
        else:
            callable_n += int(avail or 0)
    return {
        "product_id": "grok2api",
        "family": "grok",
        "products": {"grok_web": web, "grok_build": build},
        "callable_count": None if unknown and callable_n == 0 else callable_n,
        "routing": {
            "available_accounts": None if unknown and callable_n == 0 else callable_n,
            "channels": {
                "web": (web.get("routing") or {}),
                "build": (build.get("routing") or {}),
            },
            "unknown": bool(unknown and callable_n == 0),
        },
        "raw_records": bool(web.get("raw_records") and build.get("raw_records")),
    }


def overlay_runtime_status(
    status: dict[str, Any] | None,
    *,
    running: bool | None,
    user_stopped: bool = False,
    pending: Any = None,
) -> dict[str, Any]:
    """热路径只根据内存中的运行/停用/待确认标志重投影，不读盘、不探测。"""
    src = copy.deepcopy(_as_dict(status))
    if not src:
        return {}
    pending_flag = bool(pending) if not isinstance(pending, str) else bool(_text(pending))
    online: bool | None
    if user_stopped:
        online = False
    elif running is None:
        online = src.get("service_online") if isinstance(src.get("service_online"), bool) else None
    else:
        online = bool(running)

    def _apply(item: dict[str, Any]) -> dict[str, Any]:
        item["service_online"] = online
        item["service_manually_stopped"] = bool(user_stopped)
        if pending_flag:
            item["pending_confirmation"] = True
            alerts = list(item.get("alerts") or [])
            if "service_pending" not in alerts:
                alerts.append("service_pending")
            item["alerts"] = alerts
        if online is False or user_stopped or pending_flag:
            item["callable"] = False
            item["healthy"] = False
            item["callable_count"] = 0
            caps = item.get("capabilities") if isinstance(item.get("capabilities"), dict) else {}
            for cap in caps.values():
                if isinstance(cap, dict):
                    cap["callable"] = False
                    if "callable_count" in cap:
                        cap["callable_count"] = 0
            item["capabilities"] = caps
            if user_stopped:
                item["state"] = "disabled"
            elif pending_flag:
                item["state"] = "pending"
            elif online is False:
                item["state"] = "offline"
        accounts_out = []
        for raw_acc in item.get("accounts") or []:
            if not isinstance(raw_acc, dict):
                continue
            acc = copy.deepcopy(raw_acc)
            acc["service_online"] = online
            acc["service_manually_stopped"] = bool(user_stopped)
            if pending_flag:
                acc["pending_confirmation"] = True
                acc_alerts = list(acc.get("alerts") or [])
                if "service_pending" not in acc_alerts:
                    acc_alerts.append("service_pending")
                acc["alerts"] = acc_alerts
            if online is False or user_stopped or pending_flag:
                acc["callable"] = False
                acc["healthy"] = False
                acc_caps = acc.get("capabilities") if isinstance(acc.get("capabilities"), dict) else {}
                for cap in acc_caps.values():
                    if isinstance(cap, dict):
                        cap["callable"] = False
                acc["capabilities"] = acc_caps
                if acc.get("manually_disabled"):
                    acc["state"] = "disabled"
                elif pending_flag:
                    acc["state"] = "pending"
                elif user_stopped:
                    acc["state"] = "disabled"
                elif online is False:
                    acc["state"] = "offline"
            accounts_out.append(acc)
        if "accounts" in item or accounts_out:
            item["accounts"] = accounts_out
        item["homepage"] = project_homepage(item)
        item["hosting"] = project_hosting(item)
        item["routing"] = project_routing(item)
        return item

    if isinstance(src.get("products"), dict):
        products = {}
        callable_n = 0
        unknown = False
        for pid, item in src["products"].items():
            if isinstance(item, dict):
                products[pid] = _apply(item)
                avail = (products[pid].get("routing") or {}).get("available_accounts")
                if avail is None:
                    unknown = True
                else:
                    callable_n += int(avail or 0)
        src["products"] = products
        src["callable_count"] = None if unknown and callable_n == 0 else callable_n
        src["routing"] = {
            "available_accounts": None if unknown and callable_n == 0 else callable_n,
            "channels": {
                "web": ((products.get("grok_web") or {}).get("routing") or {}),
                "build": ((products.get("grok_build") or {}).get("routing") or {}),
            },
            "unknown": bool(unknown and callable_n == 0),
        }
        return strip_credentials(src)
    return strip_credentials(_apply(src))


def surfaces_consistent(product: dict[str, Any]) -> bool:
    """首页 / 托管 / 路由对同一产品的可调用结论保持一致。"""
    home = project_homepage(product)
    host = project_hosting(product)
    route = project_routing(product)
    if bool(home.get("callable")) != bool(host.get("callable")):
        return False
    if home.get("callable"):
        return route.get("available_accounts") not in (0, None) or int(product.get("callable_count") or 0) > 0
    if route.get("unknown"):
        return home.get("state") == "unknown" or home.get("service_online") is None
    return route.get("available_accounts") in (0, None)
