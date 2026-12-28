# -*- coding: utf-8 -*-
"""Muse 重启恢复 v2：临时库 + 真实形状假上游。覆盖处理中绑定、条件写回、网关重启待确认。"""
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

from core import model_health, model_tester, muse_receipt_recovery, v1_gateway, v1_task_store
from core.task_queue import TaskQueue

_REAL_TIME_SLEEP = time.sleep
INSTANCE_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
INSTANCE_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
ACCOUNT_A = "accounitaaaa"
ACCOUNT_B = "accounitbbbb"
KEY = "muse-test-key-not-real"


class _TimeProxy:
    def sleep(self, _seconds: float) -> None:
        _REAL_TIME_SLEEP(0)

    def __getattr__(self, name: str):
        return getattr(time, name)


class RealShapeMuseHandler(BaseHTTPRequestHandler):
    posts = 0
    poll_gets = 0
    status_gets = 0
    health_gets = 0
    content_gets = 0
    last_health_auth = ""
    instance_id = INSTANCE_A
    account_id = ACCOUNT_A
    account_selected = True
    created_id = "task_realshape0001"
    video_url = "http://127.0.0.1/real-out.mp4"
    poll_mode = "complete_on_poll"
    status_mode = "completed"
    hang_status_sec = 0.0
    status_error = ""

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
        return token == KEY

    def do_POST(self):
        type(self).posts += 1
        self._read_json()
        if not self._auth_ok():
            self._send(401, {"error": "unauthorized"})
            return
        self._send(200, {"id": type(self).created_id, "status": "queued"})

    def _account(self) -> str:
        return type(self).account_id if type(self).account_selected else ""

    def do_GET(self):
        if self.path == "/healthz":
            type(self).health_gets += 1
            type(self).last_health_auth = self.headers.get("Authorization") or ""
            self._send(
                200,
                {
                    "status": "ok",
                    "instance_id": type(self).instance_id,
                    "readonly_status": True,
                    "status_path_template": "/v1/videos/{task_id}/status",
                },
            )
            return
        if self.path.endswith("/content"):
            type(self).content_gets += 1
            self._send(500, {"error": "download forbidden"})
            return
        if not self._auth_ok():
            self._send(401, {"error": "unauthorized"})
            return
        status_path = f"/v1/videos/{type(self).created_id}/status"
        poll_path = f"/v1/videos/{type(self).created_id}"
        if self.path == status_path:
            type(self).status_gets += 1
            if type(self).hang_status_sec:
                time.sleep(type(self).hang_status_sec)
            payload = {
                "id": type(self).created_id,
                "task_id": type(self).created_id,
                "readonly": True,
                "instance_id": type(self).instance_id,
                "account": self._account(),
                "error": type(self).status_error,
            }
            if type(self).status_mode == "pending":
                payload["status"] = "processing"
            elif type(self).status_mode == "failed":
                payload["status"] = "failed"
                payload["error"] = type(self).status_error or "upstream failed"
            elif type(self).status_mode == "restart":
                payload["status"] = "failed"
                payload["error"] = type(self).status_error or "服务重启中断了任务，请重新提交"
            else:
                payload["status"] = "completed"
                payload["url"] = type(self).video_url
            self._send(200, payload)
            return
        if self.path != poll_path:
            self._send(404, {"error": "missing"})
            return
        type(self).poll_gets += 1
        payload = {
            "id": type(self).created_id,
            "status": "processing",
            "progress": 15,
            "instance_id": type(self).instance_id,
        }
        if self._account():
            payload["account"] = self._account()
        if type(self).poll_mode == "stay_processing":
            self._send(200, payload)
            return
        payload["status"] = "completed"
        payload["account"] = type(self).account_id
        payload["url"] = type(self).video_url
        self._send(200, payload)


