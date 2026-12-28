# -*- coding: utf-8 -*-
"""/v1 异步任务 SQLite 轻量持久化层（显式关闭连接，兼容 Windows 文件锁）。"""
from __future__ import annotations

import json
import os
import re
import sqlite3
import time
from typing import Any

_EXTRA_COLUMNS: tuple[tuple[str, str], ...] = (
    ("requested_model", "TEXT DEFAULT ''"),
    ("attempts_json", "TEXT DEFAULT '[]'"),
    ("request_json", "TEXT DEFAULT ''"),
    ("client_id", "TEXT DEFAULT ''"),
    ("dispatch_boundary", "TEXT DEFAULT ''"),
    ("owner_principal", "TEXT DEFAULT ''"),
)

# 新任务写入 queued；processing 必须在任何上游请求前落盘。旧库空值不得按 queued 推断未派发。
DISPATCH_QUEUED = "queued"
DISPATCH_PROCESSING = "processing"
RESTART_INTERRUPT_PREFIX = "网关管理器已重启，任务中断"
QUEUED_INTERRUPT_ERROR = f"{RESTART_INTERRUPT_PREFIX}：排队时中断，未提交上游"
UNKNOWN_INTERRUPT_ERROR = f"{RESTART_INTERRUPT_PREFIX}：执行中断，上游结果未知"
MISSING_AUTH_INTERRUPT_ERROR = f"{RESTART_INTERRUPT_PREFIX}：缺少原授权上下文，上游结果未知"
RECEIPT_QUERY_DISABLED_ERROR = f"{RESTART_INTERRUPT_PREFIX}：已保存上游回执，查单尚未启用，上游结果未知"
RECEIPT_PENDING_CONFIRM_ERROR = (
    f"{RESTART_INTERRUPT_PREFIX}：已保存上游回执，待确认原实例、原账号与原任务，上游结果未知。"
    "请先核对，系统不会自动重发。"
)
RECEIPT_BINDING_INCOMPLETE_ERROR = (
    f"{RESTART_INTERRUPT_PREFIX}：回执缺少可核实的同实例、同账户或同任务绑定，已保留待确认，未查询、未重发。"
)
RECEIPT_INSTANCE_MISMATCH_ERROR = (
    f"{RESTART_INTERRUPT_PREFIX}：当前监听者不是原网关实例，已保留待确认，未发送凭据、未查询、未重发。"
)
RECEIPT_ACCOUNT_MISMATCH_ERROR = (
    f"{RESTART_INTERRUPT_PREFIX}：上游任务账户与原回执不一致，已保留待确认，未重发。"
)
RECEIPT_UNREACHABLE_ERROR = (
    f"{RESTART_INTERRUPT_PREFIX}：原网关失联或只读状态不可用，已保留待确认，未重发。"
)
RECEIPT_UPSTREAM_PENDING_ERROR = (
    f"{RESTART_INTERRUPT_PREFIX}：已按原回执只读查询，上游仍在处理，结果待确认，未重发。"
)
RECEIPT_STATUS_UNKNOWN_ERROR = (
    f"{RESTART_INTERRUPT_PREFIX}：已按原回执只读查询，上游结果仍未知，未重发。"
)
RECEIPT_TERMINATED_SKIP_ERROR = (
    f"{RESTART_INTERRUPT_PREFIX}：本地任务已终止，未恢复、未重发。"
)
RECEIPT_GATEWAY_RESTART_UNKNOWN_ERROR = (
    f"{RESTART_INTERRUPT_PREFIX}：上游网关重启中断，不代表上游失败，结果待确认，未重发。"
)
RECEIPT_ACCOUNT_CHANGED_ERROR = (
    f"{RESTART_INTERRUPT_PREFIX}：账户绑定发生变更，已保留待确认，未猜测、未重发。"
)
GATEWAY_RESTART_MARKS = ("服务重启中断", "请重新提交", "上游结果未知")

# 只接纳证据充分的 Muse openai_videos 回执。回执只保存对账所需非敏感字段。
# 仅当回执具备可核实的同实例、同账户、同任务绑定，且上游提供只读状态接口时，才允许恢复查询。
RECEIPT_QUERY_ENABLED = True
RECEIPT_ADAPTER_OPENAI_VIDEOS = "openai_videos"
RECEIPT_SERVICE_MUSE = "muse2api"
RECEIPT_AUTH_MODE_LOCAL_BEARER = "local_gateway_bearer"
RECEIPT_AUTH_PRESENT = "present"
RECEIPT_AUTH_UNKNOWN = "unknown"
_RECEIPT_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
_RECEIPT_FORBIDDEN_KEYS = frozenset(
    {
        "authorization",
        "api_key",
        "apikey",
        "cookie",
        "cookies",
        "token",
        "access_token",
        "refresh_token",
        "password",
        "secret",
        "credential",
        "credentials",
        "bearer",
        "key",
        "headers",
    }
)


