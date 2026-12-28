# -*- coding: utf-8 -*-
"""异步生图对本机图片短引用的受控复用。临时库 + 计数模拟上游。"""
from __future__ import annotations

import base64
import json
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from core import api_keys, asset_store, model_health, task_history, v1_gateway, v1_task_store
from core.task_queue import TaskQueue

PNG_BYTES = b"\x89PNG\r\n\x1a\nREUSE-IMAGE"
PNG_B64 = base64.b64encode(PNG_BYTES).decode("ascii")
DATA_URL = f"data:image/png;base64,{PNG_B64}"
EXTERNAL_IMAGE = "https://cdn.example.com/refs/cat.png"
SUPPORTED_META = {
    "category": "image",
    "supports_images": True,
    "min_images": 0,
    "max_images": 4,
    "protocols": ["chat_completions"],
}
VIDS_META = {
    "category": "image",
    "supports_images": True,
    "min_images": 0,
    "max_images": 1,
    "protocols": ["vids_media"],
}


class ImageAssetReuseTests(unittest.TestCase):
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
        self.meta = dict(SUPPORTED_META)
        self.resolve_patch = patch.object(
            v1_gateway,
            "resolve_model_candidates",
            side_effect=lambda *_a, **_k: [("s", "m", dict(self.meta))],
        )
        self.observe_patch = patch.object(v1_gateway.model_health, "observe_outcome")
        self.resolve_patch.start()
        self.observe_patch.start()
        self.upstream_images: list[list[str]] = []

        def _count(_sid, _model, _prompt, images, *_a, **_k):
            self.upstream_images.append(list(images or []))
            return {"ok": True, "images": ["dummy"]}

        self.exec_patch = patch.object(v1_gateway, "_execute", side_effect=_count)
        self.exec_patch.start()
        v1_gateway._init_task_db()
        self.sub = api_keys.create_key(self.db_path, name="studio-a", client_id="studio")
        self.principal = api_keys.principal_for_subkey(self.sub["id"])
        self.other = api_keys.create_key(self.db_path, name="studio-b", client_id="other")
        self.other_principal = api_keys.principal_for_subkey(self.other["id"])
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

    def _create(self, payload: dict, *, principal: str, key: str = "", kind: str = "image"):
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
        self.assertIn("重新选择素材", dumped)
        self.assertNotIn("data:image", dumped)
        if asset_id:
            self.assertNotIn(asset_id, dumped)
        self.assertEqual(self.upstream_images, [])
        with v1_gateway._TASK_LOCK:
            self.assertEqual(v1_gateway._TASKS, {})

    def test_same_principal_reuses_canonical_ref_in_memory_only(self) -> None:
        saved = self._save_image(self.principal)
        before = self._asset_count()
        created = self._create(
            {"model": "m", "prompt": "reuse-ok", "images": [self._ref(saved["id"])]},
            principal=self.principal,
            key="reuse-1",
        )
        self.assertEqual(created["status"], 200, created)
        task = self._wait_done(created["body"]["id"])
        self.assertEqual(task.get("status"), "succeeded", task)
        self.assertEqual(len(self.upstream_images), 1)
        self.assertEqual(self.upstream_images[0], [DATA_URL])
        self.assertEqual(self._asset_count(), before)

        stored = v1_task_store.get_task_by_id(self.db_path, created["body"]["id"])
        snap = stored.get("request_snapshot") or {}
        dumped_snap = json.dumps(snap, ensure_ascii=False)
        self.assertNotIn("data:image", dumped_snap)
        self.assertNotIn(PNG_B64, dumped_snap)
        preview = task_history.build_retry_preview(stored)
        self.assertFalse(preview["can_retry"])
        public = v1_gateway.get_task(created["body"]["id"], "image")
        dumped_public = json.dumps(public, ensure_ascii=False)
        self.assertNotIn(PNG_B64, dumped_public)
        self.assertNotIn(self._ref(saved["id"]), dumped_public)

    def test_rejects_other_principal_anonymous_unbound_expired_missing_and_non_image(self) -> None:
        owned = self._save_image(self.principal)
        other = self._create(
            {"model": "m", "prompt": "cross", "images": [self._ref(owned["id"])]},
            principal=self.other_principal,
        )
        self._assert_rejected(other, owned["id"])

        anon = self._create(
            {"model": "m", "prompt": "anon", "images": [self._ref(owned["id"])]},
            principal=api_keys.principal_for_anonymous(),
        )
        self._assert_rejected(anon, owned["id"])

        unbound = self._save_image("")
        unbound_res = self._create(
            {"model": "m", "prompt": "unbound", "images": [self._ref(unbound["id"])]},
            principal=self.principal,
        )
        self._assert_rejected(unbound_res, unbound["id"])

        expired = self._save_image(self.principal)
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(
                "UPDATE generated_assets SET expires_at=? WHERE id=?",
                (time.time() - 5, expired["id"]),
            )
            conn.commit()
        finally:
            conn.close()
        expired_res = self._create(
            {"model": "m", "prompt": "expired", "images": [self._ref(expired["id"])]},
            principal=self.principal,
        )
        self._assert_rejected(expired_res, expired["id"])

        missing = self._save_image(self.principal)
        (self.assets_dir / missing["file_name"]).unlink()
        missing_res = self._create(
            {"model": "m", "prompt": "missing", "images": [self._ref(missing["id"])]},
            principal=self.principal,
        )
        self._assert_rejected(missing_res, missing["id"])

        video = self._save_image(self.principal, kind="video")
        video_res = self._create(
            {"model": "m", "prompt": "video-kind", "images": [self._ref(video["id"])]},
            principal=self.principal,
        )
        self._assert_rejected(video_res, video["id"])

    def test_shared_read_still_works_for_other_principal(self) -> None:
        saved = self._save_image(self.principal)
        resolved = asset_store.resolve_asset_path(self.assets_dir, self.db_path, saved["id"])
        self.assertIsNotNone(resolved)
        path, mime = resolved
        self.assertEqual(mime, "image/png")
        self.assertEqual(path.read_bytes(), PNG_BYTES)
        other_check = asset_store.check_reuse_eligibility(
            self.assets_dir, self.db_path, saved["id"], self.other_principal
        )
        self.assertFalse(other_check["eligible"])

    def test_idempotent_replay_after_delete_or_owner_change_does_not_regenerate(self) -> None:
        saved = self._save_image(self.principal)
        payload = {"model": "m", "prompt": "replay-keep", "images": [self._ref(saved["id"])]}
        first = self._create(payload, principal=self.principal, key="replay-1")
        self.assertEqual(first["status"], 200, first)
        task = self._wait_done(first["body"]["id"])
        self.assertEqual(task.get("status"), "succeeded", task)
        self.assertEqual(len(self.upstream_images), 1)

        (self.assets_dir / saved["file_name"]).unlink()
        replay_missing = self._create(payload, principal=self.principal, key="replay-1")
        self.assertEqual(replay_missing["status"], 200, replay_missing)
        self.assertTrue(replay_missing["body"].get("replayed"))
        self.assertEqual(replay_missing["body"]["id"], first["body"]["id"])
        self.assertEqual(len(self.upstream_images), 1)

        saved2 = self._save_image(self.principal)
        payload2 = {"model": "m", "prompt": "replay-owner", "images": [self._ref(saved2["id"])]}
        first2 = self._create(payload2, principal=self.principal, key="replay-2")
        self.assertEqual(first2["status"], 200, first2)
        self._wait_done(first2["body"]["id"])
        self.assertEqual(len(self.upstream_images), 2)
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(
                "UPDATE generated_assets SET owner_principal=? WHERE id=?",
                (self.other_principal, saved2["id"]),
            )
            conn.commit()
        finally:
            conn.close()
        replay_owner = self._create(payload2, principal=self.principal, key="replay-2")
        self.assertEqual(replay_owner["status"], 200, replay_owner)
        self.assertTrue(replay_owner["body"].get("replayed"))
        self.assertEqual(len(self.upstream_images), 2)

        cross = self._create(payload2, principal=self.other_principal, key="replay-2")
        self.assertEqual(cross["status"], 409, cross)
        dumped = json.dumps(cross, ensure_ascii=False)
        self.assertNotIn(first2["body"]["id"], dumped)
        self.assertEqual(len(self.upstream_images), 2)

    def test_unsupported_adapter_alias_mixed_and_limits_are_rejected(self) -> None:
        saved = self._save_image(self.principal)
        self.meta = dict(VIDS_META)
        vids = self._create(
            {"model": "m", "prompt": "vids", "images": [self._ref(saved["id"])]},
            principal=self.principal,
        )
        self._assert_rejected(vids, saved["id"])

        self.meta = dict(SUPPORTED_META)
        alias = self._create(
            {"model": "auto/image-best", "prompt": "alias", "images": [self._ref(saved["id"])]},
            principal=self.principal,
        )
        self._assert_rejected(alias, saved["id"])

        mixed = self._create(
            {"model": "m", "prompt": "mixed", "images": [self._ref(saved["id"]), EXTERNAL_IMAGE]},
            principal=self.principal,
        )
        self._assert_rejected(mixed, saved["id"])

        self.meta = dict(SUPPORTED_META)
        self.meta["max_images"] = 1
        second = self._save_image(self.principal)
        too_many = self._create(
            {
                "model": "m",
                "prompt": "count",
                "images": [self._ref(saved["id"]), self._ref(second["id"])],
            },
            principal=self.principal,
        )
        self.assertEqual(too_many["status"], 400, too_many)
        dumped_many = json.dumps(too_many, ensure_ascii=False)
        self.assertNotIn(saved["id"], dumped_many)
        self.assertNotIn("data:image", dumped_many)
        self.assertEqual(self.upstream_images, [])
        with v1_gateway._TASK_LOCK:
            self.assertEqual(v1_gateway._TASKS, {})

        self.meta = dict(SUPPORTED_META)
        with patch.object(v1_gateway, "_REUSE_IMAGE_MAX_BYTES", 8):
            too_big = self._create(
                {"model": "m", "prompt": "size", "images": [self._ref(saved["id"])]},
                principal=self.principal,
            )
        self._assert_rejected(too_big, saved["id"])

        revoked = api_keys.create_key(self.db_path, name="revoked", client_id="studio")
        revoked_principal = api_keys.principal_for_subkey(revoked["id"])
        owned = self._save_image(revoked_principal)
        self.assertTrue(api_keys.revoke_key(self.db_path, revoked["id"]))
        revoked_res = self._create(
            {"model": "m", "prompt": "revoked", "images": [self._ref(owned["id"])]},
            principal=revoked_principal,
        )
        self._assert_rejected(revoked_res, owned["id"])

    def test_noncanonical_local_refs_and_other_entries_stay_blocked(self) -> None:
        saved = self._save_image(self.principal)
        loopback = f"http://127.0.0.1:18999/v1/assets/{saved['id']}"
        legacy = f"/api/v1-gateway/assets/{saved['id']}"
        queried = f"/v1/assets/{saved['id']}?download=1"
        traversal = f"/v1/assets/../assets/{saved['id']}"
        for ref in (loopback, legacy, queried, traversal):
            created = self._create(
                {"model": "m", "prompt": "blocked", "images": [ref]},
                principal=self.principal,
            )
            self.assertEqual(created["status"], 400, created)
            dumped = json.dumps(created, ensure_ascii=False)
            self.assertIn("重新选择素材", dumped)
            self.assertNotIn(saved["id"], dumped)
        self.assertEqual(self.upstream_images, [])

        sync = v1_gateway.images_generations(
            {"model": "m", "prompt": "sync", "images": [self._ref(saved["id"])]},
            [{"id": "s", "name": "s", "port": 9}],
            lambda _sid: "k",
        )
        self.assertEqual(sync["status"], 400, sync)
        video = self._create(
            {"model": "m", "prompt": "vid", "images": [self._ref(saved["id"])]},
            principal=self.principal,
            kind="video",
        )
        self.assertEqual(video["status"], 400, video)
        self.assertEqual(self.upstream_images, [])

        external = self._create(
            {"model": "m", "prompt": "external", "images": [EXTERNAL_IMAGE]},
            principal=self.principal,
        )
        self.assertEqual(external["status"], 200, external)
        self._wait_done(external["body"]["id"])
        self.assertEqual(self.upstream_images[-1], [EXTERNAL_IMAGE])

        stored = {
            "id": "old-local",
            "kind": "image",
            "status": "failed",
            "model": "m",
            "request_snapshot": {
                "version": 1,
                "endpoint": "/v1/images/tasks",
                "kind": "image",
                "requested_model": "m",
                "params": {"model": "m", "prompt": "old", "images": [self._ref(saved["id"])]},
                "omitted_fields": [],
                "replayable": True,
                "unrecoverable_reasons": [],
            },
        }
        preview = task_history.build_retry_preview(stored)
        self.assertFalse(preview["can_retry"])
        self.assertIsNone(preview["payload"])


if __name__ == "__main__":
    unittest.main()
