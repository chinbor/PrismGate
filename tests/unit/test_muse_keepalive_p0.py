# -*- coding: utf-8 -*-
"""Muse P0 保活记录持久化与首页/托管状态区分：合成数据离线验证。

覆盖重启恢复、虚假 busy 丢弃、失败恢复、两账号隔离、临时网络失败与需重新授权。
不读取真实账号/配置/凭据，不访问真实端口或外网。
"""
from __future__ import annotations

import json
import os
import tempfile
import time
import unittest

from core import account_probe, product_status
from core.muse_accounts import (
    MuseKeepaliveTracker,
    default_keepalive_persist_path,
)

NOW = 1_900_000_000
FAKE_COOKIE = "hatch_sess=should-never-persist"


def _healthy(aid: str, label: str, **extra):
    row = {
        "id": aid,
        "label": label,
        "enabled": True,
        "ok": True,
        "essential_ok": True,
        "cookie_count": 4,
        "expires_at": NOW + 10 * 86400,
        "last_keepalive": NOW - 1200,
        "checked_at": NOW - 1200,
        "note": "会话有效 · 自动保活",
    }
    row.update(extra)
    return row


class MuseKeepalivePersistTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="pg_muse_p0_")
        self.addCleanup(self.tmp.cleanup)
        self.path = default_keepalive_persist_path(self.tmp.name)

    def test_restart_restores_warn_and_err_but_drops_busy(self) -> None:
        tracker = MuseKeepaliveTracker(persist_path=self.path)
        tracker.record("acc_a", NOW - 30, "warn")
        tracker.record("acc_b", NOW - 20, "err")
        tracker.record("acc_c", NOW - 10, "busy")
        tracker.record("acc_d", NOW - 5, "ok")

        with open(self.path, encoding="utf-8") as handle:
            dumped = json.loads(handle.read())
        self.assertEqual(dumped["version"], 1)
        self.assertEqual(set(dumped["accounts"]), {"acc_a", "acc_b", "acc_d"})
        self.assertNotIn("busy", json.dumps(dumped))
        self.assertNotIn(FAKE_COOKIE, json.dumps(dumped))
        for rec in dumped["accounts"].values():
            self.assertEqual(set(rec), {"at", "status"})

        restored = MuseKeepaliveTracker(persist_path=self.path)
        self.assertEqual(restored.get("acc_a"), (NOW - 30, "warn"))
        self.assertEqual(restored.get("acc_b"), (NOW - 20, "err"))
        self.assertIsNone(restored.get("acc_c"))
        self.assertEqual(restored.get("acc_d"), (NOW - 5, "ok"))

        tracker.record("acc_a", NOW, "busy")
        self.assertEqual(tracker.get("acc_a"), (NOW, "busy"))
        after_busy = MuseKeepaliveTracker(persist_path=self.path)
        self.assertEqual(after_busy.get("acc_a"), (NOW - 30, "warn"))

    def test_persist_file_with_injected_busy_is_cleared_on_load(self) -> None:
        os.makedirs(os.path.dirname(self.path), exist_ok=True)
        with open(self.path, "w", encoding="utf-8") as handle:
            json.dump(
                {
                    "version": 1,
                    "accounts": {
                        "acc_a": {"at": NOW, "status": "busy", "cookie": FAKE_COOKIE},
                        "acc_b": {"at": NOW - 8, "status": "warn"},
                    },
                },
                handle,
            )
        tracker = MuseKeepaliveTracker(persist_path=self.path)
        self.assertIsNone(tracker.get("acc_a"))
        self.assertEqual(tracker.get("acc_b"), (NOW - 8, "warn"))
        with open(self.path, encoding="utf-8") as handle:
            dumped = json.loads(handle.read())
        self.assertNotIn("acc_a", dumped["accounts"])
        self.assertNotIn("cookie", json.dumps(dumped))
        self.assertNotIn(FAKE_COOKIE, json.dumps(dumped))

    def test_deleted_account_is_pruned_and_peer_isolated(self) -> None:
        tracker = MuseKeepaliveTracker(persist_path=self.path)
        tracker.record("acc_a", NOW - 40, "warn")
        tracker.record("acc_b", NOW - 15, "err")
        tracker.prune({"acc_b"})
        self.assertIsNone(tracker.get("acc_a"))
        self.assertEqual(tracker.get("acc_b"), (NOW - 15, "err"))

        restored = MuseKeepaliveTracker(persist_path=self.path)
        self.assertIsNone(restored.get("acc_a"))
        self.assertEqual(restored.get("acc_b"), (NOW - 15, "err"))

        restored.pop("acc_b")
        again = MuseKeepaliveTracker(persist_path=self.path)
        self.assertIsNone(again.get("acc_b"))

    def test_success_after_failure_resets_persisted_status(self) -> None:
        tracker = MuseKeepaliveTracker(persist_path=self.path)
        tracker.record("acc_a", NOW - 50, "warn")
        tracker.record("acc_a", NOW - 1, "ok")
        restored = MuseKeepaliveTracker(persist_path=self.path)
        self.assertEqual(restored.get("acc_a"), (NOW - 1, "ok"))


