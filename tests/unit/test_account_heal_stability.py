# -*- coding: utf-8 -*-
"""多账号续期稳定性离线回归：并发互斥、断网不误报健康、不串号、休眠墙钟跳变、重启保留冷却。

只用临时目录、假账号和假时钟。不启动真实浏览器、网关或代理。
"""
from __future__ import annotations

import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from core import account_sync


class AccountHealStabilityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_heal_stab_")
        self.ws = self.tmp.name
        self.mgr_dir = os.path.join(self.ws, "manager")
        os.makedirs(self.mgr_dir, exist_ok=True)
        self.mgr = self._new_mgr()
        for email in ("a@example.test", "b@example.test"):
            self.mgr.upsert_account({
                "email": email,
                "sync_flow2api": True,
                "sync_flowmusic2api": True,
                "auto_heal": True,
            })
            acc = self.mgr._find(email)
            assert acc is not None
            profile = os.path.join(self.mgr.profiles_root, acc["profile_dir"])
            os.makedirs(profile, exist_ok=True)
            Path(profile, "Local State").write_text("{}", encoding="utf-8")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _new_mgr(self) -> account_sync.AccountSyncManager:
        return account_sync.AccountSyncManager(
            manager_dir=self.mgr_dir,
            workspace_dir=self.ws,
            default_proxy_url="",
            admin_token_getter=lambda _sid: "dummy-token",
        )

    def test_restart_keeps_cooldown_and_does_not_reheal(self) -> None:
        self.mgr._record_result(
            "a@example.test", "ok", "healed", set_cooldown=True, targets=["flow2api"], is_auto_heal=True
        )
        restored = self._new_mgr()
        acc = restored._find("a@example.test")
        self.assertIsNotNone(acc)
        self.assertGreater(float((acc.get("cooldowns") or {}).get("flow2api") or 0), time.time())
        called: list[str] = []
        with patch.object(restored, "sync_account", side_effect=lambda em, **_kw: called.append(em) or (True, "ok")):
            restored.trigger_auto_heal_if_needed(bad_emails_by_service={"flow2api": ["a@example.test"]})
            time.sleep(0.15)
        self.assertEqual(called, [])

    def test_restart_keeps_circuit_breaker_pause(self) -> None:
        for idx in range(3):
            self.mgr._record_result(
                "a@example.test",
                "warn",
                f"fail {idx + 1}",
                set_cooldown=True,
                targets=["flow2api"],
                is_auto_heal=True,
            )
        restored = self._new_mgr()
        acc = restored._find("a@example.test")
        self.assertIsNotNone(acc)
        self.assertIn("flow2api", acc.get("heal_paused_targets") or [])
        acc["cooldowns"]["flow2api"] = 0
        called: list[str] = []
        with patch.object(restored, "sync_account", side_effect=lambda em, **_kw: called.append(em) or (True, "ok")):
            restored.trigger_auto_heal_if_needed(bad_emails_by_service={"flow2api": ["a@example.test"]})
            time.sleep(0.15)
        self.assertEqual(called, [])

    def test_wall_clock_jump_expires_cooldown_after_sleep(self) -> None:
        self.mgr._record_result(
            "a@example.test", "ok", "healed", set_cooldown=True, targets=["flow2api"], is_auto_heal=True
        )
        future = time.time() + 3700
        called: list[str] = []
        done = threading.Event()

        def fake_sync(em: str, **_kw):
            called.append(em)
            done.set()
            return True, "ok"

        with patch.object(account_sync.time, "time", return_value=future), patch.object(
            self.mgr, "sync_account", side_effect=fake_sync
        ), patch.object(account_sync.time, "sleep"):
            self.mgr.trigger_auto_heal_if_needed(bad_emails_by_service={"flow2api": ["a@example.test"]})
            self.assertTrue(done.wait(2.0), "休眠后墙钟跳变应允许冷却到期的定向续登")
        self.assertEqual(called, ["a@example.test"])

    def test_network_interrupt_without_bad_emails_does_not_heal(self) -> None:
        called: list[str] = []
        with patch.object(self.mgr, "sync_account", side_effect=lambda em, **_kw: called.append(em) or (True, "ok")):
            self.mgr.trigger_auto_heal_if_needed()
            time.sleep(0.15)
        self.assertEqual(called, [])

    def test_concurrent_heal_triggers_are_mutexed(self) -> None:
        started = threading.Event()
        release = threading.Event()
        calls: list[str] = []

        def fake_sync(em: str, **_kw):
            calls.append(em)
            started.set()
            release.wait(2.0)
            return True, "ok"

        with patch.object(self.mgr, "sync_account", side_effect=fake_sync), patch.object(
            account_sync.time, "sleep"
        ):
            self.mgr.trigger_auto_heal_if_needed(
                bad_emails_by_service={"flow2api": ["a@example.test", "b@example.test"]}
            )
            self.assertTrue(started.wait(2.0))
            self.mgr.trigger_auto_heal_if_needed(
                bad_emails_by_service={"flow2api": ["a@example.test", "b@example.test"]}
            )
            time.sleep(0.1)
            self.assertEqual(calls, ["a@example.test"])
            release.set()
            deadline = time.time() + 2.0
            while time.time() < deadline and (self.mgr._healing or len(calls) < 2):
                time.sleep(0.02)
        self.assertEqual(calls, ["a@example.test", "b@example.test"])

    def test_heal_network_failure_does_not_mark_healthy_or_cross_account(self) -> None:
        self.mgr._record_result("a@example.test", "ok", "was healthy", targets=["flow2api"])
        self.mgr._record_result("b@example.test", "ok", "peer healthy", targets=["flow2api"])
        with (
            patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"),
            patch.object(self.mgr, "_is_headed_alive", return_value=(False, 0)),
            patch.object(self.mgr, "_try_flow2api_protocol_refresh", return_value=(False, "Flow2API 查询账号失败: proxy down")),
            patch.object(account_sync, "find_profile_browser", return_value=(False, 0)),
            patch.object(account_sync.subprocess, "Popen", side_effect=OSError("proxy disconnected")),
            patch.object(account_sync.time, "sleep"),
        ):
            ok, msg = self.mgr.sync_account("a@example.test", is_auto_heal=True, only_targets={"flow2api"})
        self.assertFalse(ok)
        self.assertIn("Cookie 失败", msg)
        acc_a = self.mgr._find("a@example.test")
        acc_b = self.mgr._find("b@example.test")
        self.assertIsNotNone(acc_a)
        self.assertIsNotNone(acc_b)
        self.assertNotEqual(acc_a.get("last_status"), "ok")
        flow_a = ((acc_a.get("gateway_sync") or {}).get("flow2api") or {})
        self.assertNotEqual(flow_a.get("status"), "ok")
        self.assertNotEqual(flow_a.get("outcome"), "synced")
        self.assertEqual(acc_b.get("last_status"), "ok")
        self.assertEqual(((acc_b.get("gateway_sync") or {}).get("flow2api") or {}).get("status"), "ok")
        self.assertGreater(float((acc_a.get("cooldowns") or {}).get("flow2api") or 0), time.time())

        future = time.time() + 3700
        with (
            patch.object(account_sync.time, "time", return_value=future),
            patch.object(account_sync, "find_system_chrome", return_value="chrome.exe"),
            patch.object(self.mgr, "_try_flow2api_protocol_refresh", return_value=(True, "Flow2API: 后台协议续签成功 (a@example.test)")),
            patch.object(account_sync.subprocess, "Popen") as mock_popen,
        ):
            ok2, msg2 = self.mgr.sync_account("a@example.test", is_auto_heal=True, only_targets={"flow2api"})
        self.assertTrue(ok2, msg2)
        mock_popen.assert_not_called()
        acc_a2 = self.mgr._find("a@example.test")
        acc_b2 = self.mgr._find("b@example.test")
        self.assertEqual(acc_a2.get("last_status"), "ok")
        self.assertEqual(acc_b2.get("last_status"), "ok")
        self.assertEqual(((acc_b2.get("gateway_sync") or {}).get("flow2api") or {}).get("message"), "peer healthy")

    def test_proxy_probe_treats_closed_loopback_as_unreachable(self) -> None:
        import app as gm_app

        self.assertFalse(gm_app._is_proxy_reachable("http://127.0.0.1:1", timeout=0.2))
        self.assertTrue(gm_app._is_proxy_reachable(""))


if __name__ == "__main__":
    unittest.main()
