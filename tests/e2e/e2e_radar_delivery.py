import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

from scripts import radar_daily as daily


class DeliveryCLI(unittest.TestCase):
    def test_chat_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            snap = root / "source.json"
            snap.write_text(json.dumps(dict(self_repo="a/b", upstreams=[], social=[],
                                             self={"issues": [], "prs": []})))
            cmd = [sys.executable, "-m", "scripts.radar_daily", "--test-dir", tmp, "--snapshot", str(snap)]
            ticket = json.loads(subprocess.check_output(cmd, cwd=daily.ROOT))
            for label in ("可自动处理", "需要你判断"):
                self.assertIn(label, ticket["instructions"])
            db = root / "radar-daily.sqlite3"
            daily.expect_message(db, ticket["owner"], "active")
            body = "## " + ticket["day"] + " 每日迭代清单\n独有内容绝不落盘"
            def show(args, **kwargs):
                data = {"thread":{"threadId":"target"},
                        "messages":[{"role":"assistant","runId":"active","text":body}]}
                return subprocess.CompletedProcess(args, 0, stdout=json.dumps(data))
            self.assertEqual(daily.reconcile(db, ticket["day"], "target", "cli", time.time(), show), "done")
            self.assertEqual(json.loads(subprocess.check_output(cmd, cwd=daily.ROOT))["status"], "done")
            for path in root.iterdir():
                self.assertNotIn("独有内容绝不落盘".encode(), path.read_bytes())
            self.assertFalse(list(root.glob("radar-offline*")))
