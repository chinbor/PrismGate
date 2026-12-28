param(
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'

$port = 8009
$gatewayName = 'Flow2API'
$importCheck = 'import fastapi, uvicorn, pydantic, bcrypt, curl_cffi, httpx, tomli'
$prepareHint = "请先运行：powershell -NoProfile -File `"$PSScriptRoot\准备环境.ps1`" -Prepare"

function Test-GatewayRuntime {
    param([string]$PythonExe, [string]$ImportStatement)
    if (-not $PythonExe -or -not (Test-Path -LiteralPath $PythonExe)) { return $false }
    try {
        $null = & $PythonExe -c $ImportStatement 2>&1
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

function Resolve-Flow2ApiPython {
    $appRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
    $candidates = @(
        @{ Mode = 'gateway_venv'; Path = (Join-Path $PSScriptRoot '.venv\Scripts\python.exe'); Fallback = $false },
        @{ Mode = 'portable_runtime'; Path = (Join-Path $appRoot 'runtime\python\python.exe'); Fallback = $false },
        @{ Mode = 'manager_venv'; Path = (Join-Path $appRoot '.venv\Scripts\python.exe'); Fallback = $true }
    )
    $sys = Get-Command python -ErrorAction SilentlyContinue
    if ($sys) {
        $candidates += @{ Mode = 'system_python'; Path = $sys.Source; Fallback = $true }
    }

    foreach ($cand in $candidates) {
        if (-not (Test-Path -LiteralPath $cand.Path)) { continue }
        if (Test-GatewayRuntime -PythonExe $cand.Path -ImportStatement $importCheck) {
            return $cand
        }
        Write-Warning "$gatewayName 跳过 $($cand.Mode)：解释器存在但未满足运行条件，启动过程不会改写该环境。"
    }
    return $null
}

$resolved = Resolve-Flow2ApiPython
if (-not $resolved) {
    throw "$gatewayName 未找到已满足运行条件的 Python。$prepareHint 。不会向管家 .venv 或系统环境自动安装网关依赖。"
}
$python = $resolved.Path
if ($resolved.Fallback) {
    Write-Warning "$gatewayName 正在使用兼容回退解释器（$($resolved.Mode)）：$python 。该回退只在依赖已可导入时启用，不会自动安装或改版本。建议尽快执行：$prepareHint"
} else {
    Write-Host "$gatewayName 使用隔离运行时（$($resolved.Mode)）：$python"
}

if ($CheckOnly) {
    Write-Host "$gatewayName 环境检查通过：$($resolved.Mode)"
    exit 0
}

$client = [Net.Sockets.TcpClient]::new()
try {
    if ($client.ConnectAsync('127.0.0.1', $port).Wait(800) -and $client.Connected) {
        Write-Host "Flow2API 网关已运行：http://127.0.0.1:$port"
        exit 0
    }
} catch { } finally {
    $client.Dispose()
}

$mainPy = Join-Path $PSScriptRoot 'main.py'
$stdout = Join-Path $PSScriptRoot 'service.stdout.log'
$stderr = Join-Path $PSScriptRoot 'service.stderr.log'
$pidFile = Join-Path $PSScriptRoot 'service.pid'

# Windows 中文路径下 curl_cffi(libcurl) 无法直接打开含中文路径的 certifi/cacert.pem (curl error 77)
try {
    $certSrc = (& $python -c "import certifi; print(certifi.where())" 2>$null | Select-Object -First 1).Trim()
    if ($certSrc -and (Test-Path $certSrc)) {
        $asciiDir = Join-Path $env:PUBLIC 'GatewayManager'
        New-Item -ItemType Directory -Path $asciiDir -Force | Out-Null
        $asciiCa = Join-Path $asciiDir 'cacert.pem'
        if (-not (Test-Path $asciiCa) -or ((Get-Item $certSrc).Length -ne (Get-Item $asciiCa).Length)) {
            Copy-Item -Path $certSrc -Destination $asciiCa -Force
        }
        $env:CURL_CA_BUNDLE = $asciiCa
        $env:SSL_CERT_FILE = $asciiCa
        $env:REQUESTS_CA_BUNDLE = $asciiCa
    }
} catch { }
if (-not $env:CURL_CA_BUNDLE) {
    $caBundle = 'D:\Git\ucrt64\etc\ssl\certs\ca-bundle.crt'
    if (Test-Path $caBundle) {
        $env:CURL_CA_BUNDLE = $caBundle
        $env:SSL_CERT_FILE = $caBundle
        $env:REQUESTS_CA_BUNDLE = $caBundle
    }
}
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'

$proc = Start-Process -FilePath $python `
    -ArgumentList "-u `"$mainPy`"" `
    -WorkingDirectory $PSScriptRoot `
    -WindowStyle Hidden `
    -RedirectStandardOutput $stdout `
    -RedirectStandardError $stderr `
    -PassThru

Set-Content -Path $pidFile -Value $proc.Id -Encoding ASCII

for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Milliseconds 600
    if ($proc.HasExited) {
        throw "Flow2API 启动失败，请查看日志：$stderr"
    }
    try {
        $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2
        if ($resp) {
            Write-Host "Flow2API 网关已启动：http://127.0.0.1:$port"
            Write-Host "管理后台：http://127.0.0.1:$port/manage"
            Write-Host "测试页面：http://127.0.0.1:$port/test"
            exit 0
        }
    } catch { }
}

throw "Flow2API 启动超时，请查看日志：$stdout / $stderr"
