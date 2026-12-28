# -*- coding: utf-8 -*-
"""Muse 视频回执的门控恢复：先核实例，再只读查状态。不生成、不重发、不下载。"""
from __future__ import annotations

import http.client
import json
from typing import Any
from urllib.parse import quote

from core import v1_task_store

LOCAL_HOST = "127.0.0.1"
HEALTH_TIMEOUT_SEC = 5
STATUS_TIMEOUT_SEC = 8


def _http_json(
    port: int,
    method: str,
    path: str,
    headers: dict[str, str] | None = None,
    timeout: int = 8,
) -> tuple[int, dict[str, Any] | None]:
    conn = http.client.HTTPConnection(LOCAL_HOST, int(port), timeout=timeout)
    try:
        conn.request(method, path, headers=headers or {})
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8", "replace")
        parsed: dict[str, Any] | None
        try:
            data = json.loads(raw) if raw else {}
            parsed = data if isinstance(data, dict) else None
        except Exception:
            parsed = None
        return int(resp.status), parsed
    finally:
        conn.close()


def probe_instance(port: int) -> dict[str, Any]:
    """不带凭据探测 /healthz。失败或缺少实例标识时不得继续发送 Key。"""
    try:
        status, payload = _http_json(int(port), "GET", "/healthz", {}, timeout=HEALTH_TIMEOUT_SEC)
    except Exception:
        return {"ok": False, "reason": "unreachable", "instance_id": "", "readonly_status": False}
    if status >= 400 or not isinstance(payload, dict):
        return {"ok": False, "reason": "unreachable", "instance_id": "", "readonly_status": False}
    instance_id = v1_task_store.sanitize_instance_id(payload.get("instance_id"))
    readonly = payload.get("readonly_status") is True
    template = str(payload.get("status_path_template") or "")
    if template and template != "/v1/videos/{task_id}/status":
        readonly = False
    return {
        "ok": bool(instance_id) and readonly,
        "reason": "" if instance_id and readonly else "unverified",
        "instance_id": instance_id,
        "readonly_status": readonly,
    }


def query_readonly_status(port: int, upstream_task_id: str, api_key: str) -> dict[str, Any]:
    """仅 GET 只读状态接口。路径由校验后的上游 ID 构造。"""
    path = v1_task_store.constructed_video_status_path(upstream_task_id)
    if not path:
        return {"ok": False, "reason": "bad_task_id", "http_status": 0, "payload": None}
    headers = {"Authorization": f"Bearer {api_key}"} if str(api_key or "").strip() else {}
    try:
        status, payload = _http_json(
            int(port),
            "GET",
            path,
            headers,
            timeout=STATUS_TIMEOUT_SEC,
        )
    except Exception:
        return {"ok": False, "reason": "unreachable", "http_status": 0, "payload": None}
    if status >= 400 or not isinstance(payload, dict):
        return {"ok": False, "reason": "status_unavailable", "http_status": status, "payload": payload}
    return {"ok": True, "reason": "", "http_status": status, "payload": payload}


def status_matches_receipt(payload: dict[str, Any] | None, receipt: dict[str, Any]) -> str:
    """返回空字符串表示匹配，否则返回阻断原因。"""
    if not isinstance(payload, dict):
        return "status_unavailable"
    if payload.get("readonly") is not True:
        return "not_readonly"
    resp_id = v1_task_store.sanitize_upstream_task_id(payload.get("id") or payload.get("task_id"))
    if resp_id != v1_task_store.sanitize_upstream_task_id(receipt.get("upstream_task_id")):
        return "task_mismatch"
    resp_instance = v1_task_store.sanitize_instance_id(payload.get("instance_id"))
    if resp_instance != v1_task_store.sanitize_instance_id(receipt.get("instance_id")):
        return "instance_mismatch"
    resp_account = v1_task_store.sanitize_account_id(payload.get("account"))
    if not resp_account or resp_account != v1_task_store.sanitize_account_id(receipt.get("account_id")):
        return "account_mismatch"
    return ""


def classify_upstream_status(payload: dict[str, Any] | None) -> str:
    if not isinstance(payload, dict):
        return "unknown"
    status = str(payload.get("status") or "").strip().lower()
    if status in ("completed", "succeeded", "success", "done"):
        return "completed"
    if status in ("failed", "error"):
        if v1_task_store.is_gateway_restart_interrupt_error(payload.get("error")):
            return "restart_unknown"
        return "failed"
    if status in ("cancelled", "canceled"):
        return "cancelled"
    if status in ("queued", "processing", "pending", "running"):
        return "pending"
    return "unknown"


def completed_result_url(payload: dict[str, Any] | None) -> str:
    """只接受状态 JSON 里已有的结果地址，不发起下载。"""
    if not isinstance(payload, dict):
        return ""
    url = str(payload.get("url") or "").strip()
    if url.startswith("http://") or url.startswith("https://") or url.startswith("/"):
        return url[:2000]
    return ""


def quote_task_id(upstream_task_id: str) -> str:
    return quote(str(upstream_task_id or ""), safe="")
