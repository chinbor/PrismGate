from __future__ import annotations

import glob
import http.client
import json
import os
import re
import sqlite3
import time
from collections.abc import Callable
from datetime import UTC, datetime
from typing import Any

from core.config import gateway_path


def _http_get_json(port: int, path: str, headers: dict[str, str] | None = None, timeout: float = 3.0) -> dict[str, Any]:
    conn = http.client.HTTPConnection("127.0.0.1", int(port), timeout=timeout)
    try:
        conn.request("GET", path, headers=headers or {})
        resp = conn.getresponse()
        if resp.status >= 400:
            raise RuntimeError(f"HTTP {resp.status}")
        return json.loads(resp.read().decode("utf-8", "replace"))
    finally:
        conn.close()


def parse_iso_ts(val: Any) -> float | None:
    if not val:
        return None
    s = str(val).strip()
    if not s:
        return None
    try:
        s_clean = re.sub(r"\s*\+0000\s*UTC$", "+00:00", s)
        if s_clean.endswith("Z"):
            s_clean = s_clean[:-1] + "+00:00"
        s_clean = re.sub(r"\.(\d{6})\d+", r".\1", s_clean)
        dt = datetime.fromisoformat(s_clean)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=UTC)
        return dt.timestamp()
    except Exception:
        return None


def min_cookie_days_left(storage_path: str) -> float | None:
    if not os.path.isfile(storage_path):
        return None
    try:
        with open(storage_path, encoding="utf-8", errors="ignore") as f:
            d = json.load(f)
        cookies = d.get("cookies") if isinstance(d, dict) else d
        if not isinstance(cookies, list):
            return None
        now = time.time()
        key_names = {"SID", "__Secure-1PSID", "__Secure-3PSID", "LSID", "__Host-GAPS"}
        exps = [
            float(c.get("expires", 0))
            for c in cookies
            if isinstance(c, dict)
            and (c.get("name") in key_names)
            and float(c.get("expires") or 0) > 0
        ]
        if not exps:
            exps = [
                float(c.get("expires", 0))
                for c in cookies
                if isinstance(c, dict) and float(c.get("expires") or 0) > 0
            ]
        if not exps:
            return None
        return round((min(exps) - now) / 86400.0, 1)
    except Exception:
        return None


_TIER_CAPS_LOCK = __import__("threading").Lock()
_TIER_CAPS_CACHE: tuple[float, dict[str, dict[str, Any]]] = (0.0, {})
_TIER_CAPS_TTL = 60.0


def invalidate_tier_capabilities_cache() -> None:
    """清空各网关可用账号与订阅能力缓存（账号变更或同步完成后立即生效）。"""
    global _TIER_CAPS_CACHE
    with _TIER_CAPS_LOCK:
        _TIER_CAPS_CACHE = (0.0, {})


def _get_google_tier_map(workspace_dir: str = "") -> dict[str, str]:
    """聚合 AIStudio2API / FlowMusic2API / Gemini2API 中各 Google 账号的真实订阅等级。

    注意：Gemini2API(8007) 目前对普通账号也可能返回 pro，因此以 AIStudio2API(2048) 的
    benefit_tier 与 FlowMusic2API 数据库的 subscription_tier 作为权威源，8007 仅作兜底。
    """
    tier_map: dict[str, str] = {}

    # 1. 权威源 A: AIStudio2API (2048) benefit_tier
    try:
        api_data = _http_get_json(2048, "/api/accounts", timeout=1.8)
        api_accs = api_data.get("accounts") if isinstance(api_data, dict) else (api_data if isinstance(api_data, list) else [])
        for a in api_accs or []:
            if not isinstance(a, dict):
                continue
            em = str(a.get("label") or a.get("email") or "").strip().lower()
            t = _normalize_tier_label(a.get("benefit_tier") or a.get("tier"))
            if em and t:
                tier_map[em] = t
    except Exception:
        pass

    # 2. 权威源 B: FlowMusic2API 数据库 subscription_tier（可补充 AIStudio 把 Plus 计为 Free 的情况）
    if workspace_dir:
        fm_db = gateway_path(workspace_dir, "FlowMusic2API", "data", "flowmusic2api.db")
        if os.path.isfile(fm_db):
            try:
                conn = sqlite3.connect(fm_db, timeout=2.0)
                try:
                    for em_raw, st_raw in conn.execute("SELECT email, subscription_tier FROM accounts WHERE is_active = 1").fetchall():
                        em = str(em_raw or "").strip().lower()
                        t = _normalize_tier_label(st_raw)
                        if not em or not t:
                            continue
                        cur = tier_map.get(em)
                        if not cur or (cur in ("Free", "Starter") and t in ("Plus", "Pro", "Ultra")):
                            tier_map[em] = t
                finally:
                    conn.close()
            except Exception:
                pass

    # 3. 兜底源: Gemini2API (8007)
    try:
        api_data = _http_get_json(8007, "/api/accounts", timeout=1.8)
        api_accs = api_data.get("accounts") if isinstance(api_data, dict) else (api_data if isinstance(api_data, list) else [])
        for a in api_accs or []:
            if not isinstance(a, dict):
                continue
            em = str(a.get("email") or a.get("label") or "").strip().lower()
            t = _normalize_tier_label(a.get("tier") or a.get("benefit_tier"))
            if em and t and em not in tier_map:
                tier_map[em] = t
    except Exception:
        pass

    return tier_map


_FLOW_CONFIRMED_HIGH_PAYGATE_TIERS = {
    "PAYGATE_TIER_TWO",
    "PAYGATE_TIER_TIER1P5",
}
_FLOW_PAYGATE_RANK = {
    "PAYGATE_TIER_NOT_PAID": 0,
    "PAYGATE_TIER_ONE": 1,
    "PAYGATE_TIER_TIER1P5": 2,
    "PAYGATE_TIER_TWO": 3,
}


def _tier_to_flow_paygate(tier_label: str) -> str:
    lbl = _normalize_tier_label(tier_label)
    if lbl == "Ultra":
        return "PAYGATE_TIER_TWO"
    if lbl in ("Pro", "Plus"):
        return "PAYGATE_TIER_ONE"
    return "PAYGATE_TIER_NOT_PAID"


def sync_flow2api_paygate_tiers(workspace_dir: str, google_tiers: dict[str, str] | None = None) -> int:
    """将探测到的真实 Google 订阅等级同步写回 Flow2API tokens.user_paygate_tier，避免 Free 号误标为 Plus，同时保留已确认的 Ultra/TIER1P5 高等级。"""
    if not workspace_dir:
        return 0
    tmap = google_tiers if google_tiers is not None else _get_google_tier_map(workspace_dir)
    if not tmap:
        return 0
    db_path = gateway_path(workspace_dir, "Flow2API", "data", "flow.db")
    if not os.path.isfile(db_path):
        return 0
    changed = 0
    try:
        conn = sqlite3.connect(db_path, timeout=3.0)
        try:
            rows = conn.execute("SELECT id, email, user_paygate_tier FROM tokens").fetchall()
            updates: list[tuple[str, int]] = []
            for tid, em_raw, cur_pg in rows:
                em = str(em_raw or "").strip().lower()
                if em not in tmap:
                    continue
                cur_clean = str(cur_pg or "").strip().upper()
                target_pg = _tier_to_flow_paygate(tmap[em])
                # 对齐 Flow2API PR #221：已确认的 Ultra / TIER1P5 不被较低探测等级覆盖降级
                if cur_clean in _FLOW_CONFIRMED_HIGH_PAYGATE_TIERS and (
                    _FLOW_PAYGATE_RANK.get(target_pg, 0) < _FLOW_PAYGATE_RANK.get(cur_clean, 0)
                ):
                    continue
                if cur_clean != target_pg:
                    updates.append((target_pg, int(tid)))
            if updates:
                conn.executemany("UPDATE tokens SET user_paygate_tier = ? WHERE id = ?", updates)
                conn.commit()
                changed = len(updates)
        finally:
            conn.close()
    except Exception:
        return 0
    return changed


_VIDS_HEALTHY_STATUSES = {"ready"}
_MUSE_BAD_STATUSES = {"expired", "error", "invalid", "reauth", "unauth", "disabled", "failed"}
_MUSE_OK_STATUSES = {"ok", "active", "ready"}


# 仅收录 Flow2API / FlowMusic2API 生产端实际写入的成功结果。
# 空字符串表示尚无刷新记录，不视为失败；未知字符串一律按异常处理，避免任意 *_success 误放行。
FLOW2API_REFRESH_SUCCESS_RESULTS = frozenset({"success", "ok"})
FLOWMUSIC_REFRESH_SUCCESS_RESULTS = frozenset({
    "success",
    "ok",
    "supabase_jwt_refresh_success",
    "supabase_refresh_use_provider_token_directly",
    "provider_refresh_token_google_refresh_and_flow_bearer_success",
    "supabase_refresh_and_flow_bearer_success",
    "provider_refresh_token_google_refresh_success",
    "cookie_supabase_jwt_success",
    "cookie_protocol_flow_bearer_success",
    "provider_token_flow_bearer_success",
    "pkce_token_exchange_success",
})
def _is_refresh_result_bad(val: Any, allowed: frozenset[str] | None = None) -> bool:
    """严格判定刷新结果是否异常：只接受空值和对应网关的明确成功枚举。"""
    s = str(val or "").strip().lower()
    if not s:
        return False
    return s not in (allowed or FLOWMUSIC_REFRESH_SUCCESS_RESULTS)


# 自动续期只处理有证据的明确失效；临期可用、配额耗尽、未知和手动停用一律排除。
_AUTO_HEAL_REASONS = frozenset({
    "expired",
    "missing_at",
    "refresh_failed",
    "consecutive_errors",
    "session_error",
    "cookie_expired",
    "not_ready",
    "relogin",
})
_NON_HEAL_REASONS = frozenset({
    "ok",
    "expiring",
    "quota",
    "quota_exhausted",
    "low_quota",
    "unknown",
    "unknown_expiry",
    "unreachable",
    "inactive",
    "disabled",
    "banned",
    "starting",
})


def is_auto_heal_candidate(entry: dict[str, Any] | None) -> bool:
    """判断单账号探测结果是否构成自动续期证据。"""
    if not isinstance(entry, dict):
        return False
    reason = str(entry.get("reason") or "").strip().lower()
    state = str(entry.get("state") or "").strip().lower()
    label = str(entry.get("label") or "").strip()
    if reason in _NON_HEAL_REASONS:
        return False
    if state in ("ok", "unknown", "offline", "missing"):
        return False
    if entry.get("usable") is True and reason in ("", "expiring"):
        return False
    if reason in _AUTO_HEAL_REASONS:
        return True
    if state == "err":
        if any(tok in label for tok in ("停用", "离线", "封禁", "限流")):
            return False
        return True
    return False


def collect_heal_emails(per_account: dict[str, Any] | None) -> list[str]:
    emails: list[str] = []
    for email, entry in (per_account or {}).items():
        em = str(email or "").strip().lower()
        if em and is_auto_heal_candidate(entry if isinstance(entry, dict) else None):
            emails.append(em)
    return sorted(set(emails))


def _is_vids_account_healthy(is_active: Any, status: Any) -> bool:
    """对齐 Vids2API 原生选号契约：仅认 is_active=1 且 status='ready'。"""
    if int(is_active or 0) != 1:
        return False
    st = str(status or "").strip().lower()
    return st in _VIDS_HEALTHY_STATUSES


def evaluate_flow2api_account(
    row: dict[str, Any] | sqlite3.Row,
    now: float | None = None,
    *,
    has_at_col: bool = False,
) -> dict[str, Any]:
    """统一评估单个 Flow2API 账号健康态，供首页探针、能力统计与托管跳过共用。"""
    cur = float(now if now is not None else time.time())
    keys = row.keys() if hasattr(row, "keys") else ()
    is_active = bool(row["is_active"]) if "is_active" in keys else False
    ban_reason = str(row["ban_reason"] or "").strip() if "ban_reason" in keys else ""
    ref_res = str(row["last_st_refresh_result"] or "").strip() if "last_st_refresh_result" in keys else ""
    raw_exp = row["at_expires"] if "at_expires" in keys else None
    at_val = str(row["at"] or "").strip() if ("at" in keys) else None

    if not is_active:
        return {"state": "err", "label": "离线/停用", "healthy": False, "usable": False, "mins_left": None, "reason": "inactive"}
    if ban_reason:
        return {"state": "err", "label": "封禁/限流", "healthy": False, "usable": False, "mins_left": None, "reason": "banned"}
    if (has_at_col or at_val is not None) and not at_val:
        return {"state": "err", "label": "AT缺失", "healthy": False, "usable": False, "mins_left": None, "reason": "missing_at"}

    ts = parse_iso_ts(raw_exp)
    if ts is None:
        return {"state": "warn", "label": "过期时间未知", "healthy": False, "usable": False, "mins_left": None, "reason": "unknown_expiry"}
    secs_left = ts - cur
    mins_left = int(secs_left / 60)
    if secs_left <= 0:
        return {"state": "err", "label": "AT已过期", "healthy": False, "usable": False, "mins_left": mins_left, "reason": "expired"}
    if _is_refresh_result_bad(ref_res, FLOW2API_REFRESH_SUCCESS_RESULTS):
        return {"state": "warn", "label": "续期异常", "healthy": False, "usable": True, "mins_left": mins_left, "reason": "refresh_failed"}
    if secs_left <= 60:
        return {"state": "warn", "label": "AT即将过期", "healthy": False, "usable": True, "mins_left": mins_left, "reason": "expiring"}
    return {"state": "ok", "label": f"AT剩{mins_left}m", "healthy": True, "usable": True, "mins_left": mins_left, "reason": "ok"}


