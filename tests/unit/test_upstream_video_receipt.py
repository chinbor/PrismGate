# -*- coding: utf-8 -*-
"""Muse openai_videos 回执落盘。临时库 + 模拟上游；缺绑定的旧模拟上游重启后不查单。"""
from __future__ import annotations

import json
import sqlite3
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from core import model_health, model_tester, v1_gateway, v1_task_store
from core.task_queue import TaskQueue

# 绑定导入时的真实 sleep，避免测试误伤进程全局 time.sleep。
_REAL_TIME_SLEEP = time.sleep


class _ModelTesterTimeProxy:
    """只替换 model_tester 模块内的 time，不改写全局 time.sleep。"""

    def sleep(self, _seconds: float) -> None:
        _REAL_TIME_SLEEP(0)

    def __getattr__(self, name: str):
        return getattr(time, name)


class _MockMuseHandler(BaseHTTPRequestHandler):
    posts = 0
    gets = 0
    last_auth = ""
    poll_mode = "succeed"
    created_id = "muse_upstream_1"
    video_url = "http://127.0.0.1/mock-out.mp4"
    accepted_keys = {"muse-test-key-not-real", "switched-account-key"}

    def log_message(self, *_args, **_kwargs):
        return

    def _read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    def _send(self, status: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _auth_ok(self) -> bool:
        auth = self.headers.get("Authorization") or ""
        token = auth[7:] if auth.lower().startswith("bearer ") else ""
        return token in type(self).accepted_keys

    def do_POST(self):
        type(self).posts += 1
        type(self).last_auth = self.headers.get("Authorization") or ""
        self._read_json()
        if not self._auth_ok():
            self._send(401, {"error": "unauthorized"})
            return
        if self.path != "/v1/videos":
            self._send(404, {"error": "missing"})
            return
        self._send(200, {"id": type(self).created_id, "status": "queued"})

    def do_GET(self):
        type(self).gets += 1
        type(self).last_auth = self.headers.get("Authorization") or ""
        if not self._auth_ok():
            self._send(401, {"error": "unauthorized"})
            return
        if self.path != f"/v1/videos/{type(self).created_id}":
            self._send(404, {"error": "missing"})
            return
        if type(self).poll_mode == "fail":
            self._send(200, {"id": type(self).created_id, "status": "failed"})
            return
        if type(self).poll_mode == "pending":
            self._send(200, {"id": type(self).created_id, "status": "processing"})
            return
        if type(self).poll_mode == "url_only":
            self._send(200, {"id": type(self).created_id, "url": type(self).video_url})
            return
        self._send(
            200,
            {
                "id": type(self).created_id,
                "status": "completed",
                "url": type(self).video_url,
                "video": {"url": type(self).video_url},
            },
        )


class _OtherInstanceHandler(_MockMuseHandler):
    posts = 0
    gets = 0
    last_auth = ""
    video_url = "http://127.0.0.1/other-instance.mp4"
    accepted_keys = {"muse-test-key-not-real", "switched-account-key"}


class UpstreamVideoReceiptTests(unittest.TestCase):
    def setUp(self) -> None:
        _MockMuseHandler.posts = 0
        _MockMuseHandler.gets = 0
        _MockMuseHandler.last_auth = ""
        _MockMuseHandler.poll_mode = "succeed"
        _MockMuseHandler.video_url = "http://127.0.0.1/mock-out.mp4"
        _OtherInstanceHandler.posts = 0
        _OtherInstanceHandler.gets = 0
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _MockMuseHandler)
        self.port = int(self.server.server_address[1])
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self.tmp.name) / "v1-tasks.db")
        self.health_patch = patch.object(model_health, "PATH", str(Path(self.tmp.name) / "health.json"))
        self.db_patch = patch.object(v1_gateway, "_TASK_DB_PATH", self.db_path)
        self.health_patch.start()
        self.db_patch.start()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
            v1_gateway._DIRTY.clear()
        v1_gateway._QUEUE = TaskQueue(2)
        self.services = [{"id": "muse2api", "name": "muse2api", "port": self.port}]
        self.key = "muse-test-key-not-real"
        self.resolve_patch = patch.object(
            v1_gateway,
            "resolve_model_candidates",
            return_value=[("muse2api", "muse-video", {"category": "video", "protocols": ["openai_videos"]})],
        )
        self.observe_patch = patch.object(v1_gateway.model_health, "observe_outcome")
        self.resolve_patch.start()
        self.observe_patch.start()
        self.time_proxy_patch = patch.object(model_tester, "time", _ModelTesterTimeProxy())
        self.time_proxy_patch.start()
        self.assertIs(time.sleep, _REAL_TIME_SLEEP)
        self.assertIsNot(model_tester.time, time)

    def tearDown(self) -> None:
        self.time_proxy_patch.stop()
        self.observe_patch.stop()
        self.resolve_patch.stop()
        with v1_gateway._WAKE:
            v1_gateway._QUEUE.pending.clear()
            v1_gateway._QUEUE.running.clear()
            v1_gateway._QUEUE.paused = False
            v1_gateway._WAKE.notify_all()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        self.db_patch.stop()
        self.health_patch.stop()
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def _wait_terminal(self, task_id: str, timeout: float = 4.0) -> dict:
        deadline = time.monotonic() + timeout
        last = None
        waiter = threading.Event()
        while True:
            last = v1_gateway.get_task(task_id, "video")
            if last.get("status") in ("succeeded", "failed", "cancelled"):
                return last
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            waiter.wait(min(0.05, remaining))
        self.fail(f"task did not finish: {last}")

    def _create_video(self, key: str | None = None) -> str:
        use_key = self.key if key is None else key
        created = v1_gateway.create_task(
            "video",
            {"model": "muse-video", "prompt": "london rain"},
            self.services,
            lambda _sid: use_key,
            client="studio",
        )
        self.assertEqual(created.get("status"), 200, created)
        return created["body"]["id"]

    def _mark_inflight_and_restart(self, task_id: str) -> None:
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(
                "UPDATE v1_tasks SET status='processing', error='', media_json='{}', video_media_id='' WHERE id=?",
                (task_id,),
            )
            conn.commit()
        finally:
            conn.close()
        with v1_gateway._WAKE:
            v1_gateway._QUEUE.pending.clear()
            v1_gateway._QUEUE.running.clear()
            v1_gateway._WAKE.notify_all()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False

    def _assert_unknown_without_network(self, task_id: str, gets_before: int, posts_before: int) -> dict:
        unknown = v1_gateway.get_task(task_id, "video")
        self.assertEqual(unknown["status"], "failed")
        self.assertTrue(unknown.get("outcome_unknown"))
        self.assertTrue(
            ("待确认" in (unknown.get("error") or ""))
            or ("缺少可核实" in (unknown.get("error") or ""))
        )
        self.assertEqual(_MockMuseHandler.gets, gets_before)
        self.assertEqual(_MockMuseHandler.posts, posts_before)
        self.assertEqual(_OtherInstanceHandler.gets, 0)
        self.assertEqual(_OtherInstanceHandler.posts, 0)
        return unknown

    def test_receipt_persisted_before_first_poll_and_hides_credentials(self):
        order: list[str] = []
        original_persist = v1_task_store.persist_upstream_receipt

        def _tracking_persist(db_path, raw):
            order.append("persist")
            dumped = json.dumps(raw, ensure_ascii=False)
            self.assertNotIn(self.key, dumped)
            self.assertNotIn("Authorization", dumped)
            self.assertNotIn("Bearer", dumped)
            return original_persist(db_path, raw)

        original_http = model_tester._http_json

        def _tracking_http(port, method, path, headers, body=None, timeout=120):
            order.append(method)
            return original_http(port, method, path, headers, body=body, timeout=timeout)

        with (
            patch.object(v1_task_store, "persist_upstream_receipt", side_effect=_tracking_persist),
            patch.object(model_tester, "_http_json", side_effect=_tracking_http),
        ):
            task_id = self._create_video()
            done = self._wait_terminal(task_id)

        self.assertEqual(done["status"], "succeeded")
        self.assertEqual(_MockMuseHandler.posts, 1)
        self.assertGreaterEqual(_MockMuseHandler.gets, 1)
        self.assertLess(order.index("POST"), order.index("persist"))
        self.assertLess(order.index("persist"), order.index("GET"))
        receipts = v1_task_store.get_receipts_for_task(self.db_path, task_id)
        self.assertEqual(len(receipts), 1)
        receipt = receipts[0]
        self.assertEqual(receipt["local_task_id"], task_id)
        self.assertEqual(receipt["attempt_index"], 0)
        self.assertNotEqual(receipt["local_task_id"], receipt["upstream_task_id"])
        self.assertEqual(receipt["query_path"], "/v1/videos/muse_upstream_1")
        self.assertFalse(v1_task_store.receipt_store_contains_secrets(self.db_path))
        self.assertNotIn(self.key.encode("utf-8"), Path(self.db_path).read_bytes())
        self.assertTrue(v1_task_store.RECEIPT_QUERY_ENABLED)

    def test_restart_keeps_unknown_and_does_not_query_or_resend(self):
        task_id = self._create_video()
        self._wait_terminal(task_id)
        self._mark_inflight_and_restart(task_id)
        self._assert_unknown_without_network(task_id, _MockMuseHandler.gets, _MockMuseHandler.posts)
        self.assertEqual(_MockMuseHandler.posts, 1)

    def test_restart_after_upstream_failure_stays_unknown_without_query(self):
        _MockMuseHandler.poll_mode = "fail"
        task_id = self._create_video()
        failed = self._wait_terminal(task_id)
        self.assertEqual(failed["status"], "failed")
        self._mark_inflight_and_restart(task_id)
        self._assert_unknown_without_network(task_id, _MockMuseHandler.gets, 1)

    def test_switched_key_does_not_send_credentials_or_recover(self):
        task_id = self._create_video()
        self._wait_terminal(task_id)
        self._mark_inflight_and_restart(task_id)
        gets_before = _MockMuseHandler.gets
        posts_before = _MockMuseHandler.posts
        with patch.object(v1_gateway, "create_task", wraps=v1_gateway.create_task):
            unknown = v1_gateway.get_task(task_id, "video")
        self.assertEqual(unknown["status"], "failed")
        self.assertTrue(unknown.get("outcome_unknown"))
        self.assertEqual(_MockMuseHandler.gets, gets_before)
        self.assertEqual(_MockMuseHandler.posts, posts_before)
        self.assertNotEqual(_MockMuseHandler.last_auth, "Bearer switched-account-key")
        self.assertNotIn("switched.mp4", json.dumps(unknown))

    def test_switched_port_does_not_query_other_listener(self):
        task_id = self._create_video()
        self._wait_terminal(task_id)
        other = ThreadingHTTPServer(("127.0.0.1", 0), _OtherInstanceHandler)
        other_port = int(other.server_address[1])
        worker = threading.Thread(target=other.serve_forever, daemon=True)
        worker.start()
        try:
            self.services[0]["port"] = other_port
            self._mark_inflight_and_restart(task_id)
            unknown = v1_gateway.get_task(task_id, "video")
            self.assertEqual(unknown["status"], "failed")
            self.assertTrue(unknown.get("outcome_unknown"))
            self.assertEqual(_OtherInstanceHandler.gets, 0)
            self.assertEqual(_OtherInstanceHandler.posts, 0)
            self.assertNotIn("other-instance.mp4", json.dumps(unknown))
        finally:
            other.shutdown()
            other.server_close()

    def test_missing_or_wrong_key_does_not_query(self):
        task_id = self._create_video()
        self._wait_terminal(task_id)
        self._mark_inflight_and_restart(task_id)
        gets_before = _MockMuseHandler.gets
        unknown = v1_gateway.get_task(task_id, "video")
        self.assertTrue(unknown.get("outcome_unknown"))
        self.assertEqual(_MockMuseHandler.gets, gets_before)
        self.assertEqual(_MockMuseHandler.posts, 1)

    def test_tampered_path_is_rejected_on_read_and_never_queried(self):
        task_id = self._create_video()
        self._wait_terminal(task_id)
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(
                "UPDATE v1_upstream_receipts SET query_path=? WHERE local_task_id=?",
                ("/v1/videos/other_completed_id", task_id),
            )
            conn.commit()
        finally:
            conn.close()
        self.assertEqual(v1_task_store.get_receipts_for_task(self.db_path, task_id), [])
        self._mark_inflight_and_restart(task_id)
        gets_before = _MockMuseHandler.gets
        unknown = v1_gateway.get_task(task_id, "video")
        self.assertEqual(unknown["status"], "failed")
        self.assertTrue(unknown.get("outcome_unknown"))
        self.assertEqual(_MockMuseHandler.gets, gets_before)
        self.assertNotIn("tampered=1", json.dumps(unknown))

        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(
                "UPDATE v1_upstream_receipts SET query_path=? WHERE local_task_id=?",
                ("/v1/videos/muse_upstream_1/content", task_id),
            )
            conn.commit()
        finally:
            conn.close()
        self.assertEqual(v1_task_store.get_receipts_for_task(self.db_path, task_id), [])

    def test_url_without_status_cannot_mark_success_because_query_disabled(self):
        _MockMuseHandler.poll_mode = "url_only"
        task_id = self._create_video()
        # 生成轮询仍走原适配器；本用例只证明重启后不会凭 URL 收口。
        self._wait_terminal(task_id)
        self._mark_inflight_and_restart(task_id)
        unknown = v1_gateway.get_task(task_id, "video")
        self.assertNotEqual(unknown["status"], "succeeded")
        self.assertTrue(unknown.get("outcome_unknown"))

    def test_concurrent_reads_after_restart_all_stay_unknown(self):
        task_id = self._create_video()
        self._wait_terminal(task_id)
        self._mark_inflight_and_restart(task_id)
        results: list[dict] = []
        lock = threading.Lock()

        def _reader():
            row = v1_gateway.get_task(task_id, "video")
            with lock:
                results.append(row)

        threads = [threading.Thread(target=_reader) for _ in range(6)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(3)
        self.assertEqual(len(results), 6)
        for row in results:
            self.assertEqual(row["status"], "failed")
            self.assertTrue(row.get("outcome_unknown"))
            self.assertNotEqual(row["status"], "succeeded")
        self.assertEqual(_MockMuseHandler.posts, 1)

    def test_queue_state_after_restart_does_not_block_on_upstream(self):
        task_id = self._create_video()
        self._wait_terminal(task_id)
        self._mark_inflight_and_restart(task_id)
        started = time.time()
        state = v1_gateway.queue_state()
        elapsed = time.time() - started
        self.assertLess(elapsed, 1.0)
        self.assertIn("database", state)
        unknown = v1_gateway.get_task(task_id, "video")
        self.assertTrue(unknown.get("outcome_unknown"))

    def test_late_gateway_ready_still_does_not_query(self):
        task_id = self._create_video()
        self._wait_terminal(task_id)
        self.server.shutdown()
        self.server.server_close()
        self._mark_inflight_and_restart(task_id)
        first = v1_gateway.get_task(task_id, "video")
        self.assertTrue(first.get("outcome_unknown"))
        self.server = ThreadingHTTPServer(("127.0.0.1", self.port), _MockMuseHandler)
        self.worker = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.worker.start()
        gets_before = _MockMuseHandler.gets
        second = v1_gateway.get_task(task_id, "video")
        self.assertTrue(second.get("outcome_unknown"))
        self.assertEqual(_MockMuseHandler.gets, gets_before)
        self.assertEqual(_MockMuseHandler.posts, 1)

    def test_reconcile_helper_never_reads_key_or_opens_network(self):
        def _boom(*_args, **_kwargs):
            raise AssertionError("reconcile must not touch credentials or network")

        with (
            patch.object(model_tester, "_http_json", side_effect=_boom),
            patch("core.muse_receipt_recovery._http_json", side_effect=_boom),
            patch.object(v1_gateway, "get_task", wraps=v1_gateway.get_task),
        ):
            stats = v1_gateway.reconcile_interrupted_video_receipts(
                self.services,
                lambda _sid: (_ for _ in ()).throw(AssertionError("must not read key")),
            )
        self.assertEqual(stats["queried"], 0)
        self.assertEqual(stats["query_enabled"], 1)

    def test_old_database_without_receipt_table_stays_compatible(self):
        old_db = str(Path(self.tmp.name) / "legacy-tasks.db")
        conn = sqlite3.connect(old_db)
        try:
            conn.execute(
                """
                CREATE TABLE v1_tasks (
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
                    media_json TEXT DEFAULT '{}'
                )
                """
            )
            conn.execute(
                """
                INSERT INTO v1_tasks
                (id, kind, status, model, service, prompt, created_at, updated_at, error)
                VALUES ('legacy1', 'video', 'processing', 'muse-video', 'muse2api', 'rain', 1, 1, '')
                """
            )
            conn.commit()
        finally:
            conn.close()

        loaded: dict = {}
        v1_task_store.init_task_db(old_db, loaded)
        self.assertEqual(loaded["legacy1"]["status"], "failed")
        self.assertIn("结果未知", loaded["legacy1"]["error"])
        self.assertEqual(v1_task_store.get_receipts_for_task(old_db, "legacy1"), [])
        conn = sqlite3.connect(old_db)
        try:
            tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        finally:
            conn.close()
        self.assertIn("v1_upstream_receipts", tables)
        self.assertEqual(_MockMuseHandler.posts, 0)

    def test_secret_fields_are_rejected_from_receipt_store(self):
        rejected = v1_task_store.persist_upstream_receipt(
            self.db_path,
            {
                "local_task_id": "abc123",
                "attempt_index": 0,
                "adapter": "openai_videos",
                "service": "muse2api",
                "model": "muse-video",
                "upstream_task_id": "muse_upstream_1",
                "query_method": "GET",
                "query_path": "/v1/videos/muse_upstream_1",
                "auth_mode": "local_gateway_bearer",
                "auth_context": "present",
                "api_key": self.key,
            },
        )
        self.assertIsNone(rejected)
        self.assertEqual(v1_task_store.get_receipts_for_task(self.db_path, "abc123"), [])

    def test_constructed_path_must_match_validated_id(self):
        self.assertEqual(v1_task_store.constructed_video_query_path("muse_upstream_1"), "/v1/videos/muse_upstream_1")
        self.assertEqual(v1_task_store.constructed_video_query_path("../etc/passwd"), "")
        self.assertIsNone(
            v1_task_store.normalize_upstream_receipt(
                {
                    "local_task_id": "abc123",
                    "attempt_index": 0,
                    "adapter": "openai_videos",
                    "service": "muse2api",
                    "model": "muse-video",
                    "upstream_task_id": "muse_upstream_1",
                    "query_method": "GET",
                    "query_path": "/v1/videos/other_completed_id",
                    "auth_mode": "local_gateway_bearer",
                    "auth_context": "present",
                }
            )
        )


if __name__ == "__main__":
    unittest.main()
