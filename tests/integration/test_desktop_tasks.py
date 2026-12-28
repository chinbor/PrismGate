"""验证独立执行器的真实任务库、身份边界及重启读回。全程禁止向上游派发。"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


class DesktopTasks(unittest.TestCase):
    def test_worker_ownership_replay_and_restart(self):
        with tempfile.TemporaryDirectory(prefix="Prism 任务 ") as home:
            def launch():
                return subprocess.Popen(
                    [sys.executable, "-X", "utf8", "-u", "-c", """
import worker
worker.ARCHIVE = worker.HOME / 'absent.db'
worker.engine.control_queue('pause')
worker.engine._dispatch = lambda: None
worker.engine.resolve_model_candidates = lambda *a, **kw: [('flow2api','fixture',{})]
worker.serve()
"""],
                    cwd=Path(__file__).resolve().parents[2] / "desktop",
                    env={**os.environ, "NODE_ENV": "test", "PRISMGATE_NEXT_HOME": home},
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding="utf8",
                )

            def rpc(action, **args):
                proc.stdin.write(json.dumps(dict(id=1, action=action, args=args)) + "\n")
                proc.stdin.flush()
                result = json.loads(proc.stdout.readline())
                self.assertNotIn("error", result)
                return result["value"]

            def stop():
                proc.stdin.close()
                proc.stdout.close()
                try:
                    self.assertEqual(proc.wait(timeout=10), 0)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait()

            proc = launch()
            try:
                owner, other = [rpc("verify", token=rpc("issueKey", name=n)) for n in ("A", "B")]
                self.assertTrue(owner and other and owner != other)
                params = dict(kind="image", port=18998, principal=owner)
                request = dict(body={"model": "flow2api/fixture", "prompt": "offline"}, requestId="same")
                created = rpc("execute", **params, **request)
                self.assertEqual(created["status"], 200)
                task = created["body"]["id"]
                self.assertEqual(rpc("execute", **params, **request)["body"]["id"], task)
                self.assertEqual(len(rpc("tasks")), 1)
                self.assertEqual(rpc("execute", **params, task=task)["status"], 200)
                for changed in ({"principal": other}, {"kind": "video"}):
                    self.assertEqual(rpc("execute", **(params | changed), task=task)["status"], 404)
                self.assertEqual(rpc("clientUsage", principal=other, days=30)["summary"]["total"], 0)
                self.assertEqual(rpc("clientUsage", principal=owner, days=30)["summary"]["total"], 1)
                self.assertEqual(rpc("clientCancel", principal=other, task=task)["status"], 404)
                self.assertEqual(rpc("clientCancel", principal=owner, task=task)["status"], 200)
            finally:
                stop()
            proc = launch()
            try:
                self.assertEqual(rpc("execute", **params, task=task)["body"]["status"], "cancelled")
            finally:
                stop()
