# -*- coding: utf-8 -*-
"""PrismGate /api 管理路由权限：可信控制会话、Host、Origin 与 Fetch Metadata。

设计原则：
- 仅约束本机管理接口 `/api/*`，绝不改写 `/v1` 鉴权、受保护媒体或 CORS 契约；
- 控制台首页签发 HttpOnly + SameSite=Strict 会话，浏览器同源调用必须携带；
- 本机非浏览器客户端（现有 check、MCP、二次启动 window/show）在回环 Host 下保持可用；
- 跨站 Origin / Fetch Metadata、DNS 重绑定 Host、转发头一律拒绝敏感操作；
- 未获完整信任的请求不得看到主 API Key 等密钥信息。
"""
from __future__ import annotations

import re
import secrets
import threading
import time
from collections.abc import Mapping
from http.cookies import CookieError, SimpleCookie
from typing import Any

COOKIE_NAME = "pg_console_session"
SESSION_IDLE_SECONDS = 12 * 3600
MAX_SESSIONS = 64

_CONTROL_OR_SPACE_RE = re.compile(r"[\s\x00-\x1f\x7f]")
_LEGACY_ASSET_READ_RE = re.compile(r"^/api/v1-gateway/assets/([^/]+)$")
_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost"})

_MCP_GET_PATHS = frozenset({
    "/api/v1-gateway/capabilities",
    "/api/v1-gateway/route-preview",
    "/api/v1-gateway/analytics",
})
_MCP_POST_PATHS = frozenset({
    "/api/v1-gateway/tasks/cancel",
})
_WINDOW_SHOW_PATH = "/api/window/show"
_ACCOUNT_PROXY_PREFIXES = (
    "/api/grok-accounts/",
    "/api/muse-accounts/",
)
_SECRET_PATHS = frozenset({
    "/api/v1-gateway",
    "/api/v1-gateway/key",
    "/api/v1-gateway/keys",
})
_SENSITIVE_GET_PATHS = frozenset({
    "/api/v1-gateway",
    "/api/v1-gateway/keys",
    "/api/v1-gateway/assets",
    "/api/v1-gateway/diagnostics",
    "/api/v1-gateway/history",
    "/api/admin-auth",
    "/api/account-sync",
    "/api/logs",
    "/api/colab/status",
})
_FORWARD_HEADERS = (
    "Forwarded",
    "X-Forwarded-For",
    "X-Forwarded-Host",
    "X-Forwarded-Proto",
    "X-Real-IP",
)
_ALLOWED_FETCH_SITES = frozenset({"same-origin", "none"})
_DENIED_FETCH_SITES = frozenset({"cross-site", "same-site"})


class ControlSessionStore:
    """进程内可信控制会话，不落盘、不接触真实配置。"""

    def __init__(
        self,
        *,
        idle_seconds: float = SESSION_IDLE_SECONDS,
        max_sessions: int = MAX_SESSIONS,
    ) -> None:
        self.idle_seconds = float(idle_seconds)
        self.max_sessions = int(max_sessions)
        self._lock = threading.Lock()
        self._sessions: dict[str, float] = {}

    def clear(self) -> None:
        with self._lock:
            self._sessions.clear()

    def _purge_locked(self, now: float) -> None:
        expired = [sid for sid, expiry in self._sessions.items() if expiry <= now]
        for sid in expired:
            del self._sessions[sid]

    def issue(self, existing: str = "") -> str:
        now = time.monotonic()
        token = secrets.token_urlsafe(32)
        with self._lock:
            self._purge_locked(now)
            if existing:
                self._sessions.pop(existing, None)
            if len(self._sessions) >= self.max_sessions:
                oldest = min(self._sessions, key=self._sessions.get)
                self._sessions.pop(oldest, None)
            self._sessions[token] = now + self.idle_seconds
        return token

    def touch(self, sid: str) -> bool:
        token = str(sid or "").strip()
        if not token:
            return False
        now = time.monotonic()
        with self._lock:
            self._purge_locked(now)
            expiry = self._sessions.get(token)
            if expiry is None or expiry <= now:
                self._sessions.pop(token, None)
                return False
            self._sessions[token] = now + self.idle_seconds
            return True


_SESSION_STORE = ControlSessionStore()


def session_store() -> ControlSessionStore:
    return _SESSION_STORE


def is_protected_media_read_path(path: str) -> bool:
    """兼容旧入口的受保护媒体读取，继续走 /v1 鉴权，不纳入管理会话。"""
    return isinstance(path, str) and bool(_LEGACY_ASSET_READ_RE.fullmatch(path))


