# -*- coding: utf-8 -*-
"""设置备份管理接口：临时端口、假密钥、鉴权与同进程内存同步。"""
from __future__ import annotations

import json
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from tests.compat import http_host as app
from core import admin_http_security
from core.settings_backup import reset_preview_tokens
from core.settings_store import SettingsStore, atomic_write_json, manager_settings_defaults


FAKE_KEY = "gm_http_backup_fake_key"
FAKE_PASSWORD = "fake-admin-password"


class SettingsBackupHttpTests(unittest.TestCase):
    def setUp(self) -> None:
        reset_preview_tokens()
        admin_http_security.session_store().clear()
        self.addCleanup(admin_http_security.session_store().clear)
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="pg_backup_http_")))
        self.settings = self.tmp / "data" / "settings.json"
        self.settings.parent.mkdir(parents=True)
        self.payload = {
            "watchdog_enabled": True,
            "notify_enabled": False,
            "log_max_mb": 20.0,
            "require_v1_auth": True,
            "v1_api_key": FAKE_KEY,
            "v1_cors_allowed_origins": [],
            "v1_public_base_url": "",
            "admin_auth": {
                "username": "local-admin",
                "password": FAKE_PASSWORD,
                "local_no_auth": False,
                "auto_login_enabled": False,
            },
        }
        atomic_write_json(str(self.settings), self.payload)
        self.store = SettingsStore(str(self.settings), manager_settings_defaults("http://127.0.0.1:9"))
        self.store.load()
        app.track_settings_writes(self.store)
        self._orig = {
            "store": app._SETTINGS_STORE,
            "path": app.SETTINGS_PATH,
            "settings": dict(app._SETTINGS),
        }
        self.addCleanup(self._restore_app)
        app._SETTINGS_STORE = self.store
        app.SETTINGS_PATH = str(self.settings)
        app._sync_settings_memory(self.store.snapshot())

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), app.ManagerRequestHandler)
        self.addCleanup(self.server.server_close)
        self.worker = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)
        self.worker.start()
        self.addCleanup(self.worker.join, 2)
        self.addCleanup(self.server.shutdown)
        self.port = self.server.server_port
        self.origin = f"http://127.0.0.1:{self.port}"

    def _restore_app(self) -> None:
        app._SETTINGS_STORE = self._orig["store"]
        app.SETTINGS_PATH = self._orig["path"]
        app._SETTINGS.clear()
        app._SETTINGS.update(self._orig["settings"])

    def _request(self, method: str, path: str, *, headers=None, body: bytes | None = None):
        conn = HTTPConnection("127.0.0.1", self.port, timeout=4)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, json.loads(raw.decode("utf-8")) if raw else {}
        finally:
            conn.close()

    def _post(self, path: str, payload: dict, *, headers=None):
        hdrs = {"Content-Type": "application/json"}
        if headers:
            hdrs.update(headers)
        return self._request("POST", path, headers=hdrs, body=json.dumps(payload).encode("utf-8"))

    def test_local_tool_can_create_preview_restore_and_undo(self):
        status, data = self._request("GET", "/api/settings/backups")
        self.assertEqual(status, 200)
        self.assertEqual(data["backups"], [])
        self.assertFalse(data["can_undo"])

        status, data = self._post("/api/settings/backups/create", {})
        self.assertEqual(status, 200)
        self.assertEqual(data, {"ok": True})

        status, listed = self._request("GET", "/api/settings/backups")
        self.assertEqual(status, 200)
        self.assertEqual(len(listed["backups"]), 1)
        backup_id = listed["backups"][0]["id"]
        self.assertNotIn(FAKE_KEY, json.dumps(listed))

        atomic_write_json(
            str(self.settings),
            {
                **self.payload,
                "watchdog_enabled": False,
                "notify_enabled": True,
                "log_max_mb": 10.0,
            },
        )
        self.store.load()
        app._sync_settings_memory(self.store.snapshot())

        status, preview = self._post("/api/settings/backups/preview", {"id": backup_id})
        self.assertEqual(status, 200)
        self.assertTrue(preview["token"])
        self.assertTrue(any(item["key"] == "watchdog_enabled" for item in preview["changes"]))

        status, restored = self._post(
            "/api/settings/backups/restore",
            {"id": backup_id, "token": preview["token"], "confirm": True},
        )
        self.assertEqual(status, 200)
        self.assertEqual(restored, {"ok": True})
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertTrue(disk["watchdog_enabled"])
        self.assertTrue(app._SETTINGS["watchdog_enabled"])
        self.assertEqual(disk["v1_api_key"], FAKE_KEY)
        self.assertEqual(app._SETTINGS["v1_api_key"], FAKE_KEY)
        self.assertEqual(disk["admin_auth"]["username"], "local-admin")
        self.assertFalse(disk["admin_auth"]["local_no_auth"])

        self.store.patch({"log_max_mb": 44.0})
        app._sync_settings_memory(self.store.snapshot())
        status, undone = self._post("/api/settings/backups/undo", {"confirm": True})
        self.assertEqual(status, 200)
        self.assertTrue(undone["ok"])
        self.assertIn("log_max_mb", undone["skipped"])
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertFalse(disk["watchdog_enabled"])
        self.assertFalse(app._SETTINGS["watchdog_enabled"])
        self.assertEqual(disk["log_max_mb"], 44.0)
        self.assertEqual(app._SETTINGS["log_max_mb"], 44.0)
        status, listed = self._request("GET", "/api/settings/backups")
        self.assertEqual(status, 200)
        self.assertFalse(listed["can_undo"])

    def test_auth_path_and_stale_preview_are_rejected(self):
        status, data = self._post(
            "/api/settings/backups/create",
            {},
            headers={"Origin": "https://evil.example"},
        )
        self.assertEqual(status, 403)
        self.assertIn("error", data)

        status, data = self._request(
            "GET",
            "/api/settings/backups",
            headers={"Origin": self.origin, "Sec-Fetch-Site": "same-origin"},
        )
        self.assertEqual(status, 401)

        status, data = self._post("/api/settings/backups/create", {"path": str(self.settings)})
        self.assertEqual(status, 400)
        self.assertIn("路径", data["error"])

        status, data = self._post("/api/settings/backups/preview", {"id": "../settings.json"})
        self.assertEqual(status, 400)

        self._post("/api/settings/backups/create", {})
        backup_id = self._request("GET", "/api/settings/backups")[1]["backups"][0]["id"]
        status, preview = self._post("/api/settings/backups/preview", {"id": backup_id})
        self.assertEqual(status, 200)
        self.store.patch({"notify_enabled": True})
        status, data = self._post(
            "/api/settings/backups/restore",
            {"id": backup_id, "token": preview["token"], "confirm": True},
        )
        self.assertEqual(status, 400)
        self.assertIn("重新预览", data["error"])
        self.assertNotIn(FAKE_KEY, json.dumps(data))

    def test_restore_tracks_exit_writes_and_syncs_after_failure(self):
        self._post("/api/settings/backups/create", {})
        backup_id = self._request("GET", "/api/settings/backups")[1]["backups"][0]["id"]
        atomic_write_json(str(self.settings), {**self.payload, "watchdog_enabled": False})
        self.store.load()
        app._sync_settings_memory(self.store.snapshot())
        preview = self._post("/api/settings/backups/preview", {"id": backup_id})[1]

        with patch.object(app._MANAGER_EXIT, "begin_write", return_value=False):
            status, data = self._post(
                "/api/settings/backups/restore",
                {"id": backup_id, "token": preview["token"], "confirm": True},
            )
        self.assertEqual(status, 400)
        self.assertIn("error", data)
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertFalse(disk["watchdog_enabled"])
        self.assertFalse(app._SETTINGS["watchdog_enabled"])

        preview = self._post("/api/settings/backups/preview", {"id": backup_id})[1]
        with patch("core.safe_backup.os.replace", side_effect=OSError("publish failed")):
            status, data = self._post(
                "/api/settings/backups/restore",
                {"id": backup_id, "token": preview["token"], "confirm": True},
            )
        self.assertEqual(status, 400)
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertEqual(app._SETTINGS["watchdog_enabled"], disk["watchdog_enabled"])
        self.assertEqual(app._SETTINGS["v1_api_key"], FAKE_KEY)

    def _restore_current_backup(self) -> str:
        self._post("/api/settings/backups/create", {})
        backup_id = self._request("GET", "/api/settings/backups")[1]["backups"][0]["id"]
        atomic_write_json(str(self.settings), {**self.payload, "watchdog_enabled": False, "log_max_mb": 10.0})
        self.store.load()
        app._sync_settings_memory(self.store.snapshot())
        preview = self._post("/api/settings/backups/preview", {"id": backup_id})[1]
        status, restored = self._post(
            "/api/settings/backups/restore",
            {"id": backup_id, "token": preview["token"], "confirm": True},
        )
        self.assertEqual(status, 200)
        self.assertEqual(restored, {"ok": True})
        return backup_id

    def test_undo_is_one_shot_and_replay_does_not_change_settings(self):
        backup_id = self._restore_current_backup()
        status, undone = self._post("/api/settings/backups/undo", {"confirm": True})
        self.assertEqual(status, 200)
        self.assertTrue(undone["ok"])
        listed = self._request("GET", "/api/settings/backups")[1]
        self.assertFalse(listed["can_undo"])

        self.store.patch({"watchdog_enabled": True, "log_max_mb": 20.0})
        app._sync_settings_memory(self.store.snapshot())
        before = self.settings.read_text(encoding="utf-8")
        status, data = self._post("/api/settings/backups/undo", {"confirm": True})
        self.assertEqual(status, 400)
        self.assertIn("error", data)
        self.assertEqual(self.settings.read_text(encoding="utf-8"), before)
        self.assertTrue(app._SETTINGS["watchdog_enabled"])

        preview = self._post("/api/settings/backups/preview", {"id": backup_id})[1]
        status, restored = self._post(
            "/api/settings/backups/restore",
            {"id": backup_id, "token": preview["token"], "confirm": True},
        )
        self.assertEqual(status, 200)
        self.assertTrue(self._request("GET", "/api/settings/backups")[1]["can_undo"])
        status, undone = self._post("/api/settings/backups/undo", {"confirm": True})
        self.assertEqual(status, 200)
        self.assertFalse(self._request("GET", "/api/settings/backups")[1]["can_undo"])

    def test_concurrent_restore_keeps_new_undo_record(self):
        self._restore_current_backup()
        entered = threading.Event()
        release = threading.Event()
        real_unlink = Path.unlink

        def _slow_unlink(path_obj, *args, **kwargs):
            if path_obj.name == "undo.json":
                entered.set()
                if not release.wait(8):
                    raise TimeoutError("undo consume wait timed out")
            return real_unlink(path_obj, *args, **kwargs)

        undo_error: list[BaseException] = []
        restore_error: list[BaseException] = []

        def _undo() -> None:
            try:
                status, data = self._post("/api/settings/backups/undo", {"confirm": True})
                if status != 200 or not data.get("ok"):
                    raise AssertionError(data)
            except BaseException as exc:  # noqa: BLE001
                undo_error.append(exc)

        def _restore() -> None:
            try:
                backup_id = self._request("GET", "/api/settings/backups")[1]["backups"][0]["id"]
                preview = self._post("/api/settings/backups/preview", {"id": backup_id})[1]
                status, data = self._post(
                    "/api/settings/backups/restore",
                    {"id": backup_id, "token": preview["token"], "confirm": True},
                )
                if status != 200:
                    raise AssertionError(data)
            except BaseException as exc:  # noqa: BLE001
                restore_error.append(exc)

        with patch.object(Path, "unlink", _slow_unlink):
            undo_thread = threading.Thread(target=_undo)
            undo_thread.start()
            self.assertTrue(entered.wait(8))
            restore_thread = threading.Thread(target=_restore)
            restore_thread.start()
            release.set()
            undo_thread.join(8)
            restore_thread.join(8)
        self.assertFalse(undo_thread.is_alive())
        self.assertFalse(restore_thread.is_alive())
        self.assertEqual(undo_error, [])
        self.assertEqual(restore_error, [])
        listed = self._request("GET", "/api/settings/backups")[1]
        self.assertTrue(listed["can_undo"])
        disk = json.loads(self.settings.read_text(encoding="utf-8"))
        self.assertTrue(disk["watchdog_enabled"])
        self.assertTrue(app._SETTINGS["watchdog_enabled"])
