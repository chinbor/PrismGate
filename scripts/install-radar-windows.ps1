param([Parameter(Mandatory)][ValidatePattern('^mcp:[0-9a-f-]{36}$')][string]$Thread,
      [ValidatePattern('^(mcp:)?[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$')][string]$Dispatcher)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$python = (Get-Command python.exe -CommandType Application | Select-Object -First 1).Source
if (!(Test-Path "$HOME\.t3\bin\t3.cmd")) { throw 'Missing T3 CLI' }
$account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$scheduler = New-Object -ComObject Schedule.Service
$scheduler.Connect()
$folder = $scheduler.GetFolder('\')
$name = 'PrismGate-Radar-Recovery'
$task = $scheduler.NewTask(0)
$task.RegistrationInfo.Description = 'PrismGate daily radar recovery (interactive user only)'
$task.Principal.UserId = $account
$task.Principal.LogonType = 3
$task.Principal.RunLevel = 0
$task.Settings.StartWhenAvailable = $true
$task.Settings.DisallowStartIfOnBatteries = $false
$task.Settings.StopIfGoingOnBatteries = $false
$task.Settings.MultipleInstances = 2
$task.Settings.ExecutionTimeLimit = 'PT15M'
$daily = $task.Triggers.Create(2)
$daily.StartBoundary = '2026-01-01T12:25:00+08:00'
$daily.DaysInterval = 1
$daily.Repetition.Interval = 'PT30M'
$daily.Repetition.Duration = 'PT11H45M'
$login = $task.Triggers.Create(9)
$login.UserId = $account
$login.Delay = 'PT1M'
$action = $task.Actions.Create(0)
$action.Path = (Join-Path (Split-Path $python) 'pythonw.exe')
if (!(Test-Path $action.Path)) { throw 'Missing pythonw.exe' }
$action.WorkingDirectory = $root
$action.Arguments = "-m scripts.radar_windows $Thread"
if ($Dispatcher) { $action.Arguments += " --dispatcher $Dispatcher" }
$folder.RegisterTaskDefinition($name, $task, 2, $account, $null, 3) | Select-Object Name,NextRunTime
