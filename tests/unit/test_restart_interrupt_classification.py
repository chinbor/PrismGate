# -*- coding: utf-8 -*-
"""重启中断分类：仅确凿未派发才标未提交上游。临时 SQLite + 计数模拟，不连真实服务。"""
from __future__ import annotations

import sqlite3
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from core import model_health, v1_gateway, v1_task_store
from core.task_queue import TaskQueue


class RestartInterruptClassificationTests(unittest.TestCase):
    def setUp(self) -> None:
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
        self.resolve_patch = patch.object(v1_gateway, "resolve_model_candidates", return_value=[("s", "m", {})])
        self.observe_patch = patch.object(v1_gateway.model_health, "observe_outcome")
        self.resolve_patch.start()
        self.observe_patch.start()
        self.upstream_calls = 0
        self.upstream_started = threading.Event()
        self.release_upstream = threading.Event()

        def _counting_execute(*_args, **_kwargs):
            self.upstream_calls += 1
            row = v1_task_store.get_task_by_id(self.db_path, self.last_task_id) if self.last_task_id else None
            self.db_status_at_upstream = None if row is None else row.get("status")
            self.db_boundary_at_upstream = None if row is None else row.get("dispatch_boundary")
            self.upstream_started.set()
            self.release_upstream.wait(2)
            return {"ok": True, "images": ["dummy"]}

        self.last_task_id = ""
        self.db_status_at_upstream = None
        self.db_boundary_at_upstream = None
        self.exec_patch = patch.object(v1_gateway, "_execute", side_effect=_counting_execute)
        self.exec_patch.start()
        v1_gateway._init_task_db()

    def tearDown(self) -> None:
        self.release_upstream.set()
        with v1_gateway._WAKE:
            v1_gateway._QUEUE.pending.clear()
            v1_gateway._QUEUE.running.clear()
            v1_gateway._QUEUE.paused = False
            v1_gateway._WAKE.notify_all()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        self.exec_patch.stop()
        self.observe_patch.stop()
        self.resolve_patch.stop()
        self.db_patch.stop()
        self.health_patch.stop()
        self.tmp.cleanup()

    def _create(self, prompt: str = "hello", key: str = "", client: str = "studio"):
        created = v1_gateway.create_task(
            "image",
            {"model": "m", "prompt": prompt},
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
            idempotency_key=key,
            client=client,
        )
        if created.get("status") == 200:
            self.last_task_id = created["body"]["id"]
        return created

    def _restart(self) -> None:
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        v1_gateway._QUEUE = TaskQueue(2)
        v1_gateway._init_task_db()

    def _public(self, task_id: str) -> dict:
        return v1_gateway.get_task(task_id, "image")

    def test_processing_boundary_persisted_before_any_upstream_call(self) -> None:
        created = self._create("before-upstream")
        self.assertEqual(created["status"], 200)
        self.assertTrue(self.upstream_started.wait(2))
        self.assertEqual(self.upstream_calls, 1)
        self.assertEqual(self.db_status_at_upstream, "processing")
        self.assertEqual(self.db_boundary_at_upstream, v1_task_store.DISPATCH_PROCESSING)
        live = v1_task_store.get_task_by_id(self.db_path, created["body"]["id"])
        self.assertEqual(live["status"], "processing")
        self.assertEqual(live["dispatch_boundary"], v1_task_store.DISPATCH_PROCESSING)
        self.release_upstream.set()

    def test_queued_restart_marks_undispatched_without_unknown_or_resend(self) -> None:
        v1_gateway.control_queue("pause")
        created = self._create("still-queued")
        self.assertEqual(created["status"], 200)
        tid = created["body"]["id"]
        stored = v1_task_store.get_task_by_id(self.db_path, tid)
        self.assertEqual(stored["status"], "queued")
        self.assertEqual(stored["dispatch_boundary"], v1_task_store.DISPATCH_QUEUED)
        self.assertEqual(self.upstream_calls, 0)

        self._restart()
        pub = self._public(tid)
        self.assertEqual(pub["status"], "failed")
        self.assertIn("任务中断", pub["error"])
        self.assertIn("排队时中断，未提交上游", pub["error"])
        self.assertIs(pub.get("outcome_unknown"), False)
        self.assertEqual(self.upstream_calls, 0)

        replay = self._create("still-queued")
        self.assertEqual(replay["status"], 200)
        self.assertNotEqual(replay["body"]["id"], tid)

    def test_processing_restart_stays_unknown_and_does_not_resend(self) -> None:
        created = self._create("in-flight")
        tid = created["body"]["id"]
        self.assertTrue(self.upstream_started.wait(2))
        self.assertEqual(self.upstream_calls, 1)

        self._restart()
        pub = self._public(tid)
        self.assertEqual(pub["status"], "failed")
        self.assertIn("任务中断", pub["error"])
        self.assertIn("执行中断，上游结果未知", pub["error"])
        self.assertTrue(pub.get("outcome_unknown"))
        self.assertEqual(self.upstream_calls, 1)
        self.release_upstream.set()

    def test_legacy_queued_without_boundary_is_unknown(self) -> None:
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(
                """
                INSERT INTO v1_tasks
                (id, kind, status, model, service, prompt, created_at, updated_at, dispatch_boundary)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                ("legacy-queued", "image", "queued", "m", "s", "old", time.time(), time.time(), ""),
            )
            conn.commit()
        finally:
            conn.close()

        self._restart()
        pub = self._public("legacy-queued")
        self.assertEqual(pub["status"], "failed")
        self.assertIn("执行中断，上游结果未知", pub["error"])
        self.assertNotIn("未提交上游", pub["error"])
        self.assertTrue(pub.get("outcome_unknown"))
        self.assertEqual(self.upstream_calls, 0)

    def test_legacy_schema_without_boundary_column_is_unknown(self) -> None:
        Path(self.db_path).unlink(missing_ok=True)
        conn = sqlite3.connect(self.db_path)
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
                "INSERT INTO v1_tasks (id, kind, status, model, service, prompt, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
                ("old-queued", "image", "queued", "m", "s", "legacy", time.time(), time.time()),
            )
            conn.commit()
        finally:
            conn.close()

        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        v1_gateway._init_task_db()
        pub = self._public("old-queued")
        self.assertEqual(pub["status"], "failed")
        self.assertIn("执行中断，上游结果未知", pub["error"])
        self.assertTrue(pub.get("outcome_unknown"))

    def test_processing_persist_failure_never_calls_upstream(self) -> None:
        v1_gateway.control_queue("pause")
        created = self._create("persist-window")
        tid = created["body"]["id"]
        stored = v1_task_store.get_task_by_id(self.db_path, tid)
        self.assertEqual(stored["dispatch_boundary"], v1_task_store.DISPATCH_QUEUED)

        original_persist = v1_task_store.persist_task

        def _fail_processing(db_path, task):
            if str(task.get("status") or "") == "processing":
                raise OSError("synthetic persist failure")
            return original_persist(db_path, task)

        with patch.object(v1_task_store, "persist_task", side_effect=_fail_processing):
            v1_gateway._run_task(
                tid,
                "image",
                [("s", "m", {})],
                {
                    "prompt": "persist-window",
                    "images": [],
                    "aspect_ratio": "",
                    "duration": "",
                    "video_media_id": "",
                    "keep_url": False,
                    "max_audios": 0,
                    "n": 1,
                },
                [],
                lambda _sid: "k",
            )
        self.assertEqual(self.upstream_calls, 0)
        live = v1_gateway._TASKS[tid]
        self.assertEqual(live["status"], "failed")
        self.assertIn("未提交上游", live["error"])
        db_row = v1_task_store.get_task_by_id(self.db_path, tid)
        self.assertEqual(db_row["status"], "queued")
        self.assertEqual(db_row["dispatch_boundary"], v1_task_store.DISPATCH_QUEUED)

        self._restart()
        pub = self._public(tid)
        self.assertIn("排队时中断，未提交上游", pub["error"])
        self.assertIs(pub.get("outcome_unknown"), False)
        self.assertEqual(self.upstream_calls, 0)

    def test_failover_never_returns_to_queued(self) -> None:
        statuses: list[str] = []

        def _failover_execute(service_id, model, prompt, *_args, **_kwargs):
            row = v1_task_store.get_task_by_id(self.db_path, self.last_task_id)
            statuses.append(row["status"] if row else "")
            self.upstream_calls += 1
            if self.upstream_calls == 1:
                return {"ok": False, "error": "first candidate failed", "status": 502}
            return {"ok": True, "images": ["dummy"]}

        self.release_upstream.set()
        with patch.object(v1_gateway, "_execute", side_effect=_failover_execute):
            with patch.object(
                v1_gateway,
                "resolve_model_candidates",
                return_value=[("s1", "m1", {}), ("s2", "m2", {})],
            ):
                created = self._create("failover-path")
                self.assertEqual(created["status"], 200)
                deadline = time.time() + 3
                while time.time() < deadline:
                    pub = self._public(created["body"]["id"])
                    if pub["status"] in ("succeeded", "failed"):
                        break
                    time.sleep(0.03)
                else:
                    self.fail("failover task did not finish")
        self.assertEqual(statuses, ["processing", "processing"])
        self.assertNotIn("queued", statuses)
        self.assertEqual(self._public(created["body"]["id"])["status"], "succeeded")

    def test_idempotent_replay_after_queued_interrupt_does_not_reuse_old_id(self) -> None:
        v1_gateway.control_queue("pause")
        first = self._create("same-body", key="shot-1", client="studio")
        self.assertEqual(first["status"], 200)
        replay = self._create("same-body", key="shot-1", client="studio")
        self.assertEqual(replay["body"]["id"], first["body"]["id"])
        self.assertTrue(replay["body"].get("replayed"))
        self._restart()
        pub = self._public(first["body"]["id"])
        self.assertIn("未提交上游", pub["error"])
        again = self._create("same-body", key="shot-1", client="studio")
        self.assertEqual(again["status"], 200)
        self.assertTrue(again["body"].get("replayed"))
        self.assertEqual(again["body"]["id"], first["body"]["id"])
        self.assertEqual(self.upstream_calls, 0)


if __name__ == "__main__":
    unittest.main()
