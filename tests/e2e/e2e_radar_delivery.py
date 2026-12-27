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
