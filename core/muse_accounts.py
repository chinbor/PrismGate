# -*- coding: utf-8 -*-
"""Muse2API 本机多账号托管客户端：脱敏列表、按 aid 运维与保活追踪。

设计边界：
- 仅直连固定本机回环地址 `127.0.0.1:<port>`（默认 18610），不走系统代理，严格限制超时并拒绝一切 3xx 重定向；
- 仅开放 list / rename / enable / delete / test / keepalive / keepalive-all；
- 新增账号与凭证更新全部交由 Muse2API 原生浏览器扩展完成，绝不经 PrismGate 传递或回显任何 Cookie/Token/API Key；
- 统一复用 `core.account_probe.evaluate_muse_account` 判定账号健康态，视频冷却仅影响 `video_usable`，不影响图像/对话等其他能力。
"""
from __future__ import annotations

import http.client
import json
import math
import os
import re
import socket
import tempfile
import threading
import time
from collections.abc import Callable
from typing import Any

from core import account_probe
from core.config import gateway_path

DEFAULT_PORT = 18610
_HOST = "127.0.0.1"
_TIMEOUT = 8.0
_TEST_TIMEOUT = 45.0
_KEEPALIVE_TIMEOUT = 30.0
_KEEPALIVE_ALL_TIMEOUT = 90.0
_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
_MAX_LABEL_LEN = 80

# 仅允许安全 aid（字母数字开头，允许 . _ -，禁止路径分隔、..、查询串与空白）
_AID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")

ACTIONS = frozenset({
    "list",
    "rename",
    "enable",
    "delete",
    "test",
    "keepalive",
    "keepalive-all",
    "web-login-start",
    "web-login-poll",
    "web-login-cancel",
})

MUTATION_ACTIONS = frozenset({
    "rename",
    "enable",
    "delete",
    "test",
    "keepalive",
    "keepalive-all",
})

ACCOUNT_WHITELIST_FIELDS = (
    "id",
    "label",
    "enabled",
    "state",
    "usable",
    "video_usable",
    "expires_at",
    "video_cooldown_until",
    "one_tap_due",
    "last_keepalive_at",
    "last_keepalive_status",
    "last_keepalive_action_at",
    "keepalive_kind",
    "needs_reauth",
    "transient_failure",
    "reason",
)

KEEPALIVE_KIND_VALUES = frozenset({"success", "transient", "reauth", "busy", "skipped", "none"})
KEEPALIVE_PERSIST_STATUSES = frozenset({"ok", "warn", "err", "skipped"})

# 供首页探针 summarize_muse_accounts / evaluate_muse_account 复用的安全脱敏子集（绝不含 cookies/proxy/note）
_EVAL_SAFE_FIELDS = (
    "id",
    "label",
    "enabled",
    "disabled",
    "status",
    "has_storage_state",
    "ok",
    "essential_ok",
    "cookie_count",
    "expires_at",
    "video_cooldown_until",
    "video_cooldown_left",
    "one_tap_due",
)

ALLOWED_STATES = frozenset({"ok", "warn", "err", "unknown", "disabled"})
ALLOWED_KEEPALIVE_STATUSES = frozenset({"ok", "warn", "err", "busy", "skipped"})
KEEPALIVE_SUMMARY_FIELDS = ("succeeded", "failed", "busy", "skipped", "unknown")

# 禁止经 PrismGate 传递的任何凭证/代理/导入字段（不区分大小写）
FORBIDDEN_CREDENTIAL_KEYS = frozenset({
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
    "muse2api_key",
    "sso",
    "batch",
    "storage_state",
    "credential",
    "credentials",
    "proxy",
    "proxy_url",
    "hatch_vml",
    "hatch_sess",
    "one_tap",
})

_BEARER_RE = re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+")
_COOKIE_PAIR_RE = re.compile(r"(?i)\b(?:hatch_vml|hatch_sess|__Host-hatch_one_tap|cookie)\s*[:=]\s*[^\s;,]+")
_URL_CRED_RE = re.compile(r"(?i)([a-z][a-z0-9+.-]*://)[^/\s@]+@")


def _to_unix_sec(val: Any) -> int | None:
    """将时间戳规范为正整数 Unix 秒，不可得或非法时返回 None。"""
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        fval = float(val)
        if not math.isfinite(fval) or fval <= 0:
            return None
        return int(fval)
    if isinstance(val, str):
        s = val.strip()
        if not s:
            return None
        try:
            fval = float(s)
            if math.isfinite(fval) and fval > 0:
                return int(fval)
        except ValueError:
            parsed = account_probe.parse_iso_ts(s)
            if parsed is not None and math.isfinite(parsed) and parsed > 0:
                return int(parsed)
    return None


def is_valid_aid(raw: Any) -> bool:
    """严格校验 Muse 账号 ID（aid），防止路径穿越与参数注入。"""
    if not isinstance(raw, str):
        return False
    val = raw.strip()
    if not val or ".." in val or "/" in val or "\\" in val:
        return False
    return bool(_AID_RE.fullmatch(val))