def normalize_dispatch_boundary(raw: Any) -> str:
    value = str(raw or "").strip().lower()
    if value in (DISPATCH_QUEUED, DISPATCH_PROCESSING):
        return value
    return ""


def restart_interrupt_error(status: str, dispatch_boundary: str) -> str:
    """仅当状态与派发边界同时证明尚未派发时，才标记未提交上游。"""
    if str(status or "").strip().lower() == "queued" and normalize_dispatch_boundary(dispatch_boundary) == DISPATCH_QUEUED:
        return QUEUED_INTERRUPT_ERROR
    return UNKNOWN_INTERRUPT_ERROR


def is_conclusive_undispatched_interrupt(error: str) -> bool:
    text = str(error or "")
    return "任务中断" in text and "未提交上游" in text and "结果未知" not in text


def _ensure_schema(conn: sqlite3.Connection) -> None:
    """确保任务表、兼容迁移列及时间分页索引就绪。"""
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS v1_tasks (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            status TEXT NOT NULL,
            model TEXT NOT NULL,
            service TEXT NOT NULL,
            prompt TEXT NOT NULL,
            created_at REAL NOT NULL,
            updated_at REAL NOT NULL,
            error TEXT DEFAULT '',
            text TEXT DEFAULT '',
            video_media_id TEXT DEFAULT '',
            failover INTEGER DEFAULT 0,
            media_json TEXT DEFAULT '{}',
            requested_model TEXT DEFAULT '',
            attempts_json TEXT DEFAULT '[]',
            request_json TEXT DEFAULT '',
            client_id TEXT DEFAULT '',
            dispatch_boundary TEXT DEFAULT '',
            owner_principal TEXT DEFAULT ''
        )
        """
    )
    conn.execute("""CREATE TABLE IF NOT EXISTS request_keys (
        key_hash TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, task_id TEXT NOT NULL UNIQUE
    )""")
    existing = {
        str(row[1])
        for row in conn.execute("PRAGMA table_info(v1_tasks)").fetchall()
        if len(row) > 1
    }
    for col_name, col_def in _EXTRA_COLUMNS:
        if col_name not in existing:
            conn.execute(f"ALTER TABLE v1_tasks ADD COLUMN {col_name} {col_def}")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_v1_tasks_created_id ON v1_tasks (created_at DESC, id DESC)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_v1_tasks_status_created ON v1_tasks (status, created_at DESC)"
    )
    # 旧库没有回执表时只追加新表，不改写既有任务行。
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS v1_upstream_receipts (
            receipt_id TEXT PRIMARY KEY,
            local_task_id TEXT NOT NULL,
            attempt_index INTEGER NOT NULL,
            adapter TEXT NOT NULL,
            service TEXT NOT NULL,
            model TEXT NOT NULL,
            upstream_task_id TEXT NOT NULL,
            query_method TEXT NOT NULL,
            query_path TEXT NOT NULL,
            auth_mode TEXT NOT NULL,
            auth_context TEXT NOT NULL,
            created_at REAL NOT NULL,
            instance_id TEXT DEFAULT '',
            account_id TEXT DEFAULT '',
            recovery_state TEXT DEFAULT '',
            recovery_reason TEXT DEFAULT '',
            UNIQUE(local_task_id, attempt_index)
        )
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_v1_upstream_receipts_task ON v1_upstream_receipts (local_task_id, attempt_index)"
    )
    receipt_cols = {
        str(row[1])
        for row in conn.execute("PRAGMA table_info(v1_upstream_receipts)").fetchall()
        if len(row) > 1
    }
    for col_name, col_def in (
        ("instance_id", "TEXT DEFAULT ''"),
        ("account_id", "TEXT DEFAULT ''"),
        ("recovery_state", "TEXT DEFAULT ''"),
        ("recovery_reason", "TEXT DEFAULT ''"),
    ):
        if col_name not in receipt_cols:
            conn.execute(f"ALTER TABLE v1_upstream_receipts ADD COLUMN {col_name} {col_def}")


def _row_to_task_dict(r: sqlite3.Row) -> dict[str, Any]:
    try:
        media = json.loads(r["media_json"] or "{}")
    except Exception:
        media = {}
    try:
        attempts = json.loads(r["attempts_json"] or "[]")
    except Exception:
        attempts = []
    request_snapshot: dict[str, Any] | None = None
    raw_req = r["request_json"] or ""
    if raw_req:
        try:
            parsed_req = json.loads(raw_req)
            if isinstance(parsed_req, dict):
                request_snapshot = parsed_req
        except Exception:
            request_snapshot = None
    row_keys = set(r.keys())
    # 只读取任务列或快照中的明确 client_id，绝不回退到 key_hash / API Key。
    client_id = ""
    if "client_id" in row_keys:
        client_id = str(r["client_id"] or "").strip()
    if not client_id and isinstance(request_snapshot, dict):
        client_id = str(request_snapshot.get("client_id") or "").strip()

    task: dict[str, Any] = {
        "id": r["id"],
        "kind": r["kind"],
        "status": r["status"],
        "model": r["model"],
        "requested_model": r["requested_model"] or "",
        "service": r["service"],
        "prompt": r["prompt"],
        "created_at": float(r["created_at"] or 0),
        "updated_at": float(r["updated_at"] or 0),
        "error": r["error"] or "",
        "text": r["text"] or "",
        "video_media_id": r["video_media_id"] or "",
        "failover": bool(r["failover"]),
        "media": media if isinstance(media, dict) else {},
        "attempts": attempts if isinstance(attempts, list) else [],
        "client_id": client_id,
        "dispatch_boundary": normalize_dispatch_boundary(r["dispatch_boundary"] if "dispatch_boundary" in row_keys else ""),
        "owner_principal": str(r["owner_principal"] or "").strip() if "owner_principal" in row_keys else "",
    }
    if request_snapshot is not None:
        task["request_snapshot"] = request_snapshot
    return task


def init_task_db(db_path: str, tasks_dict: dict[str, dict[str, Any]], limit: int = 200) -> None:
    """初始化任务表，将上次重启中断的遗留任务标为 failed，并回载近期历史任务。"""
    conn = sqlite3.connect(db_path, timeout=3)
    try:
        _ensure_schema(conn)
        now = time.time()
        # 只有新任务写下的 queued 边界可证明尚未派发；processing、空边界和不明旧记录一律未知。
        conn.execute(
            """
            UPDATE v1_tasks
            SET status='failed', error=?, updated_at=?
            WHERE status='queued' AND dispatch_boundary=?
            """,
            (QUEUED_INTERRUPT_ERROR, now, DISPATCH_QUEUED),
        )
        conn.execute(
            """
            UPDATE v1_tasks
            SET status='failed', error=?, updated_at=?
            WHERE status IN ('queued','processing')
            """,
            (UNKNOWN_INTERRUPT_ERROR, now),
        )
        conn.commit()
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            "SELECT * FROM v1_tasks ORDER BY created_at DESC, id DESC LIMIT ?",
            (int(limit),),
        ).fetchall()
        for r in rows:
            tasks_dict.setdefault(r["id"], _row_to_task_dict(r))
    finally:
        conn.close()


def _sanitize_attempts(raw_attempts: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_attempts, list):
        return []
    out: list[dict[str, Any]] = []
    for item in raw_attempts[:12]:
        if not isinstance(item, dict):
            continue
        out.append(
            {
                "service": str(item.get("service") or "")[:64],
                "model": str(item.get("model") or "")[:128],
                "ok": bool(item.get("ok")),
                "error": str(item.get("error") or "")[:200],
            }
        )
    return out


def persist_task(db_path: str, task: dict[str, Any]) -> None:
    """将任务状态轻量落盘，忽略超大内联 data URL 防止数据库膨胀。"""
    raw_media = task.get("media") or {}
    compact_media: dict[str, list[str]] = {}
    for k in ("images", "videos", "audios"):
        vals = raw_media.get(k) or []
        compact_media[k] = [
            u for u in vals if isinstance(u, str) and not (u.startswith("data:") and len(u) > 256_000)
        ]

    attempts_json = json.dumps(_sanitize_attempts(task.get("attempts")), ensure_ascii=False)
    raw_snapshot = task.get("request_snapshot")
    request_json = ""
    raw_client = str(task.get("client_id") or "").strip()
    if not raw_client and isinstance(raw_snapshot, dict):
        raw_client = str(raw_snapshot.get("client_id") or "").strip()
    try:
        from core.task_history import inspect_client_id

        safe_client, client_status = inspect_client_id(raw_client)
    except Exception:
        safe_client, client_status = (raw_client[:128] if raw_client else ""), ("ok" if raw_client else "missing")
    if client_status == "ok":
        client_id = safe_client
    elif client_status == "unsafe":
        # 保留原始明确字段，供历史预览阻断；公开接口不得回传该值。
        client_id = raw_client[:128]
    else:
        client_id = ""
    task["client_id"] = client_id
    dispatch_boundary = normalize_dispatch_boundary(task.get("dispatch_boundary"))
    task["dispatch_boundary"] = dispatch_boundary
    try:
        from core.api_keys import normalize_principal

        owner_principal = normalize_principal(task.get("owner_principal"))
    except Exception:
        owner_principal = ""
    # 旧记录保持空归属，禁止在后续落盘时猜成 anonymous。
    if str(task.get("owner_principal") or "").strip() and not owner_principal:
        owner_principal = ""
    task["owner_principal"] = owner_principal
    if isinstance(raw_snapshot, dict) and raw_snapshot:
        try:
            from core import task_history

            prepared = task_history.prepare_snapshot_for_storage(
                raw_snapshot,
                client_id=client_id,
            )
            if isinstance(prepared, dict) and prepared:
                task["request_snapshot"] = prepared
                encoded = task_history.encode_snapshot_json(prepared)
                if len(encoded.encode("utf-8")) <= task_history.SNAPSHOT_MAX_UTF8_BYTES:
                    request_json = encoded
        except Exception:
            request_json = ""

    conn = sqlite3.connect(db_path, timeout=3)
    try:
        _ensure_schema(conn)
        if task.get("_new_key"):
            conn.execute("INSERT INTO request_keys VALUES (?, ?, ?)",
                         (*task["_new_key"], task["id"]))
        conn.execute(
            """
            INSERT OR REPLACE INTO v1_tasks
            (id, kind, status, model, service, prompt, created_at, updated_at, error, text, video_media_id, failover, media_json, requested_model, attempts_json, request_json, client_id, dispatch_boundary, owner_principal)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                str(task.get("id") or ""),
                str(task.get("kind") or "image"),
                str(task.get("status") or "queued"),
                str(task.get("model") or ""),
                str(task.get("service") or ""),
                str(task.get("prompt") or "")[:200],
                float(task.get("created_at") or time.time()),
                float(task.get("updated_at") or time.time()),
                str(task.get("error") or "")[:500],
                str(task.get("text") or "")[:1000],
                str(task.get("video_media_id") or ""),
                1 if task.get("failover") else 0,
                json.dumps(compact_media, ensure_ascii=False),
                str(task.get("requested_model") or "")[:160],
                attempts_json,
                request_json,
                client_id,
                dispatch_boundary,
                owner_principal,
            ),
        )
        conn.commit()
    finally:
        conn.close()


