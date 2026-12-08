# Restarts the shared dashboard (the "Markets dashboard" logon task) so it picks up Python changes.
# Stopping the task alone leaves the Python server running, so the process listening on port 8000 is stopped too.
Stop-ScheduledTask -TaskName "Markets dashboard"
Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue |
  ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2
Start-ScheduledTask -TaskName "Markets dashboard"
Write-Host "Restarting; the dashboard is back on http://localhost:8000 in about 10-20 seconds."