def has_forbidden_credential_fields(payload: dict[str, Any]) -> bool:
    """检测入参中是否携带禁止经 PrismGate 传递的凭证/代理字段。"""
    for key in payload:
        k = str(key or "").strip().lower()
        if k in FORBIDDEN_CREDENTIAL_KEYS:
            return True
    return False


def sanitize_text(text: Any, *, secrets: tuple[str, ...] = (), max_len: int = 160) -> str:
    """对文本进行脱敏与长度收敛，绝不回显密钥、Bearer、Cookie 或代理凭据。"""
    out = _CTRL_RE.sub(" ", str(text or "")).strip()
    for sec in secrets:
        s = str(sec or "").strip()
        if s:
            out = out.replace(s, "***")
    out = _BEARER_RE.sub("Bearer ***", out)
    out = _COOKIE_PAIR_RE.sub("***", out)
    out = _URL_CRED_RE.sub(r"\1***@", out)
    try:
        from core.diagnostics import redact_secrets

        out = redact_secrets(out, max_len=None)
    except Exception:
        pass
    if len(out) > max_len:
        out = out[:max_len].rstrip()
    return out


def trusted_muse_urls(port: int = DEFAULT_PORT) -> tuple[str, str]:
    """返回严格固定到本机 127.0.0.1 的可信管理页与扩展下载链接。"""
    p = int(port)
    if not (1 <= p <= 65535):
        raise ValueError("invalid port")
    base = f"http://{_HOST}:{p}"
    return f"{base}/admin/extension", f"{base}/"


