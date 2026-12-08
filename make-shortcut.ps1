# (Re)creates the "GoodWill" Start menu shortcut that runs launch.ps1, with its own icon and taskbar identity.
# Also updates Markets.lnk so any existing pinned taskbar shortcut continues to work.
$programs = [Environment]::GetFolderPath("Programs")
Add-Type -Path "$PSScriptRoot\AppId.cs"

foreach ($name in @("GoodWill.lnk", "Markets.lnk")) {
  $lnk = Join-Path $programs $name
  $sh = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
  $sh.TargetPath = "$env:WINDIR\System32\conhost.exe"
  $sh.Arguments = "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSScriptRoot\launch.ps1`""
  $sh.WorkingDirectory = $PSScriptRoot
  $sh.IconLocation = "$PSScriptRoot\static\app.ico,0"
  $sh.Description = "GoodWill — Markets Dashboard"
  $sh.Save()
  [AppId]::SetForShortcut($lnk, "GoodWill.Dashboard")
  Write-Host "Shortcut ready: $lnk"
}

$startup = [Environment]::GetFolderPath("Startup")
$autostartLnk = Join-Path $startup "GoodWill.lnk"
$sh = (New-Object -ComObject WScript.Shell).CreateShortcut($autostartLnk)
$sh.TargetPath = "$env:WINDIR\System32\conhost.exe"
$sh.Arguments = "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$PSScriptRoot\launch.ps1`" -Tray"
$sh.WorkingDirectory = $PSScriptRoot
$sh.IconLocation = "$PSScriptRoot\static\app.ico,0"
$sh.Description = "GoodWill — Markets Dashboard (Tray)"
$sh.Save()
[AppId]::SetForShortcut($autostartLnk, "GoodWill.Dashboard")
Write-Host "Autostart shortcut ready: $autostartLnk"
