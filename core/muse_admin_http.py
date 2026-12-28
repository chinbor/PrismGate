# -*- coding: utf-8 -*-
"""本机 Muse2API 账号托管 HTTP 层：仿 Grok 管理安全约束、会话校验、脱敏白名单与缓存联动。"""
from __future__ import annotations

import json
import secrets
import threading
import time
from collections.abc import Callable
from http.cookies import CookieError, SimpleCookie
from typing import Any

from core import account_probe
from core.model_catalog import invalidate_models_cache
from core.muse_accounts import (
    ACCOUNT_WHITELIST_FIELDS,
    ACTIONS,
    ALLOWED_KEEPALIVE_STATUSES,
    ALLOWED_STATES,
    KEEPALIVE_SUMMARY_FIELDS,
    MUTATION_ACTIONS,
    MuseAccounts,
    accounts_fingerprint,
    has_forbidden_credential_fields,
    trusted_muse_urls,
)
from core.v1_gateway import invalidate_model_index


def _new_client() -> MuseAccounts:
    return MuseAccounts()


def _filter_account_row(row: Any) -> dict[str, Any] | None:
    if not isinstance(row, dict):
        return None
    aid = str(row.get("id") or "").strip()
    if not aid:
        return None
    state = str(row.get("state") or "unknown").strip().lower()
    if state not in ALLOWED_STATES:
        state = "unknown"
    ka_status = row.get("last_keepalive_status")
    if ka_status is not None:
        ka_s = str(ka_status).strip().lower()
        ka_status = ka_s if ka_s in ALLOWED_KEEPALIVE_STATUSES else None
    out: dict[str, Any] = {
        "id": aid,
        "label": str(row.get("label") or aid),
        "enabled": bool(row.get("enabled")),
        "state": state,
        "usable": bool(row.get("usable")),
        "video_usable": bool(row.get("video_usable")),
        "expires_at": int(row["expires_at"]) if isinstance(row.get("expires_at"), (int, float)) and not isinstance(row.get("expires_at"), bool) and row["expires_at"] > 0 else None,
        "video_cooldown_until": int(row["video_cooldown_until"]) if isinstance(row.get("video_cooldown_until"), (int, float)) and not isinstance(row.get("video_cooldown_until"), bool) and row["video_cooldown_until"] > 0 else None,
        "one_tap_due": bool(row.get("one_tap_due")),
        "last_keepalive_at": int(row["last_keepalive_at"]) if isinstance(row.get("last_keepalive_at"), (int, float)) and not isinstance(row.get("last_keepalive_at"), bool) and row["last_keepalive_at"] > 0 else None,
        "last_keepalive_status": ka_status,
        "last_keepalive_action_at": int(row["last_keepalive_action_at"]) if isinstance(row.get("last_keepalive_action_at"), (int, float)) and not isinstance(row.get("last_keepalive_action_at"), bool) and row["last_keepalive_action_at"] > 0 else None,
        "keepalive_kind": str(row.get("keepalive_kind") or "none").strip().lower() if str(row.get("keepalive_kind") or "none").strip().lower() in {"success", "transient", "reauth", "busy", "skipped", "none"} else "none",
        "needs_reauth": bool(row.get("needs_reauth")),
        "transient_failure": bool(row.get("transient_failure")),
        "reason": str(row.get("reason") or "unknown"),
    }
    return {k: out[k] for k in ACCOUNT_WHITELIST_FIELDS}


def _filter_keepalive_summary(raw: Any) -> dict[str, int]:
    src = raw if isinstance(raw, dict) else {}
    out: dict[str, int] = {}
    for key in KEEPALIVE_SUMMARY_FIELDS:
        val = src.get(key)
        if isinstance(val, bool) or not isinstance(val, int) or val < 0:
            out[key] = 0
        else:
            out[key] = int(val)
    return out