def get_task_by_id(db_path: str, task_id: str) -> dict[str, Any] | None:
    """按完整任务 ID 从 SQLite 精确读取单条任务详情。"""
    tid = str(task_id or "").strip()
    if not tid or not db_path or not os.path.exists(db_path):
        return None
    conn = sqlite3.connect(db_path, timeout=3)
    try:
        _ensure_schema(conn)
        conn.row_factory = sqlite3.Row
        row = conn.execute("SELECT * FROM v1_tasks WHERE id = ? LIMIT 1", (tid,)).fetchone()
        if row is None:
            return None
        return _row_to_task_dict(row)
    finally:
        conn.close()


def query_tasks_page(
    db_path: str,
    *,
    limit: int = 20,
    before_ts: float | None = None,
    before_id: str = "",
    offset: int = 0,
    status: str = "",
    kind: str = "",
    service: str = "",
    since_ts: float | None = None,
    until_ts: float | None = None,
) -> dict[str, Any]:
    """按时间倒序分页读取任务轻摘要（不加载 media_json / text / request_json 正文）。"""
    safe_limit = max(1, min(100, int(limit or 20)))
    safe_offset = max(0, int(offset or 0))
    if not db_path or not os.path.exists(db_path):
        return {"items": [], "total": 0, "has_more": False, "next_cursor": None}

    filter_clauses: list[str] = []
    filter_params: list[Any] = []

    st = str(status or "").strip().lower()
    if st == "active":
        filter_clauses.append("status IN ('queued', 'processing')")
    elif st == "done":
        filter_clauses.append("status IN ('succeeded', 'cancelled')")
    elif st in ("queued", "processing", "succeeded", "failed", "cancelled"):
        filter_clauses.append("status = ?")
        filter_params.append(st)

    kd = str(kind or "").strip().lower()
    if kd in ("image", "video", "audio"):
        filter_clauses.append("kind = ?")
        filter_params.append(kd)

    svc = str(service or "").strip().lower()
    if svc:
        filter_clauses.append("LOWER(service) = ?")
        filter_params.append(svc)

    if since_ts is not None:
        filter_clauses.append("created_at >= ?")
        filter_params.append(float(since_ts))
    if until_ts is not None:
        filter_clauses.append("created_at <= ?")
        filter_params.append(float(until_ts))

    page_clauses = list(filter_clauses)
    page_params = list(filter_params)
    use_cursor = before_ts is not None
    if use_cursor:
        bid = str(before_id or "").strip()
        if bid:
            page_clauses.append("(created_at < ? OR (created_at = ? AND id < ?))")
            page_params.extend([float(before_ts), float(before_ts), bid])
        else:
            page_clauses.append("created_at < ?")
            page_params.append(float(before_ts))

    where_filter = ("WHERE " + " AND ".join(filter_clauses)) if filter_clauses else ""
    where_page = ("WHERE " + " AND ".join(page_clauses)) if page_clauses else ""

    conn = sqlite3.connect(db_path, timeout=3)
    try:
        _ensure_schema(conn)
        conn.row_factory = sqlite3.Row
        total_row = conn.execute(
            f"SELECT COUNT(*) AS cnt FROM v1_tasks {where_filter}",
            tuple(filter_params),
        ).fetchone()
        total = int(total_row["cnt"]) if total_row is not None else 0

        sql = (
            "SELECT id, kind, status, model, requested_model, service, prompt, "
            "created_at, updated_at, error, failover, "
            "CASE WHEN request_json IS NOT NULL AND request_json != '' THEN 1 ELSE 0 END AS has_request_snapshot "
            f"FROM v1_tasks {where_page} "
            "ORDER BY created_at DESC, id DESC LIMIT ?"
        )
        exec_params = list(page_params) + [safe_limit + 1]
        if not use_cursor and safe_offset > 0:
            sql += " OFFSET ?"
            exec_params.append(safe_offset)

        rows = conn.execute(sql, tuple(exec_params)).fetchall()
        has_more = len(rows) > safe_limit
        sliced = rows[:safe_limit]
        items: list[dict[str, Any]] = []
        for r in sliced:
            items.append(
                {
                    "id": r["id"],
                    "kind": r["kind"],
                    "status": r["status"],
                    "model": r["model"],
                    "requested_model": r["requested_model"] or "",
                    "service": r["service"],
                    "prompt": r["prompt"] or "",
                    "created_at": float(r["created_at"] or 0),
                    "updated_at": float(r["updated_at"] or 0),
                    "error": r["error"] or "",
                    "failover": bool(r["failover"]),
                    "has_request_snapshot": bool(r["has_request_snapshot"]),
                }
            )
        next_cursor = None
        if has_more and items:
            last = items[-1]
            next_cursor = {"before_ts": last["created_at"], "before_id": last["id"]}
        return {
            "items": items,
            "total": total,
            "has_more": has_more,
            "next_cursor": next_cursor,
        }
    finally:
        conn.close()