def _json_or_empty(raw: bytes) -> dict[str, Any]:
    try:
        parsed = json.loads(raw.decode("utf-8", "replace") or "{}")
    except (ValueError, UnicodeError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def accounts_fingerprint(accounts: list[dict[str, Any]]) -> tuple[Any, ...]:
    """为脱敏账号列表生成稳定指纹，用于在 list 阶段感知原生插件导入或状态变化。"""
    items: list[tuple[Any, ...]] = []
    for row in accounts:
        if not isinstance(row, dict):
            continue
        items.append((
            row.get("id"),
            row.get("label"),
            bool(row.get("enabled")),
            row.get("state"),
            bool(row.get("usable")),
            bool(row.get("video_usable")),
            row.get("expires_at"),
            row.get("video_cooldown_until"),
            bool(row.get("one_tap_due")),
            row.get("last_keepalive_at"),
            row.get("last_keepalive_status"),
            row.get("last_keepalive_action_at"),
            row.get("keepalive_kind"),
            bool(row.get("needs_reauth")),
            bool(row.get("transient_failure")),
            row.get("reason"),
        ))
    items.sort(key=lambda t: str(t[0] or ""))
    return tuple(items)


class _MuseHttpError(Exception):
    def __init__(self, status_code: int, message: str, *, offline: bool = False) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message
        self.offline = offline


def default_keepalive_persist_path(workspace_dir: str) -> str:
    return os.path.join(str(workspace_dir or ""), "data", "cache", "muse-keepalive.json")


def _atomic_write_json(path: str, payload: dict[str, Any]) -> None:
    directory = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(directory, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".muse-keepalive-", suffix=".tmp", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


class MuseKeepaliveTracker:
    """线程安全的单号最近保活结果记录，用于在列表视图中补充失败/忙碌/跳过状态。

    可选 persist_path：仅落盘最少脱敏字段（账号 ID、动作时间、状态）。
    忙碌态只保留在内存，重启后丢弃，避免延续虚假 busy。
    """

    def __init__(self, persist_path: str | None = None) -> None:
        self._lock = threading.Lock()
        self._records: dict[str, tuple[int, str]] = {}
        self._disk_records: dict[str, tuple[int, str]] = {}
        self._persist_path = str(persist_path or "").strip() or None
        if self._persist_path:
            self._load_unlocked()

    def _sanitize_record(self, aid: str, at_ts: Any, status: Any) -> tuple[str, int, str] | None:
        key = str(aid or "").strip()
        if not is_valid_aid(key):
            return None
        st = str(status or "").strip().lower()
        if st not in ALLOWED_KEEPALIVE_STATUSES:
            return None
        ts = _to_unix_sec(at_ts)
        if ts is None:
            return None
        return key, ts, st

    def _persist_payload_unlocked(self) -> dict[str, Any]:
        accounts: dict[str, dict[str, Any]] = {}
        for aid, (at_ts, status) in self._disk_records.items():
            if status not in KEEPALIVE_PERSIST_STATUSES:
                continue
            accounts[aid] = {"at": int(at_ts), "status": status}
        return {"version": 1, "accounts": accounts}

    def _write_unlocked(self) -> None:
        if not self._persist_path:
            return
        _atomic_write_json(self._persist_path, self._persist_payload_unlocked())

    def _load_unlocked(self) -> None:
        path = self._persist_path
        if not path or not os.path.isfile(path):
            return
        try:
            with open(path, encoding="utf-8") as handle:
                parsed = json.load(handle)
        except (OSError, ValueError, UnicodeError):
            return
        rows = parsed.get("accounts") if isinstance(parsed, dict) else None
        if not isinstance(rows, dict):
            return
        loaded: dict[str, tuple[int, str]] = {}
        dropped_busy = False
        for aid, rec in rows.items():
            if not isinstance(rec, dict):
                continue
            item = self._sanitize_record(str(aid), rec.get("at"), rec.get("status"))
            if item is None:
                continue
            key, ts, status = item
            if status == "busy":
                dropped_busy = True
                continue
            loaded[key] = (ts, status)
        self._records = dict(loaded)
        self._disk_records = dict(loaded)
        if dropped_busy:
            try:
                self._write_unlocked()
            except OSError:
                pass

    def record(self, aid: str, at_ts: int, status: str) -> None:
        item = self._sanitize_record(aid, at_ts, status)
        if item is None:
            return
        key, ts, st = item
        with self._lock:
            self._records[key] = (ts, st)
            if st in KEEPALIVE_PERSIST_STATUSES:
                self._disk_records[key] = (ts, st)
            try:
                self._write_unlocked()
            except OSError:
                pass

    def get(self, aid: str) -> tuple[int, str] | None:
        with self._lock:
            return self._records.get(aid)

    def pop(self, aid: str) -> None:
        with self._lock:
            self._records.pop(aid, None)
            self._disk_records.pop(aid, None)
            try:
                self._write_unlocked()
            except OSError:
                pass

    def prune(self, valid_ids: set[str]) -> None:
        with self._lock:
            changed = False
            for k in list(self._records):
                if k not in valid_ids:
                    del self._records[k]
                    changed = True
            for k in list(self._disk_records):
                if k not in valid_ids:
                    del self._disk_records[k]
                    changed = True
            if changed:
                try:
                    self._write_unlocked()
                except OSError:
                    pass

    def snapshot(self) -> dict[str, tuple[int, str]]:
        with self._lock:
            return dict(self._records)


class MuseAccounts:
    """固定本机 Muse2API 原生管理接口代理客户端。"""

    def __init__(
        self,
        *,
        port: int = DEFAULT_PORT,
        api_key_getter: Callable[[], str] | None = None,
        workspace_dir: str = "",
        expire_warn_days_getter: Callable[[], float] | None = None,
        timeout: float = _TIMEOUT,
        test_timeout: float = _TEST_TIMEOUT,
        keepalive_timeout: float = _KEEPALIVE_TIMEOUT,
        keepalive_all_timeout: float = _KEEPALIVE_ALL_TIMEOUT,
        keepalive_tracker: MuseKeepaliveTracker | None = None,
        keepalive_persist_path: str | None = None,
        now_fn: Callable[[], float] | None = None,
        web_login_manager: Any | None = None,
    ) -> None:
        p = int(port)
        if not (1 <= p <= 65535):
            raise ValueError("invalid port")
        self.port = p
        self._api_key_getter = api_key_getter or (lambda: "")
        self._workspace_dir = str(workspace_dir or "")
        self._expire_warn_days_getter = expire_warn_days_getter or (lambda: 0.0)
        self._timeout = float(timeout)
        self._test_timeout = float(test_timeout)
        self._keepalive_timeout = float(keepalive_timeout)
        self._keepalive_all_timeout = float(keepalive_all_timeout)
        if keepalive_tracker is not None:
            self._tracker = keepalive_tracker
        else:
            persist = str(keepalive_persist_path or "").strip()
            if not persist and self._workspace_dir:
                persist = default_keepalive_persist_path(self._workspace_dir)
            self._tracker = MuseKeepaliveTracker(persist_path=persist or None)
        self._now_fn = now_fn or time.time
        self._web_login_manager = web_login_manager
        self._extension_url, self._admin_url = trusted_muse_urls(self.port)

    def _web_login(self) -> Any:
        if self._web_login_manager is not None:
            return self._web_login_manager
        from core.muse_web_login import manager

        return manager()

    def _current_key(self) -> str:
        try:
            return str(self._api_key_getter() or "").strip()
        except Exception:
            return ""

    def _warn_days(self) -> float:
        try:
            return float(self._expire_warn_days_getter() or 0.0)
        except Exception:
            return 0.0

    def _auth_headers(self, *, with_json_body: bool = False) -> dict[str, str]:
        headers = {"Accept": "application/json"}
        if with_json_body:
            headers["Content-Type"] = "application/json"
        key = self._current_key()
        if key:
            headers["Authorization"] = f"Bearer {key}"
        return headers

    def _request(
        self,
        method: str,
        path: str,
        *,
        body: bytes | None = None,
        timeout: float | None = None,
    ) -> tuple[int, dict[str, Any]]:
        """直连本机 127.0.0.1:<port>，不走代理、不跟随重定向、限制超时与响应大小。"""
        if not path.startswith("/admin/"):
            raise _MuseHttpError(400, "非法请求路径")
        eff_timeout = self._timeout if timeout is None else float(timeout)
        conn = http.client.HTTPConnection(_HOST, self.port, timeout=eff_timeout)
        try:
            headers = self._auth_headers(with_json_body=body is not None)
            conn.request(method, path, body=body, headers=headers)
            resp = conn.getresponse()
            status = int(resp.status)
            if 300 <= status < 400:
                # 绝不读取或跟随上游 Location 重定向
                raise _MuseHttpError(502, "Muse2API 返回异常重定向，已拒绝跟随")
            raw = resp.read(_MAX_RESPONSE_BYTES + 1)
            if len(raw) > _MAX_RESPONSE_BYTES:
                raise _MuseHttpError(502, "Muse2API 响应超出长度限制")
            return status, _json_or_empty(raw)
        except _MuseHttpError:
            raise
        except (TimeoutError, socket.timeout):
            raise _MuseHttpError(504, "请求 Muse2API 超时，请稍后重试")
        except (ConnectionRefusedError, ConnectionResetError, ConnectionAbortedError, BrokenPipeError, OSError):
            raise _MuseHttpError(503, "无法连接 Muse2API，请检查服务是否已启动", offline=True)
        except http.client.HTTPException:
            raise _MuseHttpError(502, "Muse2API 响应格式异常")
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def _storage_days_for(self, aid: str) -> float | None:
        if not self._workspace_dir or not is_valid_aid(aid):
            return None
        path = gateway_path(self._workspace_dir, "muse2api", "data", "profiles", aid, "storage_state.json")
        return account_probe.min_cookie_days_left(path)

    def _resolve_keepalive(
        self,
        acc: dict[str, Any],
        aid: str,
    ) -> tuple[int | None, str | None]:
        """解析保活信息：last_keepalive_at 严格仅表示上次成功保活的 Unix 秒，失败/忙碌/跳过绝不覆盖它。"""
        success_at, status, _action_at = account_probe.resolve_muse_keepalive_action(
            acc,
            tracked=self._tracker.get(aid),
        )
        return success_at, status

    def _normalize_account(self, acc: dict[str, Any], now: float, secrets: tuple[str, ...]) -> dict[str, Any] | None:
        aid = str(acc.get("id") or "").strip()
        if not is_valid_aid(aid):
            return None
        s_days = self._storage_days_for(aid)
        warn_days = self._warn_days()
        ev = account_probe.evaluate_muse_account(
            acc,
            now=now,
            storage_days=s_days,
            expire_warn_days=warn_days,
        )
        enabled = not (acc.get("disabled") is True or acc.get("enabled") is False)
        reason = str(ev.get("reason") or "unknown").strip() or "unknown"
        if not enabled or reason == "disabled":
            state = "disabled"
        else:
            raw_state = str(ev.get("state") or "unknown").strip().lower()
            state = raw_state if raw_state in ALLOWED_STATES else "unknown"

        expires_at = _to_unix_sec(acc.get("expires_at"))
        if expires_at is None and s_days is not None:
            est = int(now + float(s_days) * 86400.0)
            if est > 0:
                expires_at = est

        v_until = _to_unix_sec(acc.get("video_cooldown_until"))
        if v_until is not None and v_until <= int(now):
            v_until = None
        if v_until is None:
            try:
                v_left = float(acc.get("video_cooldown_left") or 0)
            except (TypeError, ValueError):
                v_left = 0.0
            if math.isfinite(v_left) and v_left > 0:
                v_until = int(now + v_left)

        label_clean = sanitize_text(acc.get("label") or aid, secrets=secrets, max_len=_MAX_LABEL_LEN) or aid
        ka = account_probe.classify_muse_keepalive(
            acc,
            health_reason=reason,
            health_usable=bool(ev.get("usable")),
            tracked=self._tracker.get(aid),
        )

        return {
            "id": aid,
            "label": label_clean,
            "enabled": enabled,
            "state": state,
            "usable": bool(ev.get("usable")),
            "video_usable": bool(ev.get("video_usable")),
            "expires_at": expires_at,
            "video_cooldown_until": v_until,
            "one_tap_due": bool(acc.get("one_tap_due")),
            "last_keepalive_at": ka["last_keepalive_at"],
            "last_keepalive_status": ka["last_keepalive_status"],
            "last_keepalive_action_at": ka["last_keepalive_action_at"],
            "keepalive_kind": ka["keepalive_kind"] if ka["keepalive_kind"] in KEEPALIVE_KIND_VALUES else "none",
            "needs_reauth": bool(ka["needs_reauth"]),
            "transient_failure": bool(ka["transient_failure"]),
            "reason": reason,
        }

    def _product_status_for(self, acc: dict[str, Any], now: float) -> dict[str, Any] | None:
        try:
            from core.product_status import is_raw_account_record, judge_account, whitelist_account_status
        except Exception:
            return None
        safe = self._sanitize_eval_account(acc, ())
        if not is_raw_account_record("muse2api", safe):
            return None
        aid = str(acc.get("id") or "").strip()
        ev = account_probe.evaluate_muse_account(
            safe,
            now=now,
            expire_warn_days=self._warn_days(),
        )
        ka = account_probe.classify_muse_keepalive(
            acc,
            health_reason=str(ev.get("reason") or ""),
            health_usable=bool(ev.get("usable")),
            tracked=self._tracker.get(aid) if aid else None,
        )
        for key in (
            "last_keepalive_at",
            "last_keepalive_status",
            "last_keepalive_action_at",
            "keepalive_kind",
            "needs_reauth",
            "transient_failure",
        ):
            safe[key] = ka[key]
        judged = judge_account("muse2api", safe, service={"running": True}, now=now)
        return whitelist_account_status(judged)

    def _sanitize_eval_account(self, acc: dict[str, Any], secrets: tuple[str, ...]) -> dict[str, Any]:
        safe: dict[str, Any] = {}
        for key in _EVAL_SAFE_FIELDS:
            if key not in acc:
                continue
            val = acc[key]
            if key == "label":
                safe[key] = sanitize_text(val, secrets=secrets, max_len=_MAX_LABEL_LEN)
            elif key == "status":
                st = str(val or "").strip().lower()
                if st:
                    safe[key] = st[:32]
            else:
                safe[key] = val
        return safe

    def _fetch_accounts_bundle(self) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], int]:
        status, parsed = self._request("GET", "/admin/accounts", timeout=self._timeout)
        if status == 401:
            raise _MuseHttpError(502, "Muse2API 鉴权失败，请检查本机密钥配置")
        if status != 200:
            raise _MuseHttpError(502, "读取 Muse2API 账号列表失败")
        raw_list = parsed.get("accounts")
        if not isinstance(raw_list, list):
            raise _MuseHttpError(502, "Muse2API 返回的账号数据格式异常")
        raw_accounts = [item for item in raw_list if isinstance(item, dict)]
        now = float(self._now_fn())
        key = self._current_key()
        secrets = (key,) if key else ()
        valid_ids: set[str] = set()
        normalized: list[dict[str, Any]] = []
        safe_eval_accounts: list[dict[str, Any]] = []
        for raw_acc in raw_accounts:
            row = self._normalize_account(raw_acc, now, secrets)
            if row is not None:
                valid_ids.add(row["id"])
                normalized.append(row)
                safe_eval_accounts.append(self._sanitize_eval_account(raw_acc, secrets))
        self._tracker.prune(valid_ids)
        return normalized, safe_eval_accounts, raw_accounts, int(now)

    def _success_response(
        self,
        accounts: list[dict[str, Any]],
        raw_accounts: list[dict[str, Any]],
        checked_at: int,
        *,
        summary: dict[str, int] | None = None,
        partial: bool | None = None,
    ) -> dict[str, Any]:
        res: dict[str, Any] = {
            "ok": True,
            "status_code": 200,
            "accounts": accounts,
            "raw_accounts": raw_accounts,
            "extension_url": self._extension_url,
            "admin_url": self._admin_url,
            "checked_at": checked_at,
        }
        if summary is not None:
            res["summary"] = {k: max(0, int(summary.get(k) or 0)) for k in KEEPALIVE_SUMMARY_FIELDS}
        if partial is not None:
            res["partial"] = bool(partial)
        judged = []
        now = float(checked_at)
        for raw in raw_accounts:
            if isinstance(raw, dict):
                item = self._product_status_for(raw, now)
                if item:
                    judged.append(item)
        res["product_status"] = judged
        return res

    def _error_response(
        self,
        status_code: int,
        message: str,
        *,
        offline: bool = False,
        mutated: bool = False,
        raw_accounts: list[dict[str, Any]] | None = None,
        accounts: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        key = self._current_key()
        secrets = (key,) if key else ()
        res: dict[str, Any] = {
            "ok": False,
            "status_code": int(status_code),
            "error": sanitize_text(message, secrets=secrets) or "Muse 账号操作失败",
            "offline": offline,
            "mutated": mutated,
        }
        if raw_accounts is not None:
            res["raw_accounts"] = raw_accounts
        if accounts is not None:
            res["accounts"] = accounts
        return res

    def _try_fetch_snapshot(self) -> tuple[list[dict[str, Any]] | None, list[dict[str, Any]] | None]:
        """尽力拉取最新脱敏账号快照（用于单号 409 busy 时同步首页/缓存且不改变账号健康态）。"""
        try:
            accounts, safe_eval, _raw, _checked_at = self._fetch_accounts_bundle()
            return accounts, safe_eval
        except Exception:
            return None, None

    def _require_aid(self, payload: dict[str, Any]) -> str | None:
        raw_id = payload.get("id")
        if not is_valid_aid(raw_id):
            return None
        return raw_id.strip()

    def _handle_upstream_mutation_status(self, status: int, action_label: str) -> dict[str, Any] | None:
        if status == 401:
            return self._error_response(502, "Muse2API 鉴权失败，请检查本机密钥配置")
        if status == 404:
            return self._error_response(404, "账号不存在")
        if status == 409:
            accounts, safe_eval = self._try_fetch_snapshot()
            return self._error_response(
                409,
                "该账号正在执行任务或检测，请稍后再试",
                raw_accounts=safe_eval,
                accounts=accounts,
            )
        if status == 400:
            return self._error_response(400, f"{action_label}参数无效或账号状态不满足条件")
        if status >= 500 or status < 200 or status >= 300:
            return self._error_response(502, f"Muse2API {action_label}失败")
        return None

    def dispatch(self, action: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        act = str(action or "").strip()
        if act not in ACTIONS:
            return self._error_response(404, "不支持的账号操作")
        data = payload if isinstance(payload, dict) else {}
        if has_forbidden_credential_fields(data):
            return self._error_response(400, "禁止经 PrismGate 传递账号凭证，请使用 Muse2API 原生插件导入")
        try:
            if act == "list":
                accounts, safe_eval, _raw, checked_at = self._fetch_accounts_bundle()
                return self._success_response(accounts, safe_eval, checked_at)
            if act == "rename":
                return self._rename(data)
            if act == "enable":
                return self._enable(data)
            if act == "delete":
                return self._delete(data)
            if act == "test":
                return self._test(data)
            if act == "keepalive":
                return self._keepalive(data)
            if act == "keepalive-all":
                return self._keepalive_all()
            if act == "web-login-start":
                return self._web_login_start(data)
            if act == "web-login-poll":
                return self._web_login_poll(data)
            if act == "web-login-cancel":
                return self._web_login_cancel(data)
            return self._error_response(404, "不支持的账号操作")
        except _MuseHttpError as exc:
            return self._error_response(exc.status_code, exc.message, offline=exc.offline)
        except Exception:
            return self._error_response(502, "Muse2API 请求处理异常")

    def _rename(self, payload: dict[str, Any]) -> dict[str, Any]:
        aid = self._require_aid(payload)
        if not aid:
            return self._error_response(400, "缺少有效的账号 ID")
        raw_label = payload.get("label")
        if not isinstance(raw_label, str):
            return self._error_response(400, "请输入有效的账号名称")
        label = _CTRL_RE.sub("", raw_label).strip()
        if not label or len(label) > _MAX_LABEL_LEN:
            return self._error_response(400, f"账号名称长度须在 1-{_MAX_LABEL_LEN} 个字符之间")
        body = json.dumps({"label": label}, ensure_ascii=False).encode("utf-8")
        status, _parsed = self._request("PATCH", f"/admin/accounts/{aid}", body=body, timeout=self._timeout)
        err = self._handle_upstream_mutation_status(status, "重命名")
        if err:
            return err
        accounts, safe_eval, _raw, checked_at = self._fetch_accounts_bundle()
        return self._success_response(accounts, safe_eval, checked_at)

    def _enable(self, payload: dict[str, Any]) -> dict[str, Any]:
        aid = self._require_aid(payload)
        if not aid:
            return self._error_response(400, "缺少有效的账号 ID")
        enabled = payload.get("enabled")
        if not isinstance(enabled, bool):
            return self._error_response(400, "enabled 参数必须为布尔值")
        body = json.dumps({"enabled": enabled}, ensure_ascii=False).encode("utf-8")
        status, _parsed = self._request("PATCH", f"/admin/accounts/{aid}", body=body, timeout=self._timeout)
        err = self._handle_upstream_mutation_status(status, "切换启停")
        if err:
            return err
        accounts, safe_eval, _raw, checked_at = self._fetch_accounts_bundle()
        return self._success_response(accounts, safe_eval, checked_at)

    def _delete(self, payload: dict[str, Any]) -> dict[str, Any]:
        aid = self._require_aid(payload)
        if not aid:
            return self._error_response(400, "缺少有效的账号 ID")
        status, _parsed = self._request("DELETE", f"/admin/accounts/{aid}", timeout=self._timeout)
        err = self._handle_upstream_mutation_status(status, "删除账号")
        if err:
            return err
        self._tracker.pop(aid)
        try:
            self._web_login().forget_profile(aid)
        except Exception:
            pass
        accounts, safe_eval, _raw, checked_at = self._fetch_accounts_bundle()
        return self._success_response(accounts, safe_eval, checked_at)

    def _web_login_start(self, payload: dict[str, Any]) -> dict[str, Any]:
        raw_id = payload.get("id")
        aid = ""
        if raw_id is not None and str(raw_id).strip():
            if not is_valid_aid(raw_id):
                return self._error_response(400, "缺少有效的账号 ID")
            aid = str(raw_id).strip()
        raw_label = payload.get("label")
        label = _CTRL_RE.sub("", str(raw_label or "")).strip()[:_MAX_LABEL_LEN] if raw_label is not None else ""
        started = self._web_login().start(account_id=aid, label=label)
        if not isinstance(started, dict) or not started.get("ok"):
            return self._error_response(400, str((started or {}).get("error") or "无法启动 Muse 网页登录"))
        return {
            "ok": True,
            "status_code": 200,
            "session_id": str(started.get("session_id") or ""),
            "status": str(started.get("status") or "pending"),
            "account_id": str(started.get("account_id") or aid),
            "reused": bool(started.get("reused")),
        }

    def _web_login_poll(self, payload: dict[str, Any]) -> dict[str, Any]:
        session_id = str(payload.get("session_id") or "").strip()
        if not session_id:
            return self._error_response(400, "缺少有效的登录会话 ID")
        polled = self._web_login().poll(session_id)
        if not isinstance(polled, dict) or not polled.get("ok"):
            return self._error_response(400, str((polled or {}).get("error") or "Muse 网页登录会话无效或已过期"))
        status = str(polled.get("status") or "pending").strip().lower()
        aid = str(polled.get("account_id") or "").strip()
        if status != "captured":
            return {
                "ok": True,
                "status_code": 200,
                "session_id": session_id,
                "status": status if status in {"pending", "expired"} else "pending",
                "account_id": aid,
            }

        cookies = polled.get("cookies") if isinstance(polled.get("cookies"), dict) else {}
        expires = polled.get("expires") if isinstance(polled.get("expires"), dict) else {}
        label = _CTRL_RE.sub("", str(polled.get("label") or "")).strip()[:_MAX_LABEL_LEN]
        if not cookies:
            return self._error_response(502, "未采集到有效的 Muse 登录会话，请重试")

        if aid:
            if not is_valid_aid(aid):
                return self._error_response(400, "账号 ID 无效")
            body = json.dumps(
                {"cookies": cookies, "expires": expires, "expected_id": aid},
                ensure_ascii=False,
            ).encode("utf-8")
            up_status, _up_parsed = self._request("POST", f"/admin/accounts/{aid}/cookies", body=body, timeout=self._timeout)
            err = self._handle_upstream_mutation_status(up_status, "更新登录")
            if err:
                return err
            target_aid = aid
        else:
            body = json.dumps(
                {"label": label or "Muse 网页账号", "cookies": cookies, "expires": expires},
                ensure_ascii=False,
            ).encode("utf-8")
            up_status, up_parsed = self._request("POST", "/admin/accounts", body=body, timeout=self._timeout)
            err = self._handle_upstream_mutation_status(up_status, "导入账号")
            if err:
                return err
            added = up_parsed.get("added") if isinstance(up_parsed.get("added"), list) else []
            first = added[0] if added and isinstance(added[0], dict) else {}
            target_aid = str(first.get("id") or "").strip()
            if not is_valid_aid(target_aid):
                return self._error_response(502, "Muse2API 未返回有效的新账号 ID")

        try:
            self._web_login().bind(session_id, target_aid)
        except Exception:
            pass

        verified = False
        try:
            t_status, t_parsed = self._request("POST", f"/admin/accounts/{target_aid}/test", body=b"{}", timeout=self._test_timeout)
            verified = bool(t_status == 200 and isinstance(t_parsed, dict) and t_parsed.get("ok") is True)
        except Exception:
            verified = False

        accounts, safe_eval, _raw, checked_at = self._fetch_accounts_bundle()
        res = self._success_response(accounts, safe_eval, checked_at)
        res["status"] = "succeeded"
        res["account_id"] = target_aid
        res["verified"] = verified
        res["mutated"] = True
        return res

    def _web_login_cancel(self, payload: dict[str, Any]) -> dict[str, Any]:
        session_id = str(payload.get("session_id") or "").strip()
        if session_id:
            try:
                self._web_login().cancel(session_id)
            except Exception:
                pass
        return {
            "ok": True,
            "status_code": 200,
            "status": "cancelled",
        }

    def _test(self, payload: dict[str, Any]) -> dict[str, Any]:
        aid = self._require_aid(payload)
        if not aid:
            return self._error_response(400, "缺少有效的账号 ID")
        status, parsed = self._request("POST", f"/admin/accounts/{aid}/test", body=b"{}", timeout=self._test_timeout)
        if status == 400:
            return self._error_response(400, "该账号缺少登录凭据，请使用 Muse2API 原生插件导入")
        err = self._handle_upstream_mutation_status(status, "账号测试")
        if err:
            return err
        accounts, safe_eval, _raw, checked_at = self._fetch_accounts_bundle()
        if parsed.get("ok") is not True:
            target = next((row for row in accounts if row["id"] == aid), None)
            if target is not None and target.get("state") == "err":
                return self._error_response(
                    400,
                    "账号会话校验失败，请使用 Muse2API 原生插件重新导入",
                    mutated=True,
                    raw_accounts=safe_eval,
                )
            return self._error_response(
                502,
                "账号会话测试未确认，请稍后重试",
                mutated=True,
                raw_accounts=safe_eval,
            )
        return self._success_response(accounts, safe_eval, checked_at)

    def _keepalive(self, payload: dict[str, Any]) -> dict[str, Any]:
        aid = self._require_aid(payload)
        if not aid:
            return self._error_response(400, "缺少有效的账号 ID")
        status, parsed = self._request(
            "POST",
            f"/admin/accounts/{aid}/keepalive",
            body=b"{}",
            timeout=self._keepalive_timeout,
        )
        now_ts = int(self._now_fn())
        if status == 409:
            self._tracker.record(aid, now_ts, "busy")
            accounts, safe_eval = self._try_fetch_snapshot()
            return self._error_response(
                409,
                "该账号正在执行任务或检测，请稍后再试",
                raw_accounts=safe_eval,
                accounts=accounts,
            )
        err = self._handle_upstream_mutation_status(status, "保活")
        if err:
            return err
        if parsed.get("busy") is True:
            self._tracker.record(aid, now_ts, "busy")
            accounts, safe_eval = self._try_fetch_snapshot()
            return self._error_response(
                409,
                "该账号正在执行任务或检测，请稍后再试",
                raw_accounts=safe_eval,
                accounts=accounts,
            )

        upstream_err = str(parsed.get("error") or "")
        if parsed.get("ok") is False and "不存在" in upstream_err:
            return self._error_response(404, "账号不存在")

        if parsed.get("ok") is True:
            self._tracker.record(aid, now_ts, "ok")
            accounts, safe_eval, _raw, checked_at = self._fetch_accounts_bundle()
            return self._success_response(accounts, safe_eval, checked_at)

        # 单号保活返回 ok!=True：绝不报成功，但仍刷新账号列表与首页/路由缓存并记录最近保活状态（不覆盖 last_keepalive_at）
        _accounts, safe_eval, raw_accounts, _checked_at = self._fetch_accounts_bundle()
        raw_target = next((a for a in raw_accounts if str(a.get("id") or "").strip() == aid), None)
        if raw_target is None:
            return self._error_response(404, "账号不存在")
        note = str(raw_target.get("note") or "")
        is_unconfirmed = ("保活未确认" in note) or ("cookies_rotated" in parsed)
        is_auth_fail = (not is_unconfirmed) and (
            raw_target.get("ok") is False
            or "认证失败" in note
            or "cookie" in upstream_err.lower()
            or "认证" in upstream_err
            or "auth" in upstream_err.lower()
            or "expired" in upstream_err.lower()
            or "过期" in upstream_err
        )
        self._tracker.record(aid, now_ts, "err" if is_auth_fail else "warn")
        if is_auth_fail:
            return self._error_response(
                400,
                "账号保活认证失败，请使用 Muse2API 原生插件重新导入",
                mutated=True,
                raw_accounts=safe_eval,
            )
        return self._error_response(
            502,
            "账号保活未确认，已保留原账号状态，请稍后重试",
            mutated=True,
            raw_accounts=safe_eval,
        )

    def _keepalive_all(self) -> dict[str, Any]:
        status, parsed = self._request(
            "POST",
            "/admin/accounts/keepalive?force=true",
            body=b"{}",
            timeout=self._keepalive_all_timeout,
        )
        err = self._handle_upstream_mutation_status(status, "全部保活")
        if err:
            return err
        if str(parsed.get("status") or "").strip().lower() == "busy":
            return self._error_response(409, "Muse2API 保活任务正在执行中，请稍候重试")
        if parsed.get("ok") is False or not isinstance(parsed.get("refreshed"), list):
            return self._error_response(502, "Muse2API 全部保活执行失败")
        skipped_raw = parsed.get("skipped")
        if skipped_raw is not None and not isinstance(skipped_raw, list):
            return self._error_response(502, "Muse2API 全部保活响应格式异常")

        run_ts = _to_unix_sec(parsed.get("checked_at")) or int(self._now_fn())
        _, safe_eval, raw_accounts, checked_at = self._fetch_accounts_bundle()
        raw_by_id = {str(a.get("id") or "").strip(): a for a in raw_accounts}

        summary: dict[str, int] = {k: 0 for k in KEEPALIVE_SUMMARY_FIELDS}

        for item in parsed.get("refreshed") or []:
            if not isinstance(item, dict):
                summary["unknown"] += 1
                continue
            aid = str(item.get("id") or "").strip()
            valid_aid = is_valid_aid(aid)
            if item.get("ok") is True:
                summary["succeeded"] += 1
                if valid_aid:
                    self._tracker.record(aid, run_ts, "ok")
            elif item.get("busy") is True:
                summary["busy"] += 1
                if valid_aid:
                    self._tracker.record(aid, run_ts, "busy")
            elif item.get("skipped") is True:
                summary["skipped"] += 1
                if valid_aid:
                    self._tracker.record(aid, run_ts, "skipped")
            elif item.get("ok") is False:
                raw_target = raw_by_id.get(aid) or {}
                note = str(raw_target.get("note") or "")
                item_err = str(item.get("error") or "")
                is_unconfirmed = ("保活未确认" in note) or ("cookies_rotated" in item)
                is_confirmed_fail = (not is_unconfirmed) and (
                    raw_target.get("ok") is False
                    or "保活认证失败" in note
                    or "认证失败" in note
                    or "cookie" in item_err.lower()
                    or "认证" in item_err
                    or "auth" in item_err.lower()
                    or "expired" in item_err.lower()
                    or "过期" in item_err
                    or "不存在" in item_err
                    or item.get("busy") is False
                )
                if is_confirmed_fail:
                    summary["failed"] += 1
                    if valid_aid:
                        self._tracker.record(aid, run_ts, "err")
                else:
                    summary["unknown"] += 1
                    if valid_aid:
                        self._tracker.record(aid, run_ts, "warn")
            else:
                summary["unknown"] += 1
                if valid_aid:
                    self._tracker.record(aid, run_ts, "warn")

        for item in skipped_raw or []:
            if not isinstance(item, dict):
                summary["unknown"] += 1
                continue
            summary["skipped"] += 1
            aid = str(item.get("id") or "").strip()
            if is_valid_aid(aid):
                self._tracker.record(aid, run_ts, "skipped")

        key = self._current_key()
        secrets = (key,) if key else ()
        accounts: list[dict[str, Any]] = []
        for raw_acc in raw_accounts:
            row = self._normalize_account(raw_acc, float(checked_at), secrets)
            if row is not None:
                accounts.append(row)
        partial = (summary["failed"] + summary["unknown"] + summary["busy"]) > 0
        return self._success_response(
            accounts,
            safe_eval,
            checked_at,
            summary=summary,
            partial=partial,
        )
