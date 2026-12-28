# -*- coding: utf-8 -*-
"""
GatewayManager 本机轻量 MCP Server（零第三方依赖，纯标准库 JSON-RPC 2.0 over stdio）。

用法：在任意支持 MCP 的本机 Agent（Claude Code / Cursor / Codex / T3 Code 等）中注册：
  command: python
  args: ["/path/to/GatewayManager/mcp_server.py"]

暴露工具：
- list_models: 查询本机聚合网关可用模型（含能力分类、梯队与 auto/* 路由）
- generate_image: 文生图 / 图生图（自动轮询完成；大内联图自动落盘返回本地路径防撑爆上下文）
- generate_video: 文生视频 / 图生视频 / 多图主体参考 / 视频续写延长
- generate_music: 文生音乐 / BGM 作曲（大音频自动落盘返回路径）
- text_to_speech: 文本转语音配音（TTS，大音频自动落盘返回路径）
- transcribe_audio: 音频语音转写（ASR，支持传本地文件路径）
"""
from __future__ import annotations

import base64
import json
import mimetypes
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any

from core import v1_http_security

MANAGER_DIR = os.path.dirname(os.path.abspath(__file__))
BASE_URL = os.environ.get("GM_BASE_URL", "http://127.0.0.1:18998").rstrip("/")
DEFAULT_MEDIA_DIR = os.path.join(tempfile.gettempdir(), "gm_mcp_media")

_SERVICE_PREFIX = {
    "flow2api": "flow",
    "flowmusic2api": "flowmusic",
    "aistudio2api": "aistudio",
    "gemini2api": "gemini",
    "vids2api": "vids",
    "grok2api": "grok",
    "muse2api": "muse",
}
_PRODUCT_CATEGORIES = {
    "flow": {"image", "video"},
    "flowmusic": {"music"},
    "aistudio": {"text", "image", "video", "music", "audio"},
    "gemini": {"text", "image"},
    "vids": {"image", "video", "audio"},
    "grok": {"text"},
    "muse": {"text", "image", "video"},
}
_AUTO_KIND = {
    "auto/image-best": "image",
    "auto/video-best": "video",
    "auto/music-best": "music",
    "auto/tts-best": "audio",
    "auto/text-best": "text",
}
_SECRET_RE = re.compile(r"(?i)(bearer\s+)\S+|pgk-[A-Za-z0-9_-]+|gm_[A-Za-z0-9._-]+")

_MIME_EXT = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "audio/wav": ".wav",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/ogg": ".ogg",
    "audio/mp4": ".m4a",
}


def _api_base() -> str:
    base = str(BASE_URL or "").strip().rstrip("/")
    if base.lower().endswith("/v1"):
        base = base[:-3].rstrip("/")
    return base


def _read_secret_file(path: str) -> str:
    if not path or not os.path.isfile(path):
        return ""
    try:
        with open(path, encoding="utf-8") as f:
            return f.read().strip()
    except Exception:
        return ""


def _settings_payload() -> dict[str, Any]:
    for settings_path in (
        os.path.join(MANAGER_DIR, "data", "settings.json"),
        os.path.join(MANAGER_DIR, "settings.json"),
    ):
        if not os.path.isfile(settings_path):
            continue
        try:
            with open(settings_path, encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                return data
        except Exception:
            continue
    return {}


def _load_api_key() -> str:
    env_k = os.environ.get("GM_API_KEY", "").strip()
    if env_k:
        return env_k
    file_k = _read_secret_file(os.environ.get("GM_API_KEY_FILE", "").strip())
    if file_k:
        return file_k
    settings = _settings_payload()
    for field in ("mcp_api_key", "v1_api_key"):
        value = str(settings.get(field) or "").strip()
        if value.startswith("pgk-"):
            return value
    return str(settings.get("v1_api_key") or settings.get("mcp_api_key") or "").strip()


def _redact_text(text: Any) -> str:
    raw = str(text or "")
    key = ""
    try:
        key = _load_api_key()
    except Exception:
        key = ""
    if key:
        raw = raw.replace(key, "[redacted]")
    return _SECRET_RE.sub(lambda m: (m.group(1) + "[redacted]") if m.group(1) else "[redacted]", raw)


def _auth_headers() -> dict[str, str]:
    headers: dict[str, str] = {}
    key = _load_api_key()
    if key:
        headers["Authorization"] = f"Bearer {key}"
    return headers


def _req_json(method: str, path: str, body: dict[str, Any] | None = None, timeout: float = 60.0) -> dict[str, Any]:
    headers = {"Content-Type": "application/json"}
    headers.update(_auth_headers())
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(_api_base() + path, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())
    try:
        with opener.open(req, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode("utf-8", errors="replace"))
            if isinstance(payload, dict):
                return payload
            return {"data": payload}
    except urllib.error.HTTPError as e:
        if 300 <= int(e.code) < 400:
            raise RuntimeError(f"HTTP {e.code}: 接口拒绝重定向") from e
        err_txt = _redact_text(e.read().decode("utf-8", errors="replace")[:400])
        raise RuntimeError(f"HTTP {e.code}: {err_txt}") from e
    except RuntimeError:
        raise
    except Exception as exc:
        raise RuntimeError(_redact_text(f"请求失败 ({type(exc).__name__})")) from exc


def _normalize_model_entry(item: Any) -> dict[str, Any] | None:
    if isinstance(item, str) and item.strip():
        return {"id": item.strip()}
    if isinstance(item, dict) and str(item.get("id") or "").strip():
        return item
    return None


def _fetch_model_entries() -> list[dict[str, Any]] | None:
    try:
        payload = _req_json("GET", "/v1/models")
    except Exception:
        return None
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, list):
        return None
    out: list[dict[str, Any]] = []
    for item in data:
        norm = _normalize_model_entry(item)
        if norm:
            out.append(norm)
    return out


