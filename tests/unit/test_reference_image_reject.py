# -*- coding: utf-8 -*-
"""聚合生图拒绝未支持的 reference_image，避免静默丢图。临时数据 + 模拟上游。"""
from __future__ import annotations

import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from core import api_keys, model_health, v1_gateway, v1_task_store
from core.task_queue import TaskQueue

ASSET_ID = "a" * 32
LOCAL_REF = f"/v1/assets/{ASSET_ID}"
EXTERNAL_IMAGE = "https://cdn.example.com/refs/cat.png"
SUPPORTED_META = {
    "category": "image",
    "supports_images": True,
    "min_images": 0,
    "max_images": 4,
    "protocols": ["chat_completions"],
}


class ReferenceImageRejectTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db_path = str(self.tmp / "v1-tasks.db")
        self.health_patch = patch.object(model_health, "PATH", str(self.tmp / "health.json"))
        self.db_patch = patch.object(v1_gateway, "_TASK_DB_PATH", self.db_path)
        self.health_patch.start()
        self.db_patch.start()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
            v1_gateway._DIRTY.clear()
        v1_gateway._QUEUE = TaskQueue(2)
        self.resolve_patch = patch.object(
            v1_gateway,
            "resolve_model_candidates",
            return_value=[("s", "m", dict(SUPPORTED_META))],
        )
        self.resolve_one_patch = patch.object(
            v1_gateway, "resolve_model", return_value=("s", "m", dict(SUPPORTED_META))
        )
        self.observe_patch = patch.object(v1_gateway.model_health, "observe_outcome")
        self.resolve_patch.start()
        self.resolve_one_patch.start()
        self.observe_patch.start()
        self.upstream_calls = 0

        def _count(*_a, **_k):
            self.upstream_calls += 1
            return {"ok": True, "images": ["dummy"]}

        self.exec_patch = patch.object(v1_gateway, "_execute", side_effect=_count)
        self.exec_patch.start()
        v1_gateway._init_task_db()
        self.principal = api_keys.principal_for_master()

    def tearDown(self) -> None:
        self._drain()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        self.exec_patch.stop()
        self.observe_patch.stop()
        self.resolve_one_patch.stop()
        self.resolve_patch.stop()
        self.db_patch.stop()
        self.health_patch.stop()

    def _drain(self) -> None:
        deadline = time.time() + 4
        while time.time() < deadline:
            with v1_gateway._TASK_LOCK:
                active = [t for t in v1_gateway._TASKS.values() if t.get("status") in ("queued", "processing")]
            if not active:
                return
            time.sleep(0.03)

    def _create(self, payload: dict, *, key: str = "", kind: str = "image"):
        return v1_gateway.create_task(
            kind,
            payload,
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
            idempotency_key=key,
            client="studio",
            principal=self.principal,
        )

    def _assert_rejected(self, created: dict) -> None:
        self.assertEqual(created["status"], 400, created)
        dumped = json.dumps(created, ensure_ascii=False)
        self.assertIn("images", dumped)
        self.assertNotIn(ASSET_ID, dumped)
        self.assertNotIn(LOCAL_REF, dumped)
        self.assertNotIn("data:image", dumped)
        self.assertEqual(self.upstream_calls, 0)
        with v1_gateway._TASK_LOCK:
            self.assertEqual(v1_gateway._TASKS, {})

    def test_image_task_rejects_reference_image_only_and_mixed(self) -> None:
        only = self._create(
            {"model": "m", "prompt": "ref-only", "reference_image": LOCAL_REF},
            key="ref-only",
        )
        self._assert_rejected(only)
        self.assertIn("reference_image", json.dumps(only, ensure_ascii=False))

        mixed = self._create(
            {
                "model": "m",
                "prompt": "mixed",
                "images": [EXTERNAL_IMAGE],
                "reference_image": LOCAL_REF,
            },
            key="ref-mixed",
        )
        self._assert_rejected(mixed)

        with_image = self._create(
            {
                "model": "m",
                "prompt": "image-plus-ref",
                "image": EXTERNAL_IMAGE,
                "reference_image": EXTERNAL_IMAGE,
            }
        )
        self._assert_rejected(with_image)

        self.assertIsNone(v1_task_store.find_request(self.db_path, v1_gateway._digest(json.dumps(["studio", "ref-only"]))))
        self.assertIsNone(v1_task_store.find_request(self.db_path, v1_gateway._digest(json.dumps(["studio", "ref-mixed"]))))

    def test_rejected_key_is_not_occupied_and_images_still_work(self) -> None:
        rejected = self._create(
            {"model": "m", "prompt": "reuse-key", "reference_image": LOCAL_REF},
            key="reuse-after-reject",
        )
        self._assert_rejected(rejected)

        created = self._create(
            {"model": "m", "prompt": "reuse-key", "images": [EXTERNAL_IMAGE]},
            key="reuse-after-reject",
        )
        self.assertEqual(created["status"], 200, created)
        self.assertFalse(created["body"].get("replayed"))
        deadline = time.time() + 4
        while time.time() < deadline and self.upstream_calls < 1:
            time.sleep(0.03)
        self.assertEqual(self.upstream_calls, 1)

        replay = self._create(
            {"model": "m", "prompt": "reuse-key", "images": [EXTERNAL_IMAGE]},
            key="reuse-after-reject",
        )
        self.assertEqual(replay["status"], 200, replay)
        self.assertTrue(replay["body"].get("replayed"))
        self.assertEqual(replay["body"]["id"], created["body"]["id"])
        self.assertEqual(self.upstream_calls, 1)

    def test_existing_same_key_replay_wins_over_reference_image_reject(self) -> None:
        payload = {"model": "m", "prompt": "legacy-ref", "reference_image": LOCAL_REF}
        task_id = "legacyref01"
        fingerprint = v1_gateway._digest(json.dumps(["image", payload], sort_keys=True))
        key_hash = v1_gateway._digest(json.dumps(["studio", "legacy-ref-key"]))
        task_rec = {
            "id": task_id,
            "status": "succeeded",
            "kind": "image",
            "model": "m",
            "service": "s",
            "prompt": "legacy-ref",
            "client_id": "studio",
            "owner_principal": self.principal,
            "created_at": time.time(),
            "updated_at": time.time(),
            "media": {"images": ["dummy"], "videos": [], "audios": []},
            "_new_key": (key_hash, fingerprint),
        }
        self.assertTrue(v1_gateway._persist_task(task_rec))
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS[task_id] = dict(task_rec)

        replay = self._create(payload, key="legacy-ref-key")
        self.assertEqual(replay["status"], 200, replay)
        self.assertTrue(replay["body"].get("replayed"))
        self.assertEqual(replay["body"]["id"], task_id)
        self.assertEqual(self.upstream_calls, 0)

    def test_sync_generations_rejects_reference_image(self) -> None:
        sync = v1_gateway.images_generations(
            {"model": "m", "prompt": "sync-ref", "reference_image": LOCAL_REF},
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
        )
        self.assertEqual(sync["status"], 400, sync)
        dumped = json.dumps(sync, ensure_ascii=False)
        self.assertIn("images", dumped)
        self.assertNotIn(ASSET_ID, dumped)
        self.assertEqual(self.upstream_calls, 0)

        mixed = v1_gateway.images_generations(
            {
                "model": "m",
                "prompt": "sync-mixed",
                "images": [EXTERNAL_IMAGE],
                "reference_image": LOCAL_REF,
            },
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
        )
        self.assertEqual(mixed["status"], 400, mixed)
        self.assertEqual(self.upstream_calls, 0)

        ok = v1_gateway.images_generations(
            {"model": "m", "prompt": "sync-ok", "images": [EXTERNAL_IMAGE]},
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
        )
        self.assertEqual(ok["status"], 200, ok)
        self.assertEqual(self.upstream_calls, 1)

    def test_video_and_chat_do_not_silently_drop_local_alias_refs(self) -> None:
        video = self._create(
            {"model": "m", "prompt": "vid", "reference_image": LOCAL_REF},
            kind="video",
        )
        self.assertEqual(video["status"], 400, video)
        self.assertNotIn(ASSET_ID, json.dumps(video, ensure_ascii=False))
        self.assertEqual(self.upstream_calls, 0)

        chat = v1_gateway.chat_completions(
            {
                "model": "m",
                "messages": [{"role": "user", "content": "see"}],
                "reference_image": LOCAL_REF,
            },
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
        )
        self.assertEqual(chat["status"], 400, chat)
        self.assertNotIn(ASSET_ID, json.dumps(chat, ensure_ascii=False))
        self.assertEqual(self.upstream_calls, 0)

        empty = self._create({"model": "m", "prompt": "empty-ref", "reference_image": "  ", "images": [EXTERNAL_IMAGE]})
        self.assertEqual(empty["status"], 200, empty)


if __name__ == "__main__":
    unittest.main()
