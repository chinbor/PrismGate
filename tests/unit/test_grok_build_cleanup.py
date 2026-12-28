"""Grok2API 构建临时树：短临时根、超长路径清理与归属边界。"""
from __future__ import annotations

import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BUILD_SCRIPT = ROOT / "gateways" / "Grok2API" / "build.ps1"
CLEANUP_PROBE = r"""
param(
    [Parameter(Mandatory = $true)][string]$BuildScript,
    [Parameter(Mandatory = $true)][string]$Case,
    [string]$WorkPath = '',
    [string]$TempRoot = '',
    [string]$ExpectedLeaf = ''
)
$ErrorActionPreference = 'Stop'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($BuildScript, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors) { throw ($parseErrors | Out-String) }
$needed = @(
    'ConvertTo-GrokLongPath',
    'ConvertFrom-GrokLongPath',
    'ConvertTo-GrokComparablePath',
    'Test-GrokReparsePoint',
    'Test-GrokPathUnderRoot',
    'Test-GrokTempRootWritable',
    'Get-GrokBuildTempRoot',
    'Assert-OwnedGrokWorkTree',
    'Remove-GrokOwnedEntry',
    'Remove-OwnedGrokWorkTree'
)
foreach ($name in $needed) {
    $fn = $ast.Find({
        param($node)
        $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name
    }, $true)
    if (-not $fn) { throw "$name was not found in the build script" }
    Invoke-Expression $fn.Extent.Text
}

function Invoke-ProbeCase([scriptblock]$Body) {
    try {
        & $Body *>&1 | ForEach-Object { $_ }
        Write-Output 'CASE_OK'
        exit 0
    } catch {
        Write-Output ('CASE_ERR:' + $_.Exception.GetType().FullName + ':' + $_.Exception.Message)
        exit 1
    }
}

switch ($Case) {
    'temp-root' {
        Invoke-ProbeCase {
            $root = Get-GrokBuildTempRoot
            Write-Output ('TEMP_ROOT=' + $root)
            Write-Output ('TEMP_ROOT_LEN=' + $root.Length)
            Write-Output ('USER_TEMP_LEN=' + ([IO.Path]::GetTempPath().TrimEnd('\')).Length)
        }
    }
    'cleanup' {
        Invoke-ProbeCase {
            Remove-OwnedGrokWorkTree $WorkPath $TempRoot $ExpectedLeaf
        }
    }
    default { throw "unknown case $Case" }
}
"""


def _fs(path: Path | str) -> str:
    text = os.path.abspath(str(path))
    if os.name == "nt" and not text.startswith("\\\\?\\"):
        if text.startswith("\\\\"):
            return "\\\\?\\UNC\\" + text[2:]
        return "\\\\?\\" + text
    return text


def _write_long(path: Path, text: str = "x") -> None:
    os.makedirs(_fs(path.parent), exist_ok=True)
    with open(_fs(path), "w", encoding="utf-8") as handle:
        handle.write(text)


def _exists_long(path: Path) -> bool:
    return os.path.exists(_fs(path))


def _read_script() -> str:
    return BUILD_SCRIPT.read_text(encoding="utf-8")


