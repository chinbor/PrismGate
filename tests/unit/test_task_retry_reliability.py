# -*- coding: utf-8 -*-
"""任务快照体积、重试预览字段与幂等键可靠性。只用临时库和模拟上游。"""
from __future__ import annotations

import json
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from core import model_health, task_history, v1_gateway, v1_task_store


def _base_snapshot(**extra):
    snap = {
        "version": 1,
        "endpoint": "/v1/images/tasks",
        "kind": "image",
        "requested_model": "auto/image-best",
        "resolved_model": "m",
        "resolved_service": "s",
        "params": {"model": "auto/image-best", "prompt": "hello"},
        "omitted_fields": [],
        "replayable": True,
        "unrecoverable_reasons": [],
    }
    snap.update(extra)
    return snap


def _pad_snapshot_to_bytes(target: int, filler_char: str = "a", client_id: str = "") -> dict:
    snap = _base_snapshot()
    if client_id:
        snap["client_id"] = client_id
    snap["params"]["prompt"] = ""
    while True:
        size = task_history.snapshot_utf8_size(snap)
        if size == target:
            return snap
        if size < target:
            snap["params"]["prompt"] += filler_char
            continue
        snap["params"]["prompt"] = snap["params"]["prompt"][: -1]
        if task_history.snapshot_utf8_size(snap) == target:
            return snap
        raise AssertionError(f"cannot pad snapshot to {target} bytes")


