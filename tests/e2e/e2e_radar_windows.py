import datetime as dt
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from scripts import radar_windows as win, radar_daily as daily


class WindowsRecovery(unittest.TestCase):
    def test_late_login_send_and_duplicate(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cli = root / "fake_cli.py"
            cli.write_text("""
import json, sys
from pathlib import Path
if sys.argv[2] == "show":
    print(json.dumps(dict(thread=dict(threadId=sys.argv[3], pendingRequestCount=0,
                                      archived=False, activeRunId=None))))
else:
    assert sys.argv[2:] == ['send', 'target', '-']
    Path(__file__).with_suffix('.txt').write_bytes(sys.stdin.buffer.read())
""", encoding="utf-8")
            def run(args, **kwargs):
                return subprocess.run([sys.executable, *args], **kwargs)
            now = dt.datetime(2026, 12, 27, 13, 54, tzinfo=win.TAIPEI).timestamp()
            self.assertEqual(win.dispatch(root, "target", cli, now, run), "sent")
            self.assertIn("2026-12-27", cli.with_suffix(".txt").read_text(encoding="utf-8"))
            db = root / "radar-daily.sqlite3"
            ticket = daily.reserve(db, now)
            daily.complete(db, ticket["owner"], True)
            cli.unlink()
            self.assertEqual(win.dispatch(root, "target", cli, now + 3600, run), "done")

    def test_report_and_work_have_distinct_recipients(self):
        from unittest.mock import patch
        report = "mcp:11111111-1111-1111-1111-111111111111"
        dispatcher = "22222222-2222-2222-2222-222222222222"
        now = dt.datetime(2026, 12, 27, 14, tzinfo=win.TAIPEI).timestamp()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db = root / "radar-daily.sqlite3"
            ticket = daily.reserve(db, now)
            daily.complete(db, ticket["owner"], True)
            (root/"radar-history.json").write_text(json.dumps({"records": {
                "issues/12": {"state": "pending", "fingerprint": "signal"}}}))
            recipients = []
            def cli(command, **kwargs):
                target = command[3]
                if command[2] == "send":
                    recipients.append(target)
                info = dict(threadId=target, archived=False, pendingRequestCount=0, activeRunId=None)
                return subprocess.CompletedProcess(command, 0, stdout=json.dumps({"thread": info}))
            from scripts import iteration
            original = iteration.tick
            def tick(*args):
                return original(*args, run=cli)
            with patch.object(win, "command", return_value=tmp), patch.object(win.time, "time", return_value=now), \
                 patch.object(iteration, "tick", side_effect=tick), patch.object(win, "dispatch", wraps=win.dispatch) as dispatch, \
                 patch.object(sys, "argv", ["radar", report, "--dispatcher", dispatcher]):
                self.assertEqual(win.main(), 0)
                self.assertEqual(win.main(), 0)
                self.assertEqual(dispatch.call_args.args[1], report)
                self.assertEqual(recipients, [dispatcher])