class GrokBuildCleanupTests(unittest.TestCase):
    def test_build_script_keeps_pin_and_safe_cleanup_contract(self):
        script = _read_script()
        self.assertIn("$revision = '83e5579c6b637245744b6f9ba9ed7639925c7111'", script)
        self.assertIn("function Get-GrokBuildTempRoot", script)
        self.assertIn("function Remove-OwnedGrokWorkTree", script)
        self.assertIn("\\\\?\\", script)
        self.assertIn("Refusing out-of-bounds work tree", script)
        self.assertIn("Refusing to follow reparse work root", script)
        self.assertIn("cleanup also failed", script)
        self.assertNotIn("Remove-Item -LiteralPath $resolved -Recurse -Force", script)
        self.assertNotIn("SilentlyContinue", script)
        self.assertNotIn("Get-ChildItem", script)

    def test_temp_root_prefers_shorter_writable_directory(self):
        if os.name != "nt":
            self.skipTest("Windows temp-root probe")
        proc = self._run_probe("temp-root")
        combined = (proc.stdout or "") + (proc.stderr or "")
        self.assertEqual(proc.returncode, 0, msg=combined)
        self.assertIn("CASE_OK", proc.stdout)
        root_line = next(line for line in proc.stdout.splitlines() if line.startswith("TEMP_ROOT="))
        root = Path(root_line.split("=", 1)[1]).resolve()
        self.assertTrue(root.is_dir(), msg=combined)
        user_temp = Path(tempfile.gettempdir()).resolve()
        self.assertLessEqual(len(str(root)), len(str(user_temp)))

    def test_normal_owned_tree_is_removed_and_sibling_is_kept(self):
        if os.name != "nt":
            self.skipTest("Windows cleanup probe")
        with tempfile.TemporaryDirectory(prefix="prism-grok-test-") as tmp:
            root = Path(tmp).resolve()
            owned_leaf = "prism-grok-" + ("a" * 32)
            sibling_leaf = "prism-grok-" + ("b" * 32)
            owned = root / owned_leaf
            sibling = root / sibling_leaf
            (owned / "nested").mkdir(parents=True)
            (owned / "nested" / "file.txt").write_text("owned", encoding="utf-8")
            sibling.mkdir()
            (sibling / "keep.txt").write_text("keep", encoding="utf-8")
            proc = self._run_probe("cleanup", owned, root, owned_leaf)
            combined = (proc.stdout or "") + (proc.stderr or "")
            self.assertEqual(proc.returncode, 0, msg=combined)
            self.assertFalse(owned.exists())
            self.assertTrue((sibling / "keep.txt").is_file())

    def test_long_path_tree_is_removed(self):
        if os.name != "nt":
            self.skipTest("Windows long-path cleanup probe")
        with tempfile.TemporaryDirectory(prefix="prism-grok-test-") as tmp:
            root = Path(tmp).resolve()
            owned_leaf = "prism-grok-" + ("c" * 32)
            owned = root / owned_leaf
            owned.mkdir()
            deep = owned
            for _ in range(8):
                deep = deep / ("n" * 40)
            leaf = deep / "leaf.txt"
            _write_long(leaf, "long")
            self.assertGreaterEqual(len(str(leaf)), 260)
            self.assertTrue(_exists_long(leaf))
            proc = self._run_probe("cleanup", owned, root, owned_leaf)
            combined = (proc.stdout or "") + (proc.stderr or "")
            self.assertEqual(proc.returncode, 0, msg=combined)
            self.assertFalse(owned.exists())
            self.assertFalse(_exists_long(leaf))

    def test_out_of_bounds_and_wrong_leaf_are_refused(self):
        if os.name != "nt":
            self.skipTest("Windows ownership probe")
        with tempfile.TemporaryDirectory(prefix="prism-grok-test-") as tmp:
            root = Path(tmp).resolve()
            outside = Path(tempfile.mkdtemp(prefix="prism-grok-out-")).resolve()
            self.addCleanup(lambda: shutil.rmtree(outside, ignore_errors=True))
            owned_leaf = "prism-grok-" + ("d" * 32)
            owned = root / owned_leaf
            owned.mkdir()
            (owned / "keep.txt").write_text("keep", encoding="utf-8")
            (outside / "secret.txt").write_text("secret", encoding="utf-8")

            wrong_parent = self._run_probe("cleanup", outside, root, owned_leaf)
            wrong_parent_out = (wrong_parent.stdout or "") + (wrong_parent.stderr or "")
            self.assertNotEqual(wrong_parent.returncode, 0, msg=wrong_parent_out)
            self.assertIn("Refusing", wrong_parent_out)
            self.assertTrue((outside / "secret.txt").is_file())
            self.assertTrue((owned / "keep.txt").is_file())

            wrong_leaf = self._run_probe("cleanup", owned, root, "prism-grok-" + ("e" * 32))
            wrong_leaf_out = (wrong_leaf.stdout or "") + (wrong_leaf.stderr or "")
            self.assertNotEqual(wrong_leaf.returncode, 0, msg=wrong_leaf_out)
            self.assertIn("Refusing to clean unexpected work leaf", wrong_leaf_out)
            self.assertTrue((owned / "keep.txt").is_file())

    def test_reparse_child_is_not_followed_and_reparse_root_is_refused(self):
        if os.name != "nt":
            self.skipTest("Windows reparse probe")
        with tempfile.TemporaryDirectory(prefix="prism-grok-test-") as tmp:
            root = Path(tmp).resolve()
            owned_leaf = "prism-grok-" + ("f" * 32)
            owned = root / owned_leaf
            target = root / "outside-target"
            owned.mkdir()
            target.mkdir()
            (owned / "keep.txt").write_text("owned", encoding="utf-8")
            (target / "secret.txt").write_text("secret", encoding="utf-8")
            link = owned / "jump"
            created = subprocess.run(
                ["cmd.exe", "/c", "mklink", "/J", str(link), str(target)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
            self.assertEqual(created.returncode, 0, msg=created.stdout + created.stderr)
            proc = self._run_probe("cleanup", owned, root, owned_leaf)
            combined = (proc.stdout or "") + (proc.stderr or "")
            self.assertEqual(proc.returncode, 0, msg=combined)
            self.assertFalse(owned.exists())
            self.assertTrue((target / "secret.txt").is_file())

            owned_root_leaf = "prism-grok-" + ("1" * 32)
            real = root / "real-owned"
            real.mkdir()
            (real / "keep.txt").write_text("keep", encoding="utf-8")
            root_link = root / owned_root_leaf
            created_root = subprocess.run(
                ["cmd.exe", "/c", "mklink", "/J", str(root_link), str(real)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
            self.assertEqual(created_root.returncode, 0, msg=created_root.stdout + created_root.stderr)
            refused = self._run_probe("cleanup", root_link, root, owned_root_leaf)
            refused_out = (refused.stdout or "") + (refused.stderr or "")
            self.assertNotEqual(refused.returncode, 0, msg=refused_out)
            self.assertIn("Refusing to follow reparse work root", refused_out)
            self.assertTrue((real / "keep.txt").is_file())
            self.assertTrue(root_link.exists())
            removed = subprocess.run(
                ["cmd.exe", "/c", "rmdir", str(root_link)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                check=False,
            )
            self.assertEqual(removed.returncode, 0, msg=removed.stdout + removed.stderr)
            self.assertTrue((real / "keep.txt").is_file())

    def test_locked_file_preserves_real_cleanup_error(self):
        if os.name != "nt":
            self.skipTest("Windows locked-file probe")
        with tempfile.TemporaryDirectory(prefix="prism-grok-test-") as tmp:
            root = Path(tmp).resolve()
            owned_leaf = "prism-grok-" + ("2" * 32)
            owned = root / owned_leaf
            owned.mkdir()
            locked = owned / "locked.txt"
            locked.write_text("lock", encoding="utf-8")
            handle = open(locked, "r+b")
            try:
                proc = self._run_probe("cleanup", owned, root, owned_leaf)
            finally:
                handle.close()
            combined = (proc.stdout or "") + (proc.stderr or "")
            self.assertNotEqual(proc.returncode, 0, msg=combined)
            self.assertIn("CASE_ERR:", proc.stdout)
            self.assertTrue(owned.exists())
            self.assertTrue(locked.is_file())
            retry = self._run_probe("cleanup", owned, root, owned_leaf)
            retry_out = (retry.stdout or "") + (retry.stderr or "")
            self.assertEqual(retry.returncode, 0, msg=retry_out)
            self.assertFalse(owned.exists())

    def _run_probe(
        self,
        case: str,
        work: Path | None = None,
        temp_root: Path | None = None,
        expected_leaf: str = "",
    ) -> subprocess.CompletedProcess[str]:
        shells = [path for path in (shutil.which("powershell"), shutil.which("pwsh")) if path]
        self.assertTrue(shells, "需要 powershell 或 pwsh 验证构建清理")
        results: list[subprocess.CompletedProcess[str]] = []
        with tempfile.TemporaryDirectory(prefix="prism-grok-probe-") as tmp:
            probe = Path(tmp) / "cleanup-probe.ps1"
            probe.write_text(CLEANUP_PROBE, encoding="utf-8")
            for shell in shells:
                command = [
                    shell,
                    "-NoProfile",
                    "-File",
                    str(probe),
                    "-BuildScript",
                    str(BUILD_SCRIPT),
                    "-Case",
                    case,
                ]
                if work is not None:
                    command.extend(["-WorkPath", str(work)])
                if temp_root is not None:
                    command.extend(["-TempRoot", str(temp_root)])
                if expected_leaf:
                    command.extend(["-ExpectedLeaf", expected_leaf])
                results.append(
                    subprocess.run(
                        command,
                        capture_output=True,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        timeout=60,
                        check=False,
                    )
                )
        stdout = "\n".join((item.stdout or "") for item in results)
        stderr = "\n".join((item.stderr or "") for item in results)
        codes = [item.returncode for item in results]
        if all(code == 0 for code in codes):
            returncode = 0
        elif all(code != 0 for code in codes):
            returncode = codes[0]
        else:
            returncode = 1
            stderr += "\nmixed shell cleanup results: " + ",".join(str(code) for code in codes)
        return subprocess.CompletedProcess(results[0].args, returncode, stdout, stderr)


if __name__ == "__main__":
    unittest.main()
