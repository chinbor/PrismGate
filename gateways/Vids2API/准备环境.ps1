param(
    [switch]$Check,
    [switch]$Prepare
)

$ErrorActionPreference = 'Stop'
$gatewayName = 'Vids2API'
$importCheck = @'
import fastapi, uvicorn, pydantic, curl_cffi, cryptography, tomli, aiosqlite
try:
    import patchright  # noqa: F401
except ImportError:
    import playwright  # noqa: F401
'@
$reqFile = Join-Path $PSScriptRoot 'requirements.txt'
$venvPython = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'

if (-not $Check -and -not $Prepare) { $Check = $true }

function Test-GatewayRuntime {
    param([string]$PythonExe)
    if (-not $PythonExe -or -not (Test-Path -LiteralPath $PythonExe)) { return $false }
    try {
        $null = & $PythonExe -c $importCheck 2>&1
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

function Get-BootstrapPython {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        foreach ($ver in @('3.12', '3.13')) {
            $py = Get-Command "py" -ErrorAction SilentlyContinue
            if ($py) {
                $candidate = & py "-$ver" -c "import sys; print(sys.executable)" 2>$null
                if ($LASTEXITCODE -eq 0 -and $candidate) { return ([string]$candidate).Trim() }
            }
        }
        $sys = Get-Command python -ErrorAction SilentlyContinue
        if ($sys) { return $sys.Source }
        return $null
    } finally {
        $ErrorActionPreference = $prev
    }
}

Write-Host "$gatewayName 环境检查（只读）："
Write-Host "  网关 .venv: $venvPython  ready=$(Test-GatewayRuntime $venvPython)"
$appRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$portable = Join-Path $appRoot 'runtime\python\python.exe'
$manager = Join-Path $appRoot '.venv\Scripts\python.exe'
Write-Host "  便携 runtime: $portable  ready=$(Test-GatewayRuntime $portable)"
Write-Host "  管家 .venv 兼容回退: $manager  ready=$(Test-GatewayRuntime $manager)"
Write-Host "  启动导入：fastapi/uvicorn/pydantic/curl_cffi/cryptography，以及 patchright 或 playwright"
Write-Host "  目标 pins: pydantic==2.10.4 patchright==1.64.4 （准备脚本只写入网关 .venv，不改管家环境）"

if ($Check -and -not $Prepare) {
    if (Test-GatewayRuntime $venvPython) {
        Write-Host "$gatewayName 隔离环境已就绪。"
        exit 0
    }
    Write-Host "$gatewayName 隔离环境尚未就绪。显式准备命令：powershell -NoProfile -File `"$PSScriptRoot\准备环境.ps1`" -Prepare"
    exit 1
}

function Test-IsReparsePoint {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $false }
    $item = Get-Item -LiteralPath $Path -Force
    return [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
}

function Test-PathUnder {
    param([string]$Path, [string]$Root)
    if (-not $Path -or -not $Root) { return $false }
    $full = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    $base = [IO.Path]::GetFullPath($Root).TrimEnd('\')
    return $full.Equals($base, [StringComparison]::OrdinalIgnoreCase) -or $full.StartsWith($base + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Test-GatewayOwnedProcess {
    $root = [IO.Path]::GetFullPath($PSScriptRoot)
    $owned = $false
    Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe'" | ForEach-Object {
        $exe = [string]$_.ExecutablePath
        $cmd = [string]$_.CommandLine
        $exeOwned = Test-PathUnder -Path $exe -Root $root
        $cmdOwned = $cmd -and ($cmd -like "*$root*") -and ($cmd -like '*main.py*')
        if ($exeOwned -or $cmdOwned) { $owned = $true }
    }
    return $owned
}

function Test-PidBelongsToGateway {
    param([int]$ProcessId)
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$ProcessId" -ErrorAction SilentlyContinue
    if (-not $proc) { return $false }
    $root = [IO.Path]::GetFullPath($PSScriptRoot)
    if (Test-PathUnder -Path ([string]$proc.ExecutablePath) -Root $root) { return $true }
    $cmd = [string]$proc.CommandLine
    if ($cmd -and ($cmd -like "*$root*") -and ($cmd -like '*main.py*')) { return $true }
    return $false
}

if (Test-GatewayOwnedProcess) {
    throw "$gatewayName 正在运行，准备脚本不会停止服务。请先手动停止后再执行 -Prepare。"
}

$pidFile = Join-Path $PSScriptRoot 'service.pid'
if (Test-Path -LiteralPath $pidFile) {
    $pidText = (Get-Content -LiteralPath $pidFile -Raw).Trim()
    if ($pidText -match '^\d+$' -and (Test-PidBelongsToGateway -ProcessId ([int]$pidText))) {
        throw "$gatewayName 正在运行，准备脚本不会停止服务。请先手动停止后再执行 -Prepare。"
    }
}

if ((Test-IsReparsePoint (Join-Path $PSScriptRoot '.venv')) -or (Test-IsReparsePoint $venvPython)) {
    throw "$gatewayName 的 .venv 指向其他位置，拒绝写入以免改错环境。"
}

if (-not (Test-Path -LiteralPath $reqFile)) {
    throw "缺少 $reqFile"
}

if (-not (Test-Path -LiteralPath $venvPython)) {
    $bootstrap = Get-BootstrapPython
    if (-not $bootstrap) {
        throw "未找到可用于创建 $gatewayName .venv 的 Python。请安装 Python 3.12+ 后重试。"
    }
    Write-Host "正在创建 $gatewayName 独立 .venv（bootstrap=$bootstrap）"
    & $bootstrap -m venv (Join-Path $PSScriptRoot '.venv')
    if ($LASTEXITCODE -ne 0) { throw "创建 .venv 失败" }
}

Write-Host "正在向 $gatewayName .venv 安装 requirements.txt（不写入管家 .venv）"
& $venvPython -m pip install -r $reqFile
if ($LASTEXITCODE -ne 0) { throw "安装 $gatewayName 依赖失败" }
if (-not (Test-GatewayRuntime $venvPython)) {
    throw "$gatewayName .venv 安装完成但运行条件仍不满足"
}
Write-Host "$gatewayName 隔离环境准备完成：$venvPython"
Write-Host "如需浏览器登录，请另行执行：.\.venv\Scripts\python.exe -m patchright install chromium"
