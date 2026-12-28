# -*- coding: utf-8 -*-
"""管家监控、watchdog 与启动恢复的离线回归。

只用假运行态、临时 settings 和补丁替换启停。不启动真实网关，不绑真实端口，
不执行系统休眠。监控循环按 tick 推进，本文件用假 sleep 模拟时间跳跃。
"""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import app
from core.service_lifecycle import ServiceLifecycle, managed_ids_from_catalog
from core.settings_store import SettingsStore, manager_settings_defaults


class ManagerMonitorRestoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_mon_")
        self.settings_path = Path(self.tmp.name) / "settings.json"
        self.store = SettingsStore(str(self.settings_path), manager_settings_defaults())
        self.life = ServiceLifecycle(
            self.store,
            managed_ids_from_catalog(app.SERVICES),
            process_inspector=lambda _sid, runtime: bool(runtime.get("managed", True)),
        )
        self.life.load_intent()
        self.started: list[tuple[str, bool, bool]] = []
        self._patches = [
            patch.object(app, "_SETTINGS_STORE", self.store),
            patch.object(app, "_LIFECYCLE", self.life),
            patch.object(app, "control_service", side_effect=self._fake_control),
            patch.object(app, "_notify_tray"),
            patch.object(app, "_refresh_runtime_once"),
            patch.object(app, "_sync_started_grok", side_effect=lambda last: last),
            patch.object(app, "_suppress_wails_tray_icons"),
            patch.object(app, "_refresh_accounts_once"),
            patch.object(app, "_refresh_model_summary_once"),
            patch.object(app, "_rotate_logs_if_needed"),
            patch.object(app._COLAB_CLIENT, "refresh_all_accounts"),
        ]
        for item in self._patches:
            item.start()
            self.addCleanup(item.stop)
        app._sync_user_stopped_memory()
        app._DOWN_TICKS.clear()
        app._PENDING_ACTION.clear()
        app._RUNTIME_CACHE.clear()
        app._ACCOUNT_CACHE.clear()
        app._FORCE_EXIT = False
        app._SETTINGS["watchdog_enabled"] = True
        app._SETTINGS["proxy_url"] = ""

    def tearDown(self) -> None:
        app._FORCE_EXIT = False
        app._DOWN_TICKS.clear()
        app._PENDING_ACTION.clear()
        self.tmp.cleanup()

    def _fake_control(self, service_id: str, action: str, by_watchdog: bool = False, automatic: bool = False):
        self.started.append((service_id, by_watchdog, automatic))
        return True, "mocked"

    def _mark_all_down(self) -> None:
        for svc in app.SERVICES:
            app._RUNTIME_CACHE[svc["id"]] = {
                "running": False,
                "pid": None,
                "managed": True,
                "cmdline": f"gateways/{svc['id']}",
            }

    def test_launch_restore_does_not_start_user_stopped_service(self) -> None:
        self._mark_all_down()
        self.life.record_manual_stop("flow2api")
        app._sync_user_stopped_memory()
        app._restore_managed_services_on_launch()
        started_ids = [sid for sid, _wd, _auto in self.started]
        self.assertNotIn("flow2api", started_ids)
        self.assertIn("muse2api", started_ids)
        self.assertTrue(all(auto and not wd for _sid, wd, auto in self.started))

    def test_watchdog_does_not_restart_user_stopped_service(self) -> None:
        self._mark_all_down()
        self.life.record_manual_stop("gemini2api")
        app._sync_user_stopped_memory()
        app._check_watchdog()
        app._check_watchdog()
        started_ids = [sid for sid, _wd, _auto in self.started]
        self.assertNotIn("gemini2api", started_ids)
        self.assertIn("flow2api", started_ids)
        self.assertTrue(all(wd and not auto for _sid, wd, auto in self.started))

    def test_watchdog_waits_two_down_ticks_before_restart(self) -> None:
        self._mark_all_down()
        app._check_watchdog()
        self.assertEqual(self.started, [])
        app._check_watchdog()
        self.assertTrue(self.started)
        self.assertGreaterEqual(app._DOWN_TICKS.get("flow2api", 0), -4)

    def test_monitor_loop_tick_jump_restores_heal_after_simulated_sleep(self) -> None:
        heal_calls: list[dict] = []
        sleeps: list[float] = []

        def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)
            if len(sleeps) == 1:
                # 模拟休眠：墙钟跳跃，但循环仍按一次 tick 继续。
                return
            if len(sleeps) >= 30:
                app._FORCE_EXIT = True

        app._RUNTIME_CACHE["flow2api"] = {"running": True, "managed": True}
        app._ACCOUNT_CACHE["flow2api"] = {
            "state": "warn",
            "heal_emails": ["a@example.test"],
        }
        with (
            patch.object(app.time, "sleep", side_effect=fake_sleep),
            patch.object(app.time, "time", return_value=1_800_000_000.0),
            patch.object(app, "_restore_managed_services_on_launch"),
            patch.object(app, "_is_proxy_reachable", return_value=True),
            patch.object(app._ACCOUNT_SYNC, "trigger_auto_heal_if_needed", side_effect=lambda **kw: heal_calls.append(kw)),
            patch("core.grok_auto_heal.heal_if_needed"),
        ):
            app._background_monitor_loop()
        self.assertEqual(sleeps[:1], [2.0])
        self.assertEqual(len(sleeps), 30)
        self.assertEqual(len(heal_calls), 1)
        self.assertEqual(heal_calls[0].get("bad_emails_by_service", {}).get("flow2api"), ["a@example.test"])

    def test_monitor_loop_proxy_down_does_not_pass_bad_emails(self) -> None:
        heal_calls: list[tuple[tuple, dict]] = []
        sleeps: list[float] = []

        def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)
            if len(sleeps) >= 30:
                app._FORCE_EXIT = True

        app._SETTINGS["proxy_url"] = "http://127.0.0.1:1"
        app._RUNTIME_CACHE["flow2api"] = {"running": True, "managed": True}
        app._ACCOUNT_CACHE["flow2api"] = {
            "state": "err",
            "heal_emails": ["a@example.test"],
        }
        with (
            patch.object(app.time, "sleep", side_effect=fake_sleep),
            patch.object(app, "_restore_managed_services_on_launch"),
            patch.object(app, "_is_proxy_reachable", return_value=False),
            patch.object(
                app._ACCOUNT_SYNC,
                "trigger_auto_heal_if_needed",
                side_effect=lambda *a, **kw: heal_calls.append((a, kw)),
            ),
            patch("core.grok_auto_heal.heal_if_needed"),
        ):
            app._background_monitor_loop()
        self.assertEqual(len(heal_calls), 1)
        self.assertEqual(heal_calls[0], ((), {}))

    def test_monitor_loop_proxy_recovery_resumes_targeted_heal(self) -> None:
        heal_calls: list[tuple[tuple, dict]] = []
        sleeps: list[float] = []
        proxy_up = {"ok": False}

        def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)
            if len(sleeps) >= 31:
                proxy_up["ok"] = True
            if len(sleeps) >= 60:
                app._FORCE_EXIT = True

        app._SETTINGS["proxy_url"] = "http://127.0.0.1:1"
        app._RUNTIME_CACHE["flow2api"] = {"running": True, "managed": True}
        app._ACCOUNT_CACHE["flow2api"] = {
            "state": "err",
            "heal_emails": ["a@example.test"],
        }
        with (
            patch.object(app.time, "sleep", side_effect=fake_sleep),
            patch.object(app, "_restore_managed_services_on_launch"),
            patch.object(app, "_is_proxy_reachable", side_effect=lambda *_a, **_k: proxy_up["ok"]),
            patch.object(
                app._ACCOUNT_SYNC,
                "trigger_auto_heal_if_needed",
                side_effect=lambda *a, **kw: heal_calls.append((a, kw)),
            ),
            patch("core.grok_auto_heal.heal_if_needed"),
        ):
            app._background_monitor_loop()
        self.assertEqual(len(heal_calls), 2)
        self.assertEqual(heal_calls[0], ((), {}))
        self.assertEqual(heal_calls[1][1].get("bad_emails_by_service", {}).get("flow2api"), ["a@example.test"])


if __name__ == "__main__":
    unittest.main()
