<# Removes the native messaging registration (and optionally the installed files / database). #>
[CmdletBinding()]
param([string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'NivoraPulse'), [switch]$RemoveFiles)
$hostName = 'com.nivora.pulse.monitor'
foreach ($k in "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName", "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$hostName") {
  if (Test-Path $k) { Remove-Item $k -Force; Write-Host "Removed $k" }
}
if ($RemoveFiles -and (Test-Path $InstallDir)) { Remove-Item $InstallDir -Recurse -Force; Write-Host "Removed $InstallDir (including pulse.db)" }