def _infer_categories(model_id: Any) -> set[str]:
    mid = str(model_id or "").strip()
    if not mid or "/" not in mid:
        return set()
    prefix = mid.split("/", 1)[0]
    prefix = _SERVICE_PREFIX.get(prefix, prefix)
    if prefix == "group":
        return set()
    return set(_PRODUCT_CATEGORIES.get(prefix) or ())


def _map_legacy_model_id(model: str) -> str:
    raw = str(model or "").strip()
    if "/" not in raw:
        return raw
    prefix, rest = raw.split("/", 1)
    mapped = _SERVICE_PREFIX.get(prefix)
    return f"{mapped}/{rest}" if mapped and rest else raw


def _model_matches_category(entry: dict[str, Any], category: str) -> bool:
    if category == "all":
        return True
    declared = str(entry.get("category") or "").strip()
    if declared:
        return declared == category
    inferred = _infer_categories(entry.get("id"))
    return (not inferred) or category in inferred


def _model_is_recommended(entry: dict[str, Any]) -> bool:
    if "recommended" in entry or "is_alias" in entry:
        return bool(entry.get("recommended") or entry.get("is_alias"))
    return True


def _resolve_model(model: str, kind: str) -> str:
    requested = str(model or "").strip()
    entries = _fetch_model_entries()
    if entries is None:
        return requested
    ids = [str(item.get("id") or "") for item in entries if item.get("id")]
    idset = set(ids)
    if requested in idset:
        return requested
    mapped = _map_legacy_model_id(requested)
    if mapped in idset:
        return mapped
    if requested.startswith("auto/"):
        want = _AUTO_KIND.get(requested) or kind
        for item in entries:
            mid = str(item.get("id") or "")
            if not mid or mid.startswith("group/"):
                continue
            if _model_matches_category(item, want):
                return mid
        for mid in ids:
            if mid.startswith("group/"):
                return mid
    return mapped or requested


def _http_missing(exc: Exception) -> bool:
    return str(exc).startswith("HTTP 404")


def _save_data_url(data_url: str, save_path: str = "", idx: int = 0) -> str | None:
    if not isinstance(data_url, str) or not data_url.startswith("data:") or ";base64," not in data_url:
        return None
    hdr, b64 = data_url.split(";base64,", 1)
    mime = hdr[5:].split(";", 1)[0].strip().lower()
    ext = _MIME_EXT.get(mime) or mimetypes.guess_extension(mime) or ".bin"
    try:
        raw = base64.b64decode(b64)
    except Exception:
        return None
    if save_path:
        base, cur_ext = os.path.splitext(save_path)
        if idx == 0:
            target = save_path if cur_ext else (save_path + ext)
        else:
            target = f"{base}_{idx + 1}{cur_ext or ext}"
        os.makedirs(os.path.dirname(os.path.abspath(target)), exist_ok=True)
    else:
        os.makedirs(DEFAULT_MEDIA_DIR, exist_ok=True)
        target = os.path.join(DEFAULT_MEDIA_DIR, f"gm_{int(time.time())}_{uuid.uuid4().hex[:6]}{ext}")
    with open(target, "wb") as f:
        f.write(raw)
    return target


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """严格禁止受保护媒体下载跟随任何 3xx 重定向，防止凭据外泄或 SSRF 跳转。"""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "受保护媒体下载拒绝重定向", headers, fp)


