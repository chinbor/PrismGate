import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock

from scripts import radar_daily as daily, radar_windows as win


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.db = self.root / "radar-daily.sqlite3"
        self.now = daily.dt.datetime(2026, 12, 27, 14, tzinfo=daily.TAIPEI).timestamp()
        self.ticket = daily.reserve(self.db, self.now)
        daily.expect_message(self.db, self.ticket["owner"], "run")
        self.text = "## 2026-12-27 每日迭代清单\r\n仅聊天正文"
        self.later = self.now + daily.LEASE
        self.cli = Mock()

    def messages(self, role, text, count=1, run="run"):
        self.cli.return_value.stdout = json.dumps({
            "thread": {"threadId": "target"},
            "messages": [{"role": role, "text": text, "runId": run}] * count})

    def check(self):
        return win.dispatch(self.root, "target", "cli", self.later, self.cli)

    def test_confirm_once_and_stay_silent(self):
        self.messages("assistant", self.text)
        self.assertEqual(self.check(), "done")
        self.assertEqual(self.check(), "done")
        self.cli.assert_called_once()
        self.assertEqual(daily.reserve(self.db, self.later)["status"], "done")

    def test_wrong_author_or_run_does_not_confirm(self):
        for role, anchor in (("user", "run"), ("assistant", "other")):
            self.messages(role, self.text, run=anchor)
            self.assertEqual(daily.reconcile(self.db, self.ticket["day"], "target", "cli", self.later, self.cli), "retry")
        self.assertEqual(daily.reserve(self.db, self.later)["status"], "busy")
        self.assertEqual(daily.reserve(self.db, self.later, retry=True)["status"], "ready")

    def test_unknown_history_never_resends(self):
        self.messages("assistant", "other", 100, "later")
        self.assertEqual(self.check(), "unconfirmed")
        self.cli.side_effect = OSError()
        self.assertEqual(self.check(), "unconfirmed")
        self.assertIsNotNone(daily.pending(self.db, self.ticket["day"]))

    def test_legacy_body_table_removed(self):
        with daily.closing(daily.sqlite3.connect(self.db)) as conn, conn:
            conn.execute("CREATE TABLE outbox(body TEXT)")
            conn.execute("INSERT INTO outbox VALUES('旧正文')")
        daily.reserve(self.db, self.now)
        with daily.closing(daily.sqlite3.connect(self.db)) as conn:
            self.assertIsNone(conn.execute("SELECT 1 FROM sqlite_master WHERE name='outbox'").fetchone())
        self.assertNotIn("旧正文".encode(), self.db.read_bytes())
