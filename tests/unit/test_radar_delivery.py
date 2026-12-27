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
        self.text = daily.stage(self.db, self.ticket["owner"], "日报正文", self.now, "run")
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

    def test_missing_delivery_reuses_body(self):
        self.messages("user", self.text, 100)
        self.assertEqual(daily.reconcile(self.db, self.ticket["day"], "target", "cli", self.later, self.cli), "retry")
        self.assertEqual(daily.reserve(self.db, self.later)["status"], "busy")
        ticket = daily.reserve(self.db, self.later, retry=True)
        self.assertEqual(ticket["status"], "resend")
        self.assertEqual(daily.stage(self.db, ticket["owner"], None, self.later), self.text)
        with self.assertRaises(ValueError):
            daily.stage(self.db, ticket["owner"], None, self.later)

    def test_unknown_history_never_resends(self):
        self.messages("assistant", "other", 100, "later")
        self.assertEqual(self.check(), "unconfirmed")
        self.cli.side_effect = OSError()
        self.assertEqual(self.check(), "unconfirmed")
        self.assertIsNotNone(daily.pending(self.db, self.ticket["day"]))

    def test_receipt_removes_only_confirmed_body(self):
        tomorrow = self.now + 86400
        other = daily.reserve(self.db, tomorrow)
        daily.stage(self.db, other["owner"], "待补发", tomorrow)
        self.messages("assistant", self.text)
        self.assertEqual(self.check(), "done")
        with daily.closing(daily.sqlite3.connect(self.db)) as conn:
            rows = conn.execute("SELECT body,confirmed FROM outbox ORDER BY day").fetchall()
        self.assertEqual(rows, [("", self.later), ("待补发", None)])