def find_request(db_path, key_hash):
    conn = sqlite3.connect(db_path, timeout=3)
    try:
        conn.row_factory = sqlite3.Row
        row = conn.execute("""SELECT t.*, k.fingerprint FROM request_keys k
                              JOIN v1_tasks t ON t.id=k.task_id WHERE k.key_hash=?""",
                           (key_hash,)).fetchone()
        return (row["fingerprint"], _row_to_task_dict(row)) if row else None
    finally:
        conn.close()


def sanitize_upstream_task_id(raw: Any) -> str:
    text = str(raw or "").strip()
    if not _RECEIPT_ID_RE.fullmatch(text):
        return ""
    return text


def constructed_video_query_path(upstream_task_id: Any) -> str:
    """不信任库内路径，只从通过校验的上游任务 ID 构造查询路径。"""
    safe_id = sanitize_upstream_task_id(upstream_task_id)
    if not safe_id:
        return ""
    return f"/v1/videos/{safe_id}"


def constructed_video_status_path(upstream_task_id: Any) -> str:
    """只读状态路径只能由校验后的上游任务 ID 构造。"""
    safe_id = sanitize_upstream_task_id(upstream_task_id)
    if not safe_id:
        return ""
    return f"/v1/videos/{safe_id}/status"


def sanitize_instance_id(raw: Any) -> str:
    text = str(raw or "").strip().lower()
    if re.fullmatch(r"^[a-f0-9]{32}$", text):
        return text
    return ""


