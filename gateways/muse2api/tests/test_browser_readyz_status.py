"""Offline regression: /readyz and admin status must see reused browsers.

Run from the muse2api tree:
  python tests/test_browser_readyz_status.py
"""
from __future__ import annotations

import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
HOME = tempfile.mkdtemp(prefix="muse-readyz-home-")
PROFILE = tempfile.mkdtemp(prefix="muse-readyz-profile-")
os.environ["MUSE2API_HOME"] = HOME
os.environ["MUSE2API_PROFILE_ROOT"] = PROFILE
os.environ["MUSE2API_KEY"] = "test-only-readyz"
os.environ["MUSE2API_HOST"] = "127.0.0.1"
os.environ["MUSE2API_PORT"] = "0"
os.environ["MUSE2API_CDP_PORT"] = "0"
sys.path.insert(0, str(ROOT))

from config import Config  # noqa: E402
from engine import MuseEngine  # noqa: E402
import app  # noqa: E402


class FakeProc:
    def __init__(self, alive=True):
        self.alive = alive

    def poll(self):
        return None if self.alive else 1


class FakeSock:
    def __init__(self, fd=7):
        self._fd = fd

    def fileno(self):
        return self._fd


class FakeWS:
    def __init__(self, connected=True, fd=7):
        self.connected = connected
        self.sock = FakeSock(fd) if connected else None


class FakeBrowser:
    def __init__(self, connected=True, fd=7):
        self.ws = FakeWS(connected=connected, fd=fd)


class BareBrowser:
    """Looks like a CDP handle but has no live websocket."""


def _engine():
    cfg = Config(base_dir=HOME, profile_root=PROFILE, home_dir=HOME, chromium="chromium")
    return MuseEngine(cfg)


class BrowserStatusEngineTests(unittest.TestCase):
    def test_idle_when_never_started(self):
        eng = _engine()
        snap = eng.browser_status()
        self.assertEqual(snap["state"], "idle")
        self.assertFalse(snap["running"])

    def test_reused_live_link_is_running_without_owned_proc(self):
        eng = _engine()
        eng.browser = FakeBrowser(connected=True)
        eng._mark_browser_session("reused")
        snap = eng.browser_status()
        self.assertEqual(snap["state"], "reused")
        self.assertTrue(snap["running"])
        self.assertFalse(snap["owned_proc_alive"])
        self.assertTrue(snap["link_alive"])

    def test_owned_live_proc_is_running(self):
        eng = _engine()
        eng.proc = FakeProc(alive=True)
        eng.browser = FakeBrowser(connected=True)
        eng._mark_browser_session("owned")
        snap = eng.browser_status()
        self.assertEqual(snap["state"], "owned")
        self.assertTrue(snap["running"])

    def test_owned_proc_during_cdp_handshake_counts_as_started(self):
        eng = _engine()
        eng.proc = FakeProc(alive=True)
        snap = eng.browser_status()
        self.assertEqual(snap["state"], "owned")
        self.assertTrue(snap["running"])

    def test_dead_owned_proc_is_disconnected_even_if_object_remains(self):
        eng = _engine()
        eng.proc = FakeProc(alive=False)
        eng.browser = FakeBrowser(connected=True)
        eng._mark_browser_session("owned")
        snap = eng.browser_status()
        self.assertEqual(snap["state"], "disconnected")
        self.assertFalse(snap["running"])

    def test_nonempty_browser_object_is_not_alive(self):
        eng = _engine()
        eng.browser = BareBrowser()
        eng._mark_browser_session("reused")
        snap = eng.browser_status()
        self.assertEqual(snap["state"], "disconnected")
        self.assertFalse(snap["running"])
        self.assertFalse(snap["link_alive"])

    def test_closed_websocket_is_disconnected(self):
        eng = _engine()
        eng.browser = FakeBrowser(connected=False)
        eng._mark_browser_session("reused")
        snap = eng.browser_status()
        self.assertEqual(snap["state"], "disconnected")
        self.assertFalse(snap["running"])

    def test_closed_socket_fd_is_not_alive(self):
        eng = _engine()
        browser = FakeBrowser(connected=True, fd=-1)
        eng.browser = browser
        eng._mark_browser_session("reused")
        snap = eng.browser_status()
        self.assertEqual(snap["state"], "disconnected")
        self.assertFalse(snap["running"])

    def test_stop_reports_disconnected_not_idle(self):
        eng = _engine()
        eng.browser = FakeBrowser(connected=True)
        eng._mark_browser_session("reused")
        eng.browser = None
        snap = eng.browser_status()
        self.assertEqual(snap["state"], "disconnected")
        self.assertFalse(snap["running"])

    def test_status_does_not_start_or_probe_debug_port(self):
        eng = _engine()
        eng.browser = FakeBrowser(connected=True)
        with patch.object(eng, "start", side_effect=AssertionError("start")), \
             patch("engine.http_json", side_effect=AssertionError("http_json")), \
             patch("engine.CDP", side_effect=AssertionError("CDP")):
            snap = eng.browser_status()
        self.assertEqual(snap["state"], "reused")


