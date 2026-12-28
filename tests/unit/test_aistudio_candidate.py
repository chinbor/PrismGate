import io
import unittest
import zipfile

from tests.integration.aistudio_candidate import packaged_exe


class CandidateEntry(unittest.TestCase):
    def test_only_one_gateway_binary(self):
        with zipfile.ZipFile(io.BytesIO(), "w") as archive:
            with self.assertRaises(ValueError):
                packaged_exe(archive)
            path = "gateways/AIStudio2API/aistudio2api.exe"
            archive.writestr(path, b"MZ")
            self.assertEqual(packaged_exe(archive).filename, path)
            archive.writestr(path.lower(), b"other")
            with self.assertRaises(ValueError):
                packaged_exe(archive)