def evaluate_flowmusic_account(
    row: dict[str, Any] | sqlite3.Row,
    now: float | None = None,
) -> dict[str, Any]:
    """统一评估单个 FlowMusic2API 账号健康态，供首页探针、能力统计与托管跳过共用。"""
    cur = float(now if now is not None else time.time())
    keys = row.keys() if hasattr(row, "keys") else ()
    is_active = bool(row["is_active"]) if "is_active" in keys else False
    raw_exp = row["at_expires"] if "at_expires" in keys else None
    ref_res = str(row["last_refresh_result"] or "").strip() if "last_refresh_result" in keys else ""
    try:
        err_cnt = int(row["consecutive_error_count"] or 0) if "consecutive_error_count" in keys else 0
    except (TypeError, ValueError):
        err_cnt = 0

    if not is_active:
        return {"state": "err", "label": "离线/停用", "healthy": False, "usable": False, "mins_left": None, "reason": "inactive"}
    ts = parse_iso_ts(raw_exp)
    if ts is None:
        return {"state": "warn", "label": "过期时间未知", "healthy": False, "usable": False, "mins_left": None, "reason": "unknown_expiry"}
    secs_left = ts - cur
    mins_left = int(secs_left / 60)
    if secs_left <= 0:
        return {"state": "err", "label": "AT已过期", "healthy": False, "usable": False, "mins_left": mins_left, "reason": "expired"}
    if err_cnt >= 3:
        return {"state": "warn", "label": f"连续异常({err_cnt})", "healthy": False, "usable": True, "mins_left": mins_left, "reason": "consecutive_errors"}
    if _is_refresh_result_bad(ref_res, FLOWMUSIC_REFRESH_SUCCESS_RESULTS):
        return {"state": "warn", "label": "续期异常", "healthy": False, "usable": True, "mins_left": mins_left, "reason": "refresh_failed"}
    if secs_left <= 60:
        return {"state": "warn", "label": "AT即将过期", "healthy": False, "usable": True, "mins_left": mins_left, "reason": "expiring"}
    return {"state": "ok", "label": f"AT剩{mins_left}m", "healthy": True, "usable": True, "mins_left": mins_left, "reason": "ok"}


def evaluate_muse_account(
    acc: dict[str, Any],
    now: float | None = None,
    *,
    storage_days: float | None = None,
    expire_warn_days: float = 1.0,
) -> dict[str, Any]:
    """统一评估单个 Muse2API 账号健康态（兼容新版 /admin/status 与旧版字段），不以全局状态覆盖单号。"""
    cur = float(now if now is not None else time.time())
    warn_days = max(1.0, float(expire_warn_days or 0.0))
    if acc.get("disabled") is True or acc.get("enabled") is False:
        return {
            "state": "err",
            "label": "已停用",
            "healthy": False,
            "usable": False,
            "video_usable": False,
            "days_left": None,
            "reason": "disabled",
        }

    st = str(acc.get("status") or "").strip().lower()
    if st in _MUSE_BAD_STATUSES:
        lbl = "登录已过期" if st == "expired" else f"异常({st})"
        return {
            "state": "err",
            "label": lbl,
            "healthy": False,
            "usable": False,
            "video_usable": False,
            "days_left": None,
            "reason": st,
        }
    if acc.get("has_storage_state") is False:
        return {
            "state": "err",
            "label": "缺少登录态",
            "healthy": False,
            "usable": False,
            "video_usable": False,
            "days_left": None,
            "reason": "missing_storage_state",
        }
    if acc.get("ok") is False:
        return {
            "state": "err",
            "label": "会话校验失败",
            "healthy": False,
            "usable": False,
            "video_usable": False,
            "days_left": None,
            "reason": "probe_failed",
        }
    if acc.get("essential_ok") is False:
        return {
            "state": "err",
            "label": "缺少核心Cookie",
            "healthy": False,
            "usable": False,
            "video_usable": False,
            "days_left": None,
            "reason": "missing_essential_cookies",
        }
    if "cookie_count" in acc:
        try:
            if int(acc.get("cookie_count") or 0) <= 0:
                return {
                    "state": "err",
                    "label": "无有效Cookie",
                    "healthy": False,
                    "usable": False,
                    "video_usable": False,
                    "days_left": None,
                    "reason": "empty_cookies",
                }
        except (TypeError, ValueError):
            pass

    days_left: float | None = None
    exp_raw = acc.get("expires_at")
    if isinstance(exp_raw, (int, float)) and float(exp_raw) > 0:
        days_left = round((float(exp_raw) - cur) / 86400.0, 1)
    elif storage_days is not None:
        days_left = round(float(storage_days), 1)

    if days_left is not None and days_left <= 0:
        return {
            "state": "err",
            "label": "登录已过期",
            "healthy": False,
            "usable": False,
            "video_usable": False,
            "days_left": days_left,
            "reason": "expired",
        }

    try:
        v_cd_until = float(acc.get("video_cooldown_until") or 0)
    except (TypeError, ValueError):
        v_cd_until = 0.0
    try:
        v_cd_left = float(acc.get("video_cooldown_left") or 0)
    except (TypeError, ValueError):
        v_cd_left = 0.0
    video_cooling = (v_cd_until > cur) or (v_cd_left > 0)

    has_positive_evidence = (
        acc.get("ok") is True
        or acc.get("essential_ok") is True
        or st in _MUSE_OK_STATUSES
        or (days_left is not None and days_left > 0)
        or acc.get("has_storage_state") is True
    )
    if not has_positive_evidence:
        return {
            "state": "unknown",
            "label": "状态未知",
            "healthy": False,
            "usable": False,
            "video_usable": False,
            "days_left": days_left,
            "reason": "unknown",
        }

    if days_left is not None and days_left < warn_days:
        return {
            "state": "warn",
            "label": f"即将过期(剩{days_left:.1f}天)",
            "healthy": False,
            "usable": True,
            "video_usable": not video_cooling,
            "days_left": days_left,
            "video_cooling": video_cooling,
            "reason": "expiring",
        }
    if acc.get("one_tap_due"):
        return {
            "state": "warn",
            "label": "待续期",
            "healthy": False,
            "usable": True,
            "video_usable": not video_cooling,
            "days_left": days_left,
            "video_cooling": video_cooling,
            "reason": "renewal_due",
        }
    if video_cooling:
        day_txt = f"剩{int(days_left)}天 · " if (days_left is not None and days_left >= 1) else ""
        return {
            "state": "warn",
            "label": f"{day_txt}视频冷却中",
            "healthy": True,
            "usable": True,
            "video_usable": False,
            "days_left": days_left,
            "video_cooling": True,
            "reason": "video_cooldown",
        }
    lbl = f"剩{int(days_left)}天" if (days_left is not None and days_left >= 1) else "就绪"
    return {
        "state": "ok",
        "label": lbl,
        "healthy": True,
        "usable": True,
        "video_usable": True,
        "days_left": days_left,
        "video_cooling": False,
        "reason": "ok",
    }


_MUSE_KEEPALIVE_STATUSES = frozenset({"ok", "warn", "err", "busy", "skipped"})
_MUSE_REAUTH_REASONS = frozenset({
    "expired",
    "probe_failed",
    "missing_storage_state",
    "missing_essential_cookies",
    "empty_cookies",
    "reauth",
    "invalid",
    "unauth",
    "failed",
    "session_error",
})
_MUSE_KEEPALIVE_KIND = {
    "ok": "success",
    "warn": "transient",
    "err": "reauth",
    "busy": "busy",
    "skipped": "skipped",
}


def _muse_unix_sec(val: Any) -> int | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        fval = float(val)
        if fval > 0:
            return int(fval)
        return None
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return None
        try:
            fval = float(s)
            if fval > 0:
                return int(fval)
        except ValueError:
            parsed = parse_iso_ts(s)
            if parsed is not None and parsed > 0:
                return int(parsed)
    return None


def resolve_muse_keepalive_action(
    acc: dict[str, Any],
    *,
    tracked: tuple[int, str] | None = None,
) -> tuple[int | None, str | None, int | None]:
    """解析最近保活动作。返回 (上次成功保活秒, 最近动作状态, 最近动作秒)。

    last_keepalive_at 语义保持不变：只表示上次成功保活。失败/忙碌/跳过不覆盖它。
    """
    raw_ka_at = _muse_unix_sec(acc.get("last_keepalive_at")) or _muse_unix_sec(acc.get("last_keepalive"))
    raw_checked_at = _muse_unix_sec(acc.get("checked_at"))
    raw_status = str(acc.get("last_keepalive_status") or "").strip().lower()
    if raw_status not in _MUSE_KEEPALIVE_STATUSES:
        raw_status = ""
    note = str(acc.get("note") or "")

    if tracked is not None:
        rec_at, rec_status = tracked
        rec_status = str(rec_status or "").strip().lower()
        if rec_status not in _MUSE_KEEPALIVE_STATUSES:
            rec_status = ""
        if rec_status:
            if raw_ka_at is not None and raw_ka_at > rec_at:
                if acc.get("ok") is False and raw_checked_at is not None and raw_checked_at > raw_ka_at:
                    return raw_ka_at, "err", raw_checked_at
                return raw_ka_at, "ok", raw_ka_at
            if (
                acc.get("ok") is True
                and rec_status in ("err", "warn")
                and raw_checked_at is not None
                and raw_checked_at > rec_at
            ):
                return raw_ka_at, "ok", raw_checked_at
            if rec_status == "ok":
                success_at = max(raw_ka_at or 0, rec_at) or None
                return success_at, "ok", rec_at
            return raw_ka_at, rec_status, rec_at

    if raw_status:
        action_at = raw_checked_at or raw_ka_at
        return raw_ka_at, raw_status, action_at
    if "保活认证失败" in note and (raw_ka_at is None or (raw_checked_at is not None and raw_checked_at >= raw_ka_at)):
        return raw_ka_at, "err", raw_checked_at or raw_ka_at
    if "保活未确认" in note and (raw_ka_at is None or (raw_checked_at is not None and raw_checked_at >= raw_ka_at)):
        return raw_ka_at, "warn", raw_checked_at or raw_ka_at
    if raw_ka_at is not None:
        return raw_ka_at, ("err" if acc.get("ok") is False else "ok"), raw_checked_at or raw_ka_at
    return None, None, raw_checked_at


def classify_muse_keepalive(
    acc: dict[str, Any],
    *,
    health_reason: str = "",
    health_usable: bool | None = None,
    tracked: tuple[int, str] | None = None,
) -> dict[str, Any]:
    """区分当前健康、最近保活动作、临时网络失败与明确需人工重新授权。"""
    success_at, status, action_at = resolve_muse_keepalive_action(acc, tracked=tracked)
    reason = str(health_reason or "").strip().lower()
    disabled = reason == "disabled" or acc.get("disabled") is True or acc.get("enabled") is False
    needs_reauth = (not disabled) and (
        reason in _MUSE_REAUTH_REASONS
        or (status == "err" and health_usable is False)
        or (status == "err" and acc.get("ok") is False)
    )
    transient = (not disabled) and (not needs_reauth) and status == "warn"
    kind = _MUSE_KEEPALIVE_KIND.get(status or "", "none")
    if needs_reauth and kind in ("none", "success"):
        kind = "reauth"
    return {
        "last_keepalive_at": success_at,
        "last_keepalive_status": status,
        "last_keepalive_action_at": action_at,
        "keepalive_kind": kind,
        "needs_reauth": bool(needs_reauth),
        "transient_failure": bool(transient),
    }


def load_muse_keepalive_snapshot(workspace_dir: str) -> dict[str, tuple[int, str]]:
    """读取 PrismGate 脱敏保活快照。缺失或损坏时返回空，绝不读取账号凭据文件。"""
    if not workspace_dir:
        return {}
    path = os.path.join(workspace_dir, "data", "cache", "muse-keepalive.json")
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, encoding="utf-8") as handle:
            parsed = json.load(handle)
    except (OSError, ValueError, UnicodeError):
        return {}
    rows = parsed.get("accounts") if isinstance(parsed, dict) else None
    if not isinstance(rows, dict):
        return {}
    out: dict[str, tuple[int, str]] = {}
    for aid, rec in rows.items():
        key = str(aid or "").strip()
        if not key or not isinstance(rec, dict):
            continue
        status = str(rec.get("status") or "").strip().lower()
        at_ts = _muse_unix_sec(rec.get("at"))
        if status not in _MUSE_KEEPALIVE_STATUSES or status == "busy" or at_ts is None:
            continue
        out[key] = (at_ts, status)
    return out


