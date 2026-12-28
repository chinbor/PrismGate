from pathlib import Path
import datetime as dt
import json
import tempfile
import unittest
from unittest.mock import Mock

from scripts import radar_windows as win, radar_daily as daily


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.now = dt.datetime(2026, 12, 27, 12, 25, tzinfo=win.TAIPEI).timestamp()
        self.run_cli = Mock()
        self.info = dict(threadId="target", archived=False, pendingRequestCount=0, activeRunId=None)

    def call(self, offset=0):
        self.run_cli.return_value.stdout = json.dumps({"thread": self.info}).encode()
        return win.dispatch(self.root, "target", "t3", self.now + offset, self.run_cli)

    def test_login_and_lease(self):
        self.assertEqual(self.call(-1), "early")
        db = self.root / "radar-daily.sqlite3"
        ticket = daily.reserve(db, self.now)
        self.assertEqual(self.call(), "busy")
        self.run_cli.assert_not_called()
        self.assertEqual(self.call(win.LEASE), "sent")
        self.assertIn(b"scripts.radar_daily", self.run_cli.call_args.kwargs["input"])
        self.assertEqual(self.call(win.LEASE + 1), "queued")
        self.assertEqual(self.call(win.LEASE * 2), "sent")

    def test_do_not_answer_user_questions_or_interrupt(self):
        for key, value in [("pendingRequestCount", 1), ("activeRunId", "running"),
                           ("archived", True), ("threadId", "other")]:
            with self.subTest(key=key):
                self.info[key] = value
                self.assertEqual(self.call(), "occupied")
                self.info[key] = dict(threadId="target", archived=False, pendingRequestCount=0, activeRunId=None)[key]
        self.assertEqual(self.run_cli.call_count, 4)

    def test_offline_snapshot_once_and_reconnect(self):
        self.run_cli.side_effect = [OSError(), Mock(stdout=b'{"items":[]}'), OSError()]
        self.assertEqual(self.call(), "offline")
        self.assertEqual(self.call(60), "offline")
        self.assertEqual(json.loads(next(self.root.glob("radar-offline*")).read_bytes()), {"items":[]})
        self.assertFalse((self.root / "radar-daily.sqlite3").exists())
        self.run_cli.side_effect = None
        self.assertEqual(self.call(120), "sent")

    def test_invalid_dispatcher_stops_before_delivery(self):
        from unittest.mock import patch
        import contextlib
        import io
        with patch("sys.argv", ["radar", "mcp:" + "a"*36, "--dispatcher", "bad"]), \
             patch.object(win, "dispatch") as send, contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                win.main()
            send.assert_not_called()
