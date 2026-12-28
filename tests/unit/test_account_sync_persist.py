# -*- coding: utf-8 -*-
"""账号档案原子保存、异常保留与并发快照。全部使用临时目录和假账号。"""
from __future__ import annotations

import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from core.account_sync import AccountSyncManager, _atomic_write_accounts
from tests.compat.manager_exit import ManagerExitController


FAKE_A = "fake-a@example.test"
FAKE_B = "fake-b@example.test"


def _manager(tmp: str) -> AccountSyncManager:
    mgr_dir = os.path.join(tmp, "GatewayManager")
    os.makedirs(mgr_dir, exist_ok=True)
    return AccountSyncManager(
        manager_dir=mgr_dir,
        workspace_dir=tmp,
        default_proxy_url="http://127.0.0.1:9",
        admin_token_getter=lambda _sid: "dummy-token",
    )


class AccountSyncPersistTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = self.enterContext(tempfile.TemporaryDirectory(prefix="pg_acc_persist_"))
        self.mgr = _manager(self.tmp)
        self.path = Path(self.mgr.store_path)

    def _disk(self) -> list[dict]:
        return json.loads(self.path.read_text(encoding="utf-8"))

    def test_save_replaces_atomically_and_leaves_no_tmp(self) -> None:
        ok, _msg = self.mgr.upsert_account({"email": FAKE_A})
        self.assertTrue(ok)
        disk = self._disk()
        self.assertEqual(disk[0]["email"], FAKE_A)
        leftovers = list(self.path.parent.glob(".account-profiles-*.tmp"))
        self.assertEqual(leftovers, [])

    def test_exception_keeps_original_file(self) -> None:
        self.mgr.upsert_account({"email": FAKE_A})
        original = self.path.read_text(encoding="utf-8")
        with patch("core.account_sync.os.replace", side_effect=OSError("simulated replace failure")):
            self.mgr.upsert_account({"email": FAKE_B})
        self.assertEqual(self.path.read_text(encoding="utf-8"), original)
        leftovers = list(self.path.parent.glob(".account-profiles-*.tmp"))
        self.assertEqual(leftovers, [])
        emails = {item["email"] for item in self._disk()}
        self.assertEqual(emails, {FAKE_A})

    def test_concurrent_saves_keep_latest_complete_snapshot(self) -> None:
        self.mgr.upsert_account({"email": FAKE_A})
        errors: list[BaseException] = []
        started = threading.Barrier(3)

        def _upsert(email: str) -> None:
            try:
                started.wait(2)
                self.mgr.upsert_account({"email": email, "auto_heal": False})
            except BaseException as exc:  # noqa: BLE001
                errors.append(exc)

        workers = [
            threading.Thread(target=_upsert, args=(FAKE_A,)),
            threading.Thread(target=_upsert, args=(FAKE_B,)),
        ]
        for worker in workers:
            worker.start()
        started.wait(2)
        for worker in workers:
            worker.join(3)
        self.assertEqual(errors, [])
        disk = self._disk()
        emails = {item["email"] for item in disk}
        self.assertEqual(emails, {FAKE_A, FAKE_B})
        json.loads(self.path.read_text(encoding="utf-8"))

    def test_slow_atomic_write_helper_does_not_truncate_on_crash_window(self) -> None:
        target = self.path
        target.write_text(json.dumps([{"email": FAKE_A, "keep": True}], ensure_ascii=False), encoding="utf-8")
        original = target.read_text(encoding="utf-8")
        real_dump = json.dump

        def _slow_dump(data, handle, *args, **kwargs):
            handle.write("[")
            handle.flush()
            time.sleep(0.05)
            handle.seek(0)
            handle.truncate()
            return real_dump(data, handle, *args, **kwargs)

        with patch("core.account_sync.json.dump", side_effect=_slow_dump):
            _atomic_write_accounts(str(target), [{"email": FAKE_B, "keep": False}])
        saved = json.loads(target.read_text(encoding="utf-8"))
        self.assertEqual(saved[0]["email"], FAKE_B)
        self.assertNotEqual(target.read_text(encoding="utf-8").strip(), "[")
        self.assertNotEqual(original, target.read_text(encoding="utf-8"))

    def test_persist_guard_tracks_write_and_skips_after_seal(self) -> None:
        exits: list[int] = []
        done = threading.Event()
        controller = ManagerExitController(
            inflight_wait_sec=0.3,
            component_wait_sec=0.1,
            http_join_sec=0.3,
            watchdog_sec=1.0,
            exit_fn=lambda code: (exits.append(int(code)), done.set()),
        )
        self.mgr.set_persist_guard(controller.begin_write, controller.end_write)
        started = threading.Event()
        real_atomic = _atomic_write_accounts

        def _slow(path: str, accounts: list) -> None:
            started.set()
            time.sleep(0.7)
            real_atomic(path, accounts)

        with patch("core.account_sync._atomic_write_accounts", side_effect=_slow):
            worker = threading.Thread(target=lambda: self.mgr.upsert_account({"email": FAKE_A}))
            worker.start()
            self.assertTrue(started.wait(1))
            controller.request_exit(wait=True, timeout=3)
            worker.join(2)
        self.assertTrue(done.wait(1))
        self.assertEqual(exits, [0])
        self.assertEqual(self._disk()[0]["email"], FAKE_A)
        self.mgr.upsert_account({"email": FAKE_B})
        emails = {item["email"] for item in self._disk()}
        self.assertEqual(emails, {FAKE_A})
        self.assertTrue(controller.writes_sealed())


if __name__ == "__main__":
    unittest.main()
