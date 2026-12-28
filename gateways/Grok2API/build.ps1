$ErrorActionPreference = 'Stop'
$revision = '83e5579c6b637245744b6f9ba9ed7639925c7111'

function ConvertTo-GrokLongPath([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path)
    if ($full.StartsWith('\\?\')) { return $full }
    if ($full.StartsWith('\\')) { return '\\?\UNC\' + $full.Substring(2) }
    return '\\?\' + $full
}

function ConvertFrom-GrokLongPath([string]$Path) {
    if ($Path.StartsWith('\\?\UNC\')) { return '\\' + $Path.Substring(8) }
    if ($Path.StartsWith('\\?\')) { return $Path.Substring(4) }
    return $Path
}

function Test-GrokReparsePoint([string]$Path) {
    $attr = [IO.File]::GetAttributes((ConvertTo-GrokLongPath $Path))
    return [bool]($attr -band [IO.FileAttributes]::ReparsePoint)
}

function ConvertTo-GrokComparablePath([string]$Path) {
    $plain = (ConvertFrom-GrokLongPath $Path).Replace('/', '\')
    if (-not [IO.Path]::IsPathRooted($plain)) {
        $plain = [IO.Path]::GetFullPath($plain)
    }
    return $plain.TrimEnd('\')
}

function Test-GrokPathUnderRoot([string]$Path, [string]$Root) {
    $full = ConvertTo-GrokComparablePath $Path
    $rootFull = ConvertTo-GrokComparablePath $Root
    if ($full.Equals($rootFull, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    return $full.StartsWith($rootFull + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Test-GrokTempRootWritable([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    if (-not [IO.Directory]::Exists($Path)) { return $false }
    if (Test-GrokReparsePoint $Path) { return $false }
    $probe = Join-Path $Path ('prism-grok-probe-' + [guid]::NewGuid().ToString('N'))
    try {
        [void][IO.Directory]::CreateDirectory($probe)
    } catch {
        return $false
    }
    [IO.Directory]::Delete($probe, $false)
    return $true
}

function Get-GrokBuildTempRoot {
    $candidates = New-Object System.Collections.Generic.List[string]
    $userTemp = [IO.Path]::GetTempPath()
    if ($userTemp) { [void]$candidates.Add($userTemp) }
    if ($env:SystemDrive) {
        $drive = $env:SystemDrive.TrimEnd('\')
        [void]$candidates.Add($drive + '\Temp')
        [void]$candidates.Add($drive + '\tmp')
    }
    if ($env:SystemRoot) {
        [void]$candidates.Add((Join-Path $env:SystemRoot 'Temp'))
    }

    $best = $null
    $seen = @{}
    foreach ($raw in $candidates) {
        if ([string]::IsNullOrWhiteSpace($raw)) { continue }
        $full = [IO.Path]::GetFullPath($raw).TrimEnd('\')
        $key = $full.ToLowerInvariant()
        if ($seen.ContainsKey($key)) { continue }
        $seen[$key] = $true
        if (-not (Test-GrokTempRootWritable $full)) { continue }
        if (-not $best -or $full.Length -lt $best.Length) { $best = $full }
    }
    if (-not $best) { throw 'No writable temp root for Grok2API build' }
    return $best
}

function Assert-OwnedGrokWorkTree([string]$WorkPath, [string]$TempRoot, [string]$ExpectedLeaf) {
    if ([string]::IsNullOrWhiteSpace($WorkPath) -or [string]::IsNullOrWhiteSpace($TempRoot) -or [string]::IsNullOrWhiteSpace($ExpectedLeaf)) {
        throw 'Refusing to clean work tree without ownership data'
    }
    if ($ExpectedLeaf -notmatch '^prism-grok-[0-9a-f]{32}$') {
        throw "Refusing to clean non-owned work leaf: $ExpectedLeaf"
    }
    $full = [IO.Path]::GetFullPath($WorkPath).TrimEnd('\')
    $root = [IO.Path]::GetFullPath($TempRoot).TrimEnd('\')
    $leaf = Split-Path $full -Leaf
    if ($leaf -ne $ExpectedLeaf) {
        throw "Refusing to clean unexpected work leaf: $leaf"
    }
    $parent = [IO.Path]::GetFullPath((Split-Path $full -Parent)).TrimEnd('\')
    if (-not $parent.Equals($root, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Refusing out-of-bounds work tree: $full"
    }
    if (-not (Test-GrokPathUnderRoot $full $root)) {
        throw "Refusing out-of-bounds work tree: $full"
    }
    if (-not [IO.Directory]::Exists($full) -and -not [IO.File]::Exists($full)) {
        return $false
    }
    if (Test-GrokReparsePoint $full) {
        throw "Refusing to follow reparse work root: $full"
    }
    if (-not [IO.Directory]::Exists($full)) {
        throw "Owned work path is not a directory: $full"
    }
    return $true
}

function Remove-GrokOwnedEntry([string]$LongPath) {
    $attr = [IO.File]::GetAttributes($LongPath)
    $isDir = [bool]($attr -band [IO.FileAttributes]::Directory)
    $isReparse = [bool]($attr -band [IO.FileAttributes]::ReparsePoint)
    if ($attr -band [IO.FileAttributes]::ReadOnly) {
        [IO.File]::SetAttributes($LongPath, ($attr -band (-bnot [IO.FileAttributes]::ReadOnly)))
    }
    if ($isReparse) {
        # Delete the reparse point itself. Never recurse into the target.
        if ($isDir) {
            [IO.Directory]::Delete($LongPath, $false)
        } else {
            [IO.File]::Delete($LongPath)
        }
        return
    }
    if ($isDir) {
        throw "Remove-GrokOwnedEntry expected a file or reparse point: $LongPath"
    }
    [IO.File]::Delete($LongPath)
}

function Remove-OwnedGrokWorkTree([string]$WorkPath, [string]$TempRoot, [string]$ExpectedLeaf) {
    if (-not (Assert-OwnedGrokWorkTree $WorkPath $TempRoot $ExpectedLeaf)) { return }

    $rootLong = ConvertTo-GrokLongPath $WorkPath
    $pending = New-Object System.Collections.Generic.Stack[string]
    $directories = New-Object System.Collections.Generic.List[string]
    $pending.Push($rootLong)

    while ($pending.Count -gt 0) {
        $current = $pending.Pop()
        $plain = ConvertFrom-GrokLongPath $current
        if (-not (Test-GrokPathUnderRoot $plain $WorkPath)) {
            throw "Refusing out-of-bounds path during cleanup: $plain"
        }
        if (Test-GrokReparsePoint $plain) {
            throw "Refusing to follow reparse directory during cleanup: $plain"
        }
        [void]$directories.Add($current)
        foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($current)) {
            $entryPlain = ConvertFrom-GrokLongPath $entry
            if (-not (Test-GrokPathUnderRoot $entryPlain $WorkPath)) {
                throw "Refusing out-of-bounds child during cleanup: $entryPlain"
            }
            $attr = [IO.File]::GetAttributes($entry)
            $isDir = [bool]($attr -band [IO.FileAttributes]::Directory)
            $isReparse = [bool]($attr -band [IO.FileAttributes]::ReparsePoint)
            if ($isReparse -or -not $isDir) {
                Remove-GrokOwnedEntry $entry
                continue
            }
            $pending.Push($entry)
        }
    }

    $ordered = $directories | Sort-Object { $_.Length } -Descending
    foreach ($dir in $ordered) {
        $plain = ConvertFrom-GrokLongPath $dir
        if (-not (Test-GrokPathUnderRoot $plain $WorkPath)) {
            throw "Refusing out-of-bounds directory during cleanup: $plain"
        }
        if (Test-GrokReparsePoint $plain) {
            throw "Refusing to follow reparse directory during cleanup: $plain"
        }
        [IO.Directory]::Delete($dir, $false)
    }

    if ([IO.Directory]::Exists($rootLong) -or [IO.File]::Exists($rootLong)) {
        throw "Failed to remove owned work tree: $WorkPath"
    }
}

$tempRoot = Get-GrokBuildTempRoot
$ownedLeaf = 'prism-grok-' + [guid]::NewGuid().ToString('N')
$work = Join-Path $tempRoot $ownedLeaf
$oldCgo = $env:CGO_ENABLED
$created = $false
$buildError = $null
$cleanupError = $null

try {
    New-Item -ItemType Directory -Path $work | Out-Null
    $created = $true
    if (-not (Assert-OwnedGrokWorkTree $work $tempRoot $ownedLeaf)) {
        throw "Created work tree is missing: $work"
    }
    Push-Location $work
    try {
        git clone --quiet --depth 1 --branch v3.2.0 https://github.com/chenyme/grok2api.git .
        if ($LASTEXITCODE -or (git rev-parse HEAD) -ne $revision) { throw 'Unexpected Grok2API revision' }
        Set-Location frontend
        npx.cmd --yes pnpm@11.5.2 install --frozen-lockfile
        if ($LASTEXITCODE) { throw 'pnpm install failed' }
        npx.cmd --yes pnpm@11.5.2 build
        if ($LASTEXITCODE) { throw 'frontend build failed' }
        Set-Location ../backend
        $env:CGO_ENABLED = '0'
        go build -buildvcs=false -trimpath -ldflags="-s -w" -o ../grok2api.exe ./cmd/grok2api
        if ($LASTEXITCODE) { throw 'Go build failed' }
        New-Item -ItemType Directory -Force (Join-Path $PSScriptRoot 'frontend/dist') | Out-Null
        Copy-Item ../frontend/dist/* (Join-Path $PSScriptRoot 'frontend/dist') -Recurse -Force
        Copy-Item ../grok2api.exe $PSScriptRoot -Force
    } finally {
        Pop-Location
    }
} catch {
    $buildError = $_
} finally {
    $env:CGO_ENABLED = $oldCgo
    if ($created) {
        try {
            Remove-OwnedGrokWorkTree $work $tempRoot $ownedLeaf
        } catch {
            $cleanupError = $_
        }
    }
}

if ($buildError -and $cleanupError) {
    throw ("Grok2API build failed: {0}; cleanup also failed: {1}" -f $buildError.Exception.Message, $cleanupError.Exception.Message)
}
if ($cleanupError) { throw $cleanupError }
if ($buildError) { throw $buildError }
