# -*- coding: utf-8 -*-
"""PrismGate /v1 跨域白名单（CORS）、可信媒体绝对地址与受保护资产下载校验。

设计原则：
- 默认安全：未显式配置来源白名单时拒绝所有跨域请求，始终拒绝 `*`、`null` 与非法来源；
- 最小暴露面：仅面向 `/v1/*` 数据接口及受保护媒体读取端点（`/v1/assets/{id}` 与兼容旧入口
  `/api/v1-gateway/assets/{id}`）启用 CORS，绝不对管理接口 `/api/*` 开放跨域；
- 绝不以本机 Host / 来源替代认证，绝不信任任意 `Host` / `X-Forwarded-Host` 生成对外媒体 URL，
  绝不在 URL 中携带密钥。
"""
from __future__ import annotations

import os
import re
import urllib.parse
from collections.abc import Mapping, Sequence
from typing import Any

ENV_CORS_ORIGINS = "GM_V1_CORS_ORIGINS"
ENV_PUBLIC_BASE_URL = "GM_V1_PUBLIC_BASE_URL"

V1_CORS_ALLOW_HEADERS = (
    "Authorization, Content-Type, Accept, X-API-Key, X-Goog-Api-Key, "
    "Idempotency-Key, X-Client-Id, X-Task-Priority, X-Routing-Strategy, Range"
)
V1_CORS_EXPOSE_HEADERS = "Content-Type, Content-Length, Content-Disposition, Accept-Ranges, Content-Range"
V1_CORS_MAX_AGE = "600"

_ASSET_ID_RE = re.compile(r"^[0-9a-f]{32}$")
_LOCAL_ASSET_PATH_RE = re.compile(r"^/(?:v1|api/v1-gateway)/assets/([0-9a-f]{32})$")
_MANAGER_ASSET_PATH_RE = re.compile(r"^/(?:v1|api/v1-gateway)/assets(?:/|$)")
_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}
LOCAL_ASSET_INPUT_REJECT_REASON = (
    "包含本机受保护素材引用，当前无法在生成时安全解析或授权，请重新选择素材"
)
_LEGACY_ASSET_ROUTE_RE = re.compile(r"^/api/v1-gateway/assets/([^/]+)$")
_V1_ASSET_ROUTE_RE = re.compile(r"^/v1/assets/([^/]+)$")
_V1_TASK_GET_RE = re.compile(r"^/v1/(?:images/tasks|videos|audio/tasks)/[^/]+$")
_V1_TASK_CANCEL_RE = re.compile(r"^/v1/tasks/[^/]+/cancel$")
_CONTROL_OR_SPACE_RE = re.compile(r"[\s\x00-\x1f\x7f]")

_EXACT_V1_CORS_METHODS: dict[str, tuple[str, ...]] = {
    "/v1/models": ("GET", "HEAD", "OPTIONS"),
    "/v1/chat/completions": ("POST", "OPTIONS"),
    "/v1/images/generations": ("POST", "OPTIONS"),
    "/v1/images/tasks": ("POST", "OPTIONS"),
    "/v1/videos": ("POST", "OPTIONS"),
    "/v1/audio/tasks": ("POST", "OPTIONS"),
    "/v1/audio/speech": ("POST", "OPTIONS"),
    "/v1/audio/transcriptions": ("POST", "OPTIONS"),
}


def is_valid_asset_id(raw: Any) -> bool:
    """校验资产 ID 是否严格为 32 位小写十六进制字符串。"""
    return isinstance(raw, str) and bool(_ASSET_ID_RE.fullmatch(raw))


