"""Windows 便携包必须按 Git 白名单取源，禁止项注入后立即失败。"""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

from scripts.windows_portable_bundle import (
    FLOWMUSIC_ENV_EXAMPLE_RELATIVE,
    FLOWMUSIC_ENV_RELATIVE,
    MCP_IMPORT_FILES,
    REQUIRED_STAGE_FILES,
    BundleError,
    check_stage,
    check_zip,
    copy_safe_source,
    expected_generated_flowmusic_env,
    pack_zip,
    python_gateway_allowlist,
    render_generated_flowmusic_env,
    stage_python_gateways,
    stage_tracked_roots,
)

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "windows_portable_bundle.py"
SENTINEL = "PRISM_SENTINEL_DO_NOT_PACK"


def _git(repo: Path, *args: str) -> None:
    proc = subprocess.run(
        ["git", "-C", str(repo), *args],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        raise AssertionError(proc.stderr or proc.stdout or f"git {' '.join(args)} failed")


def _write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _init_dirty_repo(repo: Path) -> None:
    repo.mkdir(parents=True, exist_ok=True)
    _git(repo, "init")
    files = {
        "config/services.json": "{}\n",
        "config/settings.example.json": "{}\n",
        "assets/logo.ico": "ico\n",
        "notebooks/demo.ipynb": "{}\n",
        "gateways/Flow2API/main.py": "print('flow')\n",
        "gateways/Flow2API/src/core/config.py": "CONFIG = 1\n",
        "gateways/Flow2API/config/setting_example.toml": "[admin]\nusername = 'admin'\n",
        "gateways/Flow2API/requirements.txt": "tomli\n",
        "gateways/Flow2API/启动网关.ps1": "# start\n",
        "gateways/Flow2API/停止网关.ps1": "# stop\n",
        "gateways/Vids2API/main.py": "print('vids')\n",
        "gateways/Vids2API/src/core/config.py": "CONFIG = 1\n",
        "gateways/Vids2API/config/setting_example.toml": "[admin]\nusername = 'admin'\n",
        "gateways/Vids2API/requirements.txt": "tomli\n",
        "gateways/Vids2API/启动网关.ps1": "# start\n",
        "gateways/Vids2API/停止网关.ps1": "# stop\n",
        "gateways/muse2api/app.py": "print('muse')\n",
        "gateways/muse2api/config.py": "CONFIG = 1\n",
        "gateways/muse2api/store.py": "STORE = 1\n",
        "gateways/muse2api/.env.example": "MUSE2API_KEY=\n",
        "gateways/muse2api/requirements.txt": "fastapi\n",
        "gateways/muse2api/启动网关.ps1": "# start\n",
        "gateways/muse2api/停止网关.ps1": "# stop\n",
        "scripts/windows_portable_bundle.py": SCRIPT.read_text(encoding="utf-8"),
        "scripts/build-windows-go-gateways.ps1": "# build\n",
        ".github/workflows/release-windows.yml": "name: Release Windows Client\n",
    }
    for relative, text in files.items():
        _write(repo / relative, text)
    _git(repo, "add", "--", *files)
    dirty = {
        "gateways/Flow2API/config/setting.toml": f"password = '{SENTINEL}'\n",
        "gateways/Vids2API/config/setting.toml": f"password = '{SENTINEL}'\n",
        "gateways/Flow2API/logs.txt": SENTINEL + "\n",
        "gateways/Flow2API/Flow模型代号抓包结论.md": SENTINEL + "\n",
        "gateways/Flow2API/tmp/cache.bin": SENTINEL + "\n",
        "gateways/muse2api/.env": f"MUSE2API_KEY={SENTINEL}\n",
        "gateways/muse2api/secret.key": SENTINEL + "\n",
        "config/settings.json": f'{{"token":"{SENTINEL}"}}\n',
        "gateways/Flow2API/__pycache__/config.cpython-312.pyc": SENTINEL + "\n",
    }
    for relative, text in dirty.items():
        _write(repo / relative, text)


class WindowsPortableBundleTests(unittest.TestCase):
    def test_allowlist_uses_tracked_templates_and_skips_runtime_secrets(self):
        allowlist = python_gateway_allowlist(ROOT)
        self.assertIn("gateways/Flow2API/config/setting_example.toml", allowlist)
        self.assertIn("gateways/Vids2API/config/setting_example.toml", allowlist)
        self.assertIn("gateways/muse2api/.env.example", allowlist)
        self.assertTrue((ROOT / ".github/workflows/release-windows.yml").is_file())
        self.assertNotIn("gateways/Flow2API/config/setting.toml", allowlist)
        self.assertNotIn("gateways/Vids2API/config/setting.toml", allowlist)
        self.assertNotIn("gateways/Flow2API/logs.txt", allowlist)
        self.assertNotIn("gateways/Flow2API/Flow模型代号抓包结论.md", allowlist)
        self.assertTrue(all("/tests/" not in item for item in allowlist))

    def test_dirty_workspace_stages_templates_without_copying_sentinels(self):
        with tempfile.TemporaryDirectory(prefix="prism-portable-dirty-") as tmp:
            repo = Path(tmp) / "repo"
            stage = Path(tmp) / "stage"
            stage.mkdir()
            _init_dirty_repo(repo)
            copied = stage_python_gateways(repo, stage)
            stage_tracked_roots(repo, stage)
            self.assertIn("gateways/Flow2API/config/setting_example.toml", copied)
            self.assertTrue((stage / "gateways/Flow2API/config/setting_example.toml").is_file())
            self.assertTrue((stage / "gateways/Vids2API/config/setting_example.toml").is_file())
            self.assertTrue((stage / "gateways/muse2api/.env.example").is_file())
            self.assertTrue((stage / "config/settings.example.json").is_file())
            leaked = []
            for path in stage.rglob("*"):
                if path.is_file() and SENTINEL in path.read_text(encoding="utf-8", errors="replace"):
                    leaked.append(str(path.relative_to(stage)))
            self.assertEqual(leaked, [])
            self.assertFalse((stage / "gateways/Flow2API/config/setting.toml").exists())
            self.assertFalse((stage / "gateways/Vids2API/config/setting.toml").exists())
            self.assertFalse((stage / "gateways/Flow2API/logs.txt").exists())
            self.assertFalse((stage / "config/settings.json").exists())
            check_stage(stage, require_release_files=False)

    def test_copy_safe_source_never_copies_then_deletes_secrets(self):
        with tempfile.TemporaryDirectory(prefix="prism-portable-src-") as tmp:
            repo = Path(tmp) / "repo"
            dest = Path(tmp) / "iso"
            _init_dirty_repo(repo)
            copied = copy_safe_source(repo, dest)
            self.assertIn("gateways/Flow2API/config/setting_example.toml", copied)
            self.assertIn(".github/workflows/release-windows.yml", copied)
            self.assertTrue((dest / ".github/workflows/release-windows.yml").is_file())
            self.assertTrue((dest / "gateways/muse2api/.env.example").is_file())
            self.assertFalse((dest / "gateways/Flow2API/config/setting.toml").exists())
            self.assertFalse((dest / "gateways/Flow2API/logs.txt").exists())
            self.assertFalse((dest / "config/settings.json").exists())
            for path in dest.rglob("*"):
                if path.is_file():
                    self.assertNotIn(SENTINEL, path.read_text(encoding="utf-8", errors="replace"))

    def test_injected_forbidden_files_fail_stage_and_zip_checks(self):
        with tempfile.TemporaryDirectory(prefix="prism-portable-inject-") as tmp:
            repo = Path(tmp) / "repo"
            stage = Path(tmp) / "stage"
            stage.mkdir()
            _init_dirty_repo(repo)
            stage_python_gateways(repo, stage)
            injected = stage / "gateways/Flow2API/config/setting.toml"
            injected.write_text(f"password = '{SENTINEL}'\n", encoding="utf-8")
            with self.assertRaisesRegex(BundleError, "setting.toml"):
                check_stage(stage, require_release_files=False)
            injected.unlink()
            logs = stage / "gateways/Flow2API/logs.txt"
            logs.write_text(SENTINEL + "\n", encoding="utf-8")
            with self.assertRaisesRegex(BundleError, "logs.txt"):
                check_stage(stage, require_release_files=False)
            logs.unlink()
            archive = Path(tmp) / "bundle.zip"
            with zipfile.ZipFile(archive, "w") as zf:
                zf.writestr("gateways/Flow2API/config/setting_example.toml", "[admin]\n")
                zf.writestr("gateways/Flow2API/config/setting.toml", SENTINEL)
            with self.assertRaisesRegex(BundleError, "setting.toml"):
                check_zip(archive, require_release_files=False)

    def test_cli_fail_stop_on_injection(self):
        with tempfile.TemporaryDirectory(prefix="prism-portable-cli-") as tmp:
            repo = Path(tmp) / "repo"
            stage = Path(tmp) / "stage"
            stage.mkdir()
            _init_dirty_repo(repo)
            stage_python_gateways(repo, stage)
            (stage / "gateways/Vids2API/config/setting.toml").write_text(SENTINEL, encoding="utf-8")
            proc = subprocess.run(
                [sys.executable, str(SCRIPT), "check-stage", "--stage", str(stage), "--python-only"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("BUNDLE_ERROR", proc.stderr)
            self.assertNotIn(SENTINEL, proc.stdout)
            self.assertNotIn(SENTINEL, proc.stderr)

    def test_pack_zip_keeps_windows_long_paths_and_detects_silent_drops(self):
        with tempfile.TemporaryDirectory(prefix="prism-portable-long-") as tmp:
            stage = Path(tmp) / "stage"
            stage.mkdir()
            (stage / "readme.txt").write_text("ok\n", encoding="utf-8")
            rel = Path(
                ("p" * 80)
                + "/runtime/python/Lib/site-packages/jedi/third_party/typeshed/stubs/"
                "oauthlib/oauthlib/oauth2/rfc6749/grant_types/"
                "resource_owner_password_credentials.pyi"
            )
            target = stage / rel
            long_file = "\\\\?\\" + str(target)
            os.makedirs("\\\\?\\" + str(target.parent), exist_ok=True)
            try:
                with open(long_file, "wb") as handle:
                    handle.write(b"long-path-sentinel\n")
                self.assertGreaterEqual(len(str(target)), 260)
                self.assertFalse(target.exists())
                archive = Path(tmp) / "bundle.zip"
                packed = pack_zip(stage, archive)
                self.assertEqual(packed, 2)
                with zipfile.ZipFile(archive) as zf:
                    names = {name.replace("\\", "/") for name in zf.namelist()}
                self.assertIn(rel.as_posix(), names)
                check_zip(archive, require_release_files=False, stage=stage)

                dropped = Path(tmp) / "dropped.zip"
                with zipfile.ZipFile(dropped, "w") as zf:
                    zf.writestr("readme.txt", "ok\n")
                check_zip(dropped, require_release_files=False)
                with self.assertRaisesRegex(BundleError, "zip-missing:"):
                    check_zip(dropped, require_release_files=False, stage=stage)
            finally:
                if os.path.exists(long_file):
                    os.remove(long_file)
                parent = "\\\\?\\" + str(target.parent)
                while parent.startswith("\\\\?\\") and os.path.isdir(parent) and parent.rstrip("\\") != ("\\\\?\\" + str(stage)):
                    try:
                        os.rmdir(parent)
                    except OSError:
                        break
                    parent = os.path.dirname(parent)

    def test_check_zip_rejects_same_name_content_change(self):
        with tempfile.TemporaryDirectory(prefix="prism-portable-hash-") as tmp:
            stage = Path(tmp) / "stage"
            stage.mkdir()
            (stage / "readme.txt").write_text("original\n", encoding="utf-8")
            archive = Path(tmp) / "bundle.zip"
            pack_zip(stage, archive)
            tampered = Path(tmp) / "tampered.zip"
            with zipfile.ZipFile(tampered, "w") as zf:
                zf.writestr("readme.txt", "TAMPERED\n")
            with self.assertRaisesRegex(BundleError, "zip-hash:readme.txt"):
                check_zip(tampered, require_release_files=False, stage=stage)

    def test_check_zip_rejects_duplicates_collisions_crc_paths_and_links(self):
        with tempfile.TemporaryDirectory(prefix="prism-portable-zipsafe-") as tmp:
            stage = Path(tmp) / "stage"
            stage.mkdir()
            (stage / "a.txt").write_text("AAAA", encoding="utf-8")
            (stage / "b.txt").write_text("BBBB", encoding="utf-8")

            duplicate = Path(tmp) / "dup.zip"
            with zipfile.ZipFile(duplicate, "w") as zf:
                zf.writestr("a.txt", "AAAA")
                zf.writestr("b.txt", "BBBB")
                zf.writestr("a.txt", "ZZZZ")
            with self.assertRaisesRegex(BundleError, "zip-duplicate:a.txt"):
                check_zip(duplicate, require_release_files=False)
            with self.assertRaisesRegex(BundleError, "zip-duplicate:a.txt"):
                check_zip(duplicate, require_release_files=False, stage=stage)

            collision = Path(tmp) / "collision.zip"
            with zipfile.ZipFile(collision, "w") as zf:
                zf.writestr("Readme.txt", "one")
                zf.writestr("readme.txt", "two")
            with self.assertRaisesRegex(BundleError, "zip-collision:"):
                check_zip(collision, require_release_files=False)

            slash = Path(tmp) / "slash.zip"
            with zipfile.ZipFile(slash, "w") as zf:
                zf.writestr("nested/a.txt", "AAAA")
                zf.writestr("nested/b.txt", "BBBB")
            slash.write_bytes(slash.read_bytes().replace(b"nested/b.txt", b"nested\\a.txt"))
            with zipfile.ZipFile(slash) as zf:
                self.assertEqual(
                    [info.orig_filename for info in zf.infolist()],
                    ["nested/a.txt", "nested\\a.txt"],
                )
            with self.assertRaisesRegex(BundleError, "zip-collision:"):
                check_zip(slash, require_release_files=False)

            trailing = Path(tmp) / "trailing.zip"
            with zipfile.ZipFile(trailing, "w") as zf:
                zf.writestr("a.txt", "AAAA")
                zf.writestr("a.txt.", "BBBB")
            with self.assertRaisesRegex(BundleError, "zip-collision:"):
                check_zip(trailing, require_release_files=False)

            stored = Path(tmp) / "stored.zip"
            with zipfile.ZipFile(stored, "w", compression=zipfile.ZIP_STORED) as zf:
                zf.writestr("a.txt", "AAAA")
            payload = bytearray(stored.read_bytes())
            index = payload.find(b"AAAA")
            self.assertGreaterEqual(index, 0)
            payload[index] ^= 0xFF
            stored.write_bytes(payload)
            with self.assertRaisesRegex(BundleError, "zip-corrupt:a.txt"):
                check_zip(stored, require_release_files=False)

            traversal = Path(tmp) / "slip.zip"
            with zipfile.ZipFile(traversal, "w") as zf:
                zf.writestr("../escape.txt", "nope")
            with self.assertRaisesRegex(BundleError, "zip-unsafe:dotdot:"):
                check_zip(traversal, require_release_files=False)

            absolute = Path(tmp) / "abs.zip"
            with zipfile.ZipFile(absolute, "w") as zf:
                zf.writestr("/tmp/abs.txt", "nope")
            with self.assertRaisesRegex(BundleError, "zip-unsafe:absolute:"):
                check_zip(absolute, require_release_files=False)

            linked = Path(tmp) / "link.zip"
            info = zipfile.ZipInfo("alias.txt")
            info.create_system = 3
            info.external_attr = 0o120777 << 16
            with zipfile.ZipFile(linked, "w") as zf:
                zf.writestr(info, "a.txt")
            with self.assertRaisesRegex(BundleError, "zip-link:alias.txt"):
                check_zip(linked, require_release_files=False)

    def test_pack_zip_failure_keeps_existing_target_and_leaves_no_package(self):
        with tempfile.TemporaryDirectory(prefix="prism-portable-atomic-") as tmp:
            stage = Path(tmp) / "stage"
            stage.mkdir()
            (stage / "readme.txt").write_text("ok\n", encoding="utf-8")
            target = Path(tmp) / "out.zip"
            pack_zip(stage, target)
            original = target.read_bytes()

            secret = stage / "gateways" / "Flow2API" / "config" / "setting.toml"
            secret.parent.mkdir(parents=True)
            secret.write_text(SENTINEL + "\n", encoding="utf-8")
            with self.assertRaisesRegex(BundleError, "setting.toml"):
                pack_zip(stage, target)
            self.assertEqual(target.read_bytes(), original)
            leftovers = [path.name for path in Path(tmp).iterdir() if path.name.endswith(".tmp")]
            self.assertEqual(leftovers, [])

            missing_target = Path(tmp) / "missing.zip"
            with self.assertRaisesRegex(BundleError, "setting.toml"):
                pack_zip(stage, missing_target)
            self.assertFalse(missing_target.exists())
            leftovers = [path.name for path in Path(tmp).iterdir() if path.name.endswith(".tmp")]
            self.assertEqual(leftovers, [])

            secret.unlink()
            (stage / "readme.txt").write_bytes(b"next\n")
            pack_zip(stage, target)
            check_zip(target, require_release_files=False, stage=stage)
            with zipfile.ZipFile(target) as zf:
                self.assertEqual(zf.read("readme.txt"), b"next\n")

    def test_workflow_uses_whitelist_and_fail_stop_checks(self):
        workflow = (ROOT / ".github/workflows/release-windows.yml").read_text(encoding="utf-8")
        self.assertIn("scripts/windows_portable_bundle.py stage-python-gateways", workflow)
        self.assertIn("scripts/windows_portable_bundle.py stage-tracked", workflow)
        self.assertIn("scripts/windows_portable_bundle.py check-stage", workflow)
        self.assertIn("scripts/windows_portable_bundle.py check-zip", workflow)
        self.assertIn("scripts/windows_portable_bundle.py pack-zip", workflow)
        self.assertIn('Copy-Item "core/__init__.py" "$stage/core/__init__.py"', workflow)
        self.assertIn('Copy-Item "core/v1_http_security.py" "$stage/core/v1_http_security.py"', workflow)
        self.assertIn("core/__init__.py", REQUIRED_STAGE_FILES)
        self.assertIn("core/v1_http_security.py", REQUIRED_STAGE_FILES)
        self.assertIn("mcp_server.py", MCP_IMPORT_FILES)
        self.assertIn("gateways/FlowMusic2API/.env", REQUIRED_STAGE_FILES)
        self.assertIn("PYTHONDONTWRITEBYTECODE", workflow)
        self.assertIn("scripts/windows_portable_deps.py prepare-import-root", workflow)
        self.assertIn("scripts/windows_portable_deps.py cleanup-import-root", workflow)
        self.assertIn("prismgate-import-", workflow)
        self.assertNotIn("Compress-Archive", workflow)
        self.assertNotIn('Push-Location (Join-Path $stage "gateways/Flow2API")', workflow)
        self.assertNotIn('robocopy "gateways/$g"', workflow)
        self.assertNotIn("Copy-Item -Recurse config,assets", workflow)
        self.assertNotIn('Copy-Item -Recurse -Force "notebooks"', workflow)
        stages = [
            "stage-python-gateways",
            "Flow2API import OK",
            "check-stage",
            "pack-zip",
            "check-zip",
            "tests.integration.grok_package_check",
            "tests.integration.portable_firstboot_check",
            "actions/upload-artifact",
        ]
        positions = [workflow.index(stage) for stage in stages]
        self.assertEqual(positions, sorted(positions))

    def test_generated_flowmusic_template_matches_workflow_bytes(self):
        example = (ROOT / "gateways/FlowMusic2API/.env.example").read_bytes()
        generated = render_generated_flowmusic_env(example)
        self.assertEqual(generated, expected_generated_flowmusic_env())
        self.assertFalse(generated.startswith(b"\xef\xbb\xbf"))
        self.assertIn(b"\r\n", generated)
        self.assertNotIn(b"FLOWMUSIC_HTTP_HOST=0.0.0.0", generated)
        self.assertIn(b"FLOWMUSIC_HTTP_HOST=127.0.0.1\r\n", generated)
        self.assertIn(b"FLOWMUSIC_HTTP_PORT=8008\r\n", generated)

    def test_flowmusic_generated_template_is_accepted_and_tampering_is_rejected(self):
        generated = expected_generated_flowmusic_env()
        with tempfile.TemporaryDirectory(prefix="prism-portable-fmenv-") as tmp:
            stage = Path(tmp) / "stage"
            env_path = stage / FLOWMUSIC_ENV_RELATIVE
            example_path = stage / FLOWMUSIC_ENV_EXAMPLE_RELATIVE
            env_path.parent.mkdir(parents=True)
            env_path.write_bytes(generated)
            example_path.write_bytes(generated)
            check_stage(stage, require_release_files=False)
            archive = Path(tmp) / "ok.zip"
            pack_zip(stage, archive)
            check_zip(archive, require_release_files=False, stage=stage)

            env_path.write_bytes(generated + b"FLOWMUSIC_INITIAL_REFRESH_TOKEN=" + SENTINEL.encode("ascii") + b"\r\n")
            with self.assertRaisesRegex(BundleError, "flowmusic-template:"):
                check_stage(stage, require_release_files=False)
            env_path.write_bytes(generated.replace(b"\r\n", b"\n"))
            with self.assertRaisesRegex(BundleError, "flowmusic-template:"):
                check_stage(stage, require_release_files=False)
            env_path.write_bytes(b"\xef\xbb\xbf" + generated)
            with self.assertRaisesRegex(BundleError, "flowmusic-template:"):
                check_stage(stage, require_release_files=False)
            env_path.write_bytes(generated)
            (stage / ".env").write_bytes(generated)
            with self.assertRaisesRegex(BundleError, r"\.env"):
                check_stage(stage, require_release_files=False)
            (stage / ".env").unlink()
            other = stage / "gateways/muse2api/.env"
            other.parent.mkdir(parents=True)
            other.write_bytes(generated)
            with self.assertRaisesRegex(BundleError, "gateways/muse2api/.env"):
                check_stage(stage, require_release_files=False)

    def test_release_stage_requires_mcp_import_files(self):
        with tempfile.TemporaryDirectory(prefix="prism-portable-mcp-") as tmp:
            stage = Path(tmp) / "stage"
            stage.mkdir()
            for relative in REQUIRED_STAGE_FILES:
                path = stage / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                if relative in {FLOWMUSIC_ENV_RELATIVE, FLOWMUSIC_ENV_EXAMPLE_RELATIVE}:
                    path.write_bytes(expected_generated_flowmusic_env())
                else:
                    path.write_bytes(b"placeholder\n")
            for gateway, required in {
                "Flow2API": (
                    "main.py",
                    "src/core/config.py",
                    "config/setting_example.toml",
                    "requirements.txt",
                    "启动网关.ps1",
                    "停止网关.ps1",
                ),
                "Vids2API": (
                    "main.py",
                    "src/core/config.py",
                    "config/setting_example.toml",
                    "requirements.txt",
                    "启动网关.ps1",
                    "停止网关.ps1",
                ),
                "muse2api": (
                    "app.py",
                    "config.py",
                    "store.py",
                    ".env.example",
                    "requirements.txt",
                    "启动网关.ps1",
                    "停止网关.ps1",
                ),
            }.items():
                for item in required:
                    path = stage / "gateways" / gateway / item
                    path.parent.mkdir(parents=True, exist_ok=True)
                    if not path.exists():
                        path.write_text("ok\n", encoding="utf-8")
            check_stage(stage, require_release_files=True)
            missing = stage / "core/v1_http_security.py"
            missing.unlink()
            with self.assertRaisesRegex(BundleError, "missing:core/v1_http_security.py"):
                check_stage(stage, require_release_files=True)


if __name__ == "__main__":
    unittest.main()
