# -*- coding: utf-8 -*-
"""任务主体持久化与跨主体幂等重放防护。临时库 + 计数模拟上游。"""
from __future__ import annotations

import json
import sqlite3
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from core import api_keys, model_health, task_history, v1_gateway, v1_task_store
from core.task_queue import TaskQueue


class TaskOwnerPrincipalTests(unittest.TestCase):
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

        def _count(*_a, **_k):
            self.upstream_calls += 1
            return {"ok": True, "images": ["dummy"]}

        self.exec_patch = patch.object(v1_gateway, "_execute", side_effect=_count)
        self.exec_patch.start()
        v1_gateway._init_task_db()
        self.key_a = api_keys.principal_for_subkey("a" * 16)
        self.key_b = api_keys.principal_for_subkey("b" * 16)
        self.master = api_keys.principal_for_master()

    def tearDown(self) -> None:
        self._drain()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        self.exec_patch.stop()
        self.observe_patch.stop()
        self.resolve_patch.stop()
        self.db_patch.stop()
        self.health_patch.stop()
        self.tmp.cleanup()

    def _drain(self) -> None:
        deadline = time.time() + 4
        while time.time() < deadline:
            with v1_gateway._TASK_LOCK:
                active = [t for t in v1_gateway._TASKS.values() if t.get("status") in ("queued", "processing")]
            if not active:
                return
            time.sleep(0.03)

    def _create(self, principal: str, prompt: str = "same-body", key: str = "shot-1", client: str = "studio"):
        return v1_gateway.create_task(
            "image",
            {"model": "m", "prompt": prompt},
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
            idempotency_key=key,
            client=client,
            principal=principal,
        )

    def test_migration_keeps_legacy_rows_unbound(self) -> None:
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
                ("legacy-1", "image", "succeeded", "m", "s", "old", time.time(), time.time()),
            )
            conn.execute(
                "CREATE TABLE request_keys (key_hash TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, task_id TEXT NOT NULL UNIQUE)"
            )
            key_hash = v1_gateway._digest(json.dumps(["studio", "legacy-key"]))
            fingerprint = v1_gateway._digest(json.dumps(["image", {"model": "m", "prompt": "same-body"}], sort_keys=True))
            conn.execute("INSERT INTO request_keys VALUES (?, ?, ?)", (key_hash, fingerprint, "legacy-1"))
            conn.commit()
        finally:
            conn.close()

        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        v1_gateway._init_task_db()
        loaded = v1_task_store.get_task_by_id(self.db_path, "legacy-1")
        self.assertEqual(loaded.get("owner_principal"), "")
        conflict = self._create(self.master, key="legacy-key")
        self.assertEqual(conflict["status"], 409)
        dumped = json.dumps(conflict["body"], ensure_ascii=False)
        self.assertNotIn("legacy-1", dumped)
        self.assertEqual(self.upstream_calls, 0)

    def test_cross_key_and_master_cannot_replay_or_leak_id(self) -> None:
        first = self._create(self.key_a)
        self.assertEqual(first["status"], 200)
        self._drain()
        self.assertEqual(self.upstream_calls, 1)
        task_id = first["body"]["id"]
        stored = v1_task_store.get_task_by_id(self.db_path, task_id)
        self.assertEqual(stored["owner_principal"], self.key_a)

        for principal in (self.key_b, self.master):
            conflict = self._create(principal)
            self.assertEqual(conflict["status"], 409, principal)
            dumped = json.dumps(conflict["body"], ensure_ascii=False)
            self.assertNotIn(task_id, dumped)
            self.assertNotIn(self.key_a, dumped)
            self.assertNotIn("owner_principal", dumped)
        self.assertEqual(self.upstream_calls, 1)
        self.assertEqual(len(v1_gateway._TASKS), 1)

        public = v1_gateway.get_task(task_id, "image")
        self.assertNotIn("owner_principal", public)
        history = v1_gateway.get_task_history_detail(task_id)[1]["task"]
        self.assertNotIn("owner_principal", history)

    def test_same_principal_replay_survives_restart(self) -> None:
        first = self._create(self.key_a)
        self._drain()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        v1_gateway._init_task_db()
        replay = self._create(self.key_a)
        self.assertEqual(replay["status"], 200)
        self.assertTrue(replay["body"].get("replayed"))
        self.assertEqual(replay["body"]["id"], first["body"]["id"])
        self.assertEqual(self.upstream_calls, 1)
        loaded = v1_task_store.get_task_by_id(self.db_path, first["body"]["id"])
        self.assertEqual(loaded["owner_principal"], self.key_a)

    def test_anonymous_new_record_replays_but_legacy_empty_does_not(self) -> None:
        first = self._create(api_keys.principal_for_anonymous())
        self._drain()
        replay = self._create("")
        self.assertEqual(replay["status"], 200)
        self.assertTrue(replay["body"].get("replayed"))
        self.assertEqual(replay["body"]["id"], first["body"]["id"])
        stored = v1_task_store.get_task_by_id(self.db_path, first["body"]["id"])
        self.assertEqual(stored["owner_principal"], "anonymous")

        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute("UPDATE v1_tasks SET owner_principal='' WHERE id=?", (first["body"]["id"],))
            conn.commit()
        finally:
            conn.close()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        v1_gateway._init_task_db()
        conflict = self._create(api_keys.principal_for_anonymous())
        self.assertEqual(conflict["status"], 409)
        self.assertNotIn(first["body"]["id"], json.dumps(conflict["body"]))
        self.assertEqual(self.upstream_calls, 1)

    def test_concurrent_cross_principal_creates_only_one_upstream_call(self) -> None:
        barrier = threading.Barrier(2)

        def _submit(principal: str):
            barrier.wait(2)
            return self._create(principal, key="race-key")

        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(_submit, [self.key_a, self.key_b]))
        statuses = sorted(item["status"] for item in results)
        self.assertEqual(statuses, [200, 409])
        winner = next(item for item in results if item["status"] == 200)
        loser = next(item for item in results if item["status"] == 409)
        self.assertNotIn(winner["body"]["id"], json.dumps(loser["body"]))
        self._drain()
        self.assertEqual(self.upstream_calls, 1)

    def test_same_idempotency_key_cross_principal_conflicts(self) -> None:
        created = self._create(self.key_a, key="shared-intent-1")
        self._drain()
        self.assertEqual(self.upstream_calls, 1)
        conflict = self._create(self.master, key="shared-intent-1")
        self.assertEqual(conflict["status"], 409)
        dumped = json.dumps(conflict["body"], ensure_ascii=False)
        self.assertNotIn(created["body"]["id"], dumped)
        self.assertNotIn(self.key_a, dumped)
        replay = self._create(self.key_a, key="shared-intent-1")
        self.assertEqual(replay["status"], 200)
        self.assertTrue(replay["body"].get("replayed"))
        self.assertEqual(replay["body"]["id"], created["body"]["id"])
        self.assertEqual(self.upstream_calls, 1)
        self.assertEqual(len(v1_gateway._TASKS), 1)

    def _retry_key_for(self, task_id: str) -> str:
        key = task_history.build_retry_idempotency_key(task_id)
        self.assertEqual(key, f"retry:{task_id}")
        return key

    def test_console_first_retry_uses_real_task_id_as_new_submit(self) -> None:
        created = self._create(self.key_a, prompt="history-retry-src", key="orig-intent")
        self.assertEqual(created["status"], 200)
        self._drain()
        orig_id = created["body"]["id"]
        retry_key = self._retry_key_for(orig_id)
        self.assertNotEqual(retry_key, "orig-intent")
        self.assertEqual(self.upstream_calls, 1)

        first_retry = self._create(self.master, prompt="history-retry-src", key=retry_key)
        self.assertEqual(first_retry["status"], 200)
        self.assertFalse(first_retry["body"].get("replayed"))
        retry_id = first_retry["body"]["id"]
        self.assertNotEqual(retry_id, orig_id)
        self._drain()
        stored = v1_task_store.get_task_by_id(self.db_path, retry_id)
        self.assertEqual(stored["owner_principal"], self.master)
        self.assertEqual(self.upstream_calls, 2)
        self.assertEqual(len(v1_gateway._TASKS), 2)

        replay = self._create(self.master, prompt="history-retry-src", key=retry_key)
        self.assertEqual(replay["status"], 200)
        self.assertTrue(replay["body"].get("replayed"))
        self.assertEqual(replay["body"]["id"], retry_id)
        self._drain()
        self.assertEqual(self.upstream_calls, 2)
        self.assertEqual(len(v1_gateway._TASKS), 2)

    def test_retry_key_master_first_then_subkey_conflicts(self) -> None:
        created = self._create(self.key_a, prompt="order-master-first", key="orig-master-first")
        self._drain()
        orig_id = created["body"]["id"]
        retry_key = self._retry_key_for(orig_id)
        self.assertEqual(self.upstream_calls, 1)

        master_retry = self._create(self.master, prompt="order-master-first", key=retry_key)
        self.assertEqual(master_retry["status"], 200)
        self.assertFalse(master_retry["body"].get("replayed"))
        retry_id = master_retry["body"]["id"]
        self._drain()
        self.assertEqual(self.upstream_calls, 2)
        self.assertEqual(
            v1_task_store.get_task_by_id(self.db_path, retry_id)["owner_principal"],
            self.master,
        )

        subkey_later = self._create(self.key_a, prompt="order-master-first", key=retry_key)
        self.assertEqual(subkey_later["status"], 409)
        dumped = json.dumps(subkey_later["body"], ensure_ascii=False)
        self.assertNotIn(retry_id, dumped)
        self.assertNotIn(orig_id, dumped)
        master_replay = self._create(self.master, prompt="order-master-first", key=retry_key)
        self.assertEqual(master_replay["status"], 200)
        self.assertTrue(master_replay["body"].get("replayed"))
        self.assertEqual(master_replay["body"]["id"], retry_id)
        self._drain()
        self.assertEqual(self.upstream_calls, 2)
        self.assertEqual(len(v1_gateway._TASKS), 2)

    def test_retry_key_subkey_first_then_master_conflicts(self) -> None:
        created = self._create(self.key_a, prompt="order-subkey-first", key="orig-subkey-first")
        self._drain()
        orig_id = created["body"]["id"]
        retry_key = self._retry_key_for(orig_id)
        self.assertEqual(self.upstream_calls, 1)

        subkey_retry = self._create(self.key_a, prompt="order-subkey-first", key=retry_key)
        self.assertEqual(subkey_retry["status"], 200)
        self.assertFalse(subkey_retry["body"].get("replayed"))
        retry_id = subkey_retry["body"]["id"]
        self.assertNotEqual(retry_id, orig_id)
        self._drain()
        self.assertEqual(self.upstream_calls, 2)
        self.assertEqual(
            v1_task_store.get_task_by_id(self.db_path, retry_id)["owner_principal"],
            self.key_a,
        )

        master_later = self._create(self.master, prompt="order-subkey-first", key=retry_key)
        self.assertEqual(master_later["status"], 409)
        dumped = json.dumps(master_later["body"], ensure_ascii=False)
        self.assertNotIn(retry_id, dumped)
        self.assertNotIn(orig_id, dumped)
        subkey_replay = self._create(self.key_a, prompt="order-subkey-first", key=retry_key)
        self.assertEqual(subkey_replay["status"], 200)
        self.assertTrue(subkey_replay["body"].get("replayed"))
        self.assertEqual(subkey_replay["body"]["id"], retry_id)
        self._drain()
        self.assertEqual(self.upstream_calls, 2)
        self.assertEqual(len(v1_gateway._TASKS), 2)


if __name__ == "__main__":
    unittest.main()
