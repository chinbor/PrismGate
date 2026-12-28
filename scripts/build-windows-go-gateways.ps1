# Build Windows Go gateways from pinned, verifiable source revisions.
# Clones into a temp directory and writes binaries only to -OutDir.
# Does not modify vendored gateways/, running processes, or local account data.
param(
    [Parameter(Mandatory = $true)]
    [string]$OutDir,
    [switch]$SkipAIStudio2API
)

$ErrorActionPreference = 'Stop'

$pins = @{
    AIStudio2API = @{
        Repo     = 'https://github.com/Mag1cFall/AIStudio2API.git'
        Revision = 'e1e9ae6f3f6c5f14c89428490ef41c7a75249228'
        Exe      = 'aistudio2api.exe'
    }
    Gemini2API = @{
        Repo     = 'https://github.com/Mag1cFall/Gemini-Web2API.git'
        Revision = '6d24335cb1a4a56612179e9b01f2b73425b8b1e0'
        Exe      = 'gemini-web2api.exe'
    }
    FlowMusic2API = @{
        Repo     = 'https://github.com/genz27/FlowMusic2API.git'
        Revision = '5cbfe19dcc04e8d8f4dd21871581ab8b49de69ba'
        Exe      = 'flowmusic2api.exe'
    }
}

$spiderMonkey = 'v159.0-aistudio2api.7'
$libwebp = 'v1.6.0-aistudio2api.1'
$llvmMingw = '20261020'

function Get-FullPath([string]$Path) {
    return [IO.Path]::GetFullPath($Path)
}

