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
throw 'PrismGate desktop missing. Run npm ci and npm run build in desktop-next.'
