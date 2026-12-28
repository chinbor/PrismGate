# -*- coding: utf-8 -*-
"""client_id 契约：64hex 兼容、子 Key 绑定、同键隔离、旧记录来源。只用临时库和模拟上游。"""
from __future__ import annotations

import hashlib
import http.client
import json
import sqlite3
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from tests.compat import http_host as gm_app
from core import api_keys, model_health, task_history, v1_gateway, v1_task_store
from core.task_queue import TaskQueue

HASH_A = "a" * 64
HASH_B = "B" * 64
SHA_CLIENT = hashlib.sha256(b"studio-hex-client").hexdigest()
MASTER_KEY = "test-client-id-master-key"


class ClientIdContractTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db_path = self.tmp / "v1-tasks.db"
        self.enterContext(patch.object(model_health, "PATH", str(self.tmp / "health.json")))
        self.enterContext(patch.object(v1_gateway, "_TASK_DB_PATH", str(self.db_path)))
        self.enterContext(patch.object(v1_gateway, "resolve_model_candidates", return_value=[("s", "m", {})]))
        self.enterContext(patch.object(v1_gateway.model_health, "observe_outcome"))
        self.upstream = self.enterContext(
            patch.object(v1_gateway, "_execute", return_value={"ok": True, "images": ["dummy"]})
        )
        self.enterContext(
            patch.multiple(
                v1_gateway,
                _TASKS={},
                _TASK_DB_READY=False,
                _DIRTY={},
                _QUEUE=TaskQueue(1),
                _DB_HEALTH={"ready": False, "errors": 0},
            )
        )
        self.enterContext(patch.dict(gm_app._SETTINGS, {"require_v1_auth": True, "v1_api_key": MASTER_KEY}))
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), gm_app.ManagerRequestHandler)
        self.port = self.server.server_port
        self.worker = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)
        self.worker.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.worker.join)
        self.addCleanup(self.server.shutdown)

    def tearDown(self) -> None:
        self._drain()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False

    def _drain(self) -> None:
        deadline = time.time() + 4
        while time.time() < deadline:
            with v1_gateway._TASK_LOCK:
                active = [
                    t for t in v1_gateway._TASKS.values()
                    if t.get("status") in ("queued", "processing")
                ]
            if not active:
                return
            time.sleep(0.03)
        self.fail("模拟任务未在时限内结束")

    def _request(self, method: str, path: str, *, headers: dict[str, str] | None = None, body: dict | None = None):
        payload = None if body is None else json.dumps(body).encode("utf-8")
        req_headers = dict(headers or {})
        if payload is not None:
            req_headers.setdefault("Content-Type", "application/json")
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        try:
            conn.request(method, path, body=payload, headers=req_headers)
            resp = conn.getresponse()
            raw = resp.read()
            parsed = json.loads(raw.decode("utf-8") or "{}")
            return resp.status, parsed
        finally:
            conn.close()

    def test_bound_subkey_accepts_sha256_like_client_id(self) -> None:
        bound = api_keys.create_key(str(self.db_path), name="hash-bound", client_id=SHA_CLIENT)
        self.assertEqual(bound["client_id"], SHA_CLIENT)
        verified = api_keys.verify_key(str(self.db_path), bound["api_key"])
        self.assertIsNotNone(verified)
        self.assertEqual(verified["client_id"], SHA_CLIENT)
        self.assertNotEqual(verified["client_id"], hashlib.sha256(bound["api_key"].encode("utf-8")).hexdigest())
        self.assertNotIn("key_hash", verified)

        status, body = self._request(
            "POST",
            "/v1/images/tasks",
            headers={"Authorization": f"Bearer {bound['api_key']}", "Idempotency-Key": "bound-hex-1"},
            body={"model": "m", "prompt": "bound-hex"},
        )
        self.assertEqual(status, 200, body)
        self._drain()
        detail_status, detail = self._request("GET", f"/api/v1-gateway/history/{body['id']}")
        self.assertEqual(detail_status, 200, detail)
        self.assertEqual(detail["task"]["client_id"], SHA_CLIENT)
        self.assertEqual(detail["task"]["retry_preview"]["client_id"], SHA_CLIENT)
        dumped = json.dumps(detail, ensure_ascii=False)
        self.assertNotIn(bound["api_key"], dumped)
        self.assertNotIn("key_hash", dumped)

        listed = api_keys.list_keys(str(self.db_path))
        self.assertEqual(listed[0]["client_id"], SHA_CLIENT)
        self.assertNotIn("key_hash", listed[0])

    def test_same_idempotency_key_is_isolated_across_hex_clients(self) -> None:
        first = self._request(
            "POST",
            "/v1/images/tasks",
            headers={
                "Authorization": f"Bearer {MASTER_KEY}",
                "X-Client-Id": HASH_A,
                "Idempotency-Key": "shared-hex-retry",
            },
            body={"model": "m", "prompt": "same-hex-body"},
        )
        second = self._request(
            "POST",
            "/v1/images/tasks",
            headers={
                "Authorization": f"Bearer {MASTER_KEY}",
                "X-Client-Id": HASH_B,
                "Idempotency-Key": "shared-hex-retry",
            },
            body={"model": "m", "prompt": "same-hex-body"},
        )
        self.assertEqual(first[0], 200, first[1])
        self.assertEqual(second[0], 200, second[1])
        self.assertNotEqual(first[1]["id"], second[1]["id"])
        replay = self._request(
            "POST",
            "/v1/images/tasks",
            headers={
                "Authorization": f"Bearer {MASTER_KEY}",
                "X-Client-Id": HASH_A,
                "Idempotency-Key": "shared-hex-retry",
            },
            body={"model": "m", "prompt": "same-hex-body"},
        )
        self.assertEqual(replay[0], 200, replay[1])
        self.assertTrue(replay[1].get("replayed"))
        self.assertEqual(replay[1]["id"], first[1]["id"])
        self._drain()
        self.assertEqual(self.upstream.call_count, 2)

        empty_scope = self._request(
            "POST",
            "/v1/images/tasks",
            headers={
                "Authorization": f"Bearer {MASTER_KEY}",
                "Idempotency-Key": "shared-hex-retry",
            },
            body={"model": "m", "prompt": "same-hex-body"},
        )
        self.assertEqual(empty_scope[0], 200, empty_scope[1])
        self.assertNotEqual(empty_scope[1]["id"], first[1]["id"])
        self._drain()

    def test_legacy_hex_client_is_preserved_and_unsafe_legacy_is_blocked(self) -> None:
        now = time.time()
        snap = task_history.build_request_snapshot(
            "image",
            {"model": "m", "prompt": "legacy-hex"},
            {"prompt": "legacy-hex", "images": [], "n": 1, "keep_url": False},
            requested_model="m",
            resolved_model="m",
            resolved_service="s",
        )
        snap["client_id"] = HASH_A
        conn = sqlite3.connect(str(self.db_path), timeout=3)
        try:
            v1_task_store._ensure_schema(conn)
            conn.execute(
                """
                INSERT INTO v1_tasks
                (id, kind, status, model, service, prompt, created_at, updated_at, error, text,
                 video_media_id, failover, media_json, requested_model, attempts_json, request_json, client_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "legacy-hex-task",
                    "image",
                    "failed",
                    "m",
                    "s",
                    "legacy-hex",
                    now,
                    now,
                    "legacy failure",
                    "",
                    "",
                    0,
                    "{}",
                    "m",
                    "[]",
                    json.dumps(snap, ensure_ascii=False),
                    HASH_A,
                ),
            )
            unsafe_snap = dict(snap)
            unsafe_snap["client_id"] = "pgk-legacy-should-not-leak"
            conn.execute(
                """
                INSERT INTO v1_tasks
                (id, kind, status, model, service, prompt, created_at, updated_at, error, text,
                 video_media_id, failover, media_json, requested_model, attempts_json, request_json, client_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "legacy-unsafe-client",
                    "image",
                    "failed",
                    "m",
                    "s",
                    "legacy-unsafe",
                    now,
                    now,
                    "legacy failure",
                    "",
                    "",
                    0,
                    "{}",
                    "m",
                    "[]",
                    json.dumps(unsafe_snap, ensure_ascii=False),
                    "pgk-legacy-should-not-leak",
                ),
            )
            conn.execute(
                """
                INSERT INTO v1_tasks
                (id, kind, status, model, service, prompt, created_at, updated_at, error, text,
                 video_media_id, failover, media_json, requested_model, attempts_json, request_json, client_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    "legacy-no-client",
                    "image",
                    "failed",
                    "m",
                    "s",
                    "legacy-none",
                    now,
                    now,
                    "legacy failure",
                    "",
                    "",
                    0,
                    "{}",
                    "m",
                    "[]",
                    json.dumps({k: v for k, v in snap.items() if k != "client_id"}, ensure_ascii=False),
                    "",
                ),
            )
            conn.commit()
        finally:
            conn.close()

        hex_status, hex_detail = self._request("GET", "/api/v1-gateway/history/legacy-hex-task")
        self.assertEqual(hex_status, 200, hex_detail)
        self.assertEqual(hex_detail["task"]["client_id"], HASH_A)
        self.assertEqual(hex_detail["task"]["retry_preview"]["client_id"], HASH_A)
        self.assertTrue(hex_detail["task"]["retry_preview"]["can_retry"])

        unsafe_status, unsafe_detail = self._request("GET", "/api/v1-gateway/history/legacy-unsafe-client")
        self.assertEqual(unsafe_status, 200, unsafe_detail)
        preview = unsafe_detail["task"]["retry_preview"]
        self.assertEqual(unsafe_detail["task"]["client_id"], "")
        self.assertEqual(preview["client_id"], "")
        self.assertFalse(preview["can_retry"])
        self.assertTrue(any("无法安全重放" in reason for reason in preview["blocking_reasons"]))
        dumped = json.dumps(unsafe_detail, ensure_ascii=False)
        self.assertNotIn("pgk-legacy-should-not-leak", dumped)

        none_status, none_detail = self._request("GET", "/api/v1-gateway/history/legacy-no-client")
        self.assertEqual(none_status, 200, none_detail)
        self.assertEqual(none_detail["task"]["client_id"], "")
        self.assertEqual(none_detail["task"]["retry_preview"]["client_id"], "")
        self.assertTrue(none_detail["task"]["retry_preview"]["can_retry"])

        sneaky = v1_task_store.get_task_by_id(str(self.db_path), "legacy-no-client")
        sneaky["key_hash"] = HASH_A
        sneaky["api_key"] = "pgk-should-not-be-client"
        preview = task_history.build_retry_preview(sneaky)
        self.assertEqual(preview["client_id"], "")

    def test_binding_rejects_credential_like_client_id(self) -> None:
        with self.assertRaises(ValueError):
            api_keys.create_key(str(self.db_path), name="bad-bind", client_id="pgk-not-a-client")
        status, body = self._request(
            "POST",
            "/api/v1-gateway/keys",
            body={"name": "bad-bind-http", "client_id": "Bearer not-a-client"},
        )
        self.assertEqual(status, 400, body)


if __name__ == "__main__":
    unittest.main()