class FakeStore:
    def __init__(self, accounts):
        self._accounts = accounts

    def list_accounts(self):
        return list(self._accounts)

    def stats(self):
        return {"total": len(self._accounts)}

    def list_tasks(self, _limit):
        return []


class ReadyzAndAdminStatusTests(unittest.TestCase):
    def setUp(self):
        self.original_engine = app.engine
        self.original_store = app.store
        self.engine = _engine()
        app.engine = self.engine
        app.store = FakeStore([])

    def tearDown(self):
        app.engine = self.original_engine
        app.store = self.original_store

    def _assert_no_side_effects(self, fn):
        with patch.object(self.engine, "start", side_effect=AssertionError("start")), \
             patch.object(app, "_warmup_browser_sync", side_effect=AssertionError("warmup")), \
             patch.object(app, "_renew_and_persist", side_effect=AssertionError("renew")), \
             patch.object(app, "run_keepalive_all", side_effect=AssertionError("keepalive")):
            started = time.monotonic()
            result = fn()
            elapsed = time.monotonic() - started
        self.assertLess(elapsed, 0.5, "health check blocked")
        return result

    def test_readyz_keeps_original_fields_and_reports_reused_browser(self):
        self.engine.browser = FakeBrowser(connected=True)
        self.engine._mark_browser_session("reused")
        app.store = FakeStore([{"id": "a1", "enabled": True}])
        payload = self._assert_no_side_effects(app.readyz)
        self.assertEqual(payload["status"], "ready")
        self.assertEqual(payload["accounts"], 1)
        self.assertIsInstance(payload["browser_running"], bool)
        self.assertTrue(payload["browser_running"])
        self.assertEqual(payload["browser_state"], "reused")

    def test_readyz_does_not_treat_accounts_as_browser_availability(self):
        app.store = FakeStore([{"id": "a1", "enabled": True}])
        payload = self._assert_no_side_effects(app.readyz)
        self.assertEqual(payload["status"], "ready")
        self.assertEqual(payload["accounts"], 1)
        self.assertFalse(payload["browser_running"])
        self.assertEqual(payload["browser_state"], "idle")

    def test_readyz_does_not_treat_browser_as_account_readiness(self):
        self.engine.proc = FakeProc(alive=True)
        self.engine.browser = FakeBrowser(connected=True)
        self.engine._mark_browser_session("owned")
        payload = self._assert_no_side_effects(app.readyz)
        self.assertEqual(payload["status"], "no_account")
        self.assertEqual(payload["accounts"], 0)
        self.assertTrue(payload["browser_running"])
        self.assertEqual(payload["browser_state"], "owned")

    def test_readyz_disabled_accounts_do_not_count(self):
        app.store = FakeStore([{"id": "a1", "enabled": False}])
        payload = app.readyz()
        self.assertEqual(payload["status"], "no_account")
        self.assertEqual(payload["accounts"], 0)

    def test_admin_status_matches_readyz_browser_fields(self):
        self.engine.browser = FakeBrowser(connected=True)
        self.engine._mark_browser_session("reused")
        app.store = FakeStore([{"id": "a1", "enabled": True, "label": "n"}])
        admin = self._assert_no_side_effects(lambda: app.admin_status())
        ready = app.readyz()
        self.assertIsInstance(admin["browser_running"], bool)
        self.assertEqual(admin["browser_running"], ready["browser_running"])
        self.assertEqual(admin["browser_state"], "reused")
        self.assertTrue(admin["browser_running"])

    def test_admin_status_disconnected_is_not_idle_label_state(self):
        self.engine.browser = BareBrowser()
        self.engine._mark_browser_session("reused")
        admin = app.admin_status()
        self.assertFalse(admin["browser_running"])
        self.assertEqual(admin["browser_state"], "disconnected")


class AdminPageDisplayTests(unittest.TestCase):
    def test_management_page_distinguishes_four_browser_states(self):
        html = (ROOT / "admin.html").read_text(encoding="utf-8")
        updater = (ROOT / "web" / "js" / "updater.js").read_text(encoding="utf-8")
        i18n = (ROOT / "web" / "js" / "i18n.js").read_text(encoding="utf-8")
        for source in (html, updater):
            self.assertIn("function browserStatusView", source)
            self.assertIn("已连接复用", source)
            self.assertIn("自己启动", source)
            self.assertIn("已断开", source)
            self.assertIn("未启动", source)
            self.assertIn("browserStatusView(d)", source)
            self.assertNotIn("d.browser_running ? '运行中' : '空闲'", source)
        self.assertIn('"已连接复用": "Reused connection"', i18n)
        self.assertIn('"自己启动": "Started here"', i18n)
        self.assertIn('"已断开": "Disconnected"', i18n)
        self.assertIn('"未启动": "Not started"', i18n)
        self.assertIn("typeof (await r.json()).browser_running !== 'boolean'", html)

    def test_admin_html_matches_bundled_sources(self):
        sys.path.insert(0, str(ROOT / "tools"))
        import build_admin  # noqa: E402
        rendered = build_admin.build_html()
        current = (ROOT / "admin.html").read_text(encoding="utf-8")
        self.assertEqual(current, rendered)


if __name__ == "__main__":
    unittest.main(verbosity=2)