def infer_flow2api_min_tier(model_id: str) -> str:
    """对齐 Flow2API src/core/account_tiers.py，从模型名推断最低订阅等级（free/pro/ultra/tier1p5）。"""
    low = str(model_id or "").strip().lower()
    if not low:
        return "free"
    if low.endswith("-8k") or low.endswith("_8k"):
        return "tier1p5"
    if low.endswith("-4k") or low.endswith("_4k") or "_ultra" in low:
        return "ultra"
    if (
        low.endswith("_1080p")
        or low in {"gemini-flow-svg", "gemini-flow-layers"}
        or ("omni" in low and any(f"{sec}s" in low for sec in (11, 12, 13, 14, 15)))
    ):
        return "pro"
    return "free"


def _product_status_mod():
    """延迟导入，避免 account_probe 与 product_status 循环依赖。"""
    from core import product_status

    return product_status


def _account_row_dict(row: Any) -> dict[str, Any]:
    if isinstance(row, dict):
        return dict(row)
    if hasattr(row, "keys"):
        try:
            return {str(k): row[k] for k in row.keys()}
        except Exception:
            return {}
    return {}


def _unknown_product_routing(product_id: str) -> dict[str, Any]:
    return _product_status_mod().unknown_routing(product_id)


def _overlay_product_routing(
    item: dict[str, Any],
    product_id: str,
    raw_accounts: list[Any] | None,
    *,
    now: float,
    cookie_warn_days: float = 0.0,
) -> dict[str, Any]:
    """把已收集的原始账号记录投影进 tier cap，不发起新的探测。"""
    ps = _product_status_mod()
    if raw_accounts is None:
        item["product_routing"] = ps.unknown_routing(product_id)
        return item
    item["product_routing"] = ps.project_routing_from_raw(
        product_id,
        raw_accounts,
        service={"running": True},
        now=now,
        cookie_warn_days=cookie_warn_days,
    )
    return item


def _enrich_google_chat_rows(
    rows: list[Any],
    *,
    workspace_dir: str,
    gateway_folder: str,
    now: float,
) -> list[dict[str, Any]]:
    """给 AIStudio/Gemini 原始账号补本地 cookie_days 与 runtime cooldowns，不访问网关。"""
    out: list[dict[str, Any]] = []
    auth_dir = gateway_path(workspace_dir, gateway_folder, "auth") if workspace_dir else ""
    days_map: dict[str, float] = {}
    cooldown_map: dict[str, dict[str, Any]] = {}
    if auth_dir and os.path.isdir(auth_dir):
        try:
            entries = os.listdir(auth_dir)
        except OSError:
            entries = []
        for fn in entries:
            sub = os.path.join(auth_dir, fn)
            if not os.path.isdir(sub):
                continue
            key = fn.strip().lower()
            days = min_cookie_days_left(os.path.join(sub, "storage-state.json"))
            if days is not None:
                days_map[key] = days
            rt_file = os.path.join(sub, "runtime-state.json")
            if os.path.isfile(rt_file):
                try:
                    with open(rt_file, encoding="utf-8") as rf:
                        rtd = json.load(rf)
                    cds = rtd.get("cooldowns") if isinstance(rtd, dict) else None
                    if isinstance(cds, dict):
                        cooldown_map[key] = cds
                except Exception:
                    pass
    for raw in rows:
        item = _account_row_dict(raw)
        if not item:
            continue
        em = str(item.get("email") or item.get("label") or "").strip().lower()
        alt = re.sub(r"[^a-z0-9]+", "-", em).strip("-") if em else ""
        if "cookie_days" not in item:
            if em and em in days_map:
                item["cookie_days"] = days_map[em]
            elif alt and alt in days_map:
                item["cookie_days"] = days_map[alt]
        if "cooldowns" not in item:
            if em and em in cooldown_map:
                item["cooldowns"] = cooldown_map[em]
            elif alt and alt in cooldown_map:
                item["cooldowns"] = cooldown_map[alt]
        out.append(item)
    return out


