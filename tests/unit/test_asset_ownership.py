# -*- coding: utf-8 -*-
"""资产归属元数据迁移、新输出绑定与只读复用资格。只用临时合成数据。"""
from __future__ import annotations

import base64
import json
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from core import api_keys, asset_store, model_health, v1_gateway
from core.task_queue import TaskQueue

PNG_B64 = base64.b64encode(b"\x89PNG\r\n\x1a\nOWNERSHIP").decode("ascii")
DATA_URL = f"data:image/png;base64,{PNG_B64}"


class AssetOwnershipTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db_path = self.tmp / "v1-tasks.db"
        self.assets_dir = self.tmp / "assets"

    def _save(self, principal: str = "") -> dict:
        return asset_store.save_data_url_asset(
            self.assets_dir,
            self.db_path,
            DATA_URL,
            kind="image",
            task_id="task-owner",
            service="s",
            model="m",
            owner_principal=principal,
        )

    def test_migration_keeps_legacy_rows_unbound_and_readable(self) -> None:
        conn = sqlite3.connect(str(self.db_path))
        try:
            conn.execute(
                """
                CREATE TABLE generated_assets (
                    id TEXT PRIMARY KEY,
                    task_id TEXT DEFAULT '',
                    kind TEXT NOT NULL,
                    service TEXT DEFAULT '',
                    model TEXT DEFAULT '',
                    mime_type TEXT NOT NULL,
                    file_name TEXT NOT NULL,
                    file_size INTEGER NOT NULL,
                    sha256_prefix TEXT NOT NULL,
                    created_at REAL NOT NULL
                )
                """
            )
            self.assets_dir.mkdir(parents=True, exist_ok=True)
            legacy_id = "b" * 32
            file_name = f"{legacy_id}.png"
            (self.assets_dir / file_name).write_bytes(b"legacy-bytes")
            conn.execute(
                """
                INSERT INTO generated_assets
                (id, task_id, kind, service, model, mime_type, file_name, file_size, sha256_prefix, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (legacy_id, "old-task", "image", "s", "m", "image/png", file_name, 12, "abcd", time.time()),
            )
            conn.commit()
        finally:
            conn.close()

        items = asset_store.list_assets(self.db_path)
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["id"], legacy_id)
        self.assertEqual(str(items[0].get("owner_principal") or ""), "")
        self.assertIsNone(items[0].get("expires_at"))
        resolved = asset_store.resolve_asset_path(self.assets_dir, self.db_path, legacy_id)
        self.assertIsNotNone(resolved)
        check = asset_store.check_reuse_eligibility(
            self.assets_dir, self.db_path, legacy_id, api_keys.principal_for_master()
        )
        self.assertFalse(check["eligible"])
        self.assertEqual(check["reason"], "unbound")

    def test_new_output_binds_verified_principal_not_client_id(self) -> None:
        sub = api_keys.create_key(str(self.db_path), name="studio-a", client_id="studio")
        principal = api_keys.principal_for_subkey(sub["id"])
        self.assertTrue(principal.startswith("key:"))
        self.assertNotEqual(principal, sub["client_id"])
        self.assertNotIn(sub["api_key"], principal)

        saved = self._save(principal)
        self.assertEqual(saved["owner_principal"], principal)
        self.assertIsNone(saved["expires_at"])
        dumped = str(saved)
        self.assertNotIn(sub["api_key"], dumped)
        self.assertNotIn("key_hash", dumped)

        ok = asset_store.check_reuse_eligibility(self.assets_dir, self.db_path, saved["id"], principal)
        self.assertTrue(ok["eligible"])
        other = api_keys.principal_for_subkey("c" * 16)
        mismatch = asset_store.check_reuse_eligibility(self.assets_dir, self.db_path, saved["id"], other)
        self.assertFalse(mismatch["eligible"])
        self.assertEqual(mismatch["reason"], "principal_mismatch")
        by_client = asset_store.check_reuse_eligibility(
            self.assets_dir, self.db_path, saved["id"], sub["client_id"]
        )
        self.assertFalse(by_client["eligible"])
        self.assertEqual(by_client["reason"], "missing_principal")

        unbound = self._save("studio")
        self.assertEqual(unbound["owner_principal"], "")
        inferred = asset_store.check_reuse_eligibility(
            self.assets_dir, self.db_path, unbound["id"], principal
        )
        self.assertFalse(inferred["eligible"])
        self.assertEqual(inferred["reason"], "unbound")

    def test_missing_file_and_explicit_expiry_are_not_reusable(self) -> None:
        principal = api_keys.principal_for_master()
        saved = self._save(principal)
        path = self.assets_dir / saved["file_name"]
        path.unlink()
        missing = asset_store.check_reuse_eligibility(
            self.assets_dir, self.db_path, saved["id"], principal
        )
        self.assertFalse(missing["eligible"])
        self.assertEqual(missing["reason"], "missing_file")
        self.assertIsNone(asset_store.resolve_asset_path(self.assets_dir, self.db_path, saved["id"]))

        saved2 = self._save(principal)
        conn = sqlite3.connect(str(self.db_path))
        try:
            conn.execute(
                "UPDATE generated_assets SET expires_at=? WHERE id=?",
                (time.time() - 10, saved2["id"]),
            )
            conn.commit()
        finally:
            conn.close()
        expired = asset_store.check_reuse_eligibility(
            self.assets_dir, self.db_path, saved2["id"], principal
        )
        self.assertFalse(expired["eligible"])
        self.assertEqual(expired["reason"], "expired")
        self.assertIsNotNone(asset_store.resolve_asset_path(self.assets_dir, self.db_path, saved2["id"]))

    def test_task_offload_binds_principal_passed_from_creation(self) -> None:
        health = patch.object(model_health, "PATH", str(self.tmp / "health.json"))
        db = patch.object(v1_gateway, "_TASK_DB_PATH", str(self.db_path))
        health.start()
        db.start()
        self.addCleanup(health.stop)
        self.addCleanup(db.stop)
        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        raw = b"B" * 200_000
        data_url = "data:image/png;base64," + base64.b64encode(raw).decode("ascii")
        principal = api_keys.principal_for_subkey("d" * 16)
        with patch.object(v1_gateway, "resolve_model_candidates", return_value=[("s", "m", {})]), patch.object(
            v1_gateway, "_execute", return_value={"ok": True, "images": [data_url]}
        ), patch.object(v1_gateway.model_health, "observe_outcome"), patch.object(
            v1_gateway, "_QUEUE", TaskQueue(1)
        ):
            created = v1_gateway.create_task(
                "image",
                {"model": "m", "prompt": "bind-owner"},
                [{"id": "s", "name": "s", "port": 9}],
                lambda _sid: "k",
                client="studio",
                principal=principal,
            )
            self.assertEqual(created["status"], 200, created)
            deadline = time.time() + 4
            task = None
            while time.time() < deadline:
                with v1_gateway._TASK_LOCK:
                    task = dict(v1_gateway._TASKS.get(created["body"]["id"]) or {})
                if task.get("status") in ("succeeded", "failed"):
                    break
                time.sleep(0.03)
            self.assertEqual(task.get("status"), "succeeded", task)
            self.assertEqual(task.get("owner_principal"), principal)
            url = (task.get("media") or {}).get("images", [""])[0]
            self.assertTrue(str(url).startswith("/v1/assets/"))
            asset_id = str(url).rsplit("/", 1)[-1]
            check = asset_store.check_reuse_eligibility(
                self.assets_dir, self.db_path, asset_id, principal
            )
            self.assertTrue(check["eligible"], check)
            other = asset_store.check_reuse_eligibility(
                self.assets_dir, self.db_path, asset_id, api_keys.principal_for_master()
            )
            self.assertFalse(other["eligible"])
            self.assertEqual(other["reason"], "principal_mismatch")

            created_unbound = v1_gateway.create_task(
                "image",
                {"model": "m", "prompt": "no-principal"},
                [{"id": "s", "name": "s", "port": 9}],
                lambda _sid: "k",
                client="studio",
            )
            self.assertEqual(created_unbound["status"], 200, created_unbound)
            deadline = time.time() + 4
            task2 = None
            while time.time() < deadline:
                with v1_gateway._TASK_LOCK:
                    task2 = dict(v1_gateway._TASKS.get(created_unbound["body"]["id"]) or {})
                if task2.get("status") in ("succeeded", "failed"):
                    break
                time.sleep(0.03)
            url2 = (task2.get("media") or {}).get("images", [""])[0]
            asset_id2 = str(url2).rsplit("/", 1)[-1]
            unbound = asset_store.check_reuse_eligibility(
                self.assets_dir, self.db_path, asset_id2, principal
            )
            self.assertFalse(unbound["eligible"])
            self.assertEqual(unbound["reason"], "unbound")

    def test_anonymous_direct_save_and_existing_rows_are_unbound(self) -> None:
        saved = self._save("anonymous")
        self.assertEqual(saved["owner_principal"], "")
        conn = sqlite3.connect(str(self.db_path))
        try:
            stored = conn.execute(
                "SELECT owner_principal FROM generated_assets WHERE id=?",
                (saved["id"],),
            ).fetchone()
        finally:
            conn.close()
        self.assertEqual(str(stored[0] or ""), "")
        anon_check = asset_store.check_reuse_eligibility(
            self.assets_dir, self.db_path, saved["id"], "anonymous"
        )
        self.assertFalse(anon_check["eligible"])
        self.assertEqual(anon_check["reason"], "missing_principal")
        master_check = asset_store.check_reuse_eligibility(
            self.assets_dir, self.db_path, saved["id"], api_keys.principal_for_master()
        )
        self.assertFalse(master_check["eligible"])
        self.assertEqual(master_check["reason"], "unbound")

        legacy = self._save(api_keys.principal_for_master())
        conn = sqlite3.connect(str(self.db_path))
        try:
            conn.execute(
                "UPDATE generated_assets SET owner_principal=? WHERE id=?",
                ("anonymous", legacy["id"]),
            )
            conn.commit()
        finally:
            conn.close()
        stale_anon = asset_store.check_reuse_eligibility(
            self.assets_dir, self.db_path, legacy["id"], "anonymous"
        )
        self.assertFalse(stale_anon["eligible"])
        self.assertEqual(stale_anon["reason"], "missing_principal")
        stale_master = asset_store.check_reuse_eligibility(
            self.assets_dir, self.db_path, legacy["id"], api_keys.principal_for_master()
        )
        self.assertFalse(stale_master["eligible"])
        self.assertEqual(stale_master["reason"], "unbound")
        self.assertIsNotNone(asset_store.resolve_asset_path(self.assets_dir, self.db_path, legacy["id"]))

    def test_unauthenticated_http_output_stays_unbound_and_readable(self) -> None:
        import sys
        from http.server import ThreadingHTTPServer
        import threading
        import urllib.request

        root = Path(__file__).resolve().parents[2]
        if str(root) not in sys.path:
            sys.path.insert(0, str(root))
        from core import settings_store as settings_mod

        real_paths = {
            str((root / "settings.json").resolve()),
            str((root / "data" / "settings.json").resolve()),
        }
        orig_read = settings_mod.read_settings_file

        def _guarded(path: str):
            if str(Path(path).resolve()) in real_paths:
                return None
            return orig_read(path)

        settings_mod.read_settings_file = _guarded
        import app as gm_app

        health = patch.object(model_health, "PATH", str(self.tmp / "health.json"))
        db = patch.object(v1_gateway, "_TASK_DB_PATH", str(self.db_path))
        health.start()
        db.start()
        self.addCleanup(health.stop)
        self.addCleanup(db.stop)
        settings_patch = patch.dict(
            gm_app._SETTINGS,
            {"require_v1_auth": False, "v1_api_key": "unused-fake-key", "proxy_url": ""},
        )
        settings_patch.start()
        self.addCleanup(settings_patch.stop)

        with v1_gateway._TASK_LOCK:
            v1_gateway._TASKS.clear()
            v1_gateway._TASK_DB_READY = False
        v1_gateway._init_task_db()

        raw = b"C" * 200_000
        data_url = "data:image/png;base64," + base64.b64encode(raw).decode("ascii")
        server = ThreadingHTTPServer(("127.0.0.1", 0), gm_app.ManagerRequestHandler)
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        base = f"http://127.0.0.1:{server.server_port}"

        with patch.object(v1_gateway, "resolve_model_candidates", return_value=[("s", "m", {})]), patch.object(
            v1_gateway, "_execute", return_value={"ok": True, "images": [data_url]}
        ), patch.object(v1_gateway.model_health, "observe_outcome"):
            req = urllib.request.Request(
                base + "/v1/images/tasks",
                data=json.dumps({"model": "m", "prompt": "anon-http"}).encode("utf-8"),
                headers={"Content-Type": "application/json", "X-Client-Id": "studio"},
                method="POST",
            )
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(req, timeout=8) as res:
                created = json.loads(res.read().decode("utf-8"))
            deadline = time.time() + 4
            task = None
            while time.time() < deadline:
                with v1_gateway._TASK_LOCK:
                    task = dict(v1_gateway._TASKS.get(created["id"]) or {})
                if task.get("status") in ("succeeded", "failed"):
                    break
                time.sleep(0.03)
            self.assertEqual(task.get("status"), "succeeded", task)
            self.assertEqual(task.get("owner_principal"), "anonymous")
            url = (task.get("media") or {}).get("images", [""])[0]
            asset_id = str(url).rsplit("/", 1)[-1]
            anon = asset_store.check_reuse_eligibility(
                self.assets_dir, self.db_path, asset_id, "anonymous"
            )
            self.assertFalse(anon["eligible"])
            self.assertEqual(anon["reason"], "missing_principal")
            check = asset_store.check_reuse_eligibility(
                self.assets_dir, self.db_path, asset_id, api_keys.principal_for_master()
            )
            self.assertFalse(check["eligible"])
            self.assertEqual(check["reason"], "unbound")
            conn = sqlite3.connect(str(self.db_path))
            try:
                stored = conn.execute(
                    "SELECT owner_principal FROM generated_assets WHERE id=?",
                    (asset_id,),
                ).fetchone()
            finally:
                conn.close()
            self.assertEqual(str(stored[0] or ""), "")
            with opener.open(base + f"/v1/assets/{asset_id}", timeout=8) as res:
                self.assertEqual(res.status, 200)
                self.assertGreater(len(res.read()), 0)


if __name__ == "__main__":
    unittest.main()
