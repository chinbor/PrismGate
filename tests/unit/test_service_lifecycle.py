# -*- coding: utf-8 -*-
"""服务启停决策：临时目录、模拟进程、假运行态。不触碰真实服务。"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from core.service_lifecycle import (
    SHUTDOWN_EXIT,
    SHUTDOWN_HIDE,
    SHUTDOWN_STOP_ALL,
    SOURCE_AUTOSTART,
    SOURCE_LAUNCH,
    SOURCE_MANUAL,
    SOURCE_WATCHDOG,
    ServiceLifecycle,
    managed_ids_from_catalog,
    process_belongs_to_install,
)
from core.settings_store import USER_STOPPED_KEY, SettingsCorruptError, SettingsStore, manager_settings_defaults


MANAGED = (
    "aistudio2api",
    "gemini2api",
    "flowmusic2api",
    "flow2api",
    "vids2api",
    "muse2api",
    "grok2api",
)


class FakeProcessTable:
    """模拟端口占用与进程归属，不启动真实网关。"""

    def __init__(self) -> None:
        self.rows: dict[str, dict] = {
            sid: {"running": False, "pid": None, "managed": True, "cmdline": ""}
            for sid in MANAGED
        }

    def start(self, sid: str, pid: int, *, managed: bool = True, cmdline: str = "") -> None:
        self.rows[sid] = {
            "running": True,
            "pid": pid,
            "managed": managed,
            "cmdline": cmdline or (f"gateways/{sid}" if managed else "C:/OtherApp/server.exe"),
        }

    def stop(self, sid: str) -> None:
        self.rows[sid] = {"running": False, "pid": None, "managed": True, "cmdline": ""}

    def inspect(self, sid: str, runtime: dict) -> bool:
        if not runtime.get("running"):
            return True
        row = self.rows.get(sid) or runtime
        cmdline = str(row.get("cmdline") or runtime.get("cmdline") or "")
        return bool(row.get("managed")) and "gateways/" in cmdline.replace("\\", "/")

    def snapshot(self) -> dict[str, dict]:
        return {sid: dict(info) for sid, info in self.rows.items()}


class ServiceLifecycleTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.path = self.tmp / "settings.json"
        self.defaults = manager_settings_defaults()
        self.store = SettingsStore(str(self.path), self.defaults)
        self.procs = FakeProcessTable()
        self.life = ServiceLifecycle(self.store, MANAGED, process_inspector=self.procs.inspect)
        self.life.load_intent()

    def _reload(self) -> ServiceLifecycle:
        store = SettingsStore(str(self.path), self.defaults)
        life = ServiceLifecycle(store, MANAGED, process_inspector=self.procs.inspect)
        life.load_intent()
        return life

    def test_manual_stop_survives_restart_and_manual_start_clears_it(self) -> None:
        self.procs.start("flow2api", 4101)
        decision = self.life.record_manual_stop("flow2api")
        self.assertTrue(decision.allow)
        self.procs.stop("flow2api")
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(disk[USER_STOPPED_KEY], ["flow2api"])

        restarted = self._reload()
        self.assertTrue(restarted.is_user_stopped("flow2api"))
        watchdog = restarted.decide_watchdog("flow2api", self.procs.rows["flow2api"])
        self.assertFalse(watchdog.allow)
        self.assertIn("手动停止", watchdog.reason)

        restarted.record_manual_start("flow2api")
        again = self._reload()
        self.assertFalse(again.is_user_stopped("flow2api"))
        recover = again.decide_watchdog("flow2api", self.procs.rows["flow2api"])
        self.assertTrue(recover.allow)

    def test_watchdog_only_recovers_managed_services_that_should_run(self) -> None:
        self.procs.start("vids2api", 5202, managed=False, cmdline="C:/OtherApp/vids.exe")
        skipped_foreign = self.life.decide_watchdog("vids2api", self.procs.rows["vids2api"])
        self.assertFalse(skipped_foreign.allow)

        self.procs.stop("muse2api")
        recover = self.life.decide_watchdog("muse2api", self.procs.rows["muse2api"])
        self.assertTrue(recover.allow)

        unknown = self.life.decide_watchdog("not-a-gateway", {"running": False})
        self.assertFalse(unknown.allow)
        self.assertIn("非本程序管理", unknown.reason)

    def test_recheck_blocks_start_if_user_stops_after_decision(self) -> None:
        runtime = self.procs.rows["gemini2api"]
        first = self.life.decide_start(
            "gemini2api",
            source=SOURCE_WATCHDOG,
            runtime=runtime,
            recheck=False,
        )
        self.assertTrue(first.allow)
        self.life.record_manual_stop("gemini2api")
        second = self.life.recheck_before_start("gemini2api", source=SOURCE_WATCHDOG, runtime=runtime)
        self.assertFalse(second.allow)
        self.assertIn("复查", second.reason)

        launch = self.life.decide_start("gemini2api", source=SOURCE_LAUNCH, runtime=runtime, recheck=True)
        self.assertFalse(launch.allow)

    def test_hide_exit_and_stop_all_are_distinct(self) -> None:
        hide = self.life.plan_shutdown(SHUTDOWN_HIDE)
        self.assertTrue(hide.hide_window)
        self.assertFalse(hide.exit_manager)
        self.assertFalse(hide.stop_services)
        self.assertFalse(hide.mark_user_stopped)
        self.assertTrue(hide.keep_watchdog)
        self.assertFalse(hide.persist_intent)

        exit_plan = self.life.plan_shutdown(SHUTDOWN_EXIT)
        self.assertTrue(exit_plan.exit_manager)
        self.assertFalse(exit_plan.stop_services)
        self.assertFalse(exit_plan.mark_user_stopped)
        self.assertFalse(exit_plan.keep_watchdog)
        self.assertTrue(exit_plan.persist_intent)
        self.assertEqual(self.life.user_stopped_ids(), frozenset())

        stop_all = self.life.record_stop_all()
        self.assertEqual(stop_all.kind, SHUTDOWN_STOP_ALL)
        self.assertTrue(stop_all.stop_services)
        self.assertTrue(stop_all.mark_user_stopped)
        self.assertEqual(self.life.user_stopped_ids(), frozenset(MANAGED))
        restarted = self._reload()
        self.assertEqual(restarted.user_stopped_ids(), frozenset(MANAGED))
        self.assertEqual(restarted.services_to_restore(self.procs.snapshot()), [])

    def test_launch_restore_skips_running_stopped_and_foreign(self) -> None:
        self.procs.start("aistudio2api", 2048)
        self.procs.start("grok2api", 8010, managed=False, cmdline="python other_grok.py")
        self.life.record_manual_stop("flowmusic2api")
        restore = self.life.services_to_restore(self.procs.snapshot())
        self.assertNotIn("aistudio2api", restore)
        self.assertNotIn("grok2api", restore)
        self.assertNotIn("flowmusic2api", restore)
        self.assertIn("flow2api", restore)
        self.assertIn("muse2api", restore)

    def test_existing_autostart_option_stays_independent(self) -> None:
        self.life.record_manual_stop("vids2api")
        flags = self.life.autostart_independent(True, "vids2api")
        self.assertTrue(flags["autostart_enabled"])
        self.assertTrue(flags["user_stopped"])
        self.assertFalse(flags["manager_should_launch"])
        shortcut = self.life.decide_start("vids2api", source=SOURCE_AUTOSTART, runtime=self.procs.rows["vids2api"])
        self.assertFalse(shortcut.allow)
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertNotIn("autostart", disk)

    def test_watchdog_disabled_or_pending_skips_recover(self) -> None:
        runtime = {"running": False, "pid": None, "managed": True}
        disabled = self.life.decide_watchdog("flow2api", runtime, watchdog_enabled=False)
        self.assertFalse(disabled.allow)
        pending = self.life.decide_watchdog("flow2api", runtime, pending="启动中...")
        self.assertFalse(pending.allow)

    def test_start_all_clears_persisted_manual_stops(self) -> None:
        self.life.record_stop_all()
        self.life.record_start_all()
        restarted = self._reload()
        self.assertEqual(restarted.user_stopped_ids(), frozenset())
        self.assertIn("grok2api", restarted.services_to_restore(self.procs.snapshot()))

    def test_status_flags_are_memory_only(self) -> None:
        self.life.record_manual_stop("muse2api")
        with patch("core.settings_store.open", side_effect=AssertionError("status touched disk")), \
             patch("builtins.open", side_effect=AssertionError("status touched disk")):
            flags = self.life.memory_status_flags()
            stopped = self.life.is_user_stopped("muse2api")
        self.assertTrue(stopped)
        self.assertTrue(flags["muse2api"])
        self.assertFalse(flags["flow2api"])

    def test_corrupt_settings_block_auto_restore_and_intent_writes(self) -> None:
        self.path.write_text("{broken", encoding="utf-8")
        store = SettingsStore(str(self.path), self.defaults)
        life = ServiceLifecycle(store, MANAGED, process_inspector=self.procs.inspect)
        life.load_intent()
        self.assertFalse(life.decide_watchdog("flow2api", {"running": False}).allow)
        self.assertEqual(life.services_to_restore(self.procs.snapshot()), [])
        with self.assertRaises(SettingsCorruptError):
            life.record_manual_stop("flow2api")
        self.assertEqual(self.path.read_text(encoding="utf-8"), "{broken")

    def test_manual_start_source_can_lift_stop_even_if_watchdog_would_skip(self) -> None:
        self.life.record_manual_stop("aistudio2api")
        manual = self.life.decide_start(
            "aistudio2api",
            source=SOURCE_MANUAL,
            runtime={"running": False},
        )
        self.assertTrue(manual.allow)
        self.life.record_manual_start("aistudio2api")
        self.assertFalse(self.life.is_user_stopped("aistudio2api"))

    def test_catalog_helper_reads_service_ids(self) -> None:
        catalog = [{"id": "flow2api"}, {"id": "flow2api"}, {"id": "muse2api"}, {"name": "x"}]
        self.assertEqual(managed_ids_from_catalog(catalog), ("flow2api", "muse2api"))

    def test_process_belongs_to_install_uses_fake_cmdline(self) -> None:
        self.assertTrue(
            process_belongs_to_install(
                r"D:\fake\PrismGate\gateways\Flow2API\runtime\python.exe app.py",
                r"gateways\Flow2API",
                r"D:\fake\PrismGate",
            )
        )
        self.assertFalse(
            process_belongs_to_install(
                r"C:\OtherApp\python.exe app.py",
                r"gateways\Flow2API",
                r"D:\fake\PrismGate",
            )
        )

    def test_restart_record_clears_manual_stop_like_current_app(self) -> None:
        self.life.record_manual_stop("gemini2api")
        self.life.record_restart("gemini2api")
        self.assertFalse(self._reload().is_user_stopped("gemini2api"))


if __name__ == "__main__":
    unittest.main()
