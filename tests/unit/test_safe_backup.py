# -*- coding: utf-8 -*-
"""非敏感设置安全备份：合成临时数据上的往返、安全边界与失败保护。"""
from __future__ import annotations

import json
import os
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from core.safe_backup import (
    BACKUP_VERSION,
    SafeBackupError,
    create_safe_backup,
    extract_safe_settings,
    inspect_task_db,
    preview_restore,
    restore_safe_settings,
    rollback_safe_settings,
)
from core.settings_store import SettingsStore, SettingsWriteError, atomic_write_json, manager_settings_defaults
from core.v1_task_store import init_task_db, persist_task


FAKE_KEY = "gm_test_receiver_key_not_real"
FAKE_PASSWORD = "fake-admin-password"
FAKE_PROXY = "http://user:proxy-pass@127.0.0.1:9"
RECEIVER_KEY = "gm_receiver_fake_key_must_stay"
RECEIVER_PASSWORD = "receiver-pass-must-stay"
THREAD_TIMEOUT = 8.0


class SafeBackupTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="prism-safe-backup-")))
        self.settings = self.tmp / "data" / "settings.json"
        self.backup = self.tmp / "backup"
        self.undo = self.tmp / "undo"
        self.task_db = self.tmp / "data" / "databases" / "v1-tasks.db"
        self.settings.parent.mkdir(parents=True)
        self.task_db.parent.mkdir(parents=True)
        self.source = {
            "watchdog_enabled": True,
            "notify_enabled": False,
            "log_max_mb": 20.0,
            "low_credit_warn": 200,
            "cookie_expire_warn_days": 7,
            "colab_idle_stop_minutes": 30,
            "require_v1_auth": False,
            "v1_api_key": FAKE_KEY,
            "v1_cors_allowed_origins": ["https://evil.example"],
            "v1_public_base_url": "https://attacker.example/gate",
            "proxy_url": FAKE_PROXY,
            "v1_max_concurrent": 4,
            "v1_disabled_models": ["veo-3.1-fast"],
            "grok_channels": ["web"],
            "admin_auth": {
                "username": "backup-admin",
                "password": FAKE_PASSWORD,
                "local_no_auth": True,
                "auto_login_enabled": True,
            },
        }
        self._write_settings(self.source)
        self.store = SettingsStore(str(self.settings), manager_settings_defaults("http://127.0.0.1:9"))
        self.store.load()
        init_task_db(str(self.task_db), {})
        persist_task(
            str(self.task_db),
            {
                "id": "task-safe-1",
                "kind": "image",
                "status": "succeeded",
                "model": "demo-image",
                "service": "flow2api",
                "prompt": "secret prompt body",
                "created_at": 1.0,
                "updated_at": 2.0,
                "media": {"url": "https://example.invalid/raw.png"},
                "request_snapshot": {"prompt": "secret prompt body"},
            },
        )

    def _write_settings(self, payload: dict) -> None:
        atomic_write_json(str(self.settings), payload)

    def _reload_store(self) -> None:
        self.store = SettingsStore(str(self.settings), manager_settings_defaults("http://127.0.0.1:9"))
        self.store.load()

    def _restore(self) -> dict:
        return restore_safe_settings(str(self.backup), self.store, undo_dir=str(self.undo))

    def test_extract_safe_settings_drops_secrets_auth_and_invalid_values(self):
        safe = extract_safe_settings(self.source)
        self.assertNotIn("v1_api_key", safe)
        self.assertNotIn("proxy_url", safe)
        self.assertNotIn("require_v1_auth", safe)
        self.assertNotIn("v1_cors_allowed_origins", safe)
        self.assertNotIn("v1_public_base_url", safe)
        self.assertNotIn("admin_auth", safe)
        self.assertFalse(safe["notify_enabled"])
        nested = extract_safe_settings(
            {
                "grok_channels": [{"token": "tampered-nested-secret"}],
                "v1_disabled_models": [{"api_key": "nested-model-secret"}],
                "watchdog_enabled": "false",
                "notify_enabled": True,
            }
        )
        self.assertEqual(nested, {"notify_enabled": True})

    def test_task_db_is_not_marked_safe(self):
        report = inspect_task_db(str(self.task_db))
        self.assertFalse(report["full_db_safe"])
        self.assertFalse(report["index_restorable"])
        self.assertIn("prompt", report["sensitive_columns"])
        self.assertIn("request_json", report["sensitive_columns"])
        self.assertIn("media_json", report["sensitive_columns"])

    def test_roundtrip_restores_safe_fields_and_keeps_security_boundary(self):
        manifest = create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        self.assertEqual(manifest["version"], BACKUP_VERSION)
        self.assertFalse(manifest["includes_secrets"])
        payload = json.loads((self.backup / "settings.safe.json").read_text(encoding="utf-8"))
        dumped = json.dumps(payload, ensure_ascii=False)
        self.assertNotIn(FAKE_KEY, dumped)
        self.assertNotIn(FAKE_PASSWORD, dumped)
        self.assertNotIn("proxy-pass", dumped)
        self.assertNotIn("require_v1_auth", payload)
        self.assertNotIn("admin_auth", payload)
        index = json.loads((self.backup / "task-index.safe.json").read_text(encoding="utf-8"))
        self.assertFalse(index["restorable"])
        self.assertEqual(index["items"][0]["id"], "task-safe-1")
        self.assertNotIn("prompt", index["items"][0])
        self.assertNotIn("secret prompt body", json.dumps(index, ensure_ascii=False))

        self._write_settings(
            {
                "watchdog_enabled": False,
                "notify_enabled": True,
                "require_v1_auth": True,
                "v1_api_key": RECEIVER_KEY,
                "v1_cors_allowed_origins": [],
                "v1_public_base_url": "",
                "proxy_url": "http://127.0.0.1:8",
                "custom_flag": "keep-me",
                "admin_auth": {
                    "username": "local-admin",
                    "password": RECEIVER_PASSWORD,
                    "local_no_auth": False,
                    "auto_login_enabled": False,
                },
            }
        )
        self._reload_store()
        preview = preview_restore(str(self.backup), self.store)
        self.assertTrue(preview["changes"])
        self.assertIn("admin_auth", preview["preserved_keys"])
        self.assertFalse(preview["task_index_restorable"])

        result = self._restore()
        restored = json.loads(self.settings.read_text(encoding="utf-8"))
        undo = json.loads((self.undo / "undo.json").read_text(encoding="utf-8"))
        undo_dump = json.dumps(undo, ensure_ascii=False)
        self.assertTrue(result["ok"])
        self.assertTrue(result["snapshot_matches_disk"])
        self.assertFalse((self.backup / "previous-settings.json").exists())
        self.assertFalse((self.backup / "undo.json").exists())
        self.assertEqual(restored["watchdog_enabled"], True)
        self.assertEqual(restored["notify_enabled"], False)
        self.assertEqual(restored["require_v1_auth"], True)
        self.assertEqual(restored["v1_cors_allowed_origins"], [])
        self.assertEqual(restored["v1_public_base_url"], "")
        self.assertEqual(restored["admin_auth"]["username"], "local-admin")
        self.assertFalse(restored["admin_auth"]["local_no_auth"])
        self.assertFalse(restored["admin_auth"]["auto_login_enabled"])
        self.assertEqual(restored["v1_api_key"], RECEIVER_KEY)
        self.assertEqual(restored["admin_auth"]["password"], RECEIVER_PASSWORD)
        self.assertEqual(restored["proxy_url"], "http://127.0.0.1:8")
        self.assertEqual(restored["custom_flag"], "keep-me")
        self.assertEqual(self.store.snapshot()["watchdog_enabled"], True)
        self.assertNotIn(RECEIVER_KEY, undo_dump)
        self.assertNotIn(RECEIVER_PASSWORD, undo_dump)
        self.assertNotIn("proxy_url", undo_dump)
        self.assertNotIn("admin_auth", undo_dump)
        self.assertFalse(undo["fields"]["watchdog_enabled"]["value"])

    def test_rollback_restores_previous_and_missing_keys_without_overwriting_later_changes(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        self._write_settings(
            {
                "watchdog_enabled": False,
                "notify_enabled": True,
                "v1_api_key": RECEIVER_KEY,
                "admin_auth": {"username": "local-admin", "password": RECEIVER_PASSWORD},
            }
        )
        self._reload_store()
        self._restore()
        self.store.patch({"notify_enabled": True})
        result = rollback_safe_settings(str(self.undo), self.store)
        rolled = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertIn("watchdog_enabled", result["restored"])
        self.assertIn("notify_enabled", result["skipped"])
        self.assertEqual(rolled["watchdog_enabled"], False)
        self.assertEqual(rolled["notify_enabled"], True)
        self.assertNotIn("low_credit_warn", rolled)
        self.assertEqual(rolled["v1_api_key"], RECEIVER_KEY)
        self.assertEqual(rolled["admin_auth"]["password"], RECEIVER_PASSWORD)
        self.assertFalse((self.undo / "undo.json").exists())
        before_replay = self.settings.read_text(encoding="utf-8")
        with self.assertRaises(SafeBackupError):
            rollback_safe_settings(str(self.undo), self.store)
        self.assertEqual(self.settings.read_text(encoding="utf-8"), before_replay)

    def test_rejects_corrupt_incompatible_tampered_and_nested_payloads(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        manifest_path = self.backup / "manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["version"] = BACKUP_VERSION + 1
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaises(SafeBackupError):
            preview_restore(str(self.backup), self.store)

        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        (self.backup / "settings.safe.json").write_text("{", encoding="utf-8")
        with self.assertRaises(SafeBackupError):
            self._restore()

        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        payload = json.loads((self.backup / "settings.safe.json").read_text(encoding="utf-8"))
        payload["watchdog_enabled"] = False
        (self.backup / "settings.safe.json").write_text(json.dumps(payload), encoding="utf-8")
        with self.assertRaises(SafeBackupError):
            preview_restore(str(self.backup), self.store)

        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        payload = json.loads((self.backup / "settings.safe.json").read_text(encoding="utf-8"))
        payload["grok_channels"] = [{"token": "tampered-nested-secret"}]
        payload["admin_auth"] = {"username": {"password": "nested"}, "local_no_auth": True}
        raw = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        (self.backup / "settings.safe.json").write_text(raw, encoding="utf-8")
        manifest = json.loads((self.backup / "manifest.json").read_text(encoding="utf-8"))
        for item in manifest["files"]:
            if item["name"] == "settings.safe.json":
                item["sha256"] = __import__("hashlib").sha256(raw.encode("utf-8")).hexdigest()
        (self.backup / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaises(SafeBackupError):
            self._restore()
        current = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertNotIn("tampered-nested-secret", json.dumps(current))
        self.assertEqual(current["admin_auth"]["username"], "backup-admin")

    def test_rejects_path_escape_links_and_parent_links(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        manifest = json.loads((self.backup / "manifest.json").read_text(encoding="utf-8"))
        manifest["files"][0]["name"] = "../settings.json"
        (self.backup / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaises(SafeBackupError):
            preview_restore(str(self.backup), self.store)

        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        target = self.backup / "settings.safe.json"
        link = self.backup / "settings.link.json"
        try:
            os.symlink(target, link)
        except OSError:
            self.skipTest("当前环境不能创建符号链接")
        manifest = json.loads((self.backup / "manifest.json").read_text(encoding="utf-8"))
        manifest["files"][0]["name"] = "settings.link.json"
        (self.backup / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaises(SafeBackupError):
            preview_restore(str(self.backup), self.store)

        real_parent = self.tmp / "real-parent"
        real_parent.mkdir()
        linked_parent = self.tmp / "linked-parent"
        os.symlink(real_parent, linked_parent, target_is_directory=True)
        linked_settings = linked_parent / "settings.json"
        atomic_write_json(str(real_parent / "settings.json"), self.source)
        with self.assertRaises(SafeBackupError):
            create_safe_backup(str(linked_settings), str(self.tmp / "backup-parent-link"))

        settings_link = self.tmp / "settings-link.json"
        os.symlink(self.settings, settings_link)
        with self.assertRaises(SafeBackupError):
            create_safe_backup(str(settings_link), str(self.tmp / "backup-settings-link"))

        db_link = self.tmp / "tasks-link.db"
        os.symlink(self.task_db, db_link)
        with self.assertRaises(SafeBackupError):
            inspect_task_db(str(db_link))

    def test_restore_rejects_missing_or_corrupt_target_and_does_not_create_settings(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        missing = self.tmp / "missing" / "settings.json"
        missing_store = SettingsStore(str(missing), manager_settings_defaults())
        with self.assertRaises(SafeBackupError):
            restore_safe_settings(str(self.backup), missing_store, undo_dir=str(self.tmp / "undo-missing"))
        self.assertFalse(missing.exists())

        self.settings.write_text("{", encoding="utf-8")
        self.store._corrupt = True
        with self.assertRaises(SafeBackupError):
            self._restore()
        self.assertEqual(self.settings.read_text(encoding="utf-8"), "{")

    def test_restore_write_failure_keeps_target_and_clears_undo(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        self._write_settings(
            {
                "watchdog_enabled": False,
                "v1_api_key": RECEIVER_KEY,
                "admin_auth": {"username": "local-admin", "password": RECEIVER_PASSWORD},
            }
        )
        self._reload_store()
        before = self.settings.read_text(encoding="utf-8")
        with patch.object(self.store, "transact_existing", side_effect=SettingsWriteError("disk full")):
            with self.assertRaises(SafeBackupError) as ctx:
                self._restore()
        self.assertNotIn(RECEIVER_KEY, str(ctx.exception))
        self.assertEqual(self.settings.read_text(encoding="utf-8"), before)
        self.assertFalse((self.undo / "undo.json").exists())
        self.assertFalse((self.backup / "previous-settings.json").exists())

    def test_restore_does_not_write_full_task_db(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        before = self.task_db.read_bytes()
        self._restore()
        self.assertEqual(self.task_db.read_bytes(), before)
        conn = sqlite3.connect(self.task_db)
        try:
            prompt = conn.execute("SELECT prompt FROM v1_tasks WHERE id='task-safe-1'").fetchone()[0]
        finally:
            conn.close()
        self.assertEqual(prompt, "secret prompt body")

    def test_boolean_strings_are_not_exported(self):
        self._write_settings({"watchdog_enabled": "false", "notify_enabled": True, "require_v1_auth": "false"})
        create_safe_backup(str(self.settings), str(self.backup))
        payload = json.loads((self.backup / "settings.safe.json").read_text(encoding="utf-8"))
        self.assertNotIn("watchdog_enabled", payload)
        self.assertNotIn("require_v1_auth", payload)
        self.assertTrue(payload["notify_enabled"])

    def test_whole_number_floats_are_exported(self):
        self._write_settings(
            {
                "cookie_expire_warn_days": 7.0,
                "low_credit_warn": 200.0,
                "v1_max_concurrent": 4.0,
                "colab_idle_stop_minutes": 30.0,
                "log_max_mb": 20,
            }
        )
        create_safe_backup(str(self.settings), str(self.backup))
        payload = json.loads((self.backup / "settings.safe.json").read_text(encoding="utf-8"))
        self.assertEqual(payload["cookie_expire_warn_days"], 7)
        self.assertEqual(payload["low_credit_warn"], 200)
        self.assertEqual(payload["v1_max_concurrent"], 4)
        self.assertEqual(payload["colab_idle_stop_minutes"], 30)

    def test_undo_dir_cannot_alias_into_backup_package(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        aliases = [
            self.backup,
            self.backup / "nested-undo",
            Path(str(self.backup / ".." / "backup")),
        ]
        for undo_dir in aliases:
            with self.assertRaises(SafeBackupError):
                restore_safe_settings(str(self.backup), self.store, undo_dir=str(undo_dir))
            self.assertFalse((self.backup / "undo.json").exists())
            self.assertFalse((self.backup / "nested-undo" / "undo.json").exists())

    def test_second_restore_write_failure_keeps_first_undo(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        self._write_settings(
            {
                "watchdog_enabled": False,
                "log_max_mb": 10.0,
                "v1_api_key": RECEIVER_KEY,
                "admin_auth": {"username": "local-admin", "password": RECEIVER_PASSWORD},
            }
        )
        self._reload_store()
        self._restore()
        first_undo = (self.undo / "undo.json").read_text(encoding="utf-8")
        self.store.patch({"log_max_mb": 33.0})
        with patch.object(self.store, "transact_existing", side_effect=SettingsWriteError("disk full")):
            with self.assertRaises(SafeBackupError):
                self._restore()
        self.assertEqual((self.undo / "undo.json").read_text(encoding="utf-8"), first_undo)
        rolled = rollback_safe_settings(str(self.undo), self.store)
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertIn("watchdog_enabled", rolled["restored"])
        self.assertEqual(disk["watchdog_enabled"], False)
        self.assertEqual(disk["log_max_mb"], 33.0)

    def test_rollback_compares_locked_disk_and_keeps_later_log_max_mb(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        self._write_settings(
            {
                "watchdog_enabled": False,
                "log_max_mb": 10.0,
                "v1_api_key": RECEIVER_KEY,
                "admin_auth": {"username": "local-admin", "password": RECEIVER_PASSWORD},
            }
        )
        self._reload_store()
        self._restore()
        self.store.patch({"log_max_mb": 33.0})
        result = rollback_safe_settings(str(self.undo), self.store)
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertIn("log_max_mb", result["skipped"])
        self.assertEqual(disk["log_max_mb"], 33.0)
        self.assertEqual(disk["watchdog_enabled"], False)

    def test_settings_path_conflict_with_undo_json_is_rejected(self):
        conflict_dir = self.tmp / "conflict"
        conflict_dir.mkdir()
        settings = conflict_dir / "undo.json"
        atomic_write_json(
            str(settings),
            {
                "watchdog_enabled": False,
                "custom_flag": "keep-me",
                "v1_api_key": RECEIVER_KEY,
                "admin_auth": {"username": "local-admin", "password": RECEIVER_PASSWORD},
            },
        )
        store = SettingsStore(str(settings), manager_settings_defaults())
        store.load()
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        before = settings.read_text(encoding="utf-8")
        with self.assertRaises(SafeBackupError):
            restore_safe_settings(str(self.backup), store, undo_dir=str(conflict_dir))
        self.assertEqual(settings.read_text(encoding="utf-8"), before)
        self.assertIn("custom_flag", json.loads(before))

        with patch.object(store, "transact_existing", side_effect=SettingsWriteError("disk full")):
            with self.assertRaises(SafeBackupError):
                restore_safe_settings(str(self.backup), store, undo_dir=str(conflict_dir))
        self.assertTrue(settings.is_file())
        self.assertEqual(settings.read_text(encoding="utf-8"), before)

    def test_tampered_undo_package_is_rejected_entirely(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        self._write_settings(
            {
                "watchdog_enabled": False,
                "v1_api_key": RECEIVER_KEY,
                "admin_auth": {"username": "local-admin", "password": RECEIVER_PASSWORD},
            }
        )
        self._reload_store()
        self._restore()
        undo_path = self.undo / "undo.json"
        undo = json.loads(undo_path.read_text(encoding="utf-8"))
        undo["applied"]["v1_api_key"] = RECEIVER_KEY
        undo["fields"]["admin_auth"] = {"existed": True, "restorable": True, "value": {"password": RECEIVER_PASSWORD}}
        undo_path.write_text(json.dumps(undo), encoding="utf-8")
        before = self.settings.read_text(encoding="utf-8")
        with self.assertRaises(SafeBackupError):
            rollback_safe_settings(str(self.undo), self.store)
        self.assertEqual(self.settings.read_text(encoding="utf-8"), before)
        restored = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertTrue(restored["watchdog_enabled"])

    def test_undo_publish_failure_reverts_settings_and_keeps_old_undo(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        self._write_settings(
            {
                "watchdog_enabled": False,
                "notify_enabled": True,
                "v1_api_key": RECEIVER_KEY,
                "admin_auth": {"username": "local-admin", "password": RECEIVER_PASSWORD},
            }
        )
        self._reload_store()
        self._restore()
        first_undo = (self.undo / "undo.json").read_text(encoding="utf-8")
        self.store.patch({"notify_enabled": True, "watchdog_enabled": False})
        before = self.settings.read_text(encoding="utf-8")
        real_replace = os.replace

        def _fail_publish(src, dst):
            if Path(dst).name == "undo.json" and Path(src).name.startswith(".undo-"):
                raise OSError("publish failed")
            return real_replace(src, dst)

        leftover = self.undo / "undo.json.tmp"
        leftover.write_text("keep-tmp", encoding="utf-8")
        with patch("core.safe_backup.os.replace", side_effect=_fail_publish):
            with self.assertRaises(SafeBackupError):
                self._restore()
        self.assertEqual(self.settings.read_text(encoding="utf-8"), before)
        self.assertEqual((self.undo / "undo.json").read_text(encoding="utf-8"), first_undo)
        self.assertEqual(leftover.read_text(encoding="utf-8"), "keep-tmp")
        self.assertFalse(any(path.name.startswith(".undo-") for path in self.undo.iterdir()))
        self.assertTrue(self.store.snapshot()["notify_enabled"])

    def _pause_publish(self, *, fail: bool):
        entered = threading.Event()
        release = threading.Event()
        real_replace = os.replace

        def _wrapped(src, dst):
            if Path(dst).name == "undo.json" and Path(src).name.startswith(".undo-"):
                entered.set()
                if not release.wait(THREAD_TIMEOUT):
                    raise TimeoutError("publish wait timed out")
                if fail:
                    raise OSError("publish failed")
            return real_replace(src, dst)

        return entered, release, _wrapped

    def test_publish_failure_does_not_drop_concurrent_patch(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        self._write_settings(
            {
                "watchdog_enabled": False,
                "log_max_mb": 10.0,
                "custom_flag": "keep-me",
                "v1_api_key": RECEIVER_KEY,
                "admin_auth": {"username": "local-admin", "password": RECEIVER_PASSWORD},
            }
        )
        self._reload_store()
        entered, release, wrapped = self._pause_publish(fail=True)
        restore_error: list[BaseException] = []
        patch_error: list[BaseException] = []

        def _restore() -> None:
            try:
                self._restore()
            except BaseException as exc:  # noqa: BLE001
                restore_error.append(exc)

        def _patch() -> None:
            try:
                self.store.patch({"log_max_mb": 55.0, "custom_flag": "patched-during-restore"})
            except BaseException as exc:  # noqa: BLE001
                patch_error.append(exc)

        with patch("core.safe_backup.os.replace", side_effect=wrapped):
            worker = threading.Thread(target=_restore)
            worker.start()
            self.assertTrue(entered.wait(THREAD_TIMEOUT))
            patcher = threading.Thread(target=_patch)
            patcher.start()
            release.set()
            worker.join(THREAD_TIMEOUT)
            patcher.join(THREAD_TIMEOUT)
        self.assertFalse(worker.is_alive())
        self.assertFalse(patcher.is_alive())
        self.assertEqual(patch_error, [])
        self.assertTrue(restore_error)
        self.assertIsInstance(restore_error[0], SafeBackupError)
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        snap = self.store.snapshot()
        self.assertEqual(disk["log_max_mb"], 55.0)
        self.assertEqual(disk["custom_flag"], "patched-during-restore")
        self.assertEqual(snap["log_max_mb"], 55.0)
        self.assertEqual(snap["custom_flag"], "patched-during-restore")
        self.assertEqual(disk["v1_api_key"], RECEIVER_KEY)

    def test_overlapping_restore_does_not_undo_successful_restore(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        self._write_settings(
            {
                "watchdog_enabled": False,
                "v1_api_key": RECEIVER_KEY,
                "admin_auth": {"username": "local-admin", "password": RECEIVER_PASSWORD},
            }
        )
        self._reload_store()
        entered, release, _unused = self._pause_publish(fail=True)
        publish_fails = {"left": 1}
        real_replace = os.replace

        def wrapped(src, dst):
            if Path(dst).name == "undo.json" and Path(src).name.startswith(".undo-"):
                entered.set()
                if not release.wait(THREAD_TIMEOUT):
                    raise TimeoutError("publish wait timed out")
                if publish_fails["left"] > 0:
                    publish_fails["left"] -= 1
                    raise OSError("publish failed")
            return real_replace(src, dst)

        first_error: list[BaseException] = []
        second_error: list[BaseException] = []
        second_result: list[dict] = []

        def _first() -> None:
            try:
                self._restore()
            except BaseException as exc:  # noqa: BLE001
                first_error.append(exc)

        def _second() -> None:
            try:
                second_result.append(self._restore())
            except BaseException as exc:  # noqa: BLE001
                second_error.append(exc)

        with patch("core.safe_backup.os.replace", side_effect=wrapped):
            first = threading.Thread(target=_first)
            first.start()
            self.assertTrue(entered.wait(THREAD_TIMEOUT))
            second = threading.Thread(target=_second)
            second.start()
            release.set()
            first.join(THREAD_TIMEOUT)
            second.join(THREAD_TIMEOUT)
        self.assertFalse(first.is_alive())
        self.assertFalse(second.is_alive())
        self.assertTrue(first_error)
        self.assertEqual(second_error, [])
        self.assertTrue(second_result and second_result[0]["ok"])
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertTrue(disk["watchdog_enabled"])
        self.assertTrue(self.store.snapshot()["watchdog_enabled"])

    def test_partial_settings_publish_failure_keeps_merged_snapshot(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        self._write_settings(
            {
                "watchdog_enabled": False,
                "log_max_mb": 10.0,
                "v1_api_key": RECEIVER_KEY,
                "admin_auth": {"username": "local-admin", "password": RECEIVER_PASSWORD},
            }
        )
        self._reload_store()
        self.assertTrue(self.store.snapshot()["notify_enabled"])
        real_replace = os.replace

        def _fail_publish(src, dst):
            if Path(dst).name == "undo.json" and Path(src).name.startswith(".undo-"):
                raise OSError("publish failed")
            return real_replace(src, dst)

        with patch("core.safe_backup.os.replace", side_effect=_fail_publish):
            with self.assertRaises(SafeBackupError):
                self._restore()
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        snap = self.store.snapshot()
        self.assertNotIn("notify_enabled", disk)
        self.assertTrue(snap["notify_enabled"])
        self.assertEqual(disk["watchdog_enabled"], False)
        self.assertEqual(snap["watchdog_enabled"], False)
        self.assertEqual(snap["v1_api_key"], RECEIVER_KEY)

    def test_dual_fault_publish_and_compensate_is_identifiable(self):
        create_safe_backup(str(self.settings), str(self.backup), task_db_path=str(self.task_db))
        self._write_settings(
            {
                "watchdog_enabled": False,
                "notify_enabled": True,
                "v1_api_key": RECEIVER_KEY,
                "admin_auth": {"username": "local-admin", "password": RECEIVER_PASSWORD},
            }
        )
        self._reload_store()
        self._restore()
        first_undo = (self.undo / "undo.json").read_text(encoding="utf-8")
        self.store.patch({"watchdog_enabled": False})
        real_replace = os.replace
        writes = {"count": 0}
        real_write = __import__("core.settings_store", fromlist=["atomic_write_json"]).atomic_write_json

        def _fail_publish(src, dst):
            if Path(dst).name == "undo.json" and Path(src).name.startswith(".undo-"):
                raise OSError("publish failed")
            return real_replace(src, dst)

        def _fail_compensate(path, data):
            if Path(path).resolve() == self.settings.resolve():
                writes["count"] += 1
                if writes["count"] >= 2:
                    raise OSError("compensate failed")
            return real_write(path, data)

        with patch("core.safe_backup.os.replace", side_effect=_fail_publish):
            with patch("core.settings_store.atomic_write_json", side_effect=_fail_compensate):
                with self.assertRaises(SafeBackupError) as ctx:
                    self._restore()
        self.assertIn("未能撤回", str(ctx.exception))
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        snap = self.store.snapshot()
        self.assertTrue(disk["watchdog_enabled"])
        self.assertEqual(snap["watchdog_enabled"], disk["watchdog_enabled"])
        self.assertEqual((self.undo / "undo.json").read_text(encoding="utf-8"), first_undo)
        self.assertEqual(disk["v1_api_key"], RECEIVER_KEY)


if __name__ == "__main__":
    unittest.main()