class MuseAdminSessions:
    IDLE_SECONDS = 1800
    MAX_SESSIONS = 32
    COOKIE = "pg_muse_session"
    ACTIONS = ACTIONS

    def __init__(
        self,
        factory: Callable[[], Any] = _new_client,
        on_sync: Callable[..., Any] | None = None,
    ) -> None:
        self._factory = factory
        self._on_sync = on_sync
        self._lock = threading.Lock()
        self._sessions: dict[str, tuple[Any, float]] = {}
        self._last_fingerprint: tuple[Any, ...] | None = None
        self._last_offline = False

    def invalidate_all(self) -> None:
        with self._lock:
            self._sessions.clear()

    def _lookup(self, sid: str) -> Any | None:
        now = time.monotonic()
        with self._lock:
            for key, (_, expiry) in list(self._sessions.items()):
                if expiry <= now:
                    del self._sessions[key]
            entry = self._sessions.get(sid)
            if not entry:
                return None
            client, _ = entry
            self._sessions[sid] = (client, now + self.IDLE_SECONDS)
            return client

    def _remember(self, old_sid: str, client: Any) -> str:
        new_sid = secrets.token_urlsafe(32)
        with self._lock:
            if old_sid:
                self._sessions.pop(old_sid, None)
            if len(self._sessions) >= self.MAX_SESSIONS:
                self._sessions.pop(next(iter(self._sessions)))
            self._sessions[new_sid] = (client, time.monotonic() + self.IDLE_SECONDS)
        return new_sid

    def _invalidate_routing_caches(self) -> None:
        invalidate_models_cache("muse2api")
        account_probe.invalidate_tier_capabilities_cache()
        invalidate_model_index()

    def _sync_after_result(
        self,
        action: str,
        *,
        accounts: list[dict[str, Any]] | None = None,
        raw_accounts: list[dict[str, Any]] | None = None,
        checked_at: int | None = None,
        offline: bool = False,
        force_changed: bool = False,
    ) -> None:
        changed = force_changed or (action in MUTATION_ACTIONS)
        if accounts is not None:
            fp = accounts_fingerprint(accounts)
            with self._lock:
                if self._last_fingerprint != fp or self._last_offline:
                    changed = True
                self._last_fingerprint = fp
                self._last_offline = False
        elif offline:
            with self._lock:
                if not self._last_offline:
                    changed = True
                self._last_offline = True
                self._last_fingerprint = None
        elif force_changed:
            with self._lock:
                self._last_fingerprint = None

        if changed:
            self._invalidate_routing_caches()
        if self._on_sync is not None:
            try:
                self._on_sync(
                    raw_accounts,
                    changed=changed,
                    offline=offline,
                    now=float(checked_at) if checked_at is not None else time.time(),
                )
            except Exception:
                pass

    def handle(self, handler: Any, action: str) -> None:
        def reply(status: int, data: dict[str, Any], cookie: str | None = None) -> None:
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            try:
                handler.send_response(status)
                handler.send_header("Content-Type", "application/json; charset=utf-8")
                handler.send_header("Cache-Control", "no-store")
                if cookie is not None:
                    clear = "; Max-Age=0" if not cookie else ""
                    handler.send_header(
                        "Set-Cookie",
                        f"{self.COOKIE}={cookie}; Path=/api/muse-accounts/; HttpOnly; SameSite=Strict{clear}",
                    )
                handler.send_header("Content-Length", str(len(body)))
                handler.end_headers()
                handler.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                return

        body_read = False

        def drain_small_body() -> None:
            nonlocal body_read
            if body_read:
                return
            body_read = True
            try:
                clen = int(handler.headers.get("Content-Length", "0"))
                if 0 < clen <= 131072:
                    handler.rfile.read(clen)
            except (ValueError, BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                pass

        def error(status: int, message: str, cookie: str | None = None) -> None:
            drain_small_body()
            reply(status, {"ok": False, "error": str(message or "Muse 账号操作失败")}, cookie)

        headers = handler.headers
        host = headers.get("Host", "").lower()
        port = handler.server.server_port
        if (
            host not in {f"127.0.0.1:{port}", f"localhost:{port}"}
            or headers.get("Origin") != f"http://{host}"
            or headers.get("Sec-Fetch-Site", "same-origin") != "same-origin"
        ):
            return error(403, "仅允许本机控制台访问")

        if action not in self.ACTIONS:
            return error(404, "不支持的账号操作")

        if headers.get_content_type() != "application/json":
            return error(415, "只接受 JSON 请求")

        try:
            length = int(headers.get("Content-Length", "0"))
            if not 0 < length <= 65536:
                return error(413, "请求长度超出限制")
            raw_body = handler.rfile.read(length)
            body_read = True
            payload = json.loads(raw_body.decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError
            cookies = SimpleCookie(headers.get("Cookie", ""))
            sid = cookies[self.COOKIE].value if self.COOKIE in cookies else ""
        except (CookieError, ValueError, RecursionError, UnicodeDecodeError):
            return error(400, "请求格式错误")

        if has_forbidden_credential_fields(payload):
            return error(400, "禁止经 PrismGate 传递账号凭证，请使用 Muse2API 原生插件导入")

        client = self._lookup(sid)
        new_cookie: str | None = None
        if client is None:
            if action == "list":
                client = self._factory()
                new_cookie = self._remember(sid, client)
            else:
                return error(401, "会话已失效，请先刷新 Muse 账号列表", "" if sid else None)

        try:
            result = client.dispatch(action, payload)
        except Exception:
            self._sync_after_result(action, offline=True)
            return error(502, "无法连接 Muse2API，请检查服务是否已启动", new_cookie)

        if not isinstance(result, dict):
            return error(502, "Muse2API 响应异常", new_cookie)

        if not result.get("ok"):
            status_code = int(result.get("status_code") or 400)
            offline = bool(result.get("offline"))
            mutated = bool(result.get("mutated"))
            raw_accs = result.get("raw_accounts") if isinstance(result.get("raw_accounts"), list) else None
            err_accs = (
                [
                    row
                    for row in (_filter_account_row(item) for item in (result.get("accounts") or []))
                    if row is not None
                ]
                if isinstance(result.get("accounts"), list)
                else None
            )
            if offline or mutated or raw_accs is not None:
                self._sync_after_result(
                    action,
                    accounts=err_accs,
                    raw_accounts=raw_accs,
                    offline=offline,
                    force_changed=mutated,
                )
            return error(status_code, str(result.get("error") or "Muse 账号操作失败"), new_cookie)

        if action == "web-login-start":
            return reply(200, {
                "ok": True,
                "session_id": str(result.get("session_id") or ""),
                "status": str(result.get("status") or "pending"),
                "account_id": str(result.get("account_id") or ""),
                "reused": bool(result.get("reused")),
            }, new_cookie)

        if action == "web-login-cancel":
            return reply(200, {
                "ok": True,
                "status": "cancelled",
            }, new_cookie)

        if action == "web-login-poll" and str(result.get("status") or "") != "succeeded":
            return reply(200, {
                "ok": True,
                "session_id": str(result.get("session_id") or ""),
                "status": str(result.get("status") or "pending"),
                "account_id": str(result.get("account_id") or ""),
            }, new_cookie)

        filtered_accounts = [
            row
            for row in (_filter_account_row(item) for item in (result.get("accounts") or []))
            if row is not None
        ]
        raw_accounts = (
            [item for item in result["raw_accounts"] if isinstance(item, dict)]
            if isinstance(result.get("raw_accounts"), list)
            else None
        )
        checked_at = int(result.get("checked_at") or time.time())
        client_port = getattr(client, "port", 18610)
        try:
            extension_url, admin_url = trusted_muse_urls(int(client_port))
        except Exception:
            extension_url, admin_url = trusted_muse_urls()

        self._sync_after_result(
            action,
            accounts=filtered_accounts,
            raw_accounts=raw_accounts,
            checked_at=checked_at,
            force_changed=(action == "web-login-poll" and str(result.get("status") or "") == "succeeded"),
        )

        response_data: dict[str, Any] = {
            "ok": True,
            "accounts": filtered_accounts,
            "extension_url": extension_url,
            "admin_url": admin_url,
            "checked_at": checked_at,
        }
        if action == "web-login-poll":
            response_data["status"] = "succeeded"
            response_data["account_id"] = str(result.get("account_id") or "")
            response_data["verified"] = bool(result.get("verified"))
        if action == "keepalive-all":
            summary = _filter_keepalive_summary(result.get("summary"))
            response_data["summary"] = summary
            response_data["partial"] = bool(
                result.get("partial")
                or summary["failed"] > 0
                or summary["unknown"] > 0
                or summary["busy"] > 0
            )
        reply(200, response_data, new_cookie)
