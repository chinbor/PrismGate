# -*- coding: utf-8 -*-
"""设置原子存储与服务生命周期接入集成测试。

全部使用临时目录、模拟进程和假密钥，不触碰真实配置、账号或网关进程。
"""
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
from core import grok_channels
from core.service_lifecycle import ServiceLifecycle, managed_ids_from_catalog
from core.settings_store import USER_STOPPED_KEY, SettingsStore, manager_settings_defaults


FAKE_KEY = "gm_integration_fake_key"
FAKE_PASSWORD = "fake-admin-pass"


class FakeProcs:
    def __init__(self) -> None:
        self.rows: dict[str, dict] = {}

    def inspect(self, sid: str, runtime: dict) -> bool:
        if not runtime.get("running"):
            return True
        row = self.rows.get(sid) or runtime
        return bool(row.get("managed", True))


class SettingsLifecycleIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory(prefix="pg_life_")))
        self.path = self.tmp / "settings.json"
        self.defaults = manager_settings_defaults("http://127.0.0.1:9")
        self.store = SettingsStore(str(self.path), self.defaults)
        self.procs = FakeProcs()
        self._orig = {
            "store": app._SETTINGS_STORE,
            "life": app._LIFECYCLE,
            "settings": dict(app._SETTINGS),
            "stopped": set(app._USER_STOPPED),
            "path": app.SETTINGS_PATH,
        }
        self.addCleanup(self._restore_app)
        self._bind_store({
            "watchdog_enabled": True,
            "require_v1_auth": True,
            "v1_api_key": FAKE_KEY,
            "admin_auth": {"username": "admin", "password": FAKE_PASSWORD},
            "grok_channels": ["web"],
            USER_STOPPED_KEY: [],
        })
        self.popen = self.enterContext(patch.object(app.subprocess, "Popen"))
        self.enterContext(patch.object(app.subprocess, "run"))
        self.enterContext(patch.object(app, "_is_port_open", return_value=False))
        self.enterContext(patch.object(app, "_refresh_runtime_once"))
        self.enterContext(patch.object(app.os.path, "exists", return_value=True))

    def _restore_app(self) -> None:
        app._SETTINGS_STORE = self._orig["store"]
        app._LIFECYCLE = self._orig["life"]
        app.SETTINGS_PATH = self._orig["path"]
        app._SETTINGS.clear()
        app._SETTINGS.update(self._orig["settings"])
        app._USER_STOPPED.clear()
        app._USER_STOPPED.update(self._orig["stopped"])

    def _bind_store(self, payload: dict) -> None:
        self.path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        self.store = SettingsStore(str(self.path), self.defaults)
        loaded = self.store.load()
        app._SETTINGS_STORE = self.store
        app.SETTINGS_PATH = str(self.path)
        app._sync_settings_memory(loaded)
        app._LIFECYCLE = ServiceLifecycle(
            self.store,
            managed_ids_from_catalog(app.SERVICES),
            process_inspector=self.procs.inspect,
        )
        app._LIFECYCLE.load_intent()
        app._sync_user_stopped_memory()

    def test_corrupt_settings_are_not_rewritten_and_auth_fails_closed(self) -> None:
        broken = "{not-json"
        self.path.write_text(broken, encoding="utf-8")
        self.store = SettingsStore(str(self.path), self.defaults)
        app._SETTINGS_STORE = self.store
        app._load_settings()
        self.assertTrue(app._settings_corrupt())
        self.assertEqual(app._ensure_v1_api_key(), "")
        self.assertTrue(app._v1_auth_required())
        self.assertFalse(app._save_settings())
        self.assertEqual(self.path.read_text(encoding="utf-8"), broken)

        server = ThreadingHTTPServer(("127.0.0.1", 0), app.ManagerRequestHandler)
        self.addCleanup(server.server_close)
        worker = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        worker.start()
        self.addCleanup(worker.join, 2)
        self.addCleanup(server.shutdown)
        conn = HTTPConnection("127.0.0.1", server.server_port, timeout=4)
        try:
            conn.request("GET", "/v1/models")
            resp = conn.getresponse()
            body = resp.read()
            self.assertEqual(resp.status, 401)
            self.assertNotIn(FAKE_KEY.encode("utf-8"), body)
        finally:
            conn.close()

        conn = HTTPConnection("127.0.0.1", server.server_port, timeout=4)
        try:
            conn.request(
                "POST",
                "/api/settings",
                body=b'{"watchdog_enabled": false}',
                headers={"Content-Type": "application/json"},
            )
            resp = conn.getresponse()
            resp.read()
            self.assertEqual(resp.status, 409)
        finally:
            conn.close()
        self.assertEqual(self.path.read_text(encoding="utf-8"), broken)

    def test_partial_settings_and_admin_auth_preserve_secrets(self) -> None:
        self.assertTrue(app._patch_settings({"notify_enabled": False, "v1_api_key": ""}))
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertFalse(disk["notify_enabled"])
        self.assertEqual(disk["v1_api_key"], FAKE_KEY)
        self.assertEqual(disk["admin_auth"]["password"], FAKE_PASSWORD)
        self.assertEqual(disk["grok_channels"], ["web"])

        server = ThreadingHTTPServer(("127.0.0.1", 0), app.ManagerRequestHandler)
        self.addCleanup(server.server_close)
        worker = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        worker.start()
        self.addCleanup(worker.join, 2)
        self.addCleanup(server.shutdown)
        port = server.server_port
        conn = HTTPConnection("127.0.0.1", port, timeout=4)
        try:
            conn.request(
                "POST",
                "/api/settings",
                body=b'{"watchdog_enabled": false}',
                headers={"Content-Type": "application/json"},
            )
            resp = conn.getresponse()
            data = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(resp.status, 200)
            self.assertTrue(data["ok"])
        finally:
            conn.close()
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertFalse(disk["watchdog_enabled"])
        self.assertEqual(disk["v1_api_key"], FAKE_KEY)

        with patch.object(app.admin_auth, "apply_admin_auth_settings", return_value=(True, "ok", {})):
            conn = HTTPConnection("127.0.0.1", port, timeout=4)
            try:
                conn.request("GET", "/app.js")
                asset = conn.getresponse()
                asset.read()
                cookie = (asset.getheader("Set-Cookie") or "").split(";", 1)[0]
            finally:
                conn.close()
            conn = HTTPConnection("127.0.0.1", port, timeout=4)
            try:
                conn.request(
                    "POST",
                    "/api/admin-auth",
                    body=b'{"username":"admin"}',
                    headers={
                        "Content-Type": "application/json",
                        "Host": f"127.0.0.1:{port}",
                        "Origin": f"http://127.0.0.1:{port}",
                        "Sec-Fetch-Site": "same-origin",
                        "Cookie": cookie,
                    },
                )
                resp = conn.getresponse()
                resp.read()
                self.assertEqual(resp.status, 200)
            finally:
                conn.close()
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(disk["admin_auth"]["password"], FAKE_PASSWORD)
        self.assertEqual(disk["v1_api_key"], FAKE_KEY)

    def test_manual_stop_persists_and_watchdog_skips_stopped_or_foreign(self) -> None:
        ok, _ = app.control_service("flow2api", "stop")
        self.assertTrue(ok)
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertIn("flow2api", disk[USER_STOPPED_KEY])
        self.assertTrue(app._lifecycle().is_user_stopped("flow2api"))

        app._RUNTIME_CACHE["flow2api"] = {"running": False, "pid": None, "managed": True}
        skipped = app.control_service("flow2api", "start", by_watchdog=True)
        self.assertFalse(skipped[0])
        self.popen.assert_not_called()

        app._RUNTIME_CACHE["vids2api"] = {"running": True, "pid": 9, "managed": False}
        self.procs.rows["vids2api"] = {"running": True, "managed": False}
        foreign = app.control_service("vids2api", "start", automatic=True)
        self.assertFalse(foreign[0])

        app.control_service("flow2api", "start")
        self.assertFalse(app._lifecycle().is_user_stopped("flow2api"))
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertNotIn("flow2api", disk.get(USER_STOPPED_KEY) or [])

    def test_status_hot_path_reads_memory_intent_only(self) -> None:
        app.control_service("muse2api", "stop")
        with patch("core.settings_store.open", side_effect=AssertionError("status touched settings")), \
             patch.object(app._SETTINGS_STORE, "load", side_effect=AssertionError("status reloaded settings")):
            status = app.get_fast_status()
        row = next(item for item in status["services"] if item["id"] == "muse2api")
        self.assertTrue(row["user_stopped"])

    def test_heal_emails_prefer_explicit_field_and_never_expand_empty(self) -> None:
        self.assertEqual(
            app._account_heal_email_list({"heal_emails": ["a@example.test"], "bad_emails": ["b@example.test"]}),
            ["a@example.test"],
        )
        self.assertEqual(app._account_heal_email_list({"heal_emails": [], "bad_emails": ["b@example.test"]}), [])
        self.assertEqual(app._account_heal_email_list({"bad_emails": ["b@example.test"]}), ["b@example.test"])
        self.assertEqual(app._account_heal_email_list({"state": "warn"}), [])

    def test_grok_save_channels_uses_atomic_store_and_keeps_other_keys(self) -> None:
        with patch.object(grok_channels, "_settings_path", return_value=str(self.path)):
            saved = grok_channels.save_channels(["build"])
        self.assertEqual(saved, ("web", "build"))
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(disk["grok_channels"], ["web", "build"])
        self.assertEqual(disk["v1_api_key"], FAKE_KEY)
        self.assertTrue(disk["watchdog_enabled"])

        self.path.write_text("{broken", encoding="utf-8")
        with patch.object(grok_channels, "_settings_path", return_value=str(self.path)):
            with self.assertRaises(Exception):
                grok_channels.save_channels(["web"])
        self.assertEqual(self.path.read_text(encoding="utf-8"), "{broken")

    def test_hide_exit_and_stop_all_keep_autostart_independent(self) -> None:
        hide = app._lifecycle().plan_shutdown("hide_window")
        self.assertTrue(hide.hide_window)
        self.assertFalse(hide.stop_services)
        exit_plan = app._lifecycle().plan_shutdown("exit")
        self.assertTrue(exit_plan.exit_manager)
        self.assertFalse(exit_plan.stop_services)
        app._stop_all_managed_services()
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(set(disk[USER_STOPPED_KEY]), {svc["id"] for svc in app.SERVICES})
        flags = app._lifecycle().autostart_independent(True, "flow2api")
        self.assertTrue(flags["autostart_enabled"])
        self.assertTrue(flags["user_stopped"])
        self.assertNotIn("autostart", disk)
