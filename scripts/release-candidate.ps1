# 只构建本地候选包，不推送、不打标签、不读取现有桌面数据。
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)
if (-not $IsWindows) { throw '仅支持 Windows x64' }
function Get-CandidateCommit {
    $changes = git status --porcelain --untracked-files=normal
    if ($LASTEXITCODE -ne 0 -or $changes) { throw '源码存在未提交变更，无法标定候选版本' }
    $revision = git rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw '无法读取提交号' }
    return $revision
}
$commit = Get-CandidateCommit
$version = (Get-Content -Raw package.json | ConvertFrom-Json).version
$runId = [guid]::NewGuid().ToString('N')
$work = Join-Path ([IO.Path]::GetTempPath()) "PrismGate-candidate-$runId"
$stage = Join-Path $work 'stage'
$check = Join-Path $work '解压验收'
$zipName = "PrismGate-Desktop-v$version-windows-amd64.zip"
$zip = Join-Path $work $zipName
$out = Join-Path 'release' "$version-$($commit.Substring(0, 12))-$($runId.Substring(0, 8))"
try {
    npm.cmd run release:check
    if ($LASTEXITCODE -ne 0) { throw '发布检查未通过' }
    node desktop/stage.mjs $stage
    if ($LASTEXITCODE -ne 0) { throw '暂存失败' }
    tar.exe -a -cf $zip -C $stage .
    if ($LASTEXITCODE -ne 0) { throw '创建压缩包失败' }
    Expand-Archive -LiteralPath $zip -DestinationPath $check
    node tests/e2e/portable.test.mjs $check
    if ($LASTEXITCODE -ne 0) { throw '解压后的便携包未通过验收' }
    if ((Get-CandidateCommit) -ne $commit) { throw '构建中提交发生变化，请重新执行' }
    $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    New-Item -ItemType Directory -Path $out | Out-Null
    Copy-Item -LiteralPath $zip -Destination $out
    if ((Get-FileHash -LiteralPath (Join-Path $out $zipName)).Hash -ne $hash) { throw '归档摘要不一致' }
    "$hash  $zipName" | Set-Content -Encoding ascii (Join-Path $out 'SHA256SUMS.txt')
    @{ commit = $commit; version = $version; sha256 = $hash; portable = 'passed'; live = 'unverified' } |
        ConvertTo-Json | Set-Content -Encoding utf8 (Join-Path $out 'candidate.json')
    Write-Output "候选目录 $out"
} finally {
    $temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    $expected = Join-Path $temp "PrismGate-candidate-$runId"
    if ((Test-Path -LiteralPath $work) -and (Resolve-Path -LiteralPath $work).Path -eq $expected) {
        Remove-Item -LiteralPath $work -Recurse -Force
    }
}
