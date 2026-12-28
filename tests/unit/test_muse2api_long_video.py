# -*- coding: utf-8 -*-
"""通过子进程跑内置 Muse2API 长视频分段单元回归，避免污染 PrismGate 的 app/config 导入。"""
from __future__ import annotations

import json
import subprocess
import sys
import unittest
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[2]
MUSE_ROOT = REPO_ROOT / "gateways" / "muse2api"
MUSE_PY = MUSE_ROOT / ".venv" / "Scripts" / "python.exe"
TARGET = MUSE_ROOT / "tests" / "test_chinese_speech_segmentation.py"


class Muse2ApiLongVideoUnitTests(unittest.TestCase):
    def test_offline_segmentation_and_ffmpeg_unit_suite(self) -> None:
        python = str(MUSE_PY if MUSE_PY.is_file() else Path(sys.executable))
        self.assertTrue(TARGET.is_file(), f"缺少用例: {TARGET}")
        proc = subprocess.run(
            [python, "-m", "unittest", "discover", "-s", "tests", "-p",
             "test_chinese_speech_segmentation.py", "-v"],
            cwd=str(MUSE_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=120,
            check=False,
        )
        self.assertEqual(
            proc.returncode,
            0,
            msg=f"Muse2API 长视频分段单元回归失败\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}",
        )
        self.assertIn("OK", proc.stderr + proc.stdout)

    def test_local_version_and_extension_are_preserved(self) -> None:
        version = (MUSE_ROOT / "version.json").read_text(encoding="utf-8")
        manifest = (MUSE_ROOT / "extension" / "manifest.json").read_text(encoding="utf-8")
        self.assertIn('"version": "1.6.20"', version)
        self.assertNotIn("1.6.21", version)
        self.assertEqual(json.loads(manifest)["version"], "1.0.5")


if __name__ == "__main__":
    unittest.main()
