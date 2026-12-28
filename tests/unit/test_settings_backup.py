# -*- coding: utf-8 -*-
"""管家设置备份编排：临时目录、假密钥、预览令牌与路径拒绝。"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from core.settings_backup import (
    SettingsBackupApiError,
    backup_root_for,
    create_backup,
    list_backups,
    preview_backup,
    reset_preview_tokens,
    restore_backup,
    undo_backup,
)
from core.settings_store import SettingsStore, atomic_write_json, manager_settings_defaults


FAKE_KEY = "gm_unit_backup_fake_key"
FAKE_PASSWORD = "fake-admin-password"


class SettingsBackupUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        reset_preview_tokens()
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="pg_settings_backup_")))
        self.settings = self.tmp / "data" / "settings.json"
        self.settings.parent.mkdir(parents=True)
        atomic_write_json(
            str(self.settings),
            {
                "watchdog_enabled": True,
                "notify_enabled": False,
                "log_max_mb": 20.0,
                "require_v1_auth": True,
                "v1_api_key": FAKE_KEY,
                "admin_auth": {"username": "admin", "password": FAKE_PASSWORD, "local_no_auth": False},
            },
        )
        self.store = SettingsStore(str(self.settings), manager_settings_defaults())
        self.store.load()

    def test_create_list_preview_restore_undo_roundtrip(self):
        created = create_backup(str(self.settings), self.store, {})
        self.assertEqual(created, {"ok": True})
        listed = list_backups(str(self.settings))
        self.assertEqual(len(listed["backups"]), 1)
        self.assertFalse(listed["can_undo"])
        backup_id = listed["backups"][0]["id"]
        self.assertRegex(backup_id, r"^[a-f0-9]{32}$")
        folder = backup_root_for(str(self.settings)) / backup_id
        self.assertFalse((folder / "task-index.safe.json").exists())
        payload = json.loads((folder / "settings.safe.json").read_text(encoding="utf-8"))
        self.assertNotIn("v1_api_key", payload)
        self.assertNotIn(FAKE_KEY, json.dumps(payload))

        atomic_write_json(
            str(self.settings),
            {
                "watchdog_enabled": False,
                "notify_enabled": True,
                "log_max_mb": 10.0,
                "require_v1_auth": True,
                "v1_api_key": FAKE_KEY,
                "custom_flag": "keep-me",
                "admin_auth": {"username": "admin", "password": FAKE_PASSWORD, "local_no_auth": False},
            },
        )
        self.store.load()
        preview = preview_backup(str(self.settings), self.store, {"id": backup_id})
        self.assertTrue(preview["token"])
        keys = {item["key"] for item in preview["changes"]}
        self.assertIn("watchdog_enabled", keys)
        self.assertNotIn("require_v1_auth", keys)

        restored = restore_backup(
            str(self.settings),
            self.store,
            {"id": backup_id, "token": preview["token"], "confirm": True},
        )
        self.assertEqual(restored, {"ok": True})
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertTrue(disk["watchdog_enabled"])
        self.assertEqual(disk["v1_api_key"], FAKE_KEY)
        self.assertEqual(disk["custom_flag"], "keep-me")
        self.assertTrue(list_backups(str(self.settings))["can_undo"])

        self.store.patch({"log_max_mb": 33.0})
        undone = undo_backup(str(self.settings), self.store, {"confirm": True})
        self.assertTrue(undone["ok"])
        self.assertIn("log_max_mb", undone["skipped"])
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertFalse(disk["watchdog_enabled"])
        self.assertEqual(disk["log_max_mb"], 33.0)
        self.assertFalse(list_backups(str(self.settings))["can_undo"])
        self.store.patch({"watchdog_enabled": True, "log_max_mb": 20.0})
        before_replay = self.settings.read_text(encoding="utf-8")
        with self.assertRaises(SettingsBackupApiError):
            undo_backup(str(self.settings), self.store, {"confirm": True})
        self.assertEqual(self.settings.read_text(encoding="utf-8"), before_replay)

        preview = preview_backup(str(self.settings), self.store, {"id": backup_id})
        restore_backup(
            str(self.settings),
            self.store,
            {"id": backup_id, "token": preview["token"], "confirm": True},
        )
        self.assertTrue(list_backups(str(self.settings))["can_undo"])
        undo_backup(str(self.settings), self.store, {"confirm": True})
        self.assertFalse(list_backups(str(self.settings))["can_undo"])

    def test_all_skipped_undo_still_consumes_record(self):
        create_backup(str(self.settings), self.store, {})
        backup_id = list_backups(str(self.settings))["backups"][0]["id"]
        atomic_write_json(
            str(self.settings),
            {
                "watchdog_enabled": False,
                "notify_enabled": True,
                "log_max_mb": 10.0,
                "v1_api_key": FAKE_KEY,
                "admin_auth": {"username": "admin", "password": FAKE_PASSWORD},
            },
        )
        self.store.load()
        preview = preview_backup(str(self.settings), self.store, {"id": backup_id})
        restore_backup(
            str(self.settings),
            self.store,
            {"id": backup_id, "token": preview["token"], "confirm": True},
        )
        self.store.patch({"watchdog_enabled": False, "notify_enabled": True, "log_max_mb": 11.0})
        undone = undo_backup(str(self.settings), self.store, {"confirm": True})
        self.assertTrue(undone["ok"])
        self.assertTrue(undone["skipped"])
        self.assertFalse(list_backups(str(self.settings))["can_undo"])
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertFalse(disk["watchdog_enabled"])
        self.assertEqual(disk["log_max_mb"], 11.0)

    def test_rejects_client_paths_and_stale_preview(self):
        create_backup(str(self.settings), self.store, {})
        backup_id = list_backups(str(self.settings))["backups"][0]["id"]
        with self.assertRaises(SettingsBackupApiError):
            preview_backup(str(self.settings), self.store, {"id": backup_id, "path": str(self.settings)})
        with self.assertRaises(SettingsBackupApiError):
            preview_backup(str(self.settings), self.store, {"id": "../" + backup_id})

        preview = preview_backup(str(self.settings), self.store, {"id": backup_id})
        self.store.patch({"notify_enabled": True})
        with self.assertRaises(SettingsBackupApiError) as ctx:
            restore_backup(
                str(self.settings),
                self.store,
                {"id": backup_id, "token": preview["token"], "confirm": True},
            )
        self.assertIn("重新预览", str(ctx.exception))
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertTrue(disk["notify_enabled"])
