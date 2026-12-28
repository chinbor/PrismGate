# -*- coding: utf-8 -*-
"""FlowMusic 显式重试：前置对应浏览器/页、提示用户自行点登录、离线模拟。"""
from __future__ import annotations

import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from core import account_sync


HINT = account_sync.FLOWMUSIC_RETRY_LOGIN_HINT
SESSION_COOKIES = [
    {"name": "sb-sb-auth-token.0", "value": "demo-sb", "domain": "www.flowmusic.app", "path": "/"},
]
FOCUS_OK = {"restored": True, "moved": False, "onscreen": True, "foreground": True}
FOCUS_DENIED = {"restored": True, "moved": False, "onscreen": True, "foreground": False}
BASE_DIR = Path(__file__).resolve().parents[2]
PRIMARY = (0, 0, 1920, 1080)
LEFT_MONITOR = (-1920, 0, 0, 1080)


class FlowMusicRetryForegroundTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="fm_retry_")
        self.mgr_dir = os.path.join(self.tmp.name, "GatewayManager")
        os.makedirs(self.mgr_dir, exist_ok=True)
        self.mgr = account_sync.AccountSyncManager(
            manager_dir=self.mgr_dir,
            workspace_dir=self.tmp.name,
            default_proxy_url="",
            admin_token_getter=lambda sid: "dummy-token",
        )
        self.email_a = "alpha@example.test"
        self.email_b = "beta@example.test"
        for email in (self.email_a, self.email_b):
            self.mgr.upsert_account({
                "email": email,
                "sync_aistudio2api": False,
                "sync_gemini2api": False,
                "sync_flow2api": False,
                "sync_flowmusic2api": True,
                "sync_vids2api": False,
                "auto_heal": True,
            })
            acc = self.mgr._find(email)
            assert acc is not None
            pdir = os.path.join(self.mgr.profiles_root, acc["profile_dir"])
            os.makedirs(pdir, exist_ok=True)
            with open(os.path.join(pdir, "Local State"), "w", encoding="utf-8") as fh:
                fh.write("{}")
            self.mgr._record_result(
                email,
                "warn",
                "fm fail",
                targets=["flowmusic2api"],
                target_outcomes={"flowmusic2api": {"ok": False, "outcome": "failed", "message": "fm fail"}},
            )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _profile_dir(self, email: str) -> str:
        acc = self.mgr._find(email)
        assert acc is not None
        return os.path.join(self.mgr.profiles_root, acc["profile_dir"])

    def test_retry_success_reuses_session_and_writes_back_after_push(self) -> None:
        pushed: list[tuple[str, list]] = []

        def fake_push(email, cookies):
            pushed.append((email, cookies))
            return True, "FlowMusic2API: 已更新并刷新"

        with (
            patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"),
            patch.object(self.mgr, "_is_headed_alive", return_value=(True, 9331)),
            patch.object(self.mgr, "_is_flowmusic_account_healthy", return_value=False),
            patch.object(
                self.mgr,
                "_prepare_interactive_flowmusic_retry",
                return_value={"ok": True, "port": 9331, "cookies": SESSION_COOKIES, "focused": True, "message": ""},
            ) as mock_prep,
            patch.object(self.mgr, "_push_to_flowmusic2api", side_effect=fake_push) as mock_push,
            patch.object(self.mgr, "_push_to_flow2api") as mock_f2,
            patch.object(self.mgr, "_push_to_vids2api") as mock_vids,
            patch.object(account_sync, "_collect_flowmusic_cookies_headed_offscreen") as mock_offscreen,
        ):
            ok, msg = self.mgr.retry_failed_targets(self.email_a, targets=["flowmusic2api"])
        self.assertTrue(ok)
        self.assertIn("已更新", msg)
        mock_prep.assert_called_once()
        self.assertEqual(mock_prep.call_args.args[0], self.email_a)
        mock_push.assert_called_once()
        self.assertEqual(pushed[0][0], self.email_a)
        self.assertTrue(account_sync._has_flowmusic_session_cookie(pushed[0][1]))
        mock_f2.assert_not_called()
        mock_vids.assert_not_called()
        mock_offscreen.assert_not_called()
        rec = self.mgr._find(self.email_a)["gateway_sync"]["flowmusic2api"]
        self.assertEqual(rec["status"], "ok")

    def test_retry_needs_human_login_does_not_report_success(self) -> None:
        with (
            patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"),
            patch.object(self.mgr, "_is_headed_alive", return_value=(True, 9331)),
            patch.object(self.mgr, "_is_flowmusic_account_healthy", return_value=False),
            patch.object(
                self.mgr,
                "_prepare_interactive_flowmusic_retry",
                return_value={"ok": False, "port": 9331, "cookies": [], "focused": True, "message": HINT},
            ),
            patch.object(self.mgr, "_push_to_flowmusic2api") as mock_push,
        ):
            ok, msg = self.mgr.retry_failed_targets(self.email_a, targets=["flowmusic2api"])
        self.assertFalse(ok)
        self.assertIn(HINT, msg)
        mock_push.assert_not_called()
        rec = self.mgr._find(self.email_a)["gateway_sync"]["flowmusic2api"]
        self.assertEqual(rec["status"], "err")
        self.assertIn("登录", rec["message"])

    def test_retry_timeout_keeps_failed_status(self) -> None:
        with (
            patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"),
            patch.object(self.mgr, "_is_headed_alive", return_value=(False, 0)),
            patch.object(self.mgr, "_is_flowmusic_account_healthy", return_value=False),
            patch.object(account_sync, "find_profile_browser", return_value=(False, 0)),
            patch.object(self.mgr, "_launch_visible_flowmusic_retry_browser", return_value=(9444, 321)),
            patch.object(account_sync, "_restore_flowmusic_retry_window", return_value=FOCUS_OK) as mock_focus,
            patch.object(account_sync, "_ensure_flowmusic_retry_page", return_value=account_sync.FLOWMUSIC_URL),
            patch.object(account_sync, "_wait_flowmusic_retry_session_cookies", return_value=[]),
            patch.object(self.mgr, "_push_to_flowmusic2api") as mock_push,
            patch.object(account_sync.subprocess, "Popen") as mock_popen,
        ):
            ok, msg = self.mgr.retry_failed_targets(self.email_a, targets=["flowmusic2api"])
        self.assertFalse(ok)
        self.assertIn(HINT, msg)
        mock_push.assert_not_called()
        mock_popen.assert_not_called()
        mock_focus.assert_called_once()
        rec = self.mgr._find(self.email_a)["gateway_sync"]["flowmusic2api"]
        self.assertEqual(rec["status"], "err")

    def test_retry_focus_failure_asks_user_to_switch_window(self) -> None:
        with (
            patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"),
            patch.object(self.mgr, "_is_headed_alive", return_value=(True, 9331)),
            patch.object(self.mgr, "_is_flowmusic_account_healthy", return_value=False),
            patch.object(account_sync, "_restore_flowmusic_retry_window", return_value=FOCUS_DENIED),
            patch.object(account_sync, "_ensure_flowmusic_retry_page", return_value=account_sync.FLOWMUSIC_URL),
            patch.object(account_sync, "_wait_flowmusic_retry_session_cookies", return_value=[]),
            patch.object(self.mgr, "_push_to_flowmusic2api") as mock_push,
        ):
            ok, msg = self.mgr.retry_failed_targets(self.email_a, targets=["flowmusic2api"])
        self.assertFalse(ok)
        self.assertIn(account_sync.FLOWMUSIC_RETRY_FOCUS_FAIL_HINT, msg)
        self.assertIn(HINT, msg)
        mock_push.assert_not_called()

    def test_retry_focus_called_once_for_minimized_existing_window(self) -> None:
        with (
            patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"),
            patch.object(self.mgr, "_is_headed_alive", return_value=(True, 9331)),
            patch.object(self.mgr, "_is_flowmusic_account_healthy", return_value=False),
            patch.object(account_sync, "_restore_flowmusic_retry_window", return_value=FOCUS_OK) as mock_focus,
            patch.object(account_sync, "_ensure_flowmusic_retry_page", return_value=account_sync.FLOWMUSIC_URL) as mock_page,
            patch.object(account_sync, "_wait_flowmusic_retry_session_cookies", return_value=SESSION_COOKIES),
            patch.object(self.mgr, "_push_to_flowmusic2api", return_value=(True, "FlowMusic2API: 已更新并刷新")),
        ):
            ok, _ = self.mgr.retry_failed_targets(self.email_a, targets=["flowmusic2api"])
        self.assertTrue(ok)
        mock_focus.assert_called_once_with(9331, self._profile_dir(self.email_a), 0)
        mock_page.assert_called()

    def test_retry_multi_account_uses_only_target_profile(self) -> None:
        seen_profiles: list[str] = []

        def fake_prepare(key, chrome, profile_dir, proxy, alive, headed_port):
            seen_profiles.append(profile_dir)
            self.assertEqual(key, self.email_a)
            self.assertEqual(profile_dir, self._profile_dir(self.email_a))
            self.assertNotEqual(profile_dir, self._profile_dir(self.email_b))
            return {"ok": True, "port": 9331, "cookies": SESSION_COOKIES, "focused": True, "message": ""}

        with (
            patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"),
            patch.object(self.mgr, "_is_headed_alive", side_effect=lambda email, check_cdp=False: (True, 9331) if email == self.email_a else (True, 9442)),
            patch.object(self.mgr, "_is_flowmusic_account_healthy", return_value=False),
            patch.object(self.mgr, "_prepare_interactive_flowmusic_retry", side_effect=fake_prepare),
            patch.object(self.mgr, "_push_to_flowmusic2api", return_value=(True, "FlowMusic2API: 已更新并刷新")) as mock_push,
        ):
            ok, _ = self.mgr.retry_failed_targets(self.email_a, targets=["flowmusic2api"])
        self.assertTrue(ok)
        self.assertEqual(seen_profiles, [self._profile_dir(self.email_a)])
        mock_push.assert_called_once()
        self.assertEqual(mock_push.call_args.args[0], self.email_a)
        rec_b = self.mgr._find(self.email_b)["gateway_sync"]["flowmusic2api"]
        self.assertEqual(rec_b["status"], "err")

    def test_auto_heal_does_not_foreground_or_prompt(self) -> None:
        headed_cookies = SESSION_COOKIES
        with (
            patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"),
            patch.object(self.mgr, "_is_headed_alive", return_value=(False, 0)),
            patch.object(self.mgr, "_try_flowmusic_protocol_refresh", return_value=(False, "proto fail")),
            patch.object(account_sync, "find_profile_browser", return_value=(False, 0)),
            patch.object(account_sync.subprocess, "Popen") as mock_popen,
            patch.object(account_sync, "_wait_cdp_ws_url", return_value="ws://127.0.0.1:9/dev"),
            patch.object(account_sync, "_wait_flowmusic_session_cookies", return_value=[]),
            patch.object(account_sync, "_cdp_close_browser"),
            patch.object(account_sync.time, "sleep"),
            patch.object(account_sync, "_collect_flowmusic_cookies_headed_offscreen", return_value=headed_cookies) as mock_offscreen,
            patch.object(account_sync, "_restore_flowmusic_retry_window") as mock_focus,
            patch.object(account_sync, "_ensure_flowmusic_retry_page") as mock_page,
            patch.object(self.mgr, "_prepare_interactive_flowmusic_retry") as mock_prep,
            patch.object(self.mgr, "_push_to_flowmusic2api", return_value=(True, "FlowMusic2API: 已更新并刷新")),
        ):
            mock_proc = MagicMock()
            mock_proc.poll.return_value = None
            mock_popen.return_value = mock_proc
            ok, msg = self.mgr.sync_account(self.email_a, is_auto_heal=True, only_targets={"flowmusic2api"})
        self.assertTrue(ok)
        self.assertIn("已更新", msg)
        mock_offscreen.assert_called_once()
        mock_focus.assert_not_called()
        mock_page.assert_not_called()
        mock_prep.assert_not_called()
        cmd = mock_popen.call_args.args[0]
        self.assertIn("--headless=new", cmd)
        self.assertNotIn("--window-position=-2400,-2400", cmd)

    def test_prepare_opens_visible_browser_for_target_profile_only(self) -> None:
        launched: list[tuple[str, str]] = []

        def fake_launch(key, chrome, profile_dir, proxy):
            launched.append((key, profile_dir))
            return 9555, 88

        with (
            patch.object(account_sync, "find_profile_browser", return_value=(False, 0)) as mock_find,
            patch.object(self.mgr, "_launch_visible_flowmusic_retry_browser", side_effect=fake_launch),
            patch.object(account_sync, "_restore_flowmusic_retry_window", return_value=FOCUS_OK) as mock_focus,
            patch.object(account_sync, "_ensure_flowmusic_retry_page", return_value=account_sync.FLOWMUSIC_URL),
            patch.object(account_sync, "_wait_flowmusic_retry_session_cookies", return_value=SESSION_COOKIES),
        ):
            prepared = self.mgr._prepare_interactive_flowmusic_retry(
                self.email_a,
                "chrome.exe",
                self._profile_dir(self.email_a),
                "",
                False,
                0,
            )
        self.assertTrue(prepared["ok"])
        mock_find.assert_called_once_with(self._profile_dir(self.email_a))
        self.assertEqual(launched, [(self.email_a, self._profile_dir(self.email_a))])
        mock_focus.assert_called_once_with(9555, self._profile_dir(self.email_a), 88)

    def test_ui_prompts_existing_toast_on_flowmusic_retry(self) -> None:
        text = (BASE_DIR / "desktop/src/index.tsx").read_text(encoding="utf-8")
        self.assertIn("action === 'sync' && args.product === 'flowmusic'", text)
        self.assertIn(HINT, text)
        self.assertNotIn("Input.dispatchMouseEvent", text)
        src = (BASE_DIR / "core" / "account_sync.py").read_text(encoding="utf-8")
        self.assertNotIn("Input.dispatchMouseEvent", src)
        self.assertNotIn("querySelector", src)
        self.assertIn(HINT, src)

    def test_official_url_helper(self) -> None:
        self.assertTrue(account_sync._is_official_flowmusic_url("https://www.flowmusic.app/"))
        self.assertTrue(account_sync._is_official_flowmusic_url("https://flowmusic.app/login"))
        self.assertFalse(account_sync._is_official_flowmusic_url("https://accounts.google.com/signin"))
        self.assertFalse(account_sync._is_official_flowmusic_url("https://evil.example/flowmusic.app"))

    def test_offscreen_window_is_moved_back_but_visible_windows_stay(self) -> None:
        areas = [PRIMARY, LEFT_MONITOR]
        self.assertFalse(account_sync._window_intersects_work_areas(-2400, -2400, 1200, 900, areas))
        left, top, width, height, moved = account_sync._bounds_after_offscreen_recover(-2400, -2400, 1200, 900, areas)
        self.assertTrue(moved)
        self.assertTrue(account_sync._window_intersects_work_areas(left, top, width, height, areas))
        stay = account_sync._bounds_after_offscreen_recover(-1800, 80, 1000, 800, areas)
        self.assertEqual(stay[:4], (-1800, 80, 1000, 800))
        self.assertFalse(stay[4])
        normal = account_sync._bounds_after_offscreen_recover(80, 80, 1200, 900, areas)
        self.assertEqual(normal[:4], (80, 80, 1200, 900))
        self.assertFalse(normal[4])

    def test_cdp_restore_does_not_count_as_foreground(self) -> None:
        class _FakeCDP:
            def __init__(self, *_a, **_k) -> None:
                self.calls: list[tuple[str, dict]] = []

            def call(self, method: str, params: dict | None = None, timeout: float = 15.0) -> dict:
                self.calls.append((method, params or {}))
                if method == "Browser.getWindowForTarget":
                    return {"windowId": 7, "bounds": {"left": -2400, "top": -2400, "width": 1200, "height": 900, "windowState": "normal"}}
                return {}

            def close(self) -> None:
                return None

        fake = _FakeCDP()
        with (
            patch.object(account_sync, "_list_monitor_work_areas", return_value=[PRIMARY]),
            patch.object(account_sync, "_cdp_list_pages", return_value=[{"type": "page", "id": "t1", "url": account_sync.FLOWMUSIC_URL}]),
            patch.object(account_sync, "_cdp_browser_ws_url", return_value="ws://127.0.0.1:9/dev"),
            patch.object(account_sync, "_SimpleCDPClient", return_value=fake),
            patch.object(account_sync, "find_profile_browser_pid", return_value=0),
            patch.object(account_sync, "_win32_restore_and_foreground", return_value=FOCUS_DENIED),
        ):
            info = account_sync._restore_flowmusic_retry_window(9331, self._profile_dir(self.email_a), 0)
        self.assertTrue(info["moved"])
        self.assertTrue(info["restored"])
        self.assertFalse(info["foreground"])
        moved_calls = [params for method, params in fake.calls if method == "Browser.setWindowBounds"]
        self.assertTrue(moved_calls)
        self.assertEqual(moved_calls[-1]["bounds"]["left"], 40)
        self.assertEqual(moved_calls[-1]["bounds"]["top"], 40)

    def test_onscreen_negative_monitor_window_is_not_moved(self) -> None:
        class _FakeCDP:
            def __init__(self, *_a, **_k) -> None:
                self.calls: list[tuple[str, dict]] = []

            def call(self, method: str, params: dict | None = None, timeout: float = 15.0) -> dict:
                self.calls.append((method, params or {}))
                if method == "Browser.getWindowForTarget":
                    return {"windowId": 3, "bounds": {"left": -1800, "top": 60, "width": 1100, "height": 800, "windowState": "normal"}}
                return {}

            def close(self) -> None:
                return None

        fake = _FakeCDP()
        with (
            patch.object(account_sync, "_list_monitor_work_areas", return_value=[PRIMARY, LEFT_MONITOR]),
            patch.object(account_sync, "_cdp_list_pages", return_value=[{"type": "page", "id": "t1", "url": account_sync.FLOWMUSIC_URL}]),
            patch.object(account_sync, "_cdp_browser_ws_url", return_value="ws://127.0.0.1:9/dev"),
            patch.object(account_sync, "_SimpleCDPClient", return_value=fake),
            patch.object(account_sync, "find_profile_browser_pid", return_value=77),
            patch.object(account_sync, "_win32_restore_and_foreground", return_value=FOCUS_OK),
        ):
            info = account_sync._restore_flowmusic_retry_window(9331, self._profile_dir(self.email_a), 77)
        self.assertFalse(info["moved"])
        self.assertTrue(info["onscreen"])
        self.assertTrue(info["foreground"])
        self.assertFalse(any(method == "Browser.setWindowBounds" for method, _params in fake.calls))

    def test_retry_passes_interactive_intent_explicitly(self) -> None:
        seen: list[bool] = []

        def fake_sync(email, is_auto_heal=False, only_targets=None, allow_during_batch=False, interactive_flowmusic_retry=False):
            seen.append(bool(interactive_flowmusic_retry))
            return True, "ok"

        with patch.object(self.mgr, "sync_account", side_effect=fake_sync):
            ok, _ = self.mgr.retry_failed_targets(self.email_a, targets=["flowmusic2api"])
        self.assertTrue(ok)
        self.assertEqual(seen, [True])
        self.assertFalse(hasattr(self.mgr, "_flowmusic_retry_interactive"))

    def test_two_account_retries_keep_interactive_when_interleaved_with_silent_heal(self) -> None:
        interactive_keys: list[str] = []
        silent_keys: list[str] = []
        started = threading.Barrier(4)
        release = threading.Event()

        real_body = self.mgr._sync_account_body

        def wrapped_body(key, *, is_auto_heal, only_targets, chrome, interactive_flowmusic_retry=False):
            if interactive_flowmusic_retry:
                interactive_keys.append(key)
            if is_auto_heal:
                silent_keys.append(key)
            started.wait(timeout=2)
            release.wait(timeout=2)
            return True, f"{key} done"

        def run_retry(email: str) -> None:
            self.mgr.retry_failed_targets(email, targets=["flowmusic2api"])

        def run_silent() -> None:
            self.mgr._sync_account_body(
                self.email_b,
                is_auto_heal=True,
                only_targets={"flowmusic2api"},
                chrome="chrome.exe",
                interactive_flowmusic_retry=False,
            )

        with (
            patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"),
            patch.object(self.mgr, "_sync_account_body", side_effect=wrapped_body),
        ):
            threads = [
                threading.Thread(target=run_retry, args=(self.email_a,)),
                threading.Thread(target=run_retry, args=(self.email_b,)),
                threading.Thread(target=run_silent),
            ]
            for thread in threads:
                thread.start()
            started.wait(timeout=2)
            release.set()
            for thread in threads:
                thread.join(timeout=3)
        self.assertEqual(sorted(interactive_keys), [self.email_a, self.email_b])
        self.assertEqual(silent_keys, [self.email_b])
        self.assertTrue(callable(real_body))

    def test_foreground_denied_still_shows_manual_switch_hint_after_success(self) -> None:
        with (
            patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"),
            patch.object(self.mgr, "_is_headed_alive", return_value=(True, 9331)),
            patch.object(self.mgr, "_is_flowmusic_account_healthy", return_value=False),
            patch.object(
                self.mgr,
                "_prepare_interactive_flowmusic_retry",
                return_value={"ok": True, "port": 9331, "cookies": SESSION_COOKIES, "focused": False, "message": ""},
            ),
            patch.object(self.mgr, "_push_to_flowmusic2api", return_value=(True, "FlowMusic2API: 已更新并刷新")),
        ):
            ok, msg = self.mgr.retry_failed_targets(self.email_a, targets=["flowmusic2api"])
        self.assertTrue(ok)
        self.assertIn(account_sync.FLOWMUSIC_RETRY_FOCUS_FAIL_HINT, msg)


if __name__ == "__main__":
    unittest.main()
