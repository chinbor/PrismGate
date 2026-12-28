$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$next = Join-Path $root 'desktop-next'
$electron = Join-Path $next 'node_modules/electron/dist/electron.exe'
if ((Test-Path $electron) -and (Test-Path (Join-Path $next 'dist/main.cjs'))) {
    $saved = $env:ELECTRON_RUN_AS_NODE
    try {
        Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        Start-Process -FilePath $electron -ArgumentList '.' -WorkingDirectory $next -WindowStyle Hidden
    } finally {
        $env:ELECTRON_RUN_AS_NODE = $saved
    }
    return
}
$py = Join-Path $root '.venv\Scripts\pythonw.exe'
if (-not (Test-Path $py)) { $py = 'pythonw.exe' }
$appPy = Join-Path $root 'app.py'
Start-Process -WindowStyle Hidden -FilePath $py -ArgumentList "`"$appPy`"" -WorkingDirectory $root
Write-Host "已启动 2API 桌面管家 (http://127.0.0.1:18999/)"