def normalize_origin(raw: Any) -> str | None:
    """严格校验并规范化显式 Origin（仅允许 http/https 的 scheme://host[:port]）。"""
    if not isinstance(raw, str):
        return None
    val = raw.strip()
    if not val or _CONTROL_OR_SPACE_RE.search(val):
        return None
    low = val.lower()
    if low in ("*", "null"):
        return None
    try:
        parsed = urllib.parse.urlsplit(val)
    except Exception:
        return None
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    if parsed.path or parsed.query or parsed.fragment:
        return None
    host = (parsed.hostname or "").strip().lower()
    if not host or "*" in host or _CONTROL_OR_SPACE_RE.search(host):
        return None
    if any(ch in host for ch in ("/", "\\", "@", "?")):
        return None
    try:
        port = parsed.port
    except ValueError:
        return None
    if port is not None and not (1 <= port <= 65535):
        return None
    host_fmt = f"[{host}]" if ":" in host else host
    if port is None or (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        return f"{scheme}://{host_fmt}"
    return f"{scheme}://{host_fmt}:{port}"


def parse_allowed_origins(raw: Any) -> tuple[str, ...]:
    """解析来源白名单配置（支持列表或逗号/分号/换行分隔字符串），自动剔除非合法项。"""
    items: list[Any]
    if raw is None:
        return ()
    if isinstance(raw, str):
        items = re.split(r"[,;\r\n]+", raw)
    elif isinstance(raw, (list, tuple, set)):
        items = list(raw)
    else:
        return ()

    out: list[str] = []
    seen: set[str] = set()
    for item in items:
        norm = normalize_origin(item)
        if norm and norm not in seen:
            seen.add(norm)
            out.append(norm)
    return tuple(out)


def get_allowed_origins(
    settings: Mapping[str, Any] | None = None,
    environ: Mapping[str, str] | None = None,
) -> tuple[str, ...]:
    """读取生效的明确来源白名单（环境变量 GM_V1_CORS_ORIGINS 优先于 settings.json）。"""
    env = os.environ if environ is None else environ
    env_raw = env.get(ENV_CORS_ORIGINS)
    if env_raw is not None and env_raw.strip():
        return parse_allowed_origins(env_raw)
    if isinstance(settings, Mapping):
        return parse_allowed_origins(settings.get("v1_cors_allowed_origins"))
    return ()


def match_allowed_origin(request_origin: str | None, allowed_origins: Sequence[str]) -> str | None:
    """匹配请求头 Origin 是否命中白名单；未命中或非法时返回 None。"""
    if not allowed_origins or not request_origin:
        return None
    if request_origin != request_origin.strip():
        return None
    norm = normalize_origin(request_origin)
    if not norm:
        return None
    allowed_set = {a for a in allowed_origins if a}
    return norm if norm in allowed_set else None


def is_v1_cors_path(path: str) -> bool:
    """判断路径是否属于允许启用 CORS 的 v1 数据接口或受保护媒体读取范围。

    管理接口（如 /api/status、/api/settings、/api/v1-gateway/assets 列表、
    /api/v1-gateway/keys、/api/admin-auth 等）一律返回 False。
    """
    if not isinstance(path, str) or not path.startswith("/"):
        return False
    if "\\" in path or _CONTROL_OR_SPACE_RE.search(path) or "/../" in path or path.endswith("/.."):
        return False
    if path.startswith("/v1/"):
        return True
    if _LEGACY_ASSET_ROUTE_RE.fullmatch(path):
        return True
    return False


def cors_allowed_methods(path: str) -> tuple[str, ...] | None:
    """返回已知 v1 数据/受保护媒体路径允许的 HTTP 方法；非开放或未知路径返回 None。"""
    if not is_v1_cors_path(path):
        return None
    if path in _EXACT_V1_CORS_METHODS:
        return _EXACT_V1_CORS_METHODS[path]
    if _V1_ASSET_ROUTE_RE.fullmatch(path) or _LEGACY_ASSET_ROUTE_RE.fullmatch(path):
        return ("GET", "HEAD", "OPTIONS")
    if _V1_TASK_GET_RE.fullmatch(path):
        return ("GET", "OPTIONS")
    if _V1_TASK_CANCEL_RE.fullmatch(path):
        return ("POST", "OPTIONS")
    return None


def _parse_base_url_parts(raw: Any) -> tuple[str, str, int, str, str] | None:
    """解析并校验可信基址，返回 (scheme, host, norm_port, base_path, canonical_url)。"""
    if not isinstance(raw, str):
        return None
    val = raw.strip()
    if not val or _CONTROL_OR_SPACE_RE.search(val):
        return None
    try:
        parsed = urllib.parse.urlsplit(val)
    except Exception:
        return None
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    if parsed.query or parsed.fragment:
        return None
    host = (parsed.hostname or "").strip().lower()
    if not host or "*" in host or _CONTROL_OR_SPACE_RE.search(host):
        return None
    if any(ch in host for ch in ("/", "\\", "@", "?")):
        return None
    try:
        port = parsed.port
    except ValueError:
        return None
    if port is not None and not (1 <= port <= 65535):
        return None
    path = parsed.path or ""
    if "\\" in path or "/../" in path or path.endswith("/..") or path == "..":
        return None
    segments = [seg for seg in path.split("/") if seg]
    if any(seg in (".", "..") for seg in segments):
        return None
    base_path = ("/" + "/".join(segments)) if segments else ""
    norm_port = port if port is not None else (443 if scheme == "https" else 80)
    host_fmt = f"[{host}]" if ":" in host else host
    if (scheme == "http" and norm_port == 80) or (scheme == "https" and norm_port == 443):
        origin = f"{scheme}://{host_fmt}"
    else:
        origin = f"{scheme}://{host_fmt}:{norm_port}"
    canonical = f"{origin}{base_path}" if base_path else origin
    return scheme, host, norm_port, base_path, canonical


def normalize_public_base_url(raw: Any) -> str | None:
    """校验并规范化可信对外基址（仅允许 http/https，无凭据/query/fragment/路径穿越）。"""
    parts = _parse_base_url_parts(raw)
    return parts[4] if parts else None


def resolve_public_base_url(
    settings: Mapping[str, Any] | None = None,
    *,
    default_port: int = 18999,
    environ: Mapping[str, str] | None = None,
) -> str:
    """解析可信的对外基址；绝不信任请求头中的 Host 或 X-Forwarded-Host。"""
    env = os.environ if environ is None else environ
    env_base = normalize_public_base_url(env.get(ENV_PUBLIC_BASE_URL))
    if env_base:
        return env_base
    if isinstance(settings, Mapping):
        cfg_base = normalize_public_base_url(settings.get("v1_public_base_url"))
        if cfg_base:
            return cfg_base
    return f"http://127.0.0.1:{int(default_port)}"


def extract_local_asset_id(url: Any) -> str | None:
    """提取本地落盘资产 ID（兼容新路径 /v1/assets/{id} 与历史相对路径 /api/v1-gateway/assets/{id}）。"""
    if not isinstance(url, str):
        return None
    m = _LOCAL_ASSET_PATH_RE.fullmatch(url.strip())
    return m.group(1) if m else None


def _normalize_media_path(path: str) -> str:
    raw = urllib.parse.unquote(str(path or "")).replace("\\", "/")
    parts: list[str] = []
    for seg in raw.split("/"):
        if seg in ("", "."):
            continue
        if seg == "..":
            if parts:
                parts.pop()
            continue
        parts.append(seg)
    return "/" + "/".join(parts) if parts else "/"


def _is_loopback_host(host: str) -> bool:
    value = str(host or "").strip().lower().rstrip(".")
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    return value in _LOOPBACK_HOSTS or value.startswith("127.")


def _manager_asset_path_after_base(path: str, base_path: str) -> str:
    norm_path = _normalize_media_path(path)
    prefix = _normalize_media_path(base_path) if base_path else ""
    if prefix and prefix != "/":
        if norm_path == prefix:
            return "/"
        if norm_path.startswith(prefix + "/"):
            return norm_path[len(prefix):] or "/"
        return ""
    return norm_path


def is_manager_local_asset_ref(raw: Any, public_base_urls: Sequence[str] | None = None) -> bool:
    """识别管家本机受保护素材引用。

    覆盖相对 `/v1/assets/...`、历史 `/api/v1-gateway/assets/...`，以及回环或已配置
    自身基址上的绝对地址；忽略查询串并规范化 `.` / `..` 路径。外部普通媒体 URL
    即使路径里带有 `/v1/assets/` 也不会被当成管家引用。
    """
    if not isinstance(raw, str):
        return False
    val = raw.strip()
    if not val or _CONTROL_OR_SPACE_RE.search(val):
        return False

    bases: list[str] = []
    for item in list(public_base_urls or ()):
        norm = normalize_public_base_url(item)
        if norm and norm not in bases:
            bases.append(norm)
    default_base = resolve_public_base_url()
    if default_base and default_base not in bases:
        bases.append(default_base)

    if val.startswith("/"):
        path = val.split("?", 1)[0].split("#", 1)[0]
        return bool(_MANAGER_ASSET_PATH_RE.match(_normalize_media_path(path)))

    try:
        parsed = urllib.parse.urlsplit(val)
    except Exception:
        return False
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        return False
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return False
    try:
        port = parsed.port
    except ValueError:
        return False
    norm_port = port if port is not None else (443 if scheme == "https" else 80)
    path = parsed.path or ""

    if _is_loopback_host(host) and _MANAGER_ASSET_PATH_RE.match(_normalize_media_path(path)):
        return True

    for base in bases:
        parts = _parse_base_url_parts(base)
        if not parts:
            continue
        base_scheme, base_host, base_port, base_path, _canonical = parts
        if (scheme, host, norm_port) != (base_scheme, base_host, base_port):
            continue
        rel = _manager_asset_path_after_base(path, base_path)
        if rel and _MANAGER_ASSET_PATH_RE.match(rel):
            return True
    return False


def build_public_asset_url(asset_id: str, base_url: str) -> str:
    """构造不含密钥的受保护媒体绝对地址。"""
    aid = str(asset_id or "").strip()
    if not _ASSET_ID_RE.fullmatch(aid):
        raise ValueError("无效资产 ID")
    norm_base = normalize_public_base_url(base_url)
    if not norm_base:
        raise ValueError("无效对外基址")
    return f"{norm_base}/v1/assets/{aid}"


def rewrite_asset_url_for_public(url: Any, base_url: str) -> Any:
    """将本地资产相对路径（含历史路径）改写为可信绝对地址；其他 URL 保持不变。"""
    aid = extract_local_asset_id(url)
    if not aid:
        return url
    return build_public_asset_url(aid, base_url)


def rewrite_media_urls_for_public(urls: Sequence[Any], base_url: str) -> list[Any]:
    """批量将媒体列表中的本地资产相对路径改写为可信绝对地址。"""
    return [rewrite_asset_url_for_public(u, base_url) for u in urls]


def validate_protected_asset_download_url(item: Any, trusted_base_url: Any) -> tuple[str | None, str | None]:
    """严格校验受保护资产下载目标是否属于 trusted_base_url 且符合路径前缀与资产 ID 约束。

    返回 `(safe_absolute_url, error_message)`：校验失败绝不返回可用 URL，防止凭据外传或路径穿越。
    """
    base_parts = _parse_base_url_parts(trusted_base_url)
    if not base_parts:
        return None, "可信基址无效，已拒绝下载受保护资产"
    base_scheme, base_host, base_port, base_path, base_canonical = base_parts

    if not isinstance(item, str):
        return None, "媒体地址无效，已拒绝下载"
    val = item.strip()
    if not val or _CONTROL_OR_SPACE_RE.search(val) or "\\" in val:
        return None, "媒体地址含非法字符，已拒绝下载"

    if val.startswith("/"):
        if "?" in val or "#" in val or "/../" in val or val.endswith("/..") or "/./" in val:
            return None, "受保护资产路径包含非法参数或穿越段，已拒绝下载"
        rel_path = val
        if base_path and rel_path.startswith(base_path + "/"):
            rel_path = rel_path[len(base_path):]
        if not _LOCAL_ASSET_PATH_RE.fullmatch(rel_path):
            return None, "受保护资产路径前缀或资产 ID 非法，已拒绝下载"
        return f"{base_canonical}{rel_path}", None

    try:
        parsed = urllib.parse.urlsplit(val)
    except Exception:
        return None, "媒体 URL 解析失败，已拒绝下载"

    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        return None, "仅支持 http/https 受保护资产地址，已拒绝下载"
    if parsed.username is not None or parsed.password is not None:
        return None, "媒体 URL 不允许包含认证凭据，已拒绝下载"
    if parsed.query or parsed.fragment:
        return None, "受保护资产地址不允许携带查询参数或片段，已拒绝下载"
    host = (parsed.hostname or "").strip().lower()
    try:
        port = parsed.port
    except ValueError:
        return None, "媒体 URL 端口无效，已拒绝下载"
    norm_port = port if port is not None else (443 if scheme == "https" else 80)

    if (scheme, host, norm_port) != (base_scheme, base_host, base_port):
        return None, "媒体地址不在可信基址范围内，已拒绝外传凭据"

    path = parsed.path or ""
    if "/../" in path or path.endswith("/..") or "/./" in path or "//" in path:
        return None, "媒体路径包含非法穿越段，已拒绝下载"
    if base_path:
        if not path.startswith(base_path + "/"):
            return None, "媒体路径不符合可信基址前缀，已拒绝下载"
        rel_path = path[len(base_path):]
    else:
        rel_path = path
    if not _LOCAL_ASSET_PATH_RE.fullmatch(rel_path):
        return None, "受保护资产路径前缀或资产 ID 非法，已拒绝下载"
    return f"{base_canonical}{rel_path}", None
