# -*- coding: utf-8 -*-
"""设置原子保存、并发更新与损坏保护。全部使用临时目录和假密钥。"""
from __future__ import annotations

import errno
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

from core.settings_store import (
    InterProcessLock,
    SettingsCorruptError,
    SettingsMissingError,
    SettingsStore,
    SettingsWriteError,
    atomic_write_json,
    manager_settings_defaults,
    merge_settings,
    read_settings_file,
)


FAKE_KEY = "gm_test_fake_key_not_real"
FAKE_PASSWORD = "fake-admin-password"


class SettingsStoreTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.path = self.tmp / "data" / "settings.json"
        self.defaults = manager_settings_defaults("http://127.0.0.1:9")
        self.store = SettingsStore(str(self.path), self.defaults)

    def _write_raw(self, payload) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(payload, (dict, list)):
            self.path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        else:
            self.path.write_text(str(payload), encoding="utf-8")

    def test_load_missing_file_uses_defaults_without_writing(self) -> None:
        loaded = self.store.load()
        self.assertEqual(loaded["watchdog_enabled"], True)
        self.assertEqual(loaded["v1_api_key"], "")
        self.assertFalse(self.path.exists())
        self.assertFalse(self.store.corrupt)

    def test_load_merges_existing_keys_and_keeps_unknown_fields(self) -> None:
        self._write_raw({
            "watchdog_enabled": False,
            "v1_api_key": FAKE_KEY,
            "custom_flag": "keep-me",
            "admin_auth": {"password": FAKE_PASSWORD},
        })
        loaded = self.store.load()
        self.assertFalse(loaded["watchdog_enabled"])
        self.assertEqual(loaded["v1_api_key"], FAKE_KEY)
        self.assertEqual(loaded["custom_flag"], "keep-me")
        self.assertEqual(loaded["admin_auth"]["password"], FAKE_PASSWORD)
        self.assertEqual(loaded["admin_auth"]["username"], "admin")
        self.assertTrue(loaded["notify_enabled"])

    def test_atomic_write_replaces_file_and_leaves_no_tmp(self) -> None:
        self.store.load()
        saved = self.store.patch({"notify_enabled": False, "v1_api_key": FAKE_KEY})
        self.assertFalse(saved["notify_enabled"])
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertFalse(disk["notify_enabled"])
        self.assertEqual(disk["v1_api_key"], FAKE_KEY)
        leftovers = list(self.path.parent.glob(".settings-*.tmp"))
        self.assertEqual(leftovers, [])

    def test_snapshot_does_not_touch_disk(self) -> None:
        self._write_raw({"v1_api_key": FAKE_KEY, "watchdog_enabled": True})
        self.store.load()
        with patch("core.settings_store.open", side_effect=AssertionError("hot path opened settings")):
            snap = self.store.snapshot()
        self.assertEqual(snap["v1_api_key"], FAKE_KEY)
        snap["v1_api_key"] = "mutated"
        self.assertEqual(self.store.snapshot()["v1_api_key"], FAKE_KEY)

    def test_concurrent_patches_do_not_lose_updates(self) -> None:
        self._write_raw({"v1_api_key": FAKE_KEY, "watchdog_enabled": True, "notify_enabled": True})
        self.store.load()
        errors: list[BaseException] = []

        def _toggle_watchdog() -> None:
            try:
                SettingsStore(str(self.path), self.defaults).patch({"watchdog_enabled": False})
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        def _toggle_notify() -> None:
            try:
                SettingsStore(str(self.path), self.defaults).patch({"notify_enabled": False})
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        workers = [threading.Thread(target=_toggle_watchdog), threading.Thread(target=_toggle_notify)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(timeout=8)
        self.assertEqual(errors, [])
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertFalse(disk["watchdog_enabled"])
        self.assertFalse(disk["notify_enabled"])
        self.assertEqual(disk["v1_api_key"], FAKE_KEY)

    def test_corrupt_file_is_not_overwritten_or_reset(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        broken = "{not-json"
        self.path.write_text(broken, encoding="utf-8")
        loaded = self.store.load()
        self.assertTrue(self.store.corrupt)
        self.assertEqual(loaded["v1_api_key"], "")
        with self.assertRaises(SettingsCorruptError):
            self.store.patch({"watchdog_enabled": False, "v1_api_key": ""})
        self.assertEqual(self.path.read_text(encoding="utf-8"), broken)

    def test_corrupt_file_refuses_secret_generation(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text("[]", encoding="utf-8")
        self.store.load()
        with self.assertRaises(SettingsCorruptError):
            self.store.ensure_secret("v1_api_key", lambda: "gm_should_not_be_written")
        self.assertEqual(self.path.read_text(encoding="utf-8"), "[]")

    def test_partial_save_does_not_clear_existing_secrets(self) -> None:
        self._write_raw({
            "v1_api_key": FAKE_KEY,
            "admin_auth": {"username": "admin", "password": FAKE_PASSWORD},
        })
        self.store.load()
        saved = self.store.save({
            "watchdog_enabled": False,
            "v1_api_key": "",
            "admin_auth": {"username": "admin", "password": ""},
        })
        self.assertEqual(saved["v1_api_key"], FAKE_KEY)
        self.assertEqual(saved["admin_auth"]["password"], FAKE_PASSWORD)
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(disk["v1_api_key"], FAKE_KEY)
        self.assertEqual(disk["admin_auth"]["password"], FAKE_PASSWORD)

    def test_explicit_secret_replace_is_allowed(self) -> None:
        self._write_raw({"v1_api_key": FAKE_KEY})
        self.store.load()
        new_key = self.store.replace_secret("v1_api_key", "gm_rotated_fake_key")
        self.assertEqual(new_key, "gm_rotated_fake_key")
        self.assertEqual(self.store.snapshot()["v1_api_key"], "gm_rotated_fake_key")

    def test_ensure_secret_generates_once_and_reuses(self) -> None:
        self.store.load()
        first = self.store.ensure_secret("v1_api_key", lambda: FAKE_KEY)
        second = self.store.ensure_secret("v1_api_key", lambda: "gm_other_fake")
        self.assertEqual(first, FAKE_KEY)
        self.assertEqual(second, FAKE_KEY)
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(disk["v1_api_key"], FAKE_KEY)

    def test_read_helpers_reject_non_object_and_merge_nested(self) -> None:
        self._write_raw(["bad"])
        with self.assertRaises(SettingsCorruptError):
            read_settings_file(str(self.path))
        merged = merge_settings({"admin_auth": {"username": "admin", "password": ""}}, {"admin_auth": {"password": "x"}})
        self.assertEqual(merged["admin_auth"]["username"], "admin")
        self.assertEqual(merged["admin_auth"]["password"], "x")

    def test_atomic_write_json_roundtrip(self) -> None:
        target = self.tmp / "roundtrip.json"
        atomic_write_json(str(target), {"ok": True, "n": 1})
        self.assertEqual(json.loads(target.read_text(encoding="utf-8")), {"ok": True, "n": 1})

    def test_update_rejects_non_object_result(self) -> None:
        self.store.load()
        with self.assertRaises(SettingsWriteError):
            self.store.update(lambda _current: ["nope"])  # type: ignore[arg-type, return-value]

    def test_update_still_creates_missing_file(self) -> None:
        saved = self.store.update(lambda current: {**current, "watchdog_enabled": False})
        self.assertFalse(saved["watchdog_enabled"])
        self.assertTrue(self.path.is_file())

    def test_update_existing_rejects_missing_and_corrupt_without_creating(self) -> None:
        with self.assertRaises(SettingsMissingError):
            self.store.update_existing(lambda disk, current: current)
        self.assertFalse(self.path.exists())
        with self.assertRaises(SettingsMissingError):
            self.store.read_existing()

        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text("{", encoding="utf-8")
        with self.assertRaises(SettingsCorruptError):
            self.store.update_existing(lambda disk, current: current)
        self.assertEqual(self.path.read_text(encoding="utf-8"), "{")

    def test_update_existing_sees_locked_disk_keys(self) -> None:
        self._write_raw({"watchdog_enabled": False, "custom_flag": "keep-me"})
        seen: dict[str, object] = {}

        def _capture(disk, current):
            seen["disk_has_notify"] = "notify_enabled" in disk
            seen["current_has_notify"] = "notify_enabled" in current
            seen["custom"] = disk.get("custom_flag")
            return current

        self.store.update_existing(_capture)
        self.assertFalse(seen["disk_has_notify"])
        self.assertTrue(seen["current_has_notify"])
        self.assertEqual(seen["custom"], "keep-me")

    def test_transact_existing_keeps_raw_disk_and_merged_cache(self) -> None:
        self._write_raw({"watchdog_enabled": False, "custom_flag": "keep-me"})
        self.store.load()

        def _write(txn):
            disk = dict(txn.disk)
            disk["watchdog_enabled"] = True
            txn.write_raw(disk)
            return txn.disk

        written = self.store.transact_existing(_write)
        on_disk = json.loads(self.path.read_text(encoding="utf-8"))
        snap = self.store.snapshot()
        self.assertNotIn("notify_enabled", written)
        self.assertNotIn("notify_enabled", on_disk)
        self.assertEqual(on_disk["custom_flag"], "keep-me")
        self.assertTrue(snap["notify_enabled"])
        self.assertTrue(snap["watchdog_enabled"])

        def _compensate(txn):
            txn.write_raw({"watchdog_enabled": True, "custom_flag": "changed"})
            txn.compensate_original()

        self.store.transact_existing(_compensate)
        restored = json.loads(self.path.read_text(encoding="utf-8"))
        snap = self.store.snapshot()
        self.assertEqual(restored["custom_flag"], "keep-me")
        self.assertNotIn("notify_enabled", restored)
        self.assertTrue(snap["notify_enabled"])

    def test_lock_retries_transient_contention_then_succeeds(self) -> None:
        lock_path = str(self.tmp / "settings.json.lock")
        lock = InterProcessLock(lock_path, timeout=1.0)
        calls = {"n": 0}
        real_lock = InterProcessLock._lock_handle

        def _flaky(this, handle):
            calls["n"] += 1
            if calls["n"] == 1:
                raise PermissionError(errno.EACCES, "transient lock contention")
            return real_lock(this, handle)

        with patch.object(InterProcessLock, "_lock_handle", _flaky):
            lock.acquire()
        try:
            self.assertGreaterEqual(calls["n"], 2)
            self.assertIsNotNone(lock._fh)
            self.assertFalse(lock._fh.closed)
        finally:
            lock.release()
        self.assertIsNone(lock._fh)
        Path(lock_path).unlink()

    def test_lock_does_not_mask_nontransient_permission_error(self) -> None:
        lock_path = str(self.tmp / "denied.lock")
        lock = InterProcessLock(lock_path, timeout=0.4)
        denied = PermissionError(errno.EPERM, "permanent permission denied")

        with patch("core.settings_store.open", side_effect=denied):
            with self.assertRaises(PermissionError) as raised:
                lock.acquire()
        self.assertIs(raised.exception, denied)
        self.assertIsNone(lock._fh)
        self.assertFalse(Path(lock_path).exists())

    def test_failed_acquire_closes_handle_so_lock_file_can_be_removed(self) -> None:
        lock_path = Path(self.store.lock_path)
        lock = InterProcessLock(str(lock_path), timeout=0.3)

        with patch.object(lock, "_lock_handle", side_effect=OSError(errno.EIO, "injected lock io failure")):
            with self.assertRaises(OSError):
                lock.acquire()
        self.assertIsNone(lock._fh)
        self.assertTrue(lock_path.is_file())
        lock_path.unlink()
        self.assertFalse(lock_path.exists())

    def test_concurrent_first_lock_creation_does_not_lose_updates(self) -> None:
        self.assertFalse(Path(self.store.lock_path).exists())
        errors: list[BaseException] = []
        keys = [f"flag_{idx}" for idx in range(8)]

        def _write(flag: str) -> None:
            try:
                SettingsStore(str(self.path), self.defaults).patch({flag: True, "v1_api_key": FAKE_KEY})
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        workers = [threading.Thread(target=_write, args=(key,)) for key in keys]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(timeout=8)
            self.assertFalse(worker.is_alive())
        self.assertEqual(errors, [])
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        for key in keys:
            self.assertTrue(disk[key], key)
        self.assertEqual(disk["v1_api_key"], FAKE_KEY)
        Path(self.store.lock_path).unlink()

    def test_release_closes_handle_before_lock_file_cleanup(self) -> None:
        self._write_raw({"v1_api_key": FAKE_KEY, "watchdog_enabled": True})
        self.store.load()
        self.store.patch({"notify_enabled": False})
        lock_path = Path(self.store.lock_path)
        self.assertTrue(lock_path.is_file())
        lock_path.unlink()
        self.assertFalse(lock_path.exists())

    @unittest.skipUnless(os.name == "nt", "Windows 多实例锁压力")
    def test_windows_multiprocess_concurrent_first_lock_stress(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        worker = r"""
import sys
from core.settings_store import SettingsStore, manager_settings_defaults
path, key = sys.argv[1], sys.argv[2]
store = SettingsStore(path, manager_settings_defaults("http://127.0.0.1:9"))
store.patch({key: True, "v1_api_key": "gm_test_fake_key_not_real"})
"""
        keys = [f"proc_{idx}" for idx in range(6)]
        env = os.environ.copy()
        env["PYTHONPATH"] = str(Path(__file__).resolve().parents[2])
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        procs = [
            subprocess.Popen(
                [sys.executable, "-c", worker, str(self.path), key],
                cwd=str(Path(__file__).resolve().parents[2]),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            for key in keys
        ]
        failures = []
        for proc, key in zip(procs, keys):
            stdout, stderr = proc.communicate(timeout=12)
            if proc.returncode != 0:
                failures.append(f"{key} rc={proc.returncode} stderr={stderr or stdout}")
        self.assertEqual(failures, [])
        disk = json.loads(self.path.read_text(encoding="utf-8"))
        for key in keys:
            self.assertTrue(disk[key], key)
        self.assertEqual(disk["v1_api_key"], FAKE_KEY)
        Path(self.store.lock_path).unlink()


if __name__ == "__main__":
    unittest.main()
