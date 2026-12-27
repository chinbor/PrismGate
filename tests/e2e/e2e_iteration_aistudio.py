from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest


@unittest.skipUnless(sys.platform == "win32" and shutil.which("pwsh"), "Windows PowerShell required")
class AIStudioBuildTests(unittest.TestCase):
    def test_bad_archive_never_reaches_extraction(self):
        root = Path(__file__).resolve().parents[2]
        workflow = (root / ".github/workflows/release-windows.yml").read_text(encoding="utf-8-sig")
        block = workflow.split("- name: Build AIStudio2API from pinned source", 1)[1].split("- name:", 1)[0]
        script = textwrap.dedent(block.split("run: |", 1)[1].rstrip())
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "build.ps1"
            path.write_text(script, encoding="utf-8")
            check = r"""
$ErrorActionPreference = 'Stop'
$work = $PWD.Path
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $work 'build.ps1'), [ref]$null, [ref]$errors)
if ($errors) { throw $errors[0] }
$fn = $ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Expand-VerifiedArchive'}, $true)
. ([scriptblock]::Create($fn.Extent.Text))
function Invoke-WebRequest($Uri, $OutFile) { Set-Content -LiteralPath $OutFile -Value 'bad download' }
try {
    Expand-VerifiedArchive 'fixture.zip' ('0' * 64) (Join-Path $work 'dest')
    throw 'Invalid input accepted'
} catch {
    if ($_.Exception.Message -notlike 'Unexpected archive digest*') { throw }
}
if (Test-Path 'dest') { throw 'Extraction ran before verification' }
"""
            subprocess.run(["pwsh", "-NoProfile", "-NonInteractive", "-Command", "$errors=$null\n" + check],
                           cwd=temp, check=True, timeout=30)