class TaskRetryReliabilityTests(unittest.TestCase):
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
        self.resolve_patch = patch.object(v1_gateway, "resolve_model_candidates", return_value=[("s", "m", {})])
        self.exec_patch = patch.object(v1_gateway, "_execute", return_value={"ok": True, "images": ["dummy"]})
        self.observe_patch = patch.object(v1_gateway.model_health, "observe_outcome")
        self.resolve_patch.start()
        self.upstream = self.exec_patch.start()
        self.observe_patch.start()

    def tearDown(self) -> None:
        with v1_gateway._WAKE:
            v1_gateway._QUEUE.pending.clear()
            v1_gateway._QUEUE.running.clear()
            v1_gateway._WAKE.notify_all()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        self.observe_patch.stop()
        self.exec_patch.stop()
        self.resolve_patch.stop()
        self.db_patch.stop()
        self.health_patch.stop()
        self.tmp.cleanup()

    def _persist_snapshot_task(self, task_id: str, snapshot: dict, **extra) -> dict:
        rec = {
            "id": task_id,
            "kind": "image",
            "status": extra.get("status", "failed"),
            "model": "m",
            "requested_model": "auto/image-best",
            "service": "s",
            "prompt": "hello",
            "created_at": time.time(),
            "updated_at": time.time(),
            "error": extra.get("error", "模拟失败"),
            "request_snapshot": snapshot,
            "client_id": extra.get("client_id", "studio"),
        }
        v1_task_store.persist_task(self.db_path, rec)
        return rec

    def test_snapshot_exactly_32768_bytes_remains_retryable_after_persist(self) -> None:
        snap = _pad_snapshot_to_bytes(32_768, "a", client_id="studio")
        self.assertEqual(task_history.snapshot_utf8_size(snap), 32_768)
        prepared = task_history.prepare_snapshot_for_storage(snap, client_id="studio")
        self.assertTrue(prepared["replayable"])
        self.assertEqual(prepared["params"]["prompt"], snap["params"]["prompt"])
        self._persist_snapshot_task("snap-32768", prepared)
        loaded = v1_task_store.get_task_by_id(self.db_path, "snap-32768")
        preview = task_history.build_retry_preview(loaded)
        self.assertTrue(preview["can_retry"])
        self.assertEqual(preview["payload"]["prompt"], snap["params"]["prompt"])
        self.assertEqual(preview["task_id"], "snap-32768")
        self.assertEqual(preview["client_id"], "studio")

    def test_snapshot_32769_bytes_is_not_retryable_in_memory_or_disk(self) -> None:
        snap = _pad_snapshot_to_bytes(32_769, "a", client_id="studio")
        self.assertEqual(task_history.snapshot_utf8_size(snap), 32_769)
        prepared = task_history.prepare_snapshot_for_storage(snap, client_id="studio")
        self.assertFalse(prepared["replayable"])
        self.assertEqual(prepared["params"], {})
        self.assertIn(task_history.SNAPSHOT_TOO_LARGE_REASON, prepared["unrecoverable_reasons"])
        self.assertNotIn(snap["params"]["prompt"][:32], json.dumps(prepared, ensure_ascii=False))
        rec = self._persist_snapshot_task("snap-32769", snap)
        self.assertFalse(rec["request_snapshot"]["replayable"])
        loaded = v1_task_store.get_task_by_id(self.db_path, "snap-32769")
        preview = task_history.build_retry_preview(loaded)
        self.assertFalse(preview["can_retry"])
        self.assertIsNone(preview["payload"])
        self.assertTrue(any(task_history.SNAPSHOT_TOO_LARGE_REASON in r for r in preview["blocking_reasons"]))

    def test_multibyte_snapshot_uses_utf8_bytes_not_character_count(self) -> None:
        snap = _base_snapshot()
        snap["params"]["prompt"] = "汉"
        while task_history.snapshot_utf8_size(snap) <= 32_768:
            snap["params"]["prompt"] += "汉"
        self.assertGreater(task_history.snapshot_utf8_size(snap), 32_768)
        self.assertLessEqual(len(task_history.encode_snapshot_json(snap)), 32_768)
        prepared = task_history.prepare_snapshot_for_storage(snap, client_id="studio")
        self.assertFalse(prepared["replayable"])
        self._persist_snapshot_task("snap-multibyte", snap)
        loaded = v1_task_store.get_task_by_id(self.db_path, "snap-multibyte")
        self.assertFalse(task_history.build_retry_preview(loaded)["can_retry"])

    def test_oversized_snapshot_stays_blocked_after_restart(self) -> None:
        snap = _pad_snapshot_to_bytes(32_769, "b", client_id="studio")
        self._persist_snapshot_task("snap-restart", snap)
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        v1_task_store.init_task_db(self.db_path, v1_gateway._TASKS, limit=20)
        loaded = v1_task_store.get_task_by_id(self.db_path, "snap-restart")
        preview = task_history.build_retry_preview(loaded)
        self.assertFalse(preview["can_retry"])
        self.assertTrue(any("32768" in r for r in preview["blocking_reasons"]))

    def test_legacy_record_without_snapshot_stays_blocked(self) -> None:
        v1_task_store.persist_task(
            self.db_path,
            {
                "id": "legacy-no-snap",
                "kind": "image",
                "status": "failed",
                "model": "m",
                "service": "s",
                "prompt": "old",
                "created_at": time.time(),
                "updated_at": time.time(),
                "error": "HTTP 502",
            },
        )
        loaded = v1_task_store.get_task_by_id(self.db_path, "legacy-no-snap")
        preview = task_history.build_retry_preview(loaded)
        self.assertFalse(preview["can_retry"])
        self.assertFalse(preview["interrupted"])
        self.assertEqual(preview["client_id"], "")

    def test_preview_exposes_task_id_client_and_restart_interrupt(self) -> None:
        snap = task_history.prepare_snapshot_for_storage(
            task_history.build_request_snapshot(
                "image",
                {"model": "auto/image-best", "prompt": "retry me"},
                {"prompt": "retry me", "images": [], "n": 1, "keep_url": False},
                requested_model="auto/image-best",
                resolved_model="m",
                resolved_service="s",
            ),
            client_id="studio",
        )
        self._persist_snapshot_task(
            "interrupted-1",
            snap,
            error="网关管理器已重启，任务中断",
            client_id="studio",
        )
        loaded = v1_task_store.get_task_by_id(self.db_path, "interrupted-1")
        preview = task_history.build_retry_preview(loaded)
        self.assertEqual(preview["task_id"], "interrupted-1")
        self.assertEqual(preview["client_id"], "studio")
        self.assertEqual(preview["idempotency_key"], "retry:interrupted-1")
        self.assertTrue(preview["interrupted"])
        self.assertTrue(any("上游可能已经完成" in w for w in preview["warnings"]))
        self.assertTrue(preview["can_retry"])
        status_code, detail_body = v1_gateway.get_task_history_detail("interrupted-1")
        self.assertEqual(status_code, 200)
        detail = detail_body["task"]
        self.assertEqual(detail["client_id"], "studio")
        self.assertTrue(detail["interrupted"])
        self.assertEqual(detail["retry_preview"]["client_id"], "studio")
        self.assertTrue(detail["retry_preview"]["interrupted"])
        self.assertEqual(detail["retry_preview"]["idempotency_key"], "retry:interrupted-1")
        leaked = json.dumps(detail, ensure_ascii=False)
        self.assertNotIn("key_hash", leaked)
        self.assertNotIn("pgk-", leaked)

    def _create(self, prompt: str, key: str, client: str = "studio"):
        return v1_gateway.create_task(
            "image",
            {"model": "m", "prompt": prompt},
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
            idempotency_key=key,
            client=client,
        )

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

    def test_retry_key_supports_original_task_scope_and_client(self) -> None:
        self.assertLessEqual(len("retry:" + ("a" * 32)), 200)
        first = self._create("hello", "retry:" + ("a" * 32), "studio")
        self.assertEqual(first["status"], 200)
        self._drain()
        replay = self._create("hello", "retry:" + ("a" * 32), "studio")
        self.assertEqual(replay["status"], 200)
        self.assertTrue(replay["body"].get("replayed"))
        self.assertEqual(replay["body"]["id"], first["body"]["id"])
        other_client = self._create("hello", "retry:" + ("a" * 32), "other")
        self.assertEqual(other_client["status"], 200)
        self.assertNotEqual(other_client["body"]["id"], first["body"]["id"])
        conflict = self._create("other-body", "retry:" + ("a" * 32), "studio")
        self.assertEqual(conflict["status"], 409)
        self._drain()

    def test_same_key_concurrency_lost_response_and_restart_replay(self) -> None:
        key = "retry:origtask01"

        def _submit():
            return self._create("same-body", key, "studio")

        with ThreadPoolExecutor(4) as pool:
            replies = list(pool.map(lambda _i: _submit(), range(4)))
        self.assertEqual({r["status"] for r in replies}, {200})
        ids = {r["body"]["id"] for r in replies}
        self.assertEqual(len(ids), 1)
        self._drain()
        lost = self._create("same-body", key, "studio")
        self.assertTrue(lost["body"].get("replayed"))
        self.assertEqual(lost["body"]["id"], next(iter(ids)))
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        restarted = self._create("same-body", key, "studio")
        self.assertEqual(restarted["status"], 200)
        self.assertTrue(restarted["body"].get("replayed"))
        self.assertEqual(restarted["body"]["id"], next(iter(ids)))
        self.assertEqual(self.upstream.call_count, 1)
        mismatch = self._create("different", key, "studio")
        self.assertEqual(mismatch["status"], 409)

    def test_preview_passthrough_rejects_credential_like_client_ids(self) -> None:
        self.assertEqual(task_history.normalize_client_id("client-studio-a"), "client-studio-a")
        self.assertEqual(task_history.normalize_client_id("prismcanvas"), "prismcanvas")
        self.assertEqual(task_history.normalize_client_id("a" * 64), "a" * 64)
        self.assertEqual(task_history.normalize_client_id("A" * 64), "A" * 64)
        sha_client = "b" * 64
        self.assertEqual(task_history.normalize_client_id(sha_client), sha_client)
        for unsafe in (
            "pgk-abcdefghijklmnopqrstuv",
            "pgk-abcd...",
            "Bearer secret-token",
            "studio\nid",
            "x" * 129,
        ):
            self.assertEqual(task_history.normalize_client_id(unsafe), "")

        snap = task_history.prepare_snapshot_for_storage(
            _base_snapshot(),
            client_id="pgk-should-not-leak",
        )
        self.assertNotIn("client_id", snap)
        rec = self._persist_snapshot_task(
            "cred-client",
            _base_snapshot(),
            client_id="pgk-should-not-leak",
        )
        self.assertEqual(rec["client_id"], "pgk-should-not-leak")
        loaded = v1_task_store.get_task_by_id(self.db_path, "cred-client")
        preview = task_history.build_retry_preview(loaded)
        self.assertEqual(preview["client_id"], "")
        self.assertFalse(preview["can_retry"])
        self.assertTrue(any("无法安全重放" in reason for reason in preview["blocking_reasons"]))
        self.assertEqual(preview["idempotency_key"], "retry:cred-client")
        dumped = json.dumps(preview, ensure_ascii=False)
        self.assertNotIn("pgk-", dumped)
        self.assertNotIn("key_hash", dumped)
        status_code, detail_body = v1_gateway.get_task_history_detail("cred-client")
        self.assertEqual(status_code, 200)
        self.assertEqual(detail_body["task"]["client_id"], "")
        self.assertNotIn("pgk-", json.dumps(detail_body, ensure_ascii=False))

        rejected = self._create("hello", "safe-client-key", "pgk-should-not-leak")
        self.assertEqual(rejected["status"], 400)

        hex_created = self._create("hex-client", "hex-client-key", "c" * 64)
        self.assertEqual(hex_created["status"], 200)
        self._drain()
        hex_detail = v1_gateway.get_task_history_detail(hex_created["body"]["id"])[1]["task"]
        self.assertEqual(hex_detail["client_id"], "c" * 64)
        self.assertEqual(hex_detail["retry_preview"]["client_id"], "c" * 64)

    def test_history_detail_exposes_frontend_retry_fields_after_mock_create(self) -> None:
        created = self._create("联调预览", "orig-create-1", "client-studio-a")
        self.assertEqual(created["status"], 200)
        self._drain()
        tid = created["body"]["id"]
        status_code, detail_body = v1_gateway.handle_history_get(
            f"/api/v1-gateway/history/{tid}",
            "",
        )
        self.assertEqual(status_code, 200)
        preview = detail_body["task"]["retry_preview"]
        self.assertEqual(preview["client_id"], "client-studio-a")
        self.assertEqual(preview["idempotency_key"], f"retry:{tid}")
        self.assertIsInstance(preview["interrupted"], bool)
        self.assertFalse(preview["interrupted"])
        self.assertNotIn("api_key", preview)
        self.assertNotIn("key_hash", preview)
        self.assertNotIn("key_prefix", preview)


if __name__ == "__main__":
    unittest.main()