def is_management_api_path(path: str) -> bool:
    if not isinstance(path, str) or not path.startswith("/api/"):
        return False
    if "\\" in path or _CONTROL_OR_SPACE_RE.search(path) or "/../" in path or path.endswith("/.."):
        return False
    return not is_protected_media_read_path(path)


def is_account_proxy_path(path: str) -> bool:
    return isinstance(path, str) and path.startswith(_ACCOUNT_PROXY_PREFIXES)


def is_mcp_legal_call(method: str, path: str) -> bool:
    verb = str(method or "").strip().upper()
    if verb == "GET":
        return path in _MCP_GET_PATHS
    if verb == "POST":
        return path in _MCP_POST_PATHS
    return False


def is_window_show_path(path: str) -> bool:
    return path == _WINDOW_SHOW_PATH


def is_secret_path(path: str) -> bool:
    if path in _SECRET_PATHS:
        return True
    return isinstance(path, str) and path.startswith("/api/v1-gateway/history")


def is_sensitive_get_path(path: str) -> bool:
    if path in _SENSITIVE_GET_PATHS:
        return True
    return isinstance(path, str) and (
        path.startswith("/api/v1-gateway/history/") or path.startswith("/api/v1-gateway/assets/")
    )


def parse_cookie_header(raw: Any) -> str:
    if not isinstance(raw, str) or not raw.strip():
        return ""
    try:
        cookies = SimpleCookie()
        cookies.load(raw)
    except CookieError:
        return ""
    morsel = cookies.get(COOKIE_NAME)
    if morsel is None:
        return ""
    return str(morsel.value or "").strip()


def format_session_cookie(token: str) -> str:
    value = str(token or "").strip()
    return f"{COOKIE_NAME}={value}; Path=/; HttpOnly; SameSite=Strict"


def allowed_hosts(port: int) -> frozenset[str]:
    p = int(port)
    return frozenset({f"127.0.0.1:{p}", f"localhost:{p}"})


def console_origins(port: int) -> frozenset[str]:
    p = int(port)
    return frozenset({f"http://127.0.0.1:{p}", f"http://localhost:{p}"})


