from contextlib import closing
import sqlite3
import unittest

from core.grok_billing import blocked_build_accounts, apply_build_status


class BillingTests(unittest.TestCase):
    def test_latest_decisive_event_for_each_build_account(self):
        with closing(sqlite3.connect(":memory:")) as db:
            self.assertEqual(blocked_build_accounts(db), set())
            db.executescript("""
                CREATE TABLE request_audits(id INTEGER PRIMARY KEY,account_id,provider,status_code,error_code);
                INSERT INTO request_audits VALUES
                (1,1,'grok_build',402,''),(2,2,'grok_web',402,''),
                (3,1,'grok_build',503,''),(4,3,'grok_build',503,'upstream_payment_required'),
                (5,3,'grok_build',200,'');
            """)
            self.assertEqual(blocked_build_accounts(db), {1})
            db.execute("INSERT INTO request_audits VALUES(6,1,'grok_build',200,'')")
            self.assertFalse(blocked_build_accounts(db))

    def test_preserves_web_and_other_build_accounts(self):
        rows = [dict(web_ready=True, build_ready=True, build_id=i) for i in ("12", "13")]
        apply_build_status({12}, rows)
        self.assertTrue(rows[0]["web_ready"])
        self.assertFalse(rows[0]["build_ready"])
        self.assertIn("402", rows[0]["build_quota"])
        self.assertTrue(rows[1]["build_ready"])
