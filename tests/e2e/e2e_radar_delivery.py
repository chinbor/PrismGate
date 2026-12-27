import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

from scripts import radar_daily as daily


class DeliveryCLI(unittest.TestCase):
    def test_prepare_and_recover_without_collecting_again(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "radar-daily.sqlite3"
            now = time.time()
            first = daily.reserve(db, now)
            cmd = [sys.executable, "-m", "scripts.radar_daily", "--test-dir", tmp]
            def invoke(*args, body=None):
                return subprocess.check_output(cmd + list(args), input=body, encoding="utf-8", cwd=daily.ROOT)
            text = invoke("--prepare", first["owner"], body="今日巡检")
            self.assertIn("今日巡检", text)
            self.assertIn("日报编号", text)
            self.assertEqual(json.loads(invoke())["status"], "busy")
            with daily.closing(daily.sqlite3.connect(db)) as conn, conn:
                conn.execute("UPDATE runs SET started=started-1900")
                conn.execute("UPDATE outbox SET attempted=attempted-1900")
            recovered = daily.reserve(db, time.time(), retry=True)
            self.assertEqual(invoke("--resend", recovered["owner"]), text)
            self.assertFalse((Path(tmp) / "radar-history.json").exists())

    def test_cli_receipt_clears_body_and_keeps_done(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "radar-daily.sqlite3"
            now = time.time()
            ticket = daily.reserve(db, now)
            cmd = [sys.executable, "-m", "scripts.radar_daily", "--test-dir", tmp]
            text = subprocess.check_output(cmd + ["--prepare", ticket["owner"]],
                                           input="待确认正文", encoding="utf-8", cwd=daily.ROOT)
            self.assertEqual(daily.pending(db, ticket["day"])[1], "待确认正文")
            def show(args, **kwargs):
                data = {"thread": {"threadId": "target"},
                        "messages": [{"role": "assistant", "text": text}]}
                return subprocess.CompletedProcess(args, 0, stdout=json.dumps(data))
            self.assertEqual(daily.reconcile(db, ticket["day"], "target", "cli", now, show), "done")
            self.assertEqual(json.loads(subprocess.check_output(cmd, cwd=daily.ROOT))["status"], "done")
            with daily.closing(daily.sqlite3.connect(db)) as conn:
                self.assertEqual(conn.execute("SELECT body FROM outbox").fetchone(), ("",))
