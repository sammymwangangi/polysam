$ErrorActionPreference='Stop'
$taskRoot=Split-Path -Parent $PSScriptRoot
$taskPidFile=Join-Path $taskRoot 'data\forex-tokyo-forward\observer.pid'
if(-not (Test-Path -LiteralPath $taskPidFile)) { Write-Output 'No observer PID file.'; exit 0 }
$taskProcessId=[int](Get-Content -LiteralPath $taskPidFile)
$taskProcess=Get-CimInstance Win32_Process -Filter "ProcessId=$taskProcessId" -ErrorAction SilentlyContinue
if(-not $taskProcess) { Write-Output 'Observer is already stopped.'; exit 0 }
$taskExpected=Join-Path $PSScriptRoot 'forex-tokyo-forward.py'
if(-not $taskProcess.CommandLine.Contains($taskExpected)) { throw 'PID belongs to another process; nothing stopped.' }
Stop-Process -Id $taskProcessId
Write-Output 'Forward observer stopped. Saved quotes and observations are retained.'