def _load_grok_raw_accounts(workspace_dir: str) -> list[dict[str, Any]] | None:
    """只读本地 Grok SQLite 原始渠道行。库不存在时返回 None，表示未探测。"""
    try:
        from core.grok_adapter import grok_db_path, PROVIDER_CHANNEL
    except Exception:
        return None
    path = grok_db_path(workspace_dir)
    if not path or not os.path.isfile(path):
        return None
    conn: sqlite3.Connection | None = None
    try:
        uri = os.path.abspath(path)
        conn = sqlite3.connect(uri, timeout=2.0)
        conn.row_factory = sqlite3.Row
        tables = {str(r[0]) for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "provider_accounts" not in tables:
            return None
        recovery: dict[int, str] = {}
        if "account_quota_recovery" in tables:
            for row in conn.execute("SELECT account_id, status FROM account_quota_recovery"):
                recovery[int(row["account_id"])] = str(row["status"] or "")
        out: list[dict[str, Any]] = []
        for row in conn.execute(
            "SELECT id, provider, enabled, auth_status, cooldown_until FROM provider_accounts"
        ):
            provider = str(row["provider"] or "")
            channel = PROVIDER_CHANNEL.get(provider, "")
            if channel == "console" or provider.endswith("console"):
                continue
            acc_id = int(row["id"])
            item = {
                "id": str(acc_id),
                "provider": provider,
                "enabled": row["enabled"],
                "auth_status": row["auth_status"],
                "cooldown_until": row["cooldown_until"],
            }
            rec = recovery.get(acc_id) or ""
            if rec:
                item["quota_recovery"] = rec
            out.append(item)
        return out
    except (OSError, sqlite3.Error, ValueError, TypeError):
        return None
    finally:
        if conn is not None:
            conn.close()


def _count_from_product_routing(
    service_id: str,
    model_id: str,
    gw_cap: dict[str, Any],
    category: str,
    requires_pro: bool,
    requires_ultra: bool,
) -> int | None | object:
    """若 cap 含统一路由投影则给出可用数；否则返回哨兵让旧逻辑接手。"""
    route = gw_cap.get("product_routing")
    if not isinstance(route, dict):
        return _NO_PRODUCT_ROUTING
    ps = _product_status_mod()
    mid_low = str(model_id or "").strip().lower()

    if service_id == "grok2api":
        product = ps.grok_product_for_model(model_id)
        if product == "console":
            return 0
        channels = route.get("channels") if isinstance(route.get("channels"), dict) else {}
        if not product:
            per_model = gw_cap.get("model_account_counts")
            if isinstance(per_model, dict):
                return int(per_model[mid_low]) if mid_low in per_model else 0
            return None if route.get("unknown") else int(route.get("available_accounts") or 0)
        channel_route = channels.get("web" if product == "grok_web" else "build")
        if not isinstance(channel_route, dict):
            if route.get("unknown"):
                return None
            channel_route = route
        if channel_route.get("unknown") or channel_route.get("available_accounts") is None:
            return None
        channel_avail = int(channel_route.get("available_accounts") or 0)
        if channel_avail <= 0:
            return 0
        per_model = gw_cap.get("model_account_counts")
        if isinstance(per_model, dict):
            if mid_low in per_model:
                return min(channel_avail, int(per_model[mid_low]))
            return 0
        return channel_avail

    if route.get("unknown") or route.get("available_accounts") is None:
        if service_id == "vids2api":
            cat = ps.normalize_vids_category(category)
            caps = route.get("capability_accounts") if isinstance(route.get("capability_accounts"), dict) else {}
            if cat in caps and caps.get(cat) is None:
                return None
        return None

    available = int(route.get("available_accounts") or 0)
    if available <= 0 and service_id not in {"vids2api", "muse2api"}:
        return 0

    if service_id in {"aistudio2api", "gemini2api"}:
        model_counts = route.get("model_account_counts")
        if isinstance(model_counts, dict):
            if mid_low in model_counts:
                return min(available, int(model_counts[mid_low])) if available > 0 else 0
            if route.get("model_limited"):
                return 0
        return available if available > 0 else 0

    if service_id == "vids2api":
        cat = ps.normalize_vids_category(category)
        quota = route.get("quota_account_counts") if isinstance(route.get("quota_account_counts"), dict) else {}
        caps = route.get("capability_accounts") if isinstance(route.get("capability_accounts"), dict) else {}
        if cat in quota:
            val = quota.get(cat)
            return None if val is None else int(val)
        if cat in caps:
            val = caps.get(cat)
            return None if val is None else int(val)
        return available if available > 0 else 0

    if service_id == "muse2api":
        cat = str(category or "").strip().lower()
        if cat == "video":
            video_cnt = route.get("video_account_count")
            if video_cnt is None:
                caps = route.get("capability_accounts") if isinstance(route.get("capability_accounts"), dict) else {}
                video_cnt = caps.get("video")
            return None if video_cnt is None else int(video_cnt)
        return available if available > 0 else 0

    # Flow 等仍走等级过滤，但不得超过统一判定的可调用上限。
    total = gw_cap.get("account_count")
    total_i = int(total) if isinstance(total, int) else None
    if service_id == "flow2api":
        min_tier = infer_flow2api_min_tier(mid_low)
        if min_tier == "tier1p5":
            tier_cnt = int(gw_cap.get("tier1p5_account_count") or 0)
        elif min_tier == "ultra" or requires_ultra:
            tier_cnt = int(gw_cap.get("ultra_account_count") or 0)
        elif min_tier == "pro" or requires_pro:
            tier_cnt = int(gw_cap.get("paid_account_count") or 0)
        else:
            tier_cnt = total_i if total_i is not None else available
        return min(available, tier_cnt)
    if requires_ultra and isinstance(gw_cap.get("ultra_account_count"), int):
        return min(available, int(gw_cap["ultra_account_count"]))
    if requires_pro and isinstance(gw_cap.get("paid_account_count"), int):
        return min(available, int(gw_cap["paid_account_count"]))
    return available


_NO_PRODUCT_ROUTING = object()


def count_model_accounts(
    service_id: str,
    model_id: str,
    gw_cap: dict[str, Any] | None,
    category: str = "",
    requires_pro: bool = False,
    requires_ultra: bool = False,
) -> int | None:
    """计算某个 (service, model) 在当前在线账号池里真正可用的账号数，而非粗略返回网关总数。

    返回值契约：
    - int >= 1: 明确可用的账号数
    - 0: 明确零可用（网关已探测到账号池，当前无可用账号）
    - None: 未知或无需账号网关
    """
    if not isinstance(gw_cap, dict) or not gw_cap:
        return None
    routed = _count_from_product_routing(
        service_id, model_id, gw_cap, category, requires_pro, requires_ultra
    )
    if routed is not _NO_PRODUCT_ROUTING:
        return routed  # type: ignore[return-value]
    total = gw_cap.get("account_count")
    total_i = int(total) if isinstance(total, int) else None
    mid_low = str(model_id or "").strip().lower()
    per_model = gw_cap.get("model_account_counts")
    if isinstance(per_model, dict) and mid_low in per_model:
        cnt = int(per_model[mid_low])
        if total_i is not None and total_i == 0:
            return 0
        return cnt
    if service_id == "grok2api" and isinstance(per_model, dict):
        return 0
    if total_i == 0:
        return 0

    if service_id == "flow2api":
        min_tier = infer_flow2api_min_tier(mid_low)
        if min_tier == "tier1p5":
            return int(gw_cap.get("tier1p5_account_count") or 0)
        if min_tier == "ultra" or requires_ultra:
            return int(gw_cap.get("ultra_account_count") or 0)
        if min_tier == "pro" or requires_pro:
            return int(gw_cap.get("paid_account_count") or 0)
        return total_i

    if service_id == "vids2api":
        healthy = int(gw_cap.get("account_count") or 0)
        quota_counts = gw_cap.get("quota_account_counts")
        cat = str(category or "").strip().lower()
        if cat in {"speech", "tts"}:
            cat = "audio"
        if isinstance(quota_counts, dict) and cat in quota_counts:
            return min(healthy, int(quota_counts[cat] or 0))
        return healthy

    if service_id == "muse2api":
        cat = str(category or "").strip().lower()
        if cat == "video" and isinstance(gw_cap.get("video_account_count"), int):
            v_cnt = int(gw_cap["video_account_count"])
            return min(total_i, v_cnt) if total_i is not None else v_cnt
        return total_i

    if requires_ultra and isinstance(gw_cap.get("ultra_account_count"), int):
        return int(gw_cap["ultra_account_count"])
    if requires_pro and isinstance(gw_cap.get("paid_account_count"), int):
        return int(gw_cap["paid_account_count"])
    return total_i


def get_gateway_tier_capabilities(
    workspace_dir: str = "",
    force_refresh: bool = False,
    get_api_key: Callable[[str], str] | None = None,
) -> dict[str, dict[str, Any]]:
    """返回各网关当前在线账号的订阅能力、单模型可用数与积分/配额摘要（带 60s 缓存）。"""
    global _TIER_CAPS_CACHE
    now = time.monotonic()
    with _TIER_CAPS_LOCK:
        ts, cached = _TIER_CAPS_CACHE
        if not force_refresh and cached and (now - ts) < _TIER_CAPS_TTL:
            return cached

    tmap = _get_google_tier_map(workspace_dir)
    caps: dict[str, dict[str, Any]] = {}
    raw_accounts: dict[str, list[Any] | None] = {
        "aistudio2api": None,
        "gemini2api": None,
        "flow2api": None,
        "flowmusic2api": None,
        "vids2api": None,
        "muse2api": None,
        "grok2api": None,
    }

    now_wall = time.time()

    def _summarize(tiers: list[str], total_count: int | None = None) -> dict[str, Any]:
        norm = [_normalize_tier_label(t) for t in tiers if _normalize_tier_label(t)]
        acc_cnt = int(total_count) if total_count is not None else len(tiers)
        ultra_cnt = sum(1 for t in norm if t == "Ultra")
        paid_cnt = sum(1 for t in norm if t in ("Ultra", "Pro", "Plus"))
        has_ultra = ultra_cnt > 0
        has_pro = paid_cnt > 0
        return {
            "has_paid": has_pro,
            "has_pro": has_pro,
            "has_ultra": has_ultra,
            "tiers": sorted(set(norm)),
            "account_count": acc_cnt,
            "paid_account_count": paid_cnt,
            "ultra_account_count": ultra_cnt,
            "free_account_count": max(0, acc_cnt - paid_cnt),
        }

    # AIStudio2API（使用 callable_models 精确统计每个模型的可用账号数；全挂时明确写入 0）
    try:
        ais = _http_get_json(2048, "/api/accounts", timeout=1.5)
        accs = ais.get("accounts") if isinstance(ais, dict) else (ais if isinstance(ais, list) else [])
        raw_accounts["aistudio2api"] = [a for a in (accs or []) if isinstance(a, dict)]
        ais_tiers: list[str] = []
        ais_model_counts: dict[str, int] = {}
        auth_dir = gateway_path(workspace_dir, "AIStudio2API", "auth") if workspace_dir else ""
        for a in (accs or []):
            if not (isinstance(a, dict) and a.get("enabled", True) and str(a.get("state") or "").strip().lower() == "ready"):
                continue
            em = str(a.get("label") or a.get("email") or "").strip().lower()
            if auth_dir and em:
                d_acc = min_cookie_days_left(os.path.join(auth_dir, em, "storage-state.json"))
                if d_acc is not None and d_acc <= 0:
                    continue
            ais_tiers.append(tmap.get(em) or a.get("benefit_tier") or a.get("tier") or "")
            raw_models = a.get("callable_models")
            if raw_models is None:
                raw_models = a.get("models")
            if isinstance(raw_models, list):
                for mid in {str(x).strip().lower() for x in raw_models if x}:
                    ais_model_counts[mid] = ais_model_counts.get(mid, 0) + 1
        item = _summarize(ais_tiers, total_count=len(ais_tiers))
        item["total_account_count"] = len(accs or [])
        if ais_model_counts:
            item["model_account_counts"] = ais_model_counts
            item["model_limited_count"] = sum(1 for c in ais_model_counts.values() if c < item["account_count"])
        caps["aistudio2api"] = item
    except Exception:
        pass

    # Gemini2API（同样精确统计各账号 models 集合，识别如 gemini-neon 等 Pro 独占模型；全挂时明确写入 0）
    try:
        gem = _http_get_json(8007, "/api/accounts", timeout=1.5)
        accs = gem.get("accounts") if isinstance(gem, dict) else (gem if isinstance(gem, list) else [])
        raw_accounts["gemini2api"] = [a for a in (accs or []) if isinstance(a, dict)]
        gem_tiers: list[str] = []
        gem_model_counts: dict[str, int] = {}
        gm_days_map: dict[str, float] = {}
        if workspace_dir:
            for p in glob.glob(gateway_path(workspace_dir, "Gemini2API", "auth", "*", "storage-state.json")):
                folder_name = os.path.basename(os.path.dirname(p)).strip().lower()
                d_acc = min_cookie_days_left(p)
                if d_acc is not None:
                    gm_days_map[folder_name] = d_acc
        for a in (accs or []):
            if not (isinstance(a, dict) and a.get("enabled", True)):
                continue
            st = str(a.get("state") or "").strip().lower()
            if st != "ready":
                continue
            em = str(a.get("email") or a.get("label") or "").strip().lower()
            if em and gm_days_map:
                d_acc = gm_days_map.get(em)
                if d_acc is None:
                    alt = re.sub(r"[^a-z0-9]+", "-", em).strip("-")
                    d_acc = gm_days_map.get(alt)
                if d_acc is not None and d_acc <= 0:
                    continue
            gem_tiers.append(tmap.get(em) or a.get("tier") or "")
            raw_models = a.get("models")
            if isinstance(raw_models, list):
                for mid in {str(x).strip().lower() for x in raw_models if x}:
                    gem_model_counts[mid] = gem_model_counts.get(mid, 0) + 1
        item = _summarize(gem_tiers, total_count=len(gem_tiers))
        item["total_account_count"] = len(accs or [])
        if gem_model_counts:
            item["model_account_counts"] = gem_model_counts
            item["model_limited_count"] = sum(1 for c in gem_model_counts.values() if c < item["account_count"])
        caps["gemini2api"] = item
    except Exception:
        pass

    # Flow2API（保留真实 PAYGATE 等级分布与积分汇总，与 _probe_flow2api 统一健康/过期口径；全失效时明确写入 0）
    if workspace_dir:
        fdb = gateway_path(workspace_dir, "Flow2API", "data", "flow.db")
        if os.path.isfile(fdb):
            try:
                conn = sqlite3.connect(fdb, timeout=2.0)
                try:
                    conn.row_factory = sqlite3.Row
                    cols = {c[1] for c in conn.execute("PRAGMA table_info(tokens)").fetchall()}
                    cred_col = "credits" if "credits" in cols else "0 AS credits"
                    at_col = "at" if "at" in cols else "NULL AS at"
                    exp_col = "at_expires" if "at_expires" in cols else "NULL AS at_expires"
                    ref_col = "last_st_refresh_result" if "last_st_refresh_result" in cols else "'' AS last_st_refresh_result"
                    ban_col = "ban_reason" if "ban_reason" in cols else "'' AS ban_reason"
                    act_col = "is_active" if "is_active" in cols else "1 AS is_active"
                    has_at_col = "at" in cols
                    has_exp_col = "at_expires" in cols
                    rows = conn.execute(
                        f"SELECT email, user_paygate_tier, {cred_col}, {act_col}, {at_col}, {exp_col}, {ref_col}, {ban_col} FROM tokens"
                    ).fetchall()
                finally:
                    conn.close()
                raw_accounts["flow2api"] = [_account_row_dict(row) for row in rows]
                f_tiers: list[str] = []
                credits_total = 0
                tier1p5_cnt = 0
                ultra_pg_cnt = 0
                paid_pg_cnt = 0
                for row in rows:
                    if has_exp_col:
                        ev = evaluate_flow2api_account(row, now_wall, has_at_col=has_at_col)
                        if not ev["usable"]:
                            continue
                    elif not row["is_active"] or str(row["ban_reason"] or "").strip():
                        continue
                    em_l = str(row["email"] or "").strip().lower()
                    pg = row["user_paygate_tier"]
                    cr = row["credits"]
                    pg_u = str(pg or "").strip().upper()
                    t_lbl = tmap.get(em_l) or pg or ""
                    f_tiers.append(t_lbl)
                    credits_total += int(cr or 0)
                    if pg_u == "PAYGATE_TIER_TIER1P5":
                        tier1p5_cnt += 1
                        ultra_pg_cnt += 1
                        paid_pg_cnt += 1
                    elif pg_u == "PAYGATE_TIER_TWO":
                        ultra_pg_cnt += 1
                        paid_pg_cnt += 1
                    elif pg_u == "PAYGATE_TIER_ONE" or _normalize_tier_label(t_lbl) in ("Pro", "Plus", "Ultra"):
                        paid_pg_cnt += 1
                item = _summarize(f_tiers, total_count=len(f_tiers))
                item["total_account_count"] = len(rows)
                item["paid_account_count"] = max(item["paid_account_count"], paid_pg_cnt)
                item["ultra_account_count"] = max(item["ultra_account_count"], ultra_pg_cnt)
                item["tier1p5_account_count"] = tier1p5_cnt
                item["has_pro"] = item["paid_account_count"] > 0
                item["has_paid"] = item["has_pro"]
                item["has_ultra"] = item["ultra_account_count"] > 0
                item["credits_total"] = credits_total
                caps["flow2api"] = item
            except Exception:
                pass

        # FlowMusic2API（汇总等级分布与积分，与 _probe_flowmusic2api 统一过期口径；全失效时明确写入 0）
        fmdb = gateway_path(workspace_dir, "FlowMusic2API", "data", "flowmusic2api.db")
        if os.path.isfile(fmdb):
            try:
                conn = sqlite3.connect(fmdb, timeout=2.0)
                try:
                    conn.row_factory = sqlite3.Row
                    cols = {c[1] for c in conn.execute("PRAGMA table_info(accounts)").fetchall()}
                    cred_col = "credits" if "credits" in cols else "0 AS credits"
                    exp_col = "at_expires" if "at_expires" in cols else "NULL AS at_expires"
                    ref_col = "last_refresh_result" if "last_refresh_result" in cols else "'' AS last_refresh_result"
                    err_col = "consecutive_error_count" if "consecutive_error_count" in cols else "0 AS consecutive_error_count"
                    act_col = "is_active" if "is_active" in cols else "1 AS is_active"
                    has_exp_col = "at_expires" in cols
                    rows = conn.execute(
                        f"SELECT email, subscription_tier, {cred_col}, {act_col}, {exp_col}, {ref_col}, {err_col} FROM accounts"
                    ).fetchall()
                finally:
                    conn.close()
                raw_accounts["flowmusic2api"] = [_account_row_dict(row) for row in rows]
                fm_tiers: list[str] = []
                credits_total = 0
                for row in rows:
                    if has_exp_col:
                        ev = evaluate_flowmusic_account(row, now_wall)
                        if not ev["usable"]:
                            continue
                    elif not row["is_active"]:
                        continue
                    em = str(row["email"] or "").strip().lower()
                    st = row["subscription_tier"]
                    fm_tiers.append(st or tmap.get(em) or "")
                    credits_total += int(row["credits"] or 0)
                item = _summarize(fm_tiers, total_count=len(fm_tiers))
                item["total_account_count"] = len(rows)
                item["credits_total"] = credits_total
                caps["flowmusic2api"] = item
            except Exception:
                pass

        # Vids2API（按统一白名单健康态与图片/视频/语音剩余配额统计真实可用账号数；0账号/全挂明确写入 0）
        vdb = gateway_path(workspace_dir, "Vids2API", "data", "vids2api.db")
        if os.path.isfile(vdb):
            try:
                conn = sqlite3.connect(vdb, timeout=2.0)
                try:
                    rows = conn.execute(
                        "SELECT is_active, status, quota_image_available, quota_video_available, quota_speech_available FROM accounts"
                    ).fetchall()
                finally:
                    conn.close()
                raw_accounts["vids2api"] = [
                    {
                        "is_active": r[0],
                        "status": r[1],
                        "quota_image_available": r[2],
                        "quota_video_available": r[3],
                        "quota_speech_available": r[4],
                    }
                    for r in rows
                ]
                healthy_rows = [r for r in rows if _is_vids_account_healthy(r[0], r[1])]
                q_img_total = sum(int(r[2] or 0) for r in healthy_rows if r[2] is not None)
                q_vid_total = sum(int(r[3] or 0) for r in healthy_rows if r[3] is not None)
                q_tts_total = sum(int(r[4] or 0) for r in healthy_rows if r[4] is not None)
                caps["vids2api"] = {
                    "has_paid": False,
                    "has_pro": False,
                    "has_ultra": False,
                    "tiers": [],
                    "account_count": len(healthy_rows),
                    "total_account_count": len(rows),
                    "quotas": {"image": q_img_total, "video": q_vid_total, "audio": q_tts_total},
                    "quota_account_counts": {
                        "image": sum(1 for r in healthy_rows if r[2] is None or int(r[2] or 0) > 0),
                        "video": sum(1 for r in healthy_rows if r[3] is None or int(r[3] or 0) > 0),
                        "audio": sum(1 for r in healthy_rows if r[4] is None or int(r[4] or 0) > 0),
                    },
                }
            except Exception:
                pass

    # Muse2API（复用统一单账号健康评估，补齐可用账号数、视频可用数与平均周额度使用率；全挂明确写入 0）
    if get_api_key is not None:
        try:
            mkey = get_api_key("muse2api")
            st = _http_get_json(18610, "/admin/status", headers={"Authorization": f"Bearer {mkey}"} if mkey else {}, timeout=1.5)
            accs = st.get("accounts") if isinstance(st, dict) else []
            if isinstance(accs, list):
                raw_accounts["muse2api"] = [a for a in accs if isinstance(a, dict)]
                usable_accs: list[dict[str, Any]] = []
                video_usable_cnt = 0
                for a in accs:
                    if not isinstance(a, dict):
                        continue
                    aid = str(a.get("id") or "").strip()
                    s_days = (
                        min_cookie_days_left(gateway_path(workspace_dir, "muse2api", "data", "profiles", aid, "storage_state.json"))
                        if (workspace_dir and aid)
                        else None
                    )
                    ev = evaluate_muse_account(a, now_wall, storage_days=s_days)
                    if ev["usable"]:
                        usable_accs.append(a)
                        if ev["video_usable"]:
                            video_usable_cnt += 1
                pcts = [
                    float((a.get("quota") or {}).get("weekly_used_pct"))
                    for a in usable_accs
                    if isinstance((a.get("quota") or {}).get("weekly_used_pct"), (int, float))
                ]
                caps["muse2api"] = {
                    "has_paid": False,
                    "has_pro": False,
                    "has_ultra": False,
                    "tiers": ["Free"] if usable_accs else [],
                    "account_count": len(usable_accs),
                    "video_account_count": video_usable_cnt,
                    "total_account_count": len(accs),
                    "avg_weekly_used_pct": round(sum(pcts) / len(pcts), 1) if pcts else None,
                }
        except Exception:
            pass

    try:
        from core.grok_adapter import account_summary, enabled_channels, is_configured

        summary = account_summary(workspace_dir)
        channels = enabled_channels()
        by_channel = summary.get("by_channel") or {}
        if summary.get("ok") or not is_configured():
            callable_for_channels = summary.get("grouped_callable_for_channels")
            degraded_for_channels = summary.get("grouped_degraded_for_channels")
            if isinstance(callable_for_channels, int):
                callable_count = callable_for_channels if is_configured() else 0
            else:
                healthy_enabled = sum(int((by_channel.get(ch) or {}).get("healthy") or 0) for ch in channels)
                callable_count = healthy_enabled if is_configured() else 0
            degraded_count = (
                int(degraded_for_channels)
                if isinstance(degraded_for_channels, int) and is_configured()
                else 0
            )
            grouped_total = summary.get("grouped_total_for_channels")
            total_count = (
                int(grouped_total)
                if isinstance(grouped_total, int)
                else int(summary.get("grouped_total") or summary.get("total") or 0)
            )
            caps["grok2api"] = {
                "has_paid": False,
                "has_pro": False,
                "has_ultra": False,
                "tiers": [],
                "account_count": callable_count,
                "degraded_account_count": degraded_count,
                "grouped_callable_for_channels": callable_count,
                "grouped_degraded_for_channels": degraded_count,
                "total_account_count": total_count,
                "enabled_account_count": int(summary.get("enabled") or 0),
                "healthy_account_count": int(summary.get("healthy") or 0),
                "channel_account_counts": by_channel,
                "model_account_counts": dict(summary.get("model_account_counts") or {}),
            }
            raw_accounts["grok2api"] = _load_grok_raw_accounts(workspace_dir)
    except Exception:
        pass

    if "aistudio2api" in caps:
        raw_accounts["aistudio2api"] = _enrich_google_chat_rows(
            raw_accounts.get("aistudio2api") or [],
            workspace_dir=workspace_dir,
            gateway_folder="AIStudio2API",
            now=now_wall,
        )
        _overlay_product_routing(caps["aistudio2api"], "aistudio2api", raw_accounts["aistudio2api"], now=now_wall)
    if "gemini2api" in caps:
        raw_accounts["gemini2api"] = _enrich_google_chat_rows(
            raw_accounts.get("gemini2api") or [],
            workspace_dir=workspace_dir,
            gateway_folder="Gemini2API",
            now=now_wall,
        )
        _overlay_product_routing(caps["gemini2api"], "gemini2api", raw_accounts["gemini2api"], now=now_wall)
    for pid in ("flow2api", "flowmusic2api", "vids2api", "muse2api"):
        if pid in caps:
            _overlay_product_routing(caps[pid], pid, raw_accounts.get(pid), now=now_wall)
    if "grok2api" in caps:
        ps = _product_status_mod()
        grok_raw = raw_accounts.get("grok2api")
        grok_route: dict[str, Any] = {
            "product_id": "grok2api",
            "raw_records": grok_raw is not None,
            "channels": {},
        }
        if grok_raw is None:
            grok_route["unknown"] = True
            grok_route["available_accounts"] = None
        else:
            web_rows = ps._grok_rows_for_channel(grok_raw, "web")
            build_rows = ps._grok_rows_for_channel(grok_raw, "build")
            web_route = ps.project_routing_from_raw("grok_web", web_rows, service={"running": True}, now=now_wall)
            build_route = ps.project_routing_from_raw("grok_build", build_rows, service={"running": True}, now=now_wall)
            grok_route["channels"] = {"web": web_route, "build": build_route}
            web_n = web_route.get("available_accounts")
            build_n = build_route.get("available_accounts")
            if web_n is None and build_n is None:
                grok_route["unknown"] = True
                grok_route["available_accounts"] = None
            else:
                grok_route["unknown"] = False
                grok_route["available_accounts"] = int(web_n or 0) + int(build_n or 0)
        caps["grok2api"]["product_routing"] = grok_route

    with _TIER_CAPS_LOCK:
        _TIER_CAPS_CACHE = (time.monotonic(), caps)
    return caps


def _probe_flow2api(workspace_dir: str, now: float, google_tiers: dict[str, str] | None = None) -> dict[str, Any]:
    db_path = gateway_path(workspace_dir, "Flow2API", "data", "flow.db")
    conn = sqlite3.connect(db_path)
    try:
        conn.row_factory = sqlite3.Row
        cols = {c[1] for c in conn.execute("PRAGMA table_info(tokens)").fetchall()}
        at_col = "at" if "at" in cols else "NULL AS at"
        ref_col = "last_st_refresh_result" if "last_st_refresh_result" in cols else "'' AS last_st_refresh_result"
        ban_col = "ban_reason" if "ban_reason" in cols else "'' AS ban_reason"
        has_at_col = "at" in cols
        rows = conn.execute(
            f"SELECT email, is_active, credits, {at_col}, at_expires, {ref_col}, {ban_col} FROM tokens"
        ).fetchall()
    finally:
        conn.close()

    usable_rows: list[sqlite3.Row] = []
    inactive: list[str] = []
    banned: list[str] = []
    failed_ref: list[str] = []
    expired_at: list[str] = []
    unknown_exp: list[str] = []
    missing_at: list[str] = []
    min_mins: int | None = None
    per_account: dict[str, dict[str, Any]] = {}
    bad_set: set[str] = set()

    for r in rows:
        em_raw = str(r["email"] or "").strip()
        em = em_raw.lower()
        ev = evaluate_flow2api_account(r, now, has_at_col=has_at_col)
        if ev["usable"]:
            usable_rows.append(r)
        if ev["mins_left"] is not None and r["is_active"]:
            m = int(ev["mins_left"])
            min_mins = m if min_mins is None else min(min_mins, m)
        reason = ev["reason"]
        if em_raw:
            if reason == "inactive":
                inactive.append(em_raw)
            elif reason == "banned":
                banned.append(em_raw)
            elif reason == "missing_at":
                missing_at.append(em_raw)
            elif reason == "expired":
                expired_at.append(em_raw)
            elif reason == "unknown_expiry":
                unknown_exp.append(em_raw)
            elif reason in ("refresh_failed", "expiring"):
                failed_ref.append(em_raw)
        if em:
            per_account[em] = {
                "state": ev["state"],
                "label": ev["label"],
                "healthy": ev["healthy"],
                "usable": ev["usable"],
                "reason": reason,
            }
            if is_auto_heal_candidate(per_account[em]):
                bad_set.add(em)

    pts = sum(int(r["credits"] or 0) for r in usable_rows)
    bad_emails = sorted(bad_set)
    tmap = google_tiers or {}
    act_tiers = [tmap[str(r["email"]).strip().lower()] for r in usable_rows if r["email"] and str(r["email"]).strip().lower() in tmap]
    tier_tag = _format_tier_summary(act_tiers)
    tier_prefix = f" {tier_tag}" if tier_tag else ""

    emails = ", ".join(
        f"{r['email']}({tmap[str(r['email']).strip().lower()]})"
        if str(r["email"]).strip().lower() in tmap
        else r["email"]
        for r in usable_rows
        if r["email"]
    )
    if not usable_rows:
        if rows and inactive and not (banned or failed_ref or expired_at or missing_at or unknown_exp):
            state = "warn"
            summary = f"0/{len(rows)} 在线 · 账号已停用"
        elif rows and unknown_exp and not (banned or failed_ref or expired_at or missing_at):
            state = "warn"
            summary = f"0/{len(rows)} 在线 · 过期时间未知"
        else:
            state = "err"
            summary = f"0/{len(rows)} 在线 · 账号已失效"
    elif banned or failed_ref or inactive or expired_at or unknown_exp or missing_at:
        state = "warn"
        reason_txt = "续期告警" if (banned or failed_ref or expired_at or unknown_exp or missing_at) else f"{len(inactive)}号离线"
        summary = f"{len(usable_rows)}/{len(rows)}{tier_prefix} 在线 · {pts}分 · {reason_txt}"
    else:
        state = "ok"
        exp_tag = f"AT剩{min_mins}m" if (min_mins is not None and min_mins > 0) else "自动续期"
        summary = f"{len(usable_rows)}/{len(rows)}{tier_prefix} 在线 · {pts}分 · {exp_tag}"
    detail_parts = [emails]
    if inactive:
        detail_parts.append(f"离线/停用: {', '.join(inactive)}")
    if banned:
        detail_parts.append(f"封禁/限流: {', '.join(banned)}")
    if missing_at:
        detail_parts.append(f"AT缺失: {', '.join(missing_at)}")
    if failed_ref:
        detail_parts.append(f"续期异常: {', '.join(failed_ref)}")
    if expired_at:
        detail_parts.append(f"AT已过期: {', '.join(expired_at)}")
    if unknown_exp:
        detail_parts.append(f"过期时间未知: {', '.join(unknown_exp)}")
    return _attach_product_status(
        {
            "state": state,
            "summary": summary,
            "detail": " | ".join(p for p in detail_parts if p),
            "credits": pts,
            "total": len(rows),
            "active": len(usable_rows),
            "bad_emails": bad_emails,
            "heal_emails": bad_emails,
            "per_account": per_account,
            "checked_at": now,
            "authoritative": True,
        },
        "flow2api",
        [_account_row_dict(r) for r in rows],
        now=now,
    )


def _probe_flowmusic2api(workspace_dir: str, now: float, google_tiers: dict[str, str] | None = None) -> dict[str, Any]:
    db_path = gateway_path(workspace_dir, "FlowMusic2API", "data", "flowmusic2api.db")
    conn = sqlite3.connect(db_path)
    try:
        conn.row_factory = sqlite3.Row
        cols = {c[1] for c in conn.execute("PRAGMA table_info(accounts)").fetchall()}
        ref_col = "last_refresh_result" if "last_refresh_result" in cols else "'' AS last_refresh_result"
        err_col = "consecutive_error_count" if "consecutive_error_count" in cols else "0 AS consecutive_error_count"
        rows = conn.execute(
            f"SELECT email, is_active, credits, at_expires, {err_col}, subscription_tier, {ref_col} FROM accounts"
        ).fetchall()
    finally:
        conn.close()

    usable_rows: list[sqlite3.Row] = []
    inactive: list[str] = []
    expired_emails: list[str] = []
    unknown_exp: list[str] = []
    failed_ref: list[str] = []
    min_mins: int | None = None
    per_account: dict[str, dict[str, Any]] = {}
    bad_set: set[str] = set()

    for r in rows:
        em_raw = str(r["email"] or "").strip()
        em = em_raw.lower()
        ev = evaluate_flowmusic_account(r, now)
        if ev["usable"]:
            usable_rows.append(r)
        if ev["mins_left"] is not None and r["is_active"]:
            m = int(ev["mins_left"])
            min_mins = m if min_mins is None else min(min_mins, m)
        reason = ev["reason"]
        if em_raw:
            if reason == "inactive":
                inactive.append(em_raw)
            elif reason == "expired":
                expired_emails.append(em_raw)
            elif reason == "unknown_expiry":
                unknown_exp.append(em_raw)
            elif reason in ("refresh_failed", "consecutive_errors", "expiring"):
                failed_ref.append(em_raw)
        if em:
            per_account[em] = {
                "state": ev["state"],
                "label": ev["label"],
                "healthy": ev["healthy"],
                "usable": ev["usable"],
                "reason": reason,
            }
            if is_auto_heal_candidate(per_account[em]):
                bad_set.add(em)

    pts = sum(int(r["credits"] or 0) for r in usable_rows)
    bad_emails = sorted(bad_set)
    tmap = dict(google_tiers or {})
    for r in usable_rows:
        em = str(r["email"] or "").strip().lower()
        own_t = _normalize_tier_label(r["subscription_tier"])
        if em and own_t:
            tmap[em] = own_t
    act_tiers = [tmap[str(r["email"]).strip().lower()] for r in usable_rows if r["email"] and str(r["email"]).strip().lower() in tmap]
    tier_tag = _format_tier_summary(act_tiers)
    tier_prefix = f" {tier_tag}" if tier_tag else ""

    emails = ", ".join(
        f"{r['email']}({tmap[str(r['email']).strip().lower()]})"
        if str(r["email"]).strip().lower() in tmap
        else r["email"]
        for r in usable_rows
        if r["email"]
    )
    if not usable_rows:
        if rows and inactive and not (expired_emails or failed_ref or unknown_exp):
            state = "warn"
            summary = f"0/{len(rows)} · 账号已停用"
        elif rows and unknown_exp and not (expired_emails or failed_ref):
            state = "warn"
            summary = f"0/{len(rows)} · 过期时间未知"
        else:
            state = "err"
            summary = f"0/{len(rows)} · Token已过期需刷新"
    elif expired_emails or failed_ref or inactive or unknown_exp:
        state = "warn"
        reason_txt = (
            f"{len(expired_emails)}号过期"
            if expired_emails
            else ("续期告警" if (failed_ref or unknown_exp) else f"{len(inactive)}号离线")
        )
        summary = f"{len(usable_rows)}/{len(rows)}{tier_prefix} 在线 · {pts}分 · {reason_txt}"
    else:
        state = "ok"
        exp_tag = f"AT剩{min_mins}m" if (min_mins is not None and min_mins >= 0) else "自动续期"
        summary = f"{len(usable_rows)}/{len(rows)}{tier_prefix} 在线 · {pts}分 · {exp_tag}"
    detail_parts = [emails]
    if inactive:
        detail_parts.append(f"离线/停用: {', '.join(inactive)}")
    if expired_emails:
        detail_parts.append(f"AT已过期: {', '.join(expired_emails)}")
    if unknown_exp:
        detail_parts.append(f"过期时间未知: {', '.join(unknown_exp)}")
    if failed_ref:
        detail_parts.append(f"续期异常: {', '.join(failed_ref)}")
    return _attach_product_status(
        {
            "state": state,
            "summary": summary,
            "detail": " | ".join(p for p in detail_parts if p),
            "credits": pts,
            "total": len(rows),
            "active": len(usable_rows),
            "bad_emails": bad_emails,
            "heal_emails": bad_emails,
            "per_account": per_account,
            "checked_at": now,
            "authoritative": True,
        },
        "flowmusic2api",
        [_account_row_dict(r) for r in rows],
        now=now,
    )


def _probe_grok2api(workspace_dir: str, get_api_key: Callable[[str], str]) -> dict[str, Any]:
    from core.grok_adapter import probe_account

    res = probe_account(8010, workspace_dir)
    if isinstance(res, dict):
        res.setdefault("checked_at", time.time())
        raw_rows = _load_grok_raw_accounts(workspace_dir)
        return _attach_product_status(res, "grok2api", raw_rows, now=float(res.get("checked_at") or time.time()))
    return res


def summarize_muse_accounts(
    accounts: list[dict[str, Any]],
    workspace_dir: str = "",
    now: float | None = None,
    cookie_expire_warn_days: float = 0.0,
) -> dict[str, Any]:
    """基于 Muse2API 账号列表生成统一的首页探针摘要（供后台探针与管理接口复用）。"""
    cur = float(now if now is not None else time.time())
    warn_days = max(1.0, float(cookie_expire_warn_days or 0.0))
    accs = [a for a in (accounts or []) if isinstance(a, dict)]

    # 按独立账号目录读取对应 storage_state 有效期，绝不混用其他账号的天数
    storage_days_by_id: dict[str, float] = {}
    if workspace_dir:
        for p in glob.glob(gateway_path(workspace_dir, "muse2api", "data", "profiles", "*", "storage_state.json")):
            folder = os.path.basename(os.path.dirname(p)).strip()
            d = min_cookie_days_left(p)
            if folder and d is not None:
                storage_days_by_id[folder] = d

    usable_accs: list[dict[str, Any]] = []
    video_usable_cnt = 0
    bad_accounts: list[str] = []
    cred_warn_accounts: list[str] = []
    video_cooldown_accounts: list[str] = []
    unknown_accounts: list[str] = []
    keepalive_unconfirmed_accounts: list[str] = []
    needs_reauth_accounts: list[str] = []
    all_disabled = bool(accs)
    per_account: dict[str, dict[str, Any]] = {}
    days: float | None = None
    keepalive_records = load_muse_keepalive_snapshot(workspace_dir) if workspace_dir else {}

    for a in accs:
        aid = str(a.get("id") or "").strip()
        label = str(a.get("label") or aid or "account").strip()
        s_days = storage_days_by_id.get(aid) if aid else None
        ev = evaluate_muse_account(a, cur, storage_days=s_days, expire_warn_days=warn_days)
        tracked = keepalive_records.get(aid) if aid else None
        ka = classify_muse_keepalive(
            a,
            health_reason=str(ev.get("reason") or ""),
            health_usable=bool(ev.get("usable")),
            tracked=tracked,
        )
        d_acc = ev.get("days_left")
        if d_acc is not None:
            days = d_acc if days is None else min(days, d_acc)
        if ev["reason"] != "disabled":
            all_disabled = False
        if ev["usable"]:
            usable_accs.append(a)
            if ev["video_usable"]:
                video_usable_cnt += 1
        if ev["state"] == "err":
            bad_accounts.append(label)
        elif ev["state"] == "warn":
            if ev["reason"] == "video_cooldown":
                video_cooldown_accounts.append(label)
            else:
                cred_warn_accounts.append(label)
        elif ev["state"] == "unknown":
            unknown_accounts.append(label)
        if ka["transient_failure"]:
            keepalive_unconfirmed_accounts.append(label)
        if ka["needs_reauth"]:
            needs_reauth_accounts.append(label)
        acc_key = aid or label.lower()
        per_account[acc_key] = {
            "id": aid,
            "label": label,
            "state": ev["state"],
            "status_label": ev["label"],
            "healthy": ev["healthy"],
            "usable": ev["usable"],
            "video_usable": ev["video_usable"],
            "days_left": d_acc,
            "reason": ev["reason"],
            "last_keepalive_at": ka["last_keepalive_at"],
            "last_keepalive_status": ka["last_keepalive_status"],
            "last_keepalive_action_at": ka["last_keepalive_action_at"],
            "keepalive_kind": ka["keepalive_kind"],
            "needs_reauth": ka["needs_reauth"],
            "transient_failure": ka["transient_failure"],
        }

    judged_rows: list[dict[str, Any]] = []
    for a in accs:
        row = dict(a)
        aid = str(a.get("id") or "").strip()
        info = per_account.get(aid) or {}
        for key in (
            "last_keepalive_at",
            "last_keepalive_status",
            "last_keepalive_action_at",
            "keepalive_kind",
            "needs_reauth",
            "transient_failure",
        ):
            if key in info:
                row[key] = info[key]
        judged_rows.append(row)

    names = ", ".join((a.get("label") or a.get("id") or "") for a in usable_accs)
    video_cooldown_only = False
    if not accs:
        state = "warn"
        reason = "empty"
        summary = "0 个账号（待导入）"
    elif not usable_accs:
        state = "err"
        reason = "disabled" if all_disabled else "credential_error"
        summary = f"0/{len(accs)} 就绪 · 已全部停用" if all_disabled else f"0/{len(accs)} 就绪 · 登录已过期"
    elif bad_accounts:
        state = "warn"
        reason = "partial_error"
        summary = f"{len(usable_accs)}/{len(accs)} 就绪 · 含过期/失效账号"
    elif unknown_accounts:
        state = "warn"
        reason = "partial_unknown"
        summary = f"{len(usable_accs)}/{len(accs)} 就绪 · 含未知状态账号"
    elif cred_warn_accounts or (days is not None and days < warn_days):
        state = "warn"
        reason = "credential_warn"
        summary = f"{len(usable_accs)}/{len(accs)} 就绪 · 含临期/待续期告警"
    elif video_cooldown_accounts:
        # 仅视频通道冷却且全部凭据健康：首页保持 ok 并标明原因 video_cooldown，不误报为凭据异常
        state = "ok"
        reason = "video_cooldown"
        video_cooldown_only = True
        day_tag = f" · 剩{int(days)}天" if (days is not None and days >= 1) else ""
        summary = f"{len(usable_accs)}/{len(accs)} 就绪 ({names or '无'}){day_tag} · {len(video_cooldown_accounts)}号视频冷却"
    else:
        state = "ok"
        reason = "ok"
        day_tag = f" · 剩{int(days)}天" if (days is not None and days >= 1) else ""
        summary = f"{len(usable_accs)}/{len(accs)} 就绪 ({names or '无'}){day_tag}"

    detail_parts = [names]
    if bad_accounts:
        detail_parts.append(f"异常/过期: {', '.join(bad_accounts)}")
    if cred_warn_accounts:
        detail_parts.append(f"临期/待续期: {', '.join(cred_warn_accounts)}")
    if video_cooldown_accounts:
        detail_parts.append(f"视频冷却: {', '.join(video_cooldown_accounts)}")
    if unknown_accounts:
        detail_parts.append(f"未知: {', '.join(unknown_accounts)}")
    if keepalive_unconfirmed_accounts:
        detail_parts.append(f"保活未确认: {', '.join(keepalive_unconfirmed_accounts)}")
    if needs_reauth_accounts:
        detail_parts.append(f"需重新授权: {', '.join(needs_reauth_accounts)}")
    return _attach_product_status(
        {
            "state": state,
            "reason": reason,
            "video_cooldown_only": video_cooldown_only,
            "summary": summary,
            "detail": " | ".join(p for p in detail_parts if p),
            "min_days": days,
            "total": len(accs),
            "active": len(usable_accs),
            "video_active": video_usable_cnt,
            "bad_accounts": bad_accounts,
            "video_cooldown_accounts": video_cooldown_accounts,
            "keepalive_unconfirmed_accounts": keepalive_unconfirmed_accounts,
            "needs_reauth_accounts": needs_reauth_accounts,
            "per_account": per_account,
            "checked_at": cur,
            "authoritative": True,
        },
        "muse2api",
        judged_rows,
        now=cur,
        cookie_warn_days=warn_days,
    )


def _probe_muse2api(
    workspace_dir: str,
    get_api_key: Callable[[str], str],
    now: float | None = None,
    cookie_expire_warn_days: float = 0.0,
) -> dict[str, Any]:
    cur = float(now if now is not None else time.time())
    key = get_api_key("muse2api")
    st = _http_get_json(18610, "/admin/status", headers={"Authorization": f"Bearer {key}"} if key else {}, timeout=2.5)
    accs = [a for a in (st.get("accounts") or []) if isinstance(a, dict)]
    return summarize_muse_accounts(
        accs,
        workspace_dir=workspace_dir,
        now=cur,
        cookie_expire_warn_days=cookie_expire_warn_days,
    )


def _normalize_tier_label(raw: Any) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    low = s.lower()
    if "ultra" in low or "tier1p5" in low or "tier_two" in low:
        return "Ultra"
    if "pro" in low or "advanced" in low or "premium" in low:
        return "Pro"
    if "plus" in low:
        return "Plus"
    if "starter" in low:
        return "Starter"
    if "free" in low or "not_paid" in low:
        return "Free"
    return s[:12]


def _format_tier_summary(tiers: list[str]) -> str:
    counts: dict[str, int] = {}
    for t in tiers:
        lbl = _normalize_tier_label(t)
        if lbl:
            counts[lbl] = counts.get(lbl, 0) + 1
    if not counts:
        return ""
    if len(counts) == 1:
        return next(iter(counts.keys()))
    order = {"Ultra": 0, "Pro": 1, "Plus": 2, "Starter": 3, "Free": 4}
    parts = [f"{cnt}{lbl}" for lbl, cnt in sorted(counts.items(), key=lambda kv: (order.get(kv[0], 9), kv[0]))]
    return "/".join(parts)


def _probe_aistudio2api(
    workspace_dir: str,
    now: float,
    google_tiers: dict[str, str] | None = None,
    cookie_expire_warn_days: float = 0.0,
) -> dict[str, Any]:
    warn_days = max(7.0, float(cookie_expire_warn_days or 0.0))
    auth_dir = gateway_path(workspace_dir, "AIStudio2API", "auth")
    emails: list[str] = []
    min_days = None
    active_cooldowns: list[str] = []
    tiers: list[str] = []
    tier_map: dict[str, str] = {}
    not_ready_emails: list[str] = []
    disabled_emails: list[str] = []
    api_state_by_email: dict[str, tuple[bool, str]] = {}
    api_total = 0
    api_ok = False
    api_accs: list[Any] | None = None
    try:
        api_data = _http_get_json(2048, "/api/accounts", timeout=2.0)
        api_accs = api_data.get("accounts") if isinstance(api_data, dict) else (api_data if isinstance(api_data, list) else [])
        api_ok = True
        for a in api_accs or []:
            if isinstance(a, dict):
                api_total += 1
                em = str(a.get("label") or a.get("email") or "").strip().lower()
                t = _normalize_tier_label(a.get("benefit_tier") or a.get("tier"))
                if em and t:
                    tier_map[em] = t
                if t:
                    tiers.append(t)
                enabled = bool(a.get("enabled", True))
                st = str(a.get("state") or "").strip().lower()
                if em:
                    api_state_by_email[em] = (enabled, st)
                if not enabled and em:
                    disabled_emails.append(em)
                elif st != "ready" and em:
                    not_ready_emails.append(em)
    except Exception:
        api_ok = False

    dir_days_map: dict[str, float | None] = {}
    if os.path.isdir(auth_dir):
        try:
            entries = os.listdir(auth_dir)
        except OSError:
            entries = []
        for fn in entries:
            sub = os.path.join(auth_dir, fn)
            if os.path.isdir(sub) and "@" in fn:
                emails.append(fn)
                d = min_cookie_days_left(os.path.join(sub, "storage-state.json"))
                dir_days_map[fn.lower()] = d
                if d is not None:
                    min_days = d if min_days is None else min(min_days, d)
                rt_file = os.path.join(sub, "runtime-state.json")
                if os.path.isfile(rt_file):
                    try:
                        with open(rt_file, encoding="utf-8") as rf:
                            rtd = json.load(rf)
                        for mname, cd in (rtd.get("cooldowns") or {}).items():
                            until_ts = parse_iso_ts((cd or {}).get("until"))
                            if until_ts and until_ts > now:
                                left_m = max(1, int((until_ts - now) / 60))
                                active_cooldowns.append(f"{fn.split('@')[0]}:{mname}({left_m}m)")
                    except Exception as exc:
                        active_cooldowns.append(f"{fn.split('@')[0]}:状态异常({type(exc).__name__})")

    known_emails_lower = {e.lower() for e in emails}
    for em in api_state_by_email:
        if em not in known_emails_lower:
            emails.append(em)
            known_emails_lower.add(em)

    per_account: dict[str, dict[str, Any]] = {}
    not_ready_set = set(not_ready_emails)
    disabled_set = set(disabled_emails)
    bad_set: set[str] = set()
    ready_cnt = 0
    warn_cnt = 0

    for e in emails:
        el = e.lower()
        d_acc = dir_days_map.get(el)
        if el in disabled_set:
            per_account[el] = {"state": "err", "label": "已停用", "healthy": False, "usable": False, "reason": "disabled"}
        elif el in not_ready_set:
            per_account[el] = {"state": "err", "label": "需重新登录", "healthy": False, "usable": False, "reason": "not_ready"}
            bad_set.add(el)
        elif d_acc is not None and d_acc <= 0:
            per_account[el] = {"state": "err", "label": "Cookie已过期", "healthy": False, "usable": False, "reason": "cookie_expired"}
            bad_set.add(el)
        elif not api_ok:
            # 实时 /api/accounts 不可达时绝不凭本地 400 天 Cookie 误判为健康
            per_account[el] = {"state": "unknown", "label": "实时接口不可达", "healthy": False, "usable": False, "reason": "unreachable"}
        elif el not in api_state_by_email:
            per_account[el] = {"state": "unknown", "label": "未在网关注册", "healthy": False, "usable": False, "reason": "unknown"}
        elif d_acc is not None and d_acc <= warn_days:
            per_account[el] = {"state": "warn", "label": f"剩{int(d_acc)}天", "healthy": False, "usable": True, "reason": "expiring"}
            warn_cnt += 1
            ready_cnt += 1
        elif d_acc is not None:
            per_account[el] = {"state": "ok", "label": f"剩{int(d_acc)}天", "healthy": True, "usable": True, "reason": "ok"}
            ready_cnt += 1
        else:
            per_account[el] = {"state": "ok", "label": "就绪", "healthy": True, "usable": True, "reason": "ok"}
            ready_cnt += 1

    tier_tag = _format_tier_summary(tiers)
    tier_prefix = f" {tier_tag}" if tier_tag else ""
    total_cnt = max(api_total, len(emails))
    if total_cnt == 0:
        state = "err"
        summary = "0 账号 · 未导入"
    elif not api_ok:
        state = "warn"
        summary = f"{total_cnt} 账号 · 实时状态未知"
    elif ready_cnt == 0:
        state = "err"
        summary = f"0/{total_cnt} 可用 · 需重新登录"
    elif bad_set or warn_cnt > 0:
        state = "warn"
        issues = len(not_ready_set | disabled_set)
        if issues > 0:
            summary = f"{ready_cnt}/{total_cnt}{tier_prefix} 就绪 · {issues}号异常"
        else:
            summary = f"{ready_cnt}/{total_cnt}{tier_prefix} 就绪 · 含临期/过期告警"
    elif active_cooldowns:
        state = "ok"
        day_tag = f" · 剩{int(min_days)}天" if (min_days is not None and min_days > 0) else ""
        summary = f"{ready_cnt}/{total_cnt}{tier_prefix} 正常{day_tag} · {len(active_cooldowns)}模型429"
    else:
        state = "ok"
        day_tag = f" · 剩{int(min_days)}天" if (min_days is not None and min_days > 0) else ""
        summary = f"{ready_cnt}/{total_cnt}{tier_prefix} 正常{day_tag}"

    gmap = google_tiers or {}
    has_plus_as_free = False
    detail_items: list[str] = []
    for e in emails:
        el = e.lower()
        t = tier_map.get(el)
        gt = gmap.get(el)
        if t == "Free" and gt and gt != "Free":
            has_plus_as_free = True
            detail_items.append(f"{e}(AIStudio:Free/订阅{gt})")
        elif t:
            detail_items.append(f"{e}({t})")
        else:
            detail_items.append(e)
    detail = ", ".join(detail_items)
    if not_ready_emails:
        detail += f" | 需重新登录: {', '.join(not_ready_emails)}"
    if disabled_emails:
        detail += f" | 已停用: {', '.join(disabled_emails)}"
    if has_plus_as_free:
        detail += " | 注: Plus 账号在 AI Studio 按 Free 权益计"
    if active_cooldowns:
        detail += f" | 冷却: {', '.join(active_cooldowns)}"
    raw_rows = None
    if api_ok:
        raw_rows = _enrich_google_chat_rows(
            [a for a in (api_accs or []) if isinstance(a, dict)],
            workspace_dir=workspace_dir,
            gateway_folder="AIStudio2API",
            now=now,
        )
    return _attach_product_status(
        {
            "state": state,
            "summary": summary,
            "detail": detail,
            "min_days": min_days,
            "total": total_cnt,
            "active": ready_cnt,
            "bad_emails": sorted(bad_set),
            "heal_emails": sorted(bad_set),
            "per_account": per_account,
            "checked_at": now,
            "authoritative": api_ok,
        },
        "aistudio2api",
        raw_rows,
        now=now,
        cookie_warn_days=warn_days,
    )


def _probe_vids2api(workspace_dir: str) -> dict[str, Any]:
    """探测内置 Vids2API（:8687）账号池与图片/视频/语音剩余配额。"""
    now = time.time()
    db_path = gateway_path(workspace_dir, "Vids2API", "data", "vids2api.db")
    if not os.path.isfile(db_path):
        return _attach_product_status(
            {
                "state": "warn",
                "summary": "未导入账号",
                "detail": "请在 Vids2API 后台（:8687/manage）导入 Google Cookie 或使用扩展同步",
                "total": 0,
                "active": 0,
                "bad_emails": [],
                "heal_emails": [],
                "per_account": {},
                "checked_at": now,
                "authoritative": True,
            },
            "vids2api",
            [],
            now=now,
        )
    try:
        conn = sqlite3.connect(db_path, timeout=2)
        try:
            rows = conn.execute(
                "SELECT email, is_active, status, quota_image_available, quota_video_available, quota_speech_available, last_error FROM accounts"
            ).fetchall()
        finally:
            conn.close()
    except Exception as e:
        return _attach_product_status(
            {
                "state": "warn",
                "summary": "数据库读取异常",
                "detail": str(e)[:100],
                "total": 0,
                "active": 0,
                "bad_emails": [],
                "heal_emails": [],
                "per_account": {},
                "checked_at": now,
                "authoritative": False,
            },
            "vids2api",
            None,
            now=now,
        )
    if not rows:
        return _attach_product_status(
            {
                "state": "warn",
                "summary": "0 个账号（待导入）",
                "detail": "请打开 Vids2API 后台导入 Google 账号 Cookie",
                "total": 0,
                "active": 0,
                "bad_emails": [],
                "heal_emails": [],
                "per_account": {},
                "checked_at": now,
                "authoritative": True,
            },
            "vids2api",
            [],
            now=now,
        )
    total = len(rows)
    healthy_rows = [r for r in rows if _is_vids_account_healthy(r[1], r[2])]
    active = len(healthy_rows)
    q_img = sum(int(r[3]) for r in healthy_rows if r[3] is not None)
    q_vid = sum(int(r[4]) for r in healthy_rows if r[4] is not None)
    q_tts = sum(int(r[5]) for r in healthy_rows if r[5] is not None)
    quota_note = f" · 图{q_img}/视{q_vid}/音{q_tts}" if (q_img or q_vid or q_tts) else ""
    if active == 0:
        state = "err"
        summary = f"0/{total} 可用 · 需重新登录"
    elif active < total:
        state = "warn"
        summary = f"{active}/{total} 在线{quota_note} · {total - active}号异常"
    else:
        state = "ok"
        summary = f"{active}/{total} 在线{quota_note}"
    per_account: dict[str, dict[str, Any]] = {}
    heal_emails: list[str] = []
    quota_exhausted = False
    for r in rows:
        em = str(r[0] or "").strip().lower()
        if not em:
            continue
        is_ok = _is_vids_account_healthy(r[1], r[2])
        raw_st = str(r[2] or "").strip()
        acc_q_img = int(r[3]) if r[3] is not None else None
        acc_q_vid = int(r[4]) if r[4] is not None else None
        acc_q_tts = int(r[5]) if r[5] is not None else None
        if is_ok:
            quotas = [q for q in (acc_q_img, acc_q_vid, acc_q_tts) if q is not None]
            if quotas and all(q <= 0 for q in quotas):
                acc_state = "warn"
                acc_label = "配额耗尽"
                reason = "quota_exhausted"
                usable = True
                quota_exhausted = True
            else:
                acc_state = "ok"
                acc_label = "正常"
                reason = "ok"
                usable = True
        elif not r[1]:
            acc_state = "err"
            acc_label = "已停用"
            reason = "disabled"
            usable = False
        elif raw_st.lower() == "starting":
            acc_state = "warn"
            acc_label = "初始化中"
            reason = "starting"
            usable = False
        elif not raw_st:
            acc_state = "unknown"
            acc_label = "状态未知"
            reason = "unknown"
            usable = False
        else:
            acc_state = "err"
            acc_label = raw_st or "状态未知"
            reason = "session_error" if raw_st.lower() in ("session_error", "error", "expired") else "not_ready"
            usable = False
        entry = {
            "state": acc_state,
            "label": acc_label,
            "healthy": is_ok and reason == "ok",
            "usable": usable,
            "reason": reason,
            "quota_image": acc_q_img,
            "quota_video": acc_q_vid,
            "quota_speech": acc_q_tts,
        }
        per_account[em] = entry
        if is_auto_heal_candidate(entry):
            heal_emails.append(em)
    if quota_exhausted and state == "ok":
        state = "warn"
        summary = f"{active}/{total} 在线{quota_note} · 含配额告警"
    if active == 0 and per_account:
        reasons = {str(entry.get("reason") or "") for entry in per_account.values()}
        if reasons and reasons <= {"disabled"}:
            state = "warn"
            summary = f"0/{total} 可用 · 账号已停用"
        elif reasons and reasons <= {"disabled", "unknown", "starting", "quota_exhausted"}:
            state = "warn"
            summary = f"0/{total} 可用 · 状态未知或已停用"
    detail_lines = [f"{r[0] or 'account'}: {r[2] or 'unknown'}" + (f" ({r[6][:40]})" if r[6] else "") for r in rows[:6]]
    raw_rows = [
        {
            "email": r[0],
            "is_active": r[1],
            "status": r[2],
            "quota_image_available": r[3],
            "quota_video_available": r[4],
            "quota_speech_available": r[5],
        }
        for r in rows
    ]
    return _attach_product_status(
        {
            "state": state,
            "summary": summary,
            "detail": "\n".join(detail_lines),
            "total": total,
            "active": active,
            "bad_emails": sorted(set(heal_emails)),
            "heal_emails": sorted(set(heal_emails)),
            "per_account": per_account,
            "quotas": {"image": q_img, "video": q_vid, "audio": q_tts},
            "checked_at": now,
            "authoritative": True,
        },
        "vids2api",
        raw_rows,
        now=now,
    )


def _probe_gemini2api(
    workspace_dir: str,
    cookie_expire_warn_days: float = 0.0,
) -> dict[str, Any]:
    now = time.time()
    warn_days = max(3.0, float(cookie_expire_warn_days or 0.0))
    avail = 0
    total_acc = 0
    readyz_ok = False
    try:
        rz = _http_get_json(8007, "/readyz", timeout=2.0)
        avail = int(rz.get("available") or 0)
        total_acc = int(rz.get("accounts") or 0)
        readyz_ok = True
    except Exception:
        avail = 0
        readyz_ok = False

    emails: list[str] = []
    tiers: list[str] = []
    tier_map: dict[str, str] = {}
    not_ready_emails: list[str] = []
    disabled_emails: list[str] = []
    api_state_by_email: dict[str, tuple[bool, str]] = {}
    api_ok = False
    api_accs: list[Any] | None = None
    try:
        api_data = _http_get_json(8007, "/api/accounts", timeout=2.0)
        api_accs = api_data.get("accounts") if isinstance(api_data, dict) else (api_data if isinstance(api_data, list) else [])
        api_ok = True
        for a in api_accs or []:
            if isinstance(a, dict):
                em = str(a.get("email") or "").strip()
                t = _normalize_tier_label(a.get("tier") or a.get("plan"))
                if em and em not in emails:
                    emails.append(em)
                el = em.lower()
                if el and t:
                    tier_map[el] = t
                if t:
                    tiers.append(t)
                enabled = bool(a.get("enabled", True))
                st = str(a.get("state") or "").strip().lower()
                if el:
                    api_state_by_email[el] = (enabled, st)
                if not enabled and el:
                    disabled_emails.append(el)
                elif st != "ready" and el:
                    not_ready_emails.append(el)
    except Exception:
        api_ok = False

    if not emails:
        log_path = gateway_path(workspace_dir, "Gemini2API", "service.stderr.log")
        if os.path.isfile(log_path):
            try:
                with open(log_path, encoding="utf-8", errors="ignore") as f:
                    for m in re.finditer(r"邮箱=([^\s|]+)", f.read()):
                        if m.group(1) not in emails:
                            emails.append(m.group(1))
            except OSError:
                emails = []

    if not readyz_ok and api_ok:
        total_acc = len(api_state_by_email)
        avail = sum(1 for en, st in api_state_by_email.values() if en and st == "ready")
    elif not readyz_ok and not api_ok:
        total_acc = len(emails)
        avail = 0

    min_days = None
    gm_days_map: dict[str, float] = {}
    for p in glob.glob(gateway_path(workspace_dir, "Gemini2API", "auth", "*", "storage-state.json")):
        folder_name = os.path.basename(os.path.dirname(p)).strip().lower()
        d_acc = min_cookie_days_left(p)
        if d_acc is not None:
            gm_days_map[folder_name] = d_acc
            min_days = d_acc if min_days is None else min(min_days, d_acc)

    per_account: dict[str, dict[str, Any]] = {}
    not_ready_set = set(not_ready_emails)
    disabled_set = set(disabled_emails)
    bad_set: set[str] = set()
    # 当 /readyz 表明存在不可用账号，但未能从 /api/accounts 定位出具体异常账号时，不能把其他单账号误标为 ok
    unattributed_degraded = readyz_ok and avail < total_acc and (not api_ok or not (not_ready_set or disabled_set))

    for e in emails:
        el = e.lower()
        d_acc = gm_days_map.get(el)
        if d_acc is None:
            alt = re.sub(r"[^a-z0-9]+", "-", el).strip("-")
            d_acc = gm_days_map.get(alt)
        if el in disabled_set:
            per_account[el] = {"state": "err", "label": "已停用", "healthy": False, "usable": False, "reason": "disabled"}
        elif el in not_ready_set:
            per_account[el] = {"state": "err", "label": "需重新登录", "healthy": False, "usable": False, "reason": "not_ready"}
            bad_set.add(el)
        elif d_acc is not None and d_acc <= 0:
            per_account[el] = {"state": "err", "label": "Cookie已过期", "healthy": False, "usable": False, "reason": "cookie_expired"}
            bad_set.add(el)
        elif not api_ok and not readyz_ok:
            per_account[el] = {"state": "unknown", "label": "实时接口不可达", "healthy": False, "usable": False, "reason": "unreachable"}
        elif unattributed_degraded:
            per_account[el] = {"state": "unknown", "label": "异常归属待确认", "healthy": False, "usable": False, "reason": "unknown"}
        elif api_ok and el not in api_state_by_email:
            per_account[el] = {"state": "unknown", "label": "未在网关注册", "healthy": False, "usable": False, "reason": "unknown"}
        elif d_acc is not None and d_acc <= warn_days:
            per_account[el] = {"state": "warn", "label": f"剩{int(d_acc)}天", "healthy": False, "usable": True, "reason": "expiring"}
        elif d_acc is not None:
            per_account[el] = {"state": "ok", "label": f"剩{int(d_acc)}天", "healthy": True, "usable": True, "reason": "ok"}
        else:
            per_account[el] = {"state": "ok", "label": "就绪", "healthy": True, "usable": True, "reason": "ok"}

    tier_tag = _format_tier_summary(tiers)
    tier_prefix = f" {tier_tag}" if tier_tag else ""
    if not readyz_ok and not api_ok:
        state = "warn"
        summary = f"{total_acc} 账号 · 实时状态未知" if total_acc else "实时状态未知"
    elif total_acc == 0 or avail == 0:
        state = "err"
        summary = f"0/{total_acc} 可用 · 需重新登录"
    elif avail < total_acc or bad_set or (min_days is not None and min_days <= warn_days):
        state = "warn"
        summary = f"{avail}/{total_acc}{tier_prefix} 可用 · 含异常"
    else:
        state = "ok"
        day_tag = f" · 剩{int(min_days)}天" if (min_days is not None and min_days > 0) else ""
        summary = f"{avail}/{total_acc}{tier_prefix} 正常{day_tag}"
    detail = ", ".join(f"{e}({tier_map[e.lower()]})" if e.lower() in tier_map else e for e in emails)
    raw_rows = None
    if api_ok:
        raw_rows = _enrich_google_chat_rows(
            [a for a in (api_accs or []) if isinstance(a, dict)],
            workspace_dir=workspace_dir,
            gateway_folder="Gemini2API",
            now=now,
        )
    return _attach_product_status(
        {
            "state": state,
            "summary": summary,
            "detail": detail,
            "min_days": min_days,
            "total": total_acc,
            "active": avail,
            "bad_emails": sorted(bad_set),
            "heal_emails": sorted(bad_set),
            "per_account": per_account,
            "checked_at": now,
            "authoritative": api_ok or readyz_ok,
        },
        "gemini2api",
        raw_rows,
        now=now,
        cookie_warn_days=warn_days,
    )


def _attach_product_status(
    entry: dict[str, Any],
    product_id: str,
    raw_accounts: list[Any] | None,
    *,
    now: float,
    cookie_warn_days: float = 0.0,
    service: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """把同轮原始记录写成白名单 product_status，不把 per_account 摘要当原始行。"""
    if not isinstance(entry, dict):
        return entry
    ps = _product_status_mod()
    svc = service if isinstance(service, dict) else {"running": True}
    if product_id == "grok2api":
        entry["product_status"] = ps.judge_grok_channels_from_raw(raw_accounts, service=svc, now=now)
    else:
        entry["product_status"] = ps.judge_from_raw_records(
            product_id,
            raw_accounts,
            service=svc,
            now=now,
            cookie_warn_days=cookie_warn_days,
        )
    return entry


def refresh_accounts_once(
    services: list[dict[str, Any]],
    workspace_dir: str,
    runtime_cache: dict[str, dict[str, Any]],
    account_cache: dict[str, dict[str, Any]],
    last_alert_state: dict[str, str],
    get_api_key: Callable[[str], str],
    notify_tray: Callable[[str, str], Any],
    low_credit_warn: int = 0,
    cookie_expire_warn_days: float = 0.0,
) -> None:
    now = time.time()
    google_tiers = _get_google_tier_map(workspace_dir)
    if google_tiers:
        sync_flow2api_paygate_tiers(workspace_dir, google_tiers)
    get_gateway_tier_capabilities(workspace_dir, force_refresh=True, get_api_key=get_api_key)
    for svc in services:
        sid = svc["id"]
        rt = runtime_cache.get(sid) or {}
        if not rt.get("running"):
            account_cache[sid] = _attach_product_status(
                {"state": "offline", "summary": "未运行", "detail": "", "checked_at": now},
                sid,
                [],
                now=now,
                service={"running": False},
            )
            continue
        try:
            if sid == "flow2api":
                account_cache[sid] = _probe_flow2api(workspace_dir, now, google_tiers=google_tiers)
            elif sid == "flowmusic2api":
                account_cache[sid] = _probe_flowmusic2api(workspace_dir, now, google_tiers=google_tiers)
            elif sid == "muse2api":
                account_cache[sid] = _probe_muse2api(
                    workspace_dir, get_api_key, now=now, cookie_expire_warn_days=cookie_expire_warn_days
                )
            elif sid == "grok2api":
                account_cache[sid] = _probe_grok2api(workspace_dir, get_api_key)
            elif sid == "aistudio2api":
                account_cache[sid] = _probe_aistudio2api(
                    workspace_dir, now, google_tiers=google_tiers, cookie_expire_warn_days=cookie_expire_warn_days
                )
            elif sid == "vids2api":
                account_cache[sid] = _probe_vids2api(workspace_dir)
            elif sid == "gemini2api":
                account_cache[sid] = _probe_gemini2api(
                    workspace_dir, cookie_expire_warn_days=cookie_expire_warn_days
                )
        except Exception as e:
            account_cache[sid] = _attach_product_status(
                {
                    "state": "warn",
                    "summary": "读取异常",
                    "detail": str(e)[:80],
                    "checked_at": now,
                    "authoritative": False,
                },
                sid,
                None,
                now=now,
            )

        acc = account_cache.get(sid) or {}
        cur_state = acc.get("state", "ok")
        prev_state = last_alert_state.get(sid, "ok")
        last_alert_state[sid] = cur_state
        if cur_state == "err" and prev_state != "err":
            notify_tray(
                f"⚠ {svc['name']} 登录态异常",
                f"{acc.get('summary', '')}，请及时打开后台续登。",
            )

        # 低额度预警（去重，避免每次轮询重复弹窗）
        if low_credit_warn > 0 and sid in ("flow2api", "flowmusic2api") and isinstance(acc.get("credits"), (int, float)):
            pts = int(acc["credits"])
            ckey = f"low_credit:{sid}"
            is_low = pts < low_credit_warn
            prev_low = last_alert_state.get(ckey) == "low"
            last_alert_state[ckey] = "low" if is_low else "ok"
            if is_low and not prev_low:
                notify_tray(
                    f"⚠ {svc['name']} 剩余积分偏低",
                    f"当前仅剩 {pts} 分（低于预警阈值 {low_credit_warn} 分）。",
                )

        # Cookie 临期预警
        if cookie_expire_warn_days > 0 and isinstance(acc.get("min_days"), (int, float)):
            mdays = float(acc["min_days"])
            ekey = f"cookie_exp:{sid}"
            is_exp = 0 < mdays <= cookie_expire_warn_days
            prev_exp = last_alert_state.get(ekey) == "exp"
            last_alert_state[ekey] = "exp" if is_exp else "ok"
            if is_exp and not prev_exp:
                notify_tray(
                    f"⚠ {svc['name']} Cookie 即将过期",
                    f"最短有效 Cookie 仅剩 {mdays:.1f} 天（预警阈值 {cookie_expire_warn_days:g} 天），请及时续登。",
                )


def deep_inspect_accounts(
    services: list[dict[str, Any]],
    workspace_dir: str,
    runtime_cache: dict[str, dict[str, Any]],
    account_cache: dict[str, dict[str, Any]],
    last_alert_state: dict[str, str],
    get_api_key: Callable[[str], str],
    notify_tray: Callable[[str, str], Any],
    bump_seq: Callable[[], int],
    low_credit_warn: int = 0,
    cookie_expire_warn_days: float = 0.0,
) -> tuple[bool, str]:
    notes: list[str] = []
    try:
        ais = _http_get_json(2048, "/api/accounts", timeout=3.0)
        ais_accs = ais.get("accounts") if isinstance(ais, dict) else (ais if isinstance(ais, list) else [])
        ais_ok = sum(1 for a in (ais_accs or []) if isinstance(a, dict) and a.get("enabled", True) and a.get("state") == "ready")
        notes.append(f"AIStudio({ais_ok}/{len(ais_accs or [])}就绪)")
    except Exception as exc:
        notes.append(f"AIStudio(离线:{type(exc).__name__})")

    try:
        gz = _http_get_json(8007, "/readyz", timeout=3.0)
        notes.append(f"Gemini({gz.get('available', 0)}/{gz.get('accounts', 0)}就绪)")
    except Exception as exc:
        notes.append(f"Gemini(离线:{type(exc).__name__})")

    try:
        fm = _probe_flowmusic2api(workspace_dir, time.time())
        notes.append(f"FlowMusic({fm.get('credits', 0)}分)")
    except Exception as exc:
        notes.append(f"FlowMusic(异常:{type(exc).__name__})")

    try:
        fh = _http_get_json(8009, "/health", timeout=3.0)
        exp = int(fh.get("tokens_expired") or 0)
        act = int(fh.get("active_tokens") or 0)
        notes.append(f"Flow({act}在线/{exp}过期)")
    except Exception as exc:
        notes.append(f"Flow(离线:{type(exc).__name__})")

    try:
        key = get_api_key("muse2api")
        st = _http_get_json(18610, "/admin/status", headers={"Authorization": f"Bearer {key}"} if key else {}, timeout=3.0)
        accs = [a for a in (st.get("accounts") or []) if isinstance(a, dict)]
        now_ins = time.time()
        ok_cnt = sum(1 for a in accs if evaluate_muse_account(a, now_ins)["usable"])
        notes.append(f"Muse({ok_cnt}/{len(accs)}就绪)")
    except Exception as exc:
        notes.append(f"Muse(离线:{type(exc).__name__})")

    try:
        grok = _probe_grok2api(workspace_dir, get_api_key)
        notes.append(f"Grok({grok.get('summary') or grok.get('state')})")
    except Exception as exc:
        notes.append(f"Grok(离线:{type(exc).__name__})")

    refresh_accounts_once(
        services,
        workspace_dir,
        runtime_cache,
        account_cache,
        last_alert_state,
        get_api_key,
        notify_tray,
        low_credit_warn=low_credit_warn,
        cookie_expire_warn_days=cookie_expire_warn_days,
    )
    bump_seq()
    summary = " · ".join(notes) if notes else "已完成全量过期与冷却扫描"
    return True, f"深度巡检完成：{summary}"
