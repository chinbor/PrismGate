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
