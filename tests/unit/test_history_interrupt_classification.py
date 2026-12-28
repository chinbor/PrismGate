# -*- coding: utf-8 -*-
"""历史详情中断分类：与公开查询一致，优先持久化派发边界。临时库，不连真实服务。"""
from __future__ import annotations

import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from core import model_health, task_history, v1_gateway, v1_task_store


def _snapshot(prompt: str = "retry me") -> dict:
    return task_history.prepare_snapshot_for_storage(
        task_history.build_request_snapshot(
            "image",
            {"model": "m", "prompt": prompt},
            {"prompt": prompt, "images": [], "n": 1, "keep_url": False},
            requested_model="m",
            resolved_model="m",
            resolved_service="s",
        ),
        client_id="studio",
    )


class HistoryInterruptClassificationTests(unittest.TestCase):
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
        v1_gateway._init_task_db()

    def tearDown(self) -> None:
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        self.db_patch.stop()
        self.health_patch.stop()
        self.tmp.cleanup()

    def _persist(self, task_id: str, **extra) -> None:
        rec = {
            "id": task_id,
            "kind": "image",
            "status": extra.get("status", "failed"),
            "model": "m",
            "requested_model": "m",
            "service": "s",
            "prompt": extra.get("prompt", "hello"),
            "created_at": time.time(),
            "updated_at": time.time(),
            "error": extra.get("error", ""),
            "request_snapshot": extra.get("snapshot", _snapshot()),
            "client_id": "studio",
            "dispatch_boundary": extra.get("dispatch_boundary", ""),
        }
        v1_task_store.persist_task(self.db_path, rec)
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS[task_id] = rec

    def _history(self, task_id: str) -> dict:
        status, body = v1_gateway.handle_history_get(f"/api/v1-gateway/history/{task_id}", "")
        self.assertEqual(status, 200, body)
        return body["task"]

    def _assert_aligned(self, task_id: str) -> tuple[dict, dict]:
        detail = self._history(task_id)
        public = v1_gateway.get_task(task_id, "image")
        preview = detail["retry_preview"]
        self.assertIsInstance(detail["interrupted"], bool)
        self.assertIsInstance(detail["outcome_unknown"], bool)
        self.assertEqual(detail["interrupted"], preview["interrupted"])
        self.assertEqual(detail["outcome_unknown"], preview["outcome_unknown"])
        self.assertEqual(bool(public.get("outcome_unknown")), detail["outcome_unknown"])
        return detail, public

    def test_queued_restart_history_matches_public_and_drops_upstream_charge_warning(self) -> None:
        self._persist(
            "queued-1",
            status="queued",
            error="",
            dispatch_boundary=v1_task_store.DISPATCH_QUEUED,
        )
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        v1_gateway._init_task_db()

        detail, public = self._assert_aligned("queued-1")
        self.assertTrue(detail["interrupted"])
        self.assertFalse(detail["outcome_unknown"])
        self.assertIn("未提交上游", public["error"])
        warnings = " ".join(detail["retry_preview"]["warnings"])
        self.assertIn("尚未提交上游", warnings)
        self.assertNotIn("上游可能已经完成", warnings)
        self.assertNotIn("可能再次消耗", warnings.replace(task_history.RETRY_COST_WARNING, ""))
        self.assertTrue(detail["retry_preview"]["can_retry"])

    def test_processing_restart_history_matches_public_unknown(self) -> None:
        self._persist(
            "proc-1",
            status="processing",
            error="",
            dispatch_boundary=v1_task_store.DISPATCH_PROCESSING,
        )
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        v1_gateway._init_task_db()

        detail, public = self._assert_aligned("proc-1")
        self.assertTrue(detail["interrupted"])
        self.assertTrue(detail["outcome_unknown"])
        self.assertTrue(public.get("outcome_unknown"))
        warnings = " ".join(detail["retry_preview"]["warnings"])
        self.assertIn("上游可能已经完成", warnings)

    def test_legacy_interrupt_without_boundary_is_conservatively_unknown(self) -> None:
        self._persist(
            "legacy-1",
            error="网关管理器已重启，任务中断",
            dispatch_boundary="",
        )
        detail, public = self._assert_aligned("legacy-1")
        self.assertTrue(detail["interrupted"])
        self.assertTrue(detail["outcome_unknown"])
        self.assertTrue(public.get("outcome_unknown"))
        self.assertTrue(any("上游可能已经完成" in w for w in detail["retry_preview"]["warnings"]))

    def test_missing_boundary_column_old_row_is_unknown_after_restart(self) -> None:
        Path(self.db_path).unlink(missing_ok=True)
        conn = sqlite3.connect(self.db_path)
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
                "INSERT INTO v1_tasks (id, kind, status, model, service, prompt, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
                ("old-q", "image", "queued", "m", "s", "old", time.time(), time.time()),
            )
            conn.commit()
        finally:
            conn.close()

        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        v1_gateway._init_task_db()
        detail, public = self._assert_aligned("old-q")
        self.assertTrue(detail["interrupted"])
        self.assertTrue(detail["outcome_unknown"])
        self.assertTrue(public.get("outcome_unknown"))

    def test_timeout_unknown_is_not_restart_interrupt(self) -> None:
        self._persist(
            "timeout-1",
            error="任务超时，已停止本地调度，上游结果未知",
            dispatch_boundary=v1_task_store.DISPATCH_PROCESSING,
        )
        detail, public = self._assert_aligned("timeout-1")
        self.assertFalse(detail["interrupted"])
        self.assertTrue(detail["outcome_unknown"])
        self.assertTrue(public.get("outcome_unknown"))

    def test_succeeded_task_flags_are_false(self) -> None:
        self._persist("ok-1", status="succeeded", error="", dispatch_boundary=v1_task_store.DISPATCH_PROCESSING)
        detail, public = self._assert_aligned("ok-1")
        self.assertFalse(detail["interrupted"])
        self.assertFalse(detail["outcome_unknown"])
        self.assertFalse(bool(public.get("outcome_unknown")))

    def test_definite_failure_is_not_unknown(self) -> None:
        self._persist("fail-1", error="上游返回 HTTP 429 额度不足", dispatch_boundary=v1_task_store.DISPATCH_PROCESSING)
        detail, public = self._assert_aligned("fail-1")
        self.assertFalse(detail["interrupted"])
        self.assertFalse(detail["outcome_unknown"])
        self.assertFalse(bool(public.get("outcome_unknown")))

    def test_error_text_change_keeps_queued_boundary_safe(self) -> None:
        self._persist(
            "text-change-1",
            error="网关管理器已重启，任务中断：文案已调整",
            dispatch_boundary=v1_task_store.DISPATCH_QUEUED,
        )
        detail, public = self._assert_aligned("text-change-1")
        self.assertTrue(detail["interrupted"])
        self.assertFalse(detail["outcome_unknown"])
        self.assertIs(public.get("outcome_unknown"), False)
        self.assertTrue(task_history.classify_task_outcome(v1_task_store.get_task_by_id(self.db_path, "text-change-1"))["undispatched"])

    def test_undispatched_wording_without_boundary_is_not_safe(self) -> None:
        self._persist(
            "text-only-1",
            error="网关管理器已重启，任务中断：排队时中断，未提交上游",
            dispatch_boundary="",
        )
        detail, public = self._assert_aligned("text-only-1")
        self.assertTrue(detail["interrupted"])
        self.assertTrue(detail["outcome_unknown"])
        self.assertTrue(public.get("outcome_unknown"))
        self.assertFalse(task_history.classify_task_outcome({"status": "failed", "error": detail["error"]})["undispatched"])

    def test_conflict_processing_boundary_and_undispatched_text_is_unknown(self) -> None:
        self._persist(
            "conflict-1",
            error="网关管理器已重启，任务中断：排队时中断，未提交上游",
            dispatch_boundary=v1_task_store.DISPATCH_PROCESSING,
        )
        detail, public = self._assert_aligned("conflict-1")
        self.assertTrue(detail["interrupted"])
        self.assertTrue(detail["outcome_unknown"])
        self.assertTrue(public.get("outcome_unknown"))

    def test_conflict_queued_boundary_and_unknown_text_is_unknown(self) -> None:
        self._persist(
            "conflict-2",
            error="网关管理器已重启，任务中断：执行中断，上游结果未知",
            dispatch_boundary=v1_task_store.DISPATCH_QUEUED,
        )
        detail, public = self._assert_aligned("conflict-2")
        self.assertTrue(detail["interrupted"])
        self.assertTrue(detail["outcome_unknown"])
        self.assertTrue(public.get("outcome_unknown"))

    def test_timeout_with_undispatched_wording_is_not_safe(self) -> None:
        self._persist(
            "timeout-2",
            error="任务超时，未提交上游，上游结果未知",
            dispatch_boundary=v1_task_store.DISPATCH_QUEUED,
        )
        detail, public = self._assert_aligned("timeout-2")
        self.assertFalse(detail["interrupted"])
        self.assertTrue(detail["outcome_unknown"])
        self.assertTrue(public.get("outcome_unknown"))


if __name__ == "__main__":
    unittest.main()
