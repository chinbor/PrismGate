# -*- coding: utf-8 -*-
"""异步视频普通参考图与 Flow I2V 首尾帧的受控复用。临时库 + 计数模拟上游。"""
from __future__ import annotations

import base64
import json
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from core import api_keys, asset_store, model_catalog, model_health, task_history, v1_gateway, v1_task_store
from core.task_queue import TaskQueue

PNG_BYTES = b"\x89PNG\r\n\x1a\nREUSE-FRAME"
PNG_B64 = base64.b64encode(PNG_BYTES).decode("ascii")
DATA_URL = f"data:image/png;base64,{PNG_B64}"
LAST_BYTES = b"\x89PNG\r\n\x1a\nREUSE-LAST"
LAST_B64 = base64.b64encode(LAST_BYTES).decode("ascii")
LAST_DATA_URL = f"data:image/png;base64,{LAST_B64}"
EXTERNAL_IMAGE = "https://cdn.example.com/refs/cat.png"
VIDEO_META = {
    "category": "video",
    "supports_images": True,
    "min_images": 0,
    "max_images": 2,
    "protocols": ["chat_completions"],
}
FLOW_I2V_META = {
    "id": "veo-3.1-lite-i2v-4s-landscape",
    "category": "video",
    "supports_images": True,
    "supports_first_last_frame": True,
    "min_images": 1,
    "max_images": 2,
    "protocols": ["chat_completions"],
}
VIDS_VIDEO_META = {
    "category": "video",
    "supports_images": True,
    "min_images": 0,
    "max_images": 4,
    "protocols": ["vids_media"],
}
T2V_META = {
    "category": "video",
    "supports_images": False,
    "min_images": 0,
    "max_images": 0,
    "protocols": ["chat_completions"],
}
EXTEND_META = {
    "category": "video",
    "supports_images": False,
    "min_images": 0,
    "max_images": 0,
    "requires_video_id": True,
    "protocols": ["chat_completions"],
}
UNPROVEN_META = {
    "category": "video",
    "supports_images": True,
    "min_images": 0,
    "max_images": 2,
    "protocols": ["gemini_native"],
}


class VideoFrameAssetReuseTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db_path = str(self.tmp / "v1-tasks.db")
        self.assets_dir = self.tmp / "assets"
        self.health_patch = patch.object(model_health, "PATH", str(self.tmp / "health.json"))
        self.db_patch = patch.object(v1_gateway, "_TASK_DB_PATH", self.db_path)
        self.health_patch.start()
        self.db_patch.start()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
            v1_gateway._DIRTY.clear()
        v1_gateway._QUEUE = TaskQueue(2)
        self.service_id = "flow2api"
        self.meta = dict(FLOW_I2V_META)
        self.resolve_patch = patch.object(
            v1_gateway,
            "resolve_model_candidates",
            side_effect=lambda *_a, **_k: [(self.service_id, "m", dict(self.meta))],
        )
        self.observe_patch = patch.object(v1_gateway.model_health, "observe_outcome")
        self.resolve_patch.start()
        self.observe_patch.start()
        self.upstream_images: list[list[str]] = []

        def _count(_sid, _model, _prompt, images, *_a, **_k):
            self.upstream_images.append(list(images or []))
            return {"ok": True, "videos": ["dummy"]}

        self.exec_patch = patch.object(v1_gateway, "_execute", side_effect=_count)
        self.exec_patch.start()
        v1_gateway._init_task_db()
        self.sub = api_keys.create_key(self.db_path, name="studio-a", client_id="studio")
        self.principal = api_keys.principal_for_subkey(self.sub["id"])
        self.other = api_keys.create_key(self.db_path, name="studio-b", client_id="other")
        self.other_principal = api_keys.principal_for_subkey(self.other["id"])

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

    def _drain(self) -> None:
        deadline = time.time() + 4
        while time.time() < deadline:
            with v1_gateway._TASK_LOCK:
                active = [t for t in v1_gateway._TASKS.values() if t.get("status") in ("queued", "processing")]
            if not active:
                return
            time.sleep(0.03)

    def _save_image(self, principal: str, *, kind: str = "image", data_url: str = DATA_URL) -> dict:
        return asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            data_url,
            kind=kind,
            task_id="src-task",
            service="s",
            model="m",
            owner_principal=principal,
        )

    def _ref(self, asset_id: str) -> str:
        return f"/v1/assets/{asset_id}"

    def _create(self, payload: dict, *, principal: str, key: str = "", kind: str = "video"):
        return v1_gateway.create_task(
            kind,
            payload,
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
            idempotency_key=key,
            client="studio",
            principal=principal,
        )

    def _wait_done(self, task_id: str) -> dict:
        deadline = time.time() + 4
        task = {}
        while time.time() < deadline:
            with v1_gateway._TASK_LOCK:
                task = dict(v1_gateway._TASKS.get(task_id) or {})
            if task.get("status") in ("succeeded", "failed"):
                return task
            time.sleep(0.03)
        return task

    def _asset_count(self) -> int:
        conn = sqlite3.connect(self.db_path)
        try:
            exists = conn.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='generated_assets'"
            ).fetchone()
            if not exists:
                return 0
            return int(conn.execute("SELECT COUNT(*) FROM generated_assets").fetchone()[0])
        finally:
            conn.close()

    def _assert_rejected(self, created: dict, asset_id: str = "") -> None:
        self.assertEqual(created["status"], 400, created)
        dumped = json.dumps(created, ensure_ascii=False)
        self.assertTrue(
            "重新选择素材" in dumped or "参考图" in dumped or "首尾帧" in dumped,
            dumped,
        )
        self.assertNotIn("data:image", dumped)
        if asset_id:
            self.assertNotIn(asset_id, dumped)
        self.assertEqual(self.upstream_images, [])
        with v1_gateway._TASK_LOCK:
            self.assertEqual(v1_gateway._TASKS, {})

    def test_catalog_does_not_infer_first_last_from_max_images(self) -> None:
        self.assertTrue(
            model_catalog.classify_model_meta("flow2api", "veo-3.1-lite-i2v-4s-landscape")[
                "supported_params"
            ]["supports_first_last_frame"]
        )
        for service_id, model_id in (
            ("aistudio2api", "gemini-omni-video"),
            ("gemini2api", "gemini-video"),
            ("muse2api", "muse-video"),
            ("vids2api", "vids-video"),
            ("grok2api", "Web/grok-imagine-video"),
            ("flow2api", "omni-1.2-flash"),
            ("flow2api", "veo-3.1-interpolation"),  # gitleaks:allow
        ):
            meta = model_catalog.classify_model_meta(service_id, model_id)
            self.assertGreaterEqual(int(meta.get("max_images") or 0), 2, model_id)
            self.assertFalse(meta["supported_params"]["supports_first_last_frame"], model_id)
        self.assertTrue(
            model_catalog.classify_model_meta("flow2api", "veo-3.1-interpolation-lite-landscape")[
                "supported_params"
            ]["supports_first_last_frame"]
        )

    def test_first_last_frames_expand_in_memory_only(self) -> None:
        first = self._save_image(self.principal)
        last = self._save_image(self.principal, data_url=LAST_DATA_URL)
        before = self._asset_count()
        created = self._create(
            {
                "model": "m",
                "prompt": "frames-ok",
                "first_frame": self._ref(first["id"]),
                "last_frame": self._ref(last["id"]),
            },
            principal=self.principal,
            key="frames-1",
        )
        self.assertEqual(created["status"], 200, created)
        task = self._wait_done(created["body"]["id"])
        self.assertEqual(task.get("status"), "succeeded", task)
        self.assertEqual(self.upstream_images, [[DATA_URL, LAST_DATA_URL]])
        self.assertEqual(self._asset_count(), before)

        stored = v1_task_store.get_task_by_id(self.db_path, created["body"]["id"])
        snap = stored.get("request_snapshot") or {}
        dumped_snap = json.dumps(snap, ensure_ascii=False)
        self.assertNotIn("data:image", dumped_snap)
        self.assertNotIn(PNG_B64, dumped_snap)
        self.assertNotIn(LAST_B64, dumped_snap)
        preview = task_history.build_retry_preview(stored)
        self.assertFalse(preview["can_retry"])
        public = v1_gateway.get_task(created["body"]["id"], "video")
        dumped_public = json.dumps(public, ensure_ascii=False)
        self.assertNotIn(PNG_B64, dumped_public)
        self.assertNotIn(self._ref(first["id"]), dumped_public)

    def test_images_field_reuses_canonical_refs(self) -> None:
        self.service_id = "s"
        self.meta = dict(VIDEO_META)
        saved = self._save_image(self.principal)
        created = self._create(
            {"model": "m", "prompt": "image-field", "images": [self._ref(saved["id"])]},
            principal=self.principal,
        )
        self.assertEqual(created["status"], 200, created)
        self._wait_done(created["body"]["id"])
        self.assertEqual(self.upstream_images, [[DATA_URL]])

    def test_vids_ordinary_images_reuse_allowed_but_frames_rejected(self) -> None:
        self.service_id = "vids2api"
        self.meta = dict(VIDS_VIDEO_META)
        saved = self._save_image(self.principal)
        created = self._create(
            {"model": "m", "prompt": "vids-video", "images": [self._ref(saved["id"])]},
            principal=self.principal,
        )
        self.assertEqual(created["status"], 200, created)
        self._wait_done(created["body"]["id"])
        self.assertEqual(self.upstream_images, [[DATA_URL]])
        self.upstream_images.clear()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()

        frames = self._create(
            {"model": "m", "prompt": "vids-frames", "first_frame": self._ref(saved["id"])},
            principal=self.principal,
        )
        self._assert_rejected(frames, saved["id"])

    def test_rejects_last_only_mix_conflict_unsupported_role_and_other_principal(self) -> None:
        first = self._save_image(self.principal)
        last = self._save_image(self.principal, data_url=LAST_DATA_URL)
        extra = self._save_image(self.principal)

        last_only = self._create(
            {"model": "m", "prompt": "last-only", "last_frame": self._ref(last["id"])},
            principal=self.principal,
            key="last-only-1",
        )
        self._assert_rejected(last_only, last["id"])
        reused_key = self._create(
            {"model": "m", "prompt": "after-reject", "images": [EXTERNAL_IMAGE]},
            principal=self.principal,
            key="last-only-1",
        )
        self.assertEqual(reused_key["status"], 200, reused_key)
        self._wait_done(reused_key["body"]["id"])
        self.upstream_images.clear()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()

        mixed = self._create(
            {
                "model": "m",
                "prompt": "mix",
                "images": [self._ref(extra["id"])],
                "first_frame": self._ref(first["id"]),
                "last_frame": self._ref(last["id"]),
            },
            principal=self.principal,
        )
        self._assert_rejected(mixed, first["id"])

        conflict = self._create(
            {
                "model": "m",
                "prompt": "conflict",
                "images": [self._ref(last["id"]), self._ref(first["id"])],
                "first_frame": self._ref(first["id"]),
                "last_frame": self._ref(last["id"]),
            },
            principal=self.principal,
        )
        self._assert_rejected(conflict, first["id"])

        other = self._create(
            {"model": "m", "prompt": "cross", "first_frame": self._ref(first["id"])},
            principal=self.other_principal,
        )
        self._assert_rejected(other, first["id"])

        self.service_id = "s"
        self.meta = dict(VIDEO_META)
        unsupported = self._create(
            {
                "model": "m",
                "prompt": "role",
                "first_frame": self._ref(first["id"]),
                "last_frame": self._ref(last["id"]),
            },
            principal=self.principal,
        )
        self._assert_rejected(unsupported, first["id"])

        alias = self._create(
            {"model": "auto/video-best", "prompt": "alias", "images": [self._ref(first["id"])]},
            principal=self.principal,
        )
        self._assert_rejected(alias, first["id"])

        mixed_external = self._create(
            {
                "model": "m",
                "prompt": "mixed-ext",
                "first_frame": self._ref(first["id"]),
                "last_frame": EXTERNAL_IMAGE,
            },
            principal=self.principal,
        )
        self._assert_rejected(mixed_external, first["id"])

        self.meta = dict(UNPROVEN_META)
        unproven = self._create(
            {"model": "m", "prompt": "unproven", "images": [self._ref(first["id"])]},
            principal=self.principal,
        )
        self._assert_rejected(unproven, first["id"])

        self.service_id = "colab"
        self.meta = dict(VIDEO_META)
        colab = self._create(
            {"model": "m", "prompt": "colab", "images": [self._ref(first["id"])]},
            principal=self.principal,
        )
        self._assert_rejected(colab, first["id"])
        self.service_id = "s"

        self.meta = dict(T2V_META)
        t2v = self._create(
            {"model": "m", "prompt": "t2v", "images": [self._ref(first["id"])]},
            principal=self.principal,
        )
        self.assertEqual(t2v["status"], 400, t2v)
        self.assertEqual(self.upstream_images, [])

        self.meta = dict(EXTEND_META)
        extend = self._create(
            {
                "model": "m",
                "prompt": "extend",
                "video_media_id": "media-1",
                "images": [self._ref(first["id"])],
            },
            principal=self.principal,
        )
        self.assertEqual(extend["status"], 400, extend)
        self.assertEqual(self.upstream_images, [])

    def test_idempotent_replay_after_delete_does_not_regenerate(self) -> None:
        saved = self._save_image(self.principal)
        payload = {"model": "m", "prompt": "replay-keep", "first_frame": self._ref(saved["id"])}
        first = self._create(payload, principal=self.principal, key="replay-video-1")
        self.assertEqual(first["status"], 200, first)
        self._wait_done(first["body"]["id"])
        self.assertEqual(len(self.upstream_images), 1)

        (self.assets_dir / saved["file_name"]).unlink()
        replay = self._create(payload, principal=self.principal, key="replay-video-1")
        self.assertEqual(replay["status"], 200, replay)
        self.assertTrue(replay["body"].get("replayed"))
        self.assertEqual(replay["body"]["id"], first["body"]["id"])
        self.assertEqual(len(self.upstream_images), 1)

        cross = self._create(payload, principal=self.other_principal, key="replay-video-1")
        self.assertEqual(cross["status"], 409, cross)
        self.assertNotIn(first["body"]["id"], json.dumps(cross, ensure_ascii=False))
        self.assertEqual(len(self.upstream_images), 1)

    def test_noncanonical_refs_and_other_entries_stay_blocked(self) -> None:
        saved = self._save_image(self.principal)
        loopback = f"http://127.0.0.1:18999/v1/assets/{saved['id']}"
        created = self._create(
            {"model": "m", "prompt": "blocked", "first_frame": loopback},
            principal=self.principal,
        )
        self.assertEqual(created["status"], 400, created)
        self.assertNotIn(saved["id"], json.dumps(created, ensure_ascii=False))
        self.assertEqual(self.upstream_images, [])

        image_task = self._create(
            {"model": "m", "prompt": "image-still", "images": [self._ref(saved["id"])]},
            principal=self.principal,
            kind="image",
        )
        self.assertEqual(image_task["status"], 400, image_task)

        audio = self._create(
            {"model": "m", "prompt": "audio", "images": [self._ref(saved["id"])]},
            principal=self.principal,
            kind="audio",
        )
        self.assertEqual(audio["status"], 400, audio)
        self.assertEqual(self.upstream_images, [])

        self.service_id = "s"
        self.meta = dict(VIDEO_META)
        external = self._create(
            {"model": "m", "prompt": "external", "images": [EXTERNAL_IMAGE]},
            principal=self.principal,
        )
        self.assertEqual(external["status"], 200, external)
        self._wait_done(external["body"]["id"])
        self.assertEqual(self.upstream_images[-1], [EXTERNAL_IMAGE])

    def test_flow_i2v_orders_cross_principal_and_original_key(self) -> None:
        first = self._save_image(self.principal)
        last = self._save_image(self.principal, data_url=LAST_DATA_URL)
        created_ab = self._create(
            {
                "model": "m",
                "prompt": "order-ab",
                "first_frame": self._ref(first["id"]),
                "last_frame": self._ref(last["id"]),
            },
            principal=self.principal,
        )
        self.assertEqual(created_ab["status"], 200, created_ab)
        self._wait_done(created_ab["body"]["id"])
        self.assertEqual(self.upstream_images[-1], [DATA_URL, LAST_DATA_URL])

        created_ba = self._create(
            {
                "model": "m",
                "prompt": "order-ba",
                "first_frame": self._ref(last["id"]),
                "last_frame": self._ref(first["id"]),
            },
            principal=self.principal,
        )
        self.assertEqual(created_ba["status"], 200, created_ba)
        self._wait_done(created_ba["body"]["id"])
        self.assertEqual(self.upstream_images[-1], [LAST_DATA_URL, DATA_URL])

        self.upstream_images.clear()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
        cross = self._create(
            {
                "model": "m",
                "prompt": "cross-flow",
                "first_frame": self._ref(first["id"]),
                "last_frame": self._ref(last["id"]),
            },
            principal=self.other_principal,
            key="cross-flow-key-1",
        )
        self._assert_rejected(cross, first["id"])
        reused = self._create(
            {"model": "m", "prompt": "after-cross", "images": [EXTERNAL_IMAGE]},
            principal=self.principal,
            key="cross-flow-key-1",
        )
        self.assertEqual(reused["status"], 200, reused)
        self._wait_done(reused["body"]["id"])
        self.assertEqual(self.upstream_images[-1], [EXTERNAL_IMAGE])

        self.service_id = "muse2api"
        self.meta = {
            "category": "video",
            "supports_images": True,
            "min_images": 0,
            "max_images": 2,
            "protocols": ["openai_videos"],
        }
        self.upstream_images.clear()
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
        muse_frames = self._create(
            {
                "model": "m",
                "prompt": "muse-frames",
                "first_frame": EXTERNAL_IMAGE,
                "last_frame": "https://cdn.example.com/refs/dog.png",
            },
            principal=self.principal,
            key="muse-frames-1",
        )
        self.assertEqual(muse_frames["status"], 400, muse_frames)
        self.assertEqual(self.upstream_images, [])
        muse_images = self._create(
            {"model": "m", "prompt": "muse-images", "images": [EXTERNAL_IMAGE]},
            principal=self.principal,
            key="muse-frames-1",
        )
        self.assertEqual(muse_images["status"], 200, muse_images)
        self._wait_done(muse_images["body"]["id"])
        self.assertEqual(self.upstream_images[-1], [EXTERNAL_IMAGE])


if __name__ == "__main__":
    unittest.main()
