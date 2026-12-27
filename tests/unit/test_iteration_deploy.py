from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from scripts import iteration_deploy as deploy


class CandidateTests(unittest.TestCase):
    def test_unsafe_zip(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "sample.zip"
            for name in ("../outside", r"a\..\outside", "/root", "x:stream", "x/NUL.dat",
                         "x./f", "prismgate.exe", "symlink"):
                with self.subTest(name=name):
                    with zipfile.ZipFile(path, "w") as z:
                        z.writestr("PrismGate.exe", b"MZ")
                        item = zipfile.ZipInfo(name)
                        if name == "symlink":
                            item.external_attr = stat.S_IFLNK << 16
                        z.writestr(item, b"x")
                    with self.assertRaises(ValueError):
                        deploy.check_entries(path)

    def test_digest_checked_before_extraction(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(deploy.windows_archive, "first_boot") as boot:
            path = Path(tmp) / "sample.zip"
            path.write_bytes(b"invalid")
            with self.assertRaisesRegex(ValueError, "SHA256"):
                deploy.deploy(path, "0" * 64, Path(tmp) / "store")
            boot.assert_not_called()
