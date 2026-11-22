param([int]$Port=8505)
$ErrorActionPreference='Stop'
$taskRoot=Split-Path -Parent $PSScriptRoot
$taskPython=Join-Path $taskRoot '.venv-forex\Scripts\python.exe'
$taskScript=Join-Path $PSScriptRoot 'forex-tokyo-forward.py'
$taskData=Join-Path $taskRoot 'data\forex-tokyo-forward'
$taskUrl="http://127.0.0.1:$Port/api/status"
try {
    $existing=Invoke-RestMethod -Uri $taskUrl -TimeoutSec 2
    if($existing.appId -eq 'tokyo-forward-readonly-v1') { Write-Output "Already running: http://127.0.0.1:$Port/"; exit 0 }
} catch {}
New-Item -ItemType Directory -Path $taskData -Force | Out-Null
$taskProcess=Start-Process -FilePath $taskPython -ArgumentList @('-u',('"'+$taskScript+'"'),'--port',"$Port") -WorkingDirectory $taskRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $taskData 'observer.stdout.log') -RedirectStandardError (Join-Path $taskData 'observer.stderr.log') -PassThru
$taskProcess.Id | Set-Content -LiteralPath (Join-Path $taskData 'observer.pid')
for($attempt=0;$attempt -lt 25;$attempt++) {
    Start-Sleep -Milliseconds 500
    if($taskProcess.HasExited) { throw "Observer exited. Read data/forex-tokyo-forward/observer.stderr.log" }
    try {
        $status=Invoke-RestMethod -Uri $taskUrl -TimeoutSec 1
        if($status.appId -eq 'tokyo-forward-readonly-v1' -and $status.startedAt) {
            Write-Output ("Running: http://127.0.0.1:$Port/ | "+$status.state)
            exit 0
        }
    } catch {}
}
throw 'Observer did not finish startup. Check its saved logs.'