def _resolve_local_asset_url(item: str) -> tuple[str | None, str | None]:
    """严格校验受保护资产下载目标（资产 ID、可信基址、路径前缀与无 query/fragment）。"""
    return v1_http_security.validate_protected_asset_download_url(item, _api_base())


def _download_local_asset(asset_url: str, save_path: str, idx: int = 0) -> str:
    safe_url, err = _resolve_local_asset_url(asset_url)
    if err or not safe_url:
        raise RuntimeError(err or "受保护资产地址校验失败，已拒绝下载")
    headers = _auth_headers()
    req = urllib.request.Request(safe_url, headers=headers, method="GET")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirectHandler())
    try:
        with opener.open(req, timeout=60.0) as resp:
            status = int(getattr(resp, "status", 200) or 200)
            if 300 <= status < 400:
                raise RuntimeError(f"受保护媒体下载拒绝重定向 (HTTP {status})")
            raw = resp.read()
            ctype = (resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
    except urllib.error.HTTPError as exc:
        if 300 <= int(exc.code) < 400:
            raise RuntimeError(f"受保护媒体下载拒绝重定向 (HTTP {exc.code})") from exc
        raise RuntimeError(f"受保护媒体下载失败 (HTTP {exc.code})") from exc
    except RuntimeError:
        raise
    except Exception as exc:
        raise RuntimeError(f"受保护媒体下载失败 ({type(exc).__name__})") from exc

    ext = _MIME_EXT.get(ctype) or mimetypes.guess_extension(ctype) or ".bin"
    base, cur_ext = os.path.splitext(save_path)
    if idx == 0:
        target = save_path if cur_ext else (save_path + ext)
    else:
        target = f"{base}_{idx + 1}{cur_ext or ext}"
    try:
        os.makedirs(os.path.dirname(os.path.abspath(target)), exist_ok=True)
        with open(target, "wb") as f:
            f.write(raw)
    except OSError as exc:
        raise RuntimeError(f"保存媒体文件失败 ({type(exc).__name__})") from exc
    return target


def _materialize_large_media(result: dict[str, Any], save_path: str = "", inline_limit: int = 8192) -> dict[str, Any]:
    """将结果中过大的 data URL 或指定 save_path 时的受保护本机资产落盘为本地文件。"""
    if not isinstance(result, dict):
        return result
    out = dict(result)
    saved_files: list[str] = []
    file_idx = 0
    for field in ("images", "videos", "audios"):
        vals = out.get(field)
        if not isinstance(vals, list):
            continue
        new_vals: list[str] = []
        for item in vals:
            if isinstance(item, str) and item.startswith("data:") and (save_path or len(item) > inline_limit):
                saved = _save_data_url(item, save_path=save_path, idx=file_idx)
                if saved:
                    saved_files.append(saved)
                    new_vals.append(saved)
                    file_idx += 1
                    continue
                if save_path:
                    raise RuntimeError("内联媒体解码或写入 save_path 失败")
            if save_path and isinstance(item, str):
                safe_url, err = _resolve_local_asset_url(item)
                if err or not safe_url:
                    raise RuntimeError(err or "媒体地址未通过可信校验，已拒绝保存")
                saved = _download_local_asset(safe_url, save_path=save_path, idx=file_idx)
                saved_files.append(saved)
                new_vals.append(saved)
                file_idx += 1
                continue
            new_vals.append(item)
        out[field] = new_vals

    if save_path and str(out.get("status") or "").lower() == "succeeded" and not saved_files:
        raise RuntimeError("任务成功但未包含可保存到 save_path 的媒体输出")

    # 同步清理重复的 data / audio_url 大内联字段
    if saved_files:
        out["saved_files"] = saved_files
        if isinstance(out.get("data"), list):
            out["data"] = []
        if isinstance(out.get("audio_url"), str) and out["audio_url"].startswith("data:") and len(out["audio_url"]) > inline_limit:
            out["audio_url"] = saved_files[0]
    return out


def _submit_and_poll(submit_path: str, poll_prefix: str, payload: dict[str, Any], max_wait: float = 360.0) -> dict[str, Any]:
    created = _req_json("POST", submit_path, payload, timeout=30.0)
    if isinstance(created.get("body"), dict) and not created.get("id"):
        created = created["body"]
    tid = created.get("id")
    if not tid:
        raise RuntimeError(_redact_text(f"未返回任务 ID: {created}"))
    quoted = urllib.parse.quote(str(tid), safe="")
    deadline = time.monotonic() + max_wait
    while time.monotonic() < deadline:
        st = _req_json("GET", f"{poll_prefix}/{quoted}", timeout=20.0)
        if isinstance(st.get("body"), dict) and not st.get("status"):
            st = st["body"]
        status = st.get("status")
        if status in ("succeeded", "failed", "cancelled"):
            return st
        time.sleep(2.5)
    raise RuntimeError(f"任务 {tid} 轮询超时（>{int(max_wait)}s）")


TOOLS = [
    {
        "name": "list_models",
        "description": "查询本机 PrismGate 聚合网关当前可用模型，按能力分类与梯队返回（推荐优先使用 auto/* 别名）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "category": {"type": "string", "enum": ["all", "text", "image", "video", "music", "audio"], "default": "all"},
                "only_recommended": {"type": "boolean", "default": True},
            },
        },
    },
    {
        "name": "generate_image",
        "description": "调用本机 PrismGate 生成图片（文生图/图生图），默认使用 auto/image-best；大图自动落盘返回本地路径。",
        "inputSchema": {
            "type": "object",
            "required": ["prompt"],
            "properties": {
                "prompt": {"type": "string"},
                "model": {"type": "string", "default": "auto/image-best"},
                "aspect_ratio": {"type": "string", "description": "如 16:9 / 9:16 / 1:1"},
                "images": {"type": "array", "items": {"type": "string"}, "description": "可选参考图 URL 或 data URL"},
                "negative_prompt": {"type": "string"},
                "n": {"type": "integer", "minimum": 1, "maximum": 4, "default": 1},
                "save_path": {"type": "string", "description": "可选输出文件路径（不填时大图自动保存到临时目录）"},
            },
        },
    },
    {
        "name": "generate_video",
        "description": "调用本机 PrismGate 生成视频（文生/图生/多图参考/延长），默认使用 auto/video-best。",
        "inputSchema": {
            "type": "object",
            "required": ["prompt"],
            "properties": {
                "prompt": {"type": "string"},
                "model": {"type": "string", "default": "auto/video-best"},
                "aspect_ratio": {"type": "string"},
                "duration": {"type": "string"},
                "images": {"type": "array", "items": {"type": "string"}},
                "video_media_id": {"type": "string", "description": "视频延长模型必填的源视频 mediaGenerationId"},
                "save_path": {"type": "string", "description": "可选输出文件路径"},
            },
        },
    },
    {
        "name": "generate_music",
        "description": "调用本机 PrismGate 生成音乐/BGM，默认使用 auto/music-best。",
        "inputSchema": {
            "type": "object",
            "required": ["prompt"],
            "properties": {
                "prompt": {"type": "string"},
                "model": {"type": "string", "default": "auto/music-best"},
                "save_path": {"type": "string", "description": "可选输出音频路径"},
            },
        },
    },
    {
        "name": "text_to_speech",
        "description": "调用本机 PrismGate 语音合成配音（TTS），默认使用 auto/tts-best。",
        "inputSchema": {
            "type": "object",
            "required": ["prompt"],
            "properties": {
                "prompt": {"type": "string"},
                "model": {"type": "string", "default": "auto/tts-best"},
                "voice": {"type": "string"},
                "save_path": {"type": "string", "description": "可选输出音频路径"},
            },
        },
    },
    {
        "name": "transcribe_audio",
        "description": "调用本机 PrismGate 将本地音频文件转写为文字（ASR）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "file_path": {"type": "string", "description": "本机音频文件绝对路径（支持 wav/mp3/m4a/ogg/webm）"},
                "audio_base64": {"type": "string", "description": "可选：直接传 base64 或 data URL"},
                "model": {"type": "string", "default": "gemini-transcribe-1"},
                "prompt": {"type": "string", "description": "可选转写提示词"},
            },
        },
    },
    {
        "name": "get_capabilities",
        "description": "查询本机 PrismGate 模型能力档案与支持的路由策略。",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "route_preview",
        "description": "预检指定模型别名在某路由策略下的选中节点与原因。",
        "inputSchema": {
            "type": "object",
            "required": ["model"],
            "properties": {
                "model": {"type": "string"},
                "strategy": {"type": "string", "enum": ["balanced", "free", "fast", "quality", "stable", "cost"], "default": "balanced"},
            },
        },
    },
    {
        "name": "get_analytics",
        "description": "查询本机 PrismGate 近 N 天真实任务统计分析。",
        "inputSchema": {
            "type": "object",
            "properties": {"days": {"type": "integer", "default": 30}},
        },
    },
    {
        "name": "get_task",
        "description": "按 ID 和模态查询本机 PrismGate 异步任务状态。",
        "inputSchema": {
            "type": "object",
            "required": ["task_id"],
            "properties": {
                "task_id": {"type": "string"},
                "kind": {"type": "string", "enum": ["image", "video", "audio"], "default": "image"},
            },
        },
    },
    {
        "name": "cancel_task",
        "description": "请求取消本机排队或运行中的异步任务。",
        "inputSchema": {
            "type": "object",
            "required": ["task_id"],
            "properties": {"task_id": {"type": "string"}},
        },
    },
]


