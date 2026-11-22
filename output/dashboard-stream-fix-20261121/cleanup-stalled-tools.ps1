$ErrorActionPreference = 'Stop'
$taskStalled = Get-CimInstance Win32_Process | Where-Object {
    $_.Name -eq 'powershell.exe' -and $_.ParentProcessId -eq 47352 -and $_.ProcessId -ne $PID -and (
        $_.CommandLine -match 'node --check output/dashboard-stream-fix-20261121/stage-v2/public/app.js' -or
        $_.CommandLine -match 'gcloud\.cmd compute scp.*dashboard-stream-v2' -or
        $_.CommandLine -match 'Checking browser script'
    )
}
foreach ($taskProcess in $taskStalled) {
    Stop-Process -Id $taskProcess.ProcessId -Force -ErrorAction SilentlyContinue
}
Write-Output ('Closed stalled task shells: ' + @($taskStalled).Count)
