# Starts the dashboard on http://localhost:8000 (this PC only; Tailscale Funnel relays it to the public link).
# Run from anywhere:  powershell -ExecutionPolicy Bypass -File start.ps1
# -Log writes output to server.log instead of the console (used by the "Markets dashboard" logon task).
param([switch]$Log)
Set-Location $PSScriptRoot
$localVenvPy = "$env:LOCALAPPDATA\MarketsDashboard\venv\Scripts\python.exe"
$py = if (Test-Path $localVenvPy) { $localVenvPy } else { "$PSScriptRoot\.venv\Scripts\python.exe" }
$uv = @("-m", "uvicorn", "server:app", "--host", "127.0.0.1", "--port", "8000")
if ($Log) { & $py @uv *> "$PSScriptRoot\server.log" } else { & $py @uv }
