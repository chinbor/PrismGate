"""Windows 发布包必须从可验证的固定源码构建网关，并核验 Python 运行依赖。"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BUILD_SCRIPT = ROOT / "scripts" / "build-windows-go-gateways.ps1"
NATIVE_PROBE = r"""
param(
    [Parameter(Mandatory = $true)][string]$BuildScript,
    [Parameter(Mandatory = $true)][string]$Case
)
$ErrorActionPreference = 'Stop'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($BuildScript, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors) { throw ($parseErrors | Out-String) }
$fn = $ast.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Invoke-Native'
}, $true)
if (-not $fn) { throw 'Invoke-Native was not found in the build script' }
Invoke-Expression $fn.Extent.Text

function Invoke-ProbeCase([scriptblock]$Body) {
    try {
        & $Body *>&1 | ForEach-Object { $_ }
        Write-Output 'CASE_OK'
        exit 0
    } catch {
        Write-Output ('CASE_ERR:' + $_.FullyQualifiedErrorId + ':' + $_.Exception.Message)
        exit 1
    }
}

switch ($Case) {
    'stderr-ok' {
        Invoke-ProbeCase {
            Invoke-Native -FilePath cmd.exe -ArgumentList @('/c', 'echo prism-native-stderr 1>&2 & echo prism-native-stdout & exit /b 0')
        }
    }
    'stderr-fail' {
        Invoke-ProbeCase {
            Invoke-Native -FilePath cmd.exe -ArgumentList @('/c', 'echo prism-native-fail 1>&2 & exit /b 7') -FailureMessage 'native command failed'
        }
    }
    'missing' {
        Invoke-ProbeCase {
            Invoke-Native -FilePath 'prism-missing-native-cmd-xyz' -ArgumentList @()
        }
    }
    default { throw "unknown case $Case" }
}
"""


def _read(relative: str) -> str:
    return (ROOT / relative).read_text(encoding="utf-8")


class WindowsReleasePinTests(unittest.TestCase):
    def test_radar_pins_match_windows_build_script(self):
        sources = {item["id"]: item for item in json.loads(_read("config/radar-sources.json"))["upstream_repos"]}
        script = _read("scripts/build-windows-go-gateways.ps1")
        self.assertTrue(sources["aistudio2api"]["synced_sha"].startswith("e1e9ae6f"))
        self.assertTrue(sources["flowmusic2api"]["synced_sha"].startswith("5cbfe19"))
        self.assertTrue(sources["gemini2api"]["synced_sha"].startswith("6d24335"))
        self.assertIn("e1e9ae6f3f6c5f14c89428490ef41c7a75249228", script)
        self.assertIn("5cbfe19dcc04e8d8f4dd21871581ab8b49de69ba", script)
        self.assertIn("6d24335cb1a4a56612179e9b01f2b73425b8b1e0", script)
        self.assertIn("prism-wingw-", script)
        self.assertIn("Refusing to write build output into live gateways directory", script)
        self.assertIn("TTS GenerateContent routing fix", script)
        self.assertIn("Apply-PrismFlowMusicPatches", script)
        self.assertIn("refreshSupabaseFromCookieCredentials", script)
        self.assertIn("internal/service/accounts.go", script)
        self.assertIn("internal/service/flowmusic.go", script)
        self.assertIn("Remove-WorkTree", script)
        self.assertIn("\\\\?\\", script)
        self.assertNotIn("clang         = $clang", script)
        self.assertIn("$ErrorActionPreference = 'Stop'", script)
        self.assertIn("function Invoke-Native", script)
        self.assertIn("Get-Command -Name $FilePath -ErrorAction Stop", script)
        self.assertIn("$ErrorActionPreference = 'Continue'", script)
        self.assertIn("$ErrorActionPreference = $prevEap", script)
        self.assertIn("if ($code -ne 0)", script)
        self.assertNotIn("$ErrorActionPreference = 'SilentlyContinue'", script)
        self.assertLess(script.index("$ErrorActionPreference = 'Stop'"), script.index("$ErrorActionPreference = 'Continue'"))
        self.assertIn("Invoke-Native -FilePath $tool", script)

    def test_native_stderr_is_not_terminating_on_windows_powershell_and_pwsh(self):
        if os.name != "nt":
            self.skipTest("Windows PowerShell compatibility probe")
        shells = [path for path in (shutil.which("powershell"), shutil.which("pwsh")) if path]
        self.assertTrue(shells, "需要 powershell 或 pwsh 验证原生 stderr 处理")
        with tempfile.TemporaryDirectory(prefix="prism-native-probe-") as tmp:
            probe = Path(tmp) / "native-probe.ps1"
            probe.write_text(NATIVE_PROBE, encoding="utf-8")
            for shell in shells:
                with self.subTest(shell=Path(shell).name, case="stderr-ok"):
                    proc = self._run_native_probe(shell, probe, "stderr-ok")
                    combined = (proc.stdout or "") + (proc.stderr or "")
                    self.assertEqual(proc.returncode, 0, msg=combined)
                    self.assertIn("CASE_OK", proc.stdout)
                    self.assertIn("prism-native-stderr", combined)
                    self.assertIn("prism-native-stdout", combined)
                with self.subTest(shell=Path(shell).name, case="stderr-fail"):
                    proc = self._run_native_probe(shell, probe, "stderr-fail")
                    combined = (proc.stdout or "") + (proc.stderr or "")
                    self.assertNotEqual(proc.returncode, 0, msg=combined)
                    self.assertIn("native command failed", combined)
                    self.assertIn("prism-native-fail", combined)
                    self.assertNotIn("CASE_OK", proc.stdout)
                with self.subTest(shell=Path(shell).name, case="missing"):
                    proc = self._run_native_probe(shell, probe, "missing")
                    combined = (proc.stdout or "") + (proc.stderr or "")
                    self.assertNotEqual(proc.returncode, 0, msg=combined)
                    self.assertNotIn("CASE_OK", proc.stdout)
                    self.assertTrue(
                        "CommandNotFound" in combined or "prism-missing-native-cmd-xyz" in combined,
                        msg=combined,
                    )

    def _run_native_probe(self, shell: str, probe: Path, case: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [
                shell,
                "-NoProfile",
                "-File",
                str(probe),
                "-BuildScript",
                str(BUILD_SCRIPT),
                "-Case",
                case,
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
            check=False,
        )

    def test_workflow_builds_pinned_source_instead_of_latest_release(self):
        workflow = _read(".github/workflows/release-windows.yml")
        self.assertIn("scripts/build-windows-go-gateways.ps1", workflow)
        self.assertIn('go-version: "1.27.x"', workflow)
        self.assertNotIn("releases/latest", workflow)
        self.assertNotIn("Mag1cFall/AIStudio2API/releases/latest", workflow)
        self.assertNotIn("fetch official prebuilt Windows binary", workflow)
        self.assertNotIn('Copy-Item "gateways/$($g.name)/$($g.exe)"', workflow)
        self.assertIn("Missing pinned gateway binary", workflow)
        self.assertIn("Gateway binary overwritten during packaging", workflow)
        self.assertIn("FLOWMUSIC_HTTP_PORT=8008", workflow)
        self.assertIn("FLOWMUSIC_HTTP_HOST=127.0.0.1", workflow)
        self.assertIn("scripts/windows_portable_bundle.py stage-python-gateways", workflow)
        self.assertIn("scripts/windows_portable_bundle.py check-stage", workflow)
        self.assertIn("scripts/windows_portable_deps.py check-runtime", workflow)
        self.assertIn("scripts/windows_portable_bundle.py check-zip", workflow)
        self.assertNotIn('robocopy "gateways/$g"', workflow)
        stages = [
            "Grok2API/build.ps1",
            "scripts/build-windows-go-gateways.ps1",
            "FLOWMUSIC_HTTP_PORT=8008",
            "Gateway binary overwritten during packaging",
            "scripts/windows_portable_bundle.py check-stage",
            "scripts/windows_portable_bundle.py pack-zip",
            "scripts/windows_portable_bundle.py check-zip",
            "tests.integration.grok_package_check",
            "tests.integration.portable_firstboot_check",
            "actions/upload-artifact",
        ]
        positions = [workflow.index(stage) for stage in stages]
        self.assertEqual(positions, sorted(positions))

    def test_release_workflow_skips_duplicate_aistudio_and_keeps_firstboot_coverage(self):
        workflow = _read(".github/workflows/release-windows.yml")
        script = _read("scripts/build-windows-go-gateways.ps1")
        self.assertIn("./scripts/build-windows-go-gateways.ps1 -OutDir $outDir -SkipAIStudio2API", workflow)
        self.assertEqual(workflow.count("-SkipAIStudio2API"), 1)
        self.assertIn("- name: Build AIStudio2API from pinned source", workflow)
        self.assertIn("refusing duplicate build", workflow)
        self.assertIn("[switch]$SkipAIStudio2API", script)
        self.assertIn("tests.e2e.windows_archive $zipName --first-boot", workflow)
        self.assertIn("tests.integration.portable_firstboot_check --zip $zipName --mode no-window", workflow)
        self.assertIn("scripts.iteration_deploy --zip $zipName --sha256 $hash", workflow)
        stages = [
            "scripts/build-windows-go-gateways.ps1 -OutDir $outDir -SkipAIStudio2API",
            "Build AIStudio2API from pinned source",
            "tests.e2e.windows_archive $zipName --first-boot",
            "tests.integration.portable_firstboot_check --zip $zipName --mode no-window",
            "scripts.iteration_deploy --zip $zipName --sha256 $hash",
            "actions/upload-artifact",
        ]
        positions = [workflow.index(stage) for stage in stages]
        self.assertEqual(positions, sorted(positions))

    def test_vendored_aistudio_source_contains_tts_fix_missing_from_v042_parent(self):
        models = _read("gateways/AIStudio2API/internal/aistudio/models.go")
        self.assertIn(
            'if kind == 2 && !background && model.Capabilities["speech_route"] && slices.Contains(model.Methods, "generateContent")',
            models,
        )
        routing_test = _read("gateways/AIStudio2API/internal/aistudio/interaction_routing_test.go")
        self.assertIn("TestSpeechStreamUsesGenerateContentWithVoice", routing_test)

    def test_vendored_flowmusic_matches_5cbfe19_module_marker(self):
        go_mod = _read("gateways/FlowMusic2API/go.mod")
        self.assertIn("go 1.25.5", go_mod)
        self.assertIn("github.com/gorilla/websocket v1.5.3", go_mod)
        self.assertTrue((ROOT / "gateways/FlowMusic2API/cmd/server/main.go").is_file())

    def test_vendored_flowmusic_keeps_cookie_fallback_refresh_patch(self):
        accounts = _read("gateways/FlowMusic2API/internal/service/accounts.go")
        client = _read("gateways/FlowMusic2API/internal/service/flowmusic.go")
        tests = _read("gateways/FlowMusic2API/internal/service/flowmusic_test.go")
        self.assertIn("refresh_token / Google provider_token 失效时", accounts)
        self.assertIn("refreshSupabaseFromCookieCredentials", client)
        self.assertIn("TestRefreshAccountFallsBackToCookiesWhenProviderBearerUnauthorized", tests)
        script = _read("scripts/build-windows-go-gateways.ps1")
        self.assertIn("Apply-PrismFlowMusicPatches $fmDir", script)

    def test_vendored_gemini_source_matches_pinned_listen_defaults(self):
        env_example = _read("gateways/Gemini2API/.env.example")
        self.assertIn("LISTEN_ADDR=127.0.0.1:8007", env_example)
        self.assertTrue((ROOT / "gateways/Gemini2API/启动网关.ps1").is_file())
        self.assertTrue((ROOT / "gateways/Gemini2API/停止网关.ps1").is_file())

    def test_workflow_installs_vids2api_runtime_and_checks_ffmpeg(self):
        workflow = _read(".github/workflows/release-windows.yml")
        req = _read("gateways/Vids2API/requirements.txt")
        self.assertIn("patchright==1.64.4", req)
        self.assertIn("pydantic==2.10.4", req)
        self.assertIn("gateways/Vids2API/requirements.txt", workflow)
        self.assertIn("vids2api-slim-requirements.txt", workflow)
        self.assertIn("import pydantic, patchright", workflow)
        self.assertIn("from src.core.models import Account", workflow)
        self.assertIn("from src.services.browser_profile import async_playwright", workflow)
        self.assertIn("Get-Command ffmpeg", workflow)
        self.assertIn("Get-Command ffprobe", workflow)
        self.assertNotIn("playwright", req)

    def test_vids2api_ffmpeg_runtime_conditions(self):
        vids_root = ROOT / "gateways/Vids2API"
        hits = []
        for path in vids_root.rglob("*"):
            if path.suffix.lower() not in {".py", ".md", ".ps1", ".toml"}:
                continue
            if any(part in {".venv", "data", "__pycache__"} for part in path.parts):
                continue
            text = path.read_text(encoding="utf-8", errors="replace")
            if "ffmpeg" in text.lower() or "ffprobe" in text.lower():
                hits.append(str(path.relative_to(ROOT)))
        self.assertEqual(hits, [])
        self.assertIn('shutil.which("ffmpeg")', _read("core/v1_gateway.py"))
        self.assertIn('shutil.which("ffmpeg")', _read("gateways/muse2api/engine.py"))


if __name__ == "__main__":
    unittest.main()