def normalize_host(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    return raw.strip().lower()


def host_is_trusted(host: Any, port: int) -> bool:
    value = normalize_host(host)
    if not value or _CONTROL_OR_SPACE_RE.search(value):
        return False
    if value not in allowed_hosts(port):
        return False
    hostname = value.rsplit(":", 1)[0]
    return hostname in _LOOPBACK_HOSTS


def origin_is_console(origin: Any, host: Any, port: int) -> bool:
    if not isinstance(origin, str) or origin != origin.strip():
        return False
    if origin.lower() in {"null", "*"}:
        return False
    expected_host = normalize_host(host)
    if not host_is_trusted(expected_host, port):
        return False
    return origin == f"http://{expected_host}" and origin in console_origins(port)


def _header(headers: Mapping[str, Any] | None, name: str) -> str | None:
    if headers is None:
        return None
    getter = getattr(headers, "get", None)
    if not callable(getter):
        return None
    value = getter(name)
    if value is None:
        return None
    return str(value)


def has_forwarding_headers(headers: Mapping[str, Any] | None) -> bool:
    for name in _FORWARD_HEADERS:
        value = _header(headers, name)
        if value is not None and str(value).strip():
            return True
    return False


def fetch_site(headers: Mapping[str, Any] | None) -> str | None:
    raw = _header(headers, "Sec-Fetch-Site")
    if raw is None:
        return None
    return raw.strip().lower()


def fetch_mode(headers: Mapping[str, Any] | None) -> str | None:
    raw = _header(headers, "Sec-Fetch-Mode")
    if raw is None:
        return None
    return raw.strip().lower()


def is_browser_request(headers: Mapping[str, Any] | None) -> bool:
    if _header(headers, "Origin") is not None:
        return True
    for name in ("Sec-Fetch-Site", "Sec-Fetch-Mode", "Sec-Fetch-Dest", "Sec-Fetch-User"):
        if _header(headers, name) is not None:
            return True
    return False


def is_console_browser_request(headers: Mapping[str, Any] | None, port: int) -> bool:
    host = _header(headers, "Host")
    origin = _header(headers, "Origin")
    site = fetch_site(headers)
    if origin is not None and origin_is_console(origin, host, port):
        return True
    if site in _ALLOWED_FETCH_SITES and host_is_trusted(host, port):
        return True
    return False


def _deny(status: int, error: str) -> dict[str, Any]:
    return {
        "ok": False,
        "allowed": False,
        "status": int(status),
        "error": error,
        "reveal_secrets": False,
        "issue_session": False,
    }


def _allow(*, reveal_secrets: bool) -> dict[str, Any]:
    return {
        "ok": True,
        "allowed": True,
        "status": 200,
        "error": "",
        "reveal_secrets": bool(reveal_secrets),
        "issue_session": False,
    }


def authorize_console_document(headers: Mapping[str, Any] | None, port: int) -> dict[str, Any]:
    """桌面首开与本地控制台静态资源：校验 Host / 跨站 Fetch Metadata，并允许签发会话。"""
    if has_forwarding_headers(headers):
        return _deny(403, "仅允许本机控制台访问")
    host = _header(headers, "Host")
    if not host_is_trusted(host, port):
        return _deny(403, "仅允许本机控制台访问")
    site = fetch_site(headers)
    if site in _DENIED_FETCH_SITES:
        return _deny(403, "仅允许本机控制台访问")
    origin = _header(headers, "Origin")
    if origin is not None and not origin_is_console(origin, host, port):
        return _deny(403, "仅允许本机控制台访问")
    result = _allow(reveal_secrets=False)
    result["issue_session"] = True
    return result


def authorize_management_request(
    method: str,
    path: str,
    headers: Mapping[str, Any] | None,
    port: int,
    *,
    store: ControlSessionStore | None = None,
) -> dict[str, Any]:
    """校验 /api 管理请求。媒体读取与 /v1 不在此函数范围内。"""
    verb = str(method or "").strip().upper()
    if is_protected_media_read_path(path) or not is_management_api_path(path):
        return _allow(reveal_secrets=True)

    if has_forwarding_headers(headers):
        return _deny(403, "仅允许本机控制台访问")

    host = _header(headers, "Host")
    if not host_is_trusted(host, port):
        return _deny(403, "仅允许本机控制台访问")

    site = fetch_site(headers)
    if site is not None and site not in _ALLOWED_FETCH_SITES:
        return _deny(403, "仅允许本机控制台访问")

    origin = _header(headers, "Origin")
    origin_present = origin is not None
    origin_ok = bool(origin_present and origin_is_console(origin, host, port))
    if origin_present and str(origin).strip().lower() in {"null", "*"}:
        return _deny(403, "仅允许本机控制台访问")

    browser = is_browser_request(headers)
    local_tool = (not browser) and host_is_trusted(host, port)
    account_proxy = is_account_proxy_path(path)
    mutating = verb not in {"GET", "HEAD"}

    # 变更类请求：一旦带 Origin，必须是控制台来源。
    # GET 保留既有 CORS 契约：外站 Origin 仍返回 200，且绝不附加 CORS 头。
    if mutating and origin_present and not origin_ok:
        return _deny(403, "仅允许本机控制台访问")

    sessions = store if store is not None else _SESSION_STORE
    cookie_sid = parse_cookie_header(_header(headers, "Cookie"))
    session_ok = sessions.touch(cookie_sid) if cookie_sid else False
    console_browser = is_console_browser_request(headers, port)

    # Grok/Muse 账号代理沿用各自会话；MCP 与 window/show 的本机非浏览器调用保持可用。
    needs_session = False
    if account_proxy:
        needs_session = False
    elif local_tool:
        needs_session = False
    elif console_browser:
        needs_session = True
    elif mutating and browser:
        needs_session = True

    if needs_session and not session_ok:
        return _deny(401, "缺少可信控制会话")

    fully_trusted = bool(local_tool or session_ok)
    reveal = fully_trusted
    if is_secret_path(path) and not fully_trusted:
        reveal = False

    # 敏感 GET：控制台浏览器必须持会话；外站 Origin 的契约探测可读到非密钥字段。
    if (
        not mutating
        and is_sensitive_get_path(path)
        and browser
        and not session_ok
        and not local_tool
        and not (origin_present and not origin_ok)
        and not account_proxy
    ):
        return _deny(401, "缺少可信控制会话")

    return _allow(reveal_secrets=reveal)


def redact_gateway_info(info: Mapping[str, Any] | None, *, reveal_secrets: bool) -> dict[str, Any]:
    data = dict(info or {})
    if not reveal_secrets and "api_key" in data:
        data["api_key"] = ""
    return data


def redact_created_key(payload: Mapping[str, Any] | None, *, reveal_secrets: bool) -> dict[str, Any]:
    data = dict(payload or {})
    if reveal_secrets:
        return data
    key_obj = data.get("key")
    if isinstance(key_obj, Mapping):
        redacted = dict(key_obj)
        if "api_key" in redacted:
            redacted["api_key"] = ""
        data["key"] = redacted
    return data
