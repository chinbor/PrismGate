from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from tests.integration import aistudio_candidate as candidate


class CandidatePackage(unittest.TestCase):
    def test_verify_before_starting(self):
        with tempfile.TemporaryDirectory() as tmp:
            exe = Path(tmp) / "build.exe"
            archive = Path(tmp) / "bundle.zip"
            with zipfile.ZipFile(archive, "w") as z:
                z.writestr("gateways/AIStudio2API/aistudio2api.exe", b"candidate")
            with patch.object(candidate, "probe") as probe:
                exe.write_bytes(b"different")
                with self.assertRaises(ValueError):
                    candidate.check_zip(archive, exe)
                probe.assert_not_called()
                exe.write_bytes(b"candidate")
                candidate.check_zip(archive, exe)
                probe.assert_called_once()
                self.assertFalse(probe.call_args.args[0].exists())