def sanitize_account_id(raw: Any) -> str:
    return sanitize_upstream_task_id(raw)


def receipt_has_recovery_bindings(receipt: dict[str, Any] | None) -> bool:
    if not isinstance(receipt, dict):
        return False
    if str(receipt.get("recovery_state") or "") == "account_changed":
        return False
    return bool(
        sanitize_upstream_task_id(receipt.get("local_task_id"))
        and sanitize_upstream_task_id(receipt.get("upstream_task_id"))
        and sanitize_instance_id(receipt.get("instance_id"))
        and sanitize_account_id(receipt.get("account_id"))
    )


def is_gateway_restart_interrupt_error(error: Any) -> bool:
    text = str(error or "")
    return "服务重启中断" in text


def _receipt_contains_secret(raw: Any) -> bool:
    if isinstance(raw, dict):
        for key, value in raw.items():
            if str(key or "").strip().lower() in _RECEIPT_FORBIDDEN_KEYS:
                return True
            if _receipt_contains_secret(value):
                return True
        return False
    if isinstance(raw, (list, tuple)):
        return any(_receipt_contains_secret(item) for item in raw)
    return False


def normalize_upstream_receipt(raw: dict[str, Any] | None) -> dict[str, Any] | None:
    """只保留对账所需的最小非敏感字段；发现凭据字段则整单丢弃。"""
    if not isinstance(raw, dict) or _receipt_contains_secret(raw):
        return None
    local_task_id = sanitize_upstream_task_id(raw.get("local_task_id"))
    upstream_task_id = sanitize_upstream_task_id(raw.get("upstream_task_id"))
    adapter = str(raw.get("adapter") or "").strip()
    service = str(raw.get("service") or "").strip()
    query_method = str(raw.get("query_method") or "").strip().upper()
    query_path = str(raw.get("query_path") or "").strip()
    auth_mode = str(raw.get("auth_mode") or "").strip()
    auth_context = str(raw.get("auth_context") or "").strip().lower()
    try:
        attempt_index = int(raw.get("attempt_index"))
    except (TypeError, ValueError):
        return None
    if (
        not local_task_id
        or not upstream_task_id
        or attempt_index < 0
        or adapter != RECEIPT_ADAPTER_OPENAI_VIDEOS
        or service != RECEIPT_SERVICE_MUSE
        or query_method != "GET"
        or auth_mode != RECEIPT_AUTH_MODE_LOCAL_BEARER
        or auth_context not in (RECEIPT_AUTH_PRESENT, RECEIPT_AUTH_UNKNOWN)
    ):
        return None
    expected_path = constructed_video_query_path(upstream_task_id)
    if not expected_path or query_path != expected_path:
        return None
    receipt_id = sanitize_upstream_task_id(raw.get("receipt_id")) or f"{local_task_id}:{attempt_index}"
    instance_id = sanitize_instance_id(raw.get("instance_id"))
    account_id = sanitize_account_id(raw.get("account_id"))
    recovery_state = str(raw.get("recovery_state") or "").strip()[:64]
    recovery_reason = str(raw.get("recovery_reason") or "").strip()[:240]
    return {
        "receipt_id": receipt_id,
        "local_task_id": local_task_id,
        "attempt_index": attempt_index,
        "adapter": adapter,
        "service": service,
        "model": str(raw.get("model") or "")[:128],
        "upstream_task_id": upstream_task_id,
        "query_method": "GET",
        "query_path": expected_path,
        "auth_mode": RECEIPT_AUTH_MODE_LOCAL_BEARER,
        "auth_context": auth_context,
        "created_at": float(raw.get("created_at") or time.time()),
        "instance_id": instance_id,
        "account_id": account_id,
        "recovery_state": recovery_state,
        "recovery_reason": recovery_reason,
    }


