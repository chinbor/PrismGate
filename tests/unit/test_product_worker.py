import importlib.util
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from core import v1_gateway


class ProductWorkerTests(unittest.TestCase):
    def setUp(self):
        home = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, PRISMGATE_NEXT_HOME=home))
        self.enterContext(patch.object(v1_gateway, "_TASK_DB_PATH", str(Path(home) / "archive.db")))
        source = Path(__file__).resolve().parents[2] / "desktop/worker.py"
        spec = importlib.util.spec_from_file_location("product_worker", source)
        self.worker = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.worker)
        self.google = Mock()
        self.worker.client = lambda family: self.google
        self.worker.grok_client = lambda: self.google
        self.aid = "sample@example.invalid"
        self.google.list_state.return_value = {"accounts": [
            {"email": self.aid, "gateways": {
                "flow2api": {"enabled": True}, "gemini2api": {"enabled": False},
            }},
        ]}
        self.google.sync_account.return_value = (True, "")
        self.google.upsert_account.return_value = (True, "")
        self.google.open_login_browser.return_value = (True, "")

    def test_scope_and_sync(self):
        self.assertFalse(self.worker.accounts("gemini2api", "accounts", {}))
        with self.assertRaises(ValueError):
            self.worker.accounts("gemini2api", "sync", {"id": self.aid})
        self.worker.accounts("flow2api", "sync", {"id": self.aid})
        self.google.sync_account.assert_called_once_with(self.aid, only_targets={"flow2api"})

    def test_new_identity_enables_only_selected_plugin(self):
        self.google.list_emails.return_value = []
        self.worker.accounts("flow2api", "login", {"id": self.aid, "add": True})
        flags = self.google.upsert_account.call_args.args[0]
        self.assertEqual({k for k in flags if flags[k] and k != "email"}, {"sync_flow2api"})
        self.assertEqual(len(flags), 6)

    def test_link_does_not_clear_existing_products(self):
        self.google.list_emails.return_value = [self.aid]
        self.worker.accounts("flow2api", "login", {"id": self.aid, "add": True})
        self.google.upsert_account.assert_called_once_with({"email": self.aid, "sync_flow2api": True})

    def test_raw_credentials_never_leave_product(self):
        self.google.dispatch.return_value = {"ok": True, "accounts": [{"id": "sample", "cookie": "hidden"}]}
        for product in ("grok2api", "muse2api"):
            item, = self.worker.accounts(product, "accounts", {})
            self.assertEqual(set(item), {"id", "label", "enabled", "status"})

    def test_remove_google_account_unlinks_only_selected_plugin(self):
        self.assertTrue(self.worker.accounts("flow2api", "removeAccount", {"id": self.aid}))
        self.google.upsert_account.assert_called_once_with({"email": self.aid, "sync_flow2api": False})

    def test_grok_and_muse_toggle_and_remove(self):
        self.google.dispatch.return_value = {"ok": True}
        self.assertTrue(self.worker.accounts("grok2api", "toggleAccount", {"id": "g1", "enabled": False}))
        self.google.dispatch.assert_called_with("toggle", {"id": "g1", "enabled": False})
        self.assertTrue(self.worker.accounts("muse2api", "toggleAccount", {"id": "m1", "enabled": True}))
        self.google.dispatch.assert_called_with("enable", {"id": "m1", "enabled": True})
        self.assertTrue(self.worker.accounts("grok2api", "removeAccount", {"id": "g1"}))
        self.google.dispatch.assert_called_with("delete", {"id": "g1"})
        self.assertTrue(self.worker.accounts("muse2api", "removeAccount", {"id": "m1"}))
        self.google.dispatch.assert_called_with("delete", {"id": "m1"})

    def test_status_includes_account_summary_and_dynamic_manifests(self):
        self.assertEqual(len(self.worker.MANIFESTS), 8)
        self.assertIn("flow2api", self.worker.GOOGLE)
        self.assertEqual(self.worker.SERVICE_DRIVER["colab"], "colab")
        self.assertEqual(self.worker.SERVICE_DRIVER["grok2api"], "grok")
        self.assertEqual(self.worker.SERVICE_DRIVER["muse2api"], "muse")
        summary = self.worker._summarize_account_list([
            {"id": "a", "enabled": True, "status": "ok"},
            {"id": "b", "enabled": True, "status": "warn"},
        ])
        self.assertEqual(summary["state"], "warn")
        self.assertEqual(summary["ready"], 1)
        self.assertEqual(summary["warn"], 1)