class MuseRestartRecoveryV2Tests(unittest.TestCase):
    def setUp(self) -> None:
        for name, value in {
            "posts": 0,
            "poll_gets": 0,
            "status_gets": 0,
            "health_gets": 0,
            "content_gets": 0,
            "last_health_auth": "",
            "instance_id": INSTANCE_A,
            "account_id": ACCOUNT_A,
            "account_selected": True,
            "poll_mode": "complete_on_poll",
            "status_mode": "completed",
            "hang_status_sec": 0.0,
            "status_error": "",
            "video_url": "http://127.0.0.1/real-out.mp4",
        }.items():
            setattr(RealShapeMuseHandler, name, value)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), RealShapeMuseHandler)
        self.port = int(self.server.server_address[1])
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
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
        v1_gateway._RECOVERY_INFLIGHT.clear()
        self.services = [{"id": "muse2api", "name": "muse2api", "port": self.port}]
        self.resolve_patch = patch.object(
            v1_gateway,
            "resolve_model_candidates",
            return_value=[("muse2api", "muse-video", {"category": "video", "protocols": ["openai_videos"]})],
        )
        self.observe_patch = patch.object(v1_gateway.model_health, "observe_outcome")
        self.resolve_patch.start()
        self.observe_patch.start()
        self.time_proxy_patch = patch.object(model_tester, "time", _TimeProxy())
        self.time_proxy_patch.start()

    def tearDown(self) -> None:
        RealShapeMuseHandler.poll_mode = "complete_on_poll"
        self.time_proxy_patch.stop()
        self.observe_patch.stop()
        self.resolve_patch.stop()
        with v1_gateway._WAKE:
            v1_gateway._QUEUE.pending.clear()
            v1_gateway._QUEUE.running.clear()
            v1_gateway._WAKE.notify_all()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        v1_gateway._RECOVERY_INFLIGHT.clear()
        self.db_patch.stop()
        self.health_patch.stop()
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def _wait_terminal(self, task_id: str, timeout: float = 5.0) -> dict:
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            last = v1_gateway.get_task(task_id, "video")
            if last.get("status") in ("succeeded", "failed", "cancelled"):
                return last
            time.sleep(0.05)
        self.fail(f"task did not finish: {last}")

    def _create_video(self) -> str:
        created = v1_gateway.create_task(
            "video",
            {"model": "muse-video", "prompt": "london rain"},
            self.services,
            lambda _sid: KEY,
            client="studio",
        )
        self.assertEqual(created.get("status"), 200, created)
        return created["body"]["id"]

    def _receipt(self, task_id: str) -> dict:
        rows = v1_task_store.get_receipts_for_task(self.db_path, task_id)
        self.assertEqual(len(rows), 1, rows)
        return rows[0]

    def _restart_processing(self, task_id: str) -> None:
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(
                "UPDATE v1_tasks SET status='processing', error='', media_json='{}', video_media_id='' WHERE id=?",
                (task_id,),
            )
            conn.commit()
        finally:
            conn.close()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False

    def test_processing_binds_account_once_gateway_selected_it(self):
        RealShapeMuseHandler.poll_mode = "stay_processing"
        RealShapeMuseHandler.account_selected = True
        task_id = self._create_video()
        deadline = time.monotonic() + 4
        receipt = None
        while time.monotonic() < deadline:
            rows = v1_task_store.get_receipts_for_task(self.db_path, task_id)
            if rows and rows[0].get("account_id") and rows[0].get("instance_id"):
                receipt = rows[0]
                break
            time.sleep(0.05)
        v1_gateway.cancel_task(task_id)
        self.assertIsNotNone(receipt)
        self.assertEqual(receipt.get("account_id"), ACCOUNT_A)
        self.assertTrue(v1_task_store.receipt_has_recovery_bindings(receipt))
        self.assertNotIn(KEY.encode("utf-8"), Path(self.db_path).read_bytes())

    def test_processing_without_selected_account_stays_unbound(self):
        RealShapeMuseHandler.poll_mode = "stay_processing"
        RealShapeMuseHandler.account_selected = False
        task_id = self._create_video()
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            rows = v1_task_store.get_receipts_for_task(self.db_path, task_id)
            if rows and rows[0].get("instance_id"):
                break
            time.sleep(0.05)
        v1_gateway.cancel_task(task_id)
        receipt = self._receipt(task_id)
        self.assertFalse(receipt.get("account_id"))
        self.assertFalse(v1_task_store.receipt_has_recovery_bindings(receipt))

    def test_restart_after_processing_bind_can_recover_completed(self):
        RealShapeMuseHandler.poll_mode = "stay_processing"
        task_id = self._create_video()
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            rows = v1_task_store.get_receipts_for_task(self.db_path, task_id)
            if rows and v1_task_store.receipt_has_recovery_bindings(rows[0]):
                break
            time.sleep(0.05)
        self._restart_processing(task_id)
        RealShapeMuseHandler.status_mode = "completed"
        stats = v1_gateway.reconcile_interrupted_video_receipts(self.services, lambda _sid: KEY)
        self.assertEqual(stats["recovered"], 1)
        recovered = v1_gateway.get_task(task_id, "video")
        self.assertEqual(recovered["status"], "succeeded")
        self.assertEqual(RealShapeMuseHandler.posts, 1)
        self.assertEqual(RealShapeMuseHandler.content_gets, 0)

    def test_account_change_stays_pending_without_guessing(self):
        task_id = self._create_video()
        self._wait_terminal(task_id)
        receipt = self._receipt(task_id)
        v1_task_store.bind_upstream_receipt(
            self.db_path, task_id, 0, account_id=ACCOUNT_B
        )
        changed = self._receipt(task_id)
        self.assertEqual(changed.get("account_id"), receipt.get("account_id"))
        self.assertEqual(changed.get("recovery_state"), "account_changed")
        self._restart_processing(task_id)
        stats = v1_gateway.reconcile_interrupted_video_receipts(self.services, lambda _sid: KEY)
        self.assertEqual(stats["recovered"], 0)
        self.assertEqual(stats["queried"], 0)
        unknown = v1_gateway.get_task(task_id, "video")
        self.assertTrue(unknown.get("pending_confirmation"))

    def test_wrong_account_status_does_not_recover(self):
        task_id = self._create_video()
        self._wait_terminal(task_id)
        self._restart_processing(task_id)
        RealShapeMuseHandler.account_id = ACCOUNT_B
        RealShapeMuseHandler.video_url = "http://127.0.0.1/other-account.mp4"
        stats = v1_gateway.reconcile_interrupted_video_receipts(self.services, lambda _sid: KEY)
        unknown = v1_gateway.get_task(task_id, "video")
        self.assertEqual(stats["recovered"], 0)
        self.assertNotIn("other-account.mp4", json.dumps(unknown))
        self.assertTrue(unknown.get("pending_confirmation"))

    def test_cancel_during_status_query_is_not_overwritten(self):
        task_id = self._create_video()
        self._wait_terminal(task_id)
        self._restart_processing(task_id)
        RealShapeMuseHandler.hang_status_sec = 0.6
        result = {}

        def run_recovery():
            result["stats"] = v1_gateway.reconcile_interrupted_video_receipts(
                self.services, lambda _sid: KEY
            )

        worker = threading.Thread(target=run_recovery)
        worker.start()
        time.sleep(0.15)
        with v1_gateway._TASK_LOCK:
            v1_gateway._init_task_db()
            task = v1_gateway._TASKS.get(task_id)
            task["status"] = "cancelled"
            task["error"] = "用户已取消"
            task["updated_at"] = time.time()
            v1_gateway._persist_task(task)
        worker.join(timeout=5)
        loaded = v1_gateway.get_task(task_id, "video")
        self.assertEqual(loaded["status"], "cancelled", loaded)

    def test_simultaneous_recovery_does_not_double_write_or_resend(self):
        task_id = self._create_video()
        self._wait_terminal(task_id)
        self._restart_processing(task_id)
        results = []

        def run_recovery():
            results.append(v1_gateway.reconcile_interrupted_video_receipts(self.services, lambda _sid: KEY))

        threads = [threading.Thread(target=run_recovery) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=5)
        recovered = v1_gateway.get_task(task_id, "video")
        self.assertEqual(recovered["status"], "succeeded")
        self.assertEqual(RealShapeMuseHandler.posts, 1)
        self.assertEqual(sum(item.get("recovered", 0) for item in results), 1)

    def test_gateway_restart_error_including_legacy_resubmit_text_stays_pending(self):
        task_id = self._create_video()
        self._wait_terminal(task_id)
        self._restart_processing(task_id)
        RealShapeMuseHandler.status_mode = "restart"
        RealShapeMuseHandler.status_error = "服务重启中断了任务，请重新提交"
        stats = v1_gateway.reconcile_interrupted_video_receipts(self.services, lambda _sid: KEY)
        unknown = v1_gateway.get_task(task_id, "video")
        self.assertEqual(stats["recovered"], 0)
        self.assertEqual(stats["failed"], 0)
        self.assertTrue(unknown.get("pending_confirmation"))
        self.assertIn("待确认", unknown.get("error") or "")
        self.assertNotIn("请重新提交", unknown.get("error") or "")
        self.assertNotIn("重新提交", unknown.get("recovery_action") or "")
        self.assertEqual(
            muse_receipt_recovery.classify_upstream_status(
                {"status": "failed", "error": "服务重启中断了任务，请重新提交"}
            ),
            "restart_unknown",
        )

    def test_history_unknown_interrupt_does_not_prompt_resubmit(self):
        history_js = Path(__file__).resolve().parents[2] / "desktop/src/index.tsx"
        text = history_js.read_text(encoding="utf-8")
        self.assertIn("不要重新提交", text)
        self.assertIn("结果待确认，不要重新提交", text)
        self.assertNotIn("确认继续提交重试", text)

    def test_old_db_upgrade_is_idempotent_and_preserves_rows(self):
        old_db = str(Path(self.tmp.name) / "legacy.db")
        conn = sqlite3.connect(old_db)
        try:
            conn.execute(
                """
                CREATE TABLE v1_tasks (
                    id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL,
                    model TEXT NOT NULL, service TEXT NOT NULL, prompt TEXT NOT NULL,
                    created_at REAL NOT NULL, updated_at REAL NOT NULL,
                    error TEXT DEFAULT '', text TEXT DEFAULT '', video_media_id TEXT DEFAULT '',
                    failover INTEGER DEFAULT 0, media_json TEXT DEFAULT '{}'
                )
                """
            )
            conn.execute(
                """
                CREATE TABLE v1_upstream_receipts (
                    receipt_id TEXT PRIMARY KEY, local_task_id TEXT NOT NULL, attempt_index INTEGER NOT NULL,
                    adapter TEXT NOT NULL, service TEXT NOT NULL, model TEXT NOT NULL,
                    upstream_task_id TEXT NOT NULL, query_method TEXT NOT NULL, query_path TEXT NOT NULL,
                    auth_mode TEXT NOT NULL, auth_context TEXT NOT NULL, created_at REAL NOT NULL,
                    UNIQUE(local_task_id, attempt_index)
                )
                """
            )
            conn.execute(
                "INSERT INTO v1_tasks (id, kind, status, model, service, prompt, created_at, updated_at, error) "
                "VALUES ('legacy1', 'video', 'succeeded', 'muse-video', 'muse2api', 'keep-me', 1, 2, '')"
            )
            conn.execute(
                """
                INSERT INTO v1_upstream_receipts
                (receipt_id, local_task_id, attempt_index, adapter, service, model,
                 upstream_task_id, query_method, query_path, auth_mode, auth_context, created_at)
                VALUES ('legacy1:0', 'legacy1', 0, 'openai_videos', 'muse2api', 'muse-video',
                        'muse_upstream_1', 'GET', '/v1/videos/muse_upstream_1',
                        'local_gateway_bearer', 'present', 1)
                """
            )
            conn.commit()
        finally:
            conn.close()
        loaded: dict = {}
        v1_task_store.init_task_db(old_db, loaded)
        v1_task_store.init_task_db(old_db, loaded)
        self.assertEqual(loaded["legacy1"]["prompt"], "keep-me")
        conn = sqlite3.connect(old_db)
        try:
            cols = [row[1] for row in conn.execute("PRAGMA table_info(v1_upstream_receipts)")]
            task_rows = conn.execute("SELECT id, status, prompt FROM v1_tasks").fetchall()
        finally:
            conn.close()
        self.assertEqual(cols.count("instance_id"), 1)
        self.assertEqual(task_rows, [("legacy1", "succeeded", "keep-me")])


if __name__ == "__main__":
    unittest.main()
