# -*- coding: utf-8 -*-
"""Colab CLI 安装/发现隔离：只用临时假目录和模拟命令，不联网、不碰真实账号。"""
from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from core.colab_client import ColabClient


def _touch(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"MZ")


class ColabClientInstallIsolationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="prism-colab-install-")
        self.root = Path(self.temp.name)
        self.manager = self.root / "manager"
        self.workspace = self.root / "workspace"
        self.manager.mkdir()
        self.workspace.mkdir()
        self.flow_py = self.workspace / "gateways" / "Flow2API" / ".venv" / "Scripts" / "python.exe"
        self.flow_cli = self.workspace / "gateways" / "Flow2API" / ".venv" / "Scripts" / "colab.exe"
        self.vids_py = self.workspace / "gateways" / "Vids2API" / ".venv" / "Scripts" / "python.exe"
        _touch(self.flow_py)
        _touch(self.flow_cli)
        _touch(self.vids_py)

    def tearDown(self):
        self.temp.cleanup()

    def _client(self) -> ColabClient:
        return ColabClient(manager_dir=str(self.manager), workspace_dir=str(self.workspace))

    def test_source_install_uses_manager_venv_not_gateway(self):
        manager_py = self.manager / ".venv" / "Scripts" / "python.exe"
        manager_cli = self.manager / ".venv" / "Scripts" / "colab.exe"
        _touch(manager_py)
        client = self._client()

        def _fake_run(cmd, **_kwargs):
            self.assertEqual(cmd[0], str(manager_py))
            self.assertEqual(cmd[1:], ["-m", "pip", "install", "-q", "google-colab-cli"])
            _touch(manager_cli)
            return mock.Mock(returncode=0, stdout="", stderr="")

        with mock.patch("core.colab_client.shutil.which", return_value=None), mock.patch(
            "core.colab_client.subprocess.run", side_effect=_fake_run
        ) as run:
            ok, msg = client.install_cli()
        self.assertTrue(ok, msg)
        run.assert_called_once()
        self.assertEqual(client._cli_cmd(), [str(manager_cli)])
        self.assertNotIn(str(self.flow_py), run.call_args[0][0])

    def test_portable_preinstalled_cli_is_kept_and_skips_install(self):
        embed_py = self.manager / "runtime" / "python" / "python.exe"
        pkg = self.manager / "runtime" / "python" / "Lib" / "site-packages" / "colab_cli"
        _touch(embed_py)
        pkg.mkdir(parents=True)
        client = self._client()
        with mock.patch("core.colab_client.shutil.which", return_value=None), mock.patch(
            "core.colab_client.subprocess.run"
        ) as run:
            cmd = client._cli_cmd()
            ok, msg = client.install_cli()
        self.assertEqual(cmd[0], str(embed_py))
        self.assertIn("colab_cli.cli", cmd[-1])
        self.assertTrue(ok, msg)
        self.assertIn("无需重复安装", msg)
        run.assert_not_called()

    def test_missing_manager_env_does_not_install_into_gateway_or_system(self):
        client = self._client()
        with mock.patch("core.colab_client.shutil.which", return_value=None), mock.patch(
            "core.colab_client.subprocess.run"
        ) as run, mock.patch("sys.executable", str(self.flow_py)), mock.patch("sys.frozen", False, create=True):
            ok, msg = client.install_cli()
            self.assertEqual(client._cli_cmd(), [])
        self.assertFalse(ok)
        self.assertIn("已拒绝向 Flow2API", msg)
        self.assertIn(".venv", msg)
        self.assertIn("便携包", msg)
        run.assert_not_called()

    def test_existing_manager_cli_is_reused_without_reinstall(self):
        manager_cli = self.manager / ".venv" / "Scripts" / "colab.exe"
        _touch(manager_cli)
        client = self._client()
        with mock.patch("core.colab_client.shutil.which", return_value=None), mock.patch(
            "core.colab_client.subprocess.run"
        ) as run:
            self.assertEqual(client._cli_cmd(), [str(manager_cli)])
            ok, msg = client.install_cli()
        self.assertTrue(ok, msg)
        run.assert_not_called()

    def test_existing_path_cli_is_kept_when_manager_cli_missing(self):
        path_cli = str(self.root / "tools" / "colab.exe")
        _touch(Path(path_cli))
        client = self._client()
        with mock.patch("core.colab_client.shutil.which", return_value=path_cli), mock.patch(
            "core.colab_client.subprocess.run"
        ) as run:
            self.assertEqual(client._cli_cmd(), [path_cli])
            ok, msg = client.install_cli()
        self.assertTrue(ok, msg)
        run.assert_not_called()

    def test_flow2api_cli_is_not_discovered_when_manager_env_missing(self):
        client = self._client()
        with mock.patch("core.colab_client.shutil.which", return_value=None):
            self.assertEqual(client._cli_cmd(), [])
            self.assertEqual(client._find_cli(), "")


if __name__ == "__main__":
    unittest.main()