def _handle_tool_call(name: str, args: dict[str, Any]) -> Any:
    if name == "list_models":
        cat = str(args.get("category") or "all")
        only_rec = bool(args.get("only_recommended", True))
        models = _fetch_model_entries()
        if models is None:
            models = []
            raw = _req_json("GET", "/v1/models").get("data") or []
            for item in raw:
                norm = _normalize_model_entry(item)
                if norm:
                    models.append(norm)
        out = []
        for m in models:
            if not _model_matches_category(m, cat):
                continue
            if only_rec and not _model_is_recommended(m):
                continue
            mid = str(m.get("id") or "")
            inferred_cats = _infer_categories(mid)
            inferred = next((c for c in ("image", "video", "music", "audio", "text") if c in inferred_cats), None)
            prefix = mid.split("/", 1)[0] if "/" in mid else ""
            out.append({
                "id": m.get("id"),
                "category": m.get("category") or inferred,
                "sub_category": m.get("sub_category_label"),
                "tier": m.get("tier"),
                "gateway": m.get("gateway_name") or m.get("gateway") or _SERVICE_PREFIX.get(prefix, prefix) or None,
                "tags": m.get("tags"),
                "use_case": m.get("use_case"),
                "supported_params": m.get("supported_params"),
            })
        return {"count": len(out), "models": out}

    if name == "generate_image":
        payload = {
            "model": _resolve_model(str(args.get("model") or "auto/image-best"), "image"),
            "prompt": args["prompt"],
            "n": int(args.get("n") or 1),
        }
        for k in ("aspect_ratio", "images", "negative_prompt"):
            if args.get(k):
                payload[k] = args[k]
        res = _submit_and_poll("/v1/images/tasks", "/v1/images/tasks", payload, max_wait=240.0)
        return _materialize_large_media(res, save_path=str(args.get("save_path") or ""))

    if name == "generate_video":
        payload = {
            "model": _resolve_model(str(args.get("model") or "auto/video-best"), "video"),
            "prompt": args["prompt"],
        }
        for k in ("aspect_ratio", "duration", "images", "video_media_id"):
            if args.get(k):
                payload[k] = args[k]
        res = _submit_and_poll("/v1/videos", "/v1/videos", payload, max_wait=480.0)
        return _materialize_large_media(res, save_path=str(args.get("save_path") or ""))

    if name == "generate_music":
        payload = {
            "model": _resolve_model(str(args.get("model") or "auto/music-best"), "music"),
            "prompt": args["prompt"],
        }
        res = _submit_and_poll("/v1/audio/tasks", "/v1/audio/tasks", payload, max_wait=240.0)
        return _materialize_large_media(res, save_path=str(args.get("save_path") or ""))

    if name == "text_to_speech":
        payload = {
            "model": _resolve_model(str(args.get("model") or "auto/tts-best"), "audio"),
            "prompt": args["prompt"],
        }
        if args.get("voice"):
            payload["voice"] = args["voice"]
        res = _submit_and_poll("/v1/audio/tasks", "/v1/audio/tasks", payload, max_wait=120.0)
        return _materialize_large_media(res, save_path=str(args.get("save_path") or ""))

    if name == "get_capabilities":
        try:
            return _req_json("GET", "/api/v1-gateway/capabilities")
        except RuntimeError as exc:
            if not _http_missing(exc):
                raise
            models = _fetch_model_entries() or []
            return {
                "source": "/v1/models",
                "legacy_unavailable": True,
                "models": [
                    {
                        "id": m.get("id"),
                        "category": m.get("category") or next(iter(_infer_categories(m.get("id"))), None),
                    }
                    for m in models
                ],
            }

    if name == "route_preview":
        raw_model = str(args.get("model") or "")
        model = urllib.parse.quote(raw_model, safe="")
        strat = urllib.parse.quote(str(args.get("strategy") or "balanced"), safe="")
        try:
            return _req_json("GET", f"/api/v1-gateway/route-preview?model={model}&strategy={strat}")
        except RuntimeError as exc:
            if not _http_missing(exc):
                raise
            resolved = _resolve_model(raw_model, _AUTO_KIND.get(raw_model, "image"))
            return {
                "source": "/v1/models",
                "legacy_unavailable": True,
                "model": raw_model,
                "selected": resolved,
                "strategy": str(args.get("strategy") or "balanced"),
            }

    if name == "get_analytics":
        days = int(args.get("days") or 30)
        try:
            return _req_json("GET", f"/api/v1-gateway/analytics?days={days}")
        except RuntimeError as exc:
            if not _http_missing(exc):
                raise
            return {
                "source": "/v1/models",
                "legacy_unavailable": True,
                "days": days,
                "summary": {},
            }

    if name == "get_task":
        tid = urllib.parse.quote(str(args.get("task_id") or ""), safe="")
        kind = str(args.get("kind") or "image")
        endpoints = {
            "video": "/v1/videos",
            "audio": "/v1/audio/tasks",
            "image": "/v1/images/tasks",
        }
        order = [kind] + [k for k in ("image", "video", "audio") if k != kind]
        last_exc: Exception | None = None
        for item in order:
            ep = endpoints.get(item) or endpoints["image"]
            try:
                return _req_json("GET", f"{ep}/{tid}")
            except RuntimeError as exc:
                last_exc = exc
                if not _http_missing(exc):
                    raise
        raise last_exc or RuntimeError("找不到任务")

    if name == "cancel_task":
        tid = str(args.get("task_id") or "").strip()
        quoted = urllib.parse.quote(tid, safe="")
        try:
            return _req_json("POST", f"/v1/tasks/{quoted}/cancel", {})
        except RuntimeError as exc:
            if not _http_missing(exc):
                raise
            return _req_json("POST", "/api/v1-gateway/tasks/cancel", {"id": tid})

    if name == "transcribe_audio":
        file_path = str(args.get("file_path") or "").strip()
        audio_b64 = str(args.get("audio_base64") or "").strip()
        mime = "audio/mpeg"
        if file_path:
            if not os.path.isfile(file_path):
                raise RuntimeError(f"音频文件不存在: {file_path}")
            guessed, _ = mimetypes.guess_type(file_path)
            if guessed:
                mime = guessed
            with open(file_path, "rb") as f:
                audio_b64 = f"data:{mime};base64," + base64.b64encode(f.read()).decode("ascii")
        if not audio_b64:
            raise RuntimeError("请提供 file_path 或 audio_base64")
        payload = {
            "model": args.get("model") or "gemini-transcribe-1",
            "file": audio_b64,
            "content_type": mime,
        }
        if args.get("prompt"):
            payload["prompt"] = str(args["prompt"])
        return _req_json("POST", "/v1/audio/transcriptions", payload, timeout=120.0)

    raise RuntimeError(f"Unknown tool: {name}")


def _write_msg(obj: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main() -> None:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        req_id = req.get("id")
        method = req.get("method")
        if method == "initialize":
            _write_msg({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "gateway-manager-local", "version": "1.2.0"},
                },
            })
        elif method == "notifications/initialized":
            continue
        elif method == "tools/list":
            _write_msg({"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOLS}})
        elif method == "tools/call":
            params = req.get("params") or {}
            try:
                res = _handle_tool_call(str(params.get("name") or ""), params.get("arguments") or {})
                _write_msg({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {"content": [{"type": "text", "text": json.dumps(res, ensure_ascii=False)}]},
                })
            except Exception as exc:
                _write_msg({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {"isError": True, "content": [{"type": "text", "text": _redact_text(exc)}]},
                })
        elif req_id is not None:
            _write_msg({"jsonrpc": "2.0", "id": req_id, "error": {"code": -32601, "message": f"Method not found: {method}"}})


if __name__ == "__main__":
    main()
