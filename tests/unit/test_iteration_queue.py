import tempfile
import unittest
from pathlib import Path

from scripts import iteration as it
from tests.unit.test_iteration_gate import HEAD, evidence


class Queue(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.now = 1800000000
        self.items = {"issues/1": {"fingerprint": "one", "state": "pending"}}

    def test_budget_expiry_and_duplicate(self):
        for attempt in range(3):
            with it.transaction(self.root) as db:
                it.ingest(db, self.items, self.now)
                ticket = it.claim(db, self.now)
                self.assertEqual(ticket["attempts"], attempt+1)
                self.assertEqual(it.claim(db, self.now)["status"], "idle")
            self.now += it.LEASE
        with it.transaction(self.root) as db:
            self.assertIsNone(it.available(db, self.now))
            self.assertEqual(it.summary(db, self.now)["jobs"][0]["state"], "blocked")

    def test_gate_is_required_and_bound_to_sha(self):
        with it.transaction(self.root) as db:
            it.ingest(db, self.items, self.now)
            owner = it.claim(db, self.now)["owner"]
            def move(action, **kw):
                return it.advance(db, self.now, owner, action, **kw)
            move("ci", pr=123, head=HEAD)
            with self.assertRaises(ValueError):
                move("merged", head=HEAD)
            with self.assertRaises(ValueError):
                move("approved", head="b"*40, proof=evidence())
            move("approved", head=HEAD, proof=evidence())
            self.assertEqual(it.resume(db,123,self.now)["state"],"approved")
            with self.assertRaises(ValueError):
                it.resume(db,123,self.now+86400)
            move("merged", head=HEAD)
            it.ingest(db, self.items, self.now)
            self.assertIsNone(it.available(db, self.now))

    def test_reservations_and_quota(self):
        with it.transaction(self.root) as db:
            it.ingest(db, dict.fromkeys(["upstream/muse2api", "social/abc"], self.items["issues/1"]), self.now)
            self.assertIsNone(it.available(db, self.now))
            it.ingest(db, dict.fromkeys(["issues/"+str(i) for i in range(4)], self.items["issues/1"]), self.now)
            for _ in range(3):
                it.advance(db, self.now, it.claim(db, self.now)["owner"], "dismissed")
            self.assertIsNone(it.available(db, self.now))
            self.assertIsNotNone(it.available(db, self.now+86400))

    def test_stale_ci_and_duplicate_pr(self):
        with it.transaction(self.root) as db:
            it.ingest(db, dict.fromkeys(["issues/1","issues/2"], self.items["issues/1"]), self.now)
            owner = it.claim(db, self.now)["owner"]
            it.advance(db,self.now,owner,"ci",pr=5,head=HEAD)
            with self.assertRaises(ValueError):
                it.advance(db,self.now,it.claim(db,self.now)["owner"],"ci",pr=5,head=HEAD)
            with self.assertRaises(ValueError):
                it.advance(db,self.now+86400,owner,"approved",proof=evidence(),head=HEAD)
            self.items["issues/1"]["state"]="verify"
            it.ingest(db,self.items,self.now)
            self.assertEqual(it.summary(db,self.now)["jobs"][0]["state"],"decision")
