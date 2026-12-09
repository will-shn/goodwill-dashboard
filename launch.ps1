# Opens GoodWill as a frameless native WebView2 desktop window (falling back to Edge --app if pywebview is missing).
# Starts the server in the background if it isn't already running, and stops it again when you close the window.
param([switch]$Tray, [string]$Open = "", [switch]$TickerBar)
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
# 127.0.0.1, not "localhost": Windows tries IPv6 first for localhost and every connection then waits ~0.2 s
$url = "http://127.0.0.1:8000/app.html"

# uvicorn opens the port only once the app has started, so an open port means ready (IPv4, as the server binds)
function Test-Up { $c = New-Object Net.Sockets.TcpClient; try { $c.Connect("127.0.0.1", 8000); $true } catch { $false } finally { $c.Close() } }

$localVenvPy = "$env:LOCALAPPDATA\MarketsDashboard\venv\Scripts\python.exe"
$localVenvPyw = "$env:LOCALAPPDATA\MarketsDashboard\venv\Scripts\pythonw.exe"
$py = if (Test-Path $localVenvPy) { $localVenvPy } else { "$PSScriptRoot\.venv\Scripts\python.exe" }
$pyw = if (Test-Path $localVenvPyw) { $localVenvPyw } else { $py }

function Start-Server {
  $a = @{FilePath = $py; PassThru = $true; WindowStyle = "Hidden"; ArgumentList = @("-m", "uvicorn", "server:app", "--host", "127.0.0.1", "--port", "8000")}
  try { Start-Process @a -RedirectStandardError "$PSScriptRoot\server.log" -RedirectStandardOutput "$PSScriptRoot\server.out.log" }
  catch { Start-Process @a }  # the log files still held by a server that's on its way out
}

# While the window is open, keep a server up. Closing a window stops the server its launcher started, and a window
# reopened in the same second or two finds that server still answering, reuses it, and is left with none once it
# stops ("Failed to fetch", Dec 9 2026). So check every second, and start our own (stopped with our window) if needed.
function Watch-Server {
  if ($script:server -and $script:server.HasExited) { $script:server = $null }
  if (-not $script:server -and -not (Test-Up)) { $script:server = Start-Server }
}

$server = $null
$startUrl = $url
if (-not (Test-Up)) {
  $server = Start-Server
  $splash = Join-Path $PSScriptRoot "static\loading.html"
  if (Test-Path $splash) {
    $startUrl = ([System.Uri]$splash).AbsoluteUri
  } else {
    for ($i = 0; $i -lt 600 -and -not (Test-Up); $i++) { Start-Sleep -Milliseconds 50 }
  }
}

# Pre-compile AppId.dll if needed so desktop.py / Edge fallback can set taskbar identity
try {
  $dll = "$env:LOCALAPPDATA\MarketsDashboard\AppId.dll"
  $cs = "$PSScriptRoot\AppId.cs"
  if (-not (Test-Path $dll) -or ((Get-Item $cs).LastWriteTimeUtc -gt (Get-Item $dll).LastWriteTimeUtc)) {
    New-Item -ItemType Directory -Force -Path (Split-Path $dll) | Out-Null
    Add-Type -Path $cs -OutputAssembly $dll
  }
} catch {}

$desktopPy = Join-Path $PSScriptRoot "desktop.py"
$hasWebview = $false
if (Test-Path $desktopPy) {
  try {
    & $py -c "import webview" 2>$null
    if ($LASTEXITCODE -eq 0) { $hasWebview = $true }
  } catch {}
}

if ($hasWebview) {
  $pyArgs = @("`"$desktopPy`"", "--url", "`"$startUrl`"")
  if ($Tray) { $pyArgs += "--tray" }
  if ($Open) { $pyArgs += @("--open", "`"$Open`"") }
  if ($TickerBar) { $pyArgs += "--tickerbar" }
  $proc = Start-Process $pyw -PassThru -WindowStyle Hidden -ArgumentList $pyArgs
  while (-not $proc.WaitForExit(1000)) { Watch-Server }
} else {
  # Fallback: Edge --app window
  $edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
            "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") | Where-Object { Test-Path $_ } | Select-Object -First 1
  $profileDir = "$env:LOCALAPPDATA\MarketsDashboard\edge"
  Start-Process $edge -ArgumentList "--app=$startUrl", "--user-data-dir=`"$profileDir`"",
    "--no-first-run", "--no-default-browser-check", "--disable-features=msEdgeStartupBoost", "--window-size=1440,900"

  $app = $null
  for ($i = 0; $i -lt 150 -and -not ($app -and $app.MainWindowHandle -ne [IntPtr]::Zero); $i++) {
    Start-Sleep -Milliseconds 100
    $hit = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" |
      Where-Object { $_.CommandLine -like "*MarketsDashboard*" -and $_.CommandLine -notlike "*--type=*" } | Select-Object -First 1
    if ($hit) { $app = Get-Process -Id $hit.ProcessId -ErrorAction SilentlyContinue }
  }

  $id = "GoodWill.Dashboard"
  $relaunch = "`"$env:WINDIR\System32\conhost.exe`" --headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSScriptRoot\launch.ps1`""
  $tag = $true
  try { Add-Type -Path "$env:LOCALAPPDATA\MarketsDashboard\AppId.dll" } catch { $tag = $false }
  while ($app -and -not $app.HasExited) {
    if ($tag) {
      try {
        $app.Refresh(); $h = $app.MainWindowHandle
        if ($h -ne [IntPtr]::Zero -and [AppId]::GetForWindow($h) -ne $id) {
          [AppId]::SetForWindow($h, $id, $relaunch, "$PSScriptRoot\static\app.ico,0", "GoodWill")
        }
      } catch { $tag = $false }
    }
    Watch-Server
    Start-Sleep -Milliseconds 500
  }
}

if ($server) {
  Get-CimInstance Win32_Process -Filter "ParentProcessId=$($server.Id)" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue
}
