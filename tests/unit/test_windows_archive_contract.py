"""Windows 成品 ZIP 必须校验 FlowMusic 生成模板和 MCP 导入闭包，不得只按路径放行。"""
from __future__ import annotations

import io
import unittest
import zipfile
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from scripts.windows_portable_bundle import (
    FLOWMUSIC_ENV_EXAMPLE_RELATIVE,
    FLOWMUSIC_ENV_RELATIVE,
    MCP_IMPORT_FILES,
    expected_generated_flowmusic_env,
)
from tests.e2e.windows_archive import inspect_archive_members

ROOT = Path(__file__).resolve().parents[2]
SENTINEL = "PRISM_SENTINEL_DO_NOT_PACK"


def _zip_with(members: dict[str, bytes]) -> zipfile.ZipFile:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as zf:
        for name, payload in members.items():
            zf.writestr(name, payload)
    buffer.seek(0)
    return zipfile.ZipFile(buffer, "r")


def _base_members() -> dict[str, bytes]:
    generated = expected_generated_flowmusic_env()
    members = {
        FLOWMUSIC_ENV_RELATIVE: generated,
        FLOWMUSIC_ENV_EXAMPLE_RELATIVE: generated,
        "mcp_server.py": (ROOT / "mcp_server.py").read_bytes(),
        "core/__init__.py": (ROOT / "core/__init__.py").read_bytes(),
        "core/v1_http_security.py": (ROOT / "core/v1_http_security.py").read_bytes(),
    }
    return members


class WindowsArchiveContractTests(unittest.TestCase):
    def test_generated_template_and_mcp_closure_are_accepted(self):
        with _zip_with(_base_members()) as archive:
            inspect_archive_members(archive)

    def test_path_only_env_allowance_is_not_enough(self):
        members = _base_members()
        members[FLOWMUSIC_ENV_RELATIVE] = members[FLOWMUSIC_ENV_RELATIVE] + (
            b"FLOWMUSIC_INITIAL_REFRESH_TOKEN=" + SENTINEL.encode("ascii") + b"\r\n"
        )
        stdout = io.StringIO()
        stderr = io.StringIO()
        with _zip_with(members) as archive:
            with redirect_stdout(stdout), redirect_stderr(stderr):
                with self.assertRaisesRegex(ValueError, "FlowMusic2API env template mismatch"):
                    inspect_archive_members(archive)
        self.assertNotIn(SENTINEL, stdout.getvalue())
        self.assertNotIn(SENTINEL, stderr.getvalue())

    def test_rejects_bom_lf_root_other_duplicate_and_abnormal_env_paths(self):
        generated = expected_generated_flowmusic_env()
        cases = {
            "bom": {**_base_members(), FLOWMUSIC_ENV_RELATIVE: b"\xef\xbb\xbf" + generated},
            "lf": {**_base_members(), FLOWMUSIC_ENV_RELATIVE: generated.replace(b"\r\n", b"\n")},
            "root": {**_base_members(), ".env": generated},
            "other": {**_base_members(), "gateways/muse2api/.env": generated},
            "case": {**_base_members(), "gateways/flowmusic2api/.env": generated},
        }
        for label, members in cases.items():
            with self.subTest(label=label):
                with _zip_with(members) as archive:
                    with self.assertRaises(ValueError):
                        inspect_archive_members(archive)

        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as zf:
            for name, payload in _base_members().items():
                zf.writestr(name, payload)
            zf.writestr(FLOWMUSIC_ENV_RELATIVE, generated)
        buffer.seek(0)
        with zipfile.ZipFile(buffer, "r") as archive:
            with self.assertRaisesRegex(ValueError, "Duplicate archive path"):
                inspect_archive_members(archive)

        members = _base_members()
        members["gateways/FlowMusic2API/../.env"] = generated
        with _zip_with(members) as archive:
            with self.assertRaisesRegex(ValueError, "Unexpected archive path"):
                inspect_archive_members(archive)

        members = _base_members()
        members["gateways\\muse2api\\.env"] = generated
        with _zip_with(members) as archive:
            with self.assertRaises(ValueError):
                inspect_archive_members(archive)

        raw = io.BytesIO()
        with zipfile.ZipFile(raw, "w") as zf:
            for name, payload in _base_members().items():
                zf.writestr(name, payload)
            zf.writestr("gateways/FlowMusic2API/extra.env", b"placeholder\n")
        patched = raw.getvalue().replace(
            b"gateways/FlowMusic2API/extra.env",
            b"gateways\\FlowMusic2API\\extra.env",
        )
        with zipfile.ZipFile(io.BytesIO(patched), "r") as archive:
            names = [info.orig_filename for info in archive.infolist()]
            self.assertIn("gateways\\FlowMusic2API\\extra.env", names)
            with self.assertRaisesRegex(ValueError, "Unexpected archive path"):
                inspect_archive_members(archive)

    def test_missing_mcp_dependency_is_rejected(self):
        members = _base_members()
        del members["core/v1_http_security.py"]
        with _zip_with(members) as archive:
            with self.assertRaisesRegex(ValueError, "missing MCP import files"):
                inspect_archive_members(archive)
        for relative in MCP_IMPORT_FILES:
            self.assertTrue((ROOT / relative).is_file(), relative)

    def test_existing_runtime_secret_suffixes_still_rejected(self):
        members = _base_members()
        members["data/app.db"] = b"sqlite"
        with _zip_with(members) as archive:
            with self.assertRaisesRegex(ValueError, "Unexpected runtime data"):
                inspect_archive_members(archive)
        members = _base_members()
        members["secret.key"] = b"nope"
        with _zip_with(members) as archive:
            with self.assertRaisesRegex(ValueError, "Unexpected runtime data"):
                inspect_archive_members(archive)


if __name__ == "__main__":
    unittest.main()
