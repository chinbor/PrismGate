import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from scripts import iteration_deploy as deploy


class CandidateDelivery(unittest.TestCase):
    def test_only_healthy_candidate_is_promoted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "store"
            path = Path(tmp) / "sample.zip"
            with patch.object(deploy.windows_archive, "verify") as verify, \
                    patch.object(deploy.windows_archive, "first_boot",
                                 side_effect=[None, RuntimeError("health")]) as boot:
                with zipfile.ZipFile(path, "w") as z:
                    z.writestr("PrismGate.exe", b"MZ-healthy")
                old = deploy.deploy(path, deploy.digest(path), root)
                with zipfile.ZipFile(path, "w") as z:
                    z.writestr("PrismGate.exe", b"MZ-failed")
                with self.assertRaisesRegex(RuntimeError, "health"):
                    deploy.deploy(path, deploy.digest(path), root)
                self.assertEqual(verify.call_count, 2)
                self.assertEqual(boot.call_count, 2)
                self.assertEqual(json.loads((root / "current.json").read_bytes()), old)
                self.assertEqual(deploy.digest(root / old["archive"]), old["sha256"])
                self.assertFalse((root / (deploy.digest(path) + ".zip")).exists())
                self.assertFalse(list(root.glob("candidate-*")))