class MuseKeepaliveStatusUnifyTests(unittest.TestCase):
    def test_homepage_and_hosting_distinguish_health_transient_and_reauth(self) -> None:
        healthy = _healthy("acc_ok", "健康号")
        transient = _healthy(
            "acc_net",
            "网络号",
            note=f"保活未确认（保留账号状态）: timeout {FAKE_COOKIE}",
            checked_at=NOW - 10,
        )
        reauth = _healthy(
            "acc_auth",
            "失效号",
            ok=False,
            note="保活认证失败: expired",
            checked_at=NOW - 10,
        )
        summary = account_probe.summarize_muse_accounts(
            [healthy, transient, reauth],
            workspace_dir="",
            now=NOW,
        )
        by_id = summary["per_account"]
        self.assertEqual(by_id["acc_ok"]["state"], "ok")
        self.assertFalse(by_id["acc_ok"]["needs_reauth"])
        self.assertFalse(by_id["acc_ok"]["transient_failure"])

        self.assertEqual(by_id["acc_net"]["state"], "ok")
        self.assertTrue(by_id["acc_net"]["usable"])
        self.assertTrue(by_id["acc_net"]["transient_failure"])
        self.assertFalse(by_id["acc_net"]["needs_reauth"])
        self.assertEqual(by_id["acc_net"]["last_keepalive_status"], "warn")
        self.assertEqual(by_id["acc_net"]["keepalive_kind"], "transient")
        self.assertEqual(by_id["acc_net"]["last_keepalive_at"], NOW - 1200)

        self.assertEqual(by_id["acc_auth"]["state"], "err")
        self.assertTrue(by_id["acc_auth"]["needs_reauth"])
        self.assertFalse(by_id["acc_auth"]["transient_failure"])
        self.assertEqual(by_id["acc_auth"]["keepalive_kind"], "reauth")
        self.assertIn("保活未确认", summary["detail"])
        self.assertIn("需重新授权", summary["detail"])
        self.assertNotIn(FAKE_COOKIE, json.dumps(summary, ensure_ascii=False))

        judged_net = product_status.judge_account("muse2api", transient, service={"running": True}, now=NOW)
        judged_auth = product_status.judge_account("muse2api", reauth, service={"running": True}, now=NOW)
        self.assertTrue(judged_net["callable"])
        self.assertIn("keepalive_unconfirmed", judged_net["alerts"])
        self.assertNotIn("needs_reauth", judged_net["alerts"])
        self.assertFalse(judged_auth["callable"])
        self.assertIn("needs_reauth", judged_auth["alerts"])

    def test_homepage_reads_persisted_tracker_without_credentials(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="pg_muse_p0_home_")
        self.addCleanup(tmp.cleanup)
        path = default_keepalive_persist_path(tmp.name)
        tracker = MuseKeepaliveTracker(persist_path=path)
        tracker.record("acc_net", NOW - 12, "warn")
        tracker.record("acc_auth", NOW - 11, "err")

        summary = account_probe.summarize_muse_accounts(
            [
                _healthy("acc_net", "网络号"),
                _healthy("acc_auth", "失效号", ok=False),
            ],
            workspace_dir=tmp.name,
            now=NOW,
        )
        self.assertTrue(summary["per_account"]["acc_net"]["transient_failure"])
        self.assertTrue(summary["per_account"]["acc_auth"]["needs_reauth"])
        with open(path, encoding="utf-8") as handle:
            dumped = handle.read()
        self.assertNotIn("cookie", dumped.lower())
        self.assertNotIn("token", dumped.lower())


if __name__ == "__main__":
    unittest.main()
