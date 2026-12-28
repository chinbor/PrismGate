import tempfile
import unittest
from pathlib import Path

from core import api_keys


class Batch6PlatformTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db_path = str(self.tmp / "v1-tasks.db")

    def test_multi_api_key_lifecycle_and_no_plaintext_storage(self):
        created = api_keys.create_key(self.db_path, name="PrismCanvas", client_id="prismcanvas")
        raw = created["api_key"]
        self.assertTrue(raw.startswith("pgk-"))

        listed = api_keys.list_keys(self.db_path)
        self.assertEqual(len(listed), 1)
        self.assertNotIn("api_key", listed[0])
        self.assertNotIn("key_hash", listed[0])
        self.assertEqual(listed[0]["client_id"], "prismcanvas")

        verified = api_keys.verify_key(self.db_path, raw)
        self.assertIsNotNone(verified)
        self.assertEqual(verified["id"], created["id"])
        self.assertIsNone(api_keys.verify_key(self.db_path, "pgk-invalid"))

        self.assertTrue(api_keys.revoke_key(self.db_path, created["id"]))
        self.assertIsNone(api_keys.verify_key(self.db_path, raw))
        self.assertFalse(api_keys.revoke_key(self.db_path, created["id"]))
