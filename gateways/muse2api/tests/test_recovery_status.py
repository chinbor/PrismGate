# -*- coding: utf-8 -*-
"""真实 muse2api 代码：处理中账户绑定、只读状态、重启中断文案。临时目录，不启动浏览器。"""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOME = tempfile.mkdtemp(prefix="muse-recovery-v2-home-")
PROFILE = tempfile.mkdtemp(prefix="muse-recovery-v2-profile-")
os.environ["MUSE2API_HOME"] = HOME
os.environ["MUSE2API_PROFILE_ROOT"] = PROFILE
os.environ["MUSE2API_KEY"] = "test-only-recovery"
os.environ["MUSE2API_HOST"] = "127.0.0.1"
os.environ["MUSE2API_PORT"] = "0"
os.environ["MUSE2API_CDP_PORT"] = "0"
sys.path.insert(0, str(ROOT))

import app  # noqa: E402
from generation_timing import TaskTiming  # noqa: E402
from instance_identity import load_or_create_instance_id, reset_instance_id_cache  # noqa: E402


class RecoveryStatusV2Tests(unittest.TestCase):
    def setUp(self) -> None:
        reset_instance_id_cache()

    def test_healthz_returns_instance_without_auth(self):
        body = app.healthz()
        self.assertEqual(body.get("status"), "ok")
        self.assertTrue(body.get("readonly_status"))
        self.assertRegex(str(body.get("instance_id") or ""), r"^[a-f0-9]{32}$")
        dumped = str(body).lower()
        self.assertNotIn("cookie", dumped)
        self.assertNotIn("api_key", dumped)

    def test_processing_exposes_account_only_after_selection(self):
        task = app.store.create_task("video", "rain")
        app.store.update_task(task["id"], status="processing", progress=15)
        before = app.get_video(task["id"], None)
        before_status = app.get_video_status(task["id"], None)
        self.assertFalse(before.get("account"))
        self.assertEqual(before_status.get("account"), "")
        timing = TaskTiming(app.store, task["id"])
        timing.account("accounitaaaa", 1)
        after = app.get_video(task["id"], None)
        after_status = app.get_video_status(task["id"], None)
        self.assertEqual(after.get("account"), "accounitaaaa")
        self.assertEqual(after_status.get("account"), "accounitaaaa")
        self.assertEqual(after_status.get("instance_id"), load_or_create_instance_id(app.CFG.data_dir))
        self.assertTrue(after_status.get("readonly"))
        self.assertNotIn("cookie", str(after_status).lower())

    def test_status_route_still_requires_auth(self):
        status_route = next(
            route for route in app.app.routes if getattr(route, "path", "") == "/v1/videos/{task_id}/status"
        )
        dependant = getattr(status_route, "dependant", None)
        dep_names = [getattr(dep.call, "__name__", "") for dep in (dependant.dependencies if dependant else [])]
        self.assertIn("auth", dep_names)

    def test_startup_restart_message_does_not_ask_resubmit(self):
        source = (ROOT / "app.py").read_text(encoding="utf-8")
        self.assertIn("服务重启中断了任务，上游结果未知", source)
        self.assertNotIn("服务重启中断了任务，请重新提交", source)


if __name__ == "__main__":
    unittest.main()
