# -*- coding: utf-8 -*-
"""本机素材引用保护：识别、预览阻断、提交 4xx，且不调用上游。"""
from __future__ import annotations

import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from core import model_health, task_history, v1_gateway, v1_http_security, v1_task_store
from core.task_queue import TaskQueue

ASSET_ID = "a" * 32
REL_ASSET = f"/v1/assets/{ASSET_ID}"
LEGACY_ASSET = f"/api/v1-gateway/assets/{ASSET_ID}"
LOOPBACK_ASSET = f"http://127.0.0.1:18999/v1/assets/{ASSET_ID}?download=1"
LOCALHOST_ASSET = f"http://localhost:18999/v1/./assets/{ASSET_ID}"
TRAVERSAL_ASSET = f"/foo/../v1/assets/{ASSET_ID}"
EXTERNAL_LOOKALIKE = f"https://cdn.example.com/v1/assets/{ASSET_ID}"
EXTERNAL_IMAGE = "https://cdn.example.com/refs/cat.png"
CONFIGURED_BASE = "https://media.trusted.example/gate"
CONFIGURED_ASSET = f"{CONFIGURED_BASE}/v1/assets/{ASSET_ID}?download=1"


class LocalMediaRefGuardTests(unittest.TestCase):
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
        self.resolve_one_patch = patch.object(v1_gateway, "resolve_model", return_value=("s", "m", {}))
        self.exec_patch = patch.object(v1_gateway, "_execute", return_value={"ok": True, "images": ["dummy"]})
        self.observe_patch = patch.object(v1_gateway.model_health, "observe_outcome")
        self.resolve_patch.start()
        self.resolve_one_patch.start()
        self.upstream = self.exec_patch.start()
        self.observe_patch.start()
        self.queue_patch = patch.object(v1_gateway, "_QUEUE", TaskQueue(1))
        self.queue_patch.start()

    def tearDown(self) -> None:
        with v1_gateway._WAKE:
            v1_gateway._QUEUE.pending.clear()
            v1_gateway._QUEUE.running.clear()
            v1_gateway._WAKE.notify_all()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        self.queue_patch.stop()
        self.observe_patch.stop()
        self.exec_patch.stop()
        self.resolve_one_patch.stop()
        self.resolve_patch.stop()
        self.db_patch.stop()
        self.health_patch.stop()
        self.tmp.cleanup()

    def test_detects_manager_refs_without_hurting_external_urls(self) -> None:
        bases = ["http://127.0.0.1:18999", CONFIGURED_BASE]
        for ref in (
            REL_ASSET,
            LEGACY_ASSET,
            LOOPBACK_ASSET,
            LOCALHOST_ASSET,
            TRAVERSAL_ASSET,
            f"/v1/assets/{ASSET_ID}?token=should-not-matter",
            CONFIGURED_ASSET,
            f"http://[::1]:18999/api/v1-gateway/assets/{ASSET_ID}",
        ):
            self.assertTrue(v1_http_security.is_manager_local_asset_ref(ref, bases), ref)
        for ref in (
            EXTERNAL_IMAGE,
            EXTERNAL_LOOKALIKE,
            "https://cdn.example.com/video.mp4",
            "http://127.0.0.1:18999/photo.png",
            "https://media.trusted.example/other/v1/assets/" + ASSET_ID,
        ):
            self.assertFalse(v1_http_security.is_manager_local_asset_ref(ref, bases), ref)

    def test_history_preview_blocks_relative_absolute_and_legacy_local_refs(self) -> None:
        v1_gateway.set_public_base_url_getter(lambda: CONFIGURED_BASE)
        self.addCleanup(lambda: v1_gateway.set_public_base_url_getter(None))
        for idx, ref in enumerate((REL_ASSET, LOOPBACK_ASSET, LEGACY_ASSET, CONFIGURED_ASSET)):
            snap = {
                "version": 1,
                "endpoint": "/v1/images/tasks",
                "kind": "image",
                "requested_model": "m",
                "params": {"model": "m", "prompt": "old local ref", "images": [ref]},
                "omitted_fields": [],
                "replayable": True,
                "unrecoverable_reasons": [],
            }
            task = {
                "id": f"legacy-local-{idx}",
                "kind": "image",
                "status": "failed",
                "model": "m",
                "request_snapshot": snap,
            }
            preview = task_history.build_retry_preview(task)
            self.assertFalse(preview["can_retry"], ref)
            self.assertIsNone(preview["payload"])
            self.assertTrue(any("重新选择素材" in reason for reason in preview["blocking_reasons"]), preview)
            dumped = str(preview)
            self.assertNotIn("download=1", dumped)
            self.assertNotIn(ASSET_ID, dumped)

        fresh = task_history.build_request_snapshot(
            "video",
            {
                "model": "m",
                "prompt": "frames",
                "first_frame": REL_ASSET,
                "last_frame": LOOPBACK_ASSET,
                "source_videos": [LEGACY_ASSET],
                "reference_audio": LOOPBACK_ASSET,
            },
            {
                "prompt": "frames",
                "images": [REL_ASSET, LOOPBACK_ASSET],
                "source_videos": [LEGACY_ASSET],
                "reference_audio": LOOPBACK_ASSET,
                "n": 1,
                "keep_url": False,
            },
            requested_model="m",
            resolved_model="m",
            resolved_service="s",
        )
        self.assertFalse(fresh["replayable"])
        reasons = " ".join(fresh["unrecoverable_reasons"])
        self.assertIn("重新选择素材", reasons)

        external = task_history.build_request_snapshot(
            "image",
            {"model": "m", "prompt": "ok", "images": [EXTERNAL_IMAGE]},
            {"prompt": "ok", "images": [EXTERNAL_IMAGE], "n": 1, "keep_url": False},
            requested_model="m",
            resolved_model="m",
            resolved_service="s",
        )
        self.assertTrue(external["replayable"])
        self.assertEqual(external["params"]["images"], [EXTERNAL_IMAGE])

    def _create(self, payload: dict, kind: str = "image"):
        return v1_gateway.create_task(
            kind,
            payload,
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
            client="studio",
        )

    def test_submit_rejects_local_refs_before_queue_and_upstream(self) -> None:
        cases = [
            ("image", {"model": "m", "prompt": "img", "images": [REL_ASSET]}),
            ("image", {"model": "m", "prompt": "img", "images": [LOOPBACK_ASSET]}),
            ("video", {"model": "m", "prompt": "vid", "first_frame": LOOPBACK_ASSET, "last_frame": EXTERNAL_IMAGE}),
            ("video", {"model": "m", "prompt": "vid", "source_videos": [LEGACY_ASSET]}),
            ("audio", {"model": "m", "prompt": "aud", "reference_audio": LOOPBACK_ASSET}),
        ]
        for kind, payload in cases:
            created = self._create(payload, kind)
            self.assertEqual(created["status"], 400, created)
            message = str((created.get("body") or {}).get("error", {}).get("message") or "")
            self.assertIn("重新选择素材", message)
            self.assertNotIn(ASSET_ID, message)
            self.assertNotIn("download=1", message)
            self.assertNotIn("127.0.0.1", message)
        self.assertEqual(self.upstream.call_count, 0)
        with v1_gateway._TASK_LOCK:
            self.assertEqual(v1_gateway._TASKS, {})

        ok = self._create({"model": "m", "prompt": "external", "images": [EXTERNAL_IMAGE]})
        self.assertEqual(ok["status"], 200, ok)
        deadline = time.time() + 3
        while time.time() < deadline and self.upstream.call_count < 1:
            time.sleep(0.03)
        self.assertEqual(self.upstream.call_count, 1)
        self.assertEqual(self.upstream.call_args[0][3], [EXTERNAL_IMAGE])

        lookalike = self._create({"model": "m", "prompt": "lookalike", "images": [EXTERNAL_LOOKALIKE]})
        self.assertEqual(lookalike["status"], 200, lookalike)

    def test_sync_image_and_chat_reject_local_refs_without_upstream(self) -> None:
        gen = v1_gateway.images_generations(
            {"model": "m", "prompt": "sync", "images": [REL_ASSET]},
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
        )
        self.assertEqual(gen["status"], 400, gen)
        chat = v1_gateway.chat_completions(
            {
                "model": "m",
                "messages": [
                    {
                        "role": "user",
                        "content": [
                            {"type": "text", "text": "see this"},
                            {"type": "image_url", "image_url": {"url": LOOPBACK_ASSET}},
                        ],
                    }
                ],
            },
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
        )
        self.assertEqual(chat["status"], 400, chat)
        self.assertEqual(self.upstream.call_count, 0)

        speech = v1_gateway.audio_speech(
            {"model": "m", "input": "hello", "reference_audio": REL_ASSET},
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
        )
        self.assertEqual(speech["status"], 400, speech)
        self.assertEqual(self.upstream.call_count, 0)


if __name__ == "__main__":
    unittest.main()
