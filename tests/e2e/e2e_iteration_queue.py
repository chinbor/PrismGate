import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from scripts import iteration as it


class Dispatch(unittest.TestCase):
    def test_history_to_worker_and_receipt(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            history = {"records": {"prs/4": {"state": "pending", "fingerprint": "a"}}}
            (root/"radar-history.json").write_text(json.dumps(history), encoding="utf-8")
            sent = []
            def cli(args, **kw):
                if args[2] == "send":
                    sent.append(kw["input"])
                info = dict(threadId="test", archived=False, activeRunId=None, pendingRequestCount=0)
                return subprocess.CompletedProcess(args, 0, stdout=json.dumps({"thread": info}))
            now = 1800000000
            self.assertEqual(it.tick(root, "test", "cli", now, cli), "dispatched")
            self.assertEqual(it.tick(root, "test", "cli", now+1, cli), "waiting")
            with it.transaction(root) as db:
                task = it.claim(db, now)
                it.advance(db, now, task["owner"], "decision", note="重大升级")
            self.assertEqual(it.tick(root, "test", "cli", now+2000, cli), "idle")
            self.assertEqual(len(sent), 1)
            self.assertIn(b"scripts.iteration claim", sent[0])
