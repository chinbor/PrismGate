from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from contextlib import closing

from tests.unit import test_grok_accounts as fixtures


class BuildBillingEndToEnd(unittest.TestCase):
    def test_login_list_and_recover(self):
        cls = fixtures.GrokAccountsTests
        cls.setUpClass()
        self.addCleanup(cls.tearDownClass)
        case = cls()
        self.addCleanup(case.doCleanups)
        case.setUp()
        self.addCleanup(case.tearDown)
        case._login()
        rows = fixtures._FakeAdminHandler.accounts
        rows[0]["linkedAccounts"] = [{"id": "22", "provider": "grok_build"}]
        rows[1]["linkedAccounts"] = [{"id": "11", "provider": "grok_web"}]
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "backend.db")
            with closing(sqlite3.connect(path)) as db, patch("core.grok_adapter.grok_db_path", return_value=path):
                db.executescript("""
                    CREATE TABLE account_quota_windows(account_id,mode,remaining,total);
                    CREATE TABLE account_billing_snapshots(account_id,plan_name,plan_code,credit_usage_percent);
                    INSERT INTO account_billing_snapshots VALUES(22,'','',38);
                    CREATE TABLE request_audits(id INTEGER PRIMARY KEY,account_id,provider,status_code,error_code);
                    INSERT INTO request_audits VALUES(1,22,'grok_build',402,'upstream_payment_required');
                """)
                row = case.client.dispatch("list", {})["accounts"][0]
                self.assertTrue(row["web_ready"])
                self.assertFalse(row["build_ready"])
                self.assertIn("402", row["build_quota"])
                db.execute("INSERT INTO request_audits VALUES(2,22,'grok_build',200,'')")
                db.commit()
                self.assertTrue(case.client.dispatch("list", {})["accounts"][0]["build_ready"])