def persist_upstream_receipt(db_path: str, raw: dict[str, Any]) -> dict[str, Any] | None:
    receipt = normalize_upstream_receipt(raw)
    if receipt is None or not db_path:
        return None
    existing = None
    try:
        for item in get_receipts_for_task(db_path, receipt["local_task_id"]):
            if int(item.get("attempt_index") or 0) == int(receipt["attempt_index"]):
                existing = item
                break
    except Exception:
        existing = None
    if existing:
        if not receipt.get("instance_id"):
            receipt["instance_id"] = existing.get("instance_id") or ""
        if not receipt.get("account_id"):
            receipt["account_id"] = existing.get("account_id") or ""
        if not receipt.get("recovery_state"):
            receipt["recovery_state"] = existing.get("recovery_state") or ""
        if not receipt.get("recovery_reason"):
            receipt["recovery_reason"] = existing.get("recovery_reason") or ""
    conn = sqlite3.connect(db_path, timeout=3)
    try:
        _ensure_schema(conn)
        conn.execute(
            """
            INSERT OR REPLACE INTO v1_upstream_receipts
            (receipt_id, local_task_id, attempt_index, adapter, service, model,
             upstream_task_id, query_method, query_path, auth_mode, auth_context, created_at,
             instance_id, account_id, recovery_state, recovery_reason)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                receipt["receipt_id"],
                receipt["local_task_id"],
                receipt["attempt_index"],
                receipt["adapter"],
                receipt["service"],
                receipt["model"],
                receipt["upstream_task_id"],
                receipt["query_method"],
                receipt["query_path"],
                receipt["auth_mode"],
                receipt["auth_context"],
                receipt["created_at"],
                receipt.get("instance_id") or "",
                receipt.get("account_id") or "",
                receipt.get("recovery_state") or "",
                receipt.get("recovery_reason") or "",
            ),
        )
        conn.commit()
        return receipt
    finally:
        conn.close()


def _row_to_receipt(row: sqlite3.Row) -> dict[str, Any] | None:
    """读库后重新规范化；路径必须能由校验后的上游 ID 精确构造。"""
    return normalize_upstream_receipt(
        {
            "receipt_id": row["receipt_id"],
            "local_task_id": row["local_task_id"],
            "attempt_index": int(row["attempt_index"] or 0),
            "adapter": row["adapter"],
            "service": row["service"],
            "model": row["model"] or "",
            "upstream_task_id": row["upstream_task_id"],
            "query_method": row["query_method"],
            "query_path": row["query_path"],
            "auth_mode": row["auth_mode"],
            "auth_context": row["auth_context"],
            "created_at": float(row["created_at"] or 0),
            "instance_id": row["instance_id"] if "instance_id" in row.keys() else "",
            "account_id": row["account_id"] if "account_id" in row.keys() else "",
            "recovery_state": row["recovery_state"] if "recovery_state" in row.keys() else "",
            "recovery_reason": row["recovery_reason"] if "recovery_reason" in row.keys() else "",
        }
    )


def bind_upstream_receipt(
    db_path: str,
    local_task_id: str,
    attempt_index: int,
    *,
    instance_id: str = "",
    account_id: str = "",
) -> dict[str, Any] | None:
    """补写非敏感绑定。已有绑定不得被空值覆盖。"""
    receipts = get_receipts_for_task(db_path, local_task_id)
    current = None
    for item in receipts:
        if int(item.get("attempt_index") or 0) == int(attempt_index):
            current = item
            break
    if current is None:
        return None
    next_instance = sanitize_instance_id(instance_id) or str(current.get("instance_id") or "")
    incoming_account = sanitize_account_id(account_id)
    current_account = sanitize_account_id(current.get("account_id"))
    if incoming_account and current_account and incoming_account != current_account:
        updated = dict(current)
        updated["recovery_state"] = "account_changed"
        updated["recovery_reason"] = RECEIPT_ACCOUNT_CHANGED_ERROR
        return persist_upstream_receipt(db_path, updated)
    next_account = incoming_account or current_account
    if next_instance == str(current.get("instance_id") or "") and next_account == str(current.get("account_id") or ""):
        return current
    updated = dict(current)
    updated["instance_id"] = next_instance
    updated["account_id"] = next_account
    return persist_upstream_receipt(db_path, updated)


def update_receipt_recovery_state(
    db_path: str,
    local_task_id: str,
    attempt_index: int,
    recovery_state: str,
    recovery_reason: str = "",
) -> dict[str, Any] | None:
    receipts = get_receipts_for_task(db_path, local_task_id)
    current = None
    for item in receipts:
        if int(item.get("attempt_index") or 0) == int(attempt_index):
            current = item
            break
    if current is None:
        return None
    updated = dict(current)
    updated["recovery_state"] = str(recovery_state or "").strip()[:64]
    updated["recovery_reason"] = str(recovery_reason or "").strip()[:240]
    return persist_upstream_receipt(db_path, updated)


def get_receipts_for_task(db_path: str, local_task_id: str) -> list[dict[str, Any]]:
    tid = sanitize_upstream_task_id(local_task_id)
    if not tid or not db_path or not os.path.exists(db_path):
        return []
    conn = sqlite3.connect(db_path, timeout=3)
    try:
        _ensure_schema(conn)
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            """
            SELECT * FROM v1_upstream_receipts
            WHERE local_task_id = ?
            ORDER BY attempt_index ASC, created_at ASC
            """,
            (tid,),
        ).fetchall()
        return [receipt for receipt in (_row_to_receipt(row) for row in rows) if receipt]
    finally:
        conn.close()


def list_latest_receipts(db_path: str) -> list[dict[str, Any]]:
    """每个本地任务只返回最后一次尝试的回执，避免把本地任务和尝试混成一条。"""
    if not db_path or not os.path.exists(db_path):
        return []
    conn = sqlite3.connect(db_path, timeout=3)
    try:
        _ensure_schema(conn)
        conn.row_factory = sqlite3.Row
        rows = conn.execute(
            """
            SELECT r.* FROM v1_upstream_receipts r
            JOIN (
                SELECT local_task_id, MAX(attempt_index) AS attempt_index
                FROM v1_upstream_receipts
                GROUP BY local_task_id
            ) latest
              ON latest.local_task_id = r.local_task_id
             AND latest.attempt_index = r.attempt_index
            ORDER BY r.created_at ASC, r.local_task_id ASC
            """
        ).fetchall()
        return [receipt for receipt in (_row_to_receipt(row) for row in rows) if receipt]
    finally:
        conn.close()


def compare_and_update_task(
    db_path: str,
    task_id: str,
    *,
    expected_status: str,
    expected_updated_at: float,
    expected_error: str,
    new_status: str,
    new_error: str,
    new_updated_at: float,
    media: dict[str, Any] | None = None,
    text: str | None = None,
) -> bool:
    """仅当状态、版本和错误文案都未变时写回。取消或终态不得被覆盖。"""
    tid = str(task_id or "").strip()
    if not tid or not db_path:
        return False
    conn = sqlite3.connect(db_path, timeout=3)
    try:
        _ensure_schema(conn)
        row = conn.execute(
            "SELECT status, updated_at, error, media_json, text FROM v1_tasks WHERE id = ? LIMIT 1",
            (tid,),
        ).fetchone()
        if row is None:
            return False
        cur_status, cur_updated, cur_error, cur_media, cur_text = row
        if str(cur_status or "") != str(expected_status or ""):
            return False
        if abs(float(cur_updated or 0) - float(expected_updated_at or 0)) > 1e-6:
            return False
        if str(cur_error or "") != str(expected_error or ""):
            return False
        if str(cur_status or "") in ("cancelled", "succeeded"):
            return False
        media_json = cur_media if media is None else json.dumps(media, ensure_ascii=False)
        text_val = cur_text if text is None else str(text or "")[:1000]
        cur = conn.execute(
            """
            UPDATE v1_tasks
            SET status=?, error=?, updated_at=?, media_json=?, text=?
            WHERE id=? AND status=? AND updated_at=? AND error=?
            """,
            (
                str(new_status or ""),
                str(new_error or "")[:500],
                float(new_updated_at),
                media_json or "{}",
                text_val,
                tid,
                str(expected_status or ""),
                float(expected_updated_at or 0),
                str(expected_error or ""),
            ),
        )
        conn.commit()
        return int(cur.rowcount or 0) == 1
    finally:
        conn.close()


def receipt_store_contains_secrets(db_path: str) -> bool:
    """扫描回执表文本，确认没有把凭据写进库。"""
    if not db_path or not os.path.exists(db_path):
        return False
    conn = sqlite3.connect(db_path, timeout=3)
    try:
        _ensure_schema(conn)
        rows = conn.execute("SELECT * FROM v1_upstream_receipts").fetchall()
        blob = json.dumps(rows, ensure_ascii=False).lower()
        return any(mark in blob for mark in ("bearer ", "api_key", "cookie", "authorization"))
    finally:
        conn.close()
