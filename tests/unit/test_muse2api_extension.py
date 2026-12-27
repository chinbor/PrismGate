"""PrismGate 默认回归包装：执行内置 Muse2API 扩展的两套离线 Node.js 模拟测试。

仅通过 Node.js VM 沙箱与合成数据运行扩展测试，不读写任何真实凭证、配置、浏览器或网络。
"""
from __future__ import annotations

from pathlib import Path
import shutil
import subprocess
import unittest


REPO_ROOT = Path(__file__).resolve().parents[2]
MUSE2API_DIR = REPO_ROOT / "gateways" / "muse2api"
EXTENSION_JS = MUSE2API_DIR / "extension" / "popup.js"
COOKIE_STORE_TEST = MUSE2API_DIR / "tests" / "test_extension_cookie_store.mjs"
UPDATE_MODE_TEST = MUSE2API_DIR / "tests" / "test_extension_update_mode.mjs"


class Muse2ApiExtensionNodeTests(unittest.TestCase):
    def _run_node(self, *args: str) -> subprocess.CompletedProcess[str]:
        node = shutil.which("node")
        self.assertIsNotNone(node, "未找到 node 可执行文件，无法执行 Muse2API 扩展 Node 回归测试")
        return subprocess.run(
            [node, *args],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
            check=False,
        )

    def test_popup_js_syntax(self) -> None:
        self.assertTrue(EXTENSION_JS.is_file(), f"缺少扩展脚本: {EXTENSION_JS}")
        proc = self._run_node("--check", str(EXTENSION_JS))
        self.assertEqual(
            proc.returncode,
            0,
            msg=(
                f"Muse2API 扩展 popup.js 语法检查失败 (exit={proc.returncode}):\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            ),
        )

    def test_extension_cookie_store_suite(self) -> None:
        self.assertTrue(COOKIE_STORE_TEST.is_file(), f"缺少扩展测试脚本: {COOKIE_STORE_TEST}")
        proc = self._run_node(str(COOKIE_STORE_TEST))
        self.assertEqual(
            proc.returncode,
            0,
            msg=(
                f"Muse2API 扩展 Cookie 存储区测试失败 (exit={proc.returncode}):\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            ),
        )
        self.assertIn("PASS:", proc.stdout)

    def test_extension_update_mode_suite(self) -> None:
        self.assertTrue(UPDATE_MODE_TEST.is_file(), f"缺少扩展测试脚本: {UPDATE_MODE_TEST}")
        proc = self._run_node(str(UPDATE_MODE_TEST))
        self.assertEqual(
            proc.returncode,
            0,
            msg=(
                f"Muse2API 扩展更新模式测试失败 (exit={proc.returncode}):\n"
                f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            ),
        )
        self.assertIn("PASS:", proc.stdout)


if __name__ == "__main__":
    unittest.main()