function Assert-SafeOutDir([string]$Path) {
    $full = Get-FullPath $Path
    $repo = Get-FullPath (Join-Path $PSScriptRoot '..')
    $gateways = Get-FullPath (Join-Path $repo 'gateways')
    if ($full.StartsWith($gateways, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing to write build output into live gateways directory: $full"
    }
    return $full
}

function Invoke-Native {
    param(
        [Parameter(Mandatory = $true)]
        [string]$FilePath,
        [string[]]$ArgumentList = @(),
        [string]$FailureMessage = '',
        [switch]$PassThru
    )
    # Resolve first so a missing tool still raises CommandNotFound under Stop.
    $null = Get-Command -Name $FilePath -ErrorAction Stop
    $prevEap = $ErrorActionPreference
    $nativePref = Get-Variable -Name PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue
    $prevNative = $null
    if ($null -ne $nativePref) {
        $prevNative = $PSNativeCommandUseErrorActionPreference
        # pwsh 7.3+ can promote native stderr when this is $true; keep exit-code checks instead.
        $PSNativeCommandUseErrorActionPreference = $false
    }
    # Windows PowerShell 5.1 turns native stderr into a terminating NativeCommandError
    # when Stop is set and the error stream is redirected or merged. npm/npx/vite write
    # normal progress to stderr, so only this invocation is relaxed.
    $ErrorActionPreference = 'Continue'
    try {
        if ($PassThru) {
            $output = & $FilePath @ArgumentList
        } else {
            & $FilePath @ArgumentList
            $output = $null
        }
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
        if ($null -ne $nativePref) {
            $PSNativeCommandUseErrorActionPreference = $prevNative
        }
    }
    if ($code -ne 0) {
        if ($FailureMessage) { throw $FailureMessage }
        throw "$FilePath $($ArgumentList -join ' ') failed with exit code $code"
    }
    if ($PassThru) { return $output }
}

function Invoke-Git([string[]]$GitArgs) {
    Invoke-Native -FilePath git -ArgumentList $GitArgs -FailureMessage "git $($GitArgs -join ' ') failed"
}

function Get-PinnedSource([string]$Repo, [string]$Revision, [string]$Dest) {
    New-Item -ItemType Directory -Path $Dest | Out-Null
    Invoke-Git @('-C', $Dest, 'init', '--quiet')
    Invoke-Git @('-C', $Dest, 'remote', 'add', 'origin', $Repo)
    Invoke-Git @('-C', $Dest, 'fetch', '--quiet', '--depth', '1', 'origin', $Revision)
    Invoke-Git @('-C', $Dest, 'checkout', '--quiet', '--detach', 'FETCH_HEAD')
    $got = (Invoke-Native -FilePath git -ArgumentList @('-C', $Dest, 'rev-parse', 'HEAD') -FailureMessage "git -C $Dest rev-parse HEAD failed" -PassThru | Out-String).Trim()
    if ($got -ne $Revision) {
        throw "Unexpected revision for $Repo : got $got, want $Revision"
    }
}

function Assert-AIStudioTtsFix([string]$SourceDir) {
    $models = Join-Path $SourceDir 'internal/aistudio/models.go'
    $text = Get-Content -LiteralPath $models -Raw -Encoding utf8
    $needle = 'if kind == 2 && !background && model.Capabilities["speech_route"] && slices.Contains(model.Methods, "generateContent")'
    if ($text.IndexOf($needle) -lt 0) {
        throw "Pinned AIStudio2API source is missing the TTS GenerateContent routing fix"
    }
}

function Apply-PrismFlowMusicPatches([string]$SourceDir) {
    # Pinned upstream 5cbfe19 does not include PrismGate's cookie-fallback refresh.
    # Overlay the vendored files after verifying the pin, then fail closed if the patch is missing.
    $repo = Get-FullPath (Join-Path $PSScriptRoot '..')
    $vendored = Join-Path $repo 'gateways/FlowMusic2API'
    $files = @(
        'internal/service/accounts.go',
        'internal/service/flowmusic.go',
        'internal/service/flowmusic_test.go'
    )
    foreach ($rel in $files) {
        $src = Join-Path $vendored $rel
        $dst = Join-Path $SourceDir $rel
        if (-not (Test-Path -LiteralPath $src)) {
            throw "Missing PrismGate FlowMusic2API patch source: $src"
        }
        Copy-Item -LiteralPath $src -Destination $dst -Force
    }
    Assert-FlowMusicCookieFallback $SourceDir
}

function Assert-FlowMusicCookieFallback([string]$SourceDir) {
    $accounts = Get-Content -LiteralPath (Join-Path $SourceDir 'internal/service/accounts.go') -Raw -Encoding utf8
    $client = Get-Content -LiteralPath (Join-Path $SourceDir 'internal/service/flowmusic.go') -Raw -Encoding utf8
    $tests = Get-Content -LiteralPath (Join-Path $SourceDir 'internal/service/flowmusic_test.go') -Raw -Encoding utf8
    if ($accounts.IndexOf('refresh_token / Google provider_token 失效时') -lt 0) {
        throw 'FlowMusic2API source is missing the cookie-fallback credential refresh patch'
    }
    if ($client.IndexOf('refreshSupabaseFromCookieCredentials') -lt 0) {
        throw 'FlowMusic2API source is missing refreshSupabaseFromCookieCredentials'
    }
    if ($tests.IndexOf('TestRefreshAccountFallsBackToCookiesWhenProviderBearerUnauthorized') -lt 0) {
        throw 'FlowMusic2API source is missing the cookie-fallback refresh test'
    }
}

function Get-Pnpm {
    $pnpm = Get-Command pnpm -ErrorAction SilentlyContinue
    if ($pnpm) { return $pnpm.Source }
    $npx = Get-Command npx.cmd -ErrorAction SilentlyContinue
    if (-not $npx) { $npx = Get-Command npx -ErrorAction SilentlyContinue }
    if (-not $npx) { throw 'pnpm or npx is required to build Gemini2API frontend' }
    return $npx.Source
}

function Invoke-Pnpm([string]$WorkingDirectory, [string[]]$PnpmArgs) {
    $tool = Get-Pnpm
    Push-Location $WorkingDirectory
    try {
        if ((Split-Path $tool -Leaf) -match '^npx') {
            Invoke-Native -FilePath $tool -ArgumentList (@('--yes', 'pnpm') + $PnpmArgs) -FailureMessage "pnpm $($PnpmArgs -join ' ') failed"
        } else {
            Invoke-Native -FilePath $tool -ArgumentList $PnpmArgs -FailureMessage "pnpm $($PnpmArgs -join ' ') failed"
        }
    } finally {
        Pop-Location
    }
}

function Ensure-MingwClang([string]$WorkRoot) {
    $clang = Get-Command 'x86_64-w64-mingw32-clang' -ErrorAction SilentlyContinue
    if ($clang) { return $clang.Source }
    $dest = Join-Path $WorkRoot 'llvm-mingw'
    $zip = Join-Path $WorkRoot "llvm-mingw-$llvmMingw-ucrt-x86_64.zip"
    $url = "https://github.com/mstorsjo/llvm-mingw/releases/download/$llvmMingw/llvm-mingw-$llvmMingw-ucrt-x86_64.zip"
    Invoke-WebRequest -Uri $url -OutFile $zip
    Expand-Archive -Path $zip -DestinationPath $dest -Force
    $bin = Get-ChildItem -Path $dest -Recurse -Filter 'x86_64-w64-mingw32-clang.exe' | Select-Object -First 1
    if (-not $bin) { throw 'llvm-mingw clang was not found after extract' }
    $env:PATH = $bin.Directory.FullName + [IO.Path]::PathSeparator + $env:PATH
    return $bin.FullName
}

function Remove-WorkTree([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path)
    if (-not (Test-Path -LiteralPath $full)) { return }
    $long = '\\?\' + $full
    cmd.exe /c "rmdir /s /q `"$long`"" | Out-Null
    if (Test-Path -LiteralPath $full) {
        $empty = Join-Path ([IO.Path]::GetTempPath()) ('prism-empty-' + [guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $empty | Out-Null
        try {
            robocopy $empty $full /MIR /NFL /NDL /NJH /NJS /NC /NS | Out-Null
        } finally {
            Remove-Item -LiteralPath $empty -Force -ErrorAction SilentlyContinue
        }
        Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $full) {
        Write-Warning "Could not fully remove temp work tree $full"
    }
}

function Expand-TarGz([string]$Url, [string]$Dest) {
    New-Item -ItemType Directory -Force -Path $Dest | Out-Null
    $archive = Join-Path $Dest 'archive.tar.gz'
    Invoke-WebRequest -Uri $Url -OutFile $archive
    Invoke-Native -FilePath tar -ArgumentList @('-xzf', $archive, '-C', $Dest) -FailureMessage "Failed to extract $Url"
    Remove-Item -LiteralPath $archive -Force
}

$outFull = Assert-SafeOutDir $OutDir
New-Item -ItemType Directory -Force -Path $outFull | Out-Null

$work = Join-Path ([IO.Path]::GetTempPath()) ('prism-wingw-' + [guid]::NewGuid().ToString('N'))
$old = @{
    CGO_ENABLED  = $env:CGO_ENABLED
    CC           = $env:CC
    CXX          = $env:CXX
    CGO_CPPFLAGS = $env:CGO_CPPFLAGS
    CGO_LDFLAGS  = $env:CGO_LDFLAGS
}
New-Item -ItemType Directory -Path $work | Out-Null

try {
    $aiDir = Join-Path $work 'AIStudio2API'
    $gmDir = Join-Path $work 'Gemini2API'
    $fmDir = Join-Path $work 'FlowMusic2API'

    if (-not $SkipAIStudio2API) {
        Get-PinnedSource $pins.AIStudio2API.Repo $pins.AIStudio2API.Revision $aiDir
        Assert-AIStudioTtsFix $aiDir
    }
    Get-PinnedSource $pins.Gemini2API.Repo $pins.Gemini2API.Revision $gmDir
    Get-PinnedSource $pins.FlowMusic2API.Repo $pins.FlowMusic2API.Revision $fmDir
    Apply-PrismFlowMusicPatches $fmDir

    # Gemini2API: frontend dist is gitignored upstream, so build it from the pinned tree.
    Invoke-Pnpm (Join-Path $gmDir 'web') @('install', '--frozen-lockfile')
    Invoke-Pnpm (Join-Path $gmDir 'web') @('run', 'build')
    $gmDist = Join-Path $gmDir 'internal/webui/dist'
    if (-not (Test-Path (Join-Path $gmDist 'index.html'))) {
        $webDist = Join-Path $gmDir 'web/dist'
        if (-not (Test-Path (Join-Path $webDist 'index.html'))) {
            throw 'Gemini2API frontend build did not produce dist/index.html'
        }
        New-Item -ItemType Directory -Force -Path $gmDist | Out-Null
        Copy-Item (Join-Path $webDist '*') $gmDist -Recurse -Force
    }
    Push-Location $gmDir
    try {
        $env:CGO_ENABLED = '0'
        Invoke-Native -FilePath go -ArgumentList @('build', '-trimpath', '-tags', 'production,nomsgpack', '-ldflags', '-s -w -H windowsgui', '-o', (Join-Path $outFull $pins.Gemini2API.Exe), './cmd/gemini-web2api') -FailureMessage 'Gemini2API go build failed'
    } finally {
        Pop-Location
    }

    # FlowMusic2API: pure Go server from the pinned 5cbfe19 tree.
    Push-Location $fmDir
    try {
        $env:CGO_ENABLED = '0'
        Invoke-Native -FilePath go -ArgumentList @('build', '-trimpath', '-ldflags', '-s -w', '-o', (Join-Path $outFull $pins.FlowMusic2API.Exe), './cmd/server') -FailureMessage 'FlowMusic2API go build failed'
    } finally {
        Pop-Location
    }

    # AIStudio2API: official latest v0.4.2 is e0f1c3a and lags the TTS fix in af8df1b.
    # CI may skip this block and use the workflow's digest-verified pinned source step instead.
    if (-not $SkipAIStudio2API) {
        Push-Location (Join-Path $aiDir 'web')
        try {
            Invoke-Native -FilePath npm -ArgumentList @('ci', '--no-audit', '--no-fund') -FailureMessage 'AIStudio2API npm ci failed'
            Invoke-Native -FilePath npm -ArgumentList @('run', 'build') -FailureMessage 'AIStudio2API frontend build failed'
        } finally {
            Pop-Location
        }
        if (-not (Test-Path (Join-Path $aiDir 'internal/webui/dist/index.html'))) {
            throw 'AIStudio2API frontend build did not produce internal/webui/dist/index.html'
        }

        $clang = Ensure-MingwClang $work
        $smDir = Join-Path $work 'spidermonkey'
        $wpDir = Join-Path $work 'libwebp'
        Expand-TarGz "https://github.com/Mag1cFall/firefox/releases/download/$spiderMonkey/spidermonkey-$spiderMonkey-windows-amd64.tar.gz" $smDir
        Expand-TarGz "https://github.com/Mag1cFall/libwebp/releases/download/$libwebp/libwebp-$libwebp-windows-amd64.tar.gz" $wpDir

        Push-Location $aiDir
        try {
            $env:CGO_ENABLED = '1'
            $env:CC = 'x86_64-w64-mingw32-clang'
            $env:CXX = 'x86_64-w64-mingw32-clang++'
            $env:CGO_CPPFLAGS = "-I$smDir\include -I$wpDir\include"
            $env:CGO_LDFLAGS = "-L$smDir\lib -L$wpDir\lib"
            Invoke-Native -FilePath go -ArgumentList @('build', '-trimpath', '-tags', 'desktop,production', '-ldflags', '-s -w -H windowsgui -X github.com/Mag1cFall/AIStudio2API/internal/app.version=v0.4.3', '-o', (Join-Path $outFull $pins.AIStudio2API.Exe), './cmd/aistudio2api') -FailureMessage 'AIStudio2API go build failed'
        } finally {
            Pop-Location
        }
    }

    $manifest = [ordered]@{
        aistudio2api  = $pins.AIStudio2API.Revision
        gemini2api    = $pins.Gemini2API.Revision
        flowmusic2api = $pins.FlowMusic2API.Revision
        clang         = $llvmMingw
    }
    $manifestPath = Join-Path $outFull 'gateway-source-pins.json'
    ($manifest | ConvertTo-Json) | Set-Content -Encoding utf8 -Path $manifestPath

    $required = @($pins.Gemini2API.Exe, $pins.FlowMusic2API.Exe)
    if (-not $SkipAIStudio2API) { $required = @($pins.AIStudio2API.Exe) + $required }
    foreach ($name in $required) {
        $exe = Join-Path $outFull $name
        if (-not (Test-Path -LiteralPath $exe)) { throw "Missing built binary $name" }
        Get-Item -LiteralPath $exe | Select-Object Name, Length
    }
} finally {
    foreach ($key in $old.Keys) {
        if ($null -eq $old[$key] -or $old[$key] -eq '') {
            Remove-Item -Path "Env:$key" -ErrorAction SilentlyContinue
        } else {
            Set-Item -Path "Env:$key" -Value $old[$key]
        }
    }
    if (Test-Path -LiteralPath $work) {
        $resolved = (Resolve-Path -LiteralPath $work).Path
        if ($resolved -eq [IO.Path]::GetFullPath($work) -and (Split-Path $resolved -Leaf) -match '^prism-wingw-[0-9a-f]{32}$') {
            Remove-WorkTree $resolved
        }
    }
}
